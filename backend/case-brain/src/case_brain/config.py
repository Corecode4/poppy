"""Settings read once from the environment. Secrets never get logged."""

import os
from dataclasses import dataclass
from pathlib import Path

# backend/case-brain/src/case_brain/config.py → the repository root is five levels up
REPO_DASHBOARD = Path(__file__).resolve().parents[4] / "frontend" / "brain-dashboard"


def _flag(name: str, default: str) -> bool:
    return os.environ.get(name, default).strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class Settings:
    data_dir: Path
    state_dir: Path
    gemini_api_key: str
    gemini_model: str
    gemini_fast_model: str
    reasoning: str  # reasoning profile id (resources/reasoning.yaml)
    agent_models: str  # per-agent model overrides: "planner_agent=gemini-flash-latest,..."
    jev_fast_confidence: float  # Jev confidence at which the triage model is skipped (0 = never)
    tavily_api_key: str
    neo4j_uri: str
    neo4j_user: str
    neo4j_password: str
    graph_enabled: bool
    mcp_data_url: str
    mcp_tools_url: str
    phoenix_endpoint: str
    classifier_model: str
    classifier_enabled: bool
    classifier_backend: str
    openrouter_api_key: str
    openrouter_decisions_url: str
    jev_model: str
    jev_timeout_s: float
    jev_force_ipv4: bool
    snapshot_at: str
    dashboard_dir: Path  # the dashboard pages (frontend/brain-dashboard); DASHBOARD_DIR in containers
    cors_origins: tuple[str, ...]  # browser origins allowed to call the API (the web app); empty = same origin only

    @property
    def use_llm(self) -> bool:
        return bool(self.gemini_api_key) and _flag("USE_LLM", "1") and self.reasoning != "rules"


def load_settings() -> Settings:
    key = os.environ.get("GEMINI_API_KEY", "") or os.environ.get("GOOGLE_API_KEY", "")
    if key:
        # google-genai (used by ADK) reads GOOGLE_API_KEY; mirror the Gemini key there.
        os.environ.setdefault("GOOGLE_API_KEY", key)
        os.environ.setdefault("GOOGLE_GENAI_USE_VERTEXAI", "FALSE")
    return Settings(
        data_dir=Path(os.environ.get("ARBIO_DATA_DIR", "../../../arbio/arbio-bbh-2026/data")),
        state_dir=Path(os.environ.get("STATE_DIR", "./.state")),
        gemini_api_key=key,
        gemini_model=os.environ.get("GEMINI_MODEL", "gemini-flash-latest"),
        gemini_fast_model=os.environ.get("GEMINI_FAST_MODEL", "gemini-flash-lite-latest"),
        reasoning=os.environ.get("REASONING", "").strip().lower(),
        agent_models=os.environ.get("AGENT_MODELS", ""),
        jev_fast_confidence=float(os.environ.get("JEV_FAST_CONFIDENCE", "0.85")),
        tavily_api_key=os.environ.get("TAVILY_API_KEY", ""),
        neo4j_uri=os.environ.get("NEO4J_URI", "bolt://localhost:7687"),
        neo4j_user=os.environ.get("NEO4J_USER", "neo4j"),
        neo4j_password=os.environ.get("NEO4J_PASSWORD", ""),
        graph_enabled=_flag("GRAPH_ENABLED", "1"),
        mcp_data_url=os.environ.get("MCP_DATA_URL", "http://localhost:8101/mcp"),
        mcp_tools_url=os.environ.get("MCP_TOOLS_URL", "http://localhost:8102/mcp"),
        phoenix_endpoint=os.environ.get("PHOENIX_COLLECTOR_ENDPOINT", ""),
        classifier_model=os.environ.get(
            "CLASSIFIER_MODEL", "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"
        ),
        classifier_enabled=_flag("CLASSIFIER_ENABLED", "1"),
        classifier_backend=os.environ.get(
            "CLASSIFIER_BACKEND", "jev" if os.environ.get("OPENROUTER_API_KEY") else "local"
        ),
        openrouter_api_key=os.environ.get("OPENROUTER_API_KEY", ""),
        openrouter_decisions_url=os.environ.get(
            "OPENROUTER_DECISIONS_URL", "https://openrouter.ai/api/alpha/decisions"
        ),
        jev_model=os.environ.get("JEV_MODEL", "typesafe/jev-1.13"),
        jev_timeout_s=float(os.environ.get("JEV_TIMEOUT_S", "4")),
        jev_force_ipv4=_flag("JEV_FORCE_IPV4", "1"),
        snapshot_at=os.environ.get("SNAPSHOT_AT", "2026-11-28T10:00:00+01:00"),
        dashboard_dir=Path(os.environ.get("DASHBOARD_DIR") or REPO_DASHBOARD),
        cors_origins=tuple(o.strip() for o in os.environ.get("CORS_ORIGINS", "").split(",") if o.strip()),
    )


SETTINGS = load_settings()
