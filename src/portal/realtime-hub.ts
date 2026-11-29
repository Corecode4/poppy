import type { Response } from 'express';

export interface CommittedRealtimeSignal {
  readonly organizationId: string;
  readonly entityType:
    | 'complaint'
    | 'work_order'
    | 'appointment'
    | 'notification'
    | 'message'
    | 'policy'
    | 'organization'
    | 'approval'
    | 'contractor'
    | 'property'
    | 'membership';
  readonly entityId: string;
  readonly eventType: string;
  readonly committedAt: string;
  readonly version?: number;
}

interface Subscriber {
  readonly id: string;
  readonly organizationId: string;
  readonly userId: string;
  readonly res: Response;
  readonly heartbeat: ReturnType<typeof setInterval>;
}

/**
 * Organization-scoped Server-Sent Events hub that publishes lightweight invalidation
 * signals strictly AFTER PostgreSQL commits. Subscribers always refetch committed data
 * through their RLS-enforced REST endpoints, preventing cross-role payload leakage.
 */
export class PortalRealtimeHub {
  readonly #subscribers = new Map<string, Subscriber>();
  #seq = 0;

  subscribe(params: {
    readonly organizationId: string;
    readonly userId: string;
    readonly res: Response;
  }): () => void {
    const id = `sub-${++this.#seq}`;
    params.res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    params.res.write(
      `event: connected\ndata: ${JSON.stringify({
        subscriberId: id,
        organizationId: params.organizationId,
        connectedAt: new Date().toISOString()
      })}\n\n`
    );

    const heartbeat = setInterval(() => {
      try {
        params.res.write(`: heartbeat ${Date.now()}\n\n`);
      } catch {
        this.#remove(id);
      }
    }, 20_000);
    heartbeat.unref?.();

    this.#subscribers.set(id, {
      id,
      organizationId: params.organizationId,
      userId: params.userId,
      res: params.res,
      heartbeat
    });

    const cleanup = () => this.#remove(id);
    params.res.on('close', cleanup);
    return cleanup;
  }

  publishCommitted(signal: CommittedRealtimeSignal): number {
    let delivered = 0;
    const payload = `event: committed\ndata: ${JSON.stringify(signal)}\n\n`;
    for (const sub of this.#subscribers.values()) {
      if (sub.organizationId !== signal.organizationId) continue;
      try {
        sub.res.write(payload);
        delivered += 1;
      } catch {
        this.#remove(sub.id);
      }
    }
    return delivered;
  }

  disconnectUser(userId: string): number {
    let removed = 0;
    for (const sub of [...this.#subscribers.values()]) {
      if (sub.userId !== userId) continue;
      try {
        sub.res.end();
      } catch {
        // ignore close errors
      }
      this.#remove(sub.id);
      removed += 1;
    }
    return removed;
  }

  getActiveSubscriberCount(organizationId?: string): number {
    if (!organizationId) return this.#subscribers.size;
    let count = 0;
    for (const sub of this.#subscribers.values()) {
      if (sub.organizationId === organizationId) count += 1;
    }
    return count;
  }

  closeAll(): void {
    for (const sub of [...this.#subscribers.values()]) {
      try {
        sub.res.end();
      } catch {
        // ignore
      }
      this.#remove(sub.id);
    }
  }

  #remove(id: string): void {
    const sub = this.#subscribers.get(id);
    if (!sub) return;
    clearInterval(sub.heartbeat);
    this.#subscribers.delete(id);
  }
}
