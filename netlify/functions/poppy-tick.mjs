import { createApp } from '../../server/app.js';
import { openRemoteDatabase } from '../../server/database-remote.js';

export default async () => {
  const { automation, db } = await createApp(process.env, { serverless: true, openDatabase: openRemoteDatabase });
  try { await automation.tick(); }
  finally { automation.stop(); db.close(); }
};

export const config = { schedule: '* * * * *', nodeBundler: 'esbuild', includedFiles: ['!data/**', '!.env', '!.env.*', '!poppy-private-archive/**', '!test-results/**'] };
