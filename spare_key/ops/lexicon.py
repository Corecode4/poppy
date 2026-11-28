"""Small multilingual word lists (EN / DE / IT / FR / ES) used by the rule layer.

They are a transparent first pass: every match is shown as evidence, so a wrong match is visible.
The LLM layer reads the full text later; these lists only decide what to look at first.
"""

import re

TOPICS: dict[str, list[str]] = {
    "heating": [
        "heating",
        "heizung",
        "radiator",
        "heater",
        "boiler",
        "gastherme",
        "therme",
        "f.28",
        "f.29",
        "cold",
        "kalt",
        "freddo",
        "froid",
    ],
    "hot_water": ["hot water", "warmwasser", "shower", "dusche", "acqua calda", "eau chaude"],
    "internet": ["internet", "wifi", "wi-fi", "wlan", "router", "fritz", "vodafone"],
    "washing_machine": ["washing machine", "waschmaschine", "lavatrice", "lave-linge", "lavadora"],
    "mould": ["mould", "mold", "schimmel", "muffa", "moisissure", "moho"],
    "pests": ["bed bug", "bedbug", "bettwanze", "bites", "bugs", "cimici", "punaise"],
    "smoke_detector": ["smoke detector", "rauchmelder", "smoke alarm", "beep", "piept"],
    "access": [
        "door",
        "tür",
        "keypad",
        "code",
        "key",
        "schlüssel",
        "lock",
        "can't get in",
        "cannot get in",
        "porta",
        "chiave",
    ],
    "cleanliness": ["dirty", "not clean", "trash", "schmutzig", "towels", "handtücher", "beds", "not made"],
    "noise": ["noise", "loud", "lärm", "laut", "police", "polizei"],
    "parking": ["parking", "garage", "parken", "parcheggio", "stationnement", "remote"],
    "pets": ["dog", "hund", "cat", "katze", "pet", "haustier", "cane", "chien", "perro"],
    "baby_item": [
        "baby cot",
        "travel cot",
        "cot",
        "babybett",
        "reisebett",
        "culla",
        "lettino",
        "seggiolone",
        "high chair",
        "hochstuhl",
    ],
    "late_checkout": ["late check", "stay until", "check out later", "länger bleiben", "bis 13", "bis 14", "until 1"],
    "early_checkin": [
        "early check",
        "come in at",
        "earlier",
        "früher",
        "einchecken",
        "check in early",
        "schon um",
        "können wir schon",
    ],
    "extension": ["stay longer", "one more week", "extend", "verlängern", "another week", "more nights"],
    "compensation": ["compensation", "refund", "money back", "geld zurück", "rimborso", "remboursement", "40%"],
}

# Words that raise a guest problem to the top: people at risk, children, health.
SAFETY = [
    "child",
    "son",
    "daughter",
    "kids",
    "baby",
    "asthma",
    "inhaler",
    "sick",
    "runny nose",
    "medical",
    "kinder",
    "tochter",
    "sohn",
    "danger",
    "gas",
    "smoke",
    "fire",
    "police",
    "emergency",
    "notfall",
]

PROMISE = [
    "will contact you",
    "will get back",
    "get back to you",
    "someone will",
    "will be in touch",
    "will get in touch",
    "get in touch with you",
    "will come back to you",
    "we will check",
    "will call you",
    "melden uns",
    "melden sich bei ihnen",
    "kümmern uns",
    "will let you know",
    "contact you about",
]

# Short closing messages that need no answer.
ACK = ["thanks", "thank you", "danke", "merci", "grazie", "gracias", "bye", "ok now", "super", "perfect", "great"]


NEGATIVE = [
    "not",
    "no",
    "n't",
    "nicht",
    "kein",
    "broken",
    "down",
    "cold",
    "kalt",
    "problem",
    "defekt",
    "dirty",
    "still",
]
# Signals that an event reports a problem (used to count only real problems in the replay).
PROBLEM = NEGATIVE + [
    "critical",
    "any news",
    "any update",
    "piept",
    "beeping",
    "loud",
    "laut",
    "stain",
    "complaint",
    "beschwerde",
    "never",
    "warum",
    "??",
    "hotel",
    "money back",
    "refund",
    "review",
]


def find_exact(text: str, words: list[str]) -> list[str]:
    """Whole words only ("no" does not match "now")."""
    t = (text or "").lower()
    return [w for w in words if re.search(r"(?<!\w)" + re.escape(w) + r"(?!\w)", t) or (not w[:1].isalnum() and w in t)]


def is_ack(text: str) -> bool:
    t = (text or "").lower()
    return len(t) < 80 and "?" not in t and bool(find(t, ACK)) and not find_exact(t, NEGATIVE)


HANDOVER_AUTO = [
    "passed this on to my colleagues",
    "handed over",
    "colleagues will get back",
    "an meine kolleginnen",
    "weitergegeben",
    "ai miei colleghi",
    "ho passato",
    "à mes collègues",
    "a mis compañeros",
]
ACK += ["all good", "alles gut", "tutto bene", "got the keys"]

REPLACED = ["replaced", "replace", "new ", "neu", "ersetzt", "getauscht", "changed to", "swapped"]

EMAIL_EFFECTS: dict[str, list[str]] = {
    "no_heating": ["keine heizung", "no heating", "zentralheizung", "heizung"],
    "no_hot_water": ["kein warmwasser", "no hot water"],
    "door_code_change": ["türcode", "door code", "neue code", "new code", "code: "],
    "complaint": ["beschwerde", "complaint", "polizei", "police", "lärm"],
    "quote": ["angebot", "quote", "kostenvoranschlag"],
}

WEEKDAYS = {  # isoweekday -> words
    1: ["monday", "montag", "mon "],
    2: ["tuesday", "dienstag"],
    3: ["wednesday", "mittwoch"],
    4: ["thursday", "donnerstag"],
    5: ["friday", "freitag"],
    6: ["saturday", "samstag"],
    7: ["sunday", "sonntag"],
}
CLOSED = ["closed", "geschlossen", " zu", "chiuso", "fermé"]


def find(text: str, words: list[str]) -> list[str]:
    """Words that start a word in the text ("lock" matches "locked" but not "block")."""
    t = (text or "").lower()
    out = []
    for w in words:
        key = w.strip()
        hit = (key in t) if not key[:1].isalnum() else re.search(r"(?<!\w)" + re.escape(key), t)
        if hit:
            out.append(w)
    return out


def topics(text: str) -> dict[str, list[str]]:
    return {k: hits for k, ws in TOPICS.items() if (hits := find(text, ws))}


CLOCK = re.compile(r"\b([01]?\d|2[0-3])(?:[:.]([0-5]\d))?\s*(uhr|h\b|am\b|pm\b)?", re.I)
