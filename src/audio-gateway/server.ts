import { createServer, type IncomingMessage, type Server } from 'node:http';
import { performance } from 'node:perf_hooks';
import { WebSocketServer, type WebSocket } from 'ws';
import type { GradiumAdapter } from '../adapters/types.ts';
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
    metrics: { readonly totalEstimatedCredits: number; readonly turnsCompleted: number }
  ) => Promise<void>;
}

interface ClientMessage {
  readonly type:
    | 'language.select'
    | 'recording.opt_in'
    | 'audio.chunk'
    | 'audio.commit'
    | 'turn.interrupt'
    | 'turn.cancel'
    | 'text.fallback'
    | 'session.end';
  readonly language?: SupportedLanguage;
  readonly enabled?: boolean;
  readonly turnId?: string;
  readonly audioBase64?: string;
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

  const wss = new WebSocketServer({ noServer: true });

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
      epoch: 1,
      textOnlyFallback: !options.gradium.enabled,
      chunkBytes: 0,
      processedTurnIds: new Set<string>(),
      confirmedComplaintIds: new Set<string>(),
      totalEstimatedCredits: 0,
      turnsCompleted: 0,
      closed: false
    };

    const send = (payload: Record<string, unknown>) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    };

    // Initial handshake events: clear AI disclosure + call active state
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

    const handleFinalTurn = async (params: {
      readonly turnId: string;
      readonly text: string;
      readonly turnEpoch: number;
      readonly sttLatencyMs: number;
      readonly estimatedSttCredits: number;
      readonly viaFallbackText: boolean;
      readonly startedAt: number;
    }) => {
      if (state.epoch !== params.turnEpoch || state.closed) {
        send({ type: 'turn.discarded', turnId: params.turnId, reason: 'interrupted' });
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
        turnReply = await options.onTurnTranscript({
          session: claims,
          turnId: params.turnId,
          text: params.text,
          language: state.language,
          viaFallbackText: params.viaFallbackText
        });
      }
      const agentLatencyMs = Math.round(performance.now() - agentStart);

      if (turnReply.complaintId) {
        state.confirmedComplaintIds.add(turnReply.complaintId);
      }

      // Discard stale TTS synthesis if interrupted mid-flight (complaint record stays safely committed!)
      if (state.epoch !== params.turnEpoch || state.closed) {
        send({
          type: 'turn.discarded',
          turnId: params.turnId,
          reason: 'interrupted_after_handler',
          confirmedComplaintIds: [...state.confirmedComplaintIds]
        });
        return;
      }

      let ttsLatencyMs = 0;
      let estimatedTtsCredits = 0;
      let audioWavBase64: string | null = null;

      if (!state.textOnlyFallback && !params.viaFallbackText && options.gradium.enabled) {
        const ttsStart = performance.now();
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

      state.totalEstimatedCredits += params.estimatedSttCredits + estimatedTtsCredits;
      state.turnsCompleted += 1;
      const endToEndLatencyMs = Math.round(performance.now() - params.startedAt);

      send({
        type: 'assistant.reply',
        turnId: params.turnId,
        text: turnReply.replyText,
        language: state.language,
        complaintId: turnReply.complaintId ?? null,
        referenceCode: turnReply.referenceCode ?? null,
        escalated: Boolean(turnReply.escalated),
        audioWavBase64
      });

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

    ws.on('message', async (raw) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(String(raw)) as ClientMessage;
      } catch {
        send({ type: 'error', code: 'INVALID_JSON', message: 'Malformed signaling message.' });
        return;
      }

      switch (msg.type) {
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
          state.recordingOptIn = optIn;
          if (options.onRecordingOptInChanged) {
            await options.onRecordingOptInChanged(claims, optIn);
          }
          send({ type: 'recording.opt_in.updated', enabled: optIn });
          break;
        }

        case 'turn.interrupt':
        case 'turn.cancel': {
          state.epoch += 1;
          state.chunkBytes = 0;
          send({
            type: 'turn.interrupted',
            epoch: state.epoch,
            action: msg.type
          });
          break;
        }

        case 'audio.chunk': {
          const chunk = String(msg.audioBase64 || '');
          state.chunkBytes += Math.ceil((chunk.length * 3) / 4);
          if (state.chunkBytes > maxAudioBytes) {
            state.chunkBytes = 0;
            send({
              type: 'error',
              code: 'AUDIO_TOO_LARGE',
              message: 'Audio utterance exceeded maximum size limit (4 MB).'
            });
            return;
          }
          send({
            type: 'transcript.partial',
            status: 'receiving_audio',
            bufferedBytes: state.chunkBytes,
            epoch: state.epoch
          });
          break;
        }

        case 'audio.commit': {
          const turnId = String(msg.turnId || '').trim();
          const audioBase64 = String(msg.audioBase64 || '');
          if (!turnId || !audioBase64) {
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
              language: state.language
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
      activeSockets.delete(ws);
      if (options.onSessionClosed) {
        void options
          .onSessionClosed(claims, {
            totalEstimatedCredits: state.totalEstimatedCredits,
            turnsCompleted: state.turnsCompleted
          })
          .catch(() => {});
      }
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
