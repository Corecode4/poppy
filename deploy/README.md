# Deployment

| Folder   | What                                                                                   | Status        |
| -------- | -------------------------------------------------------------------------------------- | ------------- |
| `local/` | `compose.yaml`: the whole stack on one machine (Poppy API, case brain, MCP servers, Neo4j, Phoenix) | in use |
| `cloud/` | cloud deployment                                                                        | not set up yet |

Both images build from the repository root, because each backend serves pages from `frontend/`:

```bash
docker build -f backend/poppy-api/Dockerfile -t poppy-api:dev .
docker build -f backend/case-brain/Dockerfile -t poppy-case-brain:dev .
```

`make build` and `make up` at the root do this through `local/compose.yaml`.

## Services in `local/compose.yaml`

| Service     | Image               | Port (127.0.0.1) | Notes                                                          |
| ----------- | ------------------- | ---------------- | -------------------------------------------------------------- |
| `poppy-api` | `poppy-api:dev`     | 3100             | Node API plus the Poppy web app; SQLite in the `poppy-data` volume |
| `brain`     | `poppy-case-brain:dev` | 8000          | case brain API plus its dashboard; event log in the `state` volume |
| `mcp-data`  | `poppy-case-brain:dev` | 8101          | MCP server: data pack and knowledge graph (read only)          |
| `mcp-tools` | `poppy-case-brain:dev` | 8102          | MCP server: web search, playbook steps                         |
| `seed`      | `poppy-case-brain:dev` | none          | one-off job: loads the data pack, playbook and ontology into Neo4j |
| `neo4j`     | `neo4j:2026.10.2-community` | 7474, 7687 | knowledge graph                                              |
| `phoenix`   | `arizephoenix/phoenix:22.1.0-nonroot` | 6006 | traces (tmpfs, lost on restart)                         |

Host ports can be moved with `POPPY_PORT`, `BRAIN_PORT`, `MCP_DATA_PORT`, `MCP_TOOLS_PORT`, `NEO4J_HTTP_PORT`,
`NEO4J_BOLT_PORT` and `PHOENIX_PORT`; `make ports` checks they are free. The seed job retries while a new Neo4j
database is still starting.

Secrets come from `backend/case-brain/.env` and `backend/poppy-api/.env` (git-ignored; `make env` creates them).
The Arbio data pack is mounted read-only from `ARBIO_DATA_HOST_DIR` (the root Makefile sets it from `DATA`).
