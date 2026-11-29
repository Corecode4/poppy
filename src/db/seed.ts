import type { PostgresExecutor } from './types.ts';

/**
 * Deterministic synthetic UUIDs for two completely isolated test organizations.
 * Used ONLY in local/staging tests and synthetic fixtures (never production).
 */
export const SYNTHETIC_SEED_IDS = {
  orgAlpha: {
    id: '11111111-1111-4111-8111-111111111111',
    slug: 'alpenblick-wohnbau',
    managerUserId: '11111111-1111-4111-8111-000000000001',
    tenant1UserId: '11111111-1111-4111-8111-000000000002',
    tenant2UserId: '11111111-1111-4111-8111-000000000003',
    contractor1UserId: '11111111-1111-4111-8111-000000000004',
    contractor2UserId: '11111111-1111-4111-8111-000000000005',
    propertyId: '11111111-1111-4111-8111-100000000001',
    unit1Id: '11111111-1111-4111-8111-200000000001',
    unit2Id: '11111111-1111-4111-8111-200000000002',
    tenancy1Id: '11111111-1111-4111-8111-300000000001',
    tenancy2Id: '11111111-1111-4111-8111-300000000002',
    contractor1Id: '11111111-1111-4111-8111-400000000001',
    contractor2Id: '11111111-1111-4111-8111-400000000002',
    policyId: '11111111-1111-4111-8111-500000000001',
    complaint1Id: '11111111-1111-4111-8111-600000000001',
    complaint2Id: '11111111-1111-4111-8111-600000000002',
    workOrder1Id: '11111111-1111-4111-8111-700000000001',
    appointment1Id: '11111111-1111-4111-8111-800000000001',
    attachment1Id: '11111111-1111-4111-8111-900000000001',
    agentRun1Id: '11111111-1111-4111-8111-a00000000001'
  },
  orgBeta: {
    id: '22222222-2222-4222-8222-222222222222',
    slug: 'nordstern-hausverwaltung',
    managerUserId: '22222222-2222-4222-8222-000000000001',
    tenant1UserId: '22222222-2222-4222-8222-000000000002',
    contractor1UserId: '22222222-2222-4222-8222-000000000004',
    propertyId: '22222222-2222-4222-8222-100000000001',
    unit1Id: '22222222-2222-4222-8222-200000000001',
    tenancy1Id: '22222222-2222-4222-8222-300000000001',
    contractor1Id: '22222222-2222-4222-8222-400000000001',
    policyId: '22222222-2222-4222-8222-500000000001',
    complaint1Id: '22222222-2222-4222-8222-600000000001',
    workOrder1Id: '22222222-2222-4222-8222-700000000001',
    attachment1Id: '22222222-2222-4222-8222-900000000001'
  }
} as const;

export async function seedDualOrganizationFixtures(executor: PostgresExecutor): Promise<void> {
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  const b = SYNTHETIC_SEED_IDS.orgBeta;

  await executor.transaction(async (tx) => {
    // 1. Two completely isolated organizations
    await tx.query(
      `INSERT INTO public.organizations (id, slug, name, default_language, timezone, autonomy_enabled, is_demo)
       VALUES
         ($1, $2, 'Alpenblick Wohnbau GmbH (Synthetic)', 'de', 'Europe/Berlin', false, true),
         ($3, $4, 'Nordstern Hausverwaltung GmbH (Synthetic)', 'en', 'Europe/Berlin', false, true)
       ON CONFLICT (id) DO NOTHING`,
      [a.id, a.slug, b.id, b.slug]
    );

    // 2. Profiles (no user-editable role metadata)
    await tx.query(
      `INSERT INTO public.profiles (id, email, username, full_name, preferred_language, allow_ai_calls)
       VALUES
         ($1, 'manager@alpenblick.test', 'alpha_manager', 'Anna Weber', 'de', false),
         ($2, 'tenant1@alpenblick.test', 'alpha_tenant1', 'Lukas Meyer', 'de', true),
         ($3, 'tenant2@alpenblick.test', 'alpha_tenant2', 'Miriam Klein', 'en', true),
         ($4, 'plumber@alpenblick.test', 'alpha_plumber', 'Stefan Brandt', 'de', true),
         ($5, 'electric@alpenblick.test', 'alpha_electric', 'Tobias Graf', 'de', true),
         ($6, 'manager@nordstern.test', 'beta_manager', 'Claire Jensen', 'en', false),
         ($7, 'tenant1@nordstern.test', 'beta_tenant1', 'Jonas Richter', 'en', true),
         ($8, 'plumber@nordstern.test', 'beta_plumber', 'Marko Novak', 'de', true)
       ON CONFLICT (id) DO NOTHING`,
      [
        a.managerUserId,
        a.tenant1UserId,
        a.tenant2UserId,
        a.contractor1UserId,
        a.contractor2UserId,
        b.managerUserId,
        b.tenant1UserId,
        b.contractor1UserId
      ]
    );

    // 3. Server-authoritative memberships
    await tx.query(
      `INSERT INTO public.memberships (organization_id, user_id, role, status)
       VALUES
         ($1, $2, 'manager', 'active'),
         ($1, $3, 'tenant', 'active'),
         ($1, $4, 'tenant', 'active'),
         ($1, $5, 'contractor', 'active'),
         ($1, $6, 'contractor', 'active'),
         ($7, $8, 'manager', 'active'),
         ($7, $9, 'tenant', 'active'),
         ($7, $10, 'contractor', 'active')
       ON CONFLICT (organization_id, user_id) DO NOTHING`,
      [
        a.id,
        a.managerUserId,
        a.tenant1UserId,
        a.tenant2UserId,
        a.contractor1UserId,
        a.contractor2UserId,
        b.id,
        b.managerUserId,
        b.tenant1UserId,
        b.contractor1UserId
      ]
    );

    // 4. Properties & Units
    await tx.query(
      `INSERT INTO public.properties (
         id, organization_id, property_code, name, street_address, postal_code, city, country_code,
         emergency_contact_name, emergency_contact_phone, emergency_instructions_de, emergency_instructions_en
       ) VALUES
         ($1, $2, 'BER-101', 'Alpenblick Residenz Mitte', 'Musterstraße 10', '10115', 'Berlin', 'DE',
          'Notdienst Berlin (Synthetic)', '+49-30-0000001', 'Bei Gasgeruch oder Feuer sofort 112 wählen.', 'For gas or fire call 112 immediately.'),
         ($3, $4, 'HAM-202', 'Nordstern Hof', 'Beispielweg 22', '20095', 'Hamburg', 'DE',
          'Notdienst Hamburg (Synthetic)', '+49-40-0000002', 'Bei Gefahr sofort 112 wählen.', 'In any immediate danger call 112.')
       ON CONFLICT (id) DO NOTHING`,
      [a.propertyId, a.id, b.propertyId, b.id]
    );

    await tx.query(
      `INSERT INTO public.units (id, organization_id, property_id, unit_code, floor)
       VALUES
         ($1, $2, $3, '2A', '2. OG'),
         ($4, $2, $3, '3B', '3. OG'),
         ($5, $6, $7, '1C', '1. OG')
       ON CONFLICT (id) DO NOTHING`,
      [a.unit1Id, a.id, a.propertyId, a.unit2Id, b.unit1Id, b.id, b.propertyId]
    );

    // 5. Active Tenancies
    await tx.query(
      `INSERT INTO public.tenancies (id, organization_id, unit_id, tenant_user_id, status, starts_at)
       VALUES
         ($1, $2, $3, $4, 'active', '2025-01-01T00:00:00Z'),
         ($5, $2, $6, $7, 'active', '2025-03-01T00:00:00Z'),
         ($8, $9, $10, $11, 'active', '2025-02-01T00:00:00Z')
       ON CONFLICT (id) DO NOTHING`,
      [
        a.tenancy1Id,
        a.id,
        a.unit1Id,
        a.tenant1UserId,
        a.tenancy2Id,
        a.unit2Id,
        a.tenant2UserId,
        b.tenancy1Id,
        b.id,
        b.unit1Id,
        b.tenant1UserId
      ]
    );

    // 6. Contractors, Skills & Availability
    await tx.query(
      `INSERT INTO public.contractors (id, organization_id, user_id, company_name, is_approved, service_postal_prefixes)
       VALUES
         ($1, $2, $3, 'Brandt Sanitär GmbH (Synthetic)', true, ARRAY['101', '102']),
         ($4, $2, $5, 'Graf Elektro GmbH (Synthetic)', true, ARRAY['101', '104']),
         ($6, $7, $8, 'Novak Haustechnik (Synthetic)', true, ARRAY['200', '201'])
       ON CONFLICT (id) DO NOTHING`,
      [
        a.contractor1Id,
        a.id,
        a.contractor1UserId,
        a.contractor2Id,
        a.contractor2UserId,
        b.contractor1Id,
        b.id,
        b.contractor1UserId
      ]
    );

    await tx.query(
      `INSERT INTO public.contractor_skills (organization_id, contractor_id, trade, is_primary, max_preauthorized_cents)
       VALUES
         ($1, $2, 'plumbing', true, 0),
         ($1, $3, 'electrical', true, 0),
         ($4, $5, 'plumbing', true, 0)
       ON CONFLICT (organization_id, contractor_id, trade) DO NOTHING`,
      [a.id, a.contractor1Id, a.contractor2Id, b.id, b.contractor1Id]
    );

    await tx.query(
      `INSERT INTO public.contractor_availability (organization_id, contractor_id, starts_at, ends_at, status)
       VALUES
         ($1, $2, '2026-12-01T08:00:00Z', '2026-12-01T12:00:00Z', 'available'),
         ($3, $4, '2026-12-01T09:00:00Z', '2026-12-01T13:00:00Z', 'available')`,
      [a.id, a.contractor1Id, b.id, b.contractor1Id]
    );

    // 7. Organization Policies (default safe autonomy, zero unapproved spend)
    await tx.query(
      `INSERT INTO public.policies (id, organization_id, policy_version, autonomy_mode, max_preauthorized_spend_cents)
       VALUES
         ($1, $2, '2026-11-29.v1', 'routine_preauthorized_only', 0),
         ($3, $4, '2026-11-29.v1', 'routine_preauthorized_only', 0)
       ON CONFLICT (id) DO NOTHING`,
      [a.policyId, a.id, b.policyId, b.id]
    );

    // 8. Seeded Complaints across both orgs (including 2 separate tenants inside Org Alpha)
    await tx.query(
      `INSERT INTO public.complaints (
         id, organization_id, reference_code, property_id, unit_id, tenancy_id, tenant_user_id,
         channel, language, category, urgency, status, title, description, idempotency_key
       ) VALUES
         ($1, $2, 'P-ALP001', $3, $4, $5, $6, 'web_text', 'de', 'water_leak', 'routine', 'scheduled',
          'Tropfender Wasserhahn im Bad', 'Der Wasserhahn im Badezimmer tropft seit gestern Abend.', 'seed:alpha:c1'),
         ($7, $2, 'P-ALP002', $3, $8, $9, $10, 'web_text', 'en', 'electrical', 'routine', 'intake',
          'Kitchen ceiling lamp flickering', 'The ceiling light in the kitchen flickers intermittently.', 'seed:alpha:c2'),
         ($11, $12, 'P-BET001', $13, $14, $15, $16, 'in_app_voice', 'en', 'heating', 'urgent', 'assigned',
          'Living room radiator stays cold', 'Radiator stays completely cold even on setting 5.', 'seed:beta:c1')
       ON CONFLICT (id) DO NOTHING`,
      [
        a.complaint1Id,
        a.id,
        a.propertyId,
        a.unit1Id,
        a.tenancy1Id,
        a.tenant1UserId,
        a.complaint2Id,
        a.unit2Id,
        a.tenancy2Id,
        a.tenant2UserId,
        b.complaint1Id,
        b.id,
        b.propertyId,
        b.unit1Id,
        b.tenancy1Id,
        b.tenant1UserId
      ]
    );

    // 9. Seeded Work Orders, Appointments & Private Attachments
    await tx.query(
      `INSERT INTO public.work_orders (
         id, organization_id, complaint_id, assigned_contractor_id, trade, status,
         scope_summary, idempotency_key
       ) VALUES
         ($1, $2, $3, $4, 'plumbing', 'scheduled', 'Inspect and replace leaking bathroom tap washer.', 'seed:alpha:wo1'),
         ($5, $6, $7, $8, 'heating_hvac', 'accepted', 'Bleed and inspect living room radiator valve.', 'seed:beta:wo1')
       ON CONFLICT (id) DO NOTHING`,
      [
        a.workOrder1Id,
        a.id,
        a.complaint1Id,
        a.contractor1Id,
        b.workOrder1Id,
        b.id,
        b.complaint1Id,
        b.contractor1Id
      ]
    );

    await tx.query(
      `INSERT INTO public.appointments (
         id, organization_id, complaint_id, work_order_id, contractor_id, status,
         starts_at, ends_at, idempotency_key
       ) VALUES
         ($1, $2, $3, $4, $5, 'confirmed', '2026-12-02T09:00:00Z', '2026-12-02T10:30:00Z', 'seed:alpha:appt1')
       ON CONFLICT (id) DO NOTHING`,
      [a.appointment1Id, a.id, a.complaint1Id, a.workOrder1Id, a.contractor1Id]
    );

    await tx.query(
      `INSERT INTO public.attachments (
         id, organization_id, complaint_id, work_order_id, uploaded_by,
         storage_bucket, storage_path, mime_type, byte_size, sha256_hex, purpose
       ) VALUES
         ($1, $2, $3, $4, $5, 'poppy-private-evidence', $6, 'image/jpeg', 24576, $7, 'intake_evidence'),
         ($8, $9, $10, $11, $12, 'poppy-private-evidence', $13, 'image/png', 18432, $14, 'intake_evidence')
       ON CONFLICT (id) DO NOTHING`,
      [
        a.attachment1Id,
        a.id,
        a.complaint1Id,
        a.workOrder1Id,
        a.tenant1UserId,
        `${a.id}/${a.complaint1Id}/seed-photo-alpha.jpg`,
        'a'.repeat(64),
        b.attachment1Id,
        b.id,
        b.complaint1Id,
        b.workOrder1Id,
        b.tenant1UserId,
        `${b.id}/${b.complaint1Id}/seed-photo-beta.png`,
        'b'.repeat(64)
      ]
    );

    // 10. Seeded Agent Run (structured summary ONLY, zero hidden reasoning)
    await tx.query(
      `INSERT INTO public.agent_runs (
         id, organization_id, complaint_id, actor_user_id, handler, model_name,
         policy_version, status, decision_summary, steps_used, tokens_input, tokens_output,
         correlation_id, idempotency_key
       ) VALUES (
         $1, $2, $3, $4, 'decision', 'deterministic-seed', '2026-11-29.foundation.v1',
         'completed', '{"route":"routine","trade":"plumbing"}'::jsonb, 1, 0, 0,
         'corr-seed-alpha-1', 'seed:alpha:run1'
       )
       ON CONFLICT (id) DO NOTHING`,
      [a.agentRun1Id, a.id, a.complaint1Id, a.managerUserId]
    );
  });
}
