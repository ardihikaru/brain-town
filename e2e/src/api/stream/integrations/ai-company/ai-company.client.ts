import { streams } from '@config/targets';
import { SseConnection, type SseConnectOptions } from '@api/stream/events/events.client';

/** The public /events stream narrowed to the AI Company: `?replay=N&kind=ai` (newest N events, oldest first). */
export class AiCompanyClient {
  /** The connection must be closed by the caller (see `setupAiCompany`, which registers it). */
  replay(count: number, options: SseConnectOptions = {}): Promise<SseConnection> {
    const url = new URL(streams.publicEvents.url);
    url.searchParams.set('replay', String(count));
    url.searchParams.set('kind', 'ai');
    return SseConnection.connect(url.toString(), options);
  }
}
