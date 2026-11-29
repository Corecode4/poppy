self.addEventListener('push', (event) => {
  let payload = {};
  try { payload = event.data?.json() || {}; } catch { /* Show a generic alert. */ }
  if (payload.type === 'worker-update') {
    event.waitUntil(self.registration.showNotification('Poppy Worker update', {
      body: 'Ticket progress and phone call notification settings are ready. Open Poppy to update.',
      icon: '/poppy-icon-192.png', tag: 'poppy-worker-update', data: {url:'/worker'}
    }));
    return;
  }
  if (payload.type === 'message' && /^[a-f0-9-]{36}$/.test(payload.issueId || '')) {
    event.waitUntil(self.registration.showNotification('New Poppy worker message', {
      body: 'A guest left an update for your assigned property task. Open Poppy to read it.',
      icon: '/poppy-icon-192.png', badge: '/poppy-icon-192.png',
      tag: `poppy-message-${payload.issueId}`,
      data: { url: '/worker' }
    }));
    return;
  }
  if (payload.type !== 'call' || !/^[a-f0-9-]{36}$/.test(payload.callId || '')) return;
  event.waitUntil(self.registration.showNotification('Incoming Poppy call', {
    body: 'A property task is waiting. Open Poppy to answer.',
    icon: '/poppy-icon-192.png', badge: '/poppy-icon-192.png',
    tag: `poppy-call-${payload.callId}`, requireInteraction: true, renotify: true, vibrate: [180, 120, 180],
    data: { url: `/worker?call=${payload.callId}` }
  }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL('/worker', self.location.origin);
  const callId = new URL(event.notification.data?.url || '/worker', self.location.origin).searchParams.get('call');
  if (/^[a-f0-9-]{36}$/.test(callId || '')) target.searchParams.set('call', callId);
  event.waitUntil((async () => {
    const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find(client => ['/worker', '/worker/', '/poppy-staff.html'].includes(new URL(client.url).pathname));
    if (existing) { await existing.navigate(target.href); return existing.focus(); }
    return clients.openWindow(target.href);
  })());
});
