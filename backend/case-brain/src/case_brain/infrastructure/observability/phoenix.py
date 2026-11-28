"""Arize Phoenix as the place where behaviour and performance are shown with evidence.

- Every brain run: trace annotations on its trace (grounding, reference coverage, cost, tokens, guardrail trips,
  budget use), next to the spans that OpenInference already sends.
- Every golden eval: the golden set as a Phoenix dataset, one experiment per eval run, one experiment run per case
  (linked to the case's trace) and one evaluation per metric.

Best effort: Phoenix being down never breaks a guest reply. Calls go out on a worker thread; the trace annotation
waits a few seconds so the batched spans have arrived. No guest text is sent here beyond what the traces hold."""

import logging
import os
import threading
import time
from datetime import UTC, datetime

import httpx

from case_brain.config import SETTINGS

log = logging.getLogger("case_brain")
DATASET = "poppy-brain-golden"


def base_url() -> str:
    ep = SETTINGS.phoenix_endpoint
    return ep.removesuffix("/v1/traces").rstrip("/") if ep else ""


def _client() -> httpx.Client:
    key = os.environ.get("PHOENIX_API_KEY", "")
    return httpx.Client(base_url=base_url(), timeout=10, headers={"Authorization": f"Bearer {key}"} if key else {})


def enabled() -> bool:
    return bool(base_url())


def _later(fn, delay: float = 6.0) -> None:
    def go() -> None:
        time.sleep(delay)
        try:
            fn()
        except (httpx.HTTPError, KeyError, ValueError) as exc:
            log.info('{"event": "phoenix.annotation_failed", "error": "%s"}', type(exc).__name__)

    threading.Thread(target=go, daemon=True).start()


def run_metrics(events: list) -> dict[str, tuple[float, str, str]]:
    """name -> (score, label, explanation) from one run's events."""
    out: dict[str, tuple[float, str, str]] = {}
    review = next((e.payload for e in reversed(events) if e.type == "reply.reviewed"), None)
    if review:
        bad = review.get("unsupported_after", review.get("unsupported", []))
        out["grounding"] = (
            1.0 if not bad else 0.0,
            "grounded" if not bad else "unsupported claims",
            f"{review.get('checked', 0)} claims checked; final: {review.get('final', '')}; "
            + "; ".join(c.get("text", "") for c in bad)[:300],
        )
    dec = [e.payload for e in events if e.type == "decision.recorded"]
    if dec:
        backed = sum(1 for d in dec if d.get("refs"))
        out["reference_coverage"] = (backed / len(dec), f"{backed}/{len(dec)}", "decisions with evidence or precedent")
    meter = next((e.payload for e in reversed(events) if e.type == "budget.status"), None)
    if meter:
        out["cost_usd"] = (float(meter.get("cost_usd") or 0), "usd", f"{meter.get('tokens')} tokens")
        out["latency_s"] = (float(meter.get("seconds") or 0), "seconds", "")
        trips = len(meter.get("tripped") or [])
        out["guardrails"] = (1.0 if not trips else 0.0, "within limits" if not trips else f"{trips} tripped", "")
    money = [e.payload for e in events if e.type == "budget.checked"]
    if money:
        last = money[-1]
        used = float(last.get("committed_eur") or 0)
        cap = float(last.get("budget_eur") or 0) or 1
        out["ticket_budget_use"] = (used / cap, f"{used:.0f}/{cap:.0f} EUR", "")
    return out


def annotate_run(trace_id: str | None, events: list) -> None:
    if not (enabled() and trace_id):
        return
    metrics = run_metrics(events)
    if not metrics:
        return
    data = [
        {
            "trace_id": trace_id,
            "name": name,
            "annotator_kind": "CODE",
            "identifier": name,
            "result": {"score": score, "label": label, "explanation": expl or None},
        }
        for name, (score, label, expl) in metrics.items()
    ]

    def send() -> None:
        with _client() as c:
            c.post("/v1/trace_annotations", json={"data": data}).raise_for_status()

    _later(send)


def publish_eval(cases: list[dict], results: list[dict], meta: dict) -> dict:
    """Upload the golden set, create an experiment, add a run per case and an evaluation per metric. Sync."""
    if not enabled():
        return {"published": False, "reason": "Phoenix not configured"}
    try:
        with _client() as c:
            up = c.post(
                "/v1/datasets/upload",
                params={"sync": "true"},
                json={
                    "action": "create",
                    "name": DATASET,
                    "description": "Golden guest scenarios with the expected behaviour (docs/GOLDEN.md)",
                    "inputs": [{"id": x["id"], "turns": x["turns"]} for x in cases],
                    "outputs": [
                        {"expect": x.get("expect", {}), "best_answer": x.get("best_answer", "")} for x in cases
                    ],
                    "metadata": [{"title": x.get("title", ""), "tags": x.get("tags", [])} for x in cases],
                },
            )
            if up.status_code == 409 or (up.status_code >= 400 and "exist" in up.text.lower()):
                up = c.post(
                    "/v1/datasets/upload",
                    params={"sync": "true"},
                    json={
                        "action": "update",
                        "name": DATASET,
                        "inputs": [{"id": x["id"], "turns": x["turns"]} for x in cases],
                        "outputs": [
                            {"expect": x.get("expect", {}), "best_answer": x.get("best_answer", "")} for x in cases
                        ],
                        "metadata": [{"title": x.get("title", ""), "tags": x.get("tags", [])} for x in cases],
                    },
                )
            up.raise_for_status()
            ds_id = up.json()["data"]["dataset_id"]
            examples = c.get(f"/v1/datasets/{ds_id}/examples").json()["data"]
            by_case = {}
            for ex in examples["examples"]:
                by_case[ex["input"].get("id")] = ex["id"]
            exp = c.post(
                f"/v1/datasets/{ds_id}/experiments",
                json={"name": meta.get("name"), "description": meta.get("description"), "metadata": meta},
            )
            exp.raise_for_status()
            exp_id = exp.json()["data"]["id"]
            n_eval = 0
            for r in results:
                ex_id = by_case.get(r["id"])
                if not ex_id:
                    continue
                run = c.post(
                    f"/v1/experiments/{exp_id}/runs",
                    json={
                        "dataset_example_id": ex_id,
                        "output": {"reply": r.get("reply", ""), "checks": r["checks"]},
                        "repetition_number": 1,
                        "start_time": r["started"],
                        "end_time": r["ended"],
                        "trace_id": r.get("trace_id"),
                        "error": r.get("error"),
                    },
                )
                run.raise_for_status()
                run_id = run.json()["data"]["id"]
                now = datetime.now(UTC).isoformat()
                for name, ok in [("score", r["score"])] + [(k, 1.0 if v else 0.0) for k, v in r["checks"].items()]:
                    c.post(
                        "/v1/experiment_evaluations",
                        json={
                            "experiment_run_id": run_id,
                            "name": name,
                            "annotator_kind": "CODE",
                            "start_time": now,
                            "end_time": now,
                            "result": {"score": float(ok), "label": "pass" if ok >= 1 else "fail"},
                        },
                    ).raise_for_status()
                    n_eval += 1
            return {"published": True, "dataset_id": ds_id, "experiment_id": exp_id, "evaluations": n_eval}
    except (httpx.HTTPError, KeyError, ValueError) as exc:
        return {"published": False, "reason": f"{type(exc).__name__}: {str(exc)[:200]}"}
