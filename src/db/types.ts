export type MembershipRole = 'owner' | 'manager' | 'contractor' | 'tenant';
export type MembershipStatus = 'invited' | 'active' | 'suspended' | 'revoked';
export type SupportedLanguage = 'de' | 'en';
export type TradeType =
  | 'plumbing'
  | 'heating_hvac'
  | 'electrical'
  | 'locks_security'
  | 'appliances'
  | 'general_maintenance';

export type ComplaintCategory =
  | 'water_leak'
  | 'heating'
  | 'electrical'
  | 'locks'
  | 'appliances'
  | 'general_maintenance'
  | 'emergency_hazard';

export type ComplaintUrgency = 'emergency' | 'urgent' | 'routine';

export type ComplaintStatus =
  | 'intake'
  | 'triaged'
  | 'awaiting_assignment'
  | 'assigned'
  | 'scheduled'
  | 'in_progress'
  | 'awaiting_verification'
  | 'resolved'
  | 'closed'
  | 'escalated'
  | 'cancelled';

export type WorkOrderStatus =
  | 'awaiting_assignment'
  | 'offered'
  | 'accepted'
  | 'scheduled'
  | 'in_progress'
  | 'awaiting_verification'
  | 'resolved'
  | 'cancelled'
  | 'escalated';

export type AppointmentStatus =
  | 'proposed'
  | 'confirmed'
  | 'rescheduled'
  | 'completed'
  | 'no_show'
  | 'cancelled';

export type WorkOrderOfferStatus =
  | 'offered'
  | 'accepted'
  | 'declined'
  | 'expired'
  | 'withdrawn'
  | 'superseded';

export type WorkflowRunStatus =
  | 'running'
  | 'waiting'
  | 'completed'
  | 'escalated'
  | 'failed'
  | 'dead_letter';

export type DeadLetterStatus = 'open' | 'replayed' | 'resolved';

export type OutboxStatus = 'pending' | 'processing' | 'published' | 'dead_letter';
export type ActorType = 'tenant' | 'manager' | 'contractor' | 'agent' | 'workflow' | 'system';

export interface QueryResultRow {
  readonly [column: string]: unknown;
}

export interface PostgresQueryResult<T extends QueryResultRow = QueryResultRow> {
  readonly rows: readonly T[];
  readonly rowCount: number;
}

export interface PostgresQueryClient {
  query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: readonly unknown[]
  ): Promise<PostgresQueryResult<T>>;
  exec(sql: string): Promise<void>;
}

export interface PostgresExecutor extends PostgresQueryClient {
  readonly engine: 'pg' | 'pglite';
  transaction<T>(fn: (tx: PostgresQueryClient) => Promise<T>): Promise<T>;
  asActor<T>(actorUserId: string, fn: (tx: PostgresQueryClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface ActorMembership {
  readonly membershipId: string;
  readonly organizationId: string;
  readonly userId: string;
  readonly role: MembershipRole;
  readonly status: MembershipStatus;
}

export interface ComplaintRow extends QueryResultRow {
  readonly id: string;
  readonly organization_id: string;
  readonly reference_code: string;
  readonly property_id: string;
  readonly unit_id: string;
  readonly tenancy_id: string | null;
  readonly tenant_user_id: string;
  readonly duplicate_of_complaint_id: string | null;
  readonly channel: 'web_text' | 'in_app_voice' | 'android_app' | 'manager_console';
  readonly language: SupportedLanguage;
  readonly category: ComplaintCategory;
  readonly urgency: ComplaintUrgency;
  readonly status: ComplaintStatus;
  readonly title: string;
  readonly description: string;
  readonly onset_description: string | null;
  readonly location_in_unit: string | null;
  readonly access_preferences: string | null;
  readonly autonomy_override: boolean | null;
  readonly sla_due_at: string | null;
  readonly idempotency_key: string;
  readonly external_reference: string | null;
  readonly version: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface WorkOrderRow extends QueryResultRow {
  readonly id: string;
  readonly organization_id: string;
  readonly complaint_id: string;
  readonly assigned_contractor_id: string | null;
  readonly trade: TradeType;
  readonly status: WorkOrderStatus;
  readonly scope_summary: string;
  readonly access_instructions: string | null;
  readonly access_instructions_visible?: boolean;
  readonly completion_summary?: string | null;
  readonly completed_at?: string | null;
  readonly no_show_reason?: string | null;
  readonly cancelled_reason?: string | null;
  readonly workflow_run_id?: string | null;
  readonly preauthorized_limit_cents: number;
  readonly idempotency_key: string;
  readonly external_reference: string | null;
  readonly version: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface WorkOrderOfferRow extends QueryResultRow {
  readonly id: string;
  readonly organization_id: string;
  readonly work_order_id: string;
  readonly complaint_id: string;
  readonly contractor_id: string;
  readonly availability_slot_id: string | null;
  readonly offer_round: number;
  readonly status: WorkOrderOfferStatus;
  readonly expires_at: string;
  readonly responded_at: string | null;
  readonly decline_reason: string | null;
  readonly workflow_run_id: string | null;
  readonly idempotency_key: string;
  readonly external_reference: string | null;
  readonly version: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface WorkflowRunRow extends QueryResultRow {
  readonly id: string;
  readonly organization_id: string;
  readonly workflow_name: string;
  readonly aggregate_type: string;
  readonly aggregate_id: string;
  readonly complaint_id: string | null;
  readonly work_order_id: string | null;
  readonly status: WorkflowRunStatus;
  readonly current_step: string;
  readonly external_run_id: string | null;
  readonly checkpoint_state: Record<string, unknown>;
  readonly attempts: number;
  readonly max_attempts: number;
  readonly next_retry_at: string | null;
  readonly deadline_at: string | null;
  readonly last_error: string | null;
  readonly correlation_id: string;
  readonly idempotency_key: string;
  readonly version: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
}

export interface WorkflowDeadLetterRow extends QueryResultRow {
  readonly id: string;
  readonly organization_id: string;
  readonly workflow_run_id: string | null;
  readonly workflow_name: string;
  readonly event_name: string;
  readonly aggregate_type: string;
  readonly aggregate_id: string;
  readonly complaint_id: string | null;
  readonly work_order_id: string | null;
  readonly payload: Record<string, unknown>;
  readonly error_message: string;
  readonly attempts: number;
  readonly status: DeadLetterStatus;
  readonly approval_id: string | null;
  readonly replayed_by_user_id: string | null;
  readonly replayed_at: string | null;
  readonly correlation_id: string;
  readonly idempotency_key: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface AppointmentRow extends QueryResultRow {
  readonly id: string;
  readonly organization_id: string;
  readonly complaint_id: string;
  readonly work_order_id: string;
  readonly contractor_id: string;
  readonly availability_slot_id?: string | null;
  readonly status: AppointmentStatus;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly tenant_confirmed_at: string | null;
  readonly contractor_confirmed_at: string | null;
  readonly reschedule_reason?: string | null;
  readonly cancellation_reason?: string | null;
  readonly no_show_reported_at?: string | null;
  readonly no_show_reported_by?: string | null;
  readonly workflow_run_id?: string | null;
  readonly idempotency_key: string;
  readonly external_reference: string | null;
  readonly version: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface AttachmentRow extends QueryResultRow {
  readonly id: string;
  readonly organization_id: string;
  readonly complaint_id: string | null;
  readonly work_order_id: string | null;
  readonly uploaded_by: string;
  readonly storage_bucket: string;
  readonly storage_path: string;
  readonly mime_type: string;
  readonly byte_size: number;
  readonly sha256_hex: string;
  readonly purpose: string;
  readonly retention_expires_at: string | null;
  readonly created_at: string;
}

export interface StatusEventRow extends QueryResultRow {
  readonly id: string;
  readonly organization_id: string;
  readonly entity_type: 'complaint' | 'work_order' | 'appointment' | 'call_session';
  readonly entity_id: string;
  readonly from_status: string | null;
  readonly to_status: string;
  readonly actor_user_id: string | null;
  readonly actor_type: ActorType;
  readonly reason: string | null;
  readonly correlation_id: string;
  readonly idempotency_key: string;
  readonly external_reference: string | null;
  readonly created_at: string;
}

export interface OutboxEventRow extends QueryResultRow {
  readonly id: string;
  readonly organization_id: string;
  readonly event_name: string;
  readonly aggregate_type: string;
  readonly aggregate_id: string;
  readonly idempotency_key: string;
  readonly correlation_id: string;
  readonly payload: Record<string, unknown>;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly max_attempts: number;
  readonly available_at: string;
  readonly locked_at: string | null;
  readonly locked_by: string | null;
  readonly published_at: string | null;
  readonly external_reference: string | null;
  readonly last_error: string | null;
  readonly version: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface DataSyncHealthRow extends QueryResultRow {
  readonly organization_id: string;
  readonly organization_slug: string;
  readonly pending_count: number;
  readonly processing_count: number;
  readonly published_count: number;
  readonly dead_letter_count: number;
  readonly oldest_unsynced_age_seconds: number;
  readonly stale_event_count: number;
  readonly has_stale_or_failed_alert: boolean;
  readonly last_published_at: string | null;
}

export interface NotificationPreferenceRow extends QueryResultRow {
  readonly id: string;
  readonly organization_id: string;
  readonly user_id: string;
  readonly in_app_enabled: boolean;
  readonly push_enabled: boolean;
  readonly email_enabled: boolean;
  readonly urgent_only: boolean;
  readonly quiet_hours_start: string | null;
  readonly quiet_hours_end: string | null;
  readonly version: number;
  readonly updated_at: string;
}

export interface OrganizationInviteRow extends QueryResultRow {
  readonly id: string;
  readonly organization_id: string;
  readonly email: string;
  readonly role: 'manager' | 'contractor' | 'tenant';
  readonly unit_id: string | null;
  readonly company_name: string | null;
  readonly status: 'pending' | 'accepted' | 'revoked' | 'expired';
  readonly invited_by_user_id: string;
  readonly expires_at: string;
  readonly accepted_at: string | null;
  readonly created_at: string;
}

export interface CaseFeedbackRow extends QueryResultRow {
  readonly id: string;
  readonly organization_id: string;
  readonly complaint_id: string;
  readonly work_order_id: string | null;
  readonly submitted_by_user_id: string;
  readonly action: 'verify_resolution' | 'reopen' | 'feedback';
  readonly rating: number | null;
  readonly comment: string | null;
  readonly created_at: string;
}

export interface CaseClosureSummaryRow extends QueryResultRow {
  readonly id: string;
  readonly organization_id: string;
  readonly complaint_id: string;
  readonly work_order_id: string | null;
  readonly verification_pathway: 'tenant_confirmed' | 'approved_manager_exception';
  readonly tenant_feedback_id: string | null;
  readonly exception_approval_id: string | null;
  readonly opened_at: string;
  readonly contractor_completed_at: string | null;
  readonly verified_at: string;
  readonly closed_at: string;
  readonly resolution_duration_minutes: number;
  readonly sla_due_at: string | null;
  readonly sla_met: boolean | null;
  readonly summary_text: string;
  readonly actions_timeline: readonly Record<string, unknown>[];
  readonly evidence_references: readonly Record<string, unknown>[];
  readonly finance_scope_status: 'deferred_by_owner';
  readonly closed_by_user_id: string;
  readonly superseded_at: string | null;
  readonly correlation_id: string;
  readonly idempotency_key: string;
  readonly created_at: string;
}

export interface OpsReportOverviewRow extends QueryResultRow {
  readonly organization_id: string;
  readonly organization_slug: string;
  readonly organization_name: string;
  readonly total_cases: number;
  readonly open_cases: number;
  readonly intake_cases: number;
  readonly awaiting_assignment_cases: number;
  readonly active_field_cases: number;
  readonly awaiting_verification_cases: number;
  readonly escalated_cases: number;
  readonly resolved_or_closed_cases: number;
  readonly closed_cases: number;
  readonly reopened_cases_count: number;
  readonly avg_resolution_minutes: number;
  readonly median_resolution_minutes: number;
  readonly sla_met_closures: number;
  readonly sla_missed_closures: number;
  readonly pending_exceptions_count: number;
  readonly open_dead_letters_count: number;
}

export interface OpsReportCategoryRow extends QueryResultRow {
  readonly organization_id: string;
  readonly category: ComplaintCategory;
  readonly total_cases: number;
  readonly open_cases: number;
  readonly closed_cases: number;
  readonly escalated_cases: number;
  readonly avg_resolution_minutes: number;
  readonly sla_met_count: number;
  readonly sla_missed_count: number;
}

export interface MigrationLedgerEntry extends QueryResultRow {
  readonly migration_id: string;
  readonly checksum: string;
  readonly target_env: string;
  readonly applied_at: string;
}
