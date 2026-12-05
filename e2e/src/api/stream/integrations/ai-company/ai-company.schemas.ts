import { z } from 'zod';

/**
 * The raw envelope Brain Town stores for an AI Company delivery (admin events, `raw`): rebuilt by the receiver, so only
 * these keys. Strict on purpose: a prompt, a text or any other extra key fails the contract.
 */
export const AiRawSchema = z.strictObject({
  id: z.string().min(1),
  type: z.enum(['ai.request.started', 'ai.request.finished']),
  at: z.iso.datetime(),
  product: z.literal('@ai-company'),
  org: z.string().optional(),
  data: z.record(z.string(), z.unknown()),
});
export type AiRaw = z.infer<typeof AiRawSchema>;
