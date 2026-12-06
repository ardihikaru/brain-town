import { uniqueId } from '@utils/unique';

/**
 * AI Company envelopes, shaped like the real senders (docs/integrations/ai-company.md, "When to send"): ids as the
 * contract has them, `data` limited to the allowlist unless a test adds keys on purpose.
 */
export const AI_SERVICES = ['ai', 'stt', 'tts'] as const;
export type AiService = (typeof AI_SERVICES)[number];

export const AI_TYPES = ['ai.request.started', 'ai.request.finished'] as const;

export interface AiEnvelope {
  id: string;
  /** One of AI_TYPES (a string so negative tests can send another). */
  type: string;
  at: string;
  data: Record<string, unknown>;
}

interface Parts {
  service: AiService;
  /** The opaque, sender-generated request id (1 to 64 of A-Za-z0-9_-). */
  request: string;
  operation: string;
}

const OPERATION_OF: Record<AiService, string> = { ai: 'chat', stt: 'transcribe', tts: 'synthesize' };

/** The unique identity of one request as a sender would know it. */
export function buildRequestParts(service: AiService = 'ai', overrides: Partial<Parts> = {}): Parts {
  return { service, request: uniqueId('req'), operation: OPERATION_OF[service], ...overrides };
}

function now(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** An ISO timestamp `minutes` in the past, to backdate an event's `at`. */
export function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

type Override = Partial<Omit<AiEnvelope, 'data'>> & { data?: Record<string, unknown> };

/** `ai.request.started`: id `ai-<service>-<request>-s`. */
export function buildAiStarted(parts: Parts = buildRequestParts(), overrides: Override = {}): AiEnvelope {
  return {
    id: `ai-${parts.service}-${parts.request}-s`,
    type: 'ai.request.started',
    at: now(),
    data: {
      service: parts.service,
      request: parts.request,
      operation: parts.operation,
      provider: 'claude',
      model: 'claude-sonnet-5',
    },
    ...overrides,
  };
}

/** `ai.request.finished`: id `ai-<service>-<request>-f`. */
export function buildAiFinished(parts: Parts = buildRequestParts(), overrides: Override = {}): AiEnvelope {
  return {
    id: `ai-${parts.service}-${parts.request}-f`,
    type: 'ai.request.finished',
    at: now(),
    data: {
      service: parts.service,
      request: parts.request,
      status: 'ok',
      durationMs: 1840,
      operation: parts.operation,
      provider: 'claude',
      model: 'claude-sonnet-5',
    },
    ...overrides,
  };
}

/** A copy of `data` without `key`. */
export function without(data: Record<string, unknown>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).filter(([k]) => k !== key));
}
