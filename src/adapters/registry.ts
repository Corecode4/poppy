import {
  parsePlatformConfig,
  summarizeSafeConfig,
  type PlatformConfig
} from '../config/env.ts';
import { getFeatureFlags, isFeatureEnabled, type FeatureFlagName } from '../config/feature-flags.ts';
import {
  AUTONOMY_POLICY_VERSION,
  RuntimeKillSwitchStore,
  createAutonomyContext,
  evaluateAutonomyAction,
  type AutonomyDecision,
  type AutonomyEvaluationRequest
} from '../policy/autonomy.ts';
import { createAudioGatewayAdapter } from './audio-gateway.ts';
import { createDatabaseAdapter } from './database.ts';
import { createGeminiAdapter } from './gemini.ts';
import { createGradiumAdapter } from './gradium.ts';
import { createInngestAdapter } from './inngest.ts';
import type {
  AudioGatewayAdapter,
  DatabaseAdapter,
  GeminiAdapter,
  GradiumAdapter,
  InngestAdapter,
  ProviderHealth
} from './types.ts';

export interface PlatformReadinessReport {
  readonly appEnv: PlatformConfig['appEnv'];
  readonly customerAccessEnabled: boolean;
  readonly financeModuleDeferred: boolean;
  readonly autonomyPolicyVersion: string;
  readonly autonomyMode: PlatformConfig['autonomy']['mode'];
  readonly killSwitches: PlatformConfig['autonomy']['killSwitches'];
  readonly budgets: PlatformConfig['autonomy']['budgets'];
  readonly featureFlags: PlatformConfig['featureFlags'];
  readonly providers: readonly ProviderHealth[];
}

export interface PlatformFoundation {
  readonly config: PlatformConfig;
  readonly killSwitches: RuntimeKillSwitchStore;
  readonly adapters: {
    readonly database: DatabaseAdapter;
    readonly gemini: GeminiAdapter;
    readonly gradium: GradiumAdapter;
    readonly inngest: InngestAdapter;
    readonly audioGateway: AudioGatewayAdapter;
  };
  isFeatureEnabled(flag: FeatureFlagName): boolean;
  evaluateAutonomy(request: AutonomyEvaluationRequest): AutonomyDecision;
  getReadinessReport(): PlatformReadinessReport;
  getSafeConfig(): PlatformConfig;
}

export function createPlatformFoundation(
  rawEnv: Readonly<Record<string, string | undefined>> = process.env,
  options: {
    readonly fetchImpl?: typeof fetch;
    readonly finalizeWav?: (buffer: Buffer) => Buffer;
  } = {}
): PlatformFoundation {
  const config = parsePlatformConfig(rawEnv);
  const killSwitches = new RuntimeKillSwitchStore(config.autonomy.killSwitches);

  const adapters = {
    database: createDatabaseAdapter(config),
    gemini: createGeminiAdapter(config, rawEnv, killSwitches),
    gradium: createGradiumAdapter(config, rawEnv, killSwitches, {
      fetchImpl: options.fetchImpl,
      finalizeWav: options.finalizeWav
    }),
    inngest: createInngestAdapter(config, rawEnv, killSwitches),
    audioGateway: createAudioGatewayAdapter(config, killSwitches)
  };

  return {
    config,
    killSwitches,
    adapters,
    isFeatureEnabled(flag: FeatureFlagName): boolean {
      const effectiveConfig: PlatformConfig = {
        ...config,
        autonomy: {
          ...config.autonomy,
          killSwitches: killSwitches.getState()
        }
      };
      return isFeatureEnabled(effectiveConfig, flag);
    },
    evaluateAutonomy(request: AutonomyEvaluationRequest): AutonomyDecision {
      return evaluateAutonomyAction(request, createAutonomyContext(config, killSwitches));
    },
    getReadinessReport(): PlatformReadinessReport {
      const activeKillSwitches = killSwitches.getState();
      return {
        appEnv: config.appEnv,
        customerAccessEnabled: isFeatureEnabled(config, 'customerAccessEnabled'),
        financeModuleDeferred: !config.featureFlags.financeModuleEnabled,
        autonomyPolicyVersion: AUTONOMY_POLICY_VERSION,
        autonomyMode: config.autonomy.mode,
        killSwitches: activeKillSwitches,
        budgets: { ...config.autonomy.budgets },
        featureFlags: getFeatureFlags(config),
        providers: [
          adapters.database.getHealth(),
          adapters.gemini.getHealth(),
          adapters.gradium.getHealth(),
          adapters.inngest.getHealth(),
          adapters.audioGateway.getHealth()
        ]
      };
    },
    getSafeConfig(): PlatformConfig {
      return summarizeSafeConfig(config);
    }
  };
}
