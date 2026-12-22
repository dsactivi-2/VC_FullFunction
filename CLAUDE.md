@AGENTS.md

# Voice Control

- Nur in dsactivi-2/VC_FullFunction arbeiten. StepSales_v2 bleibt lesende Referenz.
- dashboard/ enthält den Worker, die Browser-Oberfläche und den fiktiven Mock. Der Standard-Worker lässt nur die ausdrücklich aktivierte lokale Demo zu. Diese Grenze nicht für Tests lockern.
- agent/src/ und n8n/workflows/src/lib/ sind Referenzlogik ohne startfähigen Agent oder Workflow-Trigger.
- Im Dashboard mit Node 22.24.0 und Lockfile arbeiten: npm ci --ignore-scripts, danach npm run check. Für Scope, Security-Checks und offene Integrationen siehe [CI-Runbook](docs/runbooks/verification.md).
- Keine echten Kundendaten, Zugangsdaten, Deployments oder Anrufe. Änderungen an der Offline-Grenze mit synthetischen Tests belegen.
