import type { APIRequestContext, APIResponse } from '@playwright/test';
import { BaseApiClient } from '@api/core/base-api-client';
import { restServices } from '@config/targets';

export interface GitlabSendOptions {
  /** The webhook secret (`whsec_…`) sent as X-Gitlab-Token. */
  secret: string;
  /** Idempotency-Key: stable across GitLab's retries and Resend (409 on repeat). Omit with `eventUuid` for the fallback. */
  idempotencyKey?: string;
  /** X-Gitlab-Event-UUID: the fallback delivery id when there is no Idempotency-Key. */
  eventUuid?: string;
  /** X-Gitlab-Webhook-UUID: constant per hook; the town must never use it as a delivery id. */
  webhookUuid?: string;
  /** Replaces the secret in X-Gitlab-Token, to send a wrong one. */
  token?: string;
  /** Sends no X-Gitlab-Token header at all. */
  noToken?: boolean;
  /** Defaults to application/json; anything else is 415. */
  contentType?: string;
}

/**
 * POST /ingest/gitlab/{id}: a GitLab project webhook. There is no signature; GitLab sends the secret token as
 * plain text in X-Gitlab-Token. The delivery id comes from Idempotency-Key, else X-Gitlab-Event-UUID.
 */
export class GitlabClient extends BaseApiClient {
  constructor(request: APIRequestContext) {
    super(request, restServices.ingest.baseURL);
  }

  /** `body` is JSON-encoded unless it is already a string. */
  send(path: string, event: string, body: unknown, options: GitlabSendOptions): Promise<APIResponse> {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    const headers: Record<string, string> = {
      'content-type': options.contentType ?? 'application/json',
      'x-gitlab-event': event,
      'x-gitlab-instance': 'https://gitlab.example.com',
    };
    if (!options.noToken) headers['x-gitlab-token'] = options.token ?? options.secret;
    if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;
    if (options.eventUuid) headers['x-gitlab-event-uuid'] = options.eventUuid;
    if (options.webhookUuid) headers['x-gitlab-webhook-uuid'] = options.webhookUuid;
    return this.post(path, { data: raw, headers });
  }
}
