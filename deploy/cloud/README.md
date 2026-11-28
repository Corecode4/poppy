# Cloud deployment (not set up yet)

Nothing here is deployed. This folder is reserved for the cloud setup (infrastructure as code and a deploy
script). Before anything is deployed, these must be decided and in place:

- **Where it runs.** One container service per image (`poppy-api`, `poppy-case-brain`, and the two MCP servers from
  the brain image), plus a managed or self-hosted Neo4j and a trace backend.
- **Secrets.** In a secret manager, never in images or in this repository: Gemini, OpenRouter, Tavily, Gradium keys,
  Neo4j and Phoenix credentials.
- **State.** Durable storage for the Poppy SQLite database and the brain's event log (or a move to a managed
  database), and persistent Phoenix storage (local traces live in tmpfs).
- **Production sign-in.** `backend/poppy-api` refuses to start with `NODE_ENV=production` until e-mail delivery and
  abuse controls are configured.
- **Data pack.** The Arbio data pack is not in the repository and must be provided to the brain separately.
- **Network.** HTTPS in front of the Poppy API and the brain; `CORS_ORIGINS` on the brain set to the Poppy origin;
  the MCP servers, Neo4j and Phoenix reachable only inside the private network.
