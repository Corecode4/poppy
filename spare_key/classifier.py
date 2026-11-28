"""Fast case-type categorisation that runs before any LLM call.

A small multilingual embedding model (ONNX via fastembed, CPU, a few ms per message) compares the
message with prototype phrases from the playbook. If the model is not available the keyword
matcher answers instead, so the demo never depends on a download. Swap the model with
CLASSIFIER_MODEL.
"""

import threading
import time
from dataclasses import dataclass

import numpy as np

from .config import SETTINGS
from .playbook import case_types


@dataclass(frozen=True)
class Category:
    case_type: str
    confidence: float
    method: str
    latency_ms: float
    runner_up: str | None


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


_lock = threading.Lock()
_model: EmbeddingClassifier | None = None
_failed = False


def classify(text: str) -> Category:
    """Embedding vote combined with keywords; keyword hits win when the embedding is unsure."""
    global _model, _failed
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
