import { test, expect } from '@fixtures';
import { expectJson } from '@api/core/assertions';
import type { AdminClient } from '@api/rest/admin/admin.client';
import { ConsumerListResponseSchema } from '@api/rest/admin/admin.schemas';
import { uniqueId } from '@utils/unique';
import { Tag } from '@utils/tags';

// Arrange via API → act in the UI (native confirms handled in the page object) → assert in the UI and via the API.

/** The consumer as the admin API lists it now. */
async function stored(adminApi: AdminClient, id: string) {
  const list = await expectJson(await adminApi.listConsumers(), ConsumerListResponseSchema);
  return list.consumers.find((c) => c.id === id);
}

test.describe('backoffice · edit a consumer', () => {
  test(
    'adding a repository shows it in the row and saves it without changing the token (TC-BO-130)',
    { tag: [Tag.smoke] },
    async ({ backoffice, adminApi, consumer }) => {
      const first = uniqueId('repo');
      const added = uniqueId('repo');
      const reader = await consumer({ scope: { repos: [first] } });
      await backoffice.consumers.goto();
      await backoffice.consumers.edit(reader.id);
      await expect(backoffice.consumers.reposInput).toHaveValue(first);

      await backoffice.consumers.reposInput.fill(`${first}\n${added}`);
      await backoffice.consumers.save();

      await expect(backoffice.consumers.savedToast).toBeVisible();
      await expect(backoffice.consumers.editForm).toBeHidden();
      await expect(backoffice.consumers.row(reader.id)).toContainText(first);
      await expect(backoffice.consumers.row(reader.id)).toContainText(added);
      await expect(backoffice.consumers.row(reader.id)).toContainText(`····${reader.consumer.tokenHint}`);
      const saved = await stored(adminApi, reader.id);
      expect(saved?.scope.repos).toEqual([first, added].sort());
      expect(saved?.tokenHint).toBe(reader.consumer.tokenHint);
    },
  );

  test(
    'clearing the repositories warns, and declining the confirm changes nothing (TC-BO-131)',
    { tag: [Tag.regression] },
    async ({ backoffice, adminApi, consumer }) => {
      const name = uniqueId('widen');
      const repo = uniqueId('repo');
      // A second dimension stays filled, so the warning is about repositories and not about everything.
      const reader = await consumer({ name, scope: { kinds: ['github'], repos: [repo] } });
      const warning = `This widens access: ${name} will read every repository.`;
      await backoffice.consumers.goto();
      await backoffice.consumers.edit(reader.id);
      const updates = backoffice.consumers.trackUpdateRequests();

      await backoffice.consumers.reposInput.fill('');
      await expect(backoffice.consumers.warning).toHaveText(warning);
      const message = await backoffice.consumers.saveAnswering('dismiss');

      expect(message).toContain(warning);
      expect(message).toContain('Save anyway?');
      await expect(backoffice.consumers.editForm).toBeVisible();
      await expect(backoffice.consumers.reposInput).toHaveValue('');
      expect(updates.count()).toBe(0);
      expect((await stored(adminApi, reader.id))?.scope.repos).toEqual([repo]);
    },
  );

  test(
    'a name another consumer has shows inline and keeps the typed text (TC-BO-132)',
    { tag: [Tag.regression] },
    async ({ backoffice, adminApi, consumer }) => {
      const taken = uniqueId('taken');
      const name = uniqueId('renamed');
      await consumer({ name: taken });
      const reader = await consumer({ name });
      await backoffice.consumers.goto();
      await backoffice.consumers.edit(reader.id);

      await backoffice.consumers.nameInput.fill(taken);
      await backoffice.consumers.save();

      await expect(backoffice.consumers.fieldError(`Another consumer is already called “${taken}”.`)).toBeVisible();
      await expect(backoffice.consumers.nameInput).toHaveAttribute('aria-invalid', 'true');
      await expect(backoffice.consumers.nameInput).toHaveValue(taken);
      expect((await stored(adminApi, reader.id))?.name).toBe(name);
    },
  );

  test(
    'Cancel on a changed form asks before discarding it (TC-BO-133)',
    { tag: [Tag.regression] },
    async ({ backoffice, adminApi, consumer }) => {
      const name = uniqueId('cancel');
      const draft = uniqueId('draft');
      const reader = await consumer({ name });
      await backoffice.consumers.goto();
      await backoffice.consumers.edit(reader.id);
      const updates = backoffice.consumers.trackUpdateRequests();
      await backoffice.consumers.nameInput.fill(draft);

      const message = await backoffice.consumers.cancelAnswering('dismiss');

      expect(message).toContain(`Discard your changes to “${name}”?`);
      await expect(backoffice.consumers.nameInput).toHaveValue(draft);

      await backoffice.consumers.cancelAnswering('accept');

      await expect(backoffice.consumers.editForm).toBeHidden();
      await expect(backoffice.consumers.row(reader.id)).toContainText(name);
      expect(updates.count()).toBe(0);
      expect((await stored(adminApi, reader.id))?.name).toBe(name);
    },
  );
});
