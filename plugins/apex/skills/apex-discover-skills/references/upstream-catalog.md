# Upstream Companion Skills Catalog (`microsoft/azure-skills`)

Curated index of skills in `microsoft/azure-skills` that are **not** bundled in APEX (either app/SDK-focused or specialist domain add-ons).

## Top-Level App & AI SDK Skills (`skills/<skill-name>`)

Install individually via [install/per-skill.md](install/per-skill.md) using `https://github.com/microsoft/azure-skills/tree/main/skills/<skill-name>`:

| Skill | Scope | Raw `SKILL.md` URL |
| --- | --- | --- |
| `microsoft-foundry` | End-to-end Microsoft Foundry agents, models, batch evals, prompt optimization, fine-tuning, and Foundry projects | `https://raw.githubusercontent.com/microsoft/azure-skills/main/skills/microsoft-foundry/SKILL.md` |
| `azure-ai` | Build and troubleshoot Azure AI Search, Speech, Document Intelligence, Content Understanding, Translator, Language, Vision, Face, Content Safety, and OpenAI SDK apps | `https://raw.githubusercontent.com/microsoft/azure-skills/main/skills/azure-ai/SKILL.md` |
| `appinsights-instrumentation` | Instrument web applications with Azure Application Insights SDKs and OpenTelemetry | `https://raw.githubusercontent.com/microsoft/azure-skills/main/skills/appinsights-instrumentation/SKILL.md` |
| `azure-appservice-deploy` | Code-only deployment to Linux Azure App Service (Python, Node.js, .NET, Java, PHP) | `https://raw.githubusercontent.com/microsoft/azure-skills/main/skills/azure-appservice-deploy/SKILL.md` |
| `azure-messaging` | Troubleshoot Azure Messaging SDKs for Event Hubs and Service Bus | `https://raw.githubusercontent.com/microsoft/azure-skills/main/skills/azure-messaging/SKILL.md` |

## Specialist Plugin Skills (`.github/plugins/<plugin-dir>/skills/<skill-name>`)

Prefer per-skill install using `https://github.com/microsoft/azure-skills/tree/main/.github/plugins/<plugin-dir>/skills/<skill-name>`:

| Plugin Directory (`plugin.json` name) | Skills | When Relevant |
| --- | --- | --- |
| `aks-skills` (`aks-skills`) | `aks-gpu-inference`, `aks-network-capture`, `aks-known-issues`, `aks-cost-optimization`, `aks-troubleshooting`, `azure-search-nav` | Day-2 AKS GPU inference incidents or live packet capture beyond `apex-azure-diagnostics` / `apex-airunway-aks-setup` |
| `azure-local-skills` (`azure-local-skills`) | `azure-local`, `azure-local-multi-rack` | Azure Local (formerly Azure Stack HCI) single-cluster or multi-rack deployments |
| `foundry-iq-skills` (`foundry-iq-skills`) | `foundry-iq` | Foundry IQ ontology, entity, topic-graph, and grounding workflows |
| `azure-kusto-graph-skills` (`azure-kusto-graph-skills`) | `azure-kusto-graph`, `azure-kusto-irql`, `azure-kusto-irql-graph` | Kusto Graph semantics and IRQL queries beyond standard KQL (`apex-azure-kusto`) |
| `azure-observability` (`azure-observability`) | `assess-observability-health`, `connect-observability`, `troubleshoot-observability`, `verify-observability-fix` | End-to-end app observability wiring beyond `apex-azure-diagnostics` |
| `azure-support` (`azure-support`) | `azure-support` | Azure Support ticket creation and management |
