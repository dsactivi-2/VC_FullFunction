# ruff: noqa: E501  (deutsche Gesprächstexte, bewusst nicht umgebrochen)
"""Quellenabhängige Gesprächsstrategien – seit #210 nur noch Entwurf für Kampagne 1 (ADR-0015, docs/lead-intelligence/SALES_STRATEGY_DESIGN.md).

Vertrauenswürdiger Inhalt aus dem Repo, keine Daten aus Anzeigen. Eine Strategie *spezialisiert*
den Basis-Gesprächsablauf (agent-pack/02); Compliance-Regeln und Fakten aus kanaele_empfehlen gelten
immer und werden von hier nie überschrieben. Texte vom Owner freigegeben (D6, 2026-11-30).
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .call_context import DEFAULT_STRATEGY

STRATEGY_VERSION = "2026-12-22.1"

# Gilt für jede Strategie (SALES_STRATEGY_DESIGN §3 prohibited_claims).
COMMON_PROHIBITED = (
    "Keine Behauptung, die Person sei unzufrieden oder ihre Suche laufe schlecht.",
    "Keine Aussagen über Bewerberzahlen, Klicks oder Erfolgsquoten.",
    "Kein Schlechtreden von Jobportalen oder Wettbewerbern.",
    "Keine Firmeninfos nennen, die nicht in den Lead-Daten stehen.",
)


@dataclass(frozen=True)
class Strategy:
    id: str
    title: str
    objective: str
    opening_angle: str
    questions: tuple[str, ...]
    positioning: str
    objections: dict[str, str] = field(default_factory=dict)
    prohibited: tuple[str, ...] = ()


STRATEGIES: dict[str, Strategy] = {
    s.id: s
    for s in (
        Strategy(
            id="default_v1",
            title="Standard",
            objective="Bedarf verstehen und passende Kanäle empfehlen.",
            opening_angle="Anlass ist die aktuelle Stellenanzeige der Firma.",
            questions=(),
            positioning="Zusätzliche Reichweite für die offene Stelle auf weiteren Jobportalen.",
        ),
        Strategy(
            id="indeed_v1",
            title="Indeed",
            objective="Zeigen, dass spezialisierte Portale zusätzlich zu Indeed passende Bewerber bringen können.",
            opening_angle="„Ich habe gesehen, dass Sie aktuell eine Stelle ausgeschrieben haben – unter anderem auf Indeed.“",
            questions=(
                "„Wie zufrieden sind Sie bisher mit dem Rücklauf auf die Anzeige?“",
                "„Kommen die Bewerbungen eher in der Menge oder auch in der Qualität, die Sie brauchen?“",
            ),
            positioning="Ergänzung zu Indeed, kein Ersatz: mehr Sichtbarkeit bei Fachkräften, die gezielt auf Fachportalen suchen.",
            objections={
                "Indeed reicht uns": "„Verstehe. Darf ich fragen, wie viele passende Bewerbungen bisher reingekommen sind?“",
            },
        ),
        Strategy(
            id="stepstone_v1",
            title="StepStone",
            objective="Zusätzliche Reichweite neben einem bezahlten Premiumportal zeigen; Angebot oder Zweittermin.",
            opening_angle="„Sie setzen ja schon auf StepStone – viele Firmen ergänzen das mit weiteren Portalen, um mehr passende Kandidaten zu erreichen. Wie läuft es bei Ihnen bisher?“",
            questions=(
                "„Wie dringend ist die Besetzung?“",
                "„Nutzen Sie neben StepStone noch weitere Kanäle?“",
            ),
            positioning="Ergänzung, nicht Ersatz: die StepStone-Investition bleibt, die Stelle wird zusätzlich breiter sichtbar.",
            objections={
                "Wir haben schon Budget für StepStone": "„Das ist gut investiert. Die Frage ist eher, ob eine Stelle zusätzliche Reichweite braucht – wie dringend ist die Besetzung?“",
            },
        ),
        Strategy(
            id="jobboard_generic_v1",
            title="Jobbörse allgemein",
            objective="Bedarf und bisherige Kanäle klären, Reichweite über mehrere Portale anbieten.",
            opening_angle="Anlass ist die aktuelle Anzeige auf einem Jobportal.",
            questions=("„Über welche Kanäle suchen Sie aktuell?“",),
            positioning="Eine Anzeige, mehrere passende Portale, ein Ansprechpartner.",
        ),
        Strategy(
            id="regional_v1",
            title="Regionale Jobbörse",
            objective="Regionale und fachliche Reichweite für eine lokale Suche anbieten.",
            opening_angle="„Sie suchen ja gezielt in der Region – ist es schwierig, vor Ort passende Leute zu finden?“",
            questions=("„Wie weit dürfen Bewerber für die Stelle anreisen?“",),
            positioning="Regionale Portale plus Fachportale, damit auch Pendler aus dem Umland die Stelle sehen.",
        ),
        Strategy(
            id="career_page_v1",
            title="Karriereseite",
            objective="Sichtbarkeit über die eigene Karriereseite hinaus anbieten.",
            opening_angle="„Ich habe Ihre Stelle auf Ihrer Karriereseite gesehen. Schalten Sie die Anzeigen zusätzlich auf Jobportalen?“",
            questions=("„Wie kommen Bewerber heute auf Ihre Karriereseite?“",),
            positioning="Die Stelle dort zeigen, wo Kandidaten aktiv suchen, ohne eigenen Aufwand je Portal.",
        ),
        Strategy(
            id="multi_source_v1",
            title="Mehrere Portale",
            objective="Effizienz anbieten: ein Ansprechpartner statt vieler Einzelverträge.",
            opening_angle="„Ich sehe Ihre Stelle auf mehreren Portalen. Wie viel Aufwand ist es für Sie, das alles einzeln zu betreuen?“",
            questions=("„Wer kümmert sich bei Ihnen um die Anzeigen?“",),
            positioning="Ein Ansprechpartner und eine Rechnung statt mehrerer Verträge; nie behaupten, dass die Suche scheitert.",
        ),
    )
}

# Zusatz bei Signal long_running, unabhängig von der Strategie (SALES_STRATEGY_DESIGN §4).
LONG_RUNNING_HINT = (
    "Die Anzeige ist schon länger online. Frage höchstens neutral: „Die Anzeige ist schon eine Weile "
    "online – ist die Stelle noch offen?“ Sag nie, dass die Firma niemanden findet."
)


def get_strategy(strategy_id: str | None) -> Strategy:
    """Unbekannt oder leer → Standardstrategie (fail-safe, nie Abbruch)."""
    return STRATEGIES.get(strategy_id or "", STRATEGIES[DEFAULT_STRATEGY])


# Einsatz in Leitfäden (airtable/schema.md, „Übernahme der heutigen Strategien“).
STRATEGY_TO_EINSATZ = {
    "default_v1": "standard",
    "indeed_v1": "indeed",
    "stepstone_v1": "stepstone",
    "jobboard_generic_v1": "jobboerse",
    "regional_v1": "regional",
    "career_page_v1": "karriereseite",
    "multi_source_v1": "mehrere_quellen",
}

# Entwurf für Kampagne 1 (#211): der Satz, der bis #210 fest im Basis-Prompt stand.
KAMPAGNE_1_ENTWURF_ID = "KAMPAGNE_1_ENTWURF"
KAMPAGNE_1_PRODUKT = (
    "StepSales verkauft Multiposting: zusätzliche Reichweite für Stellenanzeigen auf weiteren "
    "Jobportalen."
)


def campaign_from_strategy(strategy_id: str | None) -> dict:
    """Die Strategie als ``campaign``-Objekt des Dispatch-Vertrags (#210).

    Nur für den Web-Test, die Tests und als Vorlage für die Leitfäden von Kampagne 1 (#211).
    Echte Anrufe bekommen die Kampagne aus Airtable über den Dispatcher (#212).
    """
    s = get_strategy(strategy_id)
    return {
        "id": KAMPAGNE_1_ENTWURF_ID,
        "name": "Kampagne 1 (Entwurf aus dem Code)",
        "produkt": KAMPAGNE_1_PRODUKT,
        "leitfaden": {
            "name": f"Multiposting – {s.title}",
            "einsatz": STRATEGY_TO_EINSATZ[s.id],
            "version": STRATEGY_VERSION,
            "ziel": s.objective,
            "einstieg": s.opening_angle,
            "positionierung": s.positioning,
            "fragen": list(s.questions),
            "einwaende": [f"{k} => {v}" for k, v in s.objections.items()],
            "verboten": list(s.prohibited),
            "rabatt_modus": "nie_als_einstieg",
        },
    }
