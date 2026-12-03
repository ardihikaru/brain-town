import { z } from 'zod';
import { IntegrationSchema } from '@api/rest/admin/admin.schemas';

/** `whsec_` + 32 random bytes, base64url without padding; the same generator as GitHub. */
export const GITLAB_SECRET_PATTERN = /^whsec_[A-Za-z0-9_-]{43}$/;
const SecretSchema = z.string().regex(GITLAB_SECRET_PATTERN);

/** The 202 outcomes of a delivery. */
export const GitlabAcceptedSchema = z.object({ status: z.literal('accepted') }).strict();
export const GitlabIgnoredSchema = z.object({ status: z.literal('ignored') }).strict();
export const GitlabSkippedSchema = z.object({ status: z.literal('skipped') }).strict();

/** POST /api/admin/integrations with kind gitlab: the secret comes back as `token`. */
export const CreatedGitlabIntegrationSchema = z
  .object({
    integration: IntegrationSchema,
    token: SecretSchema,
    ingestPath: z.string().regex(/^\/ingest\/gitlab\/gitlab-[0-9a-f]{6}$/),
  })
  .strict();
export const GitlabRevealedSecretSchema = z.object({ secret: SecretSchema }).strict();
export const GitlabRotatedSecretSchema = z.object({ token: SecretSchema }).strict();

/** The town envelope stored and pushed for a GitLab delivery (never the GitLab payload itself). */
export const GitlabEnvelopeSchema = z
  .object({
    id: z.string().startsWith('gl-'),
    type: z.string(),
    at: z.iso.datetime(),
    org: z.string(),
    product: z
      .object({ key: z.string(), name: z.string(), visibility: z.enum(['public', 'hidden']) })
      .strict()
      .optional(),
    task: z
      .object({ id: z.string(), kind: z.enum(['issue', 'pr']), title: z.string().optional() })
      .strict()
      .optional(),
    data: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type GitlabEnvelope = z.infer<typeof GitlabEnvelopeSchema>;

/** A /events message from GitLab: the public event with a typed payload. */
export const GitlabPublicEventSchema = z
  .object({
    seq: z.number().int().positive(),
    id: z.string(),
    type: z.string(),
    source: z.literal('gitlab'),
    at: z.iso.datetime(),
    payload: GitlabEnvelopeSchema,
  })
  .strict();
export type GitlabPublicEvent = z.infer<typeof GitlabPublicEventSchema>;
