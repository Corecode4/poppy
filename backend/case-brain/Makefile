# Case brain development tasks. The whole stack (containers) is run from the repository root: `make up`.
# `make help` lists targets.
SHELL := /bin/bash
DATA ?= ../../../arbio/arbio-bbh-2026/data
export ARBIO_DATA_HOST_DIR := $(abspath $(DATA))
OFFLINE := ARBIO_DATA_DIR=$(ARBIO_DATA_HOST_DIR) GRAPH_ENABLED=0 USE_LLM=0 CLASSIFIER_ENABLED=0 PHOENIX_COLLECTOR_ENDPOINT=
PORT ?= 8000
API ?= http://localhost:$(PORT)

.PHONY: help env setup test lint format dev run eval eval-offline bench janitor reset ontology-sqlite ontology-bootstrap clean

help: ## list targets
	@grep -E '^[a-z-]+:.*##' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-20s %s\n", $$1, $$2}'

env: ## create .env from the example and generate local passwords (Neo4j, Phoenix)
	@test -f .env || (cp .env.example .env && echo "created backend/case-brain/.env")
	@for k in NEO4J_PASSWORD PHOENIX_SECRET PHOENIX_ADMIN_SECRET; do \
	  grep -qE "^$$k=.+" .env || (grep -q "^$$k=" .env && sed -i "s/^$$k=.*/$$k=$$(openssl rand -hex 24)/" .env || echo "$$k=$$(openssl rand -hex 24)" >> .env); done

setup: ## install Python dependencies (uv)
	unset VIRTUAL_ENV; uv sync

test: ## unit, end-to-end and layer tests (no keys, no containers)
	unset VIRTUAL_ENV; $(OFFLINE) uv run pytest -q

lint: ## ruff check and format check
	unset VIRTUAL_ENV; uv run ruff check src tests && uv run ruff format --check src tests

format: ## apply ruff fixes and formatting
	unset VIRTUAL_ENV; uv run ruff check --fix src tests && uv run ruff format src tests

run: ## run the API on :$(PORT) (default 8000) without containers (in-memory graph, no models)
	unset VIRTUAL_ENV; $(OFFLINE) uv run uvicorn case_brain.interfaces.http.app:app --port $(PORT)

dev: env ## run the API with hot reload and keys from .env (start Neo4j/MCP with `make up` at the root, or set GRAPH_ENABLED=0)
	unset VIRTUAL_ENV; set -a; source .env; set +a; ARBIO_DATA_DIR=$(ARBIO_DATA_HOST_DIR) \
	  PHOENIX_COLLECTOR_ENDPOINT=http://localhost:6006/v1/traces PHOENIX_API_KEY=$$PHOENIX_ADMIN_SECRET \
	  uv run uvicorn case_brain.interfaces.http.app:app --reload --port $(PORT)

smart-turn: ## download Smart Turn v3.2 (pipecat-ai, BSD-2, 8.7 MB ONNX) for end-of-turn detection on calls
	curl -fL --proto '=https' -o models/smart-turn-v3.2-cpu.onnx \
	  https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.2-cpu.onnx
	sha256sum models/smart-turn-v3.2-cpu.onnx

call-check: ## live turn-taking check: a scripted caller phones the running stack (needs GRADIUM_API_KEY)
	unset VIRTUAL_ENV; uv run python scripts/call_check.py --brain $(or $(BRAIN),http://127.0.0.1:8000) $(ARGS)

photo-check: ## photo use cases (resources/photo_cases.yaml) against the running stack with models; BRAIN= to change
	unset VIRTUAL_ENV; uv run python scripts/photo_check.py --brain $(or $(BRAIN),http://127.0.0.1:8000) $(if $(ONLY),--only $(ONLY))

eval: ## golden eval against a running brain (models, graph); publishes to Phoenix
	curl -s -m 1500 -X POST $(API)/api/eval/run -H 'content-type: application/json' -d '{"wait":true}' \
	  | python3 -c "import json,sys;d=json.load(sys.stdin);print('score',d['score'],d['passed'],'/',d['cases'],'low',d['low']);[print(r['id'],r['score'],r['failed']) for r in d['results']]"

eval-offline: ## golden eval without keys or containers (deterministic path)
	unset VIRTUAL_ENV; $(OFFLINE) uv run python -c "import asyncio;from case_brain.application import evals;from case_brain.application.pipeline import Brain;\
	d=asyncio.run(evals.run(lambda s: Brain(s, record_graph=False), publish=False));print('score',d['score']);\
	[print(r['id'],r['score'],r['failed']) for r in d['results']]"

PROFILES ?= fast balanced standard
bench: env ## live latency/cost per reasoning profile (keys from .env; Neo4j and MCP from `make up`); PROFILES=, REPEAT=
	@unset VIRTUAL_ENV; mkdir -p .state; : > .state/bench.jsonl; set -a; source .env; set +a; \
	for p in $(PROFILES); do echo "running $$p ..."; \
	  REASONING=$$p ARBIO_DATA_DIR=$(ARBIO_DATA_HOST_DIR) PHOENIX_COLLECTOR_ENDPOINT= \
	  uv run python -m case_brain.application.bench --repeat $(or $(REPEAT),1) >> .state/bench.jsonl || exit 1; done; \
	uv run python -m case_brain.application.bench --table .state/bench.jsonl

janitor: ## graph janitor now (prunes); JANITOR_DRY=true previews
	curl -s -X POST $(API)/api/graph/janitor -H 'content-type: application/json' -d '{"dry_run":$(or $(JANITOR_DRY),false)}'

reset: ## delete the cases and events of the active graph version
	curl -fsS -X POST $(API)/api/reset && echo

ontology-sqlite: ## write the normalised SQLite database that NVIDIA auto-ontology ingests
	unset VIRTUAL_ENV; ARBIO_DATA_DIR=$(ARBIO_DATA_HOST_DIR) uv run python -m case_brain.infrastructure.ontology.build_sqlite ontology/arbio.sqlite

ontology-bootstrap: ontology-sqlite ## compile the bootstrap model YAML (auto-ontology format)
	unset VIRTUAL_ENV; uv run python -m case_brain.infrastructure.ontology.compile ontology/arbio.sqlite ontology/bootstrap.yaml

clean: ## remove local state, caches and generated ontology files
	rm -rf .state .pytest_cache .ruff_cache ontology/arbio.sqlite ontology/bootstrap.yaml
	find . -name __pycache__ -not -path "./.venv/*" -prune -exec rm -rf {} +
