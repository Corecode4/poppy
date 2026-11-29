import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { PGlite } from '@electric-sql/pglite';
import { createPlatformFoundation } from '../src/adapters/registry.ts';
import {
  applyMigrations,
  createPgliteExecutor,
  resolveActorMembership,
  seedDualOrganizationFixtures,
  SYNTHETIC_SEED_IDS
} from '../src/db/index.ts';
import {
  listOrganizationDirectory,
  authorizeCallTarget,
  createVoiceCallSession,
  transitionVoiceCallSession,
  setCallRecordingOptIn,
  linkTranscriptSegmentToComplaint,
  restoreCallSessionsForActor
} from '../src/voice/index.ts';
import {
  signVoiceGatewayTicket,
  verifyVoiceGatewayTicket,
  startAudioGatewayServer
} from '../src/audio-gateway/index.ts';
import { PoppyVoiceCallController } from '../public/poppy-voice-client.js';

async function setupVoiceDb() {
  const executor = createPgliteExecutor(new PGlite());
  await applyMigrations(executor, { targetEnv: 'local' });
  await seedDualOrganizationFixtures(executor);
  return executor;
}

function createMessageQueue(ws) {
  const queue = [];
  const waiters = [];
  ws.on('message', (data) => {
    const parsed = JSON.parse(String(data));
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else queue.push(parsed);
  });
  return {
    next(predicate = () => true, timeoutMs = 4000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for WS message')), timeoutMs);
        const check = () => {
          while (queue.length > 0) {
            const item = queue.shift();
            if (predicate(item)) {
              clearTimeout(timer);
              resolve(item);
              return;
            }
          }
          waiters.push((item) => {
            if (predicate(item)) {
              clearTimeout(timer);
              resolve(item);
            } else {
              check();
            }
          });
        };
        check();
      });
    }
  };
}

test('organization-scoped username directory prevents cross-org dialing and unwanted calls without PSTN', async () => {
  const executor = await setupVoiceDb();
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  try {
    const alphaTenant = await resolveActorMembership(executor, a.tenant1UserId, a.id);
    const alphaManager = await resolveActorMembership(executor, a.managerUserId, a.id);
    assert.ok(alphaTenant);
    assert.ok(alphaManager);

    // Directory for Org Alpha tenant contains @poppy_ai and Org Alpha manager ONLY (zero Org Beta users)
    const tenantDir = await listOrganizationDirectory(executor, alphaTenant);
    assert.equal(tenantDir[0].username, 'poppy_ai');
    assert.equal(tenantDir.some((e) => e.username.startsWith('beta_')), false);

    // Tenant CAN call @poppy_ai
    const aiTarget = await authorizeCallTarget(executor, alphaTenant, '@poppy_ai');
    assert.equal(aiTarget.allowed, true);
    assert.equal(aiTarget.calleeType, 'ai_agent');

    // Cross-organization username dialing denied
    const crossOrg = await authorizeCallTarget(executor, alphaManager, '@beta_plumber');
    assert.equal(crossOrg.allowed, false);
    assert.equal(crossOrg.reasonCode, 'TARGET_NOT_IN_ORGANIZATION');

    // Tenant calling contractor directly blocked (unwanted call prevention)
    const unwantedRole = await authorizeCallTarget(executor, alphaTenant, '@alpha_plumber');
    assert.equal(unwantedRole.allowed, false);
    assert.equal(unwantedRole.reasonCode, 'UNWANTED_CALL_ROLE_BLOCKED');

    // Manager calling opted-out user (alpha_manager allow_ai_calls=false, or self-call) denied
    const selfCall = await authorizeCallTarget(executor, alphaManager, '@alpha_manager');
    assert.equal(selfCall.allowed, false);
    assert.equal(selfCall.reasonCode, 'SELF_CALL_DENIED');

    // Manager calling opted-in org contractor allowed
    const managerToContractor = await authorizeCallTarget(executor, alphaManager, '@alpha_plumber');
    assert.equal(managerToContractor.allowed, true);
    assert.equal(managerToContractor.calleeType, 'platform_user');
  } finally {
    await executor.close();
  }
});

test('call session persistence survives refresh, separates recording opt-in, and links transcripts idempotently', async () => {
  const executor = await setupVoiceDb();
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  const b = SYNTHETIC_SEED_IDS.orgBeta;
  try {
    const tenant = await resolveActorMembership(executor, a.tenant1UserId, a.id);
    assert.ok(tenant);

    const created = await createVoiceCallSession(executor, tenant, {
      targetUsername: 'poppy_ai',
      language: 'de',
      complaintId: a.complaint1Id
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;

    // AI disclosure recorded; recording_opt_in defaults to false
    assert.ok(created.session.ai_disclosure_shown_at);
    assert.equal(created.session.recording_opt_in, false);
    assert.equal(created.session.audio_storage_path, null);
    assert.match(created.aiDisclosure, /KI-Hinweis/);

    // Transition connecting -> active (idempotent)
    const active = await transitionVoiceCallSession(executor, tenant, {
      callSessionId: created.session.id,
      expectedVersion: 1,
      toStatus: 'active',
      reason: 'Gateway connected',
      idempotencyKey: 'tx-active-1',
      correlationId: 'corr-voice-1'
    });
    assert.equal(active.session.status, 'active');
    assert.equal(active.deduplicated, false);

    const activeDup = await transitionVoiceCallSession(executor, tenant, {
      callSessionId: created.session.id,
      expectedVersion: 1,
      toStatus: 'active',
      reason: 'Gateway connected',
      idempotencyKey: 'tx-active-1',
      correlationId: 'corr-voice-1'
    });
    assert.equal(activeDup.deduplicated, true);

    // Separate explicit recording opt-in toggle
    const optedIn = await setCallRecordingOptIn(executor, tenant, created.session.id, true, 'corr-rec-1');
    assert.equal(optedIn.recording_opt_in, true);
    assert.ok(optedIn.audio_retention_expires_at);

    // Link authorized transcript segment to complaint ID (idempotent on duplicate turnId)
    const linked1 = await linkTranscriptSegmentToComplaint(executor, tenant, {
      callSessionId: created.session.id,
      complaintId: a.complaint1Id,
      transcriptSegment: 'Der Wasserhahn im Bad tropft stärker.',
      turnId: 'turn-de-1',
      estimatedCreditsDelta: 42,
      correlationId: 'corr-link-1'
    });
    assert.equal(linked1.deduplicated, false);
    const linkedDup = await linkTranscriptSegmentToComplaint(executor, tenant, {
      callSessionId: created.session.id,
      complaintId: a.complaint1Id,
      transcriptSegment: 'Der Wasserhahn im Bad tropft stärker.',
      turnId: 'turn-de-1',
      estimatedCreditsDelta: 42,
      correlationId: 'corr-link-1'
    });
    assert.equal(linkedDup.deduplicated, true);
    assert.equal(Number(linkedDup.session.gradium_credits_estimated), 42);

    // Simulated page refresh: committed call state survives intact for caller, denied for Org Beta!
    const restored = await restoreCallSessionsForActor(executor, a.tenant1UserId);
    assert.equal(restored.length, 1);
    assert.equal(restored[0].id, created.session.id);
    assert.equal(restored[0].status, 'active');
    assert.equal(restored[0].complaint_id, a.complaint1Id);
    assert.match(restored[0].transcript_summary, /Wasserhahn/);

    const betaRestored = await restoreCallSessionsForActor(executor, b.managerUserId, created.session.id);
    assert.equal(betaRestored.length, 0);
  } finally {
    await executor.close();
  }
});

test('Audio Gateway authenticates tickets, prevents interrupted-speech duplicate actions, handles outages & DE/EN turns', async () => {
  const signingSecret = 'synthetic-audio-gateway-secret-2026-xyz';
  const a = SYNTHETIC_SEED_IDS.orgAlpha;

  // 1. Signed ticket verification + expiry check
  const expired = signVoiceGatewayTicket(
    {
      sessionId: '11111111-1111-4111-8111-bbbbbbbbbbbb',
      organizationId: a.id,
      userId: a.tenant1UserId,
      username: 'alpha_tenant1',
      role: 'tenant',
      calleeType: 'ai_agent',
      calleeUserId: null,
      language: 'de'
    },
    signingSecret,
    15
  );
  assert.ok(verifyVoiceGatewayTicket(expired.ticket, signingSecret));
  assert.equal(verifyVoiceGatewayTicket(expired.ticket, signingSecret, Date.now() + 60_000), null);
  assert.equal(verifyVoiceGatewayTicket('forged.ticket', signingSecret), null);

  let sttDelayMs = 0;
  let forceSttOutage = false;
  const handledTurns = [];

  const mockGradium = {
    enabled: true,
    getHealth: () => ({
      provider: 'gradium-voice',
      plane: 'realtime_audio',
      status: 'mock',
      ready: true,
      commercialVerified: false,
      summary: 'mock',
      blockers: []
    }),
    estimateTtsCredits: (text) => text.length,
    estimateSttCredits: (sec) => Math.ceil(sec) * 3,
    async transcribeAudioBuffer({ language }) {
      if (sttDelayMs > 0) await new Promise((r) => setTimeout(r, sttDelayMs));
      if (forceSttOutage) throw Object.assign(new Error('Provider 503 outage'), { status: 503 });
      return {
        text: language === 'de' ? 'Die Heizung bleibt kalt.' : 'The radiator stays cold.'
      };
    },
    async synthesizeWav({ text }) {
      return {
        buffer: Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1'),
        contentType: 'audio/wav',
        estimatedCredits: text.length
      };
    }
  };

  const gateway = await startAudioGatewayServer({
    signingSecret,
    gradium: mockGradium,
    async onTurnTranscript({ turnId, text, language, viaFallbackText }) {
      handledTurns.push({ turnId, text, language, viaFallbackText });
      return {
        replyText:
          language === 'de'
            ? 'Meldung erfasst unter P-ALP001.'
            : 'Report saved under P-ALP001.',
        complaintId: a.complaint1Id,
        referenceCode: 'P-ALP001'
      };
    }
  });

  try {
    // Unauthenticated upgrade rejected with 401
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const bad = new WebSocket(`${gateway.wsUrl}?ticket=invalid`);
          bad.on('open', () => resolve('unexpected'));
          bad.on('error', reject);
        })
    );

    const validTicket = signVoiceGatewayTicket(
      {
        sessionId: '11111111-1111-4111-8111-cccccccccccc',
        organizationId: a.id,
        userId: a.tenant1UserId,
        username: 'alpha_tenant1',
        role: 'tenant',
        calleeType: 'ai_agent',
        calleeUserId: null,
        language: 'de'
      },
      signingSecret
    );

    const ws = new WebSocket(`${gateway.wsUrl}?ticket=${encodeURIComponent(validTicket.ticket)}`);
    const mq = createMessageQueue(ws);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    const disclosure = await mq.next((m) => m.type === 'ai.disclosure');
    assert.equal(disclosure.recordingOptIn, false);
    assert.match(disclosure.message, /KI-Hinweis/);

    // 1. German turn executes once, returns WAV audio + telemetry; duplicate turnId deduplicated
    const sampleWavB64 = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1').toString('base64');
    ws.send(JSON.stringify({ type: 'audio.commit', turnId: 'turn-1', audioBase64: sampleWavB64, durationSeconds: 2 }));
    const replyDe = await mq.next((m) => m.type === 'assistant.reply');
    assert.equal(replyDe.language, 'de');
    assert.equal(replyDe.complaintId, a.complaint1Id);
    assert.ok(replyDe.audioWavBase64);
    const metricsDe = await mq.next((m) => m.type === 'telemetry.metrics');
    assert.ok(metricsDe.totalSessionEstimatedCredits > 0);

    // Duplicate commit with SAME turnId must NOT duplicate handler action
    ws.send(JSON.stringify({ type: 'audio.commit', turnId: 'turn-1', audioBase64: sampleWavB64, durationSeconds: 2 }));
    const dedup = await mq.next((m) => m.type === 'turn.deduplicated');
    assert.equal(dedup.turnId, 'turn-1');
    assert.equal(handledTurns.length, 1);

    // 2. Switch language to English and verify EN turn
    ws.send(JSON.stringify({ type: 'language.select', language: 'en' }));
    const langUpdated = await mq.next((m) => m.type === 'language.updated');
    assert.equal(langUpdated.language, 'en');

    // 3. Interrupted speech mid-STT must NOT invoke handler or duplicate actions
    sttDelayMs = 150;
    ws.send(JSON.stringify({ type: 'audio.commit', turnId: 'turn-interrupted', audioBase64: sampleWavB64, durationSeconds: 2 }));
    await new Promise((r) => setTimeout(r, 30));
    ws.send(JSON.stringify({ type: 'turn.interrupt' }));
    const interrupted = await mq.next((m) => m.type === 'turn.interrupted');
    assert.equal(interrupted.epoch, 2);
    const discarded = await mq.next((m) => m.type === 'turn.discarded');
    assert.equal(discarded.turnId, 'turn-interrupted');
    assert.equal(handledTurns.length, 1);
    sttDelayMs = 0;

    // 4. Gradium outage degrades smoothly to text fallback WITHOUT losing confirmed complaint ID
    forceSttOutage = true;
    ws.send(JSON.stringify({ type: 'audio.commit', turnId: 'turn-outage', audioBase64: sampleWavB64, durationSeconds: 2 }));
    const fallback = await mq.next((m) => m.type === 'fallback.text_only');
    assert.deepEqual(fallback.confirmedComplaintIds, [a.complaint1Id]);

    // Text fallback still works seamlessly after outage!
    ws.send(JSON.stringify({ type: 'text.fallback', turnId: 'turn-text-after-outage', text: 'Please come tomorrow morning.' }));
    const textReply = await mq.next((m) => m.type === 'assistant.reply');
    assert.equal(textReply.turnId, 'turn-text-after-outage');
    assert.equal(handledTurns.length, 2);
    assert.equal(handledTurns[1].viaFallbackText, true);

    ws.send(JSON.stringify({ type: 'session.end' }));
    await mq.next((m) => m.type === 'call.state' && m.status === 'completed');
  } finally {
    await gateway.close();
  }
});

test('browser voice controller handles microphone-denied and disconnect cleanly with text fallback', async () => {
  const events = [];
  const controller = new PoppyVoiceCallController({
    language: 'en',
    getUserMedia: async () => {
      throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    },
    onEvent: (ev) => events.push(ev)
  });

  // Microphone denied gracefully switches to text fallback
  const perm = await controller.requestMicrophonePermission();
  assert.equal(perm.granted, false);
  assert.equal(perm.fallback, 'text');
  assert.equal(controller.state, 'text_fallback');
  assert.equal(controller.textOnlyFallback, true);
  assert.ok(events.some((e) => e.type === 'mic_denied'));

  // Disconnect transitions cleanly to reconnecting state
  const listeners = new Map();
  const fakeWs = {
    readyState: 1,
    sent: [],
    addEventListener(name, fn) {
      listeners.set(name, fn);
    },
    send(data) {
      this.sent.push(JSON.parse(data));
    },
    close() {}
  };
  controller.socketFactory = () => fakeWs;
  controller.connectGateway({ sessionId: 'sess-1', wsUrl: 'ws://127.0.0.1:3110/ws/voice', ticket: 'abc' });
  listeners.get('open')?.();
  const sentTurnId = controller.sendTextFallback('Sink leaks in kitchen');
  assert.ok(sentTurnId);
  assert.equal(fakeWs.sent[0].type, 'text.fallback');

  // Unexpected socket drop triggers reconnecting state without throwing
  listeners.get('close')?.({ code: 1006 });
  assert.equal(controller.state, 'reconnecting');
  assert.ok(events.some((e) => e.type === 'disconnected'));

  // Foundation kill switch check confirms Gradium honors voice kill switch
  const foundation = createPlatformFoundation({ APP_ENV: 'local', GRADIUM_PROVIDER_MODE: 'mock', KILL_SWITCH_VOICE: 'true' });
  assert.equal(foundation.adapters.gradium.enabled, false);
});

test('Audio Gateway barge-in during TTS suppresses stale audio while preserving context and serializing follow-up turns', async () => {
  const signingSecret = 'synthetic-audio-gateway-bargein-2026-xyz';
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  const order = [];
  let ttsDelayMs = 140;

  const mockGradium = {
    enabled: true,
    getHealth: () => ({
      provider: 'gradium-voice',
      plane: 'realtime_audio',
      status: 'mock',
      ready: true,
      commercialVerified: false,
      summary: 'mock',
      blockers: []
    }),
    estimateTtsCredits: (text) => text.length,
    estimateSttCredits: (sec) => Math.ceil(sec) * 3,
    async transcribeAudioBuffer({ language }) {
      return { text: language === 'de' ? 'Heizung kalt im Wohnzimmer' : 'Radiator cold in living room' };
    },
    async synthesizeWav({ text }) {
      if (ttsDelayMs > 0) await new Promise((r) => setTimeout(r, ttsDelayMs));
      return {
        buffer: Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1'),
        contentType: 'audio/wav',
        estimatedCredits: text.length
      };
    }
  };

  const gateway = await startAudioGatewayServer({
    signingSecret,
    gradium: mockGradium,
    async onTurnTranscript({ turnId, text }) {
      order.push(`start:${turnId}`);
      await new Promise((r) => setTimeout(r, 30));
      order.push(`end:${turnId}`);
      return {
        replyText: `Processed ${turnId}: ${text}`,
        complaintId: a.complaint1Id,
        referenceCode: 'P-ALP001'
      };
    }
  });

  try {
    const ticket = signVoiceGatewayTicket(
      {
        sessionId: '22222222-2222-4222-8222-dddddddddddd',
        organizationId: a.id,
        userId: a.tenant1UserId,
        username: 'alpha_tenant1',
        role: 'tenant',
        calleeType: 'ai_agent',
        calleeUserId: null,
        language: 'en'
      },
      signingSecret
    );

    const ws = new WebSocket(`${gateway.wsUrl}?ticket=${encodeURIComponent(ticket.ticket)}`);
    const mq = createMessageQueue(ws);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    await mq.next((m) => m.type === 'call.state');

    const wavB64 = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1').toString('base64');
    ws.send(JSON.stringify({ type: 'audio.commit', turnId: 'barge-turn-1', audioBase64: wavB64, durationSeconds: 2 }));
    await mq.next((m) => m.type === 'transcript.final' && m.turnId === 'barge-turn-1');

    // Interrupt while Turn 1 is mid-TTS, then immediately send follow-up Turn 2
    await new Promise((r) => setTimeout(r, 60));
    ttsDelayMs = 0;
    ws.send(JSON.stringify({ type: 'turn.interrupt' }));
    const interrupted = await mq.next((m) => m.type === 'turn.interrupted');
    assert.equal(interrupted.epoch, 2);

    ws.send(JSON.stringify({ type: 'text.fallback', turnId: 'barge-turn-2', text: 'It started yesterday at 7 PM.' }));

    const discarded = await mq.next((m) => m.type === 'turn.discarded' && m.turnId === 'barge-turn-1');
    assert.equal(discarded.reason, 'interrupted_during_tts');
    assert.deepEqual(discarded.confirmedComplaintIds, [a.complaint1Id]);
    assert.match(discarded.replyText, /Processed barge-turn-1/);

    const reply2 = await mq.next((m) => m.type === 'assistant.reply' && m.turnId === 'barge-turn-2');
    assert.equal(reply2.epoch, 2);
    assert.equal(reply2.complaintId, a.complaint1Id);
    assert.match(reply2.text, /yesterday at 7 PM/);

    // Verify strict serialization: Turn 1 finished committing before Turn 2 began!
    assert.deepEqual(order, ['start:barge-turn-1', 'end:barge-turn-1', 'start:barge-turn-2', 'end:barge-turn-2']);

    ws.send(JSON.stringify({ type: 'session.end' }));
    await mq.next((m) => m.type === 'call.state' && m.status === 'completed');
  } finally {
    await gateway.close();
  }
});

test('Audio Gateway live streaming ASR + chunked PCM TTS streams partial transcripts and sub-buffer audio chunks with instant interrupt abort', async () => {
  const signingSecret = 'synthetic-audio-gateway-stream-2026-xyz';
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  let ttsAborted = false;

  const mockStreamGradium = {
    enabled: true,
    getHealth: () => ({
      provider: 'gradium-voice',
      plane: 'realtime_audio',
      status: 'mock',
      ready: true,
      commercialVerified: false,
      summary: 'mock-stream',
      blockers: []
    }),
    estimateTtsCredits: (text) => text.length,
    estimateSttCredits: (sec) => Math.ceil(sec) * 3,
    async synthesizeWav({ text }) {
      return { buffer: Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1'), contentType: 'audio/wav', estimatedCredits: text.length };
    },
    async transcribeAudioBuffer() {
      return { text: 'fallback' };
    },
    openLiveAsrStream({ onPartialText }) {
      const receivedChunks = [];
      return {
        sendPcm24kBase64(chunk) {
          receivedChunks.push(chunk);
          if (receivedChunks.length === 1) onPartialText?.('The kitchen');
          if (receivedChunks.length === 2) onPartialText?.('The kitchen sink leaks');
        },
        async finish() {
          return { text: 'The kitchen sink leaks' };
        },
        abort() {}
      };
    },
    async synthesizePcmStream({ text, abortSignal, onChunk }) {
      const chunk = Buffer.alloc(1920 * 2, 1);
      onChunk(chunk, 24000);
      await new Promise((r) => setTimeout(r, 30));
      if (abortSignal?.aborted) {
        ttsAborted = true;
        return { sampleRate: 24000, estimatedCredits: text.length, firstChunkMs: 5 };
      }
      onChunk(chunk, 24000);
      return { sampleRate: 24000, estimatedCredits: text.length, firstChunkMs: 5 };
    }
  };

  const gateway = await startAudioGatewayServer({
    signingSecret,
    gradium: mockStreamGradium,
    async onTurnTranscript({ text }) {
      return {
        replyText: `Logged: ${text}`,
        complaintId: a.complaint1Id,
        referenceCode: 'P-ALP001'
      };
    }
  });

  try {
    const ticket = signVoiceGatewayTicket(
      {
        sessionId: '33333333-3333-4333-8333-eeeeeeeeeeee',
        organizationId: a.id,
        userId: a.tenant1UserId,
        username: 'alpha_tenant1',
        role: 'tenant',
        calleeType: 'ai_agent',
        calleeUserId: null,
        language: 'en'
      },
      signingSecret
    );
    const ws = new WebSocket(`${gateway.wsUrl}?ticket=${encodeURIComponent(ticket.ticket)}`);
    const mq = createMessageQueue(ws);
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    await mq.next((m) => m.type === 'call.state');

    // Enable low-latency PCM streaming
    ws.send(JSON.stringify({ type: 'client.capabilities', streamPcm: true }));
    const ack = await mq.next((m) => m.type === 'capabilities.ack');
    assert.equal(ack.streamPcm, true);

    // Stream live audio chunks and receive live partial transcripts
    ws.send(JSON.stringify({ type: 'audio.stream.start', turnId: 'stream-1', language: 'en' }));
    const pcmChunkB64 = Buffer.alloc(3840, 2).toString('base64');
    ws.send(JSON.stringify({ type: 'audio.chunk', audioBase64: pcmChunkB64 }));
    const p1 = await mq.next((m) => m.type === 'transcript.partial' && m.text === 'The kitchen');
    assert.equal(p1.turnId, 'stream-1');
    ws.send(JSON.stringify({ type: 'audio.chunk', audioBase64: pcmChunkB64 }));
    await mq.next((m) => m.type === 'transcript.partial' && m.text === 'The kitchen sink leaks');
    ws.send(JSON.stringify({ type: 'audio.stream.end', turnId: 'stream-1', durationSeconds: 1.5 }));

    const reply = await mq.next((m) => m.type === 'assistant.reply' && m.turnId === 'stream-1');
    assert.equal(reply.audioStreaming, true);
    assert.equal(reply.audioWavBase64, null);
    assert.match(reply.text, /The kitchen sink leaks/);

    const audioChunk = await mq.next((m) => m.type === 'assistant.audio.chunk' && m.turnId === 'stream-1');
    assert.equal(audioChunk.sampleRate, 24000);
    assert.ok(audioChunk.pcm16Base64.length > 0);
    await mq.next((m) => m.type === 'assistant.audio.end' && m.turnId === 'stream-1');

    // Verify barge-in aborts streaming TTS upstream immediately
    ws.send(JSON.stringify({ type: 'audio.stream.start', turnId: 'stream-2', language: 'en' }));
    ws.send(JSON.stringify({ type: 'audio.chunk', audioBase64: pcmChunkB64 }));
    ws.send(JSON.stringify({ type: 'audio.stream.end', turnId: 'stream-2', durationSeconds: 1 }));
    await mq.next((m) => m.type === 'assistant.audio.chunk' && m.turnId === 'stream-2');
    ws.send(JSON.stringify({ type: 'turn.interrupt' }));
    await mq.next((m) => m.type === 'turn.interrupted');
    await mq.next((m) => m.type === 'turn.discarded' && m.turnId === 'stream-2');
    assert.equal(ttsAborted, true);

    ws.send(JSON.stringify({ type: 'session.end' }));
    await mq.next((m) => m.type === 'call.state' && m.status === 'completed');
  } finally {
    await gateway.close();
  }
});
