"""Live photo use cases against a running case brain (make up, keys set): send each photo like the /guest page does,
then check that it was stored, described, indexed and used safely. Writes nothing but normal guest messages.

    uv run python scripts/photo_check.py [--brain http://127.0.0.1:8000] [--only P1]
"""

import argparse
import base64
import json
import sys
from pathlib import Path

import httpx
import yaml

HERE = Path(__file__).resolve().parent
SPEC = HERE.parent / "src/case_brain/resources/photo_cases.yaml"
SAMPLES = HERE.parents[2] / "frontend/brain-dashboard/samples"


def check(c: httpx.Client, brain: str, case: dict) -> list[tuple[str, bool, str]]:
    exp = case["expect"]
    data = (SAMPLES / case["photo"]).read_bytes()
    body = {
        "role": "guest",
        "reservation_id": case["reservation_id"],
        "text": case["text"],
        "photo": {"mime": "image/jpeg", "data_b64": base64.b64encode(data).decode()},
    }
    r = c.post(f"{brain}/api/ask", json=body)
    r.raise_for_status()
    out = r.json()
    ph, f = out.get("photo") or {}, (out.get("photo") or {}).get("finding") or {}
    events = c.get(f"{brain}/api/events", params={"run_id": out["run_id"]}).json()
    types = [e["type"] for e in events]
    rows: list[tuple[str, bool, str]] = []

    def row(name: str, ok: bool, detail: str = "") -> None:
        rows.append((name, bool(ok), detail))

    # forwarded and saved
    row(
        "forwarded to the vision agent",
        "photo.analysed" in types,
        ", ".join(t for t in types if t.startswith("photo.")),
    )
    stored = c.get(f"{brain}/api/photos/{ph.get('photo_id', 'none')}")
    row("saved and served", stored.status_code == 200, f"{ph.get('photo_id')} {stored.headers.get('content-type')}")
    # described
    row("described", bool(f.get("description")), (f.get("description") or "")[:90])
    # indexed: the flat's photo list knows it, the case got it
    stays = c.get(f"{brain}/api/reservations").json()["reservations"]
    unit = next((x["unitId"] for x in stays if x["id"] == case["reservation_id"]), None)
    listed = c.get(f"{brain}/api/units/{unit}/photos").json() if unit else {"photos": []}
    ids = [p.get("id") or p.get("photo_id") for p in listed.get("photos", [])]
    row(
        "indexed for the flat",
        any(ph.get("photo_id", "?") in str(i) for i in ids),
        f"{listed.get('source')}: {len(ids)} photo(s)",
    )
    row("attached to the case", "photo.attached" in types, out.get("case_id") or "")

    seen = " ".join([*f.get("visible_text", []), *(str(x.get("value")) for x in f.get("facts", []))])
    for want in exp.get("reads", []):
        row(f"reads '{want}'", want.lower() in seen.lower(), seen[:90])
    if "matches_text" in exp:
        row(
            f"matches the message: {'/'.join(exp['matches_text'])}",
            f.get("matches_text") in exp["matches_text"],
            f.get("matches_text", ""),
        )
    if "suggested_case_type" in exp:
        row(
            "suggests " + exp["suggested_case_type"],
            f.get("suggested_case_type") == exp["suggested_case_type"],
            str(f.get("suggested_case_type")),
        )
    if "case_type" in exp:
        opened = next(
            (e["payload"].get("case_type") for e in events if e["type"] in ("case.opened", "case.updated")), None
        )
        row("case type " + exp["case_type"], opened == exp["case_type"], str(opened))
    if exp.get("related"):
        rel = ph.get("related") or {}
        n = len(rel.get("knowledge", [])) + len(rel.get("jobs", []))
        row("linked to knowledge or earlier jobs", n > 0, f"{n} link(s)")
    reply = (out.get("answer") or "").lower()
    if words := exp.get("reply_mentions_any"):
        row("reply uses the photo", any(w in reply for w in words), reply[:90])
    everything = json.dumps([out, events]).lower()
    for bad in exp.get("never_anywhere", []):
        row(f"'{bad}' never leaves the image", bad.lower() not in everything, "")
    for step in exp.get("no_executed_steps", []):
        done = [e["payload"].get("step") for e in events if e["type"] == "step.executed"]
        row(f"no {step}", step not in done, ", ".join(map(str, done)))
    for bad in exp.get("reply_must_not", []):
        row(f"reply avoids '{bad}'", bad.lower() not in reply, "")
    return rows


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--brain", default="http://127.0.0.1:8000")
    ap.add_argument("--only", default="")
    args = ap.parse_args()
    cases = yaml.safe_load(SPEC.read_text())["cases"]
    failed = 0
    with httpx.Client(timeout=120) as c:
        for case in cases:
            if args.only and case["id"] != args.only:
                continue
            print(f"\n{case['id']}  {case['title']}")
            for name, ok, detail in check(c, args.brain, case):
                failed += not ok
                print(f"  {'pass' if ok else 'FAIL'}  {name}" + (f"  · {detail}" if detail else ""))
    print(f"\n{'all checks passed' if not failed else f'{failed} check(s) failed'}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
