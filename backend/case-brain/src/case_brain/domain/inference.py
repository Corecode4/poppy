"""Inference metrics: throughput and latency summaries. Pure functions over numbers."""

import math


def tokens_per_second(output_tokens: int, thinking_tokens: int, model_seconds: float) -> float:
    """Generated tokens (output + thinking) per second of model time; 0 when nothing was measured."""
    generated = output_tokens + thinking_tokens
    return round(generated / model_seconds, 1) if model_seconds > 0 and generated > 0 else 0.0


def percentile(values: list[float], p: float) -> float:
    """Nearest-rank percentile (p in 0..100); 0 for an empty list."""
    if not values:
        return 0.0
    ordered = sorted(values)
    rank = max(1, math.ceil(p / 100 * len(ordered)))
    return ordered[rank - 1]


def summary(values: list[float], digits: int = 2) -> dict:
    """count, mean, p50, p95 and max of a series."""
    if not values:
        return {"count": 0, "mean": 0.0, "p50": 0.0, "p95": 0.0, "max": 0.0}
    return {
        "count": len(values),
        "mean": round(sum(values) / len(values), digits),
        "p50": round(percentile(values, 50), digits),
        "p95": round(percentile(values, 95), digits),
        "max": round(max(values), digits),
    }
