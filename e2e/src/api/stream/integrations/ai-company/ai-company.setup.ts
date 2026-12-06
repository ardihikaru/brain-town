import type { SseConnection } from '@api/stream/events/events.client';
import { AdminEventListSchema, AdminEventSchema, type AdminEvent } from '@api/rest/admin/admin.schemas';
import { expectJson } from '@api/core/assertions';
import type { AdminClient } from '@api/rest/admin/admin.client';
import { AiCompanyClient } from './ai-company.client';

export interface AiCompanyTarget {
  /** Opens `/events?replay=N&kind=ai` and closes it after the test. */
  readonly replay: (count: number) => Promise<SseConnection>;
}

export function setupAiCompany({
  cleanup,
}: {
  cleanup: { add: (task: () => Promise<unknown>) => void };
}): AiCompanyTarget {
  const client = new AiCompanyClient();
  return {
    replay: async (count) => {
      const connection = await client.replay(count);
      cleanup.add(() => Promise.resolve(connection.close()));
      return connection;
    },
  };
}

/** Stored deliveries of one integration (newest first, at most 500), optionally narrowed by type or delivery. */
export async function deliveriesOf(
  adminApi: AdminClient,
  integration: string,
  query: { type?: string; delivery?: 'ok' | 'rejected' } = {},
): Promise<AdminEvent[]> {
  return expectJson(await adminApi.events({ integration, limit: 500, ...query }), AdminEventListSchema);
}

/** Waits (bounded, default 10 s) for the accepted delivery of envelope `id` on `integration` on the admin stream. */
export function awaitDelivery(stream: SseConnection, integration: string, id: string): Promise<AdminEvent> {
  return stream.waitForJson(AdminEventSchema, (e) => e.integration === integration && e.id === id);
}
