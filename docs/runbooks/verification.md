# Voice Control: CI und Sicherheitsprüfungen

Die [CI-Definition](../../.github/workflows/verify.yml) startet bei Pull Requests gegen main und bei Pushes auf main. Sie verlangt keine Projektsecrets, verwendet keine Produktionsendpunkte und hat nur lesenden Repository-Zugriff. Der Workflow ist lokal vorbereitet; GitHub-Runs und Pflichtchecks sind erst nach Veröffentlichung und Überprüfung eingerichtet.

| Job | Prüft | Was er nicht prüft |
| --- | --- | --- |
| Dashboard types and tests | Lockfile-Installation ohne Lifecycle-Skripte, Wrangler-Typen, TypeScript und Node-Tests mit fiktiven Daten | Kein Deploy, keine echten Ressourcen, kein LiveKit-/SIP-Test |
| Python and n8n reference syntax | Alle Python-Referenzen per AST und JavaScript-Helfer per Node-Syntaxcheck, ohne Code auszuführen | Keine Workflow-Validierung gegen n8n; keine Workflow-Definitionen in diesem Snapshot |
| npm dependency audit | Laufzeit- und Entwicklungspakete im Dashboard-Lockfile; blockiert ab moderate, auch bei Aufruffehler | Nur bekannte Advisories; keine vollständige Sicherheitsprüfung |
| Gitleaks history scan | Erreichbare Git-Historie inkl. Checkout des PRs mit redigierter Ausgabe; explizite Standardregeln, keine Inline- oder Repo-Ausnahmen | Keine Garantie gegen alle Geheimnisse oder personenbezogene Daten |
| GitHub Actions lint | Workflow-Schema, Ausdrücke und Action-Eingaben per actionlint | Kein Ersatz für einen erfolgreichen GitHub-Runner-Lauf |

Die GitHub-Actions sind auf verifizierte Upstream-Commits gepinnt. Gitleaks und actionlint werden aus den offiziellen Releases geladen und vor Ausführung gegen die fest eingetragenen SHA-256-Werte geprüft. Ein Update braucht Review von Version, Herkunft und Hash. Keine Uploads mit Rohfunden. npm audit übermittelt Paketnamen und Versionen an das npm-Registry.

## Lokal (Node 22.24.0)

Im Ordner dashboard: npm ci --ignore-scripts --no-audit --no-fund, dann npm run check. Wrangler-Typgenerierung kann einen lokalen Loopback-Port benötigen. Sie startet keinen öffentlichen Worker. Tests für den Standard-Worker ersetzen fetch und prüfen Sperre, lokale Demo und den Weiterleitungsfehler ohne Providerzugriff.

Mit Gitleaks 8.30.1: gitleaks git --log-opts='--all' --redact=100 --ignore-gitleaks-allow --gitleaks-ignore-path /dev/null . prüft vorhandene Commits; gitleaks dir mit den gleichen Redaktions-/Ignore-Optionen prüft neue, noch nicht versionierte Dateien. actionlint 1.7.12 im Repo-Wurzelordner prüft die Workflow-Datei. Lokal meldet es ubuntu-26.04 als unbekannt; der CI-Job bildet das Label vorher nur im Checkout und nur als einziges Label auf ubuntu-24.04 ab.

## pip-audit: bewusst nicht aktiv

Die Python-Referenzdateien benutzen Standardbibliothek und relative Imports; es gibt kein Python-Paketmanifest, keinen Lock und keine externen Python-Abhängigkeiten für dieses Produkt. Ein Audit der Runner-Umgebung, ein leeres Requirements-File oder eine künstliche Abhängigkeit wäre kein Projektcheck. Wenn ein echtes Python-Modul mit externen Abhängigkeiten eingeführt wird: Manifest und Lock aufnehmen und einen isolierten CI-Job mit gepinntem pip-audit und striktem Audit des echten Dependency-Satzes einrichten (etwa pip-audit --strict --require-hashes --no-deps -r requirements.lock für ein vollständig gepinntes, gehashtes Requirements-Lock). Den Job erst nach erfolgreichem Lauf als Pflichtcheck werten. [PyPA: pip-audit](https://github.com/pypa/pip-audit#usage)

## Graphify: externe GitHub-App, noch nicht abgenommen

Keine YAML-Platzhalterprüfung. Der Graphify-Workspace ist erreichbar, aber der Zielname wurde bei der lesenden Repo-Suche nicht gefunden. Daraus lässt sich weder eine fehlende GitHub-Installation noch die Wirksamkeit einer Repo-Freigabe ableiten. In GitHub bei der bestehenden [Graphify Labs App](https://github.com/apps/graphify-labs) die Installation und Repository-Auswahl prüfen. Falls nötig, nach separater Owner-Freigabe nur VC_FullFunction hinzufügen und den Workspace verknüpfen. Angeforderte Berechtigungen: Metadata/Issues/Members lesen, Contents/Pull requests/Checks schreiben. Schreibrechte sind Teil des App-Profils, auch wenn nur Reviews gewünscht sind. Keine App-Credentials in CI anlegen und keine vorgeschlagenen Fixes automatisch anwenden.

Danach auf den ersten Index des Default-Branches warten. In einem genehmigten, nicht als Draft markierten Pilot-PR den Check am konkreten Head-Commit verifizieren; bei neuem Commit den Review gemäß Hersteller mit @graphify review erneut anstoßen und Graphify Formal Verification getrennt betrachten. Erst nach beobachtetem Check entscheiden, ob er Pflichtcheck werden soll. Die Codegraph-Abdeckung ersetzt weder die Tests noch die manuelle Prüfung von Provider- und Workflow-Verträgen. [GitHub-Integration](https://docs.graphify.com/integrations/github) · [Berechtigungen](https://docs.graphify.com/platform/support/security)

Die Kosten-Konfigurationsschlüssel werden gegen den [lokalen Dashboard-Vertrag](../../dashboard/cost-config.md) geprüft, nicht gegen das absichtlich ausgelassene Airtable-Schema.
