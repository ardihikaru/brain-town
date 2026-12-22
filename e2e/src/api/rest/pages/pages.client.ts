import type { APIRequestContext, APIResponse } from '@playwright/test';
import { BaseApiClient } from '@api/core/base-api-client';
import { restServices } from '@config/targets';

/** The served HTML pages: the town at `/` and the back-office at `/backoffice/`. */
export const pagePaths = { town: '/', backoffice: '/backoffice/' } as const;

/** The origin the HTML files carry in their meta tags; production serves it unchanged. */
export const PRODUCTION_ORIGIN = 'https://town.mfardiansyah.id';

export interface PageRequestOptions {
  /** Sent as the `Host` header. Only ever sent to the local stack; the connection target never changes. */
  host?: string;
  /** Sent as `X-Forwarded-Proto`. */
  proto?: 'http' | 'https';
  /** `Accept-Encoding` request header; defaults to `gzip`. */
  acceptEncoding?: string;
  /** Extra request headers, e.g. `If-None-Match`. */
  headers?: Record<string, string>;
}

/** GET of a served page with custom request headers. Returns the raw response (status, headers, body). */
export class PagesClient extends BaseApiClient {
  constructor(request: APIRequestContext) {
    super(request, restServices.ingest.baseURL);
  }

  /** `scheme://host[:port]` of the local stack as the suite reaches it (what the default Host header says). */
  get localOrigin(): string {
    return this.baseURL.replace(/\/+$/, '');
  }

  fetchPage(path: string, options: PageRequestOptions = {}): Promise<APIResponse> {
    const headers: Record<string, string> = { 'Accept-Encoding': options.acceptEncoding ?? 'gzip' };
    if (options.host) headers['Host'] = options.host;
    if (options.proto) headers['X-Forwarded-Proto'] = options.proto;
    return this.request.get(this.url(path), { headers: { ...headers, ...options.headers }, maxRedirects: 0 });
  }
}

/** Request headers for a conditional GET from the validators of a previous response: ETag first, else Last-Modified. */
export function conditionalHeaders(responseHeaders: Record<string, string>): Record<string, string> {
  const etag = responseHeaders['etag'];
  if (etag) return { 'If-None-Match': etag };
  const modified = responseHeaders['last-modified'];
  return modified ? { 'If-Modified-Since': modified } : {};
}

export interface MetaUrls {
  ogUrl?: string;
  ogImage?: string;
  twitterImage?: string;
}

function metaContent(html: string, attr: 'property' | 'name', key: string): string | undefined {
  const tag = new RegExp(`<meta\\s+${attr}="${key}"\\s+content="([^"]*)"`).exec(html);
  return tag?.[1];
}

/** The URLs in the share-preview meta tags of a page. */
export function metaUrls(html: string): MetaUrls {
  return {
    ogUrl: metaContent(html, 'property', 'og:url'),
    ogImage: metaContent(html, 'property', 'og:image'),
    twitterImage: metaContent(html, 'name', 'twitter:image'),
  };
}
