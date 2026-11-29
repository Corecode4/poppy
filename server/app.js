import express from 'express';
import helmet from 'helmet';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAuth } from './auth.js';
import { createCalls } from './calls.js';
import { createAutomation } from './automation.js';
import { createPush } from './push.js';
import { createPoppyOps } from './poppy-ops.js';
import { createPoppyPublic } from './poppy-public.js';
import { createNativeWorkers } from './native-workers.js';
import { createNativePush } from './native-push.js';
import { finalizeWav } from './gradium-wav.js';

const root = resolve(process.cwd());
export async function createApp(env = process.env, { serverless = false, openDatabase } = {}) {
if (!openDatabase) throw new Error('Poppy database adapter is missing.');
if (env.NODE_ENV === 'production' && (!env.POPPY_OFFICE_EMAIL || !env.POPPY_SETUP_TOKEN || !env.PUSH_PUBLIC_KEY || !env.PUSH_PRIVATE_KEY || !env.GRADIUM_API_KEY)) throw new Error('Poppy production credentials are incomplete.');
if (env.NODE_ENV === 'production' && serverless && (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN)) throw new Error('Poppy hosted database credentials are incomplete.');
if (!serverless) mkdirSync(resolve(root, 'data'), { recursive: true });
const db = openDatabase(env);
const app = express();
app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '6mb' }));

const auth = await createAuth(db, env);
const hooks = {};
const ops = await createPoppyOps(db, auth, env, hooks);
const nativeWorkers = await createNativeWorkers(db, auth, env, hooks);
const apiBase = String(env.GRADIUM_API_BASE || 'https://api.gradium.ai/api').replace(/\/+$/, '');
const key = String(env.GRADIUM_API_KEY || '').trim();
const gradium = {
  enabled: Boolean(key),
  async synthesizeWav({ text }) {
    const response = await fetch(`${apiBase}/speech/tts`, {
      method: 'POST', headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice_id: env.GRADIUM_VOICE_ID || 'Bla6SbVMczYnOhfK', model_name: 'default', output_format: 'wav', only_audio: true }),
      signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) throw Object.assign(new Error('Voice reply is unavailable.'), { status: 502 });
    const wav = Buffer.from(await response.arrayBuffer());
    try { return { buffer: finalizeWav(wav), contentType: 'audio/wav' }; }
    catch { throw Object.assign(new Error('Voice reply is unavailable.'), { status: 502 }); }
  },
  async transcribeAudioBuffer({ audioBase64, language = 'en' }) {
    const audio = Buffer.from(audioBase64, 'base64');
    if (!audio.length || audio.length > 4 * 1024 * 1024) throw Object.assign(new Error('Recording is empty or too large.'), { status: 400 });
    const url = new URL(`${apiBase}/speech/asr`);
    url.searchParams.set('model', 'default'); url.searchParams.set('input_format', 'wav');
    if (language !== 'auto') url.searchParams.set('json_config', JSON.stringify({ language }));
    const response = await fetch(url, { method: 'POST', headers: { 'x-api-key': key, 'Content-Type': 'audio/wav' }, body: audio, signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw Object.assign(new Error('Voice transcription is unavailable.'), { status: 502 });
    const parts = [];
    for (const line of (await response.text()).split(/\r?\n/)) {
      try { const message = JSON.parse(line); if (message.type === 'text' && message.text) parts.push(message.text.trim()); }
      catch { /* Ignore non-JSON streaming lines. */ }
    }
    return { text: parts.join(' ').trim() };
  }
};

const push = await createPush(db, auth, env);
const nativePush = await createNativePush(db, auth, env);
const publicAgent = await createPoppyPublic(db, gradium, env, hooks, {
  async notifyMessage(handle, issueId) {
    return await nativePush.account(handle) ? nativePush.notifyMessage(handle, issueId) : push.notifyMessage(handle, issueId);
  }
});
const calls = await createCalls(db, auth, {
  async hasSubscription(handle) {
    const native = await nativePush.account(handle);
    return native ? nativePush.enabled && Boolean(native.device_token) : push.hasSubscription(handle);
  },
  async send(handle, call) {
    return await nativePush.account(handle) ? nativePush.send(handle,call) : push.send(handle,call);
  }
}, { timezone: env.POPPY_PROPERTY_TZ });
const automation = await createAutomation(db, calls, { intervalMs: serverless ? 0 : 10000, timezone: env.POPPY_PROPERTY_TZ });
calls.setAutomation(automation);
Object.assign(hooks, { enqueue: automation.enqueue, jobs: automation.jobs, guestFeedback: automation.guestFeedback });

app.use('/api/auth', auth.router);
app.use('/api', push.router);
app.use('/api', calls.router);
app.get('/api/health', async (_req, res, next) => {
  try { await db.prepare('SELECT 1 AS ok').get(); res.json({ ok: true }); }
  catch (error) { next(error); }
});
app.get('/api/status', (_req, res) => res.json({ gradium: { enabled: gradium.enabled } }));
app.get('/api/platform/readiness', auth.requireUser, (req, res) => {
  const officeEmail = String(env.POPPY_OFFICE_EMAIL || '').trim().toLowerCase();
  if (!officeEmail || req.user.email !== officeEmail) {
    return res.status(403).json({ error: 'Office access required.' });
  }
  return res.set('Cache-Control', 'no-store').json(foundation.getReadinessReport());
});
app.use('/api/native-workers', nativeWorkers);
app.use('/api/native-workers', nativePush.router);
app.use('/api/poppy', ops);
app.use('/api/poppy-public', publicAgent);
app.get('/', (_req, res) => res.sendFile(resolve(root, 'public/poppy-app.html')));
app.get('/poppy-staff.html', (_req, res) => res.sendFile(resolve(root, 'public/poppy-staff.html')));
app.get('/poppy.html', auth.requireUser, (req, res) => {
  if (!env.POPPY_OFFICE_EMAIL || req.user.email !== env.POPPY_OFFICE_EMAIL.trim().toLowerCase()) return res.status(403).send('Office access is limited to the configured account.');
  res.sendFile(resolve(root, 'public/poppy.html'));
});
app.use(express.static(resolve(root, 'public'), { index: false }));
app.use((error, _req, res, _next) => {
  console.error('Poppy request failed:', error.message);
  res.status(error.status || 500).json({ error: error.status ? error.message : 'Poppy could not complete this request.' });
});

return { app, automation, db, foundation };
}
