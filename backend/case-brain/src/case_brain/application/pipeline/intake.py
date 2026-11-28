"""Stage 1: resolve the reservation to its flat, building and city, and load the guest's earlier thread."""

from case_brain.application import memory
from case_brain.application.pipeline.context import RunContext
from case_brain.application.pipeline.state import GuestCase
from case_brain.infrastructure.data_pack import pack


def resolve(ctx: RunContext, text: str, rid: str, open_cases: list[dict], budget_eur: float | None) -> GuestCase | None:
    """Log the message and what it was resolved to. Returns None (and logs a rejection) for an unknown booking."""
    p = pack()
    res = p.reservation_view(rid)
    if not res:
        ctx.emit("message.rejected", "resolver", "Unknown reservation", {"reservation_id": rid[:20]})
        return None
    mem = memory.load(rid, ctx.store, open_cases)
    case = GuestCase(text, rid, res, mem, p.chain(res["unitId"]), budget_eur)
    ctx.emit(
        "message.received",
        "guest",
        f"{res['guestFirstName']} wrote from {res['unitName']}",
        {"text": text[:1000], "reservation_id": rid},
        [rid],
    )
    ctx.emit(
        "entity.resolved",
        "resolver",
        f"{rid} → {res['unitName']} → "
        + " → ".join(n.get("profile", {}).get("name") or n.get("city") or n["idReference"] for n in case.chain[1:]),
        {"reservation": res, "chain": case.chain_ids},
        [rid, *case.chain_ids],
    )
    ctx.emit(
        "memory.loaded",
        "memory",
        f"Thread: {len(mem.guest_lines)} earlier guest and {len(mem.team_lines)} team message(s)"
        + (f"; open case(s): {', '.join(c['case_id'] for c in mem.open_cases)}" if mem.open_cases else ""),
        mem.to_payload(),
        [rid, *[c["case_id"] for c in mem.open_cases]],
    )
    return case
