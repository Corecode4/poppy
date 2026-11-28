import { createApp } from '../../server/app.js';

export default async () => {
  const { automation, db } = await createApp(process.env, { serverless: true });
  try { await automation.tick(); }
  finally { automation.stop(); db.close(); }
};

export const config = { schedule: '* * * * *' };
