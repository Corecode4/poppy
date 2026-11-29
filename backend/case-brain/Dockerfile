# One image for the case brain API, both MCP servers and the graph seed job. Build from the repository root so
# the dashboard pages can be copied in:  docker build -f backend/case-brain/Dockerfile .
FROM python:3.12.16-slim-trixie AS base
COPY --from=ghcr.io/astral-sh/uv:0.9 /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PROJECT_ENVIRONMENT=/opt/venv PATH=/opt/venv/bin:$PATH \
    PYTHONUNBUFFERED=1 STATE_DIR=/state HOME=/state HF_HOME=/state/hf \
    DASHBOARD_DIR=/app/dashboard ONTOLOGY_EXPORTS=/app/ontology/exports \
    SMART_TURN_MODEL=/app/models/smart-turn-v3.2-cpu.onnx
WORKDIR /app
COPY backend/case-brain/pyproject.toml backend/case-brain/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY backend/case-brain/src ./src
COPY backend/case-brain/ontology ./ontology
# Smart Turn end-of-turn model, if `make smart-turn` fetched it; calls fall back to a transcript check without it.
COPY backend/case-brain/models ./models
COPY frontend/brain-dashboard ./dashboard
RUN uv sync --frozen --no-dev --no-editable
RUN groupadd --system app && useradd --system --gid app --home /app app \
    && mkdir -p /state/models && chown -R app:app /state
# Prefetch the classifier model so the container works offline (falls back to keywords if this fails).
USER app
RUN python -c "from fastembed import TextEmbedding as T; m = T('sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2', cache_dir='/state/models'); print(len(list(m.embed(['ok']))[0]))" \
    || echo "classifier model not prefetched; keyword classifier will be used"
EXPOSE 8000 8101 8102
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD python -c "import socket,os; socket.create_connection(('127.0.0.1', int(os.environ.get('HEALTH_PORT','8000'))), 2)"
CMD ["uvicorn", "case_brain.interfaces.http.app:app", "--host", "0.0.0.0", "--port", "8000"]
