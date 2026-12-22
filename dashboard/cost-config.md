# Kostenkonfiguration des Dashboards

Dies ist der lokale Dashboard-Vertrag, **kein** Airtable-Schema und kein Abgleich mit einer Live-Base. Er listet nur die von der Auswertung verstandenen Schlüssel; er enthält keine Preise, Budgets, Ressourcen-IDs oder Zugangsdaten. Fehlende Werte bleiben unbekannt; ohne Budget gibt es keinen Budgetalarm. Die lokale Demo darf keine Daten bei Providern abrufen.

| Schlüssel | Bedeutung |
| --- | --- |
| kosten_livekit_usd_je_min | LiveKit-Kosten in USD pro Minute |
| kosten_telefonie_usd_je_min | Telefoniekosten in USD pro Minute |
| kosten_openai_usd_je_min | Modellkosten in USD pro Minute |
| kosten_stripe_prozent | Variable Stripe-Gebühr als Prozentwert |
| kosten_stripe_fix_eur | Fixe Stripe-Gebühr in EUR pro Zahlung |
| budget_livekit_usd_monat | Monatliches LiveKit-Budget in USD |
| budget_telefonie_usd_monat | Monatliches Telefoniebudget in USD |
| budget_openai_usd_monat | Monatliches Modellbudget in USD |
| budget_apify_usd_monat | Monatliches Apify-Budget in USD |
| budget_theirstack_credits_monat | Monatliches TheirStack-Budget in Credits |
| budget_stripe_eur_monat | Monatliches Stripe-Budget in EUR |
| budget_warnstufen_prozent | Zwei aufsteigende Warngrenzen in Prozent |
