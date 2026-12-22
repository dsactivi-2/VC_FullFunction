# Voice Control

Unabhängiger Startstand für das StepSales-Callcenter-CRM, mit Dashboard-Code und ausgewählten Referenzmodulen. **Keine Produktivanbindung.** Der veröffentlichte Worker-Einstieg erlaubt nur die ausdrücklich eingeschaltete lokale Mock-Demo und lässt keine Requests an externe Systeme durch. Der Mock ändert nur Arbeitsspeicher und enthält fiktive Daten.

## Lokale Entwicklung (nach separater Einrichtung der Abhängigkeiten)

Voraussetzung: Node.js 22.18 oder neuer und die im Dashboard-Lockfile festgelegten Abhängigkeiten.

1. Im Ordner dashboard die Abhängigkeiten aus dem Lockfile vorbereiten: npm ci --ignore-scripts.
2. In einem lokalen Terminal npm run mock starten (Loopback, Port 8799).
3. In einem zweiten lokalen Terminal npm run dev starten und den angezeigten localhost-Port öffnen.
4. Für Dashboard-Tests npm test verwenden. Mit npm run typecheck können zusätzlich die Worker-Typen geprüft werden.

Keine Portweiterleitung des Mocks, keine realen Daten und keine Zugangsdaten für die Demo verwenden. Mock-Tabellenkennungen sind synthetisch. Das UI kann Teständerungen schreiben, löst aber keine n8n-, Telefonie- oder anderen Provider-Aufträge aus.

Die enthaltenen Agent- und Workflow-Module sind Referenzlogik, keine vollständigen Anwendungen. Umfang, Herkunft und Auslassungen: [Snapshot-Dokumentation](docs/SNAPSHOT.md).
