"""Assumptions the ops engine reads: our reading of the 'If ...' events, and the cost model's numbers.

CONDITIONS: the pack gives no structured condition for events that start with "If"; this is our reading of each one.
COSTS: every number has a basis, 'data' (found in the Arbio pack) or 'assumption' (ours, for Arbio to replace).
"""

CONDITIONS = {
    "_note": "OUR reading of each 'If ...' event in situations.json (the pack gives no structured condition). "
    "type if_done: the event happens when a job matching one of the words is planned with a due time "
    "before the event; if_not_done: it happens when no such job is planned in time (a bad outcome our "
    "plan can prevent); decision: depends on a human choice we do not simulate.",
    "conditions": [
        {
            "situation": "S01",
            "index": 1,
            "type": "if_done",
            "match": ["technician"],
            "note": "someone calls Haustechnik Kowalczyk",
        },
        {"situation": "S01", "index": 2, "type": "if_done", "match": ["owner"], "note": "someone writes to the owner"},
        {
            "situation": "S01",
            "index": 4,
            "type": "if_done",
            "match": ["technician"],
            "note": "the technician came today",
        },
        {
            "situation": "S01",
            "index": 6,
            "type": "if_done",
            "match": ["owner"],
            "note": "the owner was asked about a repair",
        },
        {
            "situation": "S02",
            "index": 8,
            "type": "if_not_done",
            "match": ["correct code", "check the keybox"],
            "note": "he is sent to the key box without the right code",
        },
        {"situation": "S02", "index": 9, "type": "if_done", "match": ["backup key", "batteries"], "note": "he got in"},
        {"situation": "S03", "index": 1, "type": "if_done", "match": ["owner"], "note": "someone writes to the owner"},
        {
            "situation": "S03",
            "index": 3,
            "type": "if_not_done",
            "match": ["move"],
            "note": "they are still in the flat (no move offered)",
        },
        {"situation": "S03", "index": 4, "type": "if_done", "match": ["owner"], "note": "the owner hears about it"},
        {
            "situation": "S04",
            "index": 1,
            "type": "if_done",
            "match": ["on site", "go to the flat"],
            "note": "someone from the team goes to the flat",
        },
        {
            "situation": "S04",
            "index": 3,
            "type": "if_done",
            "match": ["building management"],
            "note": "someone calls the building management",
        },
        {
            "situation": "S05",
            "index": 9,
            "type": "if_not_done",
            "match": ["new code"],
            "note": "nobody told them the new door code",
        },
        {
            "situation": "S06",
            "index": 4,
            "type": "if_done",
            "match": ["cleaning"],
            "note": "the cleaner is in the flat",
        },
        {
            "situation": "S06",
            "index": 5,
            "type": "if_not_done",
            "match": ["smoke detector"],
            "note": "nothing was done about the smoke detector",
        },
        {
            "situation": "S07",
            "index": 2,
            "type": "if_done",
            "match": ["alternatives"],
            "note": "it has to be another apartment",
        },
        {
            "situation": "S08",
            "index": 4,
            "type": "if_not_done",
            "match": ["replacement", "move the booking"],
            "note": "nothing changed about the double booking",
        },
        {
            "situation": "S10",
            "index": 2,
            "type": "if_not_done",
            "match": ["talk to the guests"],
            "note": "nothing was said to the guests",
        },
        {
            "situation": "S11",
            "index": 4,
            "type": "if_done",
            "match": ["pest control"],
            "note": "someone calls a pest control company",
        },
        {"situation": "S12", "index": 1, "type": "decision", "match": [], "note": "depends on the amount offered"},
        {
            "situation": "S12",
            "index": 2,
            "type": "if_not_done",
            "match": ["tell the guest"],
            "note": "nobody answered: 2 star review",
        },
        {
            "situation": "S13",
            "index": 1,
            "type": "if_not_done",
            "match": ["no pets"],
            "note": "she came with the dog (nobody said no)",
        },
    ],
}

COSTS = {
    "_note": "Every number has a basis: 'data' = found in the Arbio pack (file named), 'assumption' = ours, to "
    "be replaced by Arbio's real figures. Change values here; nothing else is hard-coded.",
    "staff_eur_per_hour": {
        "_basis": "assumption: loaded hourly cost per role (salary + overhead), typical Berlin/Vienna operations roles",
        "guest_comm_de_at": 30,
        "property_management_de": 38,
        "property_management_at": 38,
        "central_ops": 32,
        "guest_experience": 32,
        "finops": 32,
        "cleaning_partner": 25,
    },
    "surcharge": {
        "_basis": "assumption: on-call and night work cost more; standby hours on call are paid at a "
        "share of the hourly cost",
        "on_call": 1.25,
        "night": 1.25,
        "night_from": 23,
        "night_to": 7,
        "on_call_standby_share": 0.2,
    },
    "reply_minutes": {
        "_basis": "assumption: a person writing a guest reply from scratch vs checking and sending an AI draft",
        "write_from_scratch": 10,
        "review_ai_draft": 4,
    },
    "travel": {
        "_basis": "official mileage rates (Germany 0.30 EUR/km, Austria 0.50 EUR/km; check current "
        "values); city speed and team bases are assumptions (Vienna office: Mariahilfer "
        "Strasse, from knowledge.json)",
        "eur_per_km": {"DE": 0.3, "AT": 0.5},
        "city_kmh": 20,
        "bases": {"Berlin": [52.52, 13.405], "Vienna": [48.197, 16.35]},
    },
    "vendors": {
        "technician_callout_weekend": {
            "eur": 180,
            "basis": "data: situations.json S01, Haustechnik Kowalczyk weekend call-out",
        },
        "technician_callout_weekday": {"eur": 60, "basis": "assumption"},
        "technician_hour": {"eur": 80, "basis": "assumption"},
        "pest_control_visit": {
            "eur": 250,
            "visits": 2,
            "basis": "assumption for the price; 2 visits 14 days apart: people.json Schaedlingsfrei Wien",
        },
    },
    "llm_prices_per_mtok": {
        "_basis": "Claude: Anthropic price list cached 2026-11-03; Gemini 3.1 Pro: Vertex "
        "pricing page snippet; DeepSeek V4 Flash: off-peak rate reported by "
        "InfoWorld. Check before budgeting.",
        "claude-haiku-5-5": [0.1, 0.5],
        "claude-sonnet-5-5": [2.0, 10.0],
        "claude-opus-5-5": [4.0, 20.0],
        "gemini-3.1-pro": [2.0, 12.0],
        "deepseek-v4-flash": [0.22, 0.66],
    },
    "llm_tokens": {
        "_basis": "draft input is measured from our context builder (chars/4); outputs and thinking "
        "are assumptions until the API reports real usage",
        "read_message": {"in": 900, "out": 150},
        "draft_out": 900,
        "check_fix_in_extra": 1200,
        "check_fix_out": 700,
        "thinking_out": {"low": 0, "medium": 1500, "high": 4000},
    },
    "methods": {
        "_basis": "reasoning pipelines to compare; fix_rate is an assumption until measured",
        "M0 no AI (people write every reply)": {"steps": []},
        "M1 one call, cheap model": {"steps": [["draft", "claude-haiku-5-5", "low", "all"]]},
        "M2 one call, mid model": {"steps": [["draft", "claude-sonnet-5-5", "low", "all"]]},
        "M3 write, check, fix (mid)": {
            "steps": [["draft", "claude-sonnet-5-5", "low", "all"], ["fix", "claude-sonnet-5-5", "low", "fix_rate"]],
            "fix_rate": 0.3,
        },
        "M4 cascade: cheap read, mid draft, strong if urgent": {
            "steps": [
                ["read", "claude-haiku-5-5", "low", "all"],
                ["draft", "claude-sonnet-5-5", "low", "not_urgent"],
                ["draft", "claude-opus-5-5", "medium", "urgent"],
            ]
        },
        "M5 best of 3, strong model, every message": {
            "steps": [
                ["draft", "claude-opus-5-5", "high", "all"],
                ["draft", "claude-opus-5-5", "high", "all"],
                ["draft", "claude-opus-5-5", "high", "all"],
            ]
        },
    },
    "damages": {
        "_basis": "what each 'if nothing is done' outcome costs when it happens, priced from precedents "
        "in the data where possible; 'risk' = counted, not priced",
        "S02:8": {
            "eur_staff_min": 45,
            "refund_nights": 1,
            "risk": "guest locked out at night",
            "basis": "precedent: one night refunded (conversations, Nina 12.11)",
        },
        "S03:3": {
            "refund_share": 0.15,
            "hotel_eur": 148,
            "risk": "child's health",
            "basis": "precedent: 15% refund for mould (knowledge 'Garden Flat 02'); hotel price from S11",
        },
        "S05:9": {
            "eur_staff_min": 30,
            "refund_eur": 20,
            "risk": "guests locked out",
            "basis": "precedent: 20 EUR (conversations, Lucas 05.11)",
        },
        "S06:5": {"refund_eur": 20, "risk": "safety device beeping in a child's room", "basis": "precedent: 20 EUR"},
        "S08:4": {
            "hotel_eur": 148,
            "refund_nights": 3,
            "risk": "two guests in one flat",
            "basis": "hotel price from S11; refund of the nights booked",
        },
        "S10:2": {
            "eur_staff_min": 30,
            "risk": "fourth complaint, formal warning possible (house rules)",
            "basis": "knowledge 'Hofgarten Residenz: Hausordnung'",
        },
        "S12:2": {"refund_share": 0.4, "risk": "2-star review", "basis": "the guest asked for 40% (situations S12)"},
        "S13:1": {
            "eur_staff_min": 30,
            "risk": "dog in a no-pets building, owner's lease",
            "basis": "knowledge 'Lindenhof house manual'",
        },
    },
}
