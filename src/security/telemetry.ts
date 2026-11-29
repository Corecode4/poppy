import type { PlatformFoundation } from '../adapters/registry.ts';
import type { DataSyncHealthRow, PostgresExecutor } from '../db/types.ts';
import { createRedactedLogger, type RedactedLogEntry, type RedactedLogger } from './redaction.ts';

export interface LatencySummary {
  readonly count: number;
  readonly errors: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

export interface UsageBudgetSnapshot {
  readonly dayUtc: string;
  readonly aiTokensUsed: number;
  readonly aiTokensLimit: number;
  readonly aiTokensPct: number;
  readonly gradiumCreditsUsed: number;
  readonly gradiumCreditsLimit: number;
  readonly gradiumCreditsPct: number;
  readonly alerts: readonly string[];
}

export interface WorkflowHealthSummary {
  readonly activeRuns: number;
  readonly failedRuns: number;
  readonly openDeadLetters: number;
  readonly outboxPending: number;
  readonly outboxDeadLetters: number;
  readonly staleOutboxEvents: number;
  readonly alerts: readonly string[];
}

export interface PlatformTelemetrySnapshot {
  readonly generatedAt: string;
  readonly appEnv: string;
  readonly killSwitches: Readonly<Record<string, boolean>>;
  readonly budgets: UsageBudgetSnapshot;
  readonly latencyByGroup: Readonly<Record<string, LatencySummary>>;
  readonly workflowHealth: WorkflowHealthSummary | null;
  readonly recentLogs: readonly RedactedLogEntry[];
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[idx] ?? 0) * 100) / 100;
}

export class PlatformTelemetry {
  readonly logger: RedactedLogger;
  readonly #maxSamplesPerGroup: number;
  readonly #latencies = new Map<string, number[]>();
  readonly #errorCounts = new Map<string, number>();
  #budgetDayUtc: string;
  #aiTokensUsed = 0;
  #gradiumCreditsUsed = 0;

  constructor(options: {
    readonly runtimeSecrets?: readonly string[];
    readonly maxSamplesPerGroup?: number;
    readonly sink?: (line: string) => void;
  } = {}) {
    this.#maxSamplesPerGroup = options.maxSamplesPerGroup ?? 500;
    this.#budgetDayUtc = new Date().toISOString().slice(0, 10);
    this.logger = createRedactedLogger({
      runtimeSecrets: options.runtimeSecrets,
      redactPii: true,
      sink: options.sink
    });
  }

  #rolloverIfNeeded(): void {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.#budgetDayUtc) {
      this.#budgetDayUtc = today;
      this.#aiTokensUsed = 0;
      this.#gradiumCreditsUsed = 0;
    }
  }

  recordLatency(group: string, durationMs: number, isError = false): void {
    const safeMs = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
    let list = this.#latencies.get(group);
    if (!list) {
      list = [];
      this.#latencies.set(group, list);
    }
    list.push(safeMs);
    if (list.length > this.#maxSamplesPerGroup) list.shift();

    if (isError) {
      this.#errorCounts.set(group, (this.#errorCounts.get(group) ?? 0) + 1);
    }
  }

  consumeAiTokens(
    tokens: number,
    dailyLimit: number,
    traceId: string | null = null
  ): { readonly allowed: boolean; readonly used: number; readonly limit: number } {
    this.#rolloverIfNeeded();
    const delta = Math.max(0, Math.trunc(tokens));
    if (this.#aiTokensUsed + delta > dailyLimit) {
      this.logger.warn(
        'budget.ai_tokens_exceeded',
        { requested: delta, used: this.#aiTokensUsed, limit: dailyLimit },
        traceId
      );
      return { allowed: false, used: this.#aiTokensUsed, limit: dailyLimit };
    }
    this.#aiTokensUsed += delta;
    if (this.#aiTokensUsed >= dailyLimit * 0.8) {
      this.logger.warn(
        'budget.ai_tokens_high',
        { used: this.#aiTokensUsed, limit: dailyLimit },
        traceId
      );
    }
    return { allowed: true, used: this.#aiTokensUsed, limit: dailyLimit };
  }

  consumeGradiumCredits(
    credits: number,
    dailyLimit: number,
    traceId: string | null = null
  ): { readonly allowed: boolean; readonly used: number; readonly limit: number } {
    this.#rolloverIfNeeded();
    const delta = Math.max(0, Math.trunc(credits));
    if (this.#gradiumCreditsUsed + delta > dailyLimit) {
      this.logger.warn(
        'budget.gradium_credits_exceeded',
        { requested: delta, used: this.#gradiumCreditsUsed, limit: dailyLimit },
        traceId
      );
      return { allowed: false, used: this.#gradiumCreditsUsed, limit: dailyLimit };
    }
    this.#gradiumCreditsUsed += delta;
    if (this.#gradiumCreditsUsed >= dailyLimit * 0.8) {
      this.logger.warn(
        'budget.gradium_credits_high',
        { used: this.#gradiumCreditsUsed, limit: dailyLimit },
        traceId
      );
    }
    return { allowed: true, used: this.#gradiumCreditsUsed, limit: dailyLimit };
  }

  getUsageSnapshot(foundation: PlatformFoundation): UsageBudgetSnapshot {
    this.#rolloverIfNeeded();
    const aiLimit = foundation.config.autonomy.budgets.maxDailyAiTokens;
    const gradiumLimit = foundation.config.autonomy.budgets.maxDailyGradiumCredits;
    const aiPct = aiLimit > 0 ? Math.round((this.#aiTokensUsed / aiLimit) * 1000) / 10 : 0;
    const gradiumPct = gradiumLimit > 0 ? Math.round((this.#gradiumCreditsUsed / gradiumLimit) * 1000) / 10 : 0;
    const alerts: string[] = [];
    if (aiPct >= 100) alerts.push(`Daily AI token budget exhausted (${this.#aiTokensUsed}/${aiLimit}).`);
    else if (aiPct >= 80) alerts.push(`Daily AI token budget above 80% (${this.#aiTokensUsed}/${aiLimit}).`);
    if (gradiumPct >= 100) alerts.push(`Daily Gradium credit budget exhausted (${this.#gradiumCreditsUsed}/${gradiumLimit}).`);
    else if (gradiumPct >= 80) alerts.push(`Daily Gradium credit budget above 80% (${this.#gradiumCreditsUsed}/${gradiumLimit}).`);

    return {
      dayUtc: this.#budgetDayUtc,
      aiTokensUsed: this.#aiTokensUsed,
      aiTokensLimit: aiLimit,
      aiTokensPct: aiPct,
      gradiumCreditsUsed: this.#gradiumCreditsUsed,
      gradiumCreditsLimit: gradiumLimit,
      gradiumCreditsPct: gradiumPct,
      alerts
    };
  }

  getLatencySummary(): Readonly<Record<string, LatencySummary>> {
    const out: Record<string, LatencySummary> = {};
    for (const [group, samples] of this.#latencies.entries()) {
      const sorted = [...samples].sort((a, b) => a - b);
      out[group] = {
        count: sorted.length,
        errors: this.#errorCounts.get(group) ?? 0,
        p50Ms: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        p99Ms: percentile(sorted, 99),
        maxMs: sorted.length > 0 ? Math.round((sorted[sorted.length - 1] ?? 0) * 100) / 100 : 0
      };
    }
    return out;
  }

  async getHealthSnapshot(params: {
    readonly foundation: PlatformFoundation;
    readonly postgresExecutor?: PostgresExecutor | null;
  }): Promise<PlatformTelemetrySnapshot> {
    let workflowHealth: WorkflowHealthSummary | null = null;

    if (params.postgresExecutor) {
      const [syncRes, runsRes, dlRes] = await Promise.all([
        params.postgresExecutor.query<DataSyncHealthRow>('SELECT * FROM public.v_data_sync_health'),
        params.postgresExecutor.query<{ active_runs: number; failed_runs: number }>(
          `SELECT
             count(*) FILTER (WHERE status IN ('running', 'waiting'))::integer AS active_runs,
             count(*) FILTER (WHERE status IN ('failed', 'dead_letter'))::integer AS failed_runs
           FROM public.workflow_runs`
        ),
        params.postgresExecutor.query<{ open_dead_letters: number }>(
          `SELECT count(*)::integer AS open_dead_letters
           FROM public.workflow_dead_letters
           WHERE status = 'open'`
        )
      ]);

      let outboxPending = 0;
      let outboxDeadLetters = 0;
      let staleOutboxEvents = 0;
      const alerts: string[] = [];

      for (const row of syncRes.rows) {
        outboxPending += Number(row.pending_count) + Number(row.processing_count);
        outboxDeadLetters += Number(row.dead_letter_count);
        staleOutboxEvents += Number(row.stale_event_count);
        if (Number(row.dead_letter_count) > 0) {
          alerts.push(`Org ${row.organization_slug}: ${row.dead_letter_count} dead-letter outbox event(s).`);
        }
        if (Number(row.stale_event_count) > 0) {
          alerts.push(
            `Org ${row.organization_slug}: ${row.stale_event_count} stale outbox event(s) (oldest ${row.oldest_unsynced_age_seconds}s).`
          );
        }
      }

      const openDeadLetters = Number(dlRes.rows[0]?.open_dead_letters ?? 0);
      if (openDeadLetters > 0) {
        alerts.push(`${openDeadLetters} open workflow dead-letter(s) awaiting manager replay.`);
      }

      workflowHealth = {
        activeRuns: Number(runsRes.rows[0]?.active_runs ?? 0),
        failedRuns: Number(runsRes.rows[0]?.failed_runs ?? 0),
        openDeadLetters,
        outboxPending,
        outboxDeadLetters,
        staleOutboxEvents,
        alerts
      };
    }

    return {
      generatedAt: new Date().toISOString(),
      appEnv: params.foundation.config.appEnv,
      killSwitches: params.foundation.killSwitches.getState() as unknown as Record<string, boolean>,
      budgets: this.getUsageSnapshot(params.foundation),
      latencyByGroup: this.getLatencySummary(),
      workflowHealth,
      recentLogs: this.logger.getRecentEntries(30)
    };
  }
}
