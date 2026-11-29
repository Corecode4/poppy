class PoppyTransport {
  constructor(cursor = 0) { this.readyState = 1; this.cursor = cursor; this.closed = false; this.poll(); }
  async poll() {
    if (this.closed) return;
    try {
      const response = await fetch(`/api/events?after=${this.cursor}`);
      if (response.status === 401) { this.close(); this.onclose?.(); return; }
      if (!response.ok) throw new Error('Connection lost');
      const data = await response.json();
      if (this.closed) return;
      if (this.readyState !== 1) { this.readyState = 1; this.onopen?.(); }
      this.cursor = data.cursor;
      for (const event of data.events) this.onmessage?.({ data: JSON.stringify(event) });
    } catch { if (this.readyState !== 0) { this.readyState = 0; this.onclose?.(); } this.timer = setTimeout(() => this.poll(), 5000); return; }
    this.timer = setTimeout(() => this.poll(), 2000);
  }
  async send(message) {
    const response = await fetch('/api/signal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(message) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Call could not proceed.');
    return data;
  }
  close() { this.closed = true; this.readyState = 3; clearTimeout(this.timer); }
}
window.PoppyTransport = PoppyTransport;
