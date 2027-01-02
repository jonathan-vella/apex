#!/usr/bin/env python3
"""Render a JSON semantic Azure topology spec via hierarchical layout into AAC SVG + PNG.

SVG generation uses pure Python stdlib; 4K PNG output requires either `cairosvg` or
headless Microsoft Edge / Chromium (handled automatically by `dlib.finish()`).
"""

from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import sys
from collections.abc import Iterable
from pathlib import Path
from typing import Any

# Windows: never resolve executables (node) from the current directory.
os.environ["NoDefaultCurrentDirectoryInExePath"] = "1"

SCRIPTS_DIR = Path(__file__).resolve().parent
_ANCESTORS = SCRIPTS_DIR.parents
PLUGIN_ROOT = Path(
    os.environ.get("APEX_PLUGIN_ROOT")
    or os.environ.get("PLUGIN_ROOT")
    or str(_ANCESTORS[2] if len(_ANCESTORS) > 2 else SCRIPTS_DIR)
)
ELK_SCRIPT = PLUGIN_ROOT / "server" / "scripts" / "elk-layout.mjs"

if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import dlib  # noqa: E402


def validate_topology_spec(spec: dict[str, Any]) -> list[str]:
    """Validate semantic invariants of a topology spec; return a list of errors."""
    errors: list[str] = []
    if not isinstance(spec, dict):
        return ["Topology spec must be a JSON object"]
    if not isinstance(spec.get("title"), str) or not spec["title"].strip():
        errors.append("Missing or empty 'title'")
    nodes = spec.get("nodes")
    if not isinstance(nodes, list) or len(nodes) == 0:
        errors.append("'nodes' must be a non-empty list")
        return errors
    groups = spec.get("groups", [])
    edges = spec.get("edges", [])
    dataflow = spec.get("dataflow", [])

    group_ids: set[str] = set()
    node_ids: set[str] = set()
    edge_ids: set[str] = set()
    parent_map: dict[str, str | None] = {}

    for g in groups:
        gid = g.get("id")
        if not gid:
            errors.append("Group missing 'id'")
            continue
        if gid in group_ids:
            errors.append(f"Duplicate group id: {gid}")
        group_ids.add(gid)
        parent_map[gid] = g.get("parent")
        kind = g.get("kind")
        if kind not in dlib.AAC_ZONE_STYLES:
            errors.append(f"Group {gid!r} has invalid kind {kind!r}")
        if g.get("icon"):
            try:
                dlib.resolve_icon_with_provenance(g["icon"], strict=True)
            except KeyError as exc:
                errors.append(f"Group {gid!r}: {exc}")

    for n in nodes:
        nid = n.get("id")
        if not nid:
            errors.append("Node missing 'id'")
            continue
        if nid in node_ids or nid in group_ids:
            errors.append(f"Duplicate id across nodes/groups: {nid}")
        node_ids.add(nid)
        parent_map[nid] = n.get("parent")
        icon = n.get("icon", "")
        try:
            dlib.resolve_icon_with_provenance(icon, strict=True)
        except KeyError as exc:
            errors.append(f"Node {nid!r}: {exc}")

    # Verify parent references exist and form an acyclic tree
    for item_id, pid in parent_map.items():
        if pid is None:
            continue
        if pid not in group_ids:
            errors.append(f"Item {item_id!r} references unknown parent group {pid!r}")
            continue
        visited = {item_id}
        cur: str | None = pid
        while cur is not None:
            if cur in visited:
                errors.append(f"Cycle detected in parent chain involving {item_id!r}")
                break
            visited.add(cur)
            cur = parent_map.get(cur)

    all_endpoints = node_ids | group_ids
    df_steps = {str(entry.get("step")) for entry in dataflow if isinstance(entry, dict) and entry.get("step") is not None}

    for e in edges:
        eid = e.get("id")
        if not eid:
            errors.append("Edge missing 'id'")
            continue
        if eid in edge_ids:
            errors.append(f"Duplicate edge id: {eid}")
        edge_ids.add(eid)
        src = e.get("source")
        tgt = e.get("target")
        if src not in all_endpoints:
            errors.append(f"Edge {eid!r} source {src!r} does not exist")
        if tgt not in all_endpoints:
            errors.append(f"Edge {eid!r} target {tgt!r} does not exist")
        style = e.get("style", "sync")
        if style not in dlib.AAC_FLOW_STYLES:
            errors.append(f"Edge {eid!r} has invalid style {style!r}")
        step = e.get("step")
        if step is not None and df_steps and str(step) not in df_steps:
            errors.append(f"Edge {eid!r} step {step!r} missing from dataflow[]")

    return errors


def _route_orthogonal_clear(
    sx: float,
    sy: float,
    tx: float,
    ty: float,
    *,
    src_id: str | None,
    tgt_id: str | None,
    node_rects: list[tuple[str, tuple[float, float, float, float]]],
    edge_index: int = 0,
) -> list[list[float]]:
    """Produce an orthogonal polyline from `(sx, sy)` to `(tx, ty)` avoiding unrelated tiles."""

    def _clear(pts: list[tuple[float, float]]) -> bool:
        ignore = {src_id, tgt_id}
        for p1, p2 in zip(pts, pts[1:]):
            for nid, rect in node_rects:
                if nid in ignore:
                    continue
                if _segment_intersects_box(p1, p2, rect):
                    return False
        return True

    # Candidate 1: direct horizontal or vertical when aligned
    if abs(sx - tx) < 1.0 or abs(sy - ty) < 1.0:
        direct = [(sx, sy), (tx, ty)]
        if _clear(direct):
            return [[p[0], p[1]] for p in direct]

    # Candidate 2: midpoint Z-bends (horizontal-first and vertical-first) with slight lane offsets
    for delta in (0.0, -28.0, 28.0, -56.0, 56.0, -90.0, 90.0):
        mx = (sx + tx) / 2.0 + delta
        cand_h = [(sx, sy), (mx, sy), (mx, ty), (tx, ty)]
        if _clear(cand_h):
            return [[p[0], p[1]] for p in cand_h]
        my = (sy + ty) / 2.0 + delta
        cand_v = [(sx, sy), (sx, my), (tx, my), (tx, ty)]
        if _clear(cand_v):
            return [[p[0], p[1]] for p in cand_v]

    # Candidate 3: corridor U-detour above or below all blocking tiles
    lane_pad = 18.0 + (edge_index % 5) * 8.0
    all_tops = [r[1] for _, r in node_rects] or [min(sy, ty)]
    all_bottoms = [r[3] for _, r in node_rects] or [max(sy, ty)]
    for detour_y in (min(all_tops) - lane_pad, max(all_bottoms) + lane_pad):
        cand_u = [(sx, sy), (sx, detour_y), (tx, detour_y), (tx, ty)]
        if _clear(cand_u):
            return [[p[0], p[1]] for p in cand_u]

    return [[sx, sy], [(sx + tx) / 2.0, sy], [(sx + tx) / 2.0, ty], [tx, ty]]


def _builtin_layout(spec: dict[str, Any]) -> dict[str, Any]:
    """Deterministic pure-Python hierarchical grid layout (zero external dependencies)."""
    groups_in = list(spec.get("groups") or [])
    nodes_in = list(spec.get("nodes") or [])
    edges_in = list(spec.get("edges") or [])
    dataflow_in = list(spec.get("dataflow") or [])

    TILE_W = 148.0
    TILE_H = 104.0
    NODE_GAP_X = 64.0
    NODE_GAP_Y = 64.0
    GRP_GAP_X = 48.0
    GRP_GAP_Y = 48.0
    GRP_PAD_X = 36.0
    GRP_PAD_TOP = 62.0
    GRP_PAD_BOTTOM = 36.0

    child_groups: dict[str | None, list[dict[str, Any]]] = {None: []}
    child_nodes: dict[str | None, list[dict[str, Any]]] = {None: []}
    for g in groups_in:
        child_groups.setdefault(g["id"], [])
        child_nodes.setdefault(g["id"], [])
    for g in groups_in:
        child_groups.setdefault(g.get("parent"), []).append(g)
    for n in nodes_in:
        child_nodes.setdefault(n.get("parent"), []).append(n)

    sizes: dict[str, tuple[float, float]] = {}
    local_layouts: dict[str | None, dict[str, tuple[float, float, float, float]]] = {}

    def _measure_container(cid: str | None) -> tuple[float, float]:
        c_grps = child_groups.get(cid, [])
        c_nds = child_nodes.get(cid, [])
        placements: dict[str, tuple[float, float, float, float]] = {}

        cur_y = GRP_PAD_TOP if cid is not None else 0.0
        pad_x = GRP_PAD_X if cid is not None else 0.0
        pad_bottom = GRP_PAD_BOTTOM if cid is not None else 0.0
        max_inner_w = 220.0 if cid is not None else 0.0

        if c_grps:
            for cg in c_grps:
                sizes[cg["id"]] = _measure_container(cg["id"])
            g_cols = min(max(1, int(math.ceil(math.sqrt(len(c_grps))))), 3)
            for r_start in range(0, len(c_grps), g_cols):
                row = c_grps[r_start : r_start + g_cols]
                rx = pad_x
                row_h = 0.0
                for cg in row:
                    gw, gh = sizes[cg["id"]]
                    placements[f"g:{cg['id']}"] = (rx, cur_y, gw, gh)
                    rx += gw + GRP_GAP_X
                    row_h = max(row_h, gh)
                max_inner_w = max(max_inner_w, rx - GRP_GAP_X - pad_x)
                cur_y += row_h + GRP_GAP_Y
            if not c_nds:
                cur_y -= GRP_GAP_Y

        if c_nds:
            n_cols = min(max(1, int(math.ceil(math.sqrt(len(c_nds))))), 4)
            for r_start in range(0, len(c_nds), n_cols):
                row = c_nds[r_start : r_start + n_cols]
                rx = pad_x
                for cn in row:
                    placements[f"n:{cn['id']}"] = (rx, cur_y, TILE_W, TILE_H)
                    rx += TILE_W + NODE_GAP_X
                max_inner_w = max(max_inner_w, rx - NODE_GAP_X - pad_x)
                cur_y += TILE_H + NODE_GAP_Y
            cur_y -= NODE_GAP_Y

        total_w = max_inner_w + 2.0 * pad_x
        total_h = max(cur_y + pad_bottom, 140.0 if cid is not None else 0.0)
        local_layouts[cid] = placements
        return (total_w, total_h)

    root_w, root_h = _measure_container(None)

    canvas_w = max(1920.0, root_w + 120.0)
    top_margin = 96.0
    left_margin = max(40.0, (canvas_w - root_w) / 2.0)

    out_groups: list[dict[str, Any]] = []
    out_nodes: list[dict[str, Any]] = []
    endpoint_boxes: dict[str, tuple[float, float, float, float]] = {}

    def _place_children(cid: str | None, origin_x: float, origin_y: float) -> None:
        placements = local_layouts.get(cid, {})
        for cg in child_groups.get(cid, []):
            lx, ly, gw, gh = placements[f"g:{cg['id']}"]
            ax, ay = origin_x + lx, origin_y + ly
            out_groups.append(
                {
                    "id": cg["id"],
                    "absX": ax,
                    "absY": ay,
                    "width": gw,
                    "height": gh,
                    "label": cg.get("label") or cg["id"],
                    "kind": cg.get("kind", "vnet"),
                    "parentId": cg.get("parent"),
                    "subtitle": cg.get("subtitle"),
                    "icon": cg.get("icon"),
                }
            )
            endpoint_boxes[cg["id"]] = (ax, ay, ax + gw, ay + gh)
            _place_children(cg["id"], ax, ay)

        for cn in child_nodes.get(cid, []):
            lx, ly, nw, nh = placements[f"n:{cn['id']}"]
            ax, ay = origin_x + lx, origin_y + ly
            cx = ax + nw / 2.0
            cy = ay + 28.0
            out_nodes.append(
                {
                    "id": cn["id"],
                    "absX": ax,
                    "absY": ay,
                    "width": nw,
                    "height": nh,
                    "cx": cx,
                    "cy": cy,
                    "icon": cn["icon"],
                    "label": cn.get("label") or cn["id"],
                    "sublabel": cn.get("sublabel"),
                    "parentId": cn.get("parent"),
                }
            )
            endpoint_boxes[cn["id"]] = (ax, ay, ax + nw, ay + nh)

    _place_children(None, left_margin, top_margin)

    node_rects: list[tuple[str, tuple[float, float, float, float]]] = [
        (n["id"], (n["absX"], n["absY"], n["absX"] + n["width"], n["absY"] + n["height"]))
        for n in out_nodes
    ]

    out_edges: list[dict[str, Any]] = []
    for idx, e in enumerate(edges_in):
        sbox = endpoint_boxes[e["source"]]
        tbox = endpoint_boxes[e["target"]]
        scx, scy = (sbox[0] + sbox[2]) / 2.0, (sbox[1] + sbox[3]) / 2.0
        tcx, tcy = (tbox[0] + tbox[2]) / 2.0, (tbox[1] + tbox[3]) / 2.0
        if abs(tcx - scx) >= abs(tcy - scy):
            sx = sbox[2] if tcx >= scx else sbox[0]
            tx = tbox[0] if tcx >= scx else tbox[2]
            sy, ty = scy, tcy
        else:
            sy = sbox[3] if tcy >= scy else sbox[1]
            ty = tbox[1] if tcy >= scy else tbox[3]
            sx, tx = scx, tcx

        pts = _route_orthogonal_clear(
            sx,
            sy,
            tx,
            ty,
            src_id=e.get("source"),
            tgt_id=e.get("target"),
            node_rects=node_rects,
            edge_index=idx,
        )
        out_edges.append(
            {
                "id": e["id"],
                "source": e["source"],
                "target": e["target"],
                "step": e.get("step"),
                "style": e.get("style", "sync"),
                "label": e.get("label"),
                "bidirectional": bool(e.get("bidirectional")),
                "points": pts,
            }
        )

    content_bottom = top_margin + root_h
    df_y: float | None = None
    extra_df_h = 0.0
    if dataflow_in:
        df_y = content_bottom + 48.0
        rows_df = int(math.ceil(len(dataflow_in) / 2.0))
        extra_df_h = 64.0 + rows_df * 28.0 + 40.0

    canvas_h = max(1080.0, content_bottom + extra_df_h + 80.0)
    return {
        "title": spec["title"],
        "description": spec.get("description", ""),
        "footer": spec.get("footer", dlib.DEFAULT_FOOTER),
        "show_title": bool(spec.get("show_title", True)),
        "style": spec.get("style", "aac"),
        "canvas": {"width": int(round(canvas_w)), "height": int(round(canvas_h))},
        "groups": out_groups,
        "nodes": out_nodes,
        "edges": out_edges,
        "dataflow": dataflow_in,
        "dataflow_y": df_y,
    }


def compute_layout(spec: dict[str, Any], *, engine: str = "auto") -> dict[str, Any]:
    """Produce canonical absolute layout JSON using builtin layout or optional `elk-layout.mjs`."""
    if engine == "builtin" or (engine == "auto" and not ELK_SCRIPT.is_file()):
        return _builtin_layout(spec)
    if not ELK_SCRIPT.is_file():
        raise RuntimeError(f"ELK layout engine requested (--engine=elk), but {ELK_SCRIPT} is not installed")
    proc = subprocess.run(
        ["node", str(ELK_SCRIPT), "--engine", engine],
        input=json.dumps(spec),
        text=True,
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"elk-layout.mjs failed (exit {proc.returncode}): {proc.stderr.strip()}")
    return json.loads(proc.stdout)


def _boxes_overlap(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> bool:
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b
    return ax1 < bx2 and ax2 > bx1 and ay1 < by2 and ay2 > by1


def _segment_intersects_box(
    p1: tuple[float, float],
    p2: tuple[float, float],
    rect: tuple[float, float, float, float],
) -> bool:
    x1, y1 = p1
    x2, y2 = p2
    rx1, ry1, rx2, ry2 = rect
    # Axis-aligned segment check (orthogonal routing)
    if abs(x1 - x2) < 1e-3:
        lo, hi = min(y1, y2), max(y1, y2)
        return rx1 < x1 < rx2 and hi > ry1 and lo < ry2
    if abs(y1 - y2) < 1e-3:
        lo, hi = min(x1, x2), max(x1, x2)
        return ry1 < y1 < ry2 and hi > rx1 and lo < rx2
    return _boxes_overlap((min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2)), rect)


def check_layout_geometry(layout: dict[str, Any]) -> list[str]:
    """Check canonical layout JSON for tile overlaps and unrelated-tile edge crossings."""
    violations: list[str] = []
    node_rects: list[tuple[str, tuple[float, float, float, float]]] = []
    for n in layout.get("nodes", []):
        rect = (
            float(n["absX"]),
            float(n["absY"]),
            float(n["absX"]) + float(n["width"]),
            float(n["absY"]) + float(n["height"]),
        )
        node_rects.append((n["id"], rect))

    for i in range(len(node_rects)):
        id_a, rect_a = node_rects[i]
        for j in range(i + 1, len(node_rects)):
            id_b, rect_b = node_rects[j]
            if _boxes_overlap(rect_a, rect_b):
                violations.append(f"Overlapping tiles: {id_a} and {id_b}")

    for edge in layout.get("edges", []):
        pts = [(float(p[0]), float(p[1])) for p in edge.get("points", [])]
        ignore = {edge.get("source"), edge.get("target")}
        for p1, p2 in zip(pts, pts[1:]):
            for nid, rect in node_rects:
                if nid in ignore:
                    continue
                if _segment_intersects_box(p1, p2, rect):
                    violations.append(f"Edge {edge.get('id')} crosses unrelated tile {nid}")
                    break
    return violations


def render_topology(
    spec_or_path: dict[str, Any] | str | Path,
    out_base: str | Path,
    *,
    formats: Iterable[str] = ("svg", "png"),
    engine: str = "auto",
    strict_geometry: bool = False,
) -> list[Path]:
    """Validate, lay out, and render a semantic topology spec to AAC SVG + PNG."""
    if isinstance(spec_or_path, (str, Path)):
        spec = json.loads(Path(spec_or_path).read_text(encoding="utf-8"))
    else:
        spec = spec_or_path

    errors = validate_topology_spec(spec)
    if errors:
        raise ValueError("Invalid topology spec:\n- " + "\n- ".join(errors))

    layout = compute_layout(spec, engine=engine)
    if strict_geometry:
        geo_errors = check_layout_geometry(layout)
        if geo_errors:
            raise ValueError("Layout geometry violations:\n- " + "\n- ".join(geo_errors))

    dlib.reset()
    # Render parent zones before children so nested containers paint cleanly on top
    for grp in layout.get("groups", []):
        dlib.add(
            dlib.zone(
                grp["absX"],
                grp["absY"],
                grp["width"],
                grp["height"],
                grp["label"],
                kind=grp["kind"],
                zone_id=grp["id"],
                parent_id=grp.get("parentId"),
                subtitle=grp.get("subtitle"),
                icon_key=grp.get("icon"),
            )
        )

    for node in layout.get("nodes", []):
        dlib.add(
            dlib.tile(
                node["cx"],
                node["cy"],
                node["icon"],
                node["label"],
                node_id=node["id"],
                parent_id=node.get("parentId"),
                sublabel=node.get("sublabel"),
            )
        )

    for edge in layout.get("edges", []):
        pts = [(float(p[0]), float(p[1])) for p in edge.get("points", [])]
        if len(pts) >= 2:
            dlib.add(
                dlib.flow(
                    pts,
                    edge_id=edge["id"],
                    source_id=edge.get("source"),
                    target_id=edge.get("target"),
                    step=edge.get("step"),
                    style=edge.get("style", "sync"),
                    label=edge.get("label"),
                    bidirectional=bool(edge.get("bidirectional")),
                )
            )

    df_entries = [(item["step"], item["text"]) for item in layout.get("dataflow", [])]
    if df_entries and layout.get("dataflow_y") is not None:
        dlib.add(
            dlib.dataflow_key(
                40,
                layout["dataflow_y"],
                layout["canvas"]["width"] - 80,
                df_entries,
            )
        )

    return dlib.finish(
        out_base,
        layout["title"],
        footer=layout.get("footer", dlib.DEFAULT_FOOTER),
        formats=formats,
        width=int(layout["canvas"]["width"]),
        height=int(layout["canvas"]["height"]),
        show_title=bool(layout.get("show_title", True)),
        description=layout.get("description", ""),
        style=layout.get("style", "aac"),
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("spec", type=Path, help="Path to *.topology.json spec")
    parser.add_argument("-o", "--out", type=Path, required=True, help="Output base path (without extension)")
    parser.add_argument("--engine", default="auto", choices=("auto", "elk", "builtin"))
    parser.add_argument("--strict-geometry", action="store_true")
    args = parser.parse_args(argv)
    written = render_topology(args.spec, args.out, engine=args.engine, strict_geometry=args.strict_geometry)
    print(json.dumps({"rendered": [str(p) for p in written]}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
