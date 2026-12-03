import { test, expect } from '@fixtures';
import { expectError, expectJson, expectStatus } from '@api/core/assertions';
import { IntegrationListSchema } from '@api/rest/admin/admin.schemas';
import { buildQaRunStarted } from '@data/factories/qa.factory';
import { buildSiteVisit } from '@data/factories/site.factory';
import { uniqueId } from '@utils/unique';
import { Tag } from '@utils/tags';

// Arrange via API → act in the UI (native confirm handled in the page object) → assert in the UI and via the API.
// The fixture's cleanup also deletes the integration; the admin client returns the 404 instead of throwing.

test.describe('backoffice · delete an integration', () => {
  test(
    'deleting from the card removes it, the confirm names it and warns about 401, and its token is refused (TC-BO-110)',
    { tag: [Tag.smoke] },
    async ({ backoffice, adminApi, ingestApi, integration }) => {
      const name = uniqueId('Delete Me');
      const site = await integration('site', { name });
      await expectStatus(await ingestApi.send(site.ingestPath, buildSiteVisit(), { token: site.token }), 202);
      await backoffice.integrations.goto();
      await expect(backoffice.integrations.name(site.id)).toHaveText(name);

      const message = await backoffice.integrations.delete(site.id, 'accept');

      expect(message).toContain(`Delete “${name}”?`);
      expect(message).toContain('stop working at once');
      expect(message).toContain('401');
      await expect(backoffice.integrations.toast).toHaveText('Integration deleted');
      await expect(backoffice.integrations.name(site.id)).toHaveCount(0);

      await test.step('the API no longer lists it and its token gets 401', async () => {
        const list = await expectJson(await adminApi.listIntegrations(), IntegrationListSchema);
        expect(list.find((i) => i.id === site.id)).toBeUndefined();
        await expectError(await ingestApi.send(site.ingestPath, buildSiteVisit(), { token: site.token }), 401);
      });
    },
  );

  test(
    'dismissing the confirm keeps the card, sends no request and the integration still exists (TC-BO-111)',
    { tag: [Tag.regression] },
    async ({ backoffice, adminApi, ingestApi, integration }) => {
      const name = uniqueId('Keep Me');
      const qa = await integration('qa', { name });
      await backoffice.integrations.goto();
      await expect(backoffice.integrations.name(qa.id)).toHaveText(name);
      const deletes = backoffice.integrations.trackDeleteRequests();

      const message = await backoffice.integrations.delete(qa.id, 'dismiss');

      expect(message).toContain(`Delete “${name}”?`);
      await expect(backoffice.integrations.deleteButton(qa.id)).toBeVisible();
      await expect(backoffice.integrations.name(qa.id)).toHaveText(name);
      expect(deletes.count()).toBe(0);
      const list = await expectJson(await adminApi.listIntegrations(), IntegrationListSchema);
      expect(list.find((i) => i.id === qa.id)).toMatchObject({ kind: 'qa', name });
      await expectStatus(await ingestApi.send(qa.ingestPath, buildQaRunStarted(), { token: qa.token }), 202);
    },
  );

  test(
    'deleting from the setup page lands on the integrations list and the card is gone (TC-BO-112)',
    { tag: [Tag.regression] },
    async ({ backoffice, page, adminApi, integration }) => {
      const name = uniqueId('Setup Delete');
      const site = await integration('site', { name });
      await backoffice.setup.open(site.id);

      const message = await backoffice.setup.delete('accept');

      expect(message).toContain(`Delete “${name}”?`);
      await expect(page).toHaveURL(/#integrations$/);
      await backoffice.integrations.expectLoaded();
      await expect(backoffice.integrations.toast).toHaveText('Integration deleted');
      await expect(backoffice.integrations.name(site.id)).toHaveCount(0);
      const list = await expectJson(await adminApi.listIntegrations(), IntegrationListSchema);
      expect(list.find((i) => i.id === site.id)).toBeUndefined();
    },
  );
});
