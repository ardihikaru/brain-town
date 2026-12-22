import { test, expect } from '@fixtures';
import {
  PagesClient,
  PRODUCTION_ORIGIN,
  conditionalHeaders,
  metaUrls,
  pagePaths,
  type PageRequestOptions,
} from '@api/rest/pages/pages.client';
import { uniqueId } from '@utils/unique';
import { Tag } from '@utils/tags';

// The nginx web container serves the town and the back-office as static HTML. These tests read only, so they are
// parallel-safe. Host and X-Forwarded-Proto are sent to the local stack only; the connection target never changes.

interface PageCase {
  name: string;
  path: string;
  /** Test case ids: headers, 304 local, 304 production host, production host unchanged, rewritten, scheme, identity. */
  ids: readonly [string, string, string, string, string, string, string];
  /** Meta tags this page carries (the back-office has only og:image). */
  hasOgUrl: boolean;
  hasTwitterImage: boolean;
}

const PAGES: readonly PageCase[] = [
  {
    name: 'town',
    path: pagePaths.town,
    ids: ['TC-PAGE-001', 'TC-PAGE-002', 'TC-PAGE-003', 'TC-PAGE-004', 'TC-PAGE-005', 'TC-PAGE-006', 'TC-PAGE-007'],
    hasOgUrl: true,
    hasTwitterImage: true,
  },
  {
    name: 'back-office',
    path: pagePaths.backoffice,
    ids: ['TC-PAGE-011', 'TC-PAGE-012', 'TC-PAGE-013', 'TC-PAGE-014', 'TC-PAGE-015', 'TC-PAGE-016', 'TC-PAGE-017'],
    hasOgUrl: false,
    hasTwitterImage: false,
  },
];

const PRODUCTION: PageRequestOptions = { host: new URL(PRODUCTION_ORIGIN).host, proto: 'https' };

for (const page of PAGES) {
  test.describe(`served page headers · ${page.name} (${page.path})`, () => {
    let pages: PagesClient;

    test.beforeEach(async ({ apiContextFor }) => {
      pages = new PagesClient(await apiContextFor('anonymous'));
    });

    /** Asserts the share-preview URLs of `html` all start with `origin` (only the tags this page carries). */
    function expectOrigins(html: string, origin: string): void {
      const urls = metaUrls(html);
      expect(urls.ogImage, 'og:image').toBe(`${origin}/brand/og.png`);
      if (page.hasOgUrl) expect(urls.ogUrl, 'og:url').toBe(`${origin}/`);
      if (page.hasTwitterImage) expect(urls.twitterImage, 'twitter:image').toBe(`${origin}/brand/og.png`);
    }

    test(
      `answers no-cache, a validator, gzip and Vary: Accept-Encoding (${page.ids[0]})`,
      { tag: [Tag.smoke] },
      async () => {
        const response = await pages.fetchPage(page.path);

        expect(response.status()).toBe(200);
        const headers = response.headers();
        expect(headers['cache-control']).toBe('no-cache');
        expect(headers['etag'] ?? headers['last-modified'], 'a validator (ETag or Last-Modified)').toBeTruthy();
        expect(headers['content-encoding']).toBe('gzip');
        expect(headers['vary']?.toLowerCase()).toContain('accept-encoding');
      },
    );

    test(
      `answers 304 to a conditional request with its validators on the local host (${page.ids[1]})`,
      { tag: [Tag.regression] },
      async () => {
        const first = await pages.fetchPage(page.path);
        const validators = conditionalHeaders(first.headers());
        expect(Object.keys(validators), 'validators to send back').not.toHaveLength(0);

        const second = await pages.fetchPage(page.path, { headers: validators });

        expect(second.status()).toBe(304);
      },
    );

    test(
      `answers 304 to a conditional request on the production host (${page.ids[2]})`,
      { tag: [Tag.regression] },
      async () => {
        const first = await pages.fetchPage(page.path, PRODUCTION);
        const validators = conditionalHeaders(first.headers());
        expect(Object.keys(validators), 'validators to send back').not.toHaveLength(0);

        const second = await pages.fetchPage(page.path, { ...PRODUCTION, headers: validators });

        expect(second.status()).toBe(304);
      },
    );

    test(
      `serves the HTML unchanged for the production host over https (${page.ids[3]})`,
      { tag: [Tag.smoke] },
      async () => {
        const response = await pages.fetchPage(page.path, PRODUCTION);

        expect(response.status()).toBe(200);
        expectOrigins(await response.text(), PRODUCTION_ORIGIN);
      },
    );

    test(
      `rewrites the meta origins to the requested host and scheme (${page.ids[4]})`,
      { tag: [Tag.smoke] },
      async () => {
        const host = `town-${uniqueId('pg')}.example.test`;

        const response = await pages.fetchPage(page.path, { host, proto: 'http' });

        expect(response.status()).toBe(200);
        expectOrigins(await response.text(), `http://${host}`);
      },
    );

    test(
      `rewrites to https when the proxy says so, and to the local origin by default (${page.ids[5]})`,
      { tag: [Tag.regression] },
      async () => {
        const host = `town-${uniqueId('pg')}.example.test`;

        const secure = await pages.fetchPage(page.path, { host, proto: 'https' });
        const local = await pages.fetchPage(page.path);

        expect(secure.status()).toBe(200);
        expectOrigins(await secure.text(), `https://${host}`);
        expect(local.status()).toBe(200);
        expectOrigins(await local.text(), pages.localOrigin);
      },
    );

    test(
      `answers 304 on a rewritten host and does not gzip without Accept-Encoding gzip (${page.ids[6]})`,
      { tag: [Tag.regression] },
      async () => {
        const options: PageRequestOptions = { host: `town-${uniqueId('pg')}.example.test`, proto: 'http' };

        const plain = await pages.fetchPage(page.path, { ...options, acceptEncoding: 'identity' });
        const first = await pages.fetchPage(page.path, options);
        const validators = conditionalHeaders(first.headers());
        expect(Object.keys(validators), 'validators to send back').not.toHaveLength(0);
        const second = await pages.fetchPage(page.path, { ...options, headers: validators });

        expect(plain.status()).toBe(200);
        expect(plain.headers()['content-encoding']).toBeUndefined();
        expect(second.status()).toBe(304);
      },
    );
  });
}
