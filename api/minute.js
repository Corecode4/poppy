import { queue } from '../server/minute-queue.js';

export default queue.handleNodeCallback(async message => {
  if (!Number.isSafeInteger(message?.minute)) throw new Error('Invalid scheduler message');
  if (process.env.POPPY_QUEUE_DISPATCH !== 'enabled') return;
  const origin = 'https://poppy-property-ops.vercel.app';
  const invoke = async (path, method, secret) => {
    if (!secret) throw new Error('Missing scheduler credential');
    const result = await fetch(origin + path, {
      method, headers: { Authorization: 'Bearer ' + secret }, redirect: 'error',
      signal: AbortSignal.timeout(50000)
    });
    if (result.status !== 204) throw new Error(path + ' returned HTTP ' + result.status);
  };
  // Ask the canonical deployment to own the next message, including across promotions.
  await invoke('/api/start-minute', 'GET', process.env.CRON_SECRET);
  await invoke('/api/scheduler/tick', 'POST', process.env.POPPY_SCHEDULER_SECRET);
});
