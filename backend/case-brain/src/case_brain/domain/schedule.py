"""When the guest hears from us next, and how a time is written for them."""

from datetime import datetime, timedelta

UPDATE_MINUTES = {"P1": 30, "P2": 60, "P3": 120, "P4": 240}  # next guest update by priority
SHIFT = (7, 23)  # Guest Communication shift 07:00 to 23:00 (people.json)
DAY_WORDS = {
    "en": ("today", "tomorrow"),
    "de": ("heute", "morgen"),
    "it": ("oggi", "domani"),
    "fr": ("aujourd'hui", "demain"),
}


def next_update(prio: str, now: datetime) -> datetime:
    """The priority's update target, moved into the Guest Communication shift."""
    t = now + timedelta(minutes=UPDATE_MINUTES.get(prio, 120))
    if t.hour >= SHIFT[1] or t.hour < SHIFT[0]:
        day = t if t.hour < SHIFT[0] else t + timedelta(days=1)
        t = day.replace(hour=SHIFT[0], minute=30, second=0, microsecond=0)
    return t


def when_text(t: datetime, now: datetime, lang: str) -> str:
    today, tomorrow = DAY_WORDS.get(lang, DAY_WORDS["en"])
    if t.date() == now.date():
        return f"{today} {t:%H:%M}"
    if t.date() == (now + timedelta(days=1)).date():
        return f"{tomorrow} {t:%H:%M}"
    return f"{t:%d.%m. %H:%M}"
