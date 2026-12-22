# Herkunft und Abgrenzung des ersten Snapshots

Quelle: [StepSales_v2, Commit f8c546d](https://github.com/dsactivi-2/StepSales_v2/commit/f8c546de994325d1fffa9e83bce02b49c114dc26). Nur explizit ausgewählte lokale Dateien mit passenden Git-Blob-Prüfsummen wurden als Eingabe benutzt. Der Snapshot übernimmt weder die Git-Historie noch ungeprüfte lokale Abweichungen. Die Übernahme ausgewählter Quell- und Testdateien wurde vom Auftraggeber genehmigt; eine allgemeine Open-Source-Lizenz des Originalprojekts wurde nicht festgestellt und wird hier nicht behauptet.

## Enthalten

- Dashboard: Worker-Quellen, Browser-Oberfläche und Übersetzungen, lokaler Mock, ausgewählte Tests und die npm-Abhängigkeitsdeklarationen samt Lockfile.
- Agent: eigenständige Python-Referenzmodule für Gesprächs- und Kampagnenmetadaten, DNC-/Menschenwunsch-Erkennung und Strategien. Kein Agent-Entrypoint und kein SDK- oder SIP-Setup.
- n8n: reine JavaScript-Referenzfunktionen für Lead-Verarbeitung und Backfill. Keine Workflow-Definitionen, Trigger oder Zugangsdaten.
- Neue Arbeitsregeln, Offline-Doku und lokale Wrangler-Konfiguration.

## Bewusste Änderungen

Tabellen- und Interface-Kennungen wurden konsistent durch fiktive Mock-Kennungen ersetzt. Die Wrangler-Konfiguration hat keine Domain, Preview-URL, Remote-Bindung oder Produktionswerte; der Worker-Einstieg ist auf die lokale Mock-Origin begrenzt und verwirft geerbte Provider-Bindings. Tests, die ausschließlich den ausgelassenen Dispatcher oder das originale Airtable-Schema vergleichen, wurden nicht portiert; die lokalen Verhaltenstests bleiben erhalten. Verweise auf ursprüngliche ADRs/Issues in Quellkommentaren sind Herkunftshinweise, keine Betriebsfreigaben.

## Nicht enthalten

Originale Betriebsdoku, Schemaexport, Recherchedatei mit ungeklärtem LinkedIn-Identifier, produktive Airtable-/Cloudflare-/LiveKit-/SIP-Zuordnungen, GitHub-Automationen, Plugins, Deploy- und Simulationsdateien, Zugangsdaten, Medien/Binärdateien, echte Leads und Gesprächsdaten. TheirStack- und Kampagnenimport-Helfer wurden ebenfalls nicht übernommen: deren externe Katalogdaten bzw. produktive Rollenannahmen gehören nicht in diese Baseline.

## Drittbestandteile

npm-Pakete werden nicht mitkopiert, nur ihre Referenzen und Lockfile-Metadaten. Maßgeblich bleiben die jeweiligen Paketlizenzen; insbesondere ist die spätere Distribution eines Bundles separat zu prüfen. Keine Font-, Medien- oder sonstigen Drittdateien wurden übernommen. Für künftige Übernahmen Herkunft und Lizenz pro Bestandteil prüfen. Das öffentliche Repo erteilt mit diesem Snapshot keine zusätzliche Lizenz.
