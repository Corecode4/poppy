import {
  FunctionCallingConfigMode,
  GoogleGenAI,
  ThinkingLevel,
  type Content,
  type FunctionDeclaration
} from '@google/genai';

export interface AgentModelToolCall {
  readonly id?: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface AgentModelTurnInput {
  readonly systemInstruction: string;
  readonly contents: readonly Content[];
  readonly functionDeclarations: readonly FunctionDeclaration[];
  readonly maxOutputTokens: number;
  readonly abortSignal?: AbortSignal;
}

export interface AgentModelTurnOutput {
  readonly modelName: string;
  readonly mode: 'live' | 'mock';
  readonly text: string;
  readonly modelContent?: Content;
  readonly functionCalls: readonly AgentModelToolCall[];
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
  };
}

export interface AgentModelClient {
  readonly mode: 'live' | 'mock';
  readonly modelName: string;
  generateTurn(input: AgentModelTurnInput): Promise<AgentModelTurnOutput>;
}

export interface GeminiCredentialVerification {
  readonly verified: boolean;
  readonly mode: 'live' | 'unconfigured';
  readonly model: string;
  readonly modelDisplayName?: string;
  readonly inputTokenLimit?: number;
  readonly outputTokenLimit?: number;
  readonly warning: string;
  readonly error?: string;
}

/**
 * Conservative USD cost estimate for run-level budget caps (subject to official Gemini API pricing).
 */
export function estimateGeminiCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number
): number {
  const isPro = /pro/i.test(model);
  const inputRatePerMillion = isPro ? 2.5 : 0.35;
  const outputRatePerMillion = isPro ? 10.0 : 1.05;
  return (
    (Math.max(0, inputTokens) / 1_000_000) * inputRatePerMillion +
    (Math.max(0, outputTokens) / 1_000_000) * outputRatePerMillion
  );
}

export async function verifyLiveGeminiCredentials(params: {
  readonly apiKey?: string;
  readonly model: string;
}): Promise<GeminiCredentialVerification> {
  const warning =
    'Consumer Google AI Ultra/Pro subscriptions do NOT cover Gemini API billing or grant unlimited requests. Verify paid API tier and DPA before customer data.';
  const apiKey = String(params.apiKey || '').trim();
  if (!apiKey) {
    return {
      verified: false,
      mode: 'unconfigured',
      model: params.model,
      warning,
      error: 'GEMINI_API_KEY is not configured.'
    };
  }

  try {
    const ai = new GoogleGenAI({ apiKey });
    const modelInfo = await ai.models.get({ model: params.model });
    return {
      verified: true,
      mode: 'live',
      model: modelInfo.name ?? params.model,
      modelDisplayName: modelInfo.displayName,
      inputTokenLimit: modelInfo.inputTokenLimit,
      outputTokenLimit: modelInfo.outputTokenLimit,
      warning
    };
  } catch (error) {
    return {
      verified: false,
      mode: 'live',
      model: params.model,
      warning,
      error: error instanceof Error ? error.message : 'Failed to verify Gemini API credentials.'
    };
  }
}

export function createLiveGeminiModelClient(params: {
  readonly apiKey: string;
  readonly model: string;
  readonly temperature?: number;
}): AgentModelClient {
  const apiKey = params.apiKey.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is required to create a live Gemini model client.');
  }
  const ai = new GoogleGenAI({ apiKey });

  return {
    mode: 'live',
    modelName: params.model,
    async generateTurn(input: AgentModelTurnInput): Promise<AgentModelTurnOutput> {
      const response = await ai.models.generateContent({
        model: params.model,
        contents: [...input.contents],
        config: {
          systemInstruction: input.systemInstruction,
          temperature: params.temperature ?? 0.1,
          ...(params.model.startsWith('gemini-3.1-flash-lite') && { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } }),
          maxOutputTokens: input.maxOutputTokens,
          abortSignal: input.abortSignal,
          ...(input.functionDeclarations.length > 0
            ? {
                tools: [{ functionDeclarations: [...input.functionDeclarations] }],
                toolConfig: {
                  functionCallingConfig: {
                    mode: FunctionCallingConfigMode.AUTO
                  }
                }
              }
            : {})
        }
      });

      const functionCalls: AgentModelToolCall[] = (response.functionCalls ?? [])
        .filter((call): call is typeof call & { name: string } => Boolean(call.name))
        .map((call) => ({
          id: call.id,
          name: call.name,
          args:
            call.args && typeof call.args === 'object'
              ? (call.args as Record<string, unknown>)
              : {}
        }));

      const inputTokens = Number(response.usageMetadata?.promptTokenCount ?? 0);
      const outputTokens = Number(response.usageMetadata?.candidatesTokenCount ?? 0);

      return {
        modelName: response.modelVersion ?? params.model,
        mode: 'live',
        text: response.text ?? '',
        modelContent: response.candidates?.[0]?.content,
        functionCalls,
        usage: { inputTokens, outputTokens }
      };
    }
  };
}
