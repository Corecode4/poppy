#!/usr/bin/env node
/**
 * Standalone Stateful WebSocket Audio Gateway for Poppy (Prompt 04).
 * Designed to run on a persistent Node/container host (Fly.io, Railway, Render, Cloud Run)
 * — NEVER on Vercel serverless functions. Keeps GRADIUM_API_KEY strictly server-side.
 */
import { createPlatformFoundation } from '../src/adapters/registry.ts';
import { startAudioGatewayServer } from '../src/audio-gateway/server.ts';
import { finalizeWav } from '../server/gradium-wav.js';
import { createPgPoolExecutor } from '../src/db/client.ts';
import { createVoiceTurnHandler } from '../src/voice/agent-turn.ts';
import { createGatewayLifecycle } from '../src/voice/gateway-lifecycle.ts';

if (process.env.AUDIO_GATEWAY_HOST_RUNTIME === 'vercel_serverless') {
  console.error('Refusing to start persistent Audio Gateway inside vercel_serverless runtime.');
  process.exit(1);
}

const signingSecret = String(
  process.env.VOICE_GATEWAY_SIGNING_SECRET || process.env.POPPY_SETUP_TOKEN || ''
).trim();
if (signingSecret.length < 16) {
  console.error('BLOCKER: VOICE_GATEWAY_SIGNING_SECRET (>=16 chars) is required to run the Audio Gateway.');
  process.exit(2);
}

const foundation = createPlatformFoundation(process.env, { finalizeWav });
if (!process.env.DATABASE_URL) throw new Error('Configure the Poppy database or run npm run pilot for the local voice agent.');
const pg = createPgPoolExecutor(process.env.DATABASE_URL);
const host = String(process.env.AUDIO_GATEWAY_HOST || '127.0.0.1');
const port = Number(process.env.AUDIO_GATEWAY_PORT || process.env.PORT || 3110);

const gateway = await startAudioGatewayServer(
  {
    signingSecret,
    gradium: foundation.adapters.gradium,
    ...createGatewayLifecycle(pg),
    onTurnTranscript: createVoiceTurnHandler(pg, foundation)
  },
  { host, port }
);

console.log(`Poppy Audio Gateway listening on ${gateway.wsUrl} (health: ${gateway.httpUrl}/health)`);
