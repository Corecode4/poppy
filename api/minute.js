import { queue, scheduleNextMinute } from '../server/minute-queue.js';
import { createApp } from '../server/app.js';
import { openRemoteDatabase } from '../server/database-remote.js';

let runtime;
export default queue.handleNodeCallback(async message => {
  if (!Number.isSafeInteger(message?.minute)) throw new Error('Invalid scheduler message');
  await scheduleNextMinute();
  if (process.env.POPPY_QUEUE_DISPATCH !== 'enabled') {
    console.info('Poppy scheduler rehearsal', message.minute, new Date().toISOString());
    return;
  }
  runtime ??= createApp(process.env, { serverless: true, openDatabase: openRemoteDatabase })
    .catch(error => { runtime = undefined; throw error; });
  const { automation } = await runtime;
  await automation.tick();
});
