import { timingSafeEqual } from 'node:crypto';
import { createApp } from './app.js';
import { openRemoteDatabase } from './database-remote.js';

let runtime;
export default async function handler(req, res) {
  const url = new URL(req.url, 'https://poppy.invalid');
  const route = url.pathname;
  const tick = route === '/api/scheduler/tick';
  if (tick) {
    const key = process.env.POPPY_SCHEDULER_SECRET;
    const supplied = Buffer.from(req.headers.authorization || '');
    const expected = Buffer.from('Bearer ' + (key || ''));
    if (req.method !== 'POST' || !key || key.length < 32 ||
        supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return res.status(403).end();
    }
  }
  runtime ??= createApp(process.env, { serverless: true, openDatabase: openRemoteDatabase })
    .catch(error => { runtime = undefined; throw error; });
  const { app, automation } = await runtime;
  if (tick) {
    await automation.tick();
    return res.status(204).end();
  }
  return app(req, res);
}
