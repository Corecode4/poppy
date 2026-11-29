import { z } from 'zod';
import { validateSafeExternalUrl } from '../security/ssrf-guard.ts';

export type AppEnvironment = 'local' | 'staging' | 'production';
export type DatabaseProviderKind = 'sqlite' | 'turso' | 'supabase';
export type ProviderMode = 'unconfigured' | 'mock' | 'live';
export type AudioGatewayTransport = 'rest_wav_fallback' | 'websocket_gateway' | 'webrtc_gateway';
export type AudioGatewayRuntime = 'local_node' | 'persistent_container' | 'livekit_cloud' | 'vercel_serverless';
export type AutonomyMode = 'routine_preauthorized_only' | 'assist_only' | 'disabled';

function parseBooleanFlag(fallback: boolean) {
  return z.preprocess((value) => {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    const normalized = String(value).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
    return value;
  }, z.boolean());
}

function parseIntField(fallback: number, min: number, max: number) {
  return z.preprocess((value) => {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'number') return value;
    const parsed = Number(String(value).trim());
    return Number.isFinite(parsed) ? parsed : value;
  }, z.number().int().min(min).max(max));
}

function optionalTrimmedString() {
  return z.preprocess((value) => {
    if (value === undefined || value === null) return undefined;
    const trimmed = String(value).trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }, z.string().optional());
}

function optionalUrl(protocols: readonly string[]) {
  return optionalTrimmedString().refine(
    (value) => {
      if (!value) return true;
      try {
        const parsed = new URL(value);
        return protocols.includes(parsed.protocol);
      } catch {
        return false;
      }
    },
    { message: `Must be a valid URL using one of: ${protocols.join(', ')}` }
  );
}

const RawConfigSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    APP_ENV: z.enum(['local', 'staging', 'production']).optional(),
    ORIGIN: optionalUrl(['http:', 'https:']).default('http://localhost:3100'),
    HOST: z.preprocess((v) => (v === undefined || String(v).trim() === '' ? '127.0.0.1' : String(v).trim()), z.string().min(1)),
    PORT: parseIntField(3100, 0, 65535),
    POPPY_PROPERTY_TZ: z.preprocess(
      (v) => (v === undefined || String(v).trim() === '' ? 'Europe/Berlin' : String(v).trim()),
      z.string().min(1)
    ),
    POPPY_OFFICE_EMAIL: optionalTrimmedString(),
    POPPY_SETUP_TOKEN: optionalTrimmedString(),
    COMMERCIAL_HOSTING_VERIFIED: parseBooleanFlag(false),

    // Database separation (legacy sqlite/turso preserved; supabase target prepared)
    DATABASE_PROVIDER: z.enum(['sqlite', 'turso', 'supabase']).optional(),
    DB_PATH: z.preprocess(
      (v) => (v === undefined || String(v).trim() === '' ? 'data/poppy.sqlite' : String(v).trim()),
      z.string().min(1)
    ),
    TURSO_DATABASE_URL: optionalUrl(['libsql:', 'https:', 'http:']),
    TURSO_AUTH_TOKEN: optionalTrimmedString(),
    SUPABASE_URL: optionalUrl(['https:', 'http:']),
    SUPABASE_ANON_KEY: optionalTrimmedString(),
    SUPABASE_SERVICE_ROLE_KEY: optionalTrimmedString(),
    DATABASE_URL: optionalUrl(['postgres:', 'postgresql:']),

    // Gemini API
    GEMINI_PROVIDER_MODE: z.enum(['unconfigured', 'mock', 'live']).optional(),
    GEMINI_API_KEY: optionalTrimmedString(),
    GEMINI_MODEL: z.preprocess(
      (v) => (v === undefined || String(v).trim() === '' ? 'gemini-2.5-flash' : String(v).trim()),
      z.string().min(1)
    ),
    GEMINI_PAID_TIER_VERIFIED: parseBooleanFlag(false),

    // Gradium voice
    GRADIUM_PROVIDER_MODE: z.enum(['unconfigured', 'mock', 'live']).optional(),
    GRADIUM_API_KEY: optionalTrimmedString(),
    GRADIUM_API_BASE: optionalUrl(['https:', 'http:']).default('https://eu.api.gradium.ai/api'),
    GRADIUM_VOICE_ID: z.preprocess(
      (v) => (v === undefined || String(v).trim() === '' ? 'Bla6SbVMczYnOhfK' : String(v).trim()),
      z.string().min(1)
    ),
    GRADIUM_QUOTA_VERIFIED: parseBooleanFlag(false),

    // Real-time audio gateway (must never run on Vercel serverless)
    AUDIO_GATEWAY_TRANSPORT: z
      .enum(['rest_wav_fallback', 'websocket_gateway', 'webrtc_gateway'])
      .default('rest_wav_fallback'),
    AUDIO_GATEWAY_HOST_RUNTIME: z
      .enum(['local_node', 'persistent_container', 'livekit_cloud', 'vercel_serverless'])
      .default('local_node'),
    AUDIO_GATEWAY_URL: optionalUrl(['ws:', 'wss:', 'http:', 'https:']),

    // Inngest durable workflows
    INNGEST_PROVIDER_MODE: z.enum(['unconfigured', 'mock', 'live']).optional(),
    INNGEST_APP_ID: z.preprocess(
      (v) => (v === undefined || String(v).trim() === '' ? 'poppy-maintenance' : String(v).trim()),
      z.string().min(1)
    ),
    INNGEST_EVENT_KEY: optionalTrimmedString(),
    INNGEST_SIGNING_KEY: optionalTrimmedString(),
    INNGEST_BASE_URL: optionalUrl(['http:', 'https:']),

    // Push notifications (existing Web Push + FCM preserved)
    PUSH_PUBLIC_KEY: optionalTrimmedString(),
    PUSH_PRIVATE_KEY: optionalTrimmedString(),
    POPPY_FCM_PROJECT: optionalTrimmedString(),
    POPPY_FCM_CLIENT_EMAIL: optionalTrimmedString(),
    POPPY_FCM_PRIVATE_KEY: optionalTrimmedString(),

    // Feature flags (safe defaults — customer access & finance disabled)
    FEATURE_CUSTOMER_ACCESS: parseBooleanFlag(false),
    FEATURE_AI_TRIAGE: parseBooleanFlag(false),
    FEATURE_AUTONOMOUS_DISPATCH: parseBooleanFlag(false),
    FEATURE_GRADIUM_VOICE: parseBooleanFlag(true),
    FEATURE_GRADIUM_REALTIME_GATEWAY: parseBooleanFlag(false),
    FEATURE_INNGEST_WORKFLOWS: parseBooleanFlag(false),
    FEATURE_SUPABASE_PRIMARY: parseBooleanFlag(false),
    FEATURE_FINANCE_MODULE: parseBooleanFlag(false),
    OWNER_FINANCE_AUTHORIZATION: optionalTrimmedString(),
    FEATURE_DEMO_FIXTURES: parseBooleanFlag(false),

    // Default safe autonomy, budgets & kill switches
    AUTONOMY_MODE: z
      .enum(['routine_preauthorized_only', 'assist_only', 'disabled'])
      .default('routine_preauthorized_only'),
    AUTONOMY_MAX_AGENT_STEPS: parseIntField(8, 1, 25),
    AUTONOMY_MAX_DAILY_AI_TOKENS: parseIntField(250_000, 1_000, 50_000_000),
    AUTONOMY_MAX_DAILY_GRADIUM_CREDITS: parseIntField(5_000, 100, 5_000_000),
    AUTONOMY_MAX_PREAUTH_MAINTENANCE_CENTS: parseIntField(0, 0, 500_000),

    KILL_SWITCH_AUTONOMY: parseBooleanFlag(false),
    KILL_SWITCH_AI: parseBooleanFlag(false),
    KILL_SWITCH_VOICE: parseBooleanFlag(false),
    KILL_SWITCH_DISPATCH: parseBooleanFlag(false)
  })
  .superRefine((data, ctx) => {
    const appEnv: AppEnvironment =
      data.APP_ENV ?? (data.NODE_ENV === 'production' ? 'production' : 'local');

    if (appEnv === 'production' && data.NODE_ENV !== 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['NODE_ENV'],
        message: 'NODE_ENV must be "production" when APP_ENV is "production".'
      });
    }

    if (appEnv === 'local' && data.NODE_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['APP_ENV'],
        message: 'APP_ENV cannot be "local" when NODE_ENV is "production".'
      });
    }

    if (data.FEATURE_CUSTOMER_ACCESS) {
      if (appEnv !== 'production') {
        ctx.addIssue({
          code: 'custom',
          path: ['FEATURE_CUSTOMER_ACCESS'],
          message: 'Customer access may not be enabled in local or staging environments.'
        });
      }
      if (!data.COMMERCIAL_HOSTING_VERIFIED) {
        ctx.addIssue({
          code: 'custom',
          path: ['COMMERCIAL_HOSTING_VERIFIED'],
          message:
            'Customer access requires COMMERCIAL_HOSTING_VERIFIED=true (Vercel Hobby is strictly non-commercial).'
        });
      }
    }

    if (data.FEATURE_FINANCE_MODULE && data.OWNER_FINANCE_AUTHORIZATION !== 'EXPLICIT_OWNER_APPROVED') {
      ctx.addIssue({
        code: 'custom',
        path: ['FEATURE_FINANCE_MODULE'],
        message:
          'Finance/invoicing module is deferred by owner directive and cannot be enabled without explicit authorization.'
      });
    }

    if (data.FEATURE_DEMO_FIXTURES && appEnv === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['FEATURE_DEMO_FIXTURES'],
        message: 'Demo fixtures must remain disabled in production.'
      });
    }

    const dbProvider: DatabaseProviderKind =
      data.DATABASE_PROVIDER ??
      (data.SUPABASE_URL
        ? 'supabase'
        : data.TURSO_DATABASE_URL
          ? 'turso'
          : 'sqlite');

    if (dbProvider === 'turso' && (!data.TURSO_DATABASE_URL || !data.TURSO_AUTH_TOKEN)) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_PROVIDER'],
        message: 'Turso database provider requires both TURSO_DATABASE_URL and TURSO_AUTH_TOKEN.'
      });
    }

    if (
      dbProvider === 'supabase' &&
      (!data.SUPABASE_URL || !data.SUPABASE_ANON_KEY || (!data.SUPABASE_SERVICE_ROLE_KEY && !data.DATABASE_URL))
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_PROVIDER'],
        message:
          'Supabase database provider requires SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY (or DATABASE_URL).'
      });
    }

    if (data.FEATURE_SUPABASE_PRIMARY && dbProvider !== 'supabase') {
      ctx.addIssue({
        code: 'custom',
        path: ['FEATURE_SUPABASE_PRIMARY'],
        message: 'FEATURE_SUPABASE_PRIMARY requires DATABASE_PROVIDER=supabase with valid credentials.'
      });
    }

    if (
      data.AUDIO_GATEWAY_HOST_RUNTIME === 'vercel_serverless' &&
      data.AUDIO_GATEWAY_TRANSPORT !== 'rest_wav_fallback'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUDIO_GATEWAY_HOST_RUNTIME'],
        message:
          'Vercel serverless functions cannot host persistent WebSocket/WebRTC audio gateways; use a stateful container runtime or rest_wav_fallback.'
      });
    }

    if (
      (data.FEATURE_GRADIUM_REALTIME_GATEWAY || data.AUDIO_GATEWAY_TRANSPORT !== 'rest_wav_fallback') &&
      !data.AUDIO_GATEWAY_URL
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUDIO_GATEWAY_URL'],
        message: 'AUDIO_GATEWAY_URL is required when real-time audio gateway transport is enabled.'
      });
    }

    if (data.GEMINI_PROVIDER_MODE === 'live' && !data.GEMINI_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['GEMINI_API_KEY'],
        message: 'GEMINI_API_KEY is required when GEMINI_PROVIDER_MODE=live.'
      });
    }

    if (data.GRADIUM_PROVIDER_MODE === 'live' && !data.GRADIUM_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['GRADIUM_API_KEY'],
        message: 'GRADIUM_API_KEY is required when GRADIUM_PROVIDER_MODE=live.'
      });
    }

    if (
      (data.INNGEST_PROVIDER_MODE === 'live' || data.FEATURE_INNGEST_WORKFLOWS) &&
      appEnv !== 'local' &&
      (!data.INNGEST_EVENT_KEY || !data.INNGEST_SIGNING_KEY)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['INNGEST_EVENT_KEY'],
        message: 'INNGEST_EVENT_KEY and INNGEST_SIGNING_KEY are required for non-local Inngest workflows.'
      });
    }

    // SSRF guard on configured outbound service endpoints
    const outboundChecks: readonly {
      readonly key: 'GRADIUM_API_BASE' | 'SUPABASE_URL' | 'INNGEST_BASE_URL' | 'AUDIO_GATEWAY_URL';
      readonly value: string | undefined;
      readonly protocols: readonly string[];
    }[] = [
      { key: 'GRADIUM_API_BASE', value: data.GRADIUM_API_BASE, protocols: ['https:', 'http:'] },
      { key: 'SUPABASE_URL', value: data.SUPABASE_URL, protocols: ['https:', 'http:'] },
      { key: 'INNGEST_BASE_URL', value: data.INNGEST_BASE_URL, protocols: ['https:', 'http:'] },
      { key: 'AUDIO_GATEWAY_URL', value: data.AUDIO_GATEWAY_URL, protocols: ['wss:', 'ws:', 'https:', 'http:'] }
    ];
    for (const check of outboundChecks) {
      if (!check.value) continue;
      const res = validateSafeExternalUrl(check.value, {
        allowedProtocols: check.protocols,
        allowLocalhost: appEnv === 'local',
        requireTls: appEnv === 'production'
      });
      if (!res.ok) {
        ctx.addIssue({
          code: 'custom',
          path: [check.key],
          message: res.reason ?? 'Disallowed outbound URL.'
        });
      }
    }
  });

export interface PlatformConfig {
  readonly appEnv: AppEnvironment;
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly server: {
    readonly origin: string;
    readonly host: string;
    readonly port: number;
    readonly timezone: string;
    readonly officeEmailConfigured: boolean;
    readonly setupTokenConfigured: boolean;
    readonly commercialHostingVerified: boolean;
  };
  readonly database: {
    readonly provider: DatabaseProviderKind;
    readonly sqlitePath: string;
    readonly tursoConfigured: boolean;
    readonly supabaseConfigured: boolean;
    readonly postgresUrlConfigured: boolean;
  };
  readonly gemini: {
    readonly mode: ProviderMode;
    readonly model: string;
    readonly apiKeyConfigured: boolean;
    readonly paidTierVerified: boolean;
  };
  readonly gradium: {
    readonly mode: ProviderMode;
    readonly apiBase: string;
    readonly voiceId: string;
    readonly apiKeyConfigured: boolean;
    readonly quotaVerified: boolean;
  };
  readonly audioGateway: {
    readonly transport: AudioGatewayTransport;
    readonly hostRuntime: AudioGatewayRuntime;
    readonly url: string | null;
  };
  readonly inngest: {
    readonly mode: ProviderMode;
    readonly appId: string;
    readonly eventKeyConfigured: boolean;
    readonly signingKeyConfigured: boolean;
    readonly baseUrl: string | null;
  };
  readonly push: {
    readonly webPushConfigured: boolean;
    readonly fcmConfigured: boolean;
  };
  readonly featureFlags: {
    readonly customerAccessEnabled: boolean;
    readonly aiTriageEnabled: boolean;
    readonly autonomousDispatchEnabled: boolean;
    readonly gradiumVoiceEnabled: boolean;
    readonly gradiumRealtimeGatewayEnabled: boolean;
    readonly inngestWorkflowsEnabled: boolean;
    readonly supabasePrimaryEnabled: boolean;
    readonly financeModuleEnabled: boolean;
    readonly demoFixturesEnabled: boolean;
  };
  readonly autonomy: {
    readonly mode: AutonomyMode;
    readonly budgets: {
      readonly maxAgentSteps: number;
      readonly maxDailyAiTokens: number;
      readonly maxDailyGradiumCredits: number;
      readonly maxPreauthMaintenanceCents: number;
    };
    readonly killSwitches: {
      readonly autonomy: boolean;
      readonly ai: boolean;
      readonly voice: boolean;
      readonly dispatch: boolean;
    };
  };
}

export interface ConfigValidationErrorDetail {
  readonly path: string;
  readonly message: string;
}

export type ConfigValidationResult =
  | { readonly ok: true; readonly config: PlatformConfig }
  | { readonly ok: false; readonly errors: readonly ConfigValidationErrorDetail[] };

export function validatePlatformConfig(
  rawEnv: Readonly<Record<string, string | undefined>> = process.env
): ConfigValidationResult {
  const parsed = RawConfigSchema.safeParse(rawEnv);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.') || '(root)',
        message: issue.message
      }))
    };
  }

  const d = parsed.data;
  const appEnv: AppEnvironment = d.APP_ENV ?? (d.NODE_ENV === 'production' ? 'production' : 'local');
  const dbProvider: DatabaseProviderKind =
    d.DATABASE_PROVIDER ??
    (d.SUPABASE_URL ? 'supabase' : d.TURSO_DATABASE_URL ? 'turso' : 'sqlite');

  const geminiMode: ProviderMode = d.GEMINI_PROVIDER_MODE ?? (d.GEMINI_API_KEY ? 'live' : 'unconfigured');
  const gradiumMode: ProviderMode = d.GRADIUM_PROVIDER_MODE ?? (d.GRADIUM_API_KEY ? 'live' : 'unconfigured');
  const inngestMode: ProviderMode =
    d.INNGEST_PROVIDER_MODE ??
    (d.INNGEST_EVENT_KEY && d.INNGEST_SIGNING_KEY ? 'live' : 'unconfigured');

  return {
    ok: true,
    config: {
      appEnv,
      nodeEnv: d.NODE_ENV,
      server: {
        origin: d.ORIGIN ?? 'http://localhost:3100',
        host: d.HOST,
        port: d.PORT,
        timezone: d.POPPY_PROPERTY_TZ,
        officeEmailConfigured: Boolean(d.POPPY_OFFICE_EMAIL),
        setupTokenConfigured: Boolean(d.POPPY_SETUP_TOKEN),
        commercialHostingVerified: d.COMMERCIAL_HOSTING_VERIFIED
      },
      database: {
        provider: dbProvider,
        sqlitePath: d.DB_PATH,
        tursoConfigured: Boolean(d.TURSO_DATABASE_URL && d.TURSO_AUTH_TOKEN),
        supabaseConfigured: Boolean(
          d.SUPABASE_URL && d.SUPABASE_ANON_KEY && (d.SUPABASE_SERVICE_ROLE_KEY || d.DATABASE_URL)
        ),
        postgresUrlConfigured: Boolean(d.DATABASE_URL)
      },
      gemini: {
        mode: geminiMode,
        model: d.GEMINI_MODEL,
        apiKeyConfigured: Boolean(d.GEMINI_API_KEY),
        paidTierVerified: d.GEMINI_PAID_TIER_VERIFIED
      },
      gradium: {
        mode: gradiumMode,
        apiBase: (d.GRADIUM_API_BASE ?? 'https://eu.api.gradium.ai/api').replace(/\/+$/, ''),
        voiceId: d.GRADIUM_VOICE_ID,
        apiKeyConfigured: Boolean(d.GRADIUM_API_KEY),
        quotaVerified: d.GRADIUM_QUOTA_VERIFIED
      },
      audioGateway: {
        transport: d.AUDIO_GATEWAY_TRANSPORT,
        hostRuntime: d.AUDIO_GATEWAY_HOST_RUNTIME,
        url: d.AUDIO_GATEWAY_URL ?? null
      },
      inngest: {
        mode: inngestMode,
        appId: d.INNGEST_APP_ID,
        eventKeyConfigured: Boolean(d.INNGEST_EVENT_KEY),
        signingKeyConfigured: Boolean(d.INNGEST_SIGNING_KEY),
        baseUrl: d.INNGEST_BASE_URL ?? null
      },
      push: {
        webPushConfigured: Boolean(d.PUSH_PUBLIC_KEY && d.PUSH_PRIVATE_KEY),
        fcmConfigured: Boolean(d.POPPY_FCM_PROJECT && d.POPPY_FCM_CLIENT_EMAIL && d.POPPY_FCM_PRIVATE_KEY)
      },
      featureFlags: {
        customerAccessEnabled: d.FEATURE_CUSTOMER_ACCESS,
        aiTriageEnabled: d.FEATURE_AI_TRIAGE,
        autonomousDispatchEnabled: d.FEATURE_AUTONOMOUS_DISPATCH,
        gradiumVoiceEnabled: d.FEATURE_GRADIUM_VOICE,
        gradiumRealtimeGatewayEnabled: d.FEATURE_GRADIUM_REALTIME_GATEWAY,
        inngestWorkflowsEnabled: d.FEATURE_INNGEST_WORKFLOWS,
        supabasePrimaryEnabled: d.FEATURE_SUPABASE_PRIMARY,
        financeModuleEnabled: d.FEATURE_FINANCE_MODULE,
        demoFixturesEnabled: d.FEATURE_DEMO_FIXTURES
      },
      autonomy: {
        mode: d.AUTONOMY_MODE,
        budgets: {
          maxAgentSteps: d.AUTONOMY_MAX_AGENT_STEPS,
          maxDailyAiTokens: d.AUTONOMY_MAX_DAILY_AI_TOKENS,
          maxDailyGradiumCredits: d.AUTONOMY_MAX_DAILY_GRADIUM_CREDITS,
          maxPreauthMaintenanceCents: d.AUTONOMY_MAX_PREAUTH_MAINTENANCE_CENTS
        },
        killSwitches: {
          autonomy: d.KILL_SWITCH_AUTONOMY,
          ai: d.KILL_SWITCH_AI,
          voice: d.KILL_SWITCH_VOICE,
          dispatch: d.KILL_SWITCH_DISPATCH
        }
      }
    }
  };
}

export function parsePlatformConfig(
  rawEnv: Readonly<Record<string, string | undefined>> = process.env
): PlatformConfig {
  const result = validatePlatformConfig(rawEnv);
  if (!result.ok) {
    const details = result.errors.map((err) => `${err.path}: ${err.message}`).join('; ');
    throw new Error(`Invalid Poppy platform configuration: ${details}`);
  }
  return result.config;
}

/**
 * Produces a strictly secret-free configuration summary safe for logs and readiness endpoints.
 * Raw secret values are never stored in PlatformConfig and therefore cannot be printed here.
 */
export function summarizeSafeConfig(config: PlatformConfig): PlatformConfig {
  return structuredClone(config);
}
