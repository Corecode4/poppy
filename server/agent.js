import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from './app.js';
import { openDatabase } from './database.js';

const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());
const { automation, db } = await createApp(process.env, { openDatabase, runAgentTimer: false });
try {
  do {
    try { await automation.tick(); }
    catch (error) {
      if (process.argv.includes('--once')) throw error;
      console.error('Poppy agent could not run this tick:', error.message);
    }
    if (process.argv.includes('--once') || controller.signal.aborted) break;
    await sleep(10000, undefined, { signal: controller.signal });
  } while (!controller.signal.aborted);
} catch (error) {
  if (!controller.signal.aborted || error.name !== 'AbortError') throw error;
} finally {
  db.close();
}
