import { QueueClient } from '@vercel/queue';

export const queue = new QueueClient({ region: 'iad1', deploymentId: null });
export async function scheduleNextMinute() {
  const now = Date.now();
  const minute = Math.floor(now / 60_000) + 1;
  await queue.send('poppy-case-followups', { minute }, {
    idempotencyKey: 'poppy-minute-' + minute,
    delaySeconds: Math.ceil((minute * 60_000 - now) / 1000),
    retentionSeconds: 600
  });
}
