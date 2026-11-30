const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let snapshot = { issues: [], routes: [], updates: [], jobs: [] }, filter = 'all', activeIssue = null, editedRole = null, updateIssueId = null, toastTimer;
let activeView = 'overview', searchFrame, nativeWorkersPending;
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle:'medium', timeStyle:'short' });
const roles = ['Heating & HVAC','Plumbing','Electrical','Field operations'];
function toast(message) { $('toast').textContent = message; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 4500); }
async function api(path, body) { const res = await fetch('/api/poppy' + path, { method: body === undefined ? 'GET' : 'POST', headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); if (res.status === 401) window.location.replace('/operator-login'); const data = await res.json(); if (!res.ok) throw new Error(data.error || 'Could not update Poppy.'); return data; }
function roleFor(value) { const text = value.toLowerCase(); if (/heat|radiator|boiler|air.?con|hvac|heizung/.test(text)) return roles[0]; if (/leak|water|tap|sink|toilet|pipe|drain|plumb/.test(text)) return roles[1]; if (/light|power|socket|electric|wiring|lamp/.test(text)) return roles[2]; if (/key|lock|door|clean|handover|access/.test(text)) return roles[3]; return 'Review needed'; }
function tone(issue) { return issue.state === 'done' ? 'done' : issue.followupDue || issue.urgency === 'urgent' ? 'urgent' : issue.state === 'progress' ? 'progress' : 'waiting'; }
function status(issue) { return issue.state === 'done' ? 'Confirmed done' : issue.followupDue ? 'Follow-up due' : issue.urgency === 'urgent' ? 'Urgent' : issue.state === 'progress' ? 'In progress' : 'Awaiting action'; }
function due(issue) { return issue.nextFollowupAt ? dateTime.format(issue.nextFollowupAt) : 'No follow-up'; }
function localInput(value) { if (!value) return ''; const date = new Date(value), pad = (n) => String(n).padStart(2,'0'); return `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`; }
function tag(issue) { return `<span class="status ${tone(issue)}">${status(issue)}</span>`; }
function service(issue) { return `<div class="service"><div class="service-icon">✳</div><div><div class="service-title">${esc(issue.problem)}</div><div class="service-meta">${esc(issue.propertyCode)} · ${esc(issue.role || 'Office review')} · ${issue.workerHandle ? '@' + esc(issue.workerHandle) : 'Worker needed'}</div></div><div class="service-right">${tag(issue)}<div class="service-meta">${esc(due(issue))}</div></div></div>`; }
function groupProperties(issues) {
  const latest = new Map();
  for (const issue of issues) if (!latest.has(issue.propertyCode)) latest.set(issue.propertyCode, issue);
  return [...latest.values()];
}
function render() {
  if (!snapshot.user) return;
  const issues = snapshot.issues;
  $('navCount').textContent = issues.reduce((count, issue) => count + Number(issue.state !== 'done'), 0);
  if (activeView === 'overview') renderOverview(issues);
  if (activeView === 'calls') renderCalls(issues);
  if (activeView === 'properties') renderProperties(issues);
  if (activeView === 'requests') renderRequests(issues);
  if (activeView === 'schedule') window.PoppyCalendar?.renderIssues(issues);
  if (activeView === 'workers') renderRoutes();
}
function renderOverview(issues) {
  const open = issues.filter(issue => issue.state !== 'done');
  const urgent = open.filter(issue => tone(issue) === 'urgent');
  const moving = open.filter(issue => issue.state === 'progress').length;
  $('metricOpen').textContent = open.length; $('metricUrgent').textContent = urgent.length; $('metricFollow').textContent = open.filter((i) => i.followupDue).length;
  $('heroProgress').textContent = moving + ' / ' + open.length;
  $('heroMeter').max = open.length || 1;
  $('heroMeter').value = moving;
  $('liveOpsNote').textContent = `Shared service records for @${snapshot.user.handle} · updates every 10 seconds`;
  $('liveOps').innerHTML = issues.slice(0,5).map(service).join('') || '<div class="empty">No service records yet. Public reports will appear here.</div>';
  const groups = groupProperties(issues);
  $('metricProperties').textContent = new Set([...groups.map(i => i.propertyCode), ...(snapshot.sampleProperties || []).map(p => p.code)]).size;
  $('propertyPulse').innerHTML = groups.slice(0,3).map((i) => `<div class="service"><div class="service-icon">⌂</div><div><div class="service-title">${esc(i.propertyCode)}</div><div class="service-meta">${esc(i.problem)}</div></div>${tag(i)}</div>`).join('') || '<div class="empty">No properties with open records.</div>';
  $('activityFeed').innerHTML = snapshot.updates.slice(0,5).map((u) => `<div class="activity-item"><div class="timeline-mark">✳</div><div><strong>${esc(u.kind.replaceAll('_',' '))}</strong><p>${esc(u.body)}</p><time>${new Date(u.createdAt).toLocaleString()}</time></div></div>`).join('') || '<div class="empty">Activity appears when cases move.</div>';
}
function renderCalls(issues) {
  const byId = new Map(issues.map((issue) => [issue.id, issue]));
  const reasons = {
    no_worker_route: 'Worker route missing', not_opted_in: 'Calls disabled by worker', offline: 'Worker offline',
    no_answer: 'No answer', no_feedback: 'No response after answering', push_failed: 'Device did not accept the alert',
    worker_declined: 'Worker unavailable', system_error: 'Temporary service error'
  };
  $('automationRows').innerHTML = (snapshot.jobs || []).filter(job => job.state !== 'done').map(job => {
    const issue = byId.get(job.issue_id);
    if (!issue || issue.state === 'done') return '';
    const attempts = Number(job.attempts);
    const blocked = !issue.workerHandle || job.last_result === 'not_opted_in';
    const awaiting = ['waiting','running','processing'].includes(job.state);
    const jobTone = blocked || attempts >= 3 ? 'urgent' : awaiting ? 'progress' : 'waiting';
    const title = job.kind === 'followup' ? 'Follow-up' : 'Assignment';
    const date = dateTime.format(Number(job.run_at));
    const next = job.state === 'needs_attention' ? 'Waiting for scheduler' : awaiting ? 'Waiting for worker' : 'Next call '+date;
    const label = blocked ? 'Needs route' : awaiting ? 'Calling' : attempts > 0 ? 'Retry scheduled' : 'Scheduled';
    const detail = reasons[job.last_result] || (attempts ? attempts + ' previous attempts' : '');
    return `<div class="queue-row"><div class="queue-case"><strong>${esc(issue.propertyCode)} · ${title}</strong><span class="service-meta">${esc(issue.problem)} · ${issue.workerHandle ? '@'+esc(issue.workerHandle) : 'Worker needed'}</span></div><div class="queue-next">${esc(next)}${detail ? '<br>'+esc(detail) : ''}</div><div class="queue-actions"><span class="status ${jobTone}">${label}</span><button class="mini-btn" data-open-issue="${esc(issue.id)}">Open case</button></div></div>`;
  }).join('') || '<div class="empty">No active worker calls or follow-ups.</div>';
}
function renderProperties(issues) {
  const byId = new Map(issues.map(issue => [issue.id, issue]));
  const propertySearch = $('propertySearch').value.trim().toLowerCase();
  const notes = new Map();
  for (const update of snapshot.updates) {
    const property = byId.get(update.issueId)?.propertyCode;
    if (property && !notes.has(property) && ['worker_feedback','guest_feedback','guest_message'].includes(update.kind)) notes.set(property, update.body);
  }
  const directory = new Map((snapshot.sampleProperties || []).map(p => [p.code, { ...p, sample:true }]));
  for (const issue of groupProperties(issues)) {
    const code = issue.propertyCode;
    directory.set(code, { ...directory.get(code), code, issue });
  }
  const cards = [...directory.values()].filter(p =>
    [p.code,p.name,p.district,p.issue?.propertyAddress || p.propertyAddress].some(value => value?.toLowerCase().includes(propertySearch)));
  $('propertyGrid').innerHTML = cards.map(p => {
    const heading = p.sample ? esc(p.name) : esc(p.code);
    const meta = p.sample ? esc(p.code + ' · ' + p.district + ' · Sample property') : '';
    const address = p.issue?.propertyAddress || p.propertyAddress || '';
    const addressButton = '<button class="mini-btn" data-property-code="'+esc(p.code)+'">'+(address ? 'Edit address' : 'Add address')+'</button>';
    const detail = p.issue ? esc(p.issue.problem) : 'No case recorded';
    const note = notes.has(p.code) ? '<p class="property-note">'+esc(notes.get(p.code))+'</p>' : '';
    return '<div class="property-card"><div class="property-graphic">⌂</div><strong>'+heading+'</strong><small>'+meta+'</small><small>'+detail+'</small>'+note+(p.issue ? tag(p.issue) : '')+'<small>'+esc(address)+'</small>'+addressButton+'</div>';
  }).join('') || '<div class="empty">No matching property.</div>';
}
function renderRequests(issues) {
  const search = $('requestSearch').value.trim().toLowerCase();
  const visible = issues.filter((i) => (filter === 'all' || tone(i) === filter || i.state === filter) && `${i.propertyCode} ${i.problem} ${i.guestName} ${i.role} ${i.workerHandle}`.toLowerCase().includes(search));
  $('requestRows').innerHTML = visible.map((i) => `<tr><td><strong>${esc(i.problem)}</strong><small>${esc(i.guestName)}</small></td><td><strong>${esc(i.propertyCode)}</strong></td><td><strong>${esc(i.role || 'Review needed')}</strong><small>${i.workerHandle ? '@' + esc(i.workerHandle) : 'Unassigned'}</small></td><td>${tag(i)}</td><td><button class="mini-btn" data-update="${esc(i.id)}">Update guest</button> <button class="mini-btn" data-follow="${esc(i.id)}">Follow-up</button>${i.hasImage ? ` <a class="mini-btn" href="/api/poppy/issues/${esc(i.id)}/image" target="_blank" rel="noopener">Photo</a>` : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">No matching records.</td></tr>';
}
function renderRoutes() {
  $('workerGrid').innerHTML = roles.map((role) => { const route = snapshot.routes.find((r) => r.role === role); return `<div class="worker"><div class="avatar">✳</div><div><strong>${esc(role)}</strong><small>${route ? '@' + esc(route.handle) + (route.backupHandle ? ' · backup @' + esc(route.backupHandle) : ' · no backup') : 'No username assigned'}</small></div><button class="mini-btn" data-route="${esc(role)}">Edit routing</button></div>`; }).join('');
}
let refreshSequence = 0, renderedSnapshot = '', polling = false;
async function refresh() {
  const sequence = ++refreshSequence;
  const data = await api('/snapshot');
  if (sequence !== refreshSequence) return;
  const serialized = JSON.stringify(data);
  if (renderedSnapshot !== serialized) {
    snapshot = data;
    renderedSnapshot = serialized;
    render();
  }
  if ($('view-workers').classList.contains('active')) void renderNativeWorkers();
}
const views = {
  overview: ['Overview', 'Property operations', 'Guest cases, worker calls, and upcoming visits.'],
  properties: ['Properties', 'Properties', 'Find the latest case and notes for each property.'],
  requests: ['Requests', 'Guest issues', 'Review cases, update guests, and schedule follow-ups.'],
  calls: ['Calls', 'Username calls', 'Track dispatch, retries, and scheduled callbacks.'],
  workers: ['Workers', 'Worker roles', 'Invite workers and assign primary and backup usernames.'],
  schedule: ['Calendar', 'Operations calendar', 'See planned visits and follow-ups across all properties.']
};
function openView(name) {
  if (!views[name]) return;
  activeView = name;
  document.querySelectorAll('.section-view').forEach(view => view.classList.toggle('active', view.id === 'view-' + name));
  document.querySelectorAll('.nav button').forEach(button => {
    const current = button.dataset.view === name;
    button.classList.toggle('active', current);
    if (current) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  const [label, title, subtitle] = views[name];
  $('crumbName').textContent = label;
  $('pageTitle').textContent = title;
  $('pageSubtitle').textContent = subtitle;
  render();
  window.scrollTo(0, 0);
  if (name === 'workers') void renderNativeWorkers();
}
document.querySelectorAll('.nav button').forEach((b) => b.onclick = () => openView(b.dataset.view)); document.querySelectorAll('[data-go]').forEach((b) => b.onclick = () => openView(b.dataset.go));
document.querySelectorAll('[data-close]').forEach((b) => b.onclick = () => $(b.dataset.close).close());
$('newRequest').onclick = () => $('requestDialog').showModal();
$('issueTitle').oninput = () => { const role = roleFor($('issueTitle').value); $('issueRole').value = role; $('routeHint').textContent = role === 'Review needed' ? 'Office review required before routing.' : `Poppy suggests ${role}.`; };
$('requestForm').onsubmit = async (event) => { event.preventDefault(); const f = new FormData(event.target); try { await api('/issues', { propertyCode:f.get('property'), guestName:f.get('guest'), problem:`${f.get('title')}. ${f.get('notes') || ''}`.trim(), role:f.get('role'), urgency:f.get('priority') === 'Urgent' ? 'urgent':'normal' }); $('requestDialog').close(); event.target.reset(); await refresh(); openView('requests'); toast('Issue saved in the Poppy CRM.'); } catch (error) { toast(error.message); } };
document.addEventListener('click', event => {
  const property = event.target.closest('[data-property-code]');
  if (property) {
    const code = property.dataset.propertyCode;
    $('addressForm').dataset.code = code;
    $('addressHeading').textContent = 'Visit address · '+code;
    $('streetAddress').value = snapshot.issues.find(i=>i.propertyCode===code)?.propertyAddress || snapshot.sampleProperties?.find(p=>p.code===code)?.propertyAddress || '';
    $('addressDialog').showModal();
    return;
  }
  const button = event.target.closest('[data-open-issue],[data-follow],[data-task],[data-update],[data-route]');
  if (!button) return;
  if (button.dataset.route) {
    editedRole = button.dataset.route;
    const route = snapshot.routes.find(item => item.role === editedRole);
    $('routeTitle').textContent = editedRole + ' routing';
    $('primaryWorker').value = route?.handle || '';
    $('backupWorker').value = route?.backupHandle || '';
    $('routeDialog').showModal();
    return;
  }
  const id = button.dataset.openIssue || button.dataset.follow || button.dataset.task || button.dataset.update;
  const issue = snapshot.issues.find(item => item.id === id);
  if (!issue) return;
  if (button.dataset.openIssue) {
    $('requestSearch').value = issue.propertyCode;
    filter = 'all';
    document.querySelectorAll('.filter').forEach(item => item.classList.toggle('active', item.dataset.filter === 'all'));
    openView('requests');
    return;
  }
  if (button.dataset.update) {
    updateIssueId = id;
    $('guestUpdateCase').textContent = issue.propertyCode + ' · ' + issue.problem;
    $('guestUpdateText').value = '';
    $('guestUpdateDialog').showModal();
    return;
  }
  activeIssue = id;
  const field = button.dataset.follow ? 'follow' : 'task';
  $(field + 'Issue').textContent = issue.propertyCode + ' · ' + issue.problem;
  $(field + 'When').value = localInput(field === 'follow' ? issue.nextFollowupAt : issue.taskScheduledAt);
  $(field + 'Dialog').showModal();
});
async function nativeWorkerRequest(path = '', body) {
  const response = await fetch('/api/native-workers'+path, body ? {
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
  } : {});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Could not update this worker.');
  return data;
}
function openInvite() {
  const select = $('inviteRoute');
  select.replaceChildren();
  for (const role of roles) {
    const route = snapshot.routes.find(item => item.role === role);
    const slot = !route ? 'primary' : route.backupHandle ? 'none' : 'backup';
    const suffix = slot === 'backup' ? ' · backup' : slot === 'none' ? ' · create, assign later' : ' · primary';
    select.add(new Option(role + suffix, role + '|' + slot));
  }
  $('nativeWorkerHandle').value = '';
  $('nativeWorkerHandle').disabled = false;
  $('createWorkerInvite').hidden = false;
  $('createWorkerInvite').disabled = false;
  $('copyWorkerInvite').hidden = true;
  $('inviteLinkField').hidden = true;
  $('workerInviteLink').value = '';
  $('inviteHint').textContent = '';
  select.add(new Option('Assign later', '|none'));
  $('inviteMethod').value = 'self';
  select.value = '|none';
  $('inviteMethod').disabled = false;
  $('inviteUsername').hidden = true;
  $('nativeWorkerHandle').required = false;
  select.disabled = false;
  $('inviteDialog').showModal();
}
$('openWorkerInvite').onclick = openInvite;
document.querySelector('[data-invite-worker]').onclick = openInvite;
function showSetup(handle,setupCode) {
  $('workerInviteLink').value = handle ? 'Set up @' + handle + ': ' + location.origin + '/worker#' + new URLSearchParams({worker:handle,setup:setupCode}) + '\nAndroid setup code: ' + setupCode : location.origin+'/worker#invite='+setupCode;
  $('inviteMethod').disabled = true;
  $('inviteLinkField').hidden = false;
  $('inviteHint').textContent = 'This setup code expires in 7 days.';
  $('createWorkerInvite').hidden = true;
  $('copyWorkerInvite').hidden = false;
  $('inviteRoute').disabled = true;
  $('nativeWorkerHandle').disabled = true;
  $('copyWorkerInvite').focus();
}
$('inviteMethod').onchange = () => {
  const assigned = $('inviteMethod').value === 'passkey';
  $('inviteUsername').hidden = !assigned;
  $('nativeWorkerHandle').required = assigned;
};
$('inviteForm').onsubmit = async event => {
  event.preventDefault();
  const [role,slot] = $('inviteRoute').value.split('|');
  if (!role && slot !== 'none') return;
  $('createWorkerInvite').disabled = true;
  try {
    if ($('inviteMethod').value === 'password') {
      const r = await fetch('/api/auth/invites',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(slot === 'none' ? {} : {role,slot})});
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'Could not create the invitation.');
      showSetup(null, data.code);
    } else {
      const {code} = await nativeWorkerRequest('/invitations',{role,slot});
      showSetup(null,code);
      $('workerInviteLink').value = location.origin+'/worker#join='+code+'\nAndroid: open Poppy Worker, choose your own username, then select “Set up my passkey” and enter this code: '+code;
    }
    await refresh();
  } catch (error) { $('inviteHint').textContent = error.message; }
  finally { $('createWorkerInvite').disabled = false; }
};
$('copyWorkerInvite').onclick = async () => {
  const field = $('workerInviteLink');
  try {
    await navigator.clipboard.writeText(field.value);
    $('inviteHint').textContent = 'Setup details copied. Share them privately with the worker.';
  } catch {
    field.focus(); field.select();
    $('inviteHint').textContent = 'Copy the selected setup details and share them privately.';
  }
};
async function renderNativeWorkers() {
  if (nativeWorkersPending) return nativeWorkersPending;
  const target = $('nativeWorkerList');
  nativeWorkersPending = nativeWorkerRequest().then(({workers}) => {
    target.innerHTML = workers.map(worker => `<div class="directory-row"><strong>@${esc(worker.handle)}</strong><span class="status ${worker.enrolled?'done':'waiting'}">${worker.authMode==='password'?'Password':worker.enrolled?'Passkey ready':'Passkey pending'}</span>
      <span class="directory-actions"><button type="button" class="mini-btn" data-call-worker="${esc(worker.handle)}">Call @${esc(worker.handle)}</button>${worker.authMode==='password'||worker.enrolled?'':`<button type="button" class="mini-btn" data-native-setup="${esc(worker.handle)}">New setup code</button>`}</span></div>`).join('') || '<p class="empty">No native worker accounts yet.</p>';
  }).catch(() => {
    if (!target.hasChildNodes()) target.textContent = 'Native worker accounts are temporarily unavailable.';
  }).finally(() => { nativeWorkersPending = null; });
  return nativeWorkersPending;
}
$('nativeWorkerList').onclick = async event => {
  const dial = event.target.closest('[data-call-worker]');
  if (dial) {
    $('callWorkerForm').reset();
    $('callWorkerForm').dataset.handle = dial.dataset.callWorker;
    $('callWorkerTitle').textContent = 'Call @' + dial.dataset.callWorker;
    $('callWorkerStatus').textContent = '';
    $('callWorkerDialog').showModal();
    return;
  }
  const handle = event.target.closest('[data-native-setup]')?.dataset.nativeSetup;
  if (!handle) return;
  openInvite();
  $('nativeWorkerHandle').value = handle;
  try {
    $('createWorkerInvite').disabled = true;
    const result = await nativeWorkerRequest('/setup-code',{handle});
    showSetup(handle,result.setupCode);
  } catch(error) { $('inviteHint').textContent=error.message; }
  finally { $('createWorkerInvite').disabled=false; }
};
$('routeEditor').onsubmit = async event => {
  event.preventDefault();
  try {
    await api('/routes', {role:editedRole, handle:$('primaryWorker').value, backupHandle:$('backupWorker').value});
    $('routeDialog').close(); await refresh(); toast('Worker routing saved.');
  } catch (error) { toast(error.message); }
};
$('guestUpdateForm').onsubmit = async event => {
  event.preventDefault();
  const body = $('guestUpdateText').value.trim();
  if (!body) return;
  try {
    await api(`/issues/${updateIssueId}/update`, {body});
    $('guestUpdateDialog').close(); await refresh(); toast('Guest update saved.');
  } catch (error) { toast(error.message); }
};
$('followForm').onsubmit = async (event) => { event.preventDefault(); try { await api(`/issues/${activeIssue}/followup`, { when: new Date($('followWhen').value).toISOString() }); $('followDialog').close(); await refresh(); toast('Follow-up rescheduled.'); } catch (error) { toast(error.message); } };
$('taskForm').onsubmit = async (event) => { event.preventDefault(); try { await api(`/issues/${activeIssue}/schedule`, { when: new Date($('taskWhen').value).toISOString() }); $('taskDialog').close(); await refresh(); toast('Work task added to the calendar.'); } catch (error) { toast(error.message); } };
$('filters').onclick = (event) => { const button = event.target.closest('[data-filter]'); if (!button) return; filter = button.dataset.filter; document.querySelectorAll('.filter').forEach((b) => b.classList.toggle('active',b === button)); render(); };
function scheduleSearch() {
  cancelAnimationFrame(searchFrame);
  searchFrame = requestAnimationFrame(render);
}
$('requestSearch').oninput = scheduleSearch;
$('propertySearch').oninput = scheduleSearch;
$('chatForm').onsubmit = (event) => { event.preventDefault(); const input = $('chatInput').value.trim(); if (!input) return; $('chatInput').value = ''; const log = $('chatLog'); const user = document.createElement('div'), reply = document.createElement('div'); user.className = 'message user'; user.textContent = input; reply.className = 'message agent'; reply.textContent = /urgent|today|priorit/i.test(input) ? `${snapshot.issues.filter((i) => tone(i) === 'urgent').length} cases need urgent attention. Check Service requests for details.` : 'I can help you review cases in the CRM. Use Service requests to update a guest or schedule a follow-up.'; log.append(user,reply); log.scrollTop = log.scrollHeight; };
document.querySelectorAll('[data-prompt]').forEach((b) => b.onclick = () => { $('chatInput').value = b.dataset.prompt; $('chatForm').requestSubmit(); });
$('imageUpload').onchange = () => toast('Attach case photos from the public Poppy conversation or the staff app.'); $('removeAttachment').onclick = () => { $('imageUpload').value = ''; };
$('officeLogout').onclick = async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const response = await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    if (!response.ok) throw new Error('Sign-out is temporarily unavailable. Please try again.');
    window.location.replace('/operator-login');
  } catch (error) { toast(error.message); button.disabled = false; }
};
window.addEventListener('pageshow', event => { if (event.persisted) window.location.reload(); });
$('notifyBtn').onclick = () => toast(`${snapshot.updates.filter((u) => u.kind === 'followup_due').length} follow-up reminders in the CRM.`);
$('today').textContent = new Date().toLocaleDateString(undefined,{weekday:'short',month:'short',day:'numeric'});
void refresh().catch(error => toast(error.message));
setInterval(async () => {
  if (document.hidden || polling) return;
  polling = true;
  try { await refresh(); }
  catch { /* Keep the last successful dashboard visible. */ }
  finally { polling = false; }
}, 10000);

$('callWorkerForm').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget, button = event.submitter, handle = form.dataset.handle;
  button.disabled = true;
  try {
    const {issue} = await api('/issues',{propertyCode:form.elements.property.value.trim().toUpperCase() || 'OPS-00',guestName:'Office call',problem:form.elements.message.value,workerHandle:handle});
    const response = await fetch('/api/signal',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:'dial',handle,issueId:issue.id})});
    const data = await response.json();
    $('callWorkerDialog').close();
    toast(response.ok ? 'Calling @'+handle : 'Task saved for @'+handle+'. '+(data.error || 'Poppy will retry.'));
    await refresh();
  } catch (error) { $('callWorkerStatus').textContent = error.message; }
  finally { button.disabled=false; }
};

$('addressForm').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget, button = form.querySelector('[type=submit]');
  button.disabled = true;
  try {
    await api('/properties/address',{propertyCode:form.dataset.code,address:$('streetAddress').value});
    $('addressDialog').close();
    await refresh();
  } catch(error) { toast(error.message); }
  finally { button.disabled = false; }
};
