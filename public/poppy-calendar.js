(() => {
  const $ = (id) => document.getElementById(id);
  const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[character]));
  const pad = (n) => String(n).padStart(2, '0');
  const dayKey = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const now = new Date();
  let month = new Date(now.getFullYear(), now.getMonth(), 1);
  let selectedDay = dayKey(now);
  let issues = [];

  const dayFormat = new Intl.DateTimeFormat(undefined, { weekday:'long', month:'long', day:'numeric' });
  const monthFormat = new Intl.DateTimeFormat(undefined, { month:'long', year:'numeric' });
  const shortDate = new Intl.DateTimeFormat(undefined, { month:'short', day:'numeric' });
  const clock = new Intl.DateTimeFormat(undefined, { hour:'2-digit', minute:'2-digit' });

  function allEvents() {
    return issues.flatMap((issue) => {
      const events = [];
      if (issue.taskScheduledAt) events.push({ type: 'task', date: new Date(issue.taskScheduledAt), issue });
      if (issue.nextFollowupAt && issue.state !== 'done') events.push({ type: 'followup', date: new Date(issue.nextFollowupAt), issue });
      return events;
    }).filter((event) => !Number.isNaN(event.date.valueOf())).sort((a, b) => a.date - b.date);
  }
  function eventClass(event) {
    if (event.type === 'task' && event.issue.state === 'done') return 'done';
    if (event.date.getTime() < Date.now() || event.issue.urgency === 'urgent') return 'overdue';
    return event.type;
  }
  function eventTitle(event) { return `${event.issue.propertyCode} · ${event.type === 'task' ? 'Work' : 'Follow-up'}`; }
  function action(event) {
    const open = `<button class="mini-btn" data-open-issue="${escape(event.issue.id)}">Open case</button>`;
    return `<span class="calendar-actions">${event.issue.state === 'done' ? open : open + (event.type === 'task'
      ? `<button class="mini-btn" data-task="${escape(event.issue.id)}">Reschedule task</button>`
      : `<button class="mini-btn" data-follow="${escape(event.issue.id)}">Reschedule follow-up</button>`)}</span>`;
  }
  function dayDetails(events) {
    const date = new Date(`${selectedDay}T12:00:00`);
    const dayEvents = events.filter((event) => dayKey(event.date) === selectedDay);
    $('selectedDayTitle').textContent = dayFormat.format(date);
    $('selectedDayCount').textContent = `${dayEvents.length} scheduled item${dayEvents.length === 1 ? '' : 's'}`;
    $('selectedDayEvents').innerHTML = dayEvents.map((event) => `<div class="calendar-event"><span class="calendar-type">${event.type === 'task' ? 'Work task' : 'Follow-up'}</span><strong>${escape(event.issue.propertyCode)} · ${escape(event.issue.problem)}</strong><p>${escape(event.issue.workerHandle ? '@' + event.issue.workerHandle : 'Worker needed')} · ${escape(event.issue.role || 'Office review')}</p><small>${clock.format(event.date)} · ${event.issue.state === 'done' ? 'Confirmed done' : event.issue.state === 'progress' ? 'In progress' : 'Awaiting action'}</small><div>${action(event)}</div></div>`).join('') || '<div class="calendar-empty">Nothing scheduled on this date. All upcoming work remains visible below.</div>';
  }
  function render() {
    const events = allEvents();
    const start = new Date(month.getFullYear(), month.getMonth(), 1);
    const offset = (start.getDay() + 6) % 7;
    const gridStart = new Date(start.getFullYear(), start.getMonth(), 1 - offset);
    $('calendarMonth').textContent = monthFormat.format(month);
    $('calendarOpenCount').textContent = issues.filter((issue) => issue.state !== 'done').length;
    const byDay = new Map();
    for (const event of events) { const key = dayKey(event.date); if (!byDay.has(key)) byDay.set(key, []); byDay.get(key).push(event); }
    const cells = [];
    const now = Date.now(), todayKey = dayKey(new Date(now));
    for (let index = 0; index < 42; index += 1) {
      const date = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + index);
      const key = dayKey(date), dayEvents = byDay.get(key) || [];
      const classes = ['calendar-day', date.getMonth() !== month.getMonth() ? 'outside' : '', key === selectedDay ? 'selected' : '', key === todayKey ? 'today' : ''].filter(Boolean).join(' ');
      const chips = dayEvents.slice(0, 2).map((event) => `<span class="calendar-chip ${eventClass(event)}">${escape(eventTitle(event))}</span>`).join('');
      cells.push(`<button type="button" class="${classes}" data-calendar-day="${key}" role="gridcell" aria-label="${escape(date.toDateString())}, ${dayEvents.length} scheduled items"><span class="day-number">${date.getDate()}</span>${chips}${dayEvents.length > 2 ? `<span class="calendar-more">+${dayEvents.length - 2} more</span>` : ''}</button>`);
    }
    $('calendarGrid').innerHTML = cells.join('');
    dayDetails(events);
    const ordered = [...events].sort((a, b) => (b.date < now) - (a.date < now) || a.date - b.date);
    $('scheduleRows').innerHTML = ordered.map((event) => `<div class="calendar-agenda-row"><time class="${event.date < now && event.issue.state !== 'done' ? 'calendar-overdue' : ''}">${shortDate.format(event.date)}<br>${clock.format(event.date)}</time><div><span class="calendar-type">${event.type === 'task' ? 'Work task' : 'Follow-up'}</span><strong>${escape(event.issue.propertyCode)} · ${escape(event.issue.problem)}</strong><small>${escape(event.issue.workerHandle ? '@' + event.issue.workerHandle : 'Worker needed')} · ${event.issue.state === 'done' ? 'Confirmed done' : event.issue.state === 'progress' ? 'In progress' : 'Awaiting action'}</small></div>${action(event)}</div>`).join('') || '<div class="calendar-empty">No scheduled appointments or follow-ups yet.</div>';
    $('unscheduledRows').innerHTML = issues.filter((issue) => issue.state !== 'done' && !issue.taskScheduledAt).map((issue) => `<div class="calendar-agenda-row"><time class="${issue.urgency === 'urgent' ? 'calendar-overdue' : ''}">${issue.urgency === 'urgent' ? 'Urgent' : 'Open'}</time><div><strong>${escape(issue.propertyCode)} · ${escape(issue.problem)}</strong><small>${escape(issue.workerHandle ? '@' + issue.workerHandle : 'Worker needed')} · ${issue.state === 'progress' ? 'In progress' : 'Awaiting action'}</small></div><button class="mini-btn" data-task="${escape(issue.id)}">Schedule task</button></div>`).join('') || '<div class="calendar-empty">Every open task has a work appointment.</div>';
  }
  $('calendarPrev').onclick = () => { month = new Date(month.getFullYear(), month.getMonth() - 1, 1); render(); };
  $('calendarNext').onclick = () => { month = new Date(month.getFullYear(), month.getMonth() + 1, 1); render(); };
  $('calendarToday').onclick = () => { const today = new Date(); month = new Date(today.getFullYear(), today.getMonth(), 1); selectedDay = dayKey(today); render(); };
  $('calendarGrid').onclick = (event) => { const button = event.target.closest('[data-calendar-day]'); if (!button) return; selectedDay = button.dataset.calendarDay; const date = new Date(`${selectedDay}T12:00:00`); if (date.getMonth() !== month.getMonth() || date.getFullYear() !== month.getFullYear()) month = new Date(date.getFullYear(), date.getMonth(), 1); render(); };
  window.PoppyCalendar = { renderIssues(nextIssues) { issues = nextIssues; render(); } };
})();
