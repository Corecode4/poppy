"""Make tool results readable in events: a trimmed JSON object instead of an escaped string.

Lists keep their first items plus a count, long strings are cut, nesting is capped. MCP results arrive
wrapped ({"content": [{"type": "text", "text": "<json>"}], "structuredContent": ...}); they are unwrapped.
"""

import json

MAX_ITEMS = 3
MAX_STR = 160
MAX_DEPTH = 3


def unwrap(resp: object) -> object:
    if isinstance(resp, dict):
        if "structuredContent" in resp and resp["structuredContent"] is not None:
            sc = resp["structuredContent"]
            return sc.get("result", sc) if isinstance(sc, dict) and set(sc) == {"result"} else sc
        content = resp.get("content")
        if isinstance(content, list) and content and isinstance(content[0], dict) and "text" in content[0]:
            texts = [c.get("text", "") for c in content if isinstance(c, dict)]
            joined = texts[0] if len(texts) == 1 else "[" + ",".join(texts) + "]"
            try:
                return json.loads(joined)
            except ValueError:
                return joined
        if set(resp) == {"result"}:
            return resp["result"]
    return resp


def compact(obj: object, depth: int = 0) -> object:
    if isinstance(obj, str):
        return obj if len(obj) <= MAX_STR else obj[:MAX_STR] + f"… (+{len(obj) - MAX_STR} chars)"
    if isinstance(obj, list):
        items = [compact(x, depth + 1) for x in obj[:MAX_ITEMS]]
        if len(obj) > MAX_ITEMS:
            items.append(f"… {len(obj) - MAX_ITEMS} more")
        return items
    if isinstance(obj, dict):
        if depth >= MAX_DEPTH:
            return f"{{{len(obj)} fields}}"
        return {k: compact(v, depth + 1) for k, v in list(obj.items())[:12]}
    return obj


def describe(obj: object) -> str:
    """One-line shape for the event summary: '5 items', '12 fields', 'error: ...'."""
    if isinstance(obj, dict) and "error" in obj:
        return f"error: {str(obj['error'])[:80]}"
    if isinstance(obj, list):
        return f"{len(obj)} item{'s' if len(obj) != 1 else ''}"
    if isinstance(obj, dict):
        return f"{len(obj)} fields"
    return f"{len(str(obj))} chars"
