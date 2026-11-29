import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/database.js';
import { createPgliteExecutor, applyMigrations, seedDualOrganizationFixtures } from '../src/db/index.ts';
import { startAudioGatewayServer } from '../src/audio-gateway/server.ts';
import { createVoiceTurnHandler } from '../src/voice/agent-turn.ts';
import { createGatewayLifecycle } from '../src/voice/gateway-lifecycle.ts';

// Isolate the demo stores and bind both listeners to the laptop.
const host = '127.0.0.1';
const port = Number(process.env.POPPY_PILOT_PORT || 3180);
const gatewayPort = Number(process.env.POPPY_PILOT_AUDIO_PORT || 3181);
const dir = resolve('data', 'local-pilot-' + port);
await mkdir(dir, { recursive: true });
const pg = createPgliteExecutor(new PGlite(resolve(dir, 'postgres')));
await applyMigrations(pg, { targetEnv: 'local' });
if (!(await pg.query('SELECT 1 FROM public.organizations LIMIT 1')).rows.length) await seedDualOrganizationFixtures(pg);
const signingSecret = randomBytes(32).toString('base64url');
const env = {
  APP_ENV: 'local', NODE_ENV: 'development', ORIGIN: `http://localhost:${port}`,
  DB_PATH: resolve(dir, 'sessions.sqlite'), POPPY_OFFICE_EMAIL: 'manager@alpenblick.test',
  FEATURE_DEMO_FIXTURES: 'true', FEATURE_CUSTOMER_ACCESS: 'false', FEATURE_FINANCE_MODULE: 'false',
  INNGEST_BASE_URL:'http://127.0.0.1:8288', INNGEST_PROVIDER_MODE:'live', FEATURE_INNGEST_WORKFLOWS:'true',
  VOICE_GATEWAY_SIGNING_SECRET: signingSecret, AUDIO_GATEWAY_URL: `ws://${host}:${gatewayPort}/ws/voice`,
  AUDIO_GATEWAY_TRANSPORT: 'websocket_gateway', AUDIO_GATEWAY_HOST_RUNTIME: 'local_node',
  FEATURE_GRADIUM_REALTIME_GATEWAY: 'true', GRADIUM_API_KEY: process.env.GRADIUM_API_KEY || ''
};
const { app, foundation, db, automation, realtimeHub } = await createApp(env, { openDatabase, postgresExecutor: pg });
const profiles = await pg.query(`SELECT DISTINCT p.id,p.email,p.username FROM public.profiles p
  JOIN public.memberships m ON m.user_id=p.id JOIN public.organizations o ON m.organization_id=o.id WHERE o.is_demo`);
for (const profile of profiles.rows) {
  await db.prepare('INSERT OR IGNORE INTO users(id,email,handle) VALUES(?,?,?)')
    .run(profile.id, profile.email, profile.username);
}
const gateway = await startAudioGatewayServer({
  signingSecret, gradium: foundation.adapters.gradium,
  ...createGatewayLifecycle(pg), onTurnTranscript: createVoiceTurnHandler(pg, foundation)
}, { host, port: gatewayPort });
const server = createServer((req, res) => {
  if (![`${host}:${port}`, `localhost:${port}`].includes(req.headers.host)) {
    res.writeHead(403).end();
    return;
  }
  app(req, res);
});
server.listen(port, host, () => console.log(`Poppy local pilot: ${env.ORIGIN}/portal/manager`));
async function close() {
  automation.stop();
  realtimeHub.closeAll();
  await new Promise(done => server.close(done));
  await gateway.close();
  db.close();
  await pg.close();
}
process.once('SIGINT', close);
process.once('SIGTERM', close);
