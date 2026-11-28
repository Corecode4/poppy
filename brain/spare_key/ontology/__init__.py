"""Ontology pipeline.

1. `build_sqlite`: Arbio JSON -> a normalised SQLite database with declared keys. This is the
   source NVIDIA auto-ontology ingests (it ships a SQLite connector).
2. `compile`: a deterministic bootstrap model in auto-ontology's model YAML format
   (data_layer + semantic_layer), so the demo has an ontology without the auto-ontology stack.
3. `load`: loads a model YAML (the bootstrap, or an export from auto-ontology) into Neo4j.
"""
