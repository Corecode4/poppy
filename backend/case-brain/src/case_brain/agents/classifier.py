"""Fast, typed case-type decision that runs before any LLM call.

Order of backends:
1. TypeSafe Jev (System One decision model) through OpenRouter's Decisions API, when
   OPENROUTER_API_KEY is set. One request asks two typed questions in parallel: the case type
   (a choice over the playbook's case types) and the urgency (P1-P4). It returns a choice with
   calibrated probabilities, not prose.
2. A local multilingual embedding model (ONNX via fastembed, CPU) against playbook prototypes.
3. A keyword matcher, so the demo never depends on a network call or a download.
A Jev refusal, a missing answer or an HTTP error counts as "not answered" and falls through to
the local backends (fail closed: Jev never decides alone on a missing answer).
"""

import threading
import time
from dataclasses import dataclass
from functools import cache

import httpx
import numpy as np
from pydantic import BaseModel, ValidationError

from case_brain.config import SETTINGS
from case_brain.domain.playbook import case_types


@dataclass(frozen=True)
class Category:
    case_type: str
    confidence: float
    method: str
    latency_ms: float
    runner_up: str | None
    urgency: str | None = None
    probabilities: dict[str, float] | None = None
    input_tokens: int = 0
    cost_usd: float | None = None


def keyword_classify(text: str) -> Category:
    t0 = time.perf_counter()
    low = text.lower()
    scores = {name: sum(len(k) for k in ct["keywords"] if k.lower() in low) for name, ct in case_types().items()}
    ranked = sorted(scores.items(), key=lambda kv: -kv[1])
    best, second = ranked[0], ranked[1]
    if best[1] == 0:
        return Category("question", 0.3, "keywords", (time.perf_counter() - t0) * 1000, None)
    conf = min(0.95, 0.5 + 0.5 * (best[1] - second[1]) / max(best[1], 1))
    return Category(best[0], round(conf, 2), "keywords", round((time.perf_counter() - t0) * 1000, 2), second[0])


class EmbeddingClassifier:
    def __init__(self, model_name: str) -> None:
        from fastembed import TextEmbedding

        self.model = TextEmbedding(model_name=model_name, cache_dir=str(SETTINGS.state_dir / "models"))
        self.labels: list[str] = []
        protos: list[str] = []
        for name, ct in case_types().items():
            for phrase in [ct["label"], *ct["keywords"]]:
                self.labels.append(name)
                protos.append(phrase)
        self.protos = self._embed(protos)

    def _embed(self, texts: list[str]) -> np.ndarray:
        vecs = np.array(list(self.model.embed(texts)))
        return vecs / np.linalg.norm(vecs, axis=1, keepdims=True)

    def classify(self, text: str) -> Category:
        t0 = time.perf_counter()
        sims = self.protos @ self._embed([text])[0]
        best: dict[str, float] = {}
        for label, s in zip(self.labels, sims, strict=True):
            best[label] = max(best.get(label, -1.0), float(s))
        ranked = sorted(best.items(), key=lambda kv: -kv[1])
        return Category(
            ranked[0][0],
            round(ranked[0][1], 3),
            "embedding",
            round((time.perf_counter() - t0) * 1000, 2),
            ranked[1][0],
        )


URGENCY = {
    "P1": "Act at once: safety or health risk, guest locked out, child or vulnerable person affected, "
    "no heating in cold weather",
    "P2": "Within 2 hours: a core service is broken (hot water, heating, cleanliness on arrival)",
    "P3": "Same working day: a comfort item or amenity is broken, a stay change request",
    "P4": "Within 24 hours: a general question or information request",
}


class _JevAnswer(BaseModel):
    type: str
    choice: str | None = None
    probabilities: dict[str, float] | None = None
    confidence: float | None = None


class _JevResponse(BaseModel):
    answers: dict[str, _JevAnswer] = {}
    usage: dict | None = None


def jev_request(text: str) -> dict:
    """`text` may hold earlier conversation lines before the latest message (see memory.classifier_text)."""
    criteria = {name: f"{ct['label']}. Signals: {', '.join(ct['keywords'][:10])}" for name, ct in case_types().items()}
    return {
        "model": SETTINGS.jev_model,
        "state": text[-4000:],
        "questions": {
            "case_type": {
                "type": "choice",
                "instructions": "Which kind of guest problem or request is this message about?",
                "criteria": criteria,
            },
            "urgency": {
                "type": "choice",
                "instructions": "How urgent is it for a short-term rental operator?",
                "criteria": URGENCY,
            },
        },
    }


@cache
def _jev_http() -> httpx.Client:
    """One keep-alive client for every Jev call. A new client per call paid a fresh TLS handshake each time, and on
    hosts with a broken IPv6 route the connect hung on IPv6 first (measured: 8.2 s per call, 0.2 s warm). The
    client prefers IPv4 (JEV_FORCE_IPV4=0 turns that off) and gives up connecting after 2 s."""
    # local_address only picks the outgoing address family (IPv4); nothing listens on it
    ipv4 = "0.0.0.0"  # noqa: S104
    transport = httpx.HTTPTransport(local_address=ipv4, retries=1) if SETTINGS.jev_force_ipv4 else None
    return httpx.Client(
        timeout=httpx.Timeout(SETTINGS.jev_timeout_s, connect=2.0),
        transport=transport,
        limits=httpx.Limits(max_keepalive_connections=4, keepalive_expiry=300),
    )


def warm_up() -> bool:
    """Open the Jev connection before the first guest message (TLS handshake off the critical path)."""
    if not (SETTINGS.openrouter_api_key and SETTINGS.classifier_backend == "jev"):
        return False
    try:
        _jev_http().head(SETTINGS.openrouter_decisions_url)
    except httpx.HTTPError:
        return False
    return True


def jev_classify(text: str, client: httpx.Client | None = None) -> Category | None:
    """Ask Jev through OpenRouter. Returns None when Jev did not answer (error, refusal, missing key)."""
    if not SETTINGS.openrouter_api_key:
        return None
    t0 = time.perf_counter()
    http = client or _jev_http()
    try:
        resp = http.post(
            SETTINGS.openrouter_decisions_url,
            json=jev_request(text),
            headers={"Authorization": f"Bearer {SETTINGS.openrouter_api_key}", "X-Title": "poppy-case-brain"},
        )
        if resp.status_code != 200:
            return None
        body = _JevResponse.model_validate(resp.json())
    except (httpx.HTTPError, ValueError, ValidationError):
        return None
    ct = body.answers.get("case_type")
    if not ct or ct.type != "choice" or ct.choice not in case_types():
        return None  # refusal or missing answer: not a negative verdict, fall through
    urg = body.answers.get("urgency")
    ranked = sorted((ct.probabilities or {}).items(), key=lambda kv: -kv[1])
    return Category(
        case_type=ct.choice,
        confidence=round(ct.confidence if ct.confidence is not None else (ranked[0][1] if ranked else 0.0), 3),
        method="jev",
        latency_ms=round((time.perf_counter() - t0) * 1000, 1),
        runner_up=ranked[1][0] if len(ranked) > 1 else None,
        urgency=urg.choice if urg and urg.type == "choice" and urg.choice in URGENCY else None,
        probabilities=dict(ranked[:4]) or None,
        input_tokens=int((body.usage or {}).get("input_tokens") or 0),
        cost_usd=(body.usage or {}).get("cost"),
    )


_lock = threading.Lock()
_model: EmbeddingClassifier | None = None
_failed = False


def classify(text: str) -> Category:
    """Jev first (if configured), then the local embedding vote combined with keywords."""
    global _model, _failed
    if SETTINGS.classifier_backend == "jev":
        jev = jev_classify(text)
        if jev:
            return jev
    kw = keyword_classify(text)
    if not SETTINGS.classifier_enabled or _failed:
        return kw
    with _lock:
        if _model is None:
            try:
                _model = EmbeddingClassifier(SETTINGS.classifier_model)
            except Exception:  # noqa: BLE001 - offline or missing model: keywords keep working
                _failed = True
                return kw
    emb = _model.classify(text)
    if kw.method == "keywords" and kw.confidence >= 0.7 and kw.case_type != emb.case_type:
        return Category(kw.case_type, kw.confidence, "keywords>embedding", emb.latency_ms, emb.case_type)
    return emb
