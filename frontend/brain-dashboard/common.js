// Shared helpers for the brain UI pages: escaping, actor lanes and colours, readable event payloads, cost meter.
const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );
async function api(path, opt) {
  const r = await fetch(path, opt);
  if (!r.ok) throw new Error((await r.text()).slice(0, 300));
  return r.json();
}
const money = (x) => (x == null ? "–" : "$" + Number(x).toFixed(x < 0.01 ? 5 : 4));

// Lanes of the decision path, in pipeline order. Each actor maps to one lane.
const LANES = [
  ["guest", "Guest / operator", "#2f6fed"],
  ["memory", "Memory", "#0b7285"],
  ["classifier", "Classifier (Jev)", "#5a7a00"],
  ["triage_agent", "Triage agent", "#7a4fd6"],
  ["case_manager", "Case manager", "#8e44ad"],
  ["detectors", "Detectors", "#a93226"],
  ["investigator_agent", "Investigator agent", "#7a4fd6"],
  ["tools", "MCP tools", "#3a7ca5"],
  ["planner_agent", "Planner agent", "#7a4fd6"],
  ["guards", "Guards + guardrails", "#c0392b"],
  ["dispatcher", "Dispatcher (vendors, budget)", "#9a6700"],
  ["actuator", "Actuator", "#d35400"],
  ["writer_agent", "Writer agent", "#7a4fd6"],
  ["reviewer", "Reply reviewer", "#b0306e"],
  ["meter", "Meter", "#6b6b6b"],
  ["human", "Human", "#16794f"],
  ["janitor", "Janitor / eval", "#4a6670"],
];
function laneOf(e) {
  const a = e.actor || "";
  if (a === "guest" || a === "operator") return "guest";
  if (a === "memory" || a === "precedents" || a === "resolver") return "memory";
  if (a === "classifier") return "classifier";
  if (a.startsWith("triage")) return "triage_agent";
  if (a === "case_manager" || a === "projection") return "case_manager";
  if (a.startsWith("detector")) return "detectors";
  if (e.type === "tool.result") return "tools";
  if (a.startsWith("investigator")) return "investigator_agent";
  if (a.startsWith("planner")) return "planner_agent";
  if (a === "guards" || a === "guardrails" || a === "leak_filter") return "guards";
  if (a === "dispatcher") return "dispatcher";
  if (a === "actuator") return "actuator";
  if (a === "reviewer" || a.startsWith("reviewer")) return "reviewer";
  if (a.startsWith("janitor") || a === "evaluator") return "janitor";
  if (a.startsWith("writer")) return "writer_agent";
  if (a === "meter" || a === "brain") return "meter";
  if (a.startsWith("human") || a.startsWith("dev") || a === "policy") return "human";
  return "tools";
}
const laneColor = (lane) => (LANES.find((l) => l[0] === lane) || [0, 0, "#888"])[2];
const actorColor = (a) => laneColor(laneOf({ actor: a, type: "" }));

// Payload as a small key/value tree: no quotes, no braces, nothing escaped twice.
function kvTree(v, depth = 0) {
  if (v == null || v === "") return '<span class="mut">–</span>';
  if (v !== Object(v)) {
    const s = String(v);
    return s.length > 400
      ? `<span class="txt">${esc(s.slice(0, 400))}…</span>`
      : `<span class="txt">${esc(s)}</span>`;
  }
  if (Array.isArray(v)) {
    if (!v.length) return '<span class="mut">none</span>';
    if (v.every((x) => x == null || x !== Object(x)))
      return v.map((x) => `<span class="tag">${esc(x)}</span>`).join(" ");
    return `<ol class="kvl">${v.map((x) => `<li>${kvTree(x, depth + 1)}</li>`).join("")}</ol>`;
  }
  const keys = Object.keys(v).filter((k) => !k.startsWith("_"));
  if (!keys.length) return '<span class="mut">–</span>';
  if (depth > 3) return `<span class="mut">${keys.length} fields</span>`;
  return `<dl class="kv">${keys.map((k) => `<dt>${esc(k.replaceAll("_", " "))}</dt><dd>${kvTree(v[k], depth + 1)}</dd>`).join("")}</dl>`;
}

const pct = (x) => (x == null ? "" : Math.round(x * 100) + "%");
const list = (xs) => (xs || []).map((x) => `<span class="tag">${esc(x)}</span>`).join(" ");

// One readable line plus the details that matter, per event type.
function readable(e) {
  const p = e.payload || {};
  switch (e.type) {
    case "message.received":
      return { line: `“${esc(p.text)}”` };
    case "memory.loaded":
      return {
        line: esc(e.summary),
        detail: (p.lines || [])
          .slice(-4)
          .map((l) => `<div class="mline"><b>${esc(l.who)}</b> ${esc(l.text)}</div>`)
          .join(""),
      };
    case "classified":
      return {
        line: `chose <b>${esc(p.case_type)}</b> ${pct(p.confidence)} · runner-up ${esc(p.runner_up || "–")}${p.urgency ? " · urgency <b>" + esc(p.urgency) + "</b>" : ""} · ${esc(p.method)} · ${esc(p.latency_ms)} ms${p.used_context ? " · <b>used the earlier conversation</b>" : ""}`,
        detail: p.probabilities
          ? kvTree(Object.fromEntries(Object.entries(p.probabilities).map(([k, x]) => [k, pct(x)])))
          : "",
      };
    case "agent.output": {
      if (p.triage)
        return {
          line: `${esc(p.triage.case_type)} · ${esc(p.triage.urgency)}${p.triage.vulnerable_guest ? " · vulnerable guest" : ""} — ${esc(p.priority_reason || "")}`,
          detail: kvTree(p.triage.facts || []),
        };
      if (p.plan)
        return {
          line: esc(p.plan.summary),
          detail: `<ol class="kvl">${(p.plan.steps || []).map((s) => `<li><b>${esc(s.step)}</b> ${esc(s.why)} ${list(s.refs)}</li>`).join("")}</ol>`,
        };
      if (p.evidence)
        return {
          line: esc(e.summary),
          detail: `<pre class="ev-text">${esc(p.evidence.slice(0, 1500))}</pre>`,
        };
      return { line: esc(e.summary), detail: kvTree(p) };
    }
    case "case.similar":
      return {
        line: esc(e.summary),
        detail: `<ol class="kvl">${(p.items || []).map((x) => `<li><b>${esc(x.id)}</b> ${esc(x.why)} · ${esc(x.summary)}<div class="mut">${esc(x.outcome)}</div></li>`).join("")}</ol>`,
      };
    case "tool.called":
      return {
        line: `<b>${esc(p.from || e.actor)}</b> → <b>${esc(p.tool)}</b>(${Object.entries(
          p.args || {},
        )
          .map(([k, v]) => `${esc(k)}=${esc(v === Object(v) ? JSON.stringify(v) : v)}`)
          .join(", ")})`,
      };
    case "tool.result":
      return {
        line: `<b>${esc(p.tool)}</b> → ${esc(e.summary.split("→ ").pop())} back to ${esc(p.to || "agent")}`,
        detail: kvTree(p.result ?? p.preview),
      };
    case "step.proposed":
      return {
        line: `<b>${esc(p.step)}</b>${p.category ? " [" + esc(p.category) + "]" : ""} — ${esc(p.why)}`,
        detail: p.refs?.length
          ? `references (${esc(p.ref_source)}): ${list(p.refs)}`
          : '<span class="bad">no references</span>',
      };
    case "decision.recorded":
      return {
        line: `<b>${esc(p.step)}</b> ${p.outcome === "executed" ? "✔ executed" : p.outcome === "blocked" ? "✖ blocked" : esc(p.outcome)} — ${esc(p.why)}`,
        detail: `backed by (${esc(p.ref_source)}): ${list(p.refs) || '<span class="bad">nothing</span>'}${p.precedents?.length ? "<br>follows precedent: " + list(p.precedents) : ""}`,
      };
    case "usage.recorded":
      return {
        line: `<b>${esc(p.agent)}</b> ${esc(p.model)} · in ${p.input_tokens} · out ${p.output_tokens} · thinking ${p.thinking_tokens} · ${p.tool_calls} tool calls · ${p.seconds}s · run total ${p.run_tokens} tokens ${money(p.run_cost_usd)}`,
      };
    case "vendor.search":
      return {
        line: esc(e.summary),
        detail: `<ol class="kvl">${(p.options || []).map((o) => `<li><b>${esc(o.name)}</b> ${o.vendor_id === p.chosen ? "✔ chosen" : ""} ${esc(o.why)}</li>`).join("")}</ol>`,
      };
    case "reply.reviewed":
      return {
        line: esc(e.summary),
        detail: `${(p.claims || []).map((c) => `<span class="tag ${c.grounded ? "" : "bad"}">${esc(c.kind)}: ${esc(c.text)} ${c.grounded ? "✔" : "✖"}</span>`).join(" ") || '<span class="mut">no concrete claims</span>'}<div class="mut">sent: ${esc(p.final)}</div>`,
      };
    case "budget.checked":
    case "budget.set":
      return { line: esc(e.summary) };
    case "job.disrupted":
    case "supervisor.notified":
      return { line: `<b>${esc(e.summary)}</b>`, detail: kvTree(p) };
    case "janitor.completed":
      return {
        line: esc(e.summary),
        detail: `<ol class="kvl">${(p.pruned || []).map((x) => `<li>pruned <b>${esc(x.label)} ${esc(x.id)}</b> (${esc(x.rule)}): ${esc(x.decision)}</li>`).join("")}${(
          p.kept || []
        )
          .slice(0, 8)
          .map((x) => `<li class="mut">kept ${esc(x.label)} ${esc(x.id)}: ${esc(x.decision)}</li>`)
          .join("")}</ol>`,
      };
    case "budget.status":
      return { line: esc(e.summary), detail: meterHtml(p) };
    case "reply.sent":
    case "answer.sent":
      return { line: `<span class="txt">${esc(p.text)}</span>` };
    default:
      return {
        line: esc(e.summary),
        detail: Object.keys(p).filter((k) => !k.startsWith("_")).length ? kvTree(p) : "",
      };
  }
}

function bar(label, used, limit, usedPct, fmt) {
  const cls = usedPct >= 100 ? "red" : usedPct >= 75 ? "amber" : "green";
  return `<div class="mbar"><span class="ml">${label}</span><span class="track"><i class="${cls}" style="width:${Math.min(100, usedPct)}%"></i></span><span class="mv">${fmt(used)} / ${fmt(limit)}</span></div>`;
}

// Token / cost / time meter with bars against the guardrail limits.
function meterHtml(m) {
  if (!m || m.tokens == null) return '<span class="mut">no meter yet</span>';
  const L = m.limits || {};
  const stages = Object.entries(m.stages || {})
    .filter(([, s]) => s >= 0.05)
    .sort((a, b) => b[1] - a[1])
    .map(([k, s]) => `${esc(k)} ${Number(s).toFixed(1)}s`)
    .join(" · ");
  const rows = (m.by_agent || [])
    .map(
      (a) =>
        `<tr><td>${esc(a.agent)}</td><td class="mut">${esc(a.model || "")}</td><td class="num">${a.input_tokens}</td><td class="num">${a.output_tokens}</td><td class="num">${a.thinking_tokens}</td><td class="num">${a.tool_calls}</td><td class="num">${a.llm_calls ?? ""}</td><td class="num">${a.seconds}s</td><td class="num">${a.tokens_per_second ?? ""}</td><td class="num">${money(a.cost_usd)}</td></tr>`,
    )
    .join("");
  return `<div class="meter">
    ${bar("time", m.seconds, L.max_seconds, m.used_pct?.time ?? 0, (x) => Number(x).toFixed(1) + "s")}
    ${bar("tokens", m.tokens, L.max_tokens, m.used_pct?.tokens ?? 0, (x) => Number(x).toLocaleString())}
    ${bar("cost", m.cost_usd, L.max_cost_usd, m.used_pct?.cost ?? 0, money)}
    ${(m.tripped || []).length ? `<div class="bad">guardrails tripped: ${m.tripped.map(esc).join("; ")}</div>` : ""}
    ${rows ? `<table class="mt"><tr><th>agent</th><th>model</th><th>in</th><th>out</th><th>think</th><th>tools</th><th title="model requests">calls</th><th>time</th><th title="generated tokens per second of model time">tok/s</th><th>cost</th></tr>${rows}</table>` : ""}
    ${stages ? `<div class="small mut">stages: ${stages}</div>` : ""}
  </div>`;
}

function nav(active) {
  const items = [
    ["/", "Ask"],
    ["/trace", "Decision trace"],
    ["/tickets", "Tickets"],
    ["/guest", "Guest"],
    ["/voice", "Call"],
  ];
  return items
    .map(([h, t]) => `<a class="nav ${active === h ? "cur" : ""}" href="${h}">${t}</a>`)
    .join("");
}

// The pages are plain scripts; publish the helpers on window so they are explicit globals.
Object.assign(window, {
  $,
  esc,
  api,
  money,
  LANES,
  laneOf,
  laneColor,
  actorColor,
  kvTree,
  readable,
  meterHtml,
  nav,
});
