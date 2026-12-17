#!/usr/bin/env python3
"""Reusable offline validator for standalone WAF assessment diagram deliverables."""

from __future__ import annotations

import argparse
import json
import math
import re
import struct
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

FULL_GUID_RE = re.compile(r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b")
SECRET_RE = re.compile(
    r"(?i)(?:bearer\s+[A-Za-z0-9._~+/-]+=*|sig=[A-Za-z0-9%/+=]+|password\s*=\s*\S+|accountkey\s*=\s*\S+)"
)


def parse_png_dimensions(raw: bytes) -> tuple[int, int]:
    if len(raw) < 24 or raw[:8] != b"\x89PNG\r\n\x1a\n" or raw[12:16] != b"IHDR":
        raise ValueError("Invalid PNG signature or IHDR chunk")
    width, height = struct.unpack(">II", raw[16:24])
    if width < 600 or height < 300:
        raise ValueError(f"PNG dimensions too small ({width}x{height}; minimum 600x300)")
    return width, height


def _parse_bbox(raw: str) -> tuple[float, float, float, float] | None:
    parts = raw.split(",")
    if len(parts) != 4:
        return None
    try:
        x, y, w, h = (float(p) for p in parts)
    except ValueError:
        return None
    if not all(math.isfinite(v) for v in (x, y, w, h)) or w <= 0 or h <= 0:
        return None
    return (x, y, x + w, y + h)


def _boxes_overlap(a: tuple[float, float, float, float], b: tuple[float, float, float, float], pad: float = 1.0) -> bool:
    return (a[0] + pad) < b[2] and (b[0] + pad) < a[2] and (a[1] + pad) < b[3] and (b[1] + pad) < a[3]


def validate_svg_file(
    svg_path: Path,
    *,
    is_primary: bool = False,
    require_aac: bool = False,
) -> dict[str, Any]:
    content = svg_path.read_text(encoding="utf-8")
    upper = content.upper()
    if "<!ENTITY" in upper or re.search(r"<!DOCTYPE[^>]*\[", upper):
        raise ValueError(f"XML ENTITY or internal DTD subset forbidden in {svg_path.name}")
    root = ET.fromstring(content)
    if root.tag.rsplit("}", 1)[-1] != "svg":
        raise ValueError(f"{svg_path.name} root element is not <svg>")

    is_apex_diagram = root.attrib.get("data-apex-diagram") == "true"
    apex_style = root.attrib.get("data-apex-style") or "unknown"
    if require_aac and apex_style != "aac":
        raise ValueError(
            f"{svg_path.name} must use AAC style (data-apex-style='aac', found {apex_style!r}); "
            "use zone()/tile()/flow()/dataflow_key() and finish(..., style='aac')"
        )
    if is_primary and is_apex_diagram and apex_style != "aac":
        raise ValueError(
            f"{svg_path.name} uses legacy dlib card style (data-apex-style={apex_style!r}); "
            "primary 03-des-diagram must use AAC primitives (zone/tile/flow/dataflow_key + finish(..., style='aac'))"
        )

    tile_boxes: list[tuple[str, tuple[float, float, float, float]]] = []
    zone_count = 0

    for elem in root.iter():
        local = elem.tag.rsplit("}", 1)[-1]
        if local == "image":
            href = elem.attrib.get("href") or elem.attrib.get("{http://www.w3.org/1999/xlink}href") or ""
            if href and not href.startswith(("data:image/", "#")):
                raise ValueError(f"{svg_path.name} contains unembedded <image> reference: {href[:80]}")
        elif local == "use":
            href = elem.attrib.get("href") or elem.attrib.get("{http://www.w3.org/1999/xlink}href") or ""
            if href and not href.startswith("#"):
                raise ValueError(f"{svg_path.name} contains external <use> reference: {href[:80]}")
        role = elem.attrib.get("data-apex-role")
        if role == "zone":
            if apex_style == "aac" and _parse_bbox(elem.attrib.get("data-bbox", "")) is None:
                node_id = elem.attrib.get("data-node-id", "zone")
                raise ValueError(f"{svg_path.name} has missing or invalid data-bbox on AAC zone {node_id!r}")
            zone_count += 1
        elif role == "tile":
            node_id = elem.attrib.get("data-node-id", "tile")
            bbox = _parse_bbox(elem.attrib.get("data-bbox", ""))
            if bbox is None:
                if apex_style == "aac":
                    raise ValueError(f"{svg_path.name} has missing or invalid data-bbox on AAC tile {node_id!r}")
            else:
                tile_boxes.append((node_id, bbox))
        text_chunks = [elem.text or "", elem.tail or ""]
        for chunk in text_chunks:
            if not chunk.strip():
                continue
            if SECRET_RE.search(chunk):
                raise ValueError(f"{svg_path.name} contains secret-like text in SVG")
            if FULL_GUID_RE.search(chunk):
                raise ValueError(f"{svg_path.name} exposes a full 36-char GUID in visible text; use short prefixes")

    if apex_style == "aac":
        if not tile_boxes or zone_count == 0:
            raise ValueError(
                f"{svg_path.name} declares data-apex-style='aac' but has {zone_count} zones and {len(tile_boxes)} tiles"
            )
        for idx, (id_a, box_a) in enumerate(tile_boxes):
            for id_b, box_b in tile_boxes[idx + 1 :]:
                if _boxes_overlap(box_a, box_b):
                    raise ValueError(f"{svg_path.name} has overlapping AAC tiles: {id_a} and {id_b}")

    return {"style": apex_style, "zones": zone_count, "tiles": len(tile_boxes)}


def validate_mermaid_file(mmd_path: Path) -> dict[str, Any]:
    content = mmd_path.read_text(encoding="utf-8")
    if "```" in content:
        raise ValueError(f"{mmd_path.name} must contain raw Mermaid syntax without markdown fences")
    stripped = [
        ln.strip()
        for ln in content.splitlines()
        if ln.strip() and not ln.strip().startswith("%%")
    ]
    if not stripped or not re.match(
        r"^(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|C4\w+|architecture(?:-beta)?)\b",
        stripped[0],
    ):
        raise ValueError(f"{mmd_path.name} missing valid Mermaid diagram header")
    if SECRET_RE.search(content):
        raise ValueError(f"{mmd_path.name} contains secret-like text in Mermaid diagram")
    if FULL_GUID_RE.search(content):
        raise ValueError(f"{mmd_path.name} exposes a full 36-char GUID in visible text; use short prefixes")
    subgraph_count = sum(1 for ln in stripped if ln.startswith("subgraph "))
    return {"style": "mermaid", "subgraphs": subgraph_count, "lines": len(stripped)}


def _detect_diagram_tool(resolved: Path, diagram_tool: str) -> str:
    if diagram_tool in ("python", "mermaid"):
        return diagram_tool
    state_path = resolved / "_meta/00-session-state.json"
    if state_path.is_file() and not state_path.is_symlink():
        try:
            state_doc = json.loads(state_path.read_text(encoding="utf-8"))
            run_tool = state_doc.get("assessment_run", {}).get("diagram_tool")
            if run_tool in ("python", "mermaid"):
                return run_tool
        except Exception:  # noqa: BLE001
            pass
    return "python"


def validate_assessment_diagrams(
    project_dir: Path,
    *,
    max_diagrams: int = 2,
    require_aac: bool = False,
    diagram_tool: str = "auto",
) -> dict[str, Any]:
    resolved = project_dir.resolve(strict=True)
    assets = resolved / "assets"
    if not assets.is_dir() or assets.is_symlink():
        raise ValueError("Missing or symlinked assets/ directory")

    effective_tool = _detect_diagram_tool(resolved, diagram_tool)
    checked_stems: list[dict[str, Any]] = []

    if effective_tool == "mermaid":
        primary_mmd = assets / "03-des-diagram.mmd"
        if primary_mmd.is_symlink() or not primary_mmd.is_file() or primary_mmd.stat().st_size == 0:
            raise ValueError("Missing, empty, or symlinked required diagram file: assets/03-des-diagram.mmd")
        mmd_files = sorted(p for p in assets.glob("03-des-*.mmd") if p.is_file() and not p.is_symlink())
        if len(mmd_files) > max_diagrams:
            names = ", ".join(p.name for p in mmd_files)
            raise ValueError(
                f"Found {len(mmd_files)} 03-des-*.mmd diagrams ({names}), exceeding bounded limit of {max_diagrams}"
            )
        for mmd_path in mmd_files:
            mmd_meta = validate_mermaid_file(mmd_path)
            checked_stems.append({"stem": mmd_path.stem, **mmd_meta})
    else:
        required_primary = ("03-des-diagram.py", "03-des-diagram.png", "03-des-diagram.svg")
        for name in required_primary:
            target = assets / name
            if target.is_symlink() or not target.is_file() or target.stat().st_size == 0:
                raise ValueError(f"Missing, empty, or symlinked required diagram file: assets/{name}")

        png_files = sorted(p for p in assets.glob("03-des-*.png") if p.is_file() and not p.is_symlink())
        if len(png_files) > max_diagrams:
            names = ", ".join(p.name for p in png_files)
            raise ValueError(
                f"Found {len(png_files)} 03-des-*.png diagrams ({names}), exceeding bounded limit of {max_diagrams}"
            )

        for png_path in png_files:
            svg_path = png_path.with_suffix(".svg")
            if svg_path.is_symlink() or not svg_path.is_file() or svg_path.stat().st_size == 0:
                raise ValueError(f"Missing paired SVG for {png_path.name}")
            width, height = parse_png_dimensions(png_path.read_bytes())
            svg_meta = validate_svg_file(
                svg_path,
                is_primary=(png_path.stem == "03-des-diagram"),
                require_aac=require_aac,
            )
            checked_stems.append({"stem": png_path.stem, "width": width, "height": height, **svg_meta})

    inv_path = resolved / "_meta/live-inventory.json"
    cov_path = assets / "03-des-coverage.json"
    reconciled_resources: int | None = None
    if cov_path.is_file() and not cov_path.is_symlink() and inv_path.is_file() and not inv_path.is_symlink():
        cov_doc = json.loads(cov_path.read_text(encoding="utf-8"))
        inv_doc = json.loads(inv_path.read_text(encoding="utf-8"))
        expected_total = sum(int(inv.get("count", 0)) for inv in inv_doc.get("inventories", []))
        if "total_resources" in cov_doc:
            declared_total = cov_doc.get("total_resources")
            if type(declared_total) is not int:
                raise ValueError("03-des-coverage.json total_resources must be an integer")
            if declared_total != expected_total:
                raise ValueError(
                    f"03-des-coverage.json total_resources ({declared_total}) != live-inventory count ({expected_total})"
                )
            reconciled_resources = expected_total

    return {
        "valid": True,
        "diagram_count": len(checked_stems),
        "diagrams": checked_stems,
        "reconciled_resources": reconciled_resources,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project-dir", type=Path, required=True, help="Path to agent-output/<project>")
    parser.add_argument(
        "--max-diagrams",
        type=int,
        default=2,
        help="Maximum allowed 03-des-*.png diagram renders (default: 2)",
    )
    parser.add_argument(
        "--require-aac",
        action="store_true",
        help="Require all 03-des-*.svg diagrams to declare data-apex-style='aac'",
    )
    parser.add_argument(
        "--diagram-tool",
        choices=("auto", "python", "mermaid"),
        default="auto",
        help="Diagram mode to validate (default: auto from _meta/00-session-state.json assessment_run.diagram_tool)",
    )
    args = parser.parse_args(argv)
    try:
        result = validate_assessment_diagrams(
            args.project_dir,
            max_diagrams=args.max_diagrams,
            require_aac=args.require_aac,
            diagram_tool=args.diagram_tool,
        )
        print(json.dumps(result))
        return 0
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"valid": False, "error": str(exc)}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
