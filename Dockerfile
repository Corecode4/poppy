# One image for the brain API, both MCP servers and the seed job.
FROM python:3.12.16-slim-trixie AS base
COPY --from=ghcr.io/astral-sh/uv:0.9 /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PROJECT_ENVIRONMENT=/opt/venv PATH=/opt/venv/bin:$PATH \
    PYTHONUNBUFFERED=1 STATE_DIR=/state HOME=/state HF_HOME=/state/hf
WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY spare_key ./spare_key
COPY ontology ./ontology
RUN groupadd --system app && useradd --system --gid app --home /app app \
    && mkdir -p /state/models && chown -R app:app /state
# Prefetch the classifier model so the container works offline (falls back to keywords if this fails).
USER app
RUN python -c "from fastembed import TextEmbedding as T; m = T('sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2', cache_dir='/state/models'); print(len(list(m.embed(['ok']))[0]))" \
    || echo "classifier model not prefetched; keyword classifier will be used"
EXPOSE 8000 8101 8102
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD python -c "import socket,os; socket.create_connection(('127.0.0.1', int(os.environ.get('HEALTH_PORT','8000'))), 2)"
CMD ["uvicorn", "spare_key.api:app", "--host", "0.0.0.0", "--port", "8000"]
