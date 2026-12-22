"""Kampagne im Dispatch-Vertrag (ADR-0028, #210).

Der Dispatcher legt die Kampagne mit ihrem Leitfaden in die Job-Metadaten (Feld ``campaign``).
Der Agent liest Airtable nicht selbst (ADR-0011). Die Texte kommen aus den Tabellen
``Kampagnen`` und ``Leitfäden``; schreiben darf sie nur, wer die Base bearbeiten darf. Sie sind
Anweisungen an die Agentin, werden aber trotzdem begrenzt und bereinigt (eine Zeile je Eintrag).

Fail-closed: Fehlt die Kampagne bei einem ausgehenden Anruf oder ist sie ungültig, wird nicht
gewählt (``MetadataError``). Inbound bekommt die Kampagne erst über ``lookup_caller`` (#214).
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass

logger = logging.getLogger(__name__)

# Kampagnen-ID wie in airtable/schema.md: Großbuchstaben, Ziffern, Unterstrich, 3 bis 40 Zeichen.
CAMPAIGN_ID = re.compile(r"^[A-Z0-9_]{3,40}$")
LEITFADEN_VERSION = re.compile(r"^[A-Za-z0-9._-]{1,40}$")
# Textversion der Kampagne (#224), von n8n aus dem Wortlaut gerechnet, z. B. „k1a2b3c4d.a5e6f7a8b“.
TEXTVERSION = re.compile(r"^[a-z0-9.]{1,40}$")
# Werte aus Leitfäden.Einsatz und Leitfäden.Rabatt-Modus (airtable/schema.md).
EINSATZ = frozenset(
    {"standard", "indeed", "stepstone", "jobboerse", "regional", "karriereseite", "mehrere_quellen"}
)
# „aktion_darf_genannt_werden“: je Kampagne erlaubt (Projekt-Owner, 2026-12-22, #229). Wirkt nur
# mit gültiger Aktion (``aktionshinweis``); Standard bleibt „nie_als_einstieg“ (AGENTS.md §5).
AKTION_ERLAUBT = "aktion_darf_genannt_werden"
RABATT_MODI = frozenset({"nie_als_einstieg", AKTION_ERLAUBT})

TEXT_MAX = 600
NAME_MAX = 120
ITEM_MAX = 300
LIST_MAX = 8
OBJECTION_SEP = "=>"


class CampaignError(ValueError):
    """Kampagne fehlt oder ist ungültig."""


@dataclass(frozen=True)
class Leitfaden:
    name: str
    einsatz: str
    version: str
    ziel: str
    einstieg: str
    positionierung: str
    fragen: tuple[str, ...] = ()
    einwaende: tuple[tuple[str, str], ...] = ()
    verboten: tuple[str, ...] = ()
    rabatt_modus: str = "nie_als_einstieg"


@dataclass(frozen=True)
class Campaign:
    id: str
    name: str
    produkt: str
    leitfaden: Leitfaden
    ziel: str | None = None
    aktionshinweis: str | None = None
    # nur Inbound (#214): Kampagnen.Inbound-Bezug und Kampagnen.Inbound-Hinweise
    inbound_bezug: str | None = None
    inbound_hinweise: tuple[str, ...] = ()
    # Kennung der Texte oben (#224); nur für die Nachverfolgung, nie im Prompt
    textversion: str | None = None


def _text(raw: dict, key: str, max_len: int, *, required: bool, where: str) -> str | None:
    value = raw.get(key)
    if value is None or (isinstance(value, str) and not value.strip()):
        if required:
            raise CampaignError(f"{where}.{key} fehlt")
        return None
    if not isinstance(value, str):
        raise CampaignError(f"{where}.{key} ist kein Text")
    text = value.strip()
    if len(text) > max_len:
        # Zu lang heißt: falsch gepflegt. Nicht still kürzen, sonst fehlt der Agentin die Hälfte.
        raise CampaignError(f"{where}.{key} ist länger als {max_len} Zeichen")
    return text


def _textversion(raw: dict) -> str | None:
    """Nur Nachverfolgung: fehlt sie oder ist sie ungültig, läuft der Anruf trotzdem."""
    value = raw.get("textversion")
    if value is None or (isinstance(value, str) and TEXTVERSION.fullmatch(value)):
        return value
    logger.warning("campaign.textversion ungültig, wird ignoriert")
    return None


def _lines(raw: dict, key: str, where: str) -> tuple[str, ...]:
    """Mehrzeiliges Airtable-Feld oder Liste: ein Eintrag je Zeile, leere Zeilen fallen weg."""
    value = raw.get(key)
    if value is None or value == "":
        return ()
    if isinstance(value, str):
        items = value.splitlines()
    elif isinstance(value, list) and all(isinstance(v, str) for v in value):
        items = value
    else:
        raise CampaignError(f"{where}.{key} ist weder Text noch Liste von Texten")
    out = tuple(i.strip() for i in items if i.strip())
    if len(out) > LIST_MAX:
        raise CampaignError(f"{where}.{key} hat mehr als {LIST_MAX} Einträge")
    if any(len(i) > ITEM_MAX for i in out):
        raise CampaignError(f"{where}.{key} hat einen Eintrag über {ITEM_MAX} Zeichen")
    return out


def _objections(raw: dict, where: str) -> tuple[tuple[str, str], ...]:
    out: list[tuple[str, str]] = []
    for line in _lines(raw, "einwaende", where):
        objection, sep, answer = line.partition(OBJECTION_SEP)
        if not sep or not objection.strip() or not answer.strip():
            raise CampaignError(f"{where}.einwaende: Zeile ohne „Einwand => Antwort“")
        out.append((objection.strip(), answer.strip()))
    return tuple(out)


def parse_campaign(raw: object) -> Campaign:
    """Prüft das Feld ``campaign`` der Dispatch-Metadaten. Wirft CampaignError statt zu raten."""
    if raw is None:
        raise CampaignError("campaign fehlt")
    if not isinstance(raw, dict):
        raise CampaignError("campaign ist kein Objekt")
    cid = raw.get("id")
    if not isinstance(cid, str) or not CAMPAIGN_ID.match(cid):
        raise CampaignError("campaign.id fehlt oder ist keine gültige Kampagnen-ID")
    lf = raw.get("leitfaden")
    if not isinstance(lf, dict):
        raise CampaignError("campaign.leitfaden fehlt oder ist kein Objekt")
    w = "campaign.leitfaden"
    version = lf.get("version")
    if not isinstance(version, str) or not LEITFADEN_VERSION.match(version):
        raise CampaignError(f"{w}.version fehlt oder ist ungültig")
    einsatz = lf.get("einsatz") or "standard"
    # erst Typ prüfen: Liste oder Objekt wäre nicht hashbar (TypeError statt CampaignError)
    if not isinstance(einsatz, str) or einsatz not in EINSATZ:
        raise CampaignError(f"{w}.einsatz unbekannt")
    rabatt = lf.get("rabatt_modus") or "nie_als_einstieg"
    if not isinstance(rabatt, str) or rabatt not in RABATT_MODI:
        raise CampaignError(f"{w}.rabatt_modus unbekannt")
    leitfaden = Leitfaden(
        name=_text(lf, "name", NAME_MAX, required=True, where=w) or "",
        einsatz=einsatz,
        version=version,
        ziel=_text(lf, "ziel", TEXT_MAX, required=True, where=w) or "",
        einstieg=_text(lf, "einstieg", TEXT_MAX, required=True, where=w) or "",
        positionierung=_text(lf, "positionierung", TEXT_MAX, required=True, where=w) or "",
        fragen=_lines(lf, "fragen", w),
        einwaende=_objections(lf, w),
        verboten=_lines(lf, "verboten", w),
        rabatt_modus=rabatt,
    )
    return Campaign(
        id=cid,
        name=_text(raw, "name", NAME_MAX, required=True, where="campaign") or "",
        produkt=_text(raw, "produkt", TEXT_MAX, required=True, where="campaign") or "",
        ziel=_text(raw, "ziel", TEXT_MAX, required=False, where="campaign"),
        aktionshinweis=_text(raw, "aktionshinweis", TEXT_MAX, required=False, where="campaign"),
        inbound_bezug=_text(raw, "inbound_bezug", TEXT_MAX, required=False, where="campaign"),
        inbound_hinweise=_lines(raw, "inbound_hinweise", "campaign"),
        leitfaden=leitfaden,
        textversion=_textversion(raw),
    )


def call_labels(c: Campaign) -> tuple[str, str]:
    """Werte für ``Anrufe.Strategie`` und ``Anrufe.Prompt-Version``.

    Prompt-Version ist die Version des Leitfadens, nach „+“ die Textversion der Kampagne (#224)."""
    version = c.leitfaden.version + (f"+{c.textversion}" if c.textversion else "")
    return f"{c.id}/{c.leitfaden.einsatz}", version
