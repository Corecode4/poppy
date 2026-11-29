import { createServer, type IncomingMessage, type Server } from 'node:http';
import { performance } from 'node:perf_hooks';
import { WebSocketServer, type WebSocket } from 'ws';
import type { GradiumAdapter, LiveAsrStreamHandle } from '../adapters/types.ts';
import type { SupportedLanguage } from '../db/types.ts';
import { AI_DISCLOSURE_TEXT } from '../voice/call-sessions.ts';
import {
  verifyVoiceGatewayTicket,
  type VoiceGatewaySessionClaims
} from './session-token.ts';

export interface VoiceTurnHandlerResult {
  readonly replyText: string;
  readonly complaintId?: string | null;
  readonly referenceCode?: string | null;
  readonly escalated?: boolean;
}

export interface VoiceGatewayOptions {
  readonly signingSecret: string;
  readonly gradium: GradiumAdapter;
  readonly maxTurnDurationMs?: number;
  readonly maxAudioBytes?: number;
  readonly onSessionOpened?: (session: VoiceGatewaySessionClaims) => Promise<void>;
  readonly onTurnTranscript?: (input: {
    readonly session: VoiceGatewaySessionClaims;
    readonly turnId: string;
    readonly text: string;
    readonly language: SupportedLanguage;
    readonly viaFallbackText: boolean;
  }) => Promise<VoiceTurnHandlerResult>;
  readonly onRecordingOptInChanged?: (
    session: VoiceGatewaySessionClaims,
    enabled: boolean
  ) => Promise<void>;
  readonly onSessionClosed?: (
    session: VoiceGatewaySessionClaims,
    metrics: { readonly totalEstimatedCredits: number; readonly turnsCompleted: number; readonly endedByUser: boolean }
  ) => Promise<void>;
}

interface ClientMessage {
  readonly type:
    | 'client.capabilities'
    | 'language.select'
    | 'recording.opt_in'
    | 'audio.stream.start'
    | 'audio.chunk'
    | 'audio.stream.end'
    | 'audio.commit'
    | 'turn.interrupt'
    | 'turn.cancel'
    | 'text.fallback'
    | 'session.end';
  readonly streamPcm?: boolean;
  readonly language?: SupportedLanguage;
  readonly enabled?: boolean;
  readonly turnId?: string;
  readonly audioBase64?: string;
  readonly inputFormat?: 'wav' | 'pcm';
  readonly durationSeconds?: number;
  readonly text?: string;
}

export interface RunningAudioGateway {
  readonly server: Server;
  readonly wss: WebSocketServer;
  readonly port: number;
  readonly wsUrl: string;
  readonly httpUrl: string;
  close(): Promise<void>;
}

export async function startAudioGatewayServer(
  options: VoiceGatewayOptions,
  listenOptions: { readonly host?: string; readonly port?: number } = {}
): Promise<RunningAudioGateway> {
  const host = listenOptions.host ?? '127.0.0.1';
  const requestedPort = listenOptions.port ?? 0;
  const maxAudioBytes = options.maxAudioBytes ?? 4 * 1024 * 1024;
  const maxTurnDurationMs = options.maxTurnDurationMs ?? 25_000;

  const server = createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'poppy-audio-gateway',
          runtime: 'stateful_node_ws',
          gradiumEnabled: options.gradium.enabled
        })
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: Math.ceil(maxAudioBytes / 3) * 4 + 4096 });

  const activeSockets = new Set<WebSocket>();

  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname !== '/ws/voice') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const ticket = url.searchParams.get('ticket') || '';
      const claims = verifyVoiceGatewayTicket(ticket, options.signingSecret);
      if (!claims) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, claims);
      });
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
    }
  });

  wss.on('connection', (ws: WebSocket, claims: VoiceGatewaySessionClaims) => {
    activeSockets.add(ws);

    const state = {
      language: claims.language,
      recordingOptIn: false,
      streamPcm: false,
      epoch: 1,
      textOnlyFallback: !options.gradium.enabled,
      chunkBytes: 0,
      liveAsr: null as { readonly handle: LiveAsrStreamHandle; readonly turnId: string; readonly epoch: number; readonly startedAt: number } | null,
      activeTtsAbort: null as AbortController | null,
      processedTurnIds: new Set<string>(),
      confirmedComplaintIds: new Set<string>(),
      totalEstimatedCredits: 0,
      turnsCompleted: 0,
      turnChain: Promise.resolve(),
      closed: false
    };

    const send = (payload: Record<string, unknown>) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    };

    const connected = Promise.resolve().then(async () => {
    await options.onSessionOpened?.(claims);
    // Announce the connection after the database has acknowledged it.
    send({
      type: 'ai.disclosure',
      language: state.language,
      message: AI_DISCLOSURE_TEXT[state.language],
      recordingOptIn: false
    });
    send({
      type: 'call.state',
      sessionId: claims.sessionId,
      status: 'active',
      language: state.language,
      transport: state.textOnlyFallback ? 'text_fallback' : 'websocket_audio',
      epoch: state.epoch
    });
    return true;
    }).catch(() => {
      send({ type: 'error', code: 'SESSION_UNAVAILABLE', message: 'This voice session could not connect.' });
      ws.close(1008, 'Session unavailable');
      return false;
    });
    let finishing: Promise<void> | undefined;
    const finish = (endedByUser: boolean) => finishing ??= connected.then(async opened => {
      if (opened) await options.onSessionClosed?.(claims, {
        totalEstimatedCredits: state.totalEstimatedCredits, turnsCompleted: state.turnsCompleted, endedByUser
      });
    });

    const executeFinalTurn = async (params: {
      readonly turnId: string;
      readonly text: string;
      readonly turnEpoch: number;
      readonly sttLatencyMs: number;
      readonly estimatedSttCredits: number;
      readonly viaFallbackText: boolean;
      readonly startedAt: number;
    }) => {
      if (state.epoch !== params.turnEpoch || state.closed) {
        send({
          type: 'turn.discarded',
          turnId: params.turnId,
          epoch: params.turnEpoch,
          reason: 'interrupted',
          confirmedComplaintIds: [...state.confirmedComplaintIds]
        });
        return;
      }

      if (state.processedTurnIds.has(params.turnId)) {
        send({ type: 'turn.deduplicated', turnId: params.turnId });
        return;
      }
      state.processedTurnIds.add(params.turnId);

      send({
        type: 'transcript.final',
        turnId: params.turnId,
        epoch: params.turnEpoch,
        text: params.text,
        language: state.language
      });

      const agentStart = performance.now();
      let turnReply: VoiceTurnHandlerResult = {
        replyText:
          state.language === 'de'
            ? `Verstanden: "${params.text}". Wie kann ich weiterhelfen?`
            : `Understood: "${params.text}". How else can I assist?`
      };
      if (options.onTurnTranscript) {
        try { turnReply = await options.onTurnTranscript({
          session: claims,
          turnId: params.turnId,
          text: params.text,
          language: state.language,
          viaFallbackText: params.viaFallbackText
        }); } catch {
          state.processedTurnIds.delete(params.turnId);
          send({ type: 'error', code: 'TURN_UNAVAILABLE', message: 'Could not confirm that turn. Check the case before retrying.' });
          return;
        }
      }
      const agentLatencyMs = Math.round(performance.now() - agentStart);

      if (turnReply.complaintId) {
        state.confirmedComplaintIds.add(turnReply.complaintId);
      }

      // Discard stale TTS synthesis if interrupted mid-flight (conversation history & complaint record stay safely committed!)
      if (state.epoch !== params.turnEpoch || state.closed) {
        state.totalEstimatedCredits += params.estimatedSttCredits;
        send({
          type: 'turn.discarded',
          turnId: params.turnId,
          epoch: params.turnEpoch,
          reason: 'interrupted_after_handler',
          replyText: turnReply.replyText,
          complaintId: turnReply.complaintId ?? null,
          referenceCode: turnReply.referenceCode ?? null,
          confirmedComplaintIds: [...state.confirmedComplaintIds]
        });
        return;
      }

      let ttsLatencyMs = 0;
      let estimatedTtsCredits = 0;
      let audioWavBase64: string | null = null;
      let streamedAudio = false;

      if (!state.textOnlyFallback && !params.viaFallbackText && options.gradium.enabled) {
        const ttsStart = performance.now();
        if (state.streamPcm && options.gradium.synthesizePcmStream) {
          streamedAudio = true;
          const ttsAbort = new AbortController();
          state.activeTtsAbort = ttsAbort;
          // Emit assistant text immediately BEFORE audio finishes so UI displays and starts streaming audio right away!
          send({
            type: 'assistant.reply',
            turnId: params.turnId,
            epoch: params.turnEpoch,
            text: turnReply.replyText,
            language: state.language,
            complaintId: turnReply.complaintId ?? null,
            referenceCode: turnReply.referenceCode ?? null,
            escalated: Boolean(turnReply.escalated),
            audioWavBase64: null,
            audioStreaming: true
          });
          try {
            const synth = await options.gradium.synthesizePcmStream({
              text: turnReply.replyText.slice(0, 500),
              language: state.language,
              abortSignal: ttsAbort.signal,
              onChunk(chunk, sampleRate) {
                if (state.epoch !== params.turnEpoch || state.closed || ttsAbort.signal.aborted) {
                  ttsAbort.abort();
                  return;
                }
                send({
                  type: 'assistant.audio.chunk',
                  turnId: params.turnId,
                  epoch: params.turnEpoch,
                  sampleRate,
                  pcm16Base64: chunk.toString('base64')
                });
              }
            });
            ttsLatencyMs = synth.firstChunkMs;
            estimatedTtsCredits = synth.estimatedCredits;
            if (state.epoch === params.turnEpoch && !state.closed) {
              send({ type: 'assistant.audio.end', turnId: params.turnId, epoch: params.turnEpoch });
            }
          } catch {
            if (!ttsAbort.signal.aborted && state.epoch === params.turnEpoch && !state.closed) {
              state.textOnlyFallback = true;
              send({
                type: 'fallback.text_only',
                reason: 'gradium_tts_unavailable',
                confirmedComplaintIds: [...state.confirmedComplaintIds],
                message:
                  state.language === 'de'
                    ? 'Sprachausgabe ist vorübergehend nicht erreichbar. Ihre bestätigten Vorgangsdaten bleiben gespeichert — Sie können per Text fortfahren.'
                    : 'Voice playback is temporarily unavailable. Your confirmed complaint information is preserved — continue seamlessly in text.'
              });
            }
          } finally {
            if (state.activeTtsAbort === ttsAbort) state.activeTtsAbort = null;
          }
        } else {
          try {
            const synth = await options.gradium.synthesizeWav({
              text: turnReply.replyText.slice(0, 500),
              language: state.language
            });
            ttsLatencyMs = Math.round(performance.now() - ttsStart);
            estimatedTtsCredits = synth.estimatedCredits;
            if (state.epoch === params.turnEpoch && !state.closed) {
              audioWavBase64 = synth.buffer.toString('base64');
            }
          } catch {
            // Provider outage degrades smoothly to text fallback WITHOUT losing confirmed complaint state!
            state.textOnlyFallback = true;
            send({
              type: 'fallback.text_only',
              reason: 'gradium_tts_unavailable',
              confirmedComplaintIds: [...state.confirmedComplaintIds],
              message:
                state.language === 'de'
                  ? 'Sprachausgabe ist vorübergehend nicht erreichbar. Ihre bestätigten Vorgangsdaten bleiben gespeichert — Sie können per Text fortfahren.'
                  : 'Voice playback is temporarily unavailable. Your confirmed complaint information is preserved — continue seamlessly in text.'
            });
          }
        }
      }

      state.totalEstimatedCredits += params.estimatedSttCredits + estimatedTtsCredits;
      if (state.epoch !== params.turnEpoch || state.closed) {
        send({
          type: 'turn.discarded',
          turnId: params.turnId,
          epoch: params.turnEpoch,
          reason: 'interrupted_during_tts',
          replyText: turnReply.replyText,
          complaintId: turnReply.complaintId ?? null,
          referenceCode: turnReply.referenceCode ?? null,
          confirmedComplaintIds: [...state.confirmedComplaintIds]
        });
        return;
      }

      state.turnsCompleted += 1;
      const endToEndLatencyMs = Math.round(performance.now() - params.startedAt);

      if (!streamedAudio) {
        send({
          type: 'assistant.reply',
          turnId: params.turnId,
          epoch: params.turnEpoch,
          text: turnReply.replyText,
          language: state.language,
          complaintId: turnReply.complaintId ?? null,
          referenceCode: turnReply.referenceCode ?? null,
          escalated: Boolean(turnReply.escalated),
          audioWavBase64
        });
      }

      send({
        type: 'telemetry.metrics',
        turnId: params.turnId,
        sttLatencyMs: params.sttLatencyMs,
        agentLatencyMs,
        ttsLatencyMs,
        endToEndLatencyMs,
        estimatedSttCredits: params.estimatedSttCredits,
        estimatedTtsCredits,
        totalSessionEstimatedCredits: state.totalEstimatedCredits
      });
    };

    // Serialize turns per session so an interrupted turn finishes persisting context/complaint_id
    // before the follow-up turn reads history.
    const handleFinalTurn = (params: {
      readonly turnId: string;
      readonly text: string;
      readonly turnEpoch: number;
      readonly sttLatencyMs: number;
      readonly estimatedSttCredits: number;
      readonly viaFallbackText: boolean;
      readonly startedAt: number;
    }) => {
      const next = state.turnChain.then(() => executeFinalTurn(params), () => executeFinalTurn(params));
      state.turnChain = next;
      return next;
    };

    ws.on('message', async (raw) => {
      if (!await connected || state.closed) return;
      let msg: ClientMessage;
      try {
        msg = JSON.parse(String(raw)) as ClientMessage;
      } catch {
        send({ type: 'error', code: 'INVALID_JSON', message: 'Malformed signaling message.' });
        return;
      }

      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case 'client.capabilities': {
          state.streamPcm = msg.streamPcm === true;
          send({ type: 'capabilities.ack', streamPcm: state.streamPcm });
          break;
        }

        case 'language.select': {
          if (msg.language === 'de' || msg.language === 'en') {
            state.language = msg.language;
            send({
              type: 'language.updated',
              language: state.language,
              aiDisclosure: AI_DISCLOSURE_TEXT[state.language]
            });
          }
          break;
        }

        case 'recording.opt_in': {
          const optIn = msg.enabled === true;
          try { await options.onRecordingOptInChanged?.(claims, optIn); }
          catch { send({ type: 'error', code: 'CONSENT_UNAVAILABLE', message: 'Recording preference could not be saved.' }); return; }
          state.recordingOptIn = optIn;
          send({ type: 'recording.opt_in.updated', enabled: optIn });
          break;
        }

        case 'turn.interrupt':
        case 'turn.cancel': {
          state.epoch += 1;
          state.chunkBytes = 0;
          state.activeTtsAbort?.abort();
          state.activeTtsAbort = null;
          state.liveAsr?.handle.abort();
          state.liveAsr = null;
          send({
            type: 'turn.interrupted',
            epoch: state.epoch,
            action: msg.type,
            confirmedComplaintIds: [...state.confirmedComplaintIds]
          });
          break;
        }

        case 'audio.stream.start': {
          const turnId = String(msg.turnId || '').trim();
          if (!turnId || turnId.length > 160) {
            send({ type: 'error', code: 'INVALID_STREAM', message: 'turnId is required.' });
            return;
          }
          state.liveAsr?.handle.abort();
          state.liveAsr = null;
          state.chunkBytes = 0;
          if (state.textOnlyFallback || !options.gradium.enabled || !options.gradium.openLiveAsrStream) {
            return;
          }
          const streamEpoch = state.epoch;
          const handle = options.gradium.openLiveAsrStream({
            language: msg.language ?? state.language,
            onPartialText(partial) {
              if (state.epoch === streamEpoch && !state.closed) {
                send({ type: 'transcript.partial', turnId, text: partial, epoch: streamEpoch });
              }
            }
          });
          state.liveAsr = { handle, turnId, epoch: streamEpoch, startedAt: performance.now() };
          break;
        }

        case 'audio.chunk': {
          const chunk = String(msg.audioBase64 || '');
          state.chunkBytes += Math.ceil((chunk.length * 3) / 4);
          if (state.chunkBytes > maxAudioBytes) {
            state.chunkBytes = 0;
            state.liveAsr?.handle.abort();
            state.liveAsr = null;
            send({
              type: 'error',
              code: 'AUDIO_TOO_LARGE',
              message: 'Audio utterance exceeded maximum size limit (4 MB).'
            });
            return;
          }
          if (state.liveAsr && state.liveAsr.epoch === state.epoch) {
            state.liveAsr.handle.sendPcm24kBase64(chunk);
          } else {
            send({
              type: 'transcript.partial',
              status: 'receiving_audio',
              bufferedBytes: state.chunkBytes,
              epoch: state.epoch
            });
          }
          break;
        }

        case 'audio.stream.end': {
          const active = state.liveAsr;
          state.liveAsr = null;
          state.chunkBytes = 0;
          if (!active) return;
          const flushStart = performance.now();
          let transcribedText: string;
          try {
            const res = await active.handle.finish();
            transcribedText = res.text.trim();
          } catch {
            if (state.epoch !== active.epoch || state.closed) return;
            state.textOnlyFallback = true;
            send({
              type: 'fallback.text_only',
              reason: 'gradium_stt_outage',
              confirmedComplaintIds: [...state.confirmedComplaintIds],
              message:
                state.language === 'de'
                  ? 'Spracherkennung ist vorübergehend gestört. Bereits bestätigte Meldungen bleiben erhalten — bitte fahren Sie per Text fort.'
                  : 'Voice recognition encountered an outage. Confirmed complaint data is safe — please continue via text fallback.'
            });
            return;
          }
          if (state.epoch !== active.epoch || state.closed) {
            send({ type: 'turn.discarded', turnId: active.turnId, epoch: active.epoch, reason: 'interrupted', confirmedComplaintIds: [...state.confirmedComplaintIds] });
            return;
          }
          if (!transcribedText) {
            send({ type: 'transcript.empty', turnId: active.turnId });
            return;
          }
          const sttLatencyMs = Math.round(performance.now() - flushStart);
          const estimatedSttCredits = options.gradium.estimateSttCredits(msg.durationSeconds ?? 2);
          await handleFinalTurn({
            turnId: active.turnId,
            text: transcribedText,
            turnEpoch: active.epoch,
            sttLatencyMs,
            estimatedSttCredits,
            viaFallbackText: false,
            startedAt: flushStart
          });
          break;
        }

        case 'audio.commit': {
          const turnId = String(msg.turnId || '').trim();
          const audioBase64 = String(msg.audioBase64 || '');
          if (!turnId || turnId.length > 160 || !audioBase64 || audioBase64.length > Math.ceil(maxAudioBytes / 3) * 4) {
            send({ type: 'error', code: 'INVALID_COMMIT', message: 'turnId and audioBase64 are required.' });
            return;
          }
          if (state.processedTurnIds.has(turnId)) {
            send({ type: 'turn.deduplicated', turnId });
            return;
          }

          const turnEpoch = state.epoch;
          const startedAt = performance.now();
          state.chunkBytes = 0;

          if (state.textOnlyFallback || !options.gradium.enabled) {
            send({
              type: 'fallback.text_only',
              reason: 'gradium_stt_unavailable',
              confirmedComplaintIds: [...state.confirmedComplaintIds],
              message:
                state.language === 'de'
                  ? 'Spracherkennung ist nicht verfügbar. Bitte schreiben Sie Ihre Nachricht im Textfeld.'
                  : 'Speech recognition is unavailable. Please type your message using text fallback.'
            });
            return;
          }

          const sttStart = performance.now();
          let transcribedText: string;
          try {
            const sttPromise = options.gradium.transcribeAudioBuffer({
              audioBase64,
              language: state.language,
              inputFormat: msg.inputFormat === 'pcm' ? 'pcm' : 'wav'
            });
            const timeoutPromise = new Promise<never>((_resolve, reject) =>
              setTimeout(() => reject(new Error('STT timeout')), maxTurnDurationMs)
            );
            const stt = await Promise.race([sttPromise, timeoutPromise]);
            transcribedText = stt.text.trim();
          } catch {
            state.textOnlyFallback = true;
            send({
              type: 'fallback.text_only',
              reason: 'gradium_stt_outage',
              confirmedComplaintIds: [...state.confirmedComplaintIds],
              message:
                state.language === 'de'
                  ? 'Spracherkennung ist vorübergehend gestört. Bereits bestätigte Meldungen bleiben erhalten — bitte fahren Sie per Text fort.'
                  : 'Voice recognition encountered an outage. Confirmed complaint data is safe — please continue via text fallback.'
            });
            return;
          }
          const sttLatencyMs = Math.round(performance.now() - sttStart);
          const estimatedSttCredits = options.gradium.estimateSttCredits(msg.durationSeconds ?? 3);

          if (!transcribedText) {
            send({ type: 'transcript.empty', turnId });
            return;
          }

          await handleFinalTurn({
            turnId,
            text: transcribedText,
            turnEpoch,
            sttLatencyMs,
            estimatedSttCredits,
            viaFallbackText: false,
            startedAt
          });
          break;
        }

        case 'text.fallback': {
          const turnId = String(msg.turnId || '').trim();
          const text = String(msg.text || '').trim().slice(0, 2000);
          if (!turnId || !text) {
            send({ type: 'error', code: 'INVALID_TEXT', message: 'turnId and text are required.' });
            return;
          }
          await handleFinalTurn({
            turnId,
            text,
            turnEpoch: state.epoch,
            sttLatencyMs: 0,
            estimatedSttCredits: 0,
            viaFallbackText: true,
            startedAt: performance.now()
          });
          break;
        }

        case 'session.end': {
          state.closed = true;
          try { await finish(true); }
          catch { ws.close(1011, 'Could not save call status'); return; }
          send({
            type: 'call.state',
            sessionId: claims.sessionId,
            status: 'completed',
            confirmedComplaintIds: [...state.confirmedComplaintIds],
            totalEstimatedCredits: state.totalEstimatedCredits
          });
          ws.close(1000, 'Session ended');
          break;
        }
      }
    });

    ws.on('close', () => {
      state.closed = true;
      state.activeTtsAbort?.abort();
      state.activeTtsAbort = null;
      state.liveAsr?.handle.abort();
      state.liveAsr = null;
      activeSockets.delete(ws);
      void finish(false).catch(() => console.error('Could not save voice disconnect status.'));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(requestedPort, host, () => resolve());
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : requestedPort;

  return {
    server,
    wss,
    port: actualPort,
    wsUrl: `ws://${host}:${actualPort}/ws/voice`,
    httpUrl: `http://${host}:${actualPort}`,
    async close() {
      for (const sock of activeSockets) {
        sock.close(1001, 'Gateway shutting down');
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
