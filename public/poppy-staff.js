import { propertyCode } from './poppy-dialogue.js';
import { renderVisitMap } from './poppy-worker-map.js';

const $ = (id) => document.getElementById(id);
const state = { user: null, authConfig: null, snapshot: { issues: [], routes: [], updates: [] }, status: null, transport: null, call: null, voiceBusy: false, lastReply: "", voiceEnabled: false, activeIssueId: null, seenUpdates: new Set() };
const ROLE_NAMES = ["Heating & HVAC", "Plumbing", "Electrical", "Field operations"];
let toastTimer;
const alertedCalls = new Set();
let askedForVisit = false;
const invite = new URLSearchParams(location.hash.slice(1));
const joinedInvite = /^[A-Za-z0-9_-]{32}$/.test(invite.get("invite") || "");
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
function roleFor(problem) { const t = problem.toLowerCase(); if (/heat|radiator|boiler|air.?con|hvac|heizung/.test(t)) return ROLE_NAMES[0]; if (/leak|water|tap|sink|toilet|pipe|drain|plumb/.test(t)) return ROLE_NAMES[1]; if (/light|power|socket|electric|wiring|lamp/.test(t)) return ROLE_NAMES[2]; if (/key|lock|door|clean|handover|access/.test(t)) return ROLE_NAMES[3]; return null; }
function urgency(issue) { if (issue.state === "done") return "green"; if (issue.urgency === "urgent" || issue.followupDue) return "red"; return "yellow"; }
function label(issue) { if (issue.state === "done") return "Confirmed done"; if (issue.followupDue) return "Follow up due"; if (issue.urgency === "urgent") return "Urgent"; if (issue.state === "progress") return "In progress"; return "Awaiting action"; }
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function formatTime(ms) { return ms ? dateTime.format(ms) : "Not scheduled"; }
function issueCard(issue) {
  const tone = urgency(issue), canCall = state.isOffice && issue.workerHandle && issue.state !== "done";
  const worker = issue.workerHandle ? `@${safe(issue.workerHandle)}` : "Worker route needed";
  const action = canCall ? `<button data-call="${safe(issue.id)}">Call ${worker}</button>` : "";
  const canStart = issue.workerHandle === state.user?.handle && issue.state === "waiting";
  const canFinish = issue.workerHandle === state.user?.handle && issue.state === "progress";
  return `<article class="issue ${tone}"><div class="issue-top"><span class="code">${safe(issue.propertyCode)}</span><span class="badge ${tone}">${label(issue)}</span></div><h3>${safe(issue.problem)}</h3><p>${safe(issue.guestName)} · ${safe(issue.role || "Role review needed")} → ${worker}</p>${issue.hasImage ? `<img class="issue-photo" loading="lazy" decoding="async" src="/api/poppy/issues/${safe(issue.id)}/image" alt="Photo attached to ${safe(issue.propertyCode)} issue">` : ""}<div class="issue-foot">${issue.taskScheduledAt ? `<span>Visit: ${formatTime(issue.taskScheduledAt)}</span>` : ""}<span>Next check: ${formatTime(issue.nextFollowupAt)}</span>${action}${issue.canUpdateGuest ? `<button data-customer="${safe(issue.id)}">Update guest</button>` : ""}${canStart ? `<button data-status="progress" data-issue="${safe(issue.id)}">Start work</button>` : ""}${canFinish ? `<button data-status="done" data-issue="${safe(issue.id)}">Confirm done</button>` : ""}</div></article>`;
}
let activeTab = 'home', loadedSnapshot = '', refreshSequence = 0;
function render() {
  const issues = state.snapshot.issues;
  if (activeTab === 'home') {
  $("redCount").textContent = issues.filter((x) => urgency(x) === "red").length;
  $("yellowCount").textContent = issues.filter((x) => urgency(x) === "yellow").length;
  $("greenCount").textContent = issues.filter((x) => urgency(x) === "green").length;
  $("homeIssues").innerHTML = issues.slice(0, 3).map(issueCard).join("") || '<div class="empty">No service records yet. Report the first guest issue to begin.</div>';
    return;
  }
  if (activeTab === 'issues') {
    $("allIssues").innerHTML = issues.map(issueCard).join("") || '<div class="empty">No service records yet.</div>';
    return;
  }
  if (activeTab === 'map') {
    renderVisitMap(issues, state.user?.handle, formatTime);
    return;
  }
  if (activeTab === 'team') {
    $("routeList").innerHTML = ROLE_NAMES.map((role) => { const route = state.snapshot.routes.find((r) => r.role === role); return `<div class="route"><div><b>${safe(role)}</b><small>${route?.backupHandle ? `Backup @${safe(route.backupHandle)} ready` : route ? "No backup assigned" : "No username assigned"}</small></div><span class="username">${route ? "@" + safe(route.handle) : "Add route"}</span></div>`; }).join("");
    return;
  }
  const issueById = new Map(issues.map((x) => [x.id, x]));
  $("updateList").innerHTML = state.snapshot.updates.map((u) => `<article class="update"><small>${formatTime(u.createdAt)}</small><p>${safe(u.body)}</p><b>${safe(issueById.get(u.issueId)?.propertyCode || "Property")} · ${safe(u.audience)} update</b></article>`).join("") || '<div class="empty">Updates will appear after issues are created and workers respond.</div>';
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
  const next = await api('/poppy/snapshot');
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
}
async function bootSignedIn(user) {
  state.user = user; $("authView").hidden = true; $("workspace").hidden = false; $("bottomNav").hidden = false;
  state.isOffice = user.email === state.authConfig?.officeEmail;
  state.isPasskeyWorker = user.email.endsWith('@native.poppy.invalid');
  $("browserCalls").hidden = !state.isPasskeyWorker;
  $("enablePush").hidden = state.isPasskeyWorker;
  if (state.isPasskeyWorker) $("pushStatus").textContent = "Use the Android app for alerts when this browser is closed.";
  $("fieldOfficeLink").hidden = !state.isOffice;
  $("routeList").hidden = $("routeForm").hidden = !state.isOffice;
  if (!state.isOffice) {
    document.querySelector("#teamView h1").textContent = "Call settings";
    document.querySelector("#teamView .kicker").hidden = true;
    document.querySelector("#teamView .page-head p:last-child").textContent = "Manage incoming Poppy calls for @" + user.handle + ".";
    document.querySelector('[data-tab="team"]').lastChild.textContent = "Settings";
  }
  $("accountButton").hidden = false;
  $("accountButton").title = "Signed in as @" + user.handle;
  if (state.authConfig?.production && user.email === state.authConfig.officeEmail && !$("officeInvite")) {
    document.querySelector("#teamView .permission").insertAdjacentHTML("beforeend", '<div class="panel"><h2>Invite a worker</h2><p>Create a one-time code and share it privately with the worker.</p><button class="solid" id="officeInvite" type="button">Create invitation</button><p id="officeInviteResult"></p></div>');
    $("officeInvite").onclick = async () => { try { const result = await api("/auth/invites", {}); $("officeInviteResult").textContent = `Invitation code: ${result.code} · valid for 7 days. Share privately with one worker.`; } catch (error) { toast(error.message); } };
  }
  void api('/status').catch(() => ({})).then(async status => {
    state.status = status;
    await window.GradiumVoice.init(status);
    state.voiceEnabled = window.GradiumVoice.isEnabled();
    $('voiceMode').textContent = state.voiceEnabled ? 'Gradium live voice ready' : 'Voice service unavailable';
    $('connection').innerHTML = state.voiceEnabled ? '<i></i> Gradium connected' : '<i></i> Voice offline';
    $('connection').className = 'connection ' + (state.voiceEnabled ? 'ready' : 'error');
    document.querySelector('.voice-card').classList.toggle('ready', state.voiceEnabled);
  });
  void api('/settings').then(settings => {
    $('allowAI').checked = Boolean(settings.allowAI);
    if (!state.isPasskeyWorker && settings.allowAI && 'Notification' in window && Notification.permission === 'granted') return enableClosedAppCalls();
  }).catch(() => {});
  void connectCalls();
  await refresh().catch(error => toast(error.message));
  setInterval(() => { if (!document.hidden) void refresh({ notify: true }).catch(() => {}); }, 20000);
}
async function init() {
  state.authConfig = await api("/auth/config").catch(() => ({ production: false }));
  if (!joinedInvite) try { const result = await api("/auth/me"); if (result.user) return await bootSignedIn(result.user); } catch {}
  $("authView").hidden = false; $("connection").innerHTML = "<i></i> Sign in for voice";
  $("passkeyForm").hidden = joinedInvite || !state.authConfig.officeReady;
  $("emailForm").hidden = Boolean(state.authConfig.production);
  $("passwordForm").hidden = !state.authConfig.production || !state.authConfig.officeReady;
  $("registerForm").hidden = !state.authConfig.production || !state.authConfig.officeReady;
  $("setupForm").hidden = !state.authConfig.production || state.authConfig.officeReady;
  if (state.authConfig.officeEmail) $("setupEmail").value = state.authConfig.officeEmail;
  if (joinedInvite && state.authConfig.officeReady) {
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
    if (message.type === "call") return onCall(message.call);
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
    askedForVisit = false;
  }
  state.call = call;
  $("quickReply").hidden = call.direction !== "incoming" || call.status !== "accepted";
  if (!["ringing", "accepted"].includes(call.status)) {
    window.GradiumVoice.stopSpeaking();
    window.GradiumVoice.cancelListening();
    $("callState").textContent = call.status === "completed" ? "Worker replied" : `Call ${call.status}`;
    $("callContext").textContent = call.summary || "The call has ended.";
    $("acceptCall").hidden = $("declineCall").hidden = $("recordReply").hidden = $("sendReply").hidden = $("endCall").hidden = $("appointmentLabel").hidden = $("replyLabel").hidden = true;
    if (call.status === "completed" && state.activeIssueId) { toast("Worker replied. Confirm task status before updating the guest."); void refresh().catch(() => {}); }
    state.activeIssueId = null; return;
  }
  showCall(); $("callHeading").textContent = call.direction === "incoming" ? "Incoming Poppy agent call" : "Calling @" + call.handle;
  $("callState").textContent = call.status === "ringing" ? (call.direction === "incoming" ? "Poppy is calling you" : "Waiting for worker…") : "Call connected";
  $("callContext").textContent = call.instructions || (call.direction === "incoming" ? `Call from @${call.handle}. Accept to hear the task.` : `@${call.handle} must accept before Poppy shares the issue.`);
  $("acceptCall").hidden = !(call.direction === "incoming" && call.status === "ringing");
  $("declineCall").hidden = !(call.direction === "incoming" && call.status === "ringing");
  $("endCall").hidden = call.status !== "accepted" && call.direction !== "outgoing";
  $("recordReply").hidden = !(call.direction === "incoming" && call.status === "accepted");
  $("sendReply").hidden = !(call.direction === "incoming" && call.status === "accepted");
  $("replyLabel").hidden = !(call.direction === "incoming" && call.status === "accepted");
  $("appointmentLabel").hidden = !(call.direction === "incoming" && call.status === "accepted");
  if (call.direction === "incoming" && justAccepted) {
    if (call.question) $("callTranscript").textContent = call.question;
    if (state.voiceEnabled && (call.question || call.instructions)) {
      void window.GradiumVoice.speak(call.question || call.instructions, { language: call.language || "en" }).catch(() => {});
    }
  }
}
async function sendSignal(data) { if (!state.transport || state.transport.readyState !== 1) throw new Error("Call connection is unavailable. Keep this app open and try again."); return state.transport.send(data); }
async function callWorker(issue) {
  if (!issue.workerHandle) return toast("Set a worker username for this role first.");
  if (!state.voiceEnabled) return toast("Gradium must be connected for agent calls.");
  const found = await api("/lookup", { handle: issue.workerHandle });
  if (!found.user?.allowAI) return toast("This worker has not enabled Poppy agent calls.");
  if (!found.user?.online && !found.user?.closedAppCalls) return toast("This worker has not enabled closed-app calls.");
  const instructions = `Poppy property task. Property ${issue.propertyCode}. Guest reported: ${issue.problem}. Your role is ${issue.role || "maintenance"}. Please confirm if you can take this task and when you can attend. Do not claim completion until you have finished the work.`;
  state.activeIssueId = issue.id;
  await sendSignal({ type: "dial", issueId: issue.id, handle: issue.workerHandle });
  $("callState").textContent = "Calling @" + issue.workerHandle; $("callContext").textContent = `Poppy will share the ${issue.propertyCode} task only after the worker accepts.`; showCall();
}
async function voiceTurn(text) {
  const prompt = String(text || "").trim(); if (!prompt) return;
  $("transcript").textContent = `You: ${prompt}`;
  const code = propertyCode(prompt);
  const issue = code ? state.snapshot.issues.find((x) => x.propertyCode === code) : null;
  let reply;
  if (/^(?:please )?(?:report|log|create|open)\b|new issue/i.test(prompt) || (!issue && !/\b(?:status|update|call|case|progress|schedule|when)\b/i.test(prompt) && /broken|leak|heating|light|problem/i.test(prompt))) {
    $("issueDialog").showModal();
    if (code) $("propertyCode").value = code;
    $("problem").value = prompt.replace(code || "", "").trim();
    $("problem").dispatchEvent(new Event("input"));
    reply = "I started a guest issue. Add the guest name, confirm the property code, and I will route it to the worker role.";
  } else if (/call|contact|reach/i.test(prompt) && issue && state.isOffice) {
    reply = issue.workerHandle ? `I am checking whether @${issue.workerHandle} can receive a Poppy call for ${code}.` : `The ${code} issue needs a worker username before I can call anyone.`;
    if (issue.workerHandle) void callWorker(issue).catch((error) => toast(error.message));
  } else if (/update|status|progress/i.test(prompt) && issue) {
    reply = `${code} is ${label(issue).toLowerCase()}. ${issue.workerHandle ? `The matched worker is @${issue.workerHandle}.` : "A worker username is still needed."}`;
  } else if (/follow.?up|priority|urgent|today/i.test(prompt)) {
    const due = state.snapshot.issues.filter((x) => x.followupDue && x.state !== "done");
    reply = due.length ? `${due.length} follow up${due.length === 1 ? " is" : "s are"} due. ${due.slice(0, 2).map((x) => x.propertyCode).join(" and ")} need attention.` : "There are no overdue follow ups in your current records.";
  } else {
    reply = "I can report a guest problem, check a property status, or call the assigned worker by username. Say a property code such as BER-204.";
  }
  state.lastReply = reply; $("transcript").textContent += `\nPoppy: ${reply}`; $("voiceTitle").textContent = "Poppy is ready for the next step"; $("speakReply").hidden = !state.voiceEnabled;
  if (state.voiceEnabled) await window.GradiumVoice.speak(reply, { language: "en" }).catch(() => {});
}
document.addEventListener("click", async (event) => {
  const tab = event.target.closest("[data-tab]"); if (tab) return selectTab(tab.dataset.tab);
  const close = event.target.closest("[data-close]"); if (close) return $(close.dataset.close).close();
  const call = event.target.closest("[data-call]"); if (call) { const issue = state.snapshot.issues.find((x) => x.id === call.dataset.call); if (issue) try { await callWorker(issue); } catch (error) { toast(error.message); } }
  const customer = event.target.closest("[data-customer]"); if (customer) { const issue = state.snapshot.issues.find((x) => x.id === customer.dataset.customer); if (issue) { state.activeIssueId = issue.id; $("customerIssue").textContent = `${issue.propertyCode} · ${issue.guestName}`; $("customerMessage").value = ""; $("customerDialog").showModal(); } }
  const status = event.target.closest("[data-status]"); if (status) { try { await api(`/poppy/issues/${status.dataset.issue}/status`, { state: status.dataset.status }); await refresh(); toast(status.dataset.status === "done" ? "Worker confirmation saved. Guest update is available in the app." : "Worker started the task."); } catch (error) { toast(error.message); } }
});
$("addIssue").onclick = () => $("issueDialog").showModal();
$("problem").oninput = () => { const role = roleFor($("problem").value); $("roleSuggestion").textContent = role ? `Suggested worker role: ${role}. Poppy will use the username assigned to that role.` : "No clear worker role. This issue will wait for office review."; };
$("issueForm").onsubmit = async (event) => { event.preventDefault(); try { const f = new FormData(event.target); const image = f.get("image"); let imageData; if (image?.size) { if (image.size > 2 * 1024 * 1024) throw new Error("Choose a photo under 2 MB."); imageData = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(new Error("The photo could not be read.")); reader.readAsDataURL(image); }); } const result = await api("/poppy/issues", { propertyCode: f.get("propertyCode"), guestName: f.get("guestName"), guestHandle: f.get("guestHandle"), problem: f.get("problem"), urgency: f.get("urgent") ? "urgent" : "normal", imageData }); $("issueDialog").close(); event.target.reset(); await refresh(); selectTab("issues"); if (result.issue.workerHandle) { toast(`Routed to @${result.issue.workerHandle}. Checking call availability…`); try { await callWorker(result.issue); } catch (error) { toast(`Task saved. Call pending: ${error.message}`); } } else toast("Issue saved. Assign a worker username to this role."); } catch (error) { toast(error.message); } };
$("routeHandle").closest("label").insertAdjacentHTML("afterend", '<label>Backup worker username (optional)<input id="routeBackup" placeholder="@backup_username" autocomplete="off"></label>');
$("routeForm").onsubmit = async (event) => { event.preventDefault(); try { await api("/poppy/routes", { role: $("routeRole").value, handle: $("routeHandle").value, backupHandle: $("routeBackup").value }); $("routeHandle").value = ""; $("routeBackup").value = ""; await refresh(); toast("Role based usernames saved."); } catch (error) { toast(error.message); } };
$("customerForm").onsubmit = async (event) => { event.preventDefault(); try { const result = await api(`/poppy/issues/${state.activeIssueId}/update`, { body: $("customerMessage").value.trim() }); $("customerDialog").close(); state.activeIssueId = null; await refresh(); toast(result.queuedInApp ? "Update saved in the guest’s Poppy app." : "Update saved for the office. Add a guest username for in-app delivery."); } catch (error) { toast(error.message); } };
$("allowAI").onchange = async (event) => { const enabling = event.target.checked; if (enabling && !state.isPasskeyWorker) void enableClosedAppCalls().catch((error) => toast(error.message)); try { await api("/settings", { allowAI: enabling }, "PATCH"); toast(enabling ? "You can receive Poppy agent calls." : "Poppy agent calls are off for your username."); } catch (error) { event.target.checked = !enabling; toast(error.message); } };
$("enablePush").onclick = () => void enableClosedAppCalls().catch((error) => toast(error.message));
$("emailForm").onsubmit = async (event) => { event.preventDefault(); try { const result = await api("/auth/email/start", { email: $("email").value }); $("codeForm").hidden = false; $("authNote").textContent = result.devCode ? `Local sign-in code: ${result.devCode}` : "Check your email for the six-digit code."; } catch (error) { toast(error.message); } };
$("codeForm").onsubmit = async (event) => { event.preventDefault(); try { const result = await api("/auth/email/verify", { email: $("email").value, code: $("code").value, handle: $("handle").value || undefined }); if (result.needsHandle) return toast("Enter a username for this new Poppy account."); await bootSignedIn(result.user); } catch (error) { toast(error.message); } };
$("passwordForm").onsubmit = async (event) => { event.preventDefault(); try { const result = await api("/auth/password", { email: $("loginEmail").value, password: $("loginPassword").value }); await bootSignedIn(result.user); } catch (error) { toast(error.message); } };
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
    const passkey = window.PublicKeyCredential;
    if (!passkey?.parseCreationOptionsFromJSON || !passkey.parseRequestOptionsFromJSON || !navigator.credentials) {
      throw new Error("Use an up-to-date browser with passkey support, or open Poppy Worker on Android.");
    }
    const { options, ticket } = await api("/native-workers/web/options", { handle, setupCode });
    const credential = setupCode
      ? await navigator.credentials.create({ publicKey: passkey.parseCreationOptionsFromJSON(options) })
      : await navigator.credentials.get({ publicKey: passkey.parseRequestOptionsFromJSON(options) });
    if (!credential) throw new Error("No passkey was selected. Try again.");
    const { user } = await api("/native-workers/web/verify", { handle, setupCode, ticket, credential: credential.toJSON() });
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
$("setupForm").onsubmit = async (event) => { event.preventDefault(); try { const result = await api("/auth/setup", { email: $("setupEmail").value, handle: $("setupHandle").value, password: $("setupPassword").value, setupToken: $("setupToken").value }); await bootSignedIn(result.user); } catch (error) { toast(error.message); } };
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
$("talkButton").onclick = async () => { if (state.voiceBusy) return; if (!state.voiceEnabled) return toast("Sign in and connect Gradium to use live voice."); state.voiceBusy = true; $("voiceTitle").textContent = "Listening with Gradium…"; document.querySelector(".voice-card").classList.add("listening"); $("stopVoice").hidden = false; try { const text = await window.GradiumVoice.listen({ language: recognitionLanguage(), onPartial: (partial) => $("transcript").textContent = partial }); if (text) await voiceTurn(text); else $("voiceTitle").textContent = "I didn’t catch that. Try again."; } catch (error) { toast(error.message); $("voiceTitle").textContent = "Tap to try again"; } finally { state.voiceBusy = false; $("stopVoice").hidden = true; document.querySelector(".voice-card").classList.remove("listening"); } };
$("stopVoice").onclick = () => window.GradiumVoice.stopListening();
$("speakReply").onclick = () => { if (state.lastReply) void window.GradiumVoice.speak(state.lastReply, { language: "en" }); };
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
    const previous = $("callReply").value.trim();
    $("callReply").value = (askedForVisit && previous ? previous + " " + reply : reply).slice(0,1000);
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
void init();
