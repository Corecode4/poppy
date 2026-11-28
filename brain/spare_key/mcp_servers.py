"""Two FastMCP servers (streamable HTTP):

- `data`  (port 8101): the Arbio data pack and the Neo4j knowledge graph, read-only.
- `tools` (port 8102): Tavily web search and the playbook's allowed steps.

Usage: python -m spare_key.mcp_servers data|tools
"""

import sys

from fastmcp import FastMCP

from . import tools_impl as t

READ_ONLY = {"readOnlyHint": True, "openWorldHint": False}

data_server = FastMCP(
    "spare-key-data",
    instructions="Read-only access to Arbio's units, reservations, locks, jobs, knowledge, mailbox and the "
    "knowledge graph. Ids look like rsv-…, unt-…, bld-…. Never guess ids; search first.",
)
for fn in (
    t.get_reservation,
    t.find_reservations,
    t.get_conversation,
    t.who_can_act,
    t.free_flats,
    t.get_unit_context,
    t.building_occupancy,
    t.search_knowledge,
    t.search_ops_mailbox,
    t.graph_neighbors,
    t.past_cases_for_unit,
    t.ontology_lookup,
    t.list_teams,
    t.similar_cases,
):
    data_server.tool(fn, annotations=READ_ONLY)

tools_server = FastMCP(
    "spare-key-tools",
    instructions="Web search (untrusted results) and the playbook's allowed steps per case type.",
)
tools_server.tool(t.web_search, annotations={"readOnlyHint": True, "openWorldHint": True})
tools_server.tool(t.allowed_steps, annotations=READ_ONLY)


def main() -> None:
    which = sys.argv[1] if len(sys.argv) > 1 else "data"
    server, port = (data_server, 8101) if which == "data" else (tools_server, 8102)
    server.run(transport="http", host="0.0.0.0", port=port, show_banner=False)  # noqa: S104 - container port


if __name__ == "__main__":
    main()
