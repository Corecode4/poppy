// Guest side of username calls: join with a one-use link, get rung by Poppy (open app or push notification),
// and talk live with the case brain. Audio: 16 kHz 16-bit mono PCM over the brain's open media WebSocket.
const $ = (id) => document.getElementById(id);
const RATE = 16000;
const FRAME = 320; // 20 ms
const state = { transport: null, call: null, ws: null, ctx: null, mic: null, node: null, playAt: 0, sources: [], ring: null, startedAt: 0, timer: null, holding: false };
const SILENCE = new Int16Array(FRAME).buffer;

function toast(text) {
  const el = $("toast");
  el.textContent = text; el.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (el.hidden = true), 4200);
}
function show(id) {
  for (const s of ["loading", "join", "nolink", "home", "call"]) $(s).hidden = s !== id;
}
async function api(path, body, method) {
  const r = await fetch(`/api${path}`, {
    method: method || (body ? "POST" : "GET"),
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || `Request failed (${r.status})`), { status: r.status });
  return data;
}

// ---------- joining: the pass is in the URL fragment, never sent to a server log ----------
const pass = new URLSearchParams(location.hash.slice(1)).get("pass");
if (pass) history.replaceState(null, "", location.pathname + location.search);

async function join(handle) {
  const out = await api("/tenant/join", { pass, handle });
  if (out.needsHandle) {
    if (out.guestName) $("joinTitle").textContent = `Hi ${out.guestName}, talk to your property team by username.`;
    show("join");
    return null;
  }
  if (out.guestName) localStorage.setItem("poppyGuestName", out.guestName);
  return out;
}
$("joinForm").onsubmit = async (e) => {
  e.preventDefault();
  try {
    if (await join($("handle").value.trim())) await boot();
  } catch (err) { toast(err.message); }
};

// ---------- signed in ----------
async function boot() {
  let me;
  try { me = await api("/tenant/me"); } catch { me = null; }
  if (!me?.guest) {
    if (pass) { try { if (await join("")) return boot(); } catch (err) { toast(err.message); } return; }
    return show("nolink");
  }
  $("who").hidden = false;
  $("handleLabel").textContent = "@" + me.handle;
  $("hiName").textContent = localStorage.getItem("poppyGuestName") || "@" + me.handle;
  $("callPoppy").disabled = !me.brain;
  show("home");
  void loadMessages(new URLSearchParams(location.search).get("message"));
  connect();
  if ("Notification" in window && Notification.permission === "granted") void enablePush(true).catch(() => {});
  const want = new URLSearchParams(location.search).get("call");
  const active = await api("/calls/incoming").catch(() => ({ calls: [] }));
  for (const c of active.calls) if (c.purpose === "brain" && (!want || c.id === want)) onCall(c);
}

function connect() {
  const t = new window.PoppyTransport();
  state.transport = t;
  t.onopen = () => $("online").classList.add("on");
  t.onclose = () => $("online").classList.remove("on");
  $("online").classList.add("on");
  t.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === "call" && m.call.purpose === "brain") onCall(m.call);
    else if (m.type === "voice-message") { toast("New voice message from Poppy."); void loadMessages(m.message.id); }
  };
}

async function enablePush(quiet) {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) throw new Error("This browser cannot ring when the app is closed.");
  const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Allow notifications so Poppy can ring this phone.");
  const config = await api("/push/config");
  if (!config.enabled) throw new Error("Call notifications are not configured on this Poppy server.");
  await navigator.serviceWorker.register("/poppy-sw.js", { scope: "/" });
  const reg = await navigator.serviceWorker.ready;
  const b64 = config.publicKey.replace(/-/g, "+").replace(/_/g, "/");
  const key = Uint8Array.from(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
  let sub = await reg.pushManager.getSubscription();
  if (sub?.options.applicationServerKey) {
    const old = new Uint8Array(sub.options.applicationServerKey);
    if (old.length !== key.length || old.some((b, i) => b !== key[i])) { await sub.unsubscribe(); sub = null; }
  }
  sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api("/push/subscribe", { subscription: sub.toJSON() });
  $("pushStatus").textContent = "This phone rings when Poppy calls, even with the app closed.";
  $("enablePush").textContent = "Call notifications are on";
  if (!quiet) toast("Call notifications are on.");
}
$("enablePush").onclick = () => void enablePush(false).catch((err) => toast(err.message));

// ---------- incoming call from Poppy ----------
function onCall(call) {
  if (state.call && state.call.id !== call.id && state.ws) return; // already talking
  state.call = call;
  if (call.status === "ringing" && call.direction === "incoming") {
    show("call");
    $("call").classList.add("ringing");
    $("callTitle").textContent = "Poppy is calling";
    $("callState").textContent = "Property support · internet call";
    $("log").innerHTML = "";
    $("accept").hidden = $("decline").hidden = false;
    $("hangup").hidden = true;
    startRing();
    if (document.hidden && "Notification" in window && Notification.permission === "granted") {
      navigator.serviceWorker?.ready.then((r) => r.showNotification("Poppy is calling", { body: "Tap to answer.", tag: `poppy-call-${call.id}`, requireInteraction: true })).catch(() => {});
    }
  } else if (["missed", "declined", "ended", "no_feedback", "completed"].includes(call.status) && !state.ws) {
    stopRing();
    if (!$("call").hidden) { $("callState").textContent = call.status === "missed" ? "Missed call" : "Call ended"; setTimeout(() => show("home"), 1500); }
  }
}
$("accept").onclick = async () => {
  stopRing();
  const call = state.call;
  try {
    // the audio context must be created inside the tap, or mobile browsers keep it muted
    await openAudio();
    await state.transport.send({ type: "accept", callId: call.id });
    const media = await api(`/tenant/calls/${call.id}/media`);
    await startMedia(media);
  } catch (err) { endCall(err.message); }
};
$("decline").onclick = async () => {
  stopRing();
  try { await state.transport.send({ type: "decline", callId: state.call.id }); } catch {}
  state.call = null; show("home");
};

// ---------- the guest calls Poppy ----------
$("callPoppy").onclick = async () => {
  show("call");
  $("call").classList.remove("ringing");
  $("callTitle").textContent = "Calling Poppy";
  $("callState").textContent = "Connecting…";
  $("log").innerHTML = "";
  $("accept").hidden = $("decline").hidden = true;
  $("hangup").hidden = false;
  state.call = null;
  try {
    await openAudio();
    await startMedia(await api("/tenant/call", {}));
  } catch (err) { endCall(err.message); }
};

// ---------- live audio with the brain ----------
const WORKLET = `
class Tap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Int16Array(${FRAME}); this.n = 0; }
  process(inputs) {
    const ch = inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      const s = Math.max(-1, Math.min(1, ch[i]));
      this.buf[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.n === ${FRAME}) { this.port.postMessage(this.buf.slice(0).buffer, []); this.n = 0; }
    }
    return true;
  }
}
registerProcessor("tap", Tap);`;

async function openAudio() {
  state.ctx = new AudioContext({ sampleRate: RATE });
  await state.ctx.resume();
  state.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
  await state.ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" })));
  state.node = new AudioWorkletNode(state.ctx, "tap");
  state.ctx.createMediaStreamSource(state.mic).connect(state.node);
}

function startMedia(media) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(media.wsUrl);
    ws.binaryType = "arraybuffer";
    state.ws = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "start", grant: media.grant, format: media.format || "pcm_16000" }));
      // push-to-talk: the mic only counts while the button is held; silence keeps the stream's clock running
      state.node.port.onmessage = (e) => ws.readyState === 1 && ws.send(state.holding ? e.data : SILENCE);
      $("call").classList.remove("ringing");
      $("callTitle").textContent = "Poppy";
      $("callState").textContent = "Connected · hold the button while you speak";
      $("talk").hidden = false;
      $("accept").hidden = $("decline").hidden = true;
      $("hangup").hidden = false;
      state.startedAt = Date.now();
      state.timer = setInterval(tick, 500);
      resolve();
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") return play(e.data);
      const m = JSON.parse(e.data);
      if (m.type === "clear") clearPlayback();
      else if (m.type === "transcript") line(m.role, m.text);
      else if (m.type === "hangup") endCall("Poppy ended the call.");
    };
    ws.onerror = () => reject(new Error("Poppy could not be reached."));
    ws.onclose = () => state.ws === ws && endCall("Call ended.");
  });
}

function play(buf) {
  const ctx = state.ctx;
  if (!ctx) return;
  const pcm = new Int16Array(buf);
  const audio = ctx.createBuffer(1, pcm.length, RATE);
  const out = audio.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 0x8000;
  const src = ctx.createBufferSource();
  src.buffer = audio;
  src.connect(ctx.destination);
  state.playAt = Math.max(state.playAt, ctx.currentTime + 0.03);
  src.start(state.playAt);
  state.playAt += audio.duration;
  state.sources.push(src);
  src.onended = () => (state.sources = state.sources.filter((s) => s !== src));
}
function clearPlayback() {
  for (const s of state.sources) { try { s.stop(); } catch {} }
  state.sources = []; state.playAt = 0;
}
function line(role, text) {
  const el = document.createElement("div");
  el.className = `line ${role === "guest" ? "guest" : "agent"}`;
  el.textContent = text;
  $("log").appendChild(el);
  $("log").scrollTop = $("log").scrollHeight;
}
function tick() {
  const s = Math.floor((Date.now() - state.startedAt) / 1000);
  $("timer").textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function endCall(message) {
  stopRing();
  const ws = state.ws;
  state.ws = null;
  if (ws && ws.readyState <= 1) { try { ws.send(JSON.stringify({ type: "stop" })); } catch {} ws.close(); }
  if (state.call?.id) void state.transport?.send({ type: "end", callId: state.call.id }).catch(() => {});
  state.mic?.getTracks().forEach((t) => t.stop());
  state.ctx?.close().catch(() => {});
  Object.assign(state, { mic: null, ctx: null, node: null, sources: [], playAt: 0, call: null });
  clearInterval(state.timer);
  $("timer").textContent = "";
  $("callState").textContent = message || "Call ended.";
  $("hangup").hidden = $("accept").hidden = $("decline").hidden = true;
  talk(false);
  $("talk").hidden = true;
  setTimeout(() => { show("home"); void loadMessages(); }, 1800);
}

// ---------- push-to-talk ----------
function talk(down) {
  if (state.holding === down) return;
  state.holding = down;
  $("talk").classList.toggle("on", down);
  $("talk").textContent = down ? "Listening… release to send" : "Hold to talk";
  if (down) clearPlayback(); // pressing interrupts Poppy at once
  if (state.ws?.readyState === 1) state.ws.send(JSON.stringify({ type: "talk", down }));
}
$("talk").addEventListener("pointerdown", (e) => { e.preventDefault(); $("talk").setPointerCapture(e.pointerId); talk(true); });
for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) $("talk").addEventListener(ev, () => talk(false));
$("talk").addEventListener("contextmenu", (e) => e.preventDefault());
document.addEventListener("keydown", (e) => { if (e.code === "Space" && !e.repeat && state.ws && !$("talk").hidden) { e.preventDefault(); talk(true); } });
document.addEventListener("keyup", (e) => { if (e.code === "Space" && state.ws) { e.preventDefault(); talk(false); } });

// ---------- voice messages ----------
async function loadMessages(highlight) {
  const data = await api("/tenant/messages").catch(() => ({ messages: [] }));
  $("msgCard").hidden = !data.messages.length;
  $("msgs").replaceChildren(...data.messages.map((m) => {
    const el = document.createElement("div");
    el.className = "msg" + (!m.heard || m.id === highlight ? " new" : "");
    const meta = document.createElement("small");
    meta.textContent = `${new Date(m.at).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })} · ${Math.round(m.seconds)} s${m.heard ? "" : " · new"}`;
    const audio = document.createElement("audio");
    audio.controls = true; audio.preload = "none";
    audio.src = `/api/tenant/messages/${encodeURIComponent(m.id)}/audio`;
    const text = document.createElement("p");
    text.textContent = m.text;
    el.append(meta, audio, text);
    return el;
  }));
}
$("hangup").onclick = () => endCall("You hung up.");

// ---------- ringtone (WebAudio; plays once the page has been touched) ----------
function startRing() {
  stopRing();
  navigator.vibrate?.([400, 200, 400, 200, 400]);
  try {
    const ctx = new AudioContext();
    const beep = () => {
      for (const f of [440, 480]) {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.frequency.value = f; g.gain.value = 0.06;
        o.connect(g).connect(ctx.destination);
        o.start(); o.stop(ctx.currentTime + 1.2);
      }
    };
    beep();
    state.ring = { ctx, timer: setInterval(beep, 3000) };
  } catch {}
}
function stopRing() {
  if (!state.ring) return;
  clearInterval(state.ring.timer);
  state.ring.ctx.close().catch(() => {});
  state.ring = null;
}

boot().catch((err) => { toast(err.message); show("nolink"); });
