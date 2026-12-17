<!-- ref:common-patterns-v1 -->

# Common Azure Architecture Patterns (`dlib.py` SVG + 4K PNG)

Ready-to-use Python generator patterns using [`scripts/dlib.py`](../scripts/dlib.py)
on the `1920×1080` SVG coordinate canvas (rendered to both an editable `.svg`
master with embedded official Azure v23 vector `<symbol>` icons and a
`3840×2160` 4K `.png` sibling).

## Standard Preamble

```python
import sys
from pathlib import Path

import os
_ROOT = os.environ.get("APEX_DIAGRAMS_ROOT") or os.environ.get("APEX_PLUGIN_ROOT") or os.environ.get("PLUGIN_ROOT")
_CHOME = Path(os.environ["COPILOT_HOME"]) if os.environ.get("COPILOT_HOME") else (Path.home() / ".copilot")
_SCRIPTS = next(p for p in [
    *( [Path(_ROOT) / "skills/apex-python-diagrams/scripts", Path(_ROOT) / "plugins/apex-diagrams/skills/apex-python-diagrams/scripts", Path(_ROOT).parent / "apex-diagrams/skills/apex-python-diagrams/scripts"] if _ROOT else [] ),
    *sorted((_CHOME / "installed-plugins").glob("*/apex-diagrams/skills/apex-python-diagrams/scripts")),
    *sorted((Path.home() / ".copilot/installed-plugins").glob("*/apex-diagrams/skills/apex-python-diagrams/scripts")),
    Path("plugins/apex-diagrams/skills/apex-python-diagrams/scripts"),
    Path("plugins/apex/skills/apex-python-diagrams/scripts"),
    Path(".github/skills/apex-python-diagrams/scripts"),
] if p.is_dir())
sys.path.insert(0, str(_SCRIPTS.resolve()))
from dlib import *  # noqa: E402, F403
```

---

## 0. Executive / Bid Architecture Overview (`gen02` Card Style)

Use this executive card layout for RFI/RFP briefings and capability overviews.
For technical design (`03-des-diagram`), runtime (`04-runtime-diagram`), and as-built
(`07-ab-diagram`) diagrams, use the **AAC Technical Architecture** patterns in
Sections 5 and 6 (`zone()`, `tile()`, `flow()`, `dataflow_key()`, `finish(..., style="aac")`).

Wraps the canvas in an outer `tenant()` boundary with a top-left visual `legend()`,
shared platform / edge band at the top, workload subscription below with left-to-right
spatial columns (`rg-datacenter` / operator estate → `rg-spoke` VNet with compact
`snet-*` cards → `rg-workload` with compact 1-line `h=44` service cards grouped by
`vbracket()` to `snet-pe` and `snet-app`), inline `chip()` connector labels, and a
bottom 5-stage `chevron()` lifecycle strip + centered summary pill.

Azure SQL Database stays outside the VNet and uses a private endpoint in `snet-pe`,
alongside Container Registry, Blob Storage, Service Bus, and Key Vault. App Service
uses `snet-app` for outbound VNet integration; no delegated data subnet is needed.

```python
import sys
from pathlib import Path

import os
_ROOT = os.environ.get("APEX_DIAGRAMS_ROOT") or os.environ.get("APEX_PLUGIN_ROOT") or os.environ.get("PLUGIN_ROOT")
_CHOME = Path(os.environ["COPILOT_HOME"]) if os.environ.get("COPILOT_HOME") else (Path.home() / ".copilot")
_SCRIPTS = next(p for p in [
    *( [Path(_ROOT) / "skills/apex-python-diagrams/scripts", Path(_ROOT) / "plugins/apex-diagrams/skills/apex-python-diagrams/scripts", Path(_ROOT).parent / "apex-diagrams/skills/apex-python-diagrams/scripts"] if _ROOT else [] ),
    *sorted((_CHOME / "installed-plugins").glob("*/apex-diagrams/skills/apex-python-diagrams/scripts")),
    *sorted((Path.home() / ".copilot/installed-plugins").glob("*/apex-diagrams/skills/apex-python-diagrams/scripts")),
    Path("plugins/apex-diagrams/skills/apex-python-diagrams/scripts"),
    Path("plugins/apex/skills/apex-python-diagrams/scripts"),
    Path(".github/skills/apex-python-diagrams/scripts"),
] if p.is_dir())
sys.path.insert(0, str(_SCRIPTS.resolve()))
from dlib import *  # noqa: E402, F403

reset()

# Outer Microsoft Entra tenant frame + top-left visual connector legend
add(tenant(30, 80, 1860, 940, "Microsoft Entra tenant"))
add(
    legend(
        60,
        172,
        [
            ("peer", "VNet peering"),
            ("net", "Private network"),
            ("dns", "Private DNS link"),
        ],
    )
)

# Shared platform / edge subscription
add(sub(300, 132, 1320, 225, "Shared platform subscription", BL, "#F5FAFF", "SHARED PLATFORM", 220))
add(rg(320, 180, 800, 167, "rg-hub", BL))
add(box(335, 222, 500, 118, BLF, BL, sw=1.8) + ic("vnet", 347, 226, 28) + t(383, 247, "vnet-hub  10.100.0.0/16", 20, "700", BL))
add(card(355, 254, 460, 70, "fw", [("Azure Firewall Standard", 1), ("DNS proxy & east-west inspection", 0)], "#FFFFFF", BL, 44))
add(box(880, 222, 225, 118, TLF, TL, sw=1.8) + ic("dns", 892, 232, 40) + t(940, 252, "Central private", 18, "700") + t(940, 274, "DNS zones", 18, "700") + t(892, 320, "Linked to vnet-hub", 15, fill=GR))
add(arr("M880 281H835", "dns"))

add(rg(1140, 180, 460, 167, "rg-management", BL))
add(card(1155, 222, 430, 54, "law", [("Central Log Analytics", 1)], BLF, BL, 36))
add(card(1155, 284, 430, 54, "mi", [("id-platform-directory", 1)], BLF, BL, 36))

# Workload subscription (3 spatial columns inside)
add(sub(60, 410, 1800, 505, "Workload subscription (swedencentral)", TL, "#F2FAF8", "WORKLOAD SPOKE", 220))

# Column 1: Operator & private runner estate
add(rg(75, 470, 600, 430, "rg-operations", TL))
add(box(90, 515, 570, 345, "#FFFFFF", TL, sw=1.8) + ic("vnet", 102, 520, 30) + t(140, 543, "vnet-ops  10.10.0.0/24", 20, "700", TL))
add(card(105, 575, 265, 115, "vm", [("vm-runner-01", 1), ("Ubuntu 24.04", 0), ("Private runner", 0)], TLF, TL, 44))
add(card(385, 575, 265, 115, "dev", [("Operator desktop", 1), ("Bastion SSH / SFTP", 0), ("Zero public VM IPs", 0)], GRF, SL, 44))
add(card(105, 715, 265, 105, "bas", [("Bastion Standard", 1), ("Native SSH tunnel", 0)], TLF, TL, 44))
add(card(385, 715, 265, 105, "nat", [("NAT Gateway", 1), ("Outbound HTTPS egress", 0)], TLF, TL, 44))

# Column 2: Spoke VNet & Subnets
add(rg(760, 470, 330, 430, "rg-spoke", TL, 110))
add(box(775, 515, 300, 355, "#FFFFFF", TL, sw=1.8) + ic("vnet", 787, 520, 30) + t(825, 543, "vnet-spoke", 20, "700", TL))
for y, n, c in [
    (680, "snet-pe", "Private endpoints"),
    (782, "snet-app", "VNet integration"),
]:
    add(card(790, y, 270, 84, "subnet", [(n, 1), (c, 0)], TLF, TL, 40))

# Column 3: Compact 1-line workload services + vbracket fan-out
add(rg(1330, 470, 510, 430, "rg-workload-prod", TL))
items = [
    ("sqldb", "Azure SQL Database"),
    ("acr", "Container Registry"),
    ("blob", "Blob Storage"),
    ("sb", "Service Bus"),
    ("kv", "Key Vault"),
    ("app", "App Service Linux"),
    ("ai", "Application Insights"),
]
for i, (k, l) in enumerate(items):
    cy = 552 + 52 * i
    add(card(1372, cy - 22, 350, 44, k, [(l, 1)], TLF, TL, 32))

# Cross-boundary connectors, bracket fan-out & inline chips
add(arr("M560 340V515", "net", True, True) + chip(632, 392, 120, "VNet peering", BL, size=15))
add(arr("M800 340V515", "net", True, True) + chip(872, 392, 120, "VNet peering", BL, size=15))
add(vbracket(1358, 530, 782) + arr("M1358 656H1300V722H1060", "net", end=False) + t(1105, 714, "5 private endpoints", 16, "700"))
add(arr("M1372 812H1060", "net") + t(1105, 803, "Outbound VNet integration", 16, "700"))
add(chip(1215, 496, 200, "Uses the vended spoke", BL, BLF, 15))

# Bottom 5-stage chevron bar + centered summary pill
steps = [
    ("Phase 1", "Foundation & DNS"),
    ("Phase 2", "Security & Bastion"),
    ("Phase 3", "Private Data & AI"),
    ("Phase 4", "App Compute & RBAC"),
    ("Phase 5", "Global Edge & Verify"),
]
for i, (c, s) in enumerate(steps):
    add(chevron(60 + i * 360, 937, 352, 44, c, s))
add(chip(960, 1003, 640, "PaaS data: public access disabled; private endpoints + DNS", AM, AMF, 16))

finish("agent-output/my-project/03-des-diagram", "End-to-end architecture overview")
```

---

## 1. Hub-and-Spoke Routing & Private Endpoints

Shows shared hub firewall inspection, spoke VNet peering, UDR route tables,
private endpoints, and numbered example traffic paths (`A`–`D`) with a bottom
key panel and architectural callout card.

```python
import sys
from pathlib import Path

import os
_ROOT = os.environ.get("APEX_DIAGRAMS_ROOT") or os.environ.get("APEX_PLUGIN_ROOT") or os.environ.get("PLUGIN_ROOT")
_CHOME = Path(os.environ["COPILOT_HOME"]) if os.environ.get("COPILOT_HOME") else (Path.home() / ".copilot")
_SCRIPTS = next(p for p in [
    *( [Path(_ROOT) / "skills/apex-python-diagrams/scripts", Path(_ROOT) / "plugins/apex-diagrams/skills/apex-python-diagrams/scripts", Path(_ROOT).parent / "apex-diagrams/skills/apex-python-diagrams/scripts"] if _ROOT else [] ),
    *sorted((_CHOME / "installed-plugins").glob("*/apex-diagrams/skills/apex-python-diagrams/scripts")),
    *sorted((Path.home() / ".copilot/installed-plugins").glob("*/apex-diagrams/skills/apex-python-diagrams/scripts")),
    Path("plugins/apex-diagrams/skills/apex-python-diagrams/scripts"),
    Path("plugins/apex/skills/apex-python-diagrams/scripts"),
    Path(".github/skills/apex-python-diagrams/scripts"),
] if p.is_dir())
sys.path.insert(0, str(_SCRIPTS.resolve()))
from dlib import *  # noqa: E402, F403

reset()

# Shared hub subscription
add(sub(620, 95, 680, 178, "Shared platform subscription", BL, "#F5FAFF", "SHARED PLATFORM", 190))
add(box(640, 135, 640, 128, BLF, BL, sw=1.8) + ic("vnet", 650, 140, 28) + t(686, 162, "rg-hub / vnet-hub  10.100.0.0/16", 18, "700", BL, mw=420))
add(box(770, 172, 380, 84, "#FFFFFF", BL, sw=1.5) + t(782, 192, "AzureFirewallSubnet  10.100.0.0/26", 15, "700", mw=355))
add(card(790, 200, 340, 50, "fw", [("afw-hub: Azure Firewall Standard", 1)], BLF, BL, 34, sz=(16, 14)))

# Workload subscription
add(sub(30, 305, 1860, 510, "Workload subscription", TL, "#F2FAF8", "WORKLOAD SPOKE", 210))

# Source / hybrid spoke
add(rg(55, 350, 690, 450, "rg-connectivity", TL))
add(box(70, 390, 660, 395, "#FFFFFF", TL, sw=1.8) + ic("vnet", 80, 394, 28) + t(116, 416, "vnet-integration  10.10.0.0/24", 18, "700", TL, mw=400))
add(box(90, 428, 620, 236, TLF, TL, sw=1.5) + t(104, 452, "snet-workloads  10.10.0.0/25", 17, "700", mw=300) + ic("rt", 104, 460, 24) + t(134, 478, "rt-workloads: 10.20.0.0/24 -> afw-hub", 14, fill=GR, mw=400))
add(card(110, 492, 580, 66, "vm", [("vm-worker-01   .4", 1), ("Background integration worker", 0)], "#EEF2F6", SL, 40, ls=22, sz=(17, 14)))
add(card(110, 576, 580, 66, "bas", [("bas-hub", 1), ("Private operator access", 0)], "#FFFFFF", TL, 40, ls=22, sz=(17, 14)))
add(card(330, 690, 380, 64, "nat", [("NAT Gateway", 1), ("Dedicated outbound egress", 0)], TLF, TL, 40, ls=22, sz=(17, 14)))

# Application spoke
add(rg(1175, 350, 690, 450, "rg-spoke-prod", TL, 70))
add(box(1190, 390, 660, 395, "#FFFFFF", TL, sw=1.8) + ic("vnet", 1200, 394, 28) + t(1236, 416, "vnet-spoke  10.20.0.0/24", 18, "700", TL, mw=400))
subnets = [
    (487, "snet-data  10.20.0.128/26", "rt-data: 10.10.0.0/24 -> afw-hub"),
    (572, "snet-pe  10.20.0.64/26", "rt-pe: 0.0.0.0/0 -> afw-hub; Private Endpoints"),
    (657, "snet-app  10.20.0.0/26", "rt-app: 0.0.0.0/0 -> afw-hub; VNet integration"),
]
for y, a, b in subnets:
    add(card(1215, y, 615, 76, "subnet", [(a, 1), (b, 0)], TLF, TL, 36, ls=24, sz=(17, 14.5)))

# External destinations
add(box(800, 692, 200, 56, "#FFFFFF", SL, sw=1.8) + t(900, 726, "Internet", 20, "700", anchor="middle"))
add(box(1400, 110, 300, 70, "#FFFFFF", SL, sw=1.8) + t(1550, 140, "Permitted public", 17, "700", anchor="middle") + t(1550, 162, "endpoints", 17, "700", anchor="middle"))

# Peerings & routed traffic paths
add(arr("M690 390V263", "net", True, True) + arr("M1230 390V263", "net", True, True))
add(chip(500, 290, 280, "VNet peering; forwarded traffic enabled", BL, size=13))
add(chip(1410, 290, 280, "VNet peering; forwarded traffic enabled", BL, size=13))
add(arr("M690 525H840V250", "mig") + arr("M1080 250V525H1215", "mig") + circ(770, 525, "B", AM))
add(arr("M690 609H900V250", "net") + arr("M1010 250V609H1215", "net") + circ(770, 609, "A", BL))
add(arr("M1215 695H1170V222H1132", "net") + arr("M1132 196H1400", "net") + circ(1195, 695, "D", BL))
add(arr("M710 722H800", "net") + circ(755, 722, "C", BL))

# Bottom key panel + architecture note
add(box(30, 830, 1100, 175, "#FFFFFF", SL, sw=1.5) + t(50, 860, "Example paths", 20, "700"))
keys = [
    ("A", BL, "Operator -> afw-hub -> snet-pe: private PaaS endpoints"),
    ("B", AM, "vm-worker-01 -> afw-hub -> snet-data: inspected data replication"),
    ("C", BL, "snet-workloads -> NAT Gateway -> Internet: outbound egress"),
    ("D", BL, "snet-app -> afw-hub -> permitted public endpoints: controlled app egress"),
]
for i, (l, c, s) in enumerate(keys):
    add(circ(60, 885 + i * 31, l, c) + t(84, 891 + i * 31, s, 17, mw=1030))

add(
    box(1150, 830, 740, 175, AMF, AMB, sw=2)
    + t(1170, 868, "VNet peering is non-transitive. UDR route tables and", 19, "700", mw=700)
    + t(1170, 893, "Azure Firewall enforce spoke-to-spoke inspection.", 19, "700")
    + t(1170, 935, "All PaaS data services disable public network access", 17, mw=700)
    + t(1170, 965, "and resolve exclusively through private DNS zones.", 17, mw=700)
)

finish("agent-output/my-project/04-runtime-diagram", "Hub-and-spoke routing and private connectivity")
```

---

## 2. Managed Identities, Secrets & Observability Telemetry

Uses three horizontal bands to separate:
1. Application workload managed identity + least-privilege RBAC role chips (`id` dashed purple).
2. Database / directory lookup identity (`id` dashed purple + amber governance note card).
3. Observability flow to Application Insights and Log Analytics (`tel` dashed slate).

```python
import sys
from pathlib import Path

import os
_ROOT = os.environ.get("APEX_DIAGRAMS_ROOT") or os.environ.get("APEX_PLUGIN_ROOT") or os.environ.get("PLUGIN_ROOT")
_CHOME = Path(os.environ["COPILOT_HOME"]) if os.environ.get("COPILOT_HOME") else (Path.home() / ".copilot")
_SCRIPTS = next(p for p in [
    *( [Path(_ROOT) / "skills/apex-python-diagrams/scripts", Path(_ROOT) / "plugins/apex-diagrams/skills/apex-python-diagrams/scripts", Path(_ROOT).parent / "apex-diagrams/skills/apex-python-diagrams/scripts"] if _ROOT else [] ),
    *sorted((_CHOME / "installed-plugins").glob("*/apex-diagrams/skills/apex-python-diagrams/scripts")),
    *sorted((Path.home() / ".copilot/installed-plugins").glob("*/apex-diagrams/skills/apex-python-diagrams/scripts")),
    Path("plugins/apex-diagrams/skills/apex-python-diagrams/scripts"),
    Path("plugins/apex/skills/apex-python-diagrams/scripts"),
    Path(".github/skills/apex-python-diagrams/scripts"),
] if p.is_dir())
sys.path.insert(0, str(_SCRIPTS.resolve()))
from dlib import *  # noqa: E402, F403

reset()

# Top band: App Service & Managed Identity RBAC fan-out
add(box(30, 90, 1860, 345, "#FFFFFF", SL, sw=2) + t(50, 122, "Application workload identity and RBAC", 24, "700", TL))
legend_items = [("id", "Identity / authorization", PU), ("net", "Request", BL), ("tel", "Telemetry", SL)]
x = 1130
for k, label, _ in legend_items:
    add(arr(f"M{x} 114H{x+50}", k) + t(x + 60, 120, label, 16, mw=170))
    x += 250 if k == "id" else 150

add(card(50, 135, 290, 56, "app", [("App Service", 1)], TLF, TL, 36))
add(card(380, 135, 360, 56, "mi", [("id-workload-&lt;suffix&gt;", 1), ("User-Assigned Managed Identity", 0)], "#FFFFFF", PU, 36, ls=20, sz=(16, 13)))
add(arr("M340 163H380", "id"))

targets = [
    ("acr", "Container Registry", "AcrPull"),
    ("blob", "Storage Account", "Storage Blob Data Contributor"),
    ("sb", "Service Bus", "Azure Service Bus Data Sender"),
    ("kv", "Key Vault", "Key Vault Secrets User"),
    ("ai", "Application Insights", "Monitoring Metrics Publisher"),
    ("sqldb", "Azure SQL Database", "Contained Entra User"),
]
add(f'<path d="M560 191V218M{50+135} 218H{50+5*305+135}" stroke="{PU}" stroke-width="3" stroke-dasharray="9 6" fill="none"/>')
for i, (k, name, role) in enumerate(targets):
    cx = 50 + i * 305 + 135
    add(card(50 + i * 305, 290, 270, 76, k, [(name, 1)], "#FFFFFF", PU, 40, ls=22, sz=(17, 13)))
    add(arr(f"M{cx} 218V290", "id"))
    add(chip(cx, 254, 255, role, PU, PUF, 13, h=24))

# Bottom band: Observability & central logging
add(box(30, 465, 1860, 320, "#FFFFFF", SL, sw=2) + t(50, 498, "Centralized observability and diagnostics", 24, "700", SL))
add(card(50, 540, 300, 80, "app", [("App Service", 1), ("OpenTelemetry SDK", 0)], TLF, TL, 40, ls=22, sz=(17, 14)))
add(card(520, 540, 300, 80, "ai", [("Application Insights", 1), ("Workspace-based", 0)], "#FFFFFF", SL, 40, ls=22, sz=(17, 14)))
add(card(990, 540, 320, 80, "law", [("Log Analytics Workspace", 1), ("Central audit & metrics sink", 0)], BLF, BL, 40, ls=22, sz=(17, 14)))
add(arr("M350 580H520", "tel") + chip(435, 555, 120, "Traces & metrics", SL, size=12, h=22))
add(arr("M820 580H990", "tel") + chip(905, 555, 120, "Ingestion", SL, size=12, h=22))

finish("agent-output/my-project/04-dependency-diagram", "Managed identities, RBAC assignments and telemetry")
```

---

## 3. Central Private DNS Resolution (`dns` Dotted Teal + Step Badges)

Illustrates numbered DNS resolution steps (`1`–`4`) from a spoke workload
through Azure Firewall DNS proxy to central `privatelink.*` Private DNS zones
and a Private Endpoint NIC.

```python
import sys
from pathlib import Path

import os
_ROOT = os.environ.get("APEX_DIAGRAMS_ROOT") or os.environ.get("APEX_PLUGIN_ROOT") or os.environ.get("PLUGIN_ROOT")
_CHOME = Path(os.environ["COPILOT_HOME"]) if os.environ.get("COPILOT_HOME") else (Path.home() / ".copilot")
_SCRIPTS = next(p for p in [
    *( [Path(_ROOT) / "skills/apex-python-diagrams/scripts", Path(_ROOT) / "plugins/apex-diagrams/skills/apex-python-diagrams/scripts", Path(_ROOT).parent / "apex-diagrams/skills/apex-python-diagrams/scripts"] if _ROOT else [] ),
    *sorted((_CHOME / "installed-plugins").glob("*/apex-diagrams/skills/apex-python-diagrams/scripts")),
    *sorted((Path.home() / ".copilot/installed-plugins").glob("*/apex-diagrams/skills/apex-python-diagrams/scripts")),
    Path("plugins/apex-diagrams/skills/apex-python-diagrams/scripts"),
    Path("plugins/apex/skills/apex-python-diagrams/scripts"),
    Path(".github/skills/apex-python-diagrams/scripts"),
] if p.is_dir())
sys.path.insert(0, str(_SCRIPTS.resolve()))
from dlib import *  # noqa: E402, F403

reset()

add(sub(30, 95, 880, 680, "Shared platform subscription", BL, "#F5FAFF", "CENTRAL DNS", 180))
add(rg(55, 150, 830, 600, "rg-hub", BL))
add(card(85, 210, 360, 80, "fw", [("afw-hub", 1), ("DNS Proxy enabled (10.100.0.4)", 0)], BLF, BL, 40))
add(card(85, 360, 770, 140, "dns", [
    ("Central Private DNS Zones", 1),
    ("privatelink.blob.core.windows.net | privatelink.vaultcore.azure.net", 0),
    ("privatelink.database.windows.net | privatelink.azurecr.io", 0),
], "#FFFFFF", BL, 44, ls=26, sz=(18, 15)))

add(sub(950, 95, 940, 680, "Workload subscription", TL, "#F2FAF8", "SPOKE WORKLOAD", 200))
add(rg(975, 150, 890, 600, "rg-spoke-prod", TL))
add(card(1010, 210, 380, 80, "app", [("app-api-prod", 1), ("Custom DNS: 10.100.0.4", 0)], TLF, TL, 40))
add(card(1010, 520, 380, 80, "pe", [("pep-st-prod", 1), ("Private IP: 10.20.0.68", 0)], TLF, TL, 40))
add(card(1460, 520, 370, 80, "blob", [("stprod001", 1), ("Public network access: Disabled", 0)], "#FFFFFF", TL, 40))

# DNS query & private traffic paths
add(arr("M1010 250H445", "dns") + circ(720, 250, "1", TL) + chip(720, 218, 290, "Query stprod001.blob.core.windows.net", TL, TLF, 13))
add(arr("M265 290V360", "dns") + circ(265, 325, "2", TL))
add(arr("M445 270H1010", "dns") + circ(720, 290, "3", TL) + chip(720, 320, 240, "A record -> 10.20.0.68", TL, TLF, 13))
add(arr("M1200 290V520", "net") + circ(1200, 405, "4", BL) + chip(1310, 405, 190, "TLS 1.2 over Private Link", BL, BLF, 13))
add(arr("M1390 560H1460", "net"))

finish("agent-output/my-project/03-des-private-dns", "Private endpoint resolution via central Private DNS zones")
```

---

## 4. Multi-Lane Deployment Pipeline Swimlane (`genP1` Style)

Uses column headers (`Phase 1`–`Phase 5`) and horizontal actor/environment
lanes (`BL`, `TL`, `AM`) with `gh()` GitHub Actions badges and `ic()` Azure
service icons.

```python
import sys
from pathlib import Path

import os
_ROOT = os.environ.get("APEX_DIAGRAMS_ROOT") or os.environ.get("APEX_PLUGIN_ROOT") or os.environ.get("PLUGIN_ROOT")
_CHOME = Path(os.environ["COPILOT_HOME"]) if os.environ.get("COPILOT_HOME") else (Path.home() / ".copilot")
_SCRIPTS = next(p for p in [
    *( [Path(_ROOT) / "skills/apex-python-diagrams/scripts", Path(_ROOT) / "plugins/apex-diagrams/skills/apex-python-diagrams/scripts", Path(_ROOT).parent / "apex-diagrams/skills/apex-python-diagrams/scripts"] if _ROOT else [] ),
    *sorted((_CHOME / "installed-plugins").glob("*/apex-diagrams/skills/apex-python-diagrams/scripts")),
    *sorted((Path.home() / ".copilot/installed-plugins").glob("*/apex-diagrams/skills/apex-python-diagrams/scripts")),
    Path("plugins/apex-diagrams/skills/apex-python-diagrams/scripts"),
    Path("plugins/apex/skills/apex-python-diagrams/scripts"),
    Path(".github/skills/apex-python-diagrams/scripts"),
] if p.is_dir())
sys.path.insert(0, str(_SCRIPTS.resolve()))
from dlib import *  # noqa: E402, F403

reset()

COLX = [330 + 312 * i for i in range(5)]
CW = 300
heads = [
    ("Phase 1", "Preflight & Lint"),
    ("Phase 2", "Foundation"),
    ("Phase 3", "Security & DNS"),
    ("Phase 4", "Data & Compute"),
    ("Phase 5", "Smoke Verify"),
]
for i, (a, b) in enumerate(heads):
    x = COLX[i]
    add(box(x, 92, CW, 52, GRF, SL, sw=1.5, rx=8) + t(x + 16, 126, a, 24, "700", NAVY) + t(x + 118, 126, b, 17, "400", GR, mw=CW - 128))

LANES = [
    ("CI / CD WORKFLOW", BL, BLF, 160, 230),
    ("AZURE INFRASTRUCTURE", TL, TLF, 410, 230),
    ("GOVERNANCE GATE", AM, AMF, 660, 230),
]
for name, col, fill, y, h in LANES:
    add(box(30, y, 1860, h, fill, col, sw=1.8, rx=10) + t(50, y + 38, name, 18, "700", col))

for col, title, line1, line2 in [
    (0, "Validate & What-If", "bicep lint / terraform validate", "OIDC workload identity login"),
    (1, "Deploy Network Hub", "Resource groups, VNet, NSGs", "Log Analytics workspace"),
    (2, "Deploy Key Vault & DNS", "Private DNS zones & links", "Managed identities & RBAC"),
    (3, "Deploy App & Data", "SQL / Cosmos DB + Private Endpoints", "App Service VNet integration"),
    (4, "Health & Drift Check", "Verify HTTPS endpoints", "Confirm zero policy violations"),
]:
    x = COLX[col] + 8
    w = CW - 16
    add(
        box(x, 195, w, 165, "#FFFFFF", BL, sw=2, rx=10)
        + gh(x + 12, 207, 34)
        + t(x + 56, 230, title, 17, "700", NAVY, mw=w - 68)
        + t(x + 14, 275, line1, 15, "400", GR, mw=w - 24)
        + t(x + 14, 302, line2, 15, "400", GR, mw=w - 24)
    )

finish("agent-output/my-project/04-deployment-pipeline", "Phased infrastructure deployment pipeline")
```

---

## 5. Multi-Subscription Existing-State Assessment (`assessment` Profile — AAC Style)

For standalone WAF assessments across `1–10` subscriptions, use **AAC primitives**
(`zone()`, `tile()`, `flow()`, `dataflow_key()`, `finish(..., style="aac")`) and render
all observed resource families from `_meta/live-inventory.json` and `_meta/controls-evidence.json`
without omitting unpeered or dormant subscriptions:

- **Left**: Shared platform / hub subscription (`rg-hub`, `vnet-hub`, Firewall, Private DNS zones, central Log Analytics workspace).
- **Center**: Primary workload subscription (`rg-spoke` VNet + subnets, workload RG bare Azure `tile()` icons, `rg-datacenter` VMs/Arc/Bastion).
- **Right**: Sibling subscriptions as clean `zone(..., kind="sub")` containers with `tile()` icons for key observed families, drift notes in `subtitle`/`sublabel`, and minimal/dormant scopes shown explicitly.
- **Dedicated routing corridors & epistemic encoding**: Leave `>= 30px` corridors between sibling zones for orthogonal `flow()` connectors (`private` = observed peering/VNet binding, `dns` = observed Private DNS link, `tel` = observed diagnostics, `async` = declared/unverified runtime path), explained in a compact bottom `dataflow_key()` (`<= 10%` of canvas height).

```python
import os
import sys
from pathlib import Path

_ROOT = os.environ.get("APEX_DIAGRAMS_ROOT") or os.environ.get("APEX_PLUGIN_ROOT") or os.environ.get("PLUGIN_ROOT")
_CHOME = Path(os.environ["COPILOT_HOME"]) if os.environ.get("COPILOT_HOME") else (Path.home() / ".copilot")
_SCRIPTS = next(p for p in [
    *( [Path(_ROOT) / "skills/apex-python-diagrams/scripts", Path(_ROOT) / "plugins/apex-diagrams/skills/apex-python-diagrams/scripts", Path(_ROOT).parent / "apex-diagrams/skills/apex-python-diagrams/scripts"] if _ROOT else [] ),
    *sorted((_CHOME / "installed-plugins").glob("*/apex-diagrams/skills/apex-python-diagrams/scripts")),
    *sorted((Path.home() / ".copilot/installed-plugins").glob("*/apex-diagrams/skills/apex-python-diagrams/scripts")),
    Path("plugins/apex-diagrams/skills/apex-python-diagrams/scripts"),
    Path("plugins/apex/skills/apex-python-diagrams/scripts"),
    Path(".github/skills/apex-python-diagrams/scripts"),
] if p.is_dir())
sys.path.insert(0, str(_SCRIPTS.resolve()))
from dlib import *  # noqa: E402, F403

reset()

# Shared hub subscription (left)
add(zone(30, 74, 380, 780, "Shared Hub Subscription", kind="sub", zone_id="sub-hub", subtitle="21 observed resources • swedencentral"))
add(zone(48, 130, 344, 440, "rg-hub", kind="rg", zone_id="rg-hub", parent_id="sub-hub"))
add(zone(64, 174, 312, 180, "vnet-hub", kind="vnet", zone_id="vnet-hub", parent_id="rg-hub", subtitle="10.100.0.0/16"))
add(tile(220, 266, "fw", "Azure Firewall", node_id="fw-hub", parent_id="vnet-hub", sublabel="Std • egress hub"))
add(tile(220, 466, "dns", "4 Private DNS Zones", node_id="dns-hub", parent_id="rg-hub", sublabel="4 VNet links"))
add(zone(48, 592, 344, 244, "rg-management", kind="rg", zone_id="rg-mgmt", parent_id="sub-hub"))
add(tile(220, 704, "law", "log-management", node_id="law-hub", parent_id="rg-mgmt", sublabel="30d retention"))

# Primary workload subscription (center)
add(zone(460, 74, 880, 780, "Workload 01 Subscription", kind="sub", zone_id="sub-w1", subtitle="75 observed resources • swedencentral"))
add(zone(478, 130, 410, 440, "rg-spoke", kind="rg", zone_id="rg-spoke", parent_id="sub-w1"))
add(zone(494, 174, 378, 380, "vnet-spoke", kind="vnet", zone_id="vnet-spoke", parent_id="rg-spoke", subtitle="10.20.1.0/24"))
add(zone(510, 226, 346, 96, "snet-app", kind="subnet", zone_id="snet-app", parent_id="vnet-spoke", subtitle="10.20.1.0/26"))
add(zone(510, 336, 346, 96, "snet-pe", kind="subnet", zone_id="snet-pe", parent_id="vnet-spoke", subtitle="10.20.1.64/26 • 4 PEs"))
add(zone(510, 446, 346, 96, "snet-sqlmi", kind="subnet", zone_id="snet-sqlmi", parent_id="vnet-spoke", subtitle="10.20.1.128/26"))

add(zone(930, 130, 392, 440, "rg-university", kind="rg", zone_id="rg-app", parent_id="sub-w1"))
add(tile(1030, 244, "app", "App Service", node_id="app-w1", parent_id="rg-app", sublabel="P0v3 • Public ON"))
add(tile(1220, 244, "ai", "App Insights", node_id="ai-w1", parent_id="rg-app", sublabel="Diag → hub LAW"))
add(tile(1030, 386, "pe", "4 Private Targets", node_id="pe-w1", parent_id="rg-app", sublabel="ACR, KV, Blob, SB"))
add(tile(1220, 386, "sqlmi", "SQL Managed Instance", node_id="sqlmi-w1", parent_id="rg-app", sublabel="GP 4vC • LRS"))

add(zone(478, 592, 844, 244, "rg-datacenter", kind="rg", zone_id="rg-dc", parent_id="sub-w1", subtitle="vnet-datacenter • 10.10.1.0/24"))
add(tile(640, 704, "vm", "2 Datacenter VMs", node_id="vm-dc", parent_id="rg-dc", sublabel="Std HDD"))
add(tile(900, 704, "arcsql", "Arc SQL Server", node_id="arc-dc", parent_id="rg-dc", sublabel="Disconnected"))
add(tile(1160, 704, "bas", "Bastion & NAT", node_id="bas-dc", parent_id="rg-dc", sublabel="Standard"))

# Sibling subscriptions (right)
add(zone(1390, 74, 500, 476, "Workload 02 Subscription", kind="sub", zone_id="sub-w2", subtitle="79 resources • unpeered • region drift"))
add(zone(1408, 130, 464, 248, "rg-arcbox", kind="rg", zone_id="rg-arcbox", parent_id="sub-w2", subtitle="ArcBox-VNet • 0 peerings"))
add(tile(1525, 242, "arc-machines", "Arc Servers & SQL", node_id="arc-w2", parent_id="rg-arcbox", sublabel="5 offline • 2 SQL"))
add(tile(1755, 242, "bas", "Client VM & Bastion", node_id="bas-w2", parent_id="rg-arcbox", sublabel="Isolated LAW"))
add(zone(1408, 394, 464, 140, "rg-azmig (DRIFT)", kind="rg", zone_id="rg-mig", parent_id="sub-w2", subtitle="16 resources in northeurope"))
add(tile(1640, 464, "rsv", "Azure Migrate & Vault", node_id="mig-w2", parent_id="rg-mig", sublabel="Region drift"))

add(zone(1390, 574, 500, 280, "Workload 03 Subscription", kind="sub", zone_id="sub-w3", subtitle="3 resources • dormant / governance only"))
add(tile(1540, 704, "law", "mcaps-la", node_id="law-w3", parent_id="sub-w3", sublabel="westus2 • 30d"))
add(tile(1740, 704, "mon", "AG & NetWatcher", node_id="mon-w3", parent_id="sub-w3", sublabel="No VNets"))

# Numbered orthogonal flows in dedicated corridors
add(flow([(376, 266), (435, 266), (435, 274), (494, 274)], step=1, style="private", bidirectional=True, source_id="vnet-hub", target_id="vnet-spoke"))
add(flow([(376, 290), (435, 290), (435, 704), (478, 704)], step=2, style="private", bidirectional=True, source_id="vnet-hub", target_id="rg-dc"))
add(flow([(220, 434), (220, 354)], step=3, style="dns", source_id="dns-hub", target_id="vnet-hub"))
add(flow([(856, 274), (910, 274), (910, 244), (990, 244)], step=4, style="private", source_id="snet-app", target_id="app-w1"))
add(flow([(856, 386), (990, 386)], step=5, style="private", source_id="snet-pe", target_id="pe-w1"))
add(flow([(856, 494), (1220, 494), (1220, 444)], step=6, style="private", source_id="snet-sqlmi", target_id="sqlmi-w1"))
add(flow([(1030, 304), (1030, 344)], step=7, style="async", source_id="app-w1", target_id="pe-w1"))

# Compact Dataflow & epistemic caveat key (<= 10% canvas height)
add(dataflow_key(30, 874, 1860, [
    (1, "Observed Connected peering: vnet-hub ↔ vnet-spoke (private DNS via hub)."),
    (2, "Observed Connected peering: vnet-hub ↔ vnet-datacenter."),
    (3, "Observed 4 Private DNS zones linked to vnet-hub (resolution unverified)."),
    (4, "Observed App Service VNet integration to snet-app (public access ON)."),
    (5, "Observed 4 Private Endpoints in snet-pe (ACR, KV, Blob, Service Bus)."),
    (6, "Observed SQL MI delegated subnet binding in snet-sqlmi."),
    (7, "Unverified runtime app-to-data path; ARM config does not prove reachability."),
], title="Observed Topology & Evidence Boundaries (solid = observed ARM config; dashed = unverified runtime)", cols=2))

finish("agent-output/my-project/assets/03-des-diagram", "Existing-State Multi-Subscription Architecture", style="aac")
```

---

## 6. AAC Hub-Spoke & Observability Reference (`tile` + `zone` + Numbered `flow`)

Preferred style for technical design (`03-des-diagram`), runtime (`04-runtime-diagram`), and as-built (`07-ab-diagram`) diagrams. Uses bare official Azure icons (`tile`), neutral boundaries (`zone`), thin orthogonal connectors with numbered badges (`flow`), and a matching `dataflow_key`.

```python
import sys
from pathlib import Path

import os
_ROOT = os.environ.get("APEX_DIAGRAMS_ROOT") or os.environ.get("APEX_PLUGIN_ROOT") or os.environ.get("PLUGIN_ROOT")
_CHOME = Path(os.environ["COPILOT_HOME"]) if os.environ.get("COPILOT_HOME") else (Path.home() / ".copilot")
_SCRIPTS = next(p for p in [
    *( [Path(_ROOT) / "skills/apex-python-diagrams/scripts", Path(_ROOT) / "plugins/apex-diagrams/skills/apex-python-diagrams/scripts", Path(_ROOT).parent / "apex-diagrams/skills/apex-python-diagrams/scripts"] if _ROOT else [] ),
    *sorted((_CHOME / "installed-plugins").glob("*/apex-diagrams/skills/apex-python-diagrams/scripts")),
    *sorted((Path.home() / ".copilot/installed-plugins").glob("*/apex-diagrams/skills/apex-python-diagrams/scripts")),
    Path("plugins/apex-diagrams/skills/apex-python-diagrams/scripts"),
    Path("plugins/apex/skills/apex-python-diagrams/scripts"),
    Path(".github/skills/apex-python-diagrams/scripts"),
] if p.is_dir())
sys.path.insert(0, str(_SCRIPTS.resolve()))
from dlib import *  # noqa: E402, F403

reset()

# Hybrid on-premises edge
add(zone(36, 92, 230, 748, "On-Premises DC", kind="onprem", zone_id="onprem", subtitle="Hybrid & Arc agents"))
add(tile(151, 250, "arc-machines", "Arc-Enabled Servers", node_id="arc-srv", parent_id="onprem", sublabel="AMA + probes"))

# Primary Azure Region
add(zone(300, 92, 1290, 748, "Azure Region: Sweden Central", kind="region", zone_id="reg-swc"))

# Connectivity Hub VNet
add(zone(324, 144, 410, 672, "Hub VNet", kind="vnet", zone_id="vnet-hub", parent_id="reg-swc", subtitle="10.0.0.0/16"))
add(zone(344, 200, 370, 150, "GatewaySubnet", kind="subnet", zone_id="snet-gw", parent_id="vnet-hub", subtitle="10.0.0.0/26"))
add(tile(440, 266, "vpngw", "VPN / ER Gateway", node_id="gw", parent_id="snet-gw"))
add(tile(620, 266, "fw", "Hub Firewall", node_id="fw", parent_id="snet-gw"))
add(zone(344, 374, 370, 170, "snet-private-endpoints", kind="subnet", zone_id="snet-hub-pe", parent_id="vnet-hub", subtitle="10.0.2.0/24"))
add(tile(440, 452, "privatelink", "AMPLS Endpoint", node_id="ampls", parent_id="snet-hub-pe"))
add(tile(620, 452, "dnsresolver", "DNS Private Resolver", node_id="dnsr", parent_id="snet-hub-pe", sublabel="privatelink.monitor"))
add(tile(529, 690, "network-watcher", "VNet Flow Logs", node_id="nw", parent_id="vnet-hub", sublabel="Traffic Analytics"))

# Workload Spoke VNet
add(zone(764, 144, 350, 672, "Workload Spoke VNet", kind="vnet", zone_id="vnet-spoke", parent_id="reg-swc", subtitle="10.1.0.0/16"))
add(zone(784, 200, 310, 260, "snet-app", kind="subnet", zone_id="snet-app", parent_id="vnet-spoke", subtitle="10.1.1.0/24"))
add(tile(865, 290, "app", "App Service", node_id="app", parent_id="snet-app", sublabel="OTel SDK"))
add(tile(1015, 290, "vm", "Workload VMs", node_id="vm", parent_id="snet-app", sublabel="AMA + VM Insights"))
add(zone(784, 488, 310, 300, "snet-pe", kind="subnet", zone_id="snet-pe", parent_id="vnet-spoke", subtitle="10.1.2.0/24"))
add(tile(865, 590, "sqldb", "Azure SQL DB", node_id="sql", parent_id="snet-pe"))
add(tile(1015, 590, "kv", "Key Vault", node_id="kv", parent_id="snet-pe"))
add(tile(940, 725, "azfiles", "Azure Files", node_id="files", parent_id="snet-pe"))

# Management & Security Subscriptions
add(zone(1144, 144, 422, 340, "Management Subscription", kind="sub", zone_id="sub-mgmt", parent_id="reg-swc"))
add(tile(1245, 245, "dcr", "Data Collection Rules", node_id="dcr", parent_id="sub-mgmt", sublabel="Stream split"))
add(tile(1455, 245, "law", "Ops Log Analytics", node_id="law-ops", parent_id="sub-mgmt"))
add(tile(1245, 390, "grafana", "Managed Grafana", node_id="graf", parent_id="sub-mgmt"))
add(tile(1455, 390, "alerts", "AMBA Alerts", node_id="alerts", parent_id="sub-mgmt"))

add(zone(1144, 512, 422, 304, "Security Subscription", kind="sub", zone_id="sub-sec", parent_id="reg-swc"))
add(tile(1255, 650, "sentinel", "Microsoft Sentinel", node_id="sent", parent_id="sub-sec", sublabel="Security LAW"))
add(tile(1455, 650, "defender", "Defender for Cloud", node_id="mdc", parent_id="sub-sec"))

# Separate DR Region
add(zone(1624, 92, 260, 748, "DR Region", kind="region", zone_id="reg-dr", subtitle="Germany West Central"))
add(tile(1754, 245, "law", "DR Log Analytics", node_id="law-dr", parent_id="reg-dr", sublabel="Outage-independent"))
add(tile(1754, 430, "service-health", "Service Health", node_id="sh", parent_id="reg-dr", sublabel="Regional alerts"))

# Numbered orthogonal flows
add(flow([(210, 250), (390, 250)], step=1, style="private", source_id="arc-srv", target_id="gw"))
add(flow([(490, 266), (570, 266)], step=2, style="sync", source_id="gw", target_id="fw"))
add(flow([(620, 318), (620, 360), (440, 360), (440, 408)], step=3, style="private", source_id="fw", target_id="ampls"))
add(flow([(495, 452), (565, 452)], style="dns", source_id="ampls", target_id="dnsr"))
add(flow([(764, 452), (724, 452), (724, 560), (440, 560), (440, 505)], step=4, style="tel", source_id="vnet-spoke", target_id="ampls"))
add(flow([(395, 452), (334, 452), (334, 124), (1245, 124), (1245, 200)], step=5, style="private", source_id="ampls", target_id="dcr"))
add(flow([(1300, 245), (1400, 245)], step="6a", style="tel", source_id="dcr", target_id="law-ops"))
add(flow([(1292, 272), (1355, 272), (1355, 500), (1255, 500), (1255, 605)], step="6b", style="async", source_id="dcr", target_id="sent"))
add(flow([(1510, 245), (1695, 245)], step=7, style="async", source_id="law-ops", target_id="law-dr"))

# Matching Dataflow key
add(dataflow_key(36, 862, 1848, [
    (1, "On-premises Arc servers stream AMA telemetry & probes over VPN/ExpressRoute."),
    (2, "Hub firewall inspects hybrid traffic before routing to private endpoints."),
    (3, "Telemetry enters Azure Monitor Private Link Scope (AMPLS) resolved via Hub Private DNS."),
    (4, "Spoke workload VMs, App Service, and PaaS diagnostics send telemetry privately via AMPLS."),
    (5, "Data Collection Rules (DCR) filter and split operational vs. security streams."),
    ("6a", "Operational logs and APM route to Ops Log Analytics, Grafana, and AMBA alerts."),
    ("6b", "Security events route to Microsoft Sentinel & Defender for Cloud."),
    (7, "Critical platform alerts replicate to an independent DR Region workspace."),
], cols=2))

finish(
    "agent-output/my-project/assets/03-des-diagram",
    "Hub-Spoke Full-Stack Observability Architecture",
    description="AAC-style hub-spoke observability topology with AMPLS, DCR stream split, Sentinel, and DR workspace.",
    style="aac",
)
```

---

## Layout Checklist Before Calling `finish()`

1. **Zero `WARN overflow:` output**: Run the `.py` script and verify stdout has no `WARN overflow:` lines. Wrap long text or widen the container.
2. **20px+ sibling gap**: Leave clear whitespace between sibling tiles/cards and reserve dedicated horizontal/vertical corridors for connectors (`flow` / `arr`).
3. **Boundary vs. connector semantics**: Containment is always a boundary box (`zone`, `sub`, `rg`, `box`); relationships/flows are always directed connectors (`flow` / `arr`).
4. **Legend & footer**: For AAC diagrams, pair numbered `flow(..., step=...)` arrows with `dataflow_key(...)`. For executive slides, include only the connector kinds actually used. Keep the default `footer="APEX"` unless a project-specific footer is requested.
