/**
 * Poppy Accessible DE/EN In-App Voice & Username Calling Client (Prompt 04).
 * Supports microphone permissions, mic-denied text fallback, connect/ringing/active/end states,
 * interruption/cancellation epochs, partial/final transcripts, reconnect + refresh state restore,
 * clear AI disclosure, and separate recording opt-in.
 */
export const VOICE_COPY = {
  de: {
    aiDisclosure:
      'KI-Hinweis: Sie sprechen mit Poppy, einem automatisierten KI-Assistenten. Tonaufnahmen sind standardmäßig AUS.',
    micDenied:
      'Mikrofonzugriff wurde verweigert. Sie können die Unterhaltung ohne Datenverlust im Textmodus fortsetzen.',
    disconnected:
      'Verbindung getrennt. Automatische Wiederverbindung läuft – bestätigte Vorgangsdaten bleiben gespeichert.',
    reconnected: 'Verbindung wiederhergestellt. Aktueller Anrufstatus wurde geladen.',
    states: {
      idle: 'Bereit',
      connecting: 'Verbinde…',
      ringing: 'Klingelt…',
      active: 'Aktiv',
      reconnecting: 'Verbinde neu…',
      text_fallback: 'Textmodus (Fallback)',
      ended: 'Beendet'
    }
  },
  en: {
    aiDisclosure:
      'AI Disclosure: You are speaking with Poppy, an automated AI assistant. Audio recording is OFF by default.',
    micDenied:
      'Microphone access was denied. You can continue seamlessly in text fallback mode without losing your case.',
    disconnected:
      'Connection dropped. Reconnecting automatically — confirmed complaint information remains saved.',
    reconnected: 'Reconnected. Committed call state restored.',
    states: {
      idle: 'Ready',
      connecting: 'Connecting…',
      ringing: 'Ringing…',
      active: 'Active',
      reconnecting: 'Reconnecting…',
      text_fallback: 'Text fallback mode',
      ended: 'Ended'
    }
  }
};

export class PoppyVoiceCallController {
  constructor(options = {}) {
    this.language = options.language === 'en' ? 'en' : 'de';
    this.state = 'idle';
    this.sessionId = null;
    this.epoch = 1;
    this.recordingOptIn = false;
    this.textOnlyFallback = false;
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 4;
    this.ws = null;
    this.socketFactory = options.socketFactory ?? ((url) => new WebSocket(url));
    this.getUserMedia =
      options.getUserMedia ??
      ((constraints) => globalThis.navigator?.mediaDevices?.getUserMedia(constraints));
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch?.bind(globalThis);
    this.onEvent = options.onEvent ?? (() => {});
    this.turnCounter = 0;
    this.activeStream = null;
  }

  emit(type, detail = {}) {
    this.onEvent({
      type,
      state: this.state,
      language: this.language,
      sessionId: this.sessionId,
      epoch: this.epoch,
      recordingOptIn: this.recordingOptIn,
      textOnlyFallback: this.textOnlyFallback,
      ...detail
    });
  }

  setLanguage(lang) {
    if (lang !== 'de' && lang !== 'en') return;
    this.language = lang;
    this.#sendWs({ type: 'language.select', language: lang });
    this.emit('language', { aiDisclosure: VOICE_COPY[lang].aiDisclosure });
  }

  setRecordingOptIn(enabled) {
    this.recordingOptIn = enabled === true;
    this.#sendWs({ type: 'recording.opt_in', enabled: this.recordingOptIn });
    this.emit('recording_opt_in', { enabled: this.recordingOptIn });
  }

  async requestMicrophonePermission() {
    if (!this.getUserMedia) {
      this.textOnlyFallback = true;
      this.state = 'text_fallback';
      this.emit('mic_denied', { message: VOICE_COPY[this.language].micDenied });
      return { granted: false, fallback: 'text' };
    }
    try {
      this.activeStream = await this.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true }
      });
      return { granted: true, fallback: null };
    } catch (error) {
      this.textOnlyFallback = true;
      if (this.state === 'idle' || this.state === 'connecting' || this.state === 'active') {
        this.state = 'text_fallback';
      }
      this.emit('mic_denied', {
        errorName: error?.name || 'PermissionDenied',
        message: VOICE_COPY[this.language].micDenied
      });
      return { granted: false, fallback: 'text' };
    }
  }

  releaseMicrophone() {
    if (this.activeStream?.getTracks) {
      for (const track of this.activeStream.getTracks()) track.stop();
    }
    this.activeStream = null;
  }

  connectGateway({ sessionId, wsUrl, ticket }) {
    this.sessionId = sessionId;
    this.state = 'connecting';
    this.emit('state_change');
    const url = `${wsUrl}${wsUrl.includes('?') ? '&' : '?'}ticket=${encodeURIComponent(ticket)}`;
    const ws = this.socketFactory(url);
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.reconnectAttempts = 0;
      this.state = this.textOnlyFallback ? 'text_fallback' : 'active';
      this.emit('connected');
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      if (msg.type === 'fallback.text_only') {
        this.textOnlyFallback = true;
        this.state = 'text_fallback';
      } else if (msg.type === 'call.state' && msg.status === 'completed') {
        this.state = 'ended';
      }
      this.emit('gateway_message', { payload: msg });
    });

    ws.addEventListener('close', (event) => {
      if (this.state === 'ended' || event?.code === 1000) {
        this.state = 'ended';
        this.emit('ended');
        return;
      }
      this.state = 'reconnecting';
      this.emit('disconnected', { message: VOICE_COPY[this.language].disconnected });
    });

    return ws;
  }

  async restoreActiveSession(apiBase = '') {
    if (!this.fetchImpl) return null;
    const response = await this.fetchImpl(`${apiBase}/api/voice/sessions/active`, {
      credentials: 'same-origin'
    });
    if (!response.ok) return null;
    const data = await response.json();
    const active = data.sessions?.[0] ?? null;
    if (active) {
      this.sessionId = active.id;
      this.language = active.language === 'en' ? 'en' : 'de';
      this.recordingOptIn = Boolean(active.recording_opt_in);
      this.state = active.status === 'ringing' ? 'ringing' : active.status === 'active' ? 'active' : 'connecting';
      this.emit('session_restored', { session: active });
    }
    return active;
  }

  interrupt() {
    this.epoch += 1;
    this.#sendWs({ type: 'turn.interrupt' });
    this.emit('interrupted');
  }

  cancel() {
    this.epoch += 1;
    this.releaseMicrophone();
    this.#sendWs({ type: 'turn.cancel' });
    this.emit('cancelled');
  }

  enablePcmStreaming(enabled = true) {
    this.#sendWs({ type: 'client.capabilities', streamPcm: enabled === true });
  }

  startAudioStream(explicitTurnId = null) {
    this.turnCounter += 1;
    const turnId = explicitTurnId || `stream-${this.sessionId || 'local'}-${this.epoch}-${this.turnCounter}`;
    this.#sendWs({ type: 'audio.stream.start', turnId, language: this.language });
    return turnId;
  }

  sendAudioChunk(pcm24kBase64) {
    this.#sendWs({ type: 'audio.chunk', audioBase64: pcm24kBase64 });
  }

  endAudioStream(turnId, durationSeconds = 2) {
    this.#sendWs({ type: 'audio.stream.end', turnId, durationSeconds });
  }

  commitAudio(audioBase64, durationSeconds = 2, explicitTurnId = null, inputFormat = 'wav') {
    this.turnCounter += 1;
    const turnId = explicitTurnId || `turn-${this.sessionId || 'local'}-${this.epoch}-${this.turnCounter}`;
    this.#sendWs({ type: 'audio.commit', turnId, audioBase64, durationSeconds, inputFormat });
    return turnId;
  }

  sendTextFallback(text, explicitTurnId = null) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return null;
    this.turnCounter += 1;
    const turnId = explicitTurnId || `text-${this.sessionId || 'local'}-${this.epoch}-${this.turnCounter}`;
    this.#sendWs({ type: 'text.fallback', turnId, text: trimmed });
    return turnId;
  }

  endCall() {
    this.state = 'ended';
    this.releaseMicrophone();
    this.#sendWs({ type: 'session.end' });
    this.ws?.close?.(1000, 'Ended by user');
    this.emit('ended');
  }

  #sendWs(payload) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(payload));
    }
  }
}
