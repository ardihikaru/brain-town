# Served pages (pages)

**Goal:** The nginx web container serves the town and the back-office fast and fresh: revalidated on every load, compressed, and with share-preview URLs that match the host that was asked for.

## User stories

- **US-PAGE-01** — As a visitor I want a page to load compressed and to be revalidated with a 304 so that a return visit is fast and never stale.
- **US-PAGE-02** — As the owner I want the share-preview URLs (og:url, og:image, twitter:image) to keep the production origin on production and to follow the requested host and scheme elsewhere, so that every deployment links to itself.

## Test cases

One row per test case. `Done` is ☑ exactly when Status is `automated`. Scenario = Given / When / Then in one line.

| Done | TC ID       | Story      | Scenario (Given / When / Then)                                                                                                                                              | +/- | Level | Pri | Status    | Spec                                        |
| ---- | ----------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- | ----- | --- | --------- | ------------------------------------------- |
| ☑    | TC-PAGE-001 | US-PAGE-01 | Given the stack, when the town is requested with Accept-Encoding gzip, then it answers no-cache, a validator, gzip and Vary: Accept-Encoding                                | +   | API   | P0  | automated | `tests/api/rest/pages/page-headers.spec.ts` |
| ☑    | TC-PAGE-002 | US-PAGE-01 | Given the town's ETag or Last-Modified, when it is requested again with that validator on the local host, then the answer is 304                                            | +   | API   | P1  | automated | `tests/api/rest/pages/page-headers.spec.ts` |
| ☑    | TC-PAGE-003 | US-PAGE-01 | Given the town's validators, when it is requested again with them as host town.mfardiansyah.id over https, then the answer is 304                                           | +   | API   | P1  | automated | `tests/api/rest/pages/page-headers.spec.ts` |
| ☑    | TC-PAGE-004 | US-PAGE-02 | Given host town.mfardiansyah.id and X-Forwarded-Proto https, when the town is requested, then og:url, og:image and twitter:image keep the https production origin           | +   | API   | P0  | automated | `tests/api/rest/pages/page-headers.spec.ts` |
| ☑    | TC-PAGE-005 | US-PAGE-02 | Given a made-up host and X-Forwarded-Proto http, when the town is requested, then og:url, og:image and twitter:image use http and that host                                 | +   | API   | P0  | automated | `tests/api/rest/pages/page-headers.spec.ts` |
| ☑    | TC-PAGE-006 | US-PAGE-02 | Given a made-up host with X-Forwarded-Proto https, or no forwarding headers, when the town is requested, then the origins use https and that host, or the local origin      | +   | API   | P1  | automated | `tests/api/rest/pages/page-headers.spec.ts` |
| ☑    | TC-PAGE-007 | US-PAGE-01 | Given a rewritten host, when the town is requested with its validators, then it answers 304; and with Accept-Encoding identity it is not gzipped                            | -   | API   | P1  | automated | `tests/api/rest/pages/page-headers.spec.ts` |
| ☑    | TC-PAGE-011 | US-PAGE-01 | Given the stack, when the back-office is requested with Accept-Encoding gzip, then it answers no-cache, a validator, gzip and Vary: Accept-Encoding                         | +   | API   | P0  | automated | `tests/api/rest/pages/page-headers.spec.ts` |
| ☑    | TC-PAGE-012 | US-PAGE-01 | Given the back-office's validators, when it is requested again with them on the local host, then the answer is 304                                                          | +   | API   | P1  | automated | `tests/api/rest/pages/page-headers.spec.ts` |
| ☑    | TC-PAGE-013 | US-PAGE-01 | Given the back-office's validators, when it is requested again with them as host town.mfardiansyah.id over https, then the answer is 304                                    | +   | API   | P1  | automated | `tests/api/rest/pages/page-headers.spec.ts` |
| ☑    | TC-PAGE-014 | US-PAGE-02 | Given host town.mfardiansyah.id and X-Forwarded-Proto https, when the back-office is requested, then og:image keeps the https production origin                             | +   | API   | P0  | automated | `tests/api/rest/pages/page-headers.spec.ts` |
| ☑    | TC-PAGE-015 | US-PAGE-02 | Given a made-up host and X-Forwarded-Proto http, when the back-office is requested, then og:image uses http and that host                                                   | +   | API   | P0  | automated | `tests/api/rest/pages/page-headers.spec.ts` |
| ☑    | TC-PAGE-016 | US-PAGE-02 | Given a made-up host with X-Forwarded-Proto https, or no forwarding headers, when the back-office is requested, then og:image uses https and that host, or the local origin | +   | API   | P1  | automated | `tests/api/rest/pages/page-headers.spec.ts` |
| ☑    | TC-PAGE-017 | US-PAGE-01 | Given a rewritten host, when the back-office is requested with its validators, then it answers 304; and with Accept-Encoding identity it is not gzipped                     | -   | API   | P1  | automated | `tests/api/rest/pages/page-headers.spec.ts` |
