import { test, expect } from '@fixtures';
import { expectJson } from '@api/core/assertions';
import { IntegrationListSchema } from '@api/rest/admin/admin.schemas';
import { Tag } from '@utils/tags';

// The AI Company integration in the back-office: the add card, the setup page (three env blocks, curl, event map) and
// the integration card.

test.describe('backoffice · AI Company integration', () => {
  test(
    'the AI Company add button creates an integration and its setup page shows the env blocks, curl and the 401 row (TC-BO-120)',
    { tag: [Tag.smoke] },
    async ({ backoffice, adminApi, cleanup }) => {
      await backoffice.integrations.goto();

      await backoffice.integrations.addAi();

      await backoffice.setup.waitForCreated('ai');
      const id = backoffice.setup.integrationId();
      cleanup.add(() => adminApi.deleteIntegration(id));
      const token = await backoffice.setup.token.inputValue();
      const setup = backoffice.setup;
      await expect(setup.aiEnv).toBeVisible();
      for (const service of ['ai', 'stt', 'tts'] as const) {
        const block = setup.aiEnvOf(service);
        await expect(block).toContainText('BRAIN_TOWN_ENABLED=true');
        await expect(block).toContainText(`/ingest/ai/${id}`);
        await expect(block).toContainText('BRAIN_TOWN_TOKEN=<paste token>');
      }
      expect(await setup.aiEnv.innerText()).not.toContain(token);
      await expect(setup.aiCurl).toBeVisible();
      await expect(setup.aiCurl).toContainText('ai.request.finished');
      await expect(
        setup.eventMapTable.getByRole('row', { name: /Request without a valid sign-in \(401\)/ }),
      ).toContainText('not sent');
      const list = await expectJson(await adminApi.listIntegrations(), IntegrationListSchema);
      expect(list.find((i) => i.id === id)).toMatchObject({ kind: 'ai' });
    },
  );

  test(
    'an AI Company integration shows as a card with its shared-by line (TC-BO-121)',
    { tag: [Tag.regression] },
    async ({ backoffice, integration }) => {
      const ai = await integration('ai');

      await backoffice.integrations.goto();

      const card = backoffice.integrations.aiCard(ai.id);
      await expect(card).toBeVisible();
      await expect(backoffice.integrations.aiCardServices(ai.id)).toContainText(
        'Shared by ai-manager, stt-manager and tts-manager',
      );
    },
  );
});
