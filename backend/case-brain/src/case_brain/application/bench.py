"""Inference benchmark: the same messages through the brain under the active reasoning profile.

Usage: REASONING=<profile> python -m case_brain.application.bench [--repeat N]
Prints one JSON object: the active model setup and the inference report (run, stage and per-agent latency,
tokens per second, cost, Jev fast-path rate). Runs on a throw-away event log and never writes to the graph.
`make bench` runs it once per profile and prints a comparison table.
"""

import argparse
import asyncio
import json
import tempfile
from pathlib import Path

from case_brain.agents import classifier, models
from case_brain.application.inference_metrics import inference_report
from case_brain.application.pipeline import Brain
from case_brain.infrastructure.event_store import EventStore
from case_brain.infrastructure.guardrail_store import guardrails

# A first message, a follow-up on the same case, a message from another flat, and an operator question.
MESSAGES = [
    ("guest", "rsv-3eeb36b503f1", "The heating is off and the boiler display shows F.28. Our son is two."),
    ("guest", "rsv-3eeb36b503f1", "The technician still hasn't arrived. What time exactly are they coming?"),
    ("guest", "rsv-198d6c3f0eda", "No hot water in the shower, it is cold."),
    ("operator", None, "Which flats in Lindenhof have open heating problems today?"),
]


async def run(repeat: int) -> dict:
    with tempfile.TemporaryDirectory(prefix="case-brain-bench-") as tmp:
        store = EventStore(Path(tmp) / "events.sqlite")
        brain = Brain(store, record_graph=False)
        await asyncio.to_thread(classifier.warm_up)  # as the app does at start
        events = []
        try:
            for _ in range(repeat):  # each round starts from an empty log, so the follow-up continues its case
                store.wipe()
                for role, rid, text in MESSAGES:
                    await brain.handle(text, rid, role)
                events += store.list()
        finally:
            await brain.agents.close()
    report = inference_report(events, guardrails(), runs=len(MESSAGES) * repeat)
    return {"active": models.summary(), **report}


def table(path: Path) -> str:
    """A comparison table from the JSON lines `make bench` collected (one line per profile)."""
    rows = [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
    head = f"{'profile':<10}{'runs':>5}{'mean s':>8}{'p95 s':>7}{'$/run':>9}{'tok/s':>7}{'jev skip':>9}  slowest agents"
    out = [head, "-" * len(head)]
    for r in rows:
        agents = sorted(r["agents"], key=lambda a: -a["latency"]["mean"])[:3]
        slow = ", ".join(f"{a['agent'].removesuffix('_agent')} {a['latency']['mean']:.1f}s" for a in agents)
        gen = sum(a["output_tokens"] + a["thinking_tokens"] for a in r["agents"])
        model_s = sum(a["model_seconds"]["mean"] * a["calls"] for a in r["agents"])
        out.append(
            f"{r['active']['reasoning']:<10}{r['runs']:>5}{r['run_seconds']['mean']:>8.1f}{r['run_seconds']['p95']:>7.1f}"
            f"{r['cost_usd']['per_run']:>9.4f}{(gen / model_s if model_s else 0):>7.0f}"
            f"{r['triage']['jev_fast_path']:>9}  {slow}"
        )
    return "\n".join(out)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--repeat", type=int, default=1)
    ap.add_argument("--table", type=Path, help="print a comparison table from collected JSON lines")
    args = ap.parse_args()
    if args.table:
        print(table(args.table))
        return
    print(json.dumps(asyncio.run(run(args.repeat))))


if __name__ == "__main__":
    main()
