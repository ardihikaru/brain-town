import { test, expect } from '@fixtures';
import { expectError, expectJson, expectStatus } from '@api/core/assertions';
import { IntegrationListSchema } from '@api/rest/admin/admin.schemas';
import { buildQaRunStarted } from '@data/factories/qa.factory';
import { buildSiteVisit } from '@data/factories/site.factory';
import { setupGithub } from '@api/rest/github/github.setup';
import { buildRepoPing } from '@data/factories/github.factory';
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

  test(
    'deleting a GitHub owner from its owner page warns about the webhook, lands on the list and its signed delivery gets 401 (TC-BO-113)',
    { tag: [Tag.regression] },
    async ({ backoffice, page, apiContextFor, adminApi, cleanup }) => {
      const login = uniqueId('me');
      const { github, target } = await setupGithub(
        { apiContextFor, adminApi, cleanup },
        { org: login, ownerType: 'user' },
      );
      const scope = { org: login, repo: uniqueId('repo'), private: false, ownerType: 'user' as const };
      const send = () =>
        github.send(target.ingestPath, 'ping', buildRepoPing(scope), {
          secret: target.secret,
          delivery: uniqueId('delivery'),
        });
      await expectStatus(await send(), 202);
      await backoffice.owner.open(target.id);

      const message = await backoffice.owner.delete('accept');

      expect(message).toContain(`Delete “${target.integration.name}”?`);
      expect(message).toContain('webhook URL and secret');
      expect(message).toContain('401');
      await expect(page).toHaveURL(/#integrations$/);
      await backoffice.integrations.expectLoaded();
      await expect(backoffice.integrations.toast).toHaveText('Integration deleted');
      await expect(backoffice.integrations.ownerCard(target.id)).toHaveCount(0);
      const list = await expectJson(await adminApi.listIntegrations(), IntegrationListSchema);
      expect(list.find((i) => i.id === target.id)).toBeUndefined();
      await expectError(await send(), 401);
    },
  );
});
