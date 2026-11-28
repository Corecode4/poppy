# Spare Key case brain. `make help` lists targets.
SHELL := /bin/bash
COMPOSE := docker compose
DATA ?= ../../arbio-bbh-2026/data
export ARBIO_DATA_HOST_DIR := $(abspath $(DATA))

.PHONY: help env up down logs seed ui traces ps test lint dev mcp ontology-sqlite ontology-bootstrap reset clean eval eval-offline janitor ops-report

help: ## list targets
	@grep -E '^[a-z-]+:.*##' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-20s %s\n", $$1, $$2}'

env: ## create .env from the example (fill GEMINI_API_KEY, TAVILY_API_KEY, NEO4J_PASSWORD)
	@test -f .env || (cp .env.example .env && echo "created .env")
	@for k in NEO4J_PASSWORD PHOENIX_SECRET PHOENIX_ADMIN_SECRET; do \
	  grep -qE "^$$k=.+" .env || (grep -q "^$$k=" .env && sed -i.bak "s/^$$k=.*/$$k=$$(openssl rand -hex 24)/" .env && rm -f .env.bak || echo "$$k=$$(openssl rand -hex 24)" >> .env); done

up: env ## build and start everything (neo4j, phoenix, seed, 2 MCP servers, brain + UI)
	@test -d "$(ARBIO_DATA_HOST_DIR)" || (echo "data pack not found at $(ARBIO_DATA_HOST_DIR); pass DATA=/path/to/arbio-bbh-2026/data" && exit 1)
	$(COMPOSE) up -d --build
	@echo "UI       http://localhost:8000"
	@echo "Traces   http://localhost:6006 (first login admin@localhost / admin, then set a new password)"
	@echo "Neo4j    http://localhost:7474 (user neo4j, password in .env)"

down: ## stop containers (keeps volumes)
	$(COMPOSE) down

logs: ## follow brain + MCP logs
	$(COMPOSE) logs -f brain mcp-data mcp-tools

ps: ## container status
	$(COMPOSE) ps

seed: ## (re)load entities, playbook and ontology into Neo4j
	$(COMPOSE) run --rm seed

reset: ## delete all cases and events (keeps the data graph)
	curl -fsS -X POST http://localhost:8000/api/reset && echo

ui: ## open the UI
	xdg-open http://localhost:8000 2>/dev/null || open http://localhost:8000

traces: ## open Phoenix
	xdg-open http://localhost:6006 2>/dev/null || open http://localhost:6006

test: ## unit + end-to-end tests (no keys, no containers needed)
	unset VIRTUAL_ENV; ARBIO_DATA_DIR=$(ARBIO_DATA_HOST_DIR) GRAPH_ENABLED=0 USE_LLM=0 CLASSIFIER_ENABLED=0 uv run pytest -q

eval: ## golden eval against the running stack (LLM, graph); publishes to Phoenix; low score runs janitor + compaction
	curl -s -m 1500 -X POST localhost:8000/api/eval/run -H 'content-type: application/json' -d '{"wait":true}' \
	  | python3 -c "import json,sys;d=json.load(sys.stdin);print('score',d['score'],d['passed'],'/',d['cases'],'low',d['low']);[print(r['id'],r['score'],r['failed']) for r in d['results']]"

eval-offline: ## golden eval without keys or containers (deterministic path, no Phoenix)
	unset VIRTUAL_ENV; ARBIO_DATA_DIR=$(ARBIO_DATA_HOST_DIR) GRAPH_ENABLED=0 USE_LLM=0 CLASSIFIER_ENABLED=0 \
	  PHOENIX_COLLECTOR_ENDPOINT= uv run python -c "import asyncio;from spare_key import evals;from spare_key.brain import Brain;\
	d=asyncio.run(evals.run(lambda s: Brain(s, record_graph=False), publish=False));print('score',d['score']);\
	[print(r['id'],r['score'],r['failed']) for r in d['results']]"

janitor: ## graph janitor agent now (prunes); use JANITOR_DRY=true to preview
	curl -s -X POST localhost:8000/api/graph/janitor -H 'content-type: application/json' -d '{"dry_run":$(or $(JANITOR_DRY),false)}'

ops-report: ## replay the 14 situations with and without the morning check, then stress scenarios with costs
	unset VIRTUAL_ENV; ARBIO_DATA_DIR=$(ARBIO_DATA_HOST_DIR) uv run python -m spare_key.ops.report

lint: ## ruff
	unset VIRTUAL_ENV; uv run ruff check spare_key tests && uv run ruff format --check spare_key tests

dev: ## run the API locally with hot reload (needs `make up` for neo4j/MCP or GRAPH_ENABLED=0)
	unset VIRTUAL_ENV; set -a; source .env; set +a; ARBIO_DATA_DIR=$(ARBIO_DATA_HOST_DIR) \
	  PHOENIX_COLLECTOR_ENDPOINT=http://localhost:6006/v1/traces PHOENIX_API_KEY=$$PHOENIX_ADMIN_SECRET uv run uvicorn spare_key.api:app --reload --port 8000

ontology-sqlite: ## write the normalised SQLite database that NVIDIA auto-ontology ingests
	unset VIRTUAL_ENV; ARBIO_DATA_DIR=$(ARBIO_DATA_HOST_DIR) uv run python -m spare_key.ontology.build_sqlite ontology/arbio.sqlite

ontology-bootstrap: ontology-sqlite ## compile the bootstrap model YAML (auto-ontology format)
	unset VIRTUAL_ENV; uv run python -m spare_key.ontology.compile ontology/arbio.sqlite ontology/bootstrap.yaml

clean: ## remove containers, volumes and local state
	$(COMPOSE) down -v; rm -rf .state ontology/arbio.sqlite ontology/bootstrap.yaml
