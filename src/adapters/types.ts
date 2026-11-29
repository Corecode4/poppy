import type { AgentModelClient } from '../agent/gemini-client.ts';

export type AdapterStatus = 'live' | 'mock' | 'disabled' | 'unconfigured' | 'legacy_bridge';

export interface ProviderHealth {
  readonly provider: string;
  readonly plane: 'data' | 'trusted_backend' | 'durable_jobs' | 'realtime_audio';
  readonly status: AdapterStatus;
  readonly ready: boolean;
  readonly commercialVerified: boolean;
  readonly summary: string;
  readonly blockers: readonly string[];
}

export interface DatabaseAdapter {
  readonly kind: 'sqlite' | 'turso' | 'supabase';
  getHealth(): ProviderHealth;
}

export interface GeminiAdapter {
  readonly model: string;
  getHealth(): ProviderHealth;
  verifyCredentials(): Promise<{
    readonly verified: boolean;
    readonly mode: 'live' | 'unconfigured' | 'mock';
    readonly model: string;
    readonly warning: string;
    readonly error?: string;
  }>;
  createModelClient(): AgentModelClient;
}

export interface LiveAsrStreamHandle {
  sendPcm24kBase64(pcmBase64: string): void;
  finish(): Promise<{ readonly text: string }>;
  abort(): void;
}

export interface GradiumAdapter {
  readonly enabled: boolean;
  getHealth(): ProviderHealth;
  estimateTtsCredits(text: string): number;
  estimateSttCredits(durationSeconds: number): number;
  synthesizeWav(params: { readonly text: string; readonly language?: string }): Promise<{
    readonly buffer: Buffer;
    readonly contentType: 'audio/wav';
    readonly estimatedCredits: number;
  }>;
  synthesizePcmStream?(params: {
    readonly text: string;
    readonly language?: string;
    readonly abortSignal?: AbortSignal;
    readonly onChunk: (pcmChunk: Buffer, sampleRate: number) => void;
  }): Promise<{
    readonly sampleRate: number;
    readonly estimatedCredits: number;
    readonly firstChunkMs: number;
  }>;
  transcribeAudioBuffer(params: {
    readonly audioBase64: string;
    readonly language?: string;
    readonly inputFormat?: 'wav' | 'pcm';
  }): Promise<{ readonly text: string }>;
  openLiveAsrStream?(params: {
    readonly language?: string;
    readonly onPartialText?: (partial: string) => void;
  }): LiveAsrStreamHandle;
}

export interface InngestAdapter {
  readonly appId: string;
  getHealth(): ProviderHealth;
  enqueueEvent(event: {
    readonly name: string;
    readonly idempotencyKey: string;
    readonly data: Record<string, unknown>;
  }): Promise<{
    readonly accepted: boolean;
    readonly mode: AdapterStatus;
    readonly externalReference?: string;
    readonly reason: string;
  }>;
  getMockEvents?(): readonly {
    readonly name: string;
    readonly idempotencyKey: string;
    readonly data: Record<string, unknown>;
    readonly externalReference: string;
  }[];
}

export interface AudioGatewayAdapter {
  getHealth(): ProviderHealth;
}
