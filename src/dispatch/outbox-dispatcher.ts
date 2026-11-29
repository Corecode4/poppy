import type { InngestAdapter } from '../adapters/types.ts';
import type { PlatformFoundation } from '../adapters/registry.ts';
import { reconcileOutboxBatch, type OutboxReconciliationReport } from '../db/queries.ts';
import type { OutboxEventRow, PostgresExecutor, WorkflowRunRow } from '../db/types.ts';
import { OUTBOX_TO_INNGEST_EVENT } from './inngest-client.ts';
import {
  executeContractorDispatchWorkflow,
  type DispatchWorkflowOutcome,
  type DurableStepDriver
} from './inngest-workflows.ts';

export interface OutboxInngestBridgeReport extends OutboxReconciliationReport {
  readonly forwardedEvents: readonly {
    readonly outboxId: string;
    readonly outboxEventName: string;
    readonly inngestEventName: string | null;
    readonly externalReference: string | null;
  }[];
}

/**
 * Reconciles pending & stale-locked rows from public.transactional_outbox into Inngest
 * with stable idempotency keys, exponential retry backoff, and dead-letter handling.
 */
export async function reconcileOutboxToInngest(
  executor: PostgresExecutor,
  inngestAdapter: InngestAdapter,
  options: {
    readonly workerId?: string;
    readonly limit?: number;
    readonly staleLockSeconds?: number;
    readonly backoffSeconds?: number;
  } = {}
): Promise<OutboxInngestBridgeReport> {
  const forwardedEvents: {
    readonly outboxId: string;
    readonly outboxEventName: string;
    readonly inngestEventName: string | null;
    readonly externalReference: string | null;
  }[] = [];

  const report = await reconcileOutboxBatch(
    executor,
    options.workerId ?? 'poppy-outbox-bridge',
    async (row: OutboxEventRow) => {
      const mappedInngestEvent = OUTBOX_TO_INNGEST_EVENT[row.event_name] ?? null;

      // Non-workflow audit/informational outbox rows are acknowledged directly after commit
      if (!mappedInngestEvent) {
        const ref = `internal:committed:${row.id}`;
        forwardedEvents.push({
          outboxId: row.id,
          outboxEventName: row.event_name,
          inngestEventName: null,
          externalReference: ref
        });
        return { externalReference: ref };
      }

      const payloadData: Record<string, unknown> = {
        ...(row.payload ?? {}),
        organizationId: row.organization_id,
        idempotencyKey: row.idempotency_key,
        correlationId: row.correlation_id,
        outboxEventId: row.id
      };

      const delivery = await inngestAdapter.enqueueEvent({
        name: mappedInngestEvent,
        idempotencyKey: row.idempotency_key,
        data: payloadData
      });

      if (!delivery.accepted) {
        throw new Error(delivery.reason || `Inngest delivery rejected (${delivery.mode}).`);
      }

      const externalReference = delivery.externalReference ?? `inngest:evt:${row.idempotency_key}`;
      forwardedEvents.push({
        outboxId: row.id,
        outboxEventName: row.event_name,
        inngestEventName: mappedInngestEvent,
        externalReference
      });
      return { externalReference };
    },
    {
      limit: options.limit ?? 25,
      staleLockSeconds: options.staleLockSeconds ?? 120,
      backoffSeconds: options.backoffSeconds ?? 30
    }
  );

  return {
    ...report,
    forwardedEvents
  };
}

export interface RestartRecoveryReport {
  readonly scannedCount: number;
  readonly resumedCount: number;
  readonly outcomes: readonly DispatchWorkflowOutcome[];
}

/**
 * Recovers interrupted or waiting durable workflows after a server restart by reading
 * persisted `public.workflow_runs` checkpoints and re-entering `executeContractorDispatchWorkflow`
 * without duplicating offers, work orders, or appointments.
 */
export async function resumeInterruptedWorkflows(
  executor: PostgresExecutor,
  foundation: PlatformFoundation,
  createRecoveryStepDriver: (run: WorkflowRunRow) => DurableStepDriver,
  options: {
    readonly organizationId?: string;
    readonly now?: () => Date;
    readonly offerTimeout?: string;
    readonly tenantTimeout?: string;
    readonly maxOfferAttempts?: number;
  } = {}
): Promise<RestartRecoveryReport> {
  const nowFn = options.now ?? (() => new Date());
  const params: unknown[] = [];
  let orgFilter = '';
  if (options.organizationId) {
    params.push(options.organizationId);
    orgFilter = `AND organization_id = $1::uuid`;
  }

  const runsRes = await executor.query<WorkflowRunRow>(
    `SELECT * FROM public.workflow_runs
     WHERE workflow_name = 'poppy-contractor-dispatch-workflow'
       AND status IN ('running', 'waiting')
       ${orgFilter}
     ORDER BY created_at ASC`,
    params
  );

  const outcomes: DispatchWorkflowOutcome[] = [];
  for (const run of runsRes.rows) {
    if (!run.complaint_id) continue;
    // Strip the 'wf:dispatch:' prefix so init-workflow-run matches the exact existing idempotency row!
    const baseIdempotencyKey = run.idempotency_key.startsWith('wf:dispatch:')
      ? run.idempotency_key.slice('wf:dispatch:'.length)
      : run.idempotency_key;

    const outcome = await executeContractorDispatchWorkflow(
      { executor, foundation },
      {
        organizationId: run.organization_id,
        complaintId: run.complaint_id,
        idempotencyKey: baseIdempotencyKey,
        correlationId: run.correlation_id,
        externalRunId: run.external_run_id ?? `recovered:${run.id}`,
        offerTimeout: options.offerTimeout ?? '30m',
        tenantTimeout: options.tenantTimeout ?? '4h',
        maxOfferAttempts: options.maxOfferAttempts ?? 3,
        now: nowFn
      },
      createRecoveryStepDriver(run)
    );
    outcomes.push(outcome);
  }

  return {
    scannedCount: runsRes.rows.length,
    resumedCount: outcomes.length,
    outcomes
  };
}
