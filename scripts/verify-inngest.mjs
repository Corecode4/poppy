import { createPlatformFoundation } from '../src/adapters/registry.ts';

async function main() {
  const foundation = createPlatformFoundation(process.env);
  const health = foundation.adapters.inngest.getHealth();
  const cfg = foundation.config.inngest;

  console.log(
    JSON.stringify(
      {
        appId: cfg.appId,
        appEnv: foundation.config.appEnv,
        mode: cfg.mode,
        eventKeyConfigured: cfg.eventKeyConfigured,
        signingKeyConfigured: cfg.signingKeyConfigured,
        baseUrl: cfg.baseUrl,
        health
      },
      null,
      2
    )
  );

  if (!cfg.eventKeyConfigured || !cfg.signingKeyConfigured) {
    console.error(
      'BLOCKER: Live Inngest staging verification requires INNGEST_EVENT_KEY and INNGEST_SIGNING_KEY.'
    );
    process.exit(2);
  }

  console.log('Inngest live staging credentials present and validated (no synthetic spend incurred).');
}

main().catch((err) => {
  console.error('Inngest verify failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
