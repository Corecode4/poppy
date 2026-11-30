import { queue, scheduleNextMinute } from '../server/minute-queue.js';

export default queue.handleNodeCallback(async message => {
  if (!Number.isSafeInteger(message?.minute)) throw new Error('Invalid scheduler message');
  if (process.env.POPPY_QUEUE_DISPATCH !== 'enabled') return;
  await scheduleNextMinute();
  const origin = new URL(process.env.ORIGIN);
  if (origin.origin !== 'https://poppy-property-ops.vercel.app') throw new Error('Invalid production scheduler origin');
  const secret = process.env.POPPY_SCHEDULER_SECRET;
  if (!secret) throw new Error('Missing scheduler credential');
  const result = await fetch(new URL('/api/scheduler/tick', origin), {
    method: 'POST', headers: { Authorization: 'Bearer ' + secret }, redirect: 'error',
    signal: AbortSignal.timeout(50000)
  });
  if (result.status !== 204) throw new Error('Production scheduler returned HTTP ' + result.status);
});

