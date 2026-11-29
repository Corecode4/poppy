/**
 * Authorized live updates controller with SSE primary stream + safe polling fallback.
 * Guarantees:
 * - Unsubscribes cleanly on logout (closes EventSource, clears polling timer, calls server unsubscribe)
 * - Refetches committed database state automatically upon reconnect or online recovery
 */
export class PortalLiveSyncController {
  constructor({ streamPath = '/api/portal/stream', pollFallbackMs = 5000, onCommittedChange, onReconnect, onStateChange }) {
    this.streamPath = streamPath;
    this.pollFallbackMs = pollFallbackMs;
    this.onCommittedChange = onCommittedChange;
    this.onReconnect = onReconnect;
    this.onStateChange = onStateChange;
    this.eventSource = null;
    this.pollTimer = null;
    this.reconnectTimer = null;
    this.closed = false;
    this.hasConnectedOnce = false;
    this.state = 'disconnected';
    this._handleOnline = () => {
      if (this.closed) return;
      this.#setState('reconnecting');
      this.connect();
      this.onReconnect?.();
    };
    this._handleOffline = () => {
      if (this.closed) return;
      this.#setState('offline');
    };
  }

  start() {
    this.closed = false;
    window.addEventListener('online', this._handleOnline);
    window.addEventListener('offline', this._handleOffline);
    this.connect();
  }

  connect() {
    if (this.closed) return;
    this.#closeStreamOnly();
    if (typeof EventSource === 'undefined') {
      this.#startPolling();
      return;
    }

    try {
      const es = new EventSource(this.streamPath, { withCredentials: true });
      this.eventSource = es;

      es.addEventListener('connected', () => {
        if (this.closed) return;
        this.#stopPolling();
        const isReconnect = this.hasConnectedOnce;
        this.hasConnectedOnce = true;
        this.#setState('live');
        if (isReconnect) {
          this.onReconnect?.();
        }
      });

      es.addEventListener('committed', (evt) => {
        if (this.closed) return;
        let payload = {};
        try {
          payload = JSON.parse(evt.data);
        } catch {
          payload = {};
        }
        this.onCommittedChange?.(payload);
      });

      es.onerror = () => {
        if (this.closed) return;
        this.#closeStreamOnly();
        this.#startPolling();
        if (!this.reconnectTimer) {
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.closed && navigator.onLine !== false) {
              this.#setState('reconnecting');
              this.connect();
            }
          }, Math.max(4000, this.pollFallbackMs));
        }
      };
    } catch {
      this.#startPolling();
    }
  }

  async unsubscribe() {
    this.closed = true;
    window.removeEventListener('online', this._handleOnline);
    window.removeEventListener('offline', this._handleOffline);
    this.#closeStreamOnly();
    this.#stopPolling();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.#setState('disconnected');
    try {
      await fetch('/api/portal/stream/unsubscribe', { method: 'POST', credentials: 'same-origin' });
    } catch {
      // ignore network error during logout cleanup
    }
  }

  #closeStreamOnly() {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
  }

  #startPolling() {
    if (this.closed || this.pollTimer) return;
    this.#setState('polling');
    this.pollTimer = setInterval(() => {
      if (!this.closed) {
        this.onCommittedChange?.({ eventType: 'poll_refresh' });
      }
    }, this.pollFallbackMs);
  }

  #stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  #setState(next) {
    this.state = next;
    this.onStateChange?.(next);
  }
}
