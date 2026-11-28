import { Router } from 'express';
import { randomUUID } from 'node:crypto';

export function createCalls(auth) {
  const router = Router();
  const inbox = new Map();
  const online = new Map();
  const calls = new Map();
  let sequence = 0;
  const send = (handle, payload) => {
    const list = inbox.get(handle) || [];
    list.push({ ...payload, cursor: ++sequence });
    inbox.set(handle, list.slice(-100));
  };
  const view = (call, handle) => ({ id: call.id, handle: handle === call.from ? call.to : call.from, direction: handle === call.from ? 'outgoing' : 'incoming', status: call.status, instructions: call.instructions, language: call.language, summary: call.summary || null });
  const announce = (call) => { send(call.from, { type: 'call', call: view(call, call.from) }); send(call.to, { type: 'call', call: view(call, call.to) }); };
  router.get('/events', auth.requireUser, (req, res) => {
    online.set(req.user.handle, Date.now());
    const after = Number(req.query.after) || 0;
    const events = (inbox.get(req.user.handle) || []).filter((event) => event.cursor > after);
    res.json({ cursor: sequence, events });
  });
  router.post('/lookup', auth.requireUser, async (req, res, next) => {
    try {
      const handle = String(req.body?.handle || '').trim().toLowerCase().replace(/^@/, '');
      const user = await auth.one('SELECT handle,allow_ai FROM users WHERE handle=?', handle);
      res.json({ user: user ? { handle: user.handle, allowAI: Boolean(user.allow_ai), online: Date.now() - (online.get(handle) || 0) < 15000 } : null });
    } catch (error) { next(error); }
  });
  router.get('/settings', auth.requireUser, (req, res) => res.json({ allowAI: Boolean(req.user.allow_ai) }));
  router.patch('/settings', auth.requireUser, async (req, res, next) => {
    try { await auth.run('UPDATE users SET allow_ai=? WHERE id=?', req.body?.allowAI ? 1 : 0, req.user.id); res.json({ allowAI: Boolean(req.body?.allowAI) }); }
    catch (error) { next(error); }
  });
  router.post('/signal', auth.requireUser, async (req, res, next) => {
    try {
      const type = String(req.body?.type || '');
      const actor = req.user.handle;
      if (type === 'dial') {
        const to = String(req.body?.handle || '').trim().toLowerCase();
        const recipient = await auth.one('SELECT allow_ai FROM users WHERE handle=?', to);
        if (!recipient?.allow_ai || Date.now() - (online.get(to) || 0) > 15000) return res.status(409).json({ error: 'The worker is unavailable for a Poppy call.' });
        const instructions = String(req.body?.instructions || '').trim();
        if (!instructions || instructions.length > 1000) return res.status(400).json({ error: 'Call summary is required.' });
        const call = { id: randomUUID(), from: actor, to, instructions, language: 'en', status: 'ringing', created: Date.now() };
        calls.set(call.id, call); announce(call); return res.json({ callId: call.id });
      }
      const call = calls.get(String(req.body?.callId || ''));
      if (!call || ![call.from, call.to].includes(actor)) return res.status(404).json({ error: 'Call not found.' });
      if (type === 'accept' && actor === call.to && call.status === 'ringing') call.status = 'accepted';
      else if (type === 'decline' && actor === call.to && call.status === 'ringing') call.status = 'declined';
      else if (type === 'ai-reply' && actor === call.to && call.status === 'accepted') {
        const reply = String(req.body?.reply || '').trim();
        if (!reply || reply.length > 1000) return res.status(400).json({ error: 'Reply is required.' });
        call.summary = reply; call.status = 'completed';
      } else if (type === 'end' && call.status === 'accepted') call.status = 'ended';
      else return res.status(409).json({ error: 'This call action is unavailable.' });
      announce(call); return res.json({ status: call.status });
    } catch (error) { next(error); }
  });
  return router;
}
