import { propertyCode } from './poppy-dialogue.js';
import { renderVisitMap, scheduledVisits } from './poppy-worker-map.js';

const $ = (id) => document.getElementById(id);
const state = { user: null, authConfig: null, snapshot: { issues: [], updates: [] }, transport: null, call: null, voiceBusy: false, lastReply: "", lastPropertyCode: "", voiceEnabled: false, seenUpdates: new Set() };
let toastTimer;
const alertedCalls = new Set();
const invite = new URLSearchParams(location.hash.slice(1));
const joinedInvite = /^[A-Za-z0-9_-]{32}$/.test(invite.get("invite") || "");
const setupHandle = invite.get("worker") || "";
let setupCodeFromLink = invite.get("setup") || "";
if (/^[a-z0-9_]{3,24}$/.test(setupHandle) && /^[A-Za-z0-9_-]{32}$/.test(setupCodeFromLink)) {
  history.replaceState(history.state, "", location.pathname + location.search);
} else {
  setupCodeFromLink = "";
}
invite.delete("setup");
const recognition = $("voiceLanguage");
try { recognition.value = localStorage.getItem("poppy_recognition") || "en"; } catch {}
recognition.onchange = () => { try { localStorage.setItem("poppy_recognition", recognition.value); } catch {} };
const recognitionLanguage = () => recognition.value || "en";
function toast(message) { const el = $("toast"); el.textContent = message; el.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => el.hidden = true, 4400); }
function safe(text) { return String(text ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]); }
async function api(path, body, method) {
  const response = await fetch("/api" + path, { method: method || (body === undefined ? "GET" : "POST"), headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  const type = response.headers.get("content-type") || "";
  const data = type.includes("json") ? await response.json() : {};
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}
function urgency(issue) { if (issue.state === "done") return "green"; if (issue.urgency === "urgent" || issue.followupDue) return "red"; return "yellow"; }
function label(issue) { if (issue.state === "done") return "Confirmed done"; if (issue.followupDue) return "Follow up due"; if (issue.urgency === "urgent") return "Urgent"; if (issue.state === "progress") return "In progress"; return "Awaiting action"; }
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function formatTime(ms) { return ms ? dateTime.format(ms) : "Not scheduled"; }
function issueCard(issue) {
  const tone = urgency(issue);
  const canStart = issue.state === "waiting", canFinish = issue.state === "progress";
  return `<article class="issue ${tone}">
    <div class="issue-top"><span class="code">${safe(issue.propertyCode)}</span><span class="badge ${tone}">${label(issue)}</span></div>
    <progress aria-label="Ticket progress" max="3" value="${({waiting:1,progress:2,done:3})[issue.state] || 0}"></progress>
    <h3>${safe(issue.problem)}</h3><p>${safe(issue.role || "Maintenance task")}</p>
    ${issue.hasImage ? `<img class="issue-photo" loading="lazy" decoding="async" src="/api/poppy/issues/${safe(issue.id)}/image" alt="Photo attached to ${safe(issue.propertyCode)} issue">` : ""}
    <div class="issue-foot">
      ${issue.taskScheduledAt ? `<span>Visit: ${formatTime(issue.taskScheduledAt)}</span>` : ""}
      ${issue.state !== "done" ? `<span>Next check: ${formatTime(issue.nextFollowupAt)}</span>` : ""}
      ${canStart ? `<button data-status="progress" data-issue="${safe(issue.id)}">Start work</button>` : ""}
      ${canFinish ? `<button data-status="done" data-issue="${safe(issue.id)}">Confirm done</button>` : ""}
    </div></article>`;
}
let activeTab = 'home', loadedSnapshot = '', refreshSequence = 0;
function render() {
  const issues = state.snapshot.issues;
  if (activeTab === 'home') {
  $("redCount").textContent = issues.filter((x) => urgency(x) === "red").length;
  $("yellowCount").textContent = issues.filter((x) => urgency(x) === "yellow").length;
  $("greenCount").textContent = issues.filter((x) => urgency(x) === "green").length;
  $("homeIssues").innerHTML = issues.slice(0, 3).map(issueCard).join("") || '<div class="empty">No tasks assigned to you yet.</div>';
    return;
  }
  if (activeTab === 'issues') {
    $("allIssues").innerHTML = issues.map(issueCard).join("") || '<div class="empty">No tasks assigned to you yet.</div>';
    return;
  }
  if (activeTab === 'map') {
    renderVisitMap(issues, state.user?.handle, formatTime);
    return;
  }
  if (activeTab === 'settings') return;
  const issueById = new Map(issues.map((x) => [x.id, x]));
  $("updateList").innerHTML = state.snapshot.updates.map((u) => `<article class="update"><small>${formatTime(u.createdAt)}</small><p>${safe(u.body)}</p><b>${safe(issueById.get(u.issueId)?.propertyCode || "Property")}</b></article>`).join("") || '<div class="empty">No messages for your assigned tasks yet.</div>';
}
function selectTab(name) {
  activeTab = name;
  document.querySelectorAll('.view').forEach(view => view.classList.toggle('active', view.id === name + 'View'));
  document.querySelectorAll('[data-tab]').forEach(button => button.classList.toggle('selected', button.dataset.tab === name));
  document.querySelectorAll('#bottomNav [data-tab]').forEach(button => {
    if (button.dataset.tab === name) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  if (state.snapshot) render();
  window.scrollTo(0, 0);
}
async function refresh({ notify = false } = {}) {
  const sequence = ++refreshSequence;
  const next = await api('/poppy/snapshot?scope=field');
  if (sequence !== refreshSequence) return;
  if (notify) for (const item of next.updates) if (item.kind === 'followup_due' && !state.seenUpdates.has(item.id)) toast(item.body);
  next.updates.forEach(item => state.seenUpdates.add(item.id));
  const serialized = JSON.stringify(next);
  if (serialized === loadedSnapshot && activeTab !== 'map') return;
  loadedSnapshot = serialized;
  state.snapshot = next;
  render();
}
async function enableClosedAppCalls() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) throw new Error("Open the worker link in Chrome to turn on call alerts.");
  const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Allow Poppy notifications in Chrome, then tap Enable calls again.");
  const config = await api("/push/config");
  if (!config.enabled) throw new Error("Closed-app calls are not configured on this Poppy server.");
  await navigator.serviceWorker.register("/poppy-sw.js", { scope: "/" });
  const registration = await navigator.serviceWorker.ready;
  const base64 = config.publicKey.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  const key = Uint8Array.from(raw, (char) => char.charCodeAt(0));
  let subscription = await registration.pushManager.getSubscription();
  if (subscription?.options.applicationServerKey) {
    const old = new Uint8Array(subscription.options.applicationServerKey);
    if (old.length !== key.length || old.some((byte, index) => byte !== key[index])) { await subscription.unsubscribe(); subscription = null; }
  }
  subscription ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api("/push/subscribe", { subscription: subscription.toJSON() });
  $("pushStatus").textContent = "Closed-app calls are enabled on this device. Keep notifications allowed.";
  $("enablePush").textContent = "Calls enabled on this device";
  $("joinCalls").hidden = true;
}
async function bootSignedIn(user) {
  if (user.email.toLowerCase() === state.authConfig?.officeEmail) {
    showWorkerSignIn();
    $("workerSessionNote").hidden = false;
    return;
  }
  state.user = user; $("authView").hidden = true; $("workspace").hidden = false; $("bottomNav").hidden = false;
  state.isPasskeyWorker = user.email.endsWith('@native.poppy.invalid');
  $("browserCalls").hidden = !state.isPasskeyWorker;
  $("enablePush").hidden = false;
  $("joinCalls").hidden = false;
  $("workerSettingsHelp").textContent = "Manage incoming Poppy calls for @" + user.handle + ".";
  $("accountButton").hidden = false;
  $("accountButton").title = "Signed in as @" + user.handle;
  void api('/status').catch(() => ({})).then(async status => {
    await window.GradiumVoice.init(status);
    state.voiceEnabled = window.GradiumVoice.isEnabled();
    $('voiceMode').textContent = state.voiceEnabled ? 'Gradium live voice ready' : 'Voice service unavailable';
    $('connection').innerHTML = state.voiceEnabled ? '<i></i> Gradium connected' : '<i></i> Voice offline';
    $('connection').className = 'connection ' + (state.voiceEnabled ? 'ready' : 'error');
    document.querySelector('.voice-card').classList.toggle('ready', state.voiceEnabled);
  });
  void api('/settings').then(settings => {
    $('allowAI').checked = Boolean(settings.allowAI);
    if (settings.allowAI && 'Notification' in window && Notification.permission === 'granted') return enableClosedAppCalls();
  }).catch(() => {});
  void connectCalls();
  await refresh().catch(error => toast(error.message));
  setInterval(() => { if (!document.hidden) void refresh({ notify: true }).catch(() => {}); }, 20000);
}
async function init() {
  try {
    state.authConfig = await api("/auth/config");
  } catch {
    $("connection").textContent = "Worker sign-in unavailable";
    toast("Could not load worker sign-in. Reload the page to try again.");
    return;
  }
  if (!joinedInvite && !setupCodeFromLink) try { const result = await api("/auth/me"); if (result.user) return await bootSignedIn(result.user); } catch {}
  showWorkerSignIn();
  if (setupCodeFromLink && state.authConfig.officeReady) {
    $("workerSetupToggle").click();
    $("workerUsername").value = setupHandle;
    $("workerSetupCode").value = setupCodeFromLink;
    $("workerPasskeySubmit").focus();
    setupCodeFromLink = "";
  }
}
function showWorkerSignIn() {
  $("authView").hidden = false; $("connection").innerHTML = "<i></i> Sign in for voice";
  $("passkeyForm").hidden = (joinedInvite && !setupCodeFromLink) || !state.authConfig.officeReady;
  $("emailForm").hidden = Boolean(state.authConfig.production);
  $("passwordForm").hidden = true;
  $("passwordMode").hidden = Boolean(setupCodeFromLink) || joinedInvite || !state.authConfig.production || !state.authConfig.officeReady;
  $("registerForm").hidden = true;
  if (joinedInvite && !setupCodeFromLink && state.authConfig.officeReady) {
    $("registerForm").hidden = false;
    $("passwordForm").hidden = true;
    $("joinHelp").hidden = false;
    $("joinTitle").textContent = "Join Poppy as a worker";
    $("inviteCode").value = invite.get("invite");
    $("inviteCodeField").hidden = true;
  }
}
async function connectCalls() {
  if (state.transport) return;
  let cursor;
  try {
    ({ cursor } = await api('/events?latest=1'));
    const active = await api('/calls/incoming');
    if (active.calls[0]) onCall(active.calls[0]);
  } catch {
    toast("Could not connect calls. Retrying…");
    window.setTimeout(connectCalls, 5000);
    return;
  }
  const transport = new window.PoppyTransport(cursor); state.transport = transport;
  transport.onmessage = async (event) => {
    const message = JSON.parse(event.data);
    if (message.type === "error") return toast(message.error || "The username call could not start.");
    if (message.type === "call" && message.call.direction === "incoming") onCall(message.call);
  };
  transport.onclose = () => toast("Call connection paused. Poppy will reconnect automatically.");
  transport.onopen = () => toast("Poppy calls are connected again.");
}
function showCall() { const dialog = $("callDialog"); if (!dialog.open) dialog.showModal(); }
function onCall(call) {
  if (call.direction === "incoming" && call.status === "ringing" && !alertedCalls.has(call.id)) { alertedCalls.add(call.id); toast("Incoming Poppy worker call"); }
  const justAccepted = call.status === "accepted" && (state.call?.id !== call.id || state.call.status !== "accepted");
  if (state.call?.id !== call.id) {
    $("callReply").value = "";
    $("callAppointment").value = "";
    $("callTranscript").textContent = "";
  }
  state.call = call;
  $("quickReply").hidden = call.status !== "accepted";
  if (!["ringing", "accepted"].includes(call.status)) {
    window.GradiumVoice.stopSpeaking();
    window.GradiumVoice.cancelListening();
    $("callState").textContent = call.status === "completed" ? "Worker replied" : `Call ${call.status}`;
    $("callContext").textContent = call.summary || "The call has ended.";
    $("acceptCall").hidden = $("declineCall").hidden = $("recordReply").hidden = $("sendReply").hidden = $("endCall").hidden = $("appointmentLabel").hidden = $("replyLabel").hidden = true;
    if (call.status === "completed") void refresh().catch(() => {});
    return;
  }
  showCall();
  $("callHeading").textContent = "Poppy worker call";
  $("callState").textContent = call.status === "ringing" ? "Poppy is calling you" : "Call connected";
  $("callContext").textContent = call.instructions || "Accept to hear the task.";
  $("acceptCall").hidden = call.status !== "ringing";
  $("declineCall").hidden = call.status !== "ringing";
  $("endCall").hidden = call.status !== "accepted";
  $("recordReply").hidden = call.status !== "accepted";
  $("sendReply").hidden = call.status !== "accepted";
  $("replyLabel").hidden = call.status !== "accepted";
  $("appointmentLabel").hidden = call.status !== "accepted";
  if (justAccepted) {
    if (call.question) $("callTranscript").textContent = call.question;
    if (state.voiceEnabled && (call.question || call.instructions)) {
      void window.GradiumVoice.speak(call.question || call.instructions, { language: call.language || "en" }).catch(() => {});
    }
  }
}
async function sendSignal(data) { if (!state.transport || state.transport.readyState !== 1) throw new Error("Call connection is unavailable. Keep this app open and try again."); return state.transport.send(data); }
let voiceSessionStarted = false;
let overlapCapture;
function endOverlapCapture() {
  overlapCapture?.abort();
  overlapCapture = null;
}
window.addEventListener('pagehide', endOverlapCapture);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { endOverlapCapture(); window.GradiumVoice.stopSpeaking(); }
});

async function speakWorkerReply(reply) {
  endOverlapCapture();
  const voice = window.GradiumVoice;
  const playback = voice.speak(reply);
  if (!voiceSessionStarted || document.hidden) return playback;
  const capture = new AbortController();
  overlapCapture = capture;
  let interrupted = false;
  const listen = voice.listen({
    language: recognitionLanguage(), signal: capture.signal,
    onSpeechStart() {
      interrupted = true;
      voice.stopSpeaking();
      $("voiceTitle").textContent = "Listening to your follow-up�";
    }
  }).catch(() => '');
  try { await playback; }
  finally { if (!interrupted) capture.abort(); }
  const text = await listen;
  if (overlapCapture !== capture) return;
  overlapCapture = null;
  if (text) await voiceTurn(text);
}
async function voiceTurn(text) {
  const prompt = String(text || "").trim(); if (!prompt) return;
  endOverlapCapture();
  window.GradiumVoice.stopSpeaking();
  $("transcript").textContent = `You: ${prompt}`;
  const explicitCode = propertyCode(prompt);
  if (explicitCode) state.lastPropertyCode = explicitCode;
  const code = explicitCode || (/\b(?:it|that|this one|that task|that property|same one|details|problem|update)\b/i.test(prompt) ? state.lastPropertyCode : "");
  const issue = code ? state.snapshot.issues.find((x) => x.propertyCode === code) : null;
  let reply;
  if (issue) {
    reply = `${code} is ${label(issue).toLowerCase()}. ${issue.problem}.`;
    if (issue.taskScheduledAt) reply += " Your visit is " + formatTime(issue.taskScheduledAt) + ".";
  } else if (/next visit|schedule|appointment/i.test(prompt)) {
    const next = scheduledVisits(state.snapshot.issues, state.user.handle)
      .find(visit => visit.taskScheduledAt >= Date.now());
    if (next) state.lastPropertyCode = next.propertyCode;
    reply = next ? `Your next visit is at ${next.propertyCode} on ${formatTime(next.taskScheduledAt)}.` : "You have no upcoming visits.";
  } else if (/follow.?up|priority|urgent|today/i.test(prompt)) {
    const due = state.snapshot.issues.filter((x) => x.followupDue && x.state !== "done");
    if (due[0]) state.lastPropertyCode = due[0].propertyCode;
    reply = due.length ? `${due.length} follow up${due.length === 1 ? " is" : "s are"} due. ${due.slice(0, 2).map((x) => x.propertyCode).join(" and ")} need attention.` : "There are no overdue follow ups in your current records.";
  } else {
    reply = "Ask me about your next visit or check one of your assigned tasks using its property code.";
  }
  state.lastReply = reply; $("transcript").textContent += `\nPoppy: ${reply}`; $("voiceTitle").textContent = "Poppy is ready · tap to speak or interrupt"; $("speakReply").hidden = !state.voiceEnabled;
  if (state.voiceEnabled) void speakWorkerReply(reply).catch(() => {});
}
document.addEventListener("click", async (event) => {
  const tab = event.target.closest("[data-tab]"); if (tab) return selectTab(tab.dataset.tab);
  const status = event.target.closest("[data-status]"); if (status) { try { await api(`/poppy/issues/${status.dataset.issue}/status`, { state: status.dataset.status }); await refresh(); toast(status.dataset.status === "done" ? "Work marked complete." : "Work marked in progress."); } catch (error) { toast(error.message); } }
});
$("allowAI").onchange = async (event) => { const enabling = event.target.checked; if (enabling) void enableClosedAppCalls().catch((error) => toast(error.message)); try { await api("/settings", { allowAI: enabling }, "PATCH"); toast(enabling ? "You can receive Poppy agent calls." : "Poppy agent calls are off for your username."); } catch (error) { event.target.checked = !enabling; toast(error.message); } };
$("enablePush").onclick = () => void enableClosedAppCalls().catch((error) => toast(error.message));
$("emailForm").onsubmit = async (event) => { event.preventDefault(); try { const result = await api("/auth/email/start", { email: $("email").value }); $("codeForm").hidden = false; $("authNote").textContent = result.devCode ? `Local sign-in code: ${result.devCode}` : "Check your email for the six-digit code."; } catch (error) { toast(error.message); } };
$("codeForm").onsubmit = async (event) => { event.preventDefault(); try { const result = await api("/auth/email/verify", { email: $("email").value, code: $("code").value, handle: $("handle").value || undefined }); if (result.needsHandle) return toast("Enter a username for this new Poppy account."); await bootSignedIn(result.user); } catch (error) { toast(error.message); } };
$("passwordMode").onclick = () => {
  const usePassword = !$("passkeyForm").hidden;
  $("registerForm").hidden = true;
  $("passwordForm").hidden = !usePassword;
  $("passkeyForm").hidden = usePassword;
  $("passwordMode").setAttribute("aria-expanded", String(usePassword));
  $("passwordMode").textContent = usePassword ? "Use worker username and passkey" : "Use worker email and password";
  $(usePassword ? "loginEmail" : "workerUsername").focus();
};
$("joinByCode").onclick = () => {
  $("passwordForm").hidden = true;
  $("registerForm").hidden = false;
  $("registerEmail").focus();
};
$("passwordForm").onsubmit = async event => {
  event.preventDefault();
  const email = $("loginEmail").value.trim().toLowerCase();
  const status = $("passwordError");
  if (email === state.authConfig.officeEmail) {
    status.textContent = "This email belongs to the office. Use the email registered to your worker account, or choose worker username and passkey.";
    return;
  }
  status.textContent = "Signing in…";
  try {
    const result = await api("/auth/password", { email, password: $("loginPassword").value });
    await bootSignedIn(result.user);
    status.textContent = "";
  } catch (error) {
    status.textContent = error.message + " If your office created a username for you, choose worker username and passkey.";
  }
};
$("workerSetupToggle").onclick = () => {
  const show = $("workerSetupField").hidden;
  $("workerSetupField").hidden = !show;
  $("workerSetupCode").required = show;
  $("workerSetupCode").value = "";
  $("workerSetupToggle").setAttribute("aria-expanded", String(show));
  $("workerSetupToggle").textContent = show ? "Already have a passkey? Sign in" : "First time? Set up your passkey";
  $("workerPasskeySubmit").textContent = show ? "Create passkey" : "Sign in with passkey";
  $("workerAuthStatus").hidden = true;
};
function b64urlToBytes(value) {
  const pad = '='.repeat((4 - (value.length % 4)) % 4);
  const bin = atob(String(value).replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64url(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function parseCreationOpts(opts) {
  if (window.PublicKeyCredential?.parseCreationOptionsFromJSON) return window.PublicKeyCredential.parseCreationOptionsFromJSON(opts);
  return {
    ...opts,
    challenge: b64urlToBytes(opts.challenge),
    user: { ...opts.user, id: b64urlToBytes(opts.user.id) },
    excludeCredentials: (opts.excludeCredentials || []).map(c => ({ ...c, id: b64urlToBytes(c.id) }))
  };
}
function parseRequestOpts(opts) {
  if (window.PublicKeyCredential?.parseRequestOptionsFromJSON) return window.PublicKeyCredential.parseRequestOptionsFromJSON(opts);
  return {
    ...opts,
    challenge: b64urlToBytes(opts.challenge),
    allowCredentials: (opts.allowCredentials || []).map(c => ({ ...c, id: b64urlToBytes(c.id) }))
  };
}
function serializeCredential(cred) {
  if (typeof cred.toJSON === 'function') return cred.toJSON();
  const r = cred.response;
  const response = { clientDataJSON: bytesToB64url(r.clientDataJSON) };
  if (r.attestationObject) response.attestationObject = bytesToB64url(r.attestationObject);
  if (r.authenticatorData) response.authenticatorData = bytesToB64url(r.authenticatorData);
  if (r.signature) response.signature = bytesToB64url(r.signature);
  if (r.userHandle) response.userHandle = bytesToB64url(r.userHandle);
  if (typeof r.getTransports === 'function') response.transports = r.getTransports();
  return { id: cred.id, rawId: bytesToB64url(cred.rawId), type: cred.type, response, clientExtensionResults: cred.getClientExtensionResults?.() || {} };
}
$("passkeyForm").onsubmit = async event => {
  event.preventDefault();
  const status = $("workerAuthStatus");
  const button = $("workerPasskeySubmit");
  const handle = $("workerUsername").value.trim();
  const setupCode = $("workerSetupCode").value.trim();
  button.disabled = $("workerSetupToggle").disabled = true;
  status.textContent = "Getting your passkey ready…";
  status.hidden = false;
  try {
    if (!window.PublicKeyCredential || !navigator.credentials) {
      throw new Error("Use an up-to-date browser with passkey support, or open Poppy Worker on Android.");
    }
    const { options, ticket } = await api("/native-workers/web/options", { handle, setupCode });
    const credential = setupCode
      ? await navigator.credentials.create({ publicKey: parseCreationOpts(options) })
      : await navigator.credentials.get({ publicKey: parseRequestOpts(options) });
    if (!credential) throw new Error("No passkey was selected. Try again.");
    const { user } = await api("/native-workers/web/verify", { handle, setupCode, ticket, credential: serializeCredential(credential) });
    $("passkeyForm").reset();
    await bootSignedIn(user);
  } catch (error) {
    status.textContent = error.name === "NotAllowedError"
      ? "The passkey prompt was cancelled or no matching passkey was available."
      : error.message;
  } finally {
    button.disabled = $("workerSetupToggle").disabled = false;
  }
};
$("registerEmail").oninput = () => {
  const handle = $("registerHandle");
  if (handle.dataset.edited) return;
  const suggested = $("registerEmail").value.split("@")[0].toLowerCase().replace(/[^a-z0-9_]/g,"_").slice(0,24);
  handle.value = suggested.length >= 3 ? suggested : "";
};
$("registerHandle").oninput = () => { $("registerHandle").dataset.edited = "true"; };
$("registerForm").onsubmit = async event => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    const result = await api("/auth/register", { email: $("registerEmail").value, handle: $("registerHandle").value,
      password: $("registerPassword").value, inviteCode: $("inviteCode").value });
    if (joinedInvite) history.replaceState(null, "", location.pathname);
    $("registerForm").reset();
    await bootSignedIn(result.user);
    if (result.role) {
      $("joinCalls").hidden = false;
      $("joinCallStatus").textContent = "You joined as @" + result.user.handle + " for " + result.role + ". Allow notifications to receive tasks.";
    }
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
};
$("activateWorkerCalls").onclick = async () => {
  const button = $("activateWorkerCalls");
  button.disabled = true;
  try {
    await enableClosedAppCalls();
    await api("/settings", {allowAI:true}, "PATCH");
    $("allowAI").checked = true;
    $("joinCallStatus").textContent = "Calls are enabled on this device.";
    button.hidden = true;
  } catch (error) {
    $("joinCallStatus").textContent = error.message;
  } finally { button.disabled = false; }
};
$("talkButton").onclick = async () => { if (state.voiceBusy) return window.GradiumVoice.stopListening(); if (!state.voiceEnabled) return toast("Sign in and connect Gradium to use live voice."); endOverlapCapture(); voiceSessionStarted = true; window.GradiumVoice.stopSpeaking(); state.voiceBusy = true; $("voiceTitle").textContent = "Listening with Gradium…"; document.querySelector(".voice-card").classList.add("listening"); $("stopVoice").hidden = false; try { const text = await window.GradiumVoice.listen({ language: recognitionLanguage(), onPartial: (partial) => $("transcript").textContent = partial }); state.voiceBusy = false; $("stopVoice").hidden = true; document.querySelector(".voice-card").classList.remove("listening"); if (text) await voiceTurn(text); else $("voiceTitle").textContent = "I didn’t catch that. Try again."; } catch (error) { toast(error.message); $("voiceTitle").textContent = "Tap to try again"; } finally { state.voiceBusy = false; $("stopVoice").hidden = true; document.querySelector(".voice-card").classList.remove("listening"); } };
$("stopVoice").onclick = () => window.GradiumVoice.stopListening();
$("speakReply").onclick = () => { if (state.lastReply) void speakWorkerReply(state.lastReply).catch(() => toast("Voice playback unavailable.")); };
$("askForm").onsubmit = async (event) => { event.preventDefault(); const text = $("askInput").value.trim(); $("askInput").value = ""; await voiceTurn(text); };
$("accountButton").onclick = async () => {
  const button = $("accountButton");
  button.disabled = true;
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    if (subscription) await api("/push/unsubscribe", { endpoint: subscription.endpoint });
    await api("/auth/logout", {});
    state.transport?.close();
    location.reload();
  } catch (error) { toast(error.message); button.disabled = false; }
};
$("acceptCall").onclick = () => void sendSignal({ type: "accept", callId: state.call?.id }).catch((error) => toast(error.message));
$("declineCall").onclick = () => void sendSignal({ type: "decline", callId: state.call?.id }).catch((error) => toast(error.message));
$("endCall").onclick = () => void sendSignal({ type: "end", callId: state.call?.id }).catch((error) => toast(error.message));
$("closeCall").onclick = () => { if (state.call && ["ringing", "accepted"].includes(state.call.status)) return toast("End or decline the call first."); $("callDialog").close(); };
function askOnCall(question, focus) {
  $("callTranscript").textContent = question;
  focus?.focus();
  if (state.voiceEnabled) void window.GradiumVoice.speak(question).catch(() => {});
}
async function submitWorkerReply() {
  const call = state.call;
  const reply = $("callReply").value.trim();
  if (!call || call.status !== "accepted" || $("sendReply").disabled) return;
  if (!reply) return toast("Speak or type your response first.");
  const selected = $("callAppointment").value;
  const visit = selected ? new Date(selected) : null;
  if (visit && (!Number.isFinite(visit.getTime()) || visit <= new Date())) return toast("Choose a future visit time.");
  $("sendReply").disabled = true;
  try {
    const update = await sendSignal({ type:"ai-reply", callId:call.id, reply, appointmentAt:visit?.toISOString(), dialogue:true });
    if (state.call?.id !== call.id) return;
    $("callReply").value = "";
    $("callAppointment").value = "";
    if (update.question) askOnCall(update.question, $("recordReply"));
    else {
      onCall({ ...call, status: 'completed', summary: reply });
      $("callState").textContent = "Update saved";
      void refresh().catch(() => {});
    }
  } catch (error) { toast(error.message); }
  finally { $("sendReply").disabled = false; }
}
$("quickReply").onclick = event => {
  const action = event.target.closest("[data-call-reply]")?.dataset.callReply;
  if (action === "visit") {
    askOnCall("When can you visit? Say a day and time, or choose one below.", $("callAppointment"));
  } else if (action) {
    $("callReply").value = action === "resolved" ? "The repairs are completed and verified." : "Work is still in progress.";
    void submitWorkerReply();
  }
};
$("recordReply").onclick = async () => {
  if ($("recordReply").dataset.listening === "true") return window.GradiumVoice.stopListening();
  if (!state.voiceEnabled) return toast("Voice is unavailable. Type your update instead.");
  const id = state.call?.id;
  $("recordReply").dataset.listening = "true";
  $("recordReply").textContent = "Finish speaking";
  try {
    const reply = await window.GradiumVoice.listen({ language: recognitionLanguage(), onPartial: text => $("callTranscript").textContent = text });
    if (state.call?.id !== id || state.call.status !== "accepted") return;
    if (!reply.trim()) return toast("No speech detected. Try again or type your reply.");
    $("callReply").value = reply.slice(0,1000);
    $("callTranscript").textContent = reply;
    await submitWorkerReply();
  } catch (error) { toast(error.message); }
  finally {
    $("recordReply").dataset.listening = "false";
    $("recordReply").textContent = "Speak reply";
  }
};
$("sendReply").onclick = () => void submitWorkerReply();
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    window.GradiumVoice.cancelListening();
    window.GradiumVoice.stopSpeaking();
  }
});
window.addEventListener("hashchange", () => {
  const params = new URLSearchParams(location.hash.slice(1));
  if (params.has("setup") || params.has("invite")) location.reload();
});
void init();
