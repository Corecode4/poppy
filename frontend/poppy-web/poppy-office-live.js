const liveOps = document.getElementById('liveOps');
const liveNote = document.getElementById('liveOpsNote');
const escapeLive = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[character]));

async function refreshLiveOps() {
  try {
    const response = await fetch('/api/poppy/snapshot', { credentials: 'same-origin' });
    if (response.status === 401) {
      liveNote.textContent = 'Sign in through the Poppy app to see shared service records here.';
      liveOps.innerHTML = '<div class="live-empty">The preview below uses sample data. Live records appear here after sign-in.</div>';
      return;
    }
    if (!response.ok) throw new Error('Live records could not load');
    const snapshot = await response.json();
    liveNote.textContent = `Shared records for @${snapshot.user.handle} · refreshes every 20 seconds`;
    liveOps.innerHTML = snapshot.issues.length ? snapshot.issues.slice(0, 8).map((issue) => {
      const tone = issue.state === 'done' ? 'done' : (issue.followupDue || issue.urgency === 'urgent') ? 'urgent' : 'waiting';
      const status = issue.state === 'done' ? 'Confirmed done' : issue.followupDue ? 'Follow up due' : issue.urgency === 'urgent' ? 'Urgent' : issue.state === 'progress' ? 'In progress' : 'Awaiting action';
      return `<div class="service"><div class="service-icon">✳</div><div><div class="service-title">${escapeLive(issue.problem)}</div><div class="service-meta">${escapeLive(issue.propertyCode)} · ${escapeLive(issue.guestName)} · ${escapeLive(issue.role || 'Role review')} → ${issue.workerHandle ? '@' + escapeLive(issue.workerHandle) : 'Unassigned'}</div></div><span class="status ${tone}">${status}</span></div>`;
    }).join('') : '<div class="live-empty">No live service records yet. Add one in the Poppy app.</div>';
  } catch {
    liveNote.textContent = 'Live records are temporarily unavailable.';
  }
}

refreshLiveOps();
setInterval(refreshLiveOps, 20000);
