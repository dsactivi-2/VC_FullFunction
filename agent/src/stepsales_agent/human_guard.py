"""Sicherung für den Wunsch nach einem Menschen (#637), analog zu ``dnc_guard``.

Legt die Person nach dem Wunsch auf, kommt ``log_call_outcome`` nicht mehr an. Der Code merkt sich
darum selbst: die Zusage der Agentin (fester, freigegebener Satz) und den eindeutigen Wunsch.
"""

from __future__ import annotations

import re

# Freigegebener Wortlaut (Projekt-Owner, 2026-12-22, 17:08 Uhr). Der Prompt benutzt dieselbe Konstante.
HUMAN_PROMISE = "Gern, ein Kollege meldet sich bei Ihnen."

_PROMISE = re.compile(
    r"\bein\s+kollege\s+meldet\s+sich\b(?!(\s+\w+){0,3}\s+nicht\b)", re.IGNORECASE
)
# shortcut: „mit einem Mitarbeiter“ allein zählt nicht, die Person kann ihre eigenen meinen; dann
# greifen Modell und Satz der Agentin. Erweitern, wenn Transkripte verlorene Wünsche zeigen.
_STAFF = r"(mitarbeiter\w*|kolleg\w*|berater\w*)"
_PERSON = (
    rf"(einen?m?\s+(\w+\s+)?(menschen|(echten|richtigen|realen)\s+{_STAFF})"
    rf"|eine[nmr]\s+ihrer\s+(\w+\s+)?{_STAFF}"
    rf"|eine[nmr]\s+{_STAFF}\s+von\s+ihnen)\b"
)
_WISH = re.compile(
    r"\b(will|wollen|möchten?|würden?|lieber|kann\s+ich|könnte\s+ich|können\s+wir|können\s+sie"
    r"|verbinden\s+sie|geben\s+sie)\b.*\b"
    + _PERSON
    # Nur „ich“: „Wir brauchen einen Menschen zum Telefonieren“ ist eine offene Stelle
    + rf"|\bich\s+brauche\s+(\w+\s+)?{_PERSON}\s+zum\s+(sprechen|reden)\b",
    re.IGNORECASE,
)
_TALK = re.compile(r"\b(sprechen|reden|telefonieren|verbinden|geben)\b", re.IGNORECASE)
# „Kann ich (bitte) nicht mit einem Menschen sprechen?“ ist ein höflicher Wunsch, keine Verneinung.
_POLITE_NOT = re.compile(
    r"\b((kann|könnte)\s+ich|können\s+(wir|sie\s+(mich|uns)))"
    r"((\s+(bitte|denn|vielleicht|auch|mal|einfach|doch)){0,2})\s+nicht\b",
    re.IGNORECASE,
)
# Suche nach Bewerbern (Verb und Person im selben Satzteil, auch über einen Relativsatz), Frage nach
# der KI („ob ich mit einem Menschen spreche“) oder Verneinung.
_HIRE = r"\b(einstellen|suchen|finden|brauchen)\b"
_VETO = re.compile(
    rf"{_HIRE}([^,]*,\s*(der|die|das)\b)?[^,]*\b{_PERSON}"
    rf"|\b{_PERSON}(\s*,\s*(der|die|das)\b[^,]*,)?[^,]*{_HIRE}"
    rf"|\bob\b.*\b{_PERSON}"
    rf"|\bnicht\s+(\w+\s+){{0,2}}?mit\s+{_PERSON}",
    re.IGNORECASE,
)


def detects_human_request(role: str | None, text: str | None) -> bool:
    if not text:
        return False
    if role == "assistant":
        return bool(_PROMISE.search(" ".join(text.split())))
    if role != "user":
        return False
    return any(
        _WISH.search(s) and _TALK.search(s) and not _VETO.search(_POLITE_NOT.sub(r"\1", s))
        for s in re.split(r"[.!?;]+", " ".join(text.split()))
    )
