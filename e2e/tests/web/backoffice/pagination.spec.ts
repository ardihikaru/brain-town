import { test, expect } from '@fixtures';
import type { TestIntegration } from '@fixtures';
import { expectJson, expectStatus } from '@api/core/assertions';
import { OrgSchema, ProductsSchema } from '@api/rest/admin/admin.schemas';
import type { IngestClient } from '@api/rest/ingest/ingest.client';
import { buildGaosTask, buildGaosTaskInfo } from '@data/factories/gaos.factory';
import { uniqueId } from '@utils/unique';
import { Tag } from '@utils/tags';

// The event log and both tables of Products and visibility are paged client-side, 5 rows per page by default. The local
// stack is shared by parallel workers, so the event tests narrow the log with a unique search term (a known total) and
// the products tests only assert what holds whatever else is in the tables (each test makes at least 6 rows of its own).

const EVENTS = 7;

/** Sends `count` GAOS events titled `<tag>-1` .. `<tag>-<count>`, newest last, and returns the tag. */
async function sendTagged(ingestApi: IngestClient, gaos: TestIntegration, count: number): Promise<string> {
  const tag = uniqueId('pg');
  for (let n = 1; n <= count; n += 1) {
    const task = buildGaosTaskInfo({ title: `${tag}-${n}` });
    await expectStatus(await ingestApi.send(gaos.ingestPath, buildGaosTask({ task }), { token: gaos.token }), 202);
  }
  return tag;
}

test.describe('backoffice · pagination of the event log', () => {
  test(
    'the event log shows 5 rows per page with the range, the page and the size select (TC-BO-080)',
    { tag: [Tag.smoke] },
    async ({ backoffice, ingestApi, integration }) => {
      const gaos = await integration('gaos');
      const tag = await sendTagged(ingestApi, gaos, EVENTS);
      await backoffice.events.goto();

      await backoffice.events.search(tag);

      const { pager } = backoffice.events;
      await expect(pager.root).toBeVisible();
      await expect(pager.range).toHaveText(`1–5 of ${EVENTS}`);
      await expect(pager.position).toHaveText('Page 1 of 2');
      await expect(pager.size).toHaveValue('5');
      await expect(pager.size.getByRole('option')).toHaveText(['5', '10', '25', '50']);
      await expect(backoffice.events.rows()).toHaveCount(5);
      await expect(backoffice.events.rows()).toContainText([1, 2, 3, 4, 5].map((n) => `${tag}-${EVENTS + 1 - n}`));
      await expect(pager.prev).toBeDisabled();
      await expect(pager.next).toBeEnabled();
    },
  );

  test(
    'Next and Previous move between pages and are disabled at the ends (TC-BO-081)',
    { tag: [Tag.regression] },
    async ({ backoffice, ingestApi, integration }) => {
      const gaos = await integration('gaos');
      const tag = await sendTagged(ingestApi, gaos, EVENTS);
      await backoffice.events.goto();
      await backoffice.events.search(tag);
      const { pager } = backoffice.events;
      await expect(pager.range).toHaveText(`1–5 of ${EVENTS}`);

      await pager.next.click();

      await expect(pager.range).toHaveText(`6–${EVENTS} of ${EVENTS}`);
      await expect(pager.position).toHaveText('Page 2 of 2');
      await expect(backoffice.events.rows()).toHaveCount(EVENTS - 5);
      await expect(backoffice.events.rows()).toContainText([`${tag}-2`, `${tag}-1`]);
      await expect(pager.next).toBeDisabled();
      await expect(pager.prev).toBeEnabled();

      await pager.prev.click();

      await expect(pager.range).toHaveText(`1–5 of ${EVENTS}`);
      await expect(pager.position).toHaveText('Page 1 of 2');
      await expect(pager.prev).toBeDisabled();
    },
  );

  test(
    'changing the page size returns to page 1 and shows more rows (TC-BO-082)',
    { tag: [Tag.regression] },
    async ({ backoffice, ingestApi, integration }) => {
      const gaos = await integration('gaos');
      const tag = await sendTagged(ingestApi, gaos, EVENTS);
      await backoffice.events.goto();
      await backoffice.events.search(tag);
      const { pager } = backoffice.events;
      await pager.next.click();
      await expect(pager.position).toHaveText('Page 2 of 2');

      await pager.setSize(10);

      await expect(pager.position).toHaveText('Page 1 of 1');
      await expect(pager.range).toHaveText(`1–${EVENTS} of ${EVENTS}`);
      await expect(backoffice.events.rows()).toHaveCount(EVENTS);
      await expect(pager.prev).toBeDisabled();
      await expect(pager.next).toBeDisabled();
    },
  );

  test(
    'changing the delivery filter returns to page 1 (TC-BO-083)',
    { tag: [Tag.regression] },
    async ({ backoffice, ingestApi, integration }) => {
      const gaos = await integration('gaos');
      const tag = await sendTagged(ingestApi, gaos, EVENTS);
      await backoffice.events.goto();
      await backoffice.events.search(tag);
      const { pager } = backoffice.events;
      await pager.next.click();
      await expect(pager.position).toHaveText('Page 2 of 2');

      await backoffice.events.filterDelivery('ok');

      await expect(pager.position).toHaveText('Page 1 of 2');
      await expect(pager.range).toHaveText(`1–5 of ${EVENTS}`);
    },
  );

  test(
    'typing in the search box returns to page 1 and narrows the total (TC-BO-084)',
    { tag: [Tag.regression] },
    async ({ backoffice, ingestApi, integration }) => {
      const gaos = await integration('gaos');
      const tag = await sendTagged(ingestApi, gaos, EVENTS);
      await backoffice.events.goto();
      await backoffice.events.search(tag);
      const { pager } = backoffice.events;
      await pager.next.click();
      await expect(pager.position).toHaveText('Page 2 of 2');

      await backoffice.events.search(`${tag}-3`);

      await expect(pager.range).toHaveText('1–1 of 1');
      await expect(pager.position).toHaveText('Page 1 of 1');
      await expect(backoffice.events.rows()).toHaveCount(1);
      await expect(backoffice.events.rows()).toContainText([`${tag}-3`]);
    },
  );

  test(
    'a live event arriving while on page 2 stays on page 2 and the newest shows first on page 1 (TC-BO-085)',
    { tag: [Tag.regression] },
    async ({ backoffice, ingestApi, integration }) => {
      const gaos = await integration('gaos');
      const tag = await sendTagged(ingestApi, gaos, EVENTS);
      await backoffice.events.goto();
      await backoffice.events.search(tag);
      const { pager } = backoffice.events;
      await pager.next.click();
      await expect(pager.position).toHaveText('Page 2 of 2');
      const live = buildGaosTaskInfo({ title: `${tag}-live` });

      await expectStatus(
        await ingestApi.send(gaos.ingestPath, buildGaosTask({ task: live }), { token: gaos.token }),
        202,
      );

      await expect(pager.range).toHaveText(`6–${EVENTS + 1} of ${EVENTS + 1}`);
      await expect(pager.position).toHaveText('Page 2 of 2');
      await pager.prev.click();
      await expect(pager.position).toHaveText('Page 1 of 2');
      await expect(backoffice.events.rows()).toContainText([live.title, ...[7, 6, 5, 4].map((n) => `${tag}-${n}`)]);
    },
  );
});

test.describe('backoffice · pagination of products and orgs', () => {
  test(
    'the products table is paged: 5 rows, Next and Previous, and a size change returns to page 1 (TC-BO-086)',
    { tag: [Tag.smoke] },
    async ({ backoffice, ingestApi, integration }) => {
      const gaos = await integration('gaos');
      await sendTagged(ingestApi, gaos, 6);
      await backoffice.products.goto();
      const { productsPager: pager } = backoffice.products;

      await expect(pager.root).toBeVisible();
      await expect(pager.range).toHaveText(/^1–5 of \d+$/);
      await expect(pager.position).toHaveText(/^Page 1 of \d+$/);
      await expect(pager.size).toHaveValue('5');
      await expect(backoffice.products.productRows()).toHaveCount(5);
      await expect(pager.prev).toBeDisabled();

      await pager.next.click();

      await expect(pager.position).toHaveText(/^Page 2 of \d+$/);
      await expect(pager.range).toHaveText(/^6–\d+ of \d+$/);
      await expect(pager.prev).toBeEnabled();

      await pager.setSize(10);

      await expect(pager.position).toHaveText(/^Page 1 of \d+$/);
      await expect(pager.range).toHaveText(/^1–(10|\d+) of \d+$/);
      await expect(pager.prev).toBeDisabled();

      await pager.setSize(5);
      await pager.goToLastPage();
      await expect(pager.next).toBeDisabled();
    },
  );

  test(
    'an org alias saved from a later page keeps the page and the row usable (TC-BO-087)',
    { tag: [Tag.regression] },
    async ({ backoffice, adminApi, integration, cleanup }) => {
      const keys: string[] = [];
      for (let n = 0; n < 6; n += 1) {
        const org = uniqueId('pgorg').toLowerCase();
        await integration('qa', { org });
        // An org only has a row once something names it; saving its visibility registers it.
        await expectJson(await adminApi.putOrg(org, { visibility: 'public' }), OrgSchema);
        cleanup.add(() => adminApi.putOrg(org, { alias: '' }));
        keys.push(org);
      }
      await backoffice.products.goto();
      const { orgsPager: pager } = backoffice.products;
      await expect(pager.root).toBeVisible();
      await expect(pager.range).toHaveText(/^1–5 of \d+$/);
      await expect(backoffice.products.orgRows()).toHaveCount(5);

      // At least one of the 6 orgs is beyond page 1.
      const later = await backoffice.products.findOrgBeyondFirstPage(keys);
      const alias = uniqueId('Org Name');

      await backoffice.products.setOrgAlias(later, alias);

      await expect
        .poll(async () =>
          (await expectJson(await adminApi.products(), ProductsSchema)).orgs.find((o) => o.key === later),
        )
        .toMatchObject({ alias });
      // Other workers add rows (sorted by key), so the row may shift a page; what must not happen is a reset to page 1.
      await expect(pager.position).toHaveText(/^Page (?!1 )\d+ of \d+$/);
      await backoffice.products.findOrg(later);
      await expect(
        backoffice.products.orgRow(later).getByLabel(`Alias in town for ${later}`, { exact: true }),
      ).toHaveValue(alias);
      await expect(
        backoffice.products.orgRow(later).getByLabel(`Alias in town for ${later}`, { exact: true }),
      ).toBeEditable();
    },
  );

  test(
    'hiding a product from a later page keeps the page and the row usable (TC-BO-088)',
    { tag: [Tag.regression] },
    async ({ backoffice, ingestApi, adminApi, integration, cleanup }) => {
      const gaos = await integration('gaos');
      const keys: string[] = [];
      for (let n = 0; n < 6; n += 1) {
        const envelope = buildGaosTask();
        await expectStatus(await ingestApi.send(gaos.ingestPath, envelope, { token: gaos.token }), 202);
        cleanup.add(() => adminApi.putProduct(envelope.product.key, { visibility: 'public' }));
        keys.push(envelope.product.key);
      }
      await backoffice.products.goto();
      const { productsPager: pager } = backoffice.products;
      await expect(pager.root).toBeVisible();
      await expect(backoffice.products.productRows()).toHaveCount(5);

      // At least one of the 6 products is beyond page 1.
      const later = await backoffice.products.findProductBeyondFirstPage(keys);
      await expect(backoffice.products.productAlias(later)).toBeDisabled();

      await backoffice.products.setProductVisibility(later, 'hidden');

      await expect
        .poll(async () =>
          (await expectJson(await adminApi.products(), ProductsSchema)).products.find((p) => p.key === later),
        )
        .toMatchObject({ visibility: 'hidden' });
      // Other workers add rows (sorted by key), so the row may shift a page; what must not happen is a reset to page 1.
      await expect(pager.position).toHaveText(/^Page (?!1 )\d+ of \d+$/);
      await backoffice.products.findProduct(later);
      await expect(backoffice.products.productAlias(later)).toBeEnabled();
    },
  );
});
