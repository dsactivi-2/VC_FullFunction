"""Code-Sicherung für „nicht mehr anrufen“ (AGENTS.md §5, Issue #28, #516).

Problem (Sprach-Simulation #28): GPT-Live sagt „ich speichere das“, legt die Person aber
sofort auf, kommt ``log_call_outcome`` nicht mehr an, und der Lead würde wieder angerufen.

Lösung: Die Äußerungen der angerufenen Person werden auf eindeutige Sperrwünsche geprüft.
Hat das Modell kein Ergebnis oder ein anderes als ``dnc_requested`` gespeichert, meldet der
Fallback am Gesprächsende ``dnc_requested`` (n8n stuft das Ergebnis dann hoch, #516).

Geprüft wird Teilsatz für Teilsatz (getrennt an Satzzeichen und Kommas). Ein Teilsatz zählt,
wenn er einen Sperrwunsch enthält und keine Einschränkung im selben Teilsatz ihn aufhebt (nur
heute, an dieser Nummer, „Sie müssen nicht …“, Bewerber oder Kollegen, zitiert, Bedingung).
Eine Zeitgrenze in einem späteren Teilsatz („…, heute“) hebt jeden Wunsch auf; eine Bedingung
dort („…, wenn …“, „…, bevor Sie das Angebot schicken“, „…, wir rufen Sie an“) nur einen weichen
Wunsch, nicht „nie wieder“ oder „in Zukunft nicht mehr“. „Nicht mehr anrufen, schicken Sie es per
Mail“ und „Nicht anrufen, schicken Sie mir lieber eine Mail“ bleiben Sperrwünsche, „Sie müssen
nicht mehr anrufen, schicken Sie …“ nicht (#640).
Wiedergegebene Rede eines anderen („er hat gesagt, …“) zählt nicht, Berichte („Sie haben mich
nie angerufen“) auch nicht.
„Kein Interesse“ allein zählt nicht (Entscheidung Projekt-Owner 2026-12-17, E1,
#503). Die Sätze aus der Tiefenprüfung vom 2026-12-17, aus dem Review von PR #531 und aus #640
stehen als Tabelle in ``tests/test_dnc_guard.py``.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

# Verben „anrufen“ in den üblichen Formen, auch getrennt („rufen Sie … an“).
_CALL = (
    r"(an(zu)?ruf(en|t|e)?|angerufen|kontaktier\w*|"
    r"(rufen|ruft|ruf)\s+(sie\s+|ihr\s+|du\s+)?(\w+\s+){0,5}?an)"
)
# Verneinung für die Zukunft.
_AGAIN = r"\b(nicht|nie|niemals|keinesfalls)\s+(mehr|wieder|nochmal|noch\s+(ein)?mal|erneut|länger)"
_NEVER_AGAIN = rf"{_AGAIN}|\b(nie|niemals)\b"
# Dasselbe ohne Partizip ohne „werden“: „nie angerufen“ ist ein Bericht, kein Wunsch (#533).
_CALL_WISH = (
    r"(an(zu)?ruf(en|t|e)?|(angerufen|kontaktiert)\s+(zu\s+)?werden|kontaktier(en|e|st)\b|"
    r"(rufen|ruft|ruf)\s+(sie\s+|ihr\s+|du\s+)?(\w+\s+){0,5}?an)"
)
# Wunsch, den auch ein Nachsatz nicht aufhebt.
_STRONG = re.compile(r"\b(nie|niemals|keinesfalls)\b|in\s+zukunft")
_LIST = r"(ihrer|eurer|der|dem|ihrem|eurem)\s+\w*(liste|datenbank|verteiler|kartei|system)"
_DATA_CHANGE = re.compile(
    r"\b(neu\s+anlegen|ändern|korrigier\w*|stimmt\s+nicht|falsch)\b|\banzeige"
)
_WANT = r"\b(möchten?|will|wollen|wünsche?n?)"
# Nur diese Wörter dürfen zwischen „dass Sie“ bzw. „verbiete Ihnen“ und „anrufen“ stehen; andere
# („dass Sie meinen Chef anrufen“) ändern den Sinn.
_FILL = (
    r"((mich|uns|hier|bei\s+(uns|mir)|bitte|noch|nochmals?|(ein)?mal|wieder|erneut|"
    r"weiter|weiterhin|ständig|dauernd|jemals|überhaupt|in\s+zukunft|künftig)\s+)"
)
# Bericht statt Wunsch: „wir hatten keine Anrufe“
_REPORT = re.compile(
    r"^(?!.*\b(bitte|möchten?|will|wollen|wünsche?n?)\b)"
    r".*\b(kamen|kommen|kam|bekamen|gab|gibt|entgegen|habe|haben|hatte|hatten)\b",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class _Rule:
    match: re.Pattern[str]
    needs: re.Pattern[str] | None = None
    forbids: re.Pattern[str] | None = None


def _r(pattern: str) -> re.Pattern[str]:
    return re.compile(pattern, re.IGNORECASE)


_RULES = [
    # „nicht mehr anrufen“, „rufen Sie (mich) (bitte) nie wieder an“, „nicht mehr kontaktieren“
    _Rule(_r(rf"({_NEVER_AGAIN})\s+(\w+\s+){{0,2}}?{_CALL_WISH}")),
    _Rule(
        _r(
            rf"\b(rufen|ruft|ruf)\s+(sie|ihr)?\s*(\w+\s+){{0,5}}?({_NEVER_AGAIN})"
            rf"\s+(\w+\s+){{0,2}}?an\b"
        )
    ),
    # „Rufen Sie mich/uns (bitte) nicht an“: Objekt Pflicht
    _Rule(
        _r(r"\b(rufen|ruft|ruf)\s+((sie|ihr)\s+)?(mich|uns)\s+(bitte\s+)?(auch\s+)?nicht\s+an\b")
    ),
    _Rule(_r(rf"\bkontaktieren\s+sie\s+(\w+\s+){{0,3}}?({_NEVER_AGAIN})\b")),
    _Rule(
        _r(
            r"\b(möchten?|will|wollen|wünsche?n?)\s+(\w+\s+){0,3}?nicht\s+(mehr\s+)?"
            r"(angerufen|kontaktiert)\s+werden"
        )
    ),
    # „keine (weiteren) Anrufe“ nur als Wunsch, nicht als Bericht („kamen keine Anrufe“)
    _Rule(
        _r(r"\bkeine\s+(weiteren\s+)?(werbe)?anrufe\b"),
        needs=_r(
            r"\b(bitte|möchten?|will|wollen|wünsche?n?|danke|von\s+ihnen|erhalten|mehr|weiteren|werbeanrufe)\b"
        ),
        forbids=_REPORT,
    ),
    _Rule(_r(r"\b(unterlassen|verbitte)\s+(sie\s+)?(\w+\s+){0,3}?(weitere|diese)?\s*anrufe")),
    _Rule(_r(r"\bhören\s+sie\s+auf\b.*\ban(zu)?ruf")),
    # nicht „Lassen Sie mich in Ruhe überlegen“
    _Rule(
        _r(
            r"\blassen\s+sie\s+(mich|uns)\s+((bitte|endlich|jetzt|einfach|mit\s+ihren\s+anrufen)\s+)*"
            r"in\s+ruhe\b(?!\s+(?!(bitte|jetzt|endlich|danke)\b|mit\s+(ihren|den|diesen)\s+anrufen)\w)"
        )
    ),
    # „Ich will nicht, dass Sie nochmal anrufen“, „…, dass Sie sich nochmal bei uns melden“
    _Rule(
        _r(
            rf"{_WANT}\s+(\w+\s+){{0,2}}?nicht(\s+mehr)?,?\s+dass\s+(sie|ihr)\s+"
            rf"({_FILL}*(anrufen|anruft|kontaktieren|kontaktiert)|sich\s+{_FILL}+melden)\b(?!\s+\w)"
        ),
        forbids=_r(r"\?"),
    ),
    # „Ich verbiete Ihnen, hier anzurufen“, „Ich untersage Ihnen weitere Anrufe“
    _Rule(
        _r(
            rf"\b(verbiete|verbieten|untersage|untersagen)\s+(es\s+)?ihnen,?\s+{_FILL}*"
            r"(anzurufen|zu\s+kontaktieren|(jeden\s+|jegliche\s+)?(weitere[nr]?\s+)?anrufe?)\b(?!\s+\w)"
        )
    ),
    # „Melden Sie sich nicht mehr bei uns“: nur als Aufforderung, nicht als Frage oder Klage
    # („… und dann melden Sie sich nicht mehr“) und nicht „bei Frau X“
    _Rule(
        _r(rf"(^|\bund\s+|\bbitte\s+)melden\s+sie\s+sich\s+{_FILL}*?({_AGAIN})"),
        forbids=_r(r"\?|\berst\b|\bbei\s+(?!(uns|mir)\b)"),
    ),
    _Rule(
        _r(
            rf"(\bbitte|\bsie\s+sollen\s+sich|{_WANT},?\s+dass\s+sie\s+sich)\s+{_FILL}*?"
            rf"({_NEVER_AGAIN})\s+{_FILL}*melden\b(?!\s+\w)"
        ),
        forbids=_r(r"\?"),
    ),
    # „Ich möchte nichts mehr von Ihnen hören“, „Wir wünschen keinen weiteren Kontakt“
    _Rule(
        _r(
            rf"{_WANT}\s+(von\s+ihnen\s+(nichts\s+mehr|nie\s+(mehr|wieder)\s+(et)?was)"
            r"|(nichts\s+mehr|nie\s+(mehr|wieder)\s+(et)?was)\s+von\s+ihnen)\s+hören\b"
        )
    ),
    _Rule(
        _r(
            rf"{_WANT}\s+(bitte\s+)?keinen\s+(weiteren\s+kontakt|kontakt\s+mehr)\b"
            r"(?!\s+(?!(mit|zu)\s+ihnen\b)\w)"
        )
    ),
    # „Bitte sehen Sie von weiteren Anrufen ab“, „Verzichten Sie auf weitere Anrufe“
    _Rule(
        _r(
            r"\bvon\s+weiteren\s+anrufen\s+ab(zusehen)?\b"
            r"|\bverzichten\s+sie\s+(bitte\s+)?auf\s+weitere\s+anrufe\b"
        )
    ),
    # Sperrliste nur als Bitte, nicht als Erwähnung
    _Rule(
        _r(r"\b(sperrliste|werbesperre|robinsonliste)\b"),
        needs=_r(
            r"\b(setzen|setzt|tragen|tragt|nehmen|aufnehmen|eintragen)\b"
            r"|\b(gesetzt|eingetragen|aufgenommen)\s+(zu\s+)?werden\b"
        ),
    ),
    _Rule(
        _r(r"\bwiderspreche\w*\b.*\b(werbung|nutzung|verarbeitung)\b"),
        forbids=_r(r"\b(nicht|kein\w*)\b"),
    ),
    # Herausnehmen aus Liste, Datenbank, Verteiler, System
    _Rule(
        _r(
            r"\b(nehmen|tragen|streichen|löschen|entfernen)\s+sie\s+(bitte\s+)?"
            r"(mich|uns|unsere\s+firma)\s+(bitte\s+)?(\w+\s+){0,4}?(aus|raus|heraus|von)\b"
        ),
        # Korrektur nur, wenn keine Liste genannt ist („aus Ihrer Liste“ bleibt ein Sperrwunsch)
        forbids=_r(rf"^(?!.*{_LIST}).*({_DATA_CHANGE.pattern})"),
    ),
    _Rule(
        _r(
            r"\b(mich|uns|(meine|unsere)\s+(telefon)?(nummer|firma|daten))\s+(bitte\s+)?(\w+\s+){0,3}?"
            rf"(von|aus)\s+{_LIST}"
        ),
        needs=_r(r"\b(nehmen|streichen|löschen|entfernen|austragen|raus)\b"),
        forbids=_r(r"\bansprechpartner\w*|\bneue\w*"),
    ),
    _Rule(_r(r"\btragen\s+sie\s+(mich|uns)\s+(bitte\s+)?aus\b")),
    _Rule(
        _r(
            r"\b(sperren|streichen|löschen)\s+sie\s+(bitte\s+)?(mich|uns)\b"
            r"(?!\s+(bitte\s+)?(den|die|das|ein|eine)\s+(?!(telefon)?nummer\b|daten\b|kontaktdaten\b))"
        ),
        forbids=_r(rf"^(?!.*{_LIST}).*({_DATA_CHANGE.pattern})"),
    ),
    # Nummer oder Daten löschen, aber nicht ändern und nicht die Anzeige
    _Rule(
        _r(
            r"\b(sperren|streichen|löschen|entfernen)\s+sie\s+(bitte\s+)?(meine|unsere)\s+"
            r"(telefon)?(nummer|daten|kontaktdaten|firma)\b"
            r"|\b(meine|unsere)\s+(telefon)?(nummer|daten|kontaktdaten)\s+(bitte\s+)?"
            r"(löschen|streichen)"
            r"|\b(meine|unsere)\s+(telefon)?(nummer|daten|kontaktdaten)\s+(\w+\s+){0,2}?"
            r"gelöscht\s+werden"
            r"|\bdass\s+sie\s+(meine|unsere)\s+(telefon)?(nummer|daten)\s+löschen"
        ),
        forbids=_DATA_CHANGE,
    ),
]

# Einschränkungen im selben Teilsatz, die jeden Sperrwunsch aufheben.
_SAME_CLAUSE_VETO = re.compile(
    "|".join(
        [
            r"\b(heute|morgen|diese\s+woche|nächste\s+woche|im\s+moment)\b",
            r"(?<!nicht )\bgerade\b",
            r"\bvor\s+\d",
            # „nicht mehr so früh“, „nicht mehr als einmal“, „nicht mehr abends“: Wann, nicht Ob
            r"\bmehr\s+als\b|\bso\s+(oft|häufig|früh|spät)\b",
            r"\b(morgens|vormittags|mittags|nachmittags|abends)\b",
            r"\bam\s+(wochenende|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag)\b",
            r"\b(an|unter)\s+dieser\s+nummer\b",
            r"\bdurchwahl\b",
            r"\b(müssen|brauchen)\s+(\w+\s+){0,3}?nicht\b(?!\s+mehr)",
            r"\b(bewerber\w*|kandidat\w*|kollege|kollegin|kollegen)\b",
        ]
    ),
    re.IGNORECASE,
)
# Zeitliche Grenze in einem späteren Teilsatz desselben Satzes hebt jeden Wunsch auf.
_LATER_TIME_VETO = re.compile(
    r"\b(heute|morgen|diese\s+woche|nächste\s+woche|im\s+moment)\b|(?<!nicht )\bgerade\b"
    r"|\b(an|unter)\s+dieser\s+nummer\b|\bdurchwahl\b",
    re.IGNORECASE,
)
# „…, auch nicht über die Durchwahl“ erweitert den Wunsch, statt ihn einzuschränken.
_EXTENDS = re.compile(r"\bauch\s+nicht\b", re.IGNORECASE)
# Bedingung im selben Teilsatz ohne Komma („… nicht mehr an wenn …“) hebt einen weichen Wunsch auf.
_CONDITION = re.compile(r"\b(wenn|falls|bevor|solange)\b", re.IGNORECASE)
# Füllwörter zwischen Kommas („Rufen Sie mich, bitte, nicht mehr an“) trennen keinen Teilsatz.
_FILLER = re.compile(r",\s*(bitte|danke|also|ja|ok|okay)\s*,", re.IGNORECASE)
# Bedingung in einem späteren Teilsatz hebt nur einen weichen Wunsch auf.
_LATER_CONDITION_VETO = re.compile(
    r"\b(wenn|falls|bevor|solange|bis\s+(ich|wir|sie)|außer|es\s+sei\s+denn)\b"
    r"|\bsondern\b(?!.*\b(schicken|senden|schreiben|mail|schriftlich)\b)",
    re.IGNORECASE,
)
# Mail im Nachsatz hebt einen weichen Wunsch auf, außer die Person will ausdrücklich keine Anrufe
# mehr und stattdessen Mail („Bitte nicht mehr anrufen, schicken Sie es per Mail“, #640).
_LATER_MAIL = re.compile(r"\b(schicken|mail|e-mail|schreiben)\b", re.IGNORECASE)
_MAIL_INSTEAD = re.compile(
    r"\b(schicken|senden|schreiben)\s+sie\b|\b(nur|lieber|alles)\b.*\bmail\b", re.IGNORECASE
)
# „Rufen Sie mich nicht an, schicken Sie mir lieber eine Mail“ sperrt auch ohne „mehr“ (Entscheidung
# Projekt-Owner, 2026-12-22, 17:55 Uhr), nicht bei „Sie müssen nicht …“ und nicht mit Verweis auf andere.
_RATHER_MAIL = re.compile(
    r"^(?!.*\b(kolleg\w*|frau|herrn?)\b).*\b(lieber|stattdessen)\b", re.IGNORECASE
)
_NOT_NEEDED = re.compile(r"\b(müssen|brauchen)\b", re.IGNORECASE)
# „schicken Sie erst das Angebot“, „…, dann telefonieren wir“: Reihenfolge, kein Sperrwunsch
_MAIL_FIRST = re.compile(
    r"\b(erst|zuerst|vorher)\b|\b(telefonieren|sprechen|reden|anrufen|rufen?)\b"
    r"|\b(dann|danach)\b.*\b(hören|wieder|nochmal)\b",
    re.IGNORECASE,
)
# „nicht nochmal anrufen, schicken Sie …“ ist mehrdeutig (nur dieser eine Anruf?) und zählt nicht.
_NO_MORE = re.compile(
    r"^(?!.*\b(müssen|brauchen)\b)"
    r"(.*\b(mehr|wieder|weitere\w*|verbiete\w*|untersage\w*)\b"
    r"|(?!.*(ruf|kontaktier|meld)))",
    re.IGNORECASE,
)
# „Bewerber sollen schreiben. Ich will nicht, dass sie uns anrufen“: Klein geschrieben kann „sie“
# die Bewerber meinen, dann zählt der Satz nicht. Groß („dass Sie“) ist die Agentin gemeint.
_APPLICANTS = re.compile(r"\b(bewerber\w*|kandidat\w*)\b", re.IGNORECASE)
_THAT_THEY = re.compile(r"\bnicht(\s+mehr)?,?\s+dass\s+sie\b")
# Wiedergegebene Rede eines anderen („er hat gesagt, …“, „man soll …“); die Person selbst
# („ich habe gesagt, …“) zählt.
_REPORTED = re.compile(r"\b(man\s+soll|hat\s+gesagt|haben\s+gesagt|sagte|meinte)\b", re.IGNORECASE)
_SELF_REPORTED = re.compile(r"\b(ich|wir)\b(\s+\w+){0,2}?\s+(gesagt|sagte|meinte)", re.IGNORECASE)
_SENTENCE = re.compile(r"[.!;]+")
_CLAUSE = re.compile(r",+")


def _wish(clause: str) -> bool:
    for rule in _RULES:
        if not rule.match.search(clause):
            continue
        if rule.needs is not None and not rule.needs.search(clause):
            continue
        if rule.forbids is not None and rule.forbids.search(clause):
            continue
        return True
    return False


def _later_mail_veto(unit: str, rest: str) -> bool:
    if not _LATER_MAIL.search(rest):
        return False
    no_calls = _NO_MORE.search(unit) or (_RATHER_MAIL.search(rest) and not _NOT_NEEDED.search(unit))
    instead = no_calls and _MAIL_INSTEAD.search(rest)
    return not instead or bool(_MAIL_FIRST.search(rest))


def detects_dnc(text: str | None) -> bool:
    """True, wenn ein Teilsatz einen eindeutigen Wunsch enthält, nicht mehr angerufen zu werden,
    und keine Einschränkung ihn aufhebt."""
    if not text:
        return False
    # „?“ bleibt als eigenes Zeichen im Satz stehen, damit Regeln Fragen ausschließen können.
    normalized = _FILLER.sub(r" \1 ", " ".join(text.split())).replace("?", " ?.")
    for sentence in _SENTENCE.split(normalized):
        clauses = [c.strip().lower() for c in _CLAUSE.split(sentence)]
        for i, clause in enumerate(clauses):
            follow = clauses[i + 1] if i + 1 < len(clauses) else ""
            # Ein Wunsch über ein Komma hinweg („Hören Sie auf, hier anzurufen“, „Keine weiteren
            # Anrufe, danke“): dann gilt der Nachsatz als Teil des Wunsches.
            if clause and _wish(clause):
                unit, after = clause, ", ".join(clauses[i + 1 :])
            elif clause and follow and _wish(clause + ", " + follow):
                unit = clause + ", " + follow
                after = ", ".join(clauses[i + 2 :])
            else:
                continue
            if _SAME_CLAUSE_VETO.search(unit):
                continue
            before = ", ".join(clauses[max(0, i - 1) : i] + [unit])
            if _REPORTED.search(before) and not _SELF_REPORTED.search(before):
                continue
            if _THAT_THEY.search(sentence) and _THAT_THEY.search(unit) and _APPLICANTS.search(text):
                continue
            rest = after
            if not _STRONG.search(unit) and _CONDITION.search(unit):
                continue
            if rest and _LATER_TIME_VETO.search(rest) and not _EXTENDS.search(rest):
                continue
            if (
                rest
                and not _STRONG.search(unit)
                and (_LATER_CONDITION_VETO.search(rest) or _later_mail_veto(unit, rest))
            ):
                continue
            return True
    return False


DNC_FALLBACK_REASON = (
    "Code-Sicherung: Die Person hat im Gespräch gebeten, nicht mehr angerufen zu werden; "
    "das Modell hat dieses Ergebnis nicht gespeichert."
)
