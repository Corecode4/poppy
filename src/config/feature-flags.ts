import type { PlatformConfig } from './env.ts';

export type FeatureFlagName = keyof PlatformConfig['featureFlags'];

export type PlatformFeatureFlags = PlatformConfig['featureFlags'];

export function getFeatureFlags(config: PlatformConfig): PlatformFeatureFlags {
  return { ...config.featureFlags };
}

export function isFeatureEnabled(
  config: PlatformConfig,
  flag: FeatureFlagName
): boolean {
  // Hard guard: customer access is never enabled outside verified commercial production.
  if (flag === 'customerAccessEnabled') {
    return (
      config.featureFlags.customerAccessEnabled &&
      config.appEnv === 'production' &&
      config.server.commercialHostingVerified
    );
  }
  // Hard guard: finance module remains off unless explicitly authorized at config time.
  if (flag === 'financeModuleEnabled') {
    return config.featureFlags.financeModuleEnabled;
  }
  // Kill switch cross-checks so feature flags cannot bypass operational stops.
  if (flag === 'aiTriageEnabled' && (config.autonomy.killSwitches.ai || config.autonomy.killSwitches.autonomy)) {
    return false;
  }
  if (
    (flag === 'gradiumVoiceEnabled' || flag === 'gradiumRealtimeGatewayEnabled') &&
    config.autonomy.killSwitches.voice
  ) {
    return false;
  }
  if (
    flag === 'autonomousDispatchEnabled' &&
    (config.autonomy.killSwitches.dispatch || config.autonomy.killSwitches.autonomy)
  ) {
    return false;
  }
  return config.featureFlags[flag];
}
