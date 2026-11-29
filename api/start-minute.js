import { timingSafeEqual } from 'node:crypto';
import { scheduleNextMinute } from '../server/minute-queue.js';
export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  const expected = Buffer.from('Bearer ' + (secret || ''));
  const actual = Buffer.from(req.headers.authorization || '');
  res.setHeader('Cache-Control', 'no-store');
  if (!secret || actual.length !== expected.length || !timingSafeEqual(actual, expected)) return res.status(403).end();
  await scheduleNextMinute();
  return res.status(204).end();
}
