"""OpenTelemetry tracing to Arize Phoenix (open source). ADK agents, model calls and MCP tool calls
are instrumented by OpenInference; the brain adds one span per pipeline stage, so a trace shows the
whole route from the message to the reply."""

from contextlib import contextmanager

from opentelemetry import trace

from .config import SETTINGS

_tracer = trace.get_tracer("spare_key.brain")
_ready = False


def setup() -> bool:
    global _ready
    if _ready or not SETTINGS.phoenix_endpoint:
        return _ready
    from openinference.instrumentation.google_adk import GoogleADKInstrumentor
    from phoenix.otel import register

    provider = register(project_name="spare-key", endpoint=SETTINGS.phoenix_endpoint, batch=True, verbose=False)
    GoogleADKInstrumentor().instrument(tracer_provider=provider)
    _ready = True
    return True


@contextmanager
def stage(name: str, **attrs: str | int | float | bool):
    with _tracer.start_as_current_span(name) as span:
        span.set_attribute("openinference.span.kind", "CHAIN")
        for k, v in attrs.items():
            span.set_attribute(f"spare_key.{k}", v)
        yield span


def current_trace_id() -> str | None:
    ctx = trace.get_current_span().get_span_context()
    return format(ctx.trace_id, "032x") if ctx.is_valid else None
