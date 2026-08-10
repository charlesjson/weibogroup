/** Wire protocols supported by the LLM transport boundary. */
export const LLM_PROTOCOLS = ['chat-completions', 'responses', 'anthropic-messages'] as const;

export type LlmTransportProtocol = (typeof LLM_PROTOCOLS)[number];

export function isLlmTransportProtocol(value: unknown): value is LlmTransportProtocol {
  return typeof value === 'string' && (LLM_PROTOCOLS as readonly string[]).includes(value);
}

/** Strictly validate a configured protocol; there is no implicit fallback. */
export function parseLlmTransportProtocol(value: unknown, name = 'LLM_PROTOCOL'): LlmTransportProtocol {
  if (isLlmTransportProtocol(value)) return value;
  throw new Error(`${name} must be one of ${LLM_PROTOCOLS.join(', ')}; got ${String(value)}`);
}
