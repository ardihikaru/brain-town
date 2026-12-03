import { test, expect } from '@fixtures';
import { expectJson } from '@api/core/assertions';
import { IntegrationListSchema } from '@api/rest/admin/admin.schemas';
import { GitlabAcceptedSchema, GitlabRevealedSecretSchema } from '@api/rest/gitlab/gitlab.schemas';
import { setupGitlab } from '@api/rest/gitlab/gitlab.setup';
import { buildGitlabScope, buildPush } from '@data/factories/gitlab.factory';
import { uniqueId } from '@utils/unique';
import { Tag } from '@utils/tags';

// Arrange via API (a GitLab integration with a unique group), act in the Code hosting section, the guide dialog and the
// setup page, assert in the page and via the API. Other tests create GitLab integrations in parallel, so nothing here
// counts integrations: every assertion is scoped to the integration this test made, and the "no GitLab yet" states are
// shown by answering the integration list without its gitlab entries (CodeHosting.openWithoutGitlab).

/** An integration named as the page names a new one ("GitLab · org"), so its title in the picker is predictable. */
function named(org: string) {
  return { org, ownerType: 'organization', name: `GitLab · ${org}` };
}

test.describe('backoffice · gitlab guide dialog', () => {
  test(
    'with no GitLab integration the section shows the empty state and the guide a placeholder (TC-BO-090)',
    { tag: [Tag.smoke] },
    async ({ backoffice }) => {
      const { codeHosting, gitlabGuide } = backoffice;
      await codeHosting.openWithoutGitlab();

      await expect(codeHosting.gitlabEmpty).toBeVisible();
      await expect(codeHosting.gitlabEmpty).toContainText('No GitLab group yet');
      await expect(codeHosting.addGitlab).toBeVisible();

      await gitlabGuide.openHeader.click();

      await gitlabGuide.expectOpen();
      await expect(gitlabGuide.placeholder).toBeVisible();
      await expect(gitlabGuide.addButton).toBeVisible();
      await expect(gitlabGuide.url).toHaveCount(0);
      await expect(gitlabGuide.secret).toHaveCount(0);
    },
  );

  test(
    'the header button, the empty state and the add form all open the same guide and Close returns focus to each (TC-BO-091)',
    { tag: [Tag.regression] },
    async ({ backoffice }) => {
      const { codeHosting, gitlabGuide } = backoffice;
      await codeHosting.openWithoutGitlab();

      for (const opener of [gitlabGuide.openHeader, gitlabGuide.openEmpty]) {
        await opener.click();
        await gitlabGuide.expectOpen();
        await gitlabGuide.close.click();
        await expect(gitlabGuide.dialog).toBeHidden();
        await expect(opener).toBeFocused();
      }

      await codeHosting.createOpen.click();
      await gitlabGuide.openForm.click();
      await gitlabGuide.expectOpen();
      await gitlabGuide.close.click();
      await expect(gitlabGuide.dialog).toBeHidden();
      await expect(gitlabGuide.openForm).toBeFocused();
    },
  );

  test(
    'the guide lists what you need, the 8 steps, the trouble list and the full guide (TC-BO-092)',
    { tag: [Tag.regression] },
    async ({ backoffice }) => {
      const { codeHosting, gitlabGuide } = backoffice;
      await codeHosting.openWithoutGitlab();

      await gitlabGuide.openHeader.click();

      await gitlabGuide.expectOpen();
      await expect(gitlabGuide.need.getByRole('listitem')).toHaveCount(5);
      await expect(gitlabGuide.need).toContainText('No GitLab access token');
      await expect(gitlabGuide.need).toContainText('Maintainer or Owner role');
      await expect(gitlabGuide.stepItems).toHaveCount(8);
      await expect(gitlabGuide.stepItems.filter({ hasText: 'Add GitLab' })).toHaveCount(1);
      await expect(gitlabGuide.stepItems.filter({ hasText: 'Copy the Payload URL and the Secret token' })).toHaveCount(
        1,
      );
      await expect(gitlabGuide.stepItems.filter({ hasText: 'Settings, Webhooks, Add new webhook' })).toHaveCount(1);
      // "Push events" appears in step 5 (trigger list) and step 7 (the test), so these two are asserted by position.
      const triggerStep = gitlabGuide.step(5);
      await expect(triggerStep).toContainText('Push events (All branches)');
      for (const name of ['Tag push events', 'Comments', 'Issues events', 'Merge request events', 'Pipeline events']) {
        await expect(triggerStep).toContainText(name);
      }
      const testStep = gitlabGuide.step(7);
      await expect(testStep).toContainText('Test, then Push events');
      await expect(testStep).toContainText('HTTP 202');
      await expect(gitlabGuide.stepItems.filter({ hasText: 'SSL verification' })).toHaveCount(1);
      await expect(gitlabGuide.stepItems.filter({ hasText: 'HTTP 202' })).toHaveCount(1);
      await expect(gitlabGuide.stepItems.filter({ hasText: 'Repeat steps 3 to 7' })).toHaveCount(1);
      for (const code of ['HTTP 401', 'HTTP 409', 'HTTP 413', 'HTTP 422 organization', 'SSL error']) {
        await expect(gitlabGuide.trouble).toContainText(code);
      }
      await expect(gitlabGuide.trouble).toContainText('connection refused');
      await expect(gitlabGuide.doc).toBeVisible();
      await expect(gitlabGuide.docMissing).toHaveCount(0);
    },
  );

  test(
    'with a GitLab integration the guide shows its real Payload URL and the secret equals the revealed one (TC-BO-093)',
    { tag: [Tag.smoke] },
    async ({ backoffice, apiContextFor, adminApi, cleanup }) => {
      const { codeHosting, gitlabGuide } = backoffice;
      const org = uniqueId('group');
      const { target } = await setupGitlab({ apiContextFor, adminApi, cleanup }, named(org));
      const revealed = await expectJson(await adminApi.getSecret(target.id), GitlabRevealedSecretSchema);
      await codeHosting.open();

      await gitlabGuide.openHeader.click();
      await gitlabGuide.showIntegration(org);

      await expect(gitlabGuide.placeholder).toHaveCount(0);
      await expect(gitlabGuide.stepItems.filter({ hasText: `Done: ${org}.` })).toHaveCount(1);
      await expect(gitlabGuide.url).toHaveValue(new RegExp(`${target.ingestPath}$`));
      await expect(gitlabGuide.secret).toHaveValue('');
      await gitlabGuide.showSecret.click();
      await expect(gitlabGuide.secret).toHaveValue(revealed.secret);
      expect(revealed.secret).toBe(target.secret);
    },
  );

  test(
    'Copy puts the Payload URL and the secret token on the clipboard, the secret without showing it first (TC-BO-094)',
    { tag: [Tag.smoke] },
    async ({ backoffice, context, apiContextFor, adminApi, cleanup }) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      const { codeHosting, gitlabGuide } = backoffice;
      const org = uniqueId('group');
      const { target } = await setupGitlab({ apiContextFor, adminApi, cleanup }, named(org));
      await codeHosting.open();
      await gitlabGuide.openHeader.click();
      await gitlabGuide.showIntegration(org);

      await gitlabGuide.urlCopy.click();
      await expect
        .poll(() => gitlabGuide.clipboardText(), { message: 'the clipboard holds the Payload URL' })
        .toMatch(new RegExp(`${target.ingestPath}$`));

      await gitlabGuide.copySecret.click();
      await expect
        .poll(() => gitlabGuide.clipboardText(), { message: 'the clipboard holds the secret token' })
        .toBe(target.secret);
      await expect(gitlabGuide.secret).toHaveValue('');
    },
  );

  test(
    'Esc closes the guide and returns focus to the button that opened it, and Tab stays inside while open (TC-BO-095)',
    { tag: [Tag.regression] },
    async ({ backoffice, apiContextFor, adminApi, cleanup }) => {
      const { codeHosting, gitlabGuide } = backoffice;
      const org = uniqueId('group');
      await setupGitlab({ apiContextFor, adminApi, cleanup }, named(org));
      await codeHosting.open();

      await gitlabGuide.openHeader.click();
      await gitlabGuide.showIntegration(org);
      await expect(gitlabGuide.close).toBeFocused();
      await gitlabGuide.expectTabTrapped(6);
      await gitlabGuide.closeWithEscape();

      await expect(gitlabGuide.openHeader).toBeFocused();
      await expect(gitlabGuide.openHeader).toHaveAccessibleName('GitLab setup guide');
    },
  );

  test(
    'with two GitLab integrations the picker switches the URL and hides the secret again (TC-BO-096)',
    { tag: [Tag.regression] },
    async ({ backoffice, apiContextFor, adminApi, cleanup }) => {
      const { codeHosting, gitlabGuide } = backoffice;
      const orgA = uniqueId('group');
      const orgB = uniqueId('group');
      const { target: a } = await setupGitlab({ apiContextFor, adminApi, cleanup }, named(orgA));
      const { target: b } = await setupGitlab({ apiContextFor, adminApi, cleanup }, named(orgB));
      await codeHosting.open();

      await gitlabGuide.openHeader.click();
      await gitlabGuide.expectOpen();
      await expect(gitlabGuide.picker).toBeVisible();

      await gitlabGuide.choose(orgA);
      await expect(gitlabGuide.url).toHaveValue(new RegExp(`${a.ingestPath}$`));
      await gitlabGuide.showSecret.click();
      await expect(gitlabGuide.secret).toHaveValue(a.secret);

      await gitlabGuide.choose(orgB);
      await expect(gitlabGuide.url).toHaveValue(new RegExp(`${b.ingestPath}$`));
      await expect(gitlabGuide.secret).toHaveValue('');
      await gitlabGuide.showSecret.click();
      await expect(gitlabGuide.secret).toHaveValue(b.secret);
    },
  );

  test(
    'the guide opened from a GitLab owner page is for that owner and has no picker and no script (TC-BO-097)',
    { tag: [Tag.regression] },
    async ({ backoffice, apiContextFor, adminApi, cleanup }) => {
      const { gitlabGuide, owner } = backoffice;
      const org = uniqueId('group');
      await setupGitlab({ apiContextFor, adminApi, cleanup }, named(org));
      const { target } = await setupGitlab({ apiContextFor, adminApi, cleanup }, named(uniqueId('group')));

      await owner.open(target.id);
      await expect(owner.addRepoScript).toHaveCount(0);
      await gitlabGuide.openOwner.click();

      await gitlabGuide.expectOpen();
      await expect(gitlabGuide.picker).toHaveCount(0);
      await expect(gitlabGuide.url).toHaveValue(new RegExp(`${target.ingestPath}$`));
    },
  );
});

test.describe('backoffice · gitlab code hosting section and add form', () => {
  test(
    'a GitLab integration is a card in the GitLab group with its owner type, not in the GitHub group (TC-BO-098)',
    { tag: [Tag.regression] },
    async ({ backoffice, apiContextFor, adminApi, cleanup }) => {
      const { codeHosting, integrations } = backoffice;
      const { target: group } = await setupGitlab({ apiContextFor, adminApi, cleanup }, named(uniqueId('group')));
      const { target: personal } = await setupGitlab(
        { apiContextFor, adminApi, cleanup },
        { ...named(uniqueId('me')), ownerType: 'user' },
      );

      await codeHosting.open();

      await expect(codeHosting.card(group.id)).toBeVisible();
      await expect(codeHosting.card(personal.id)).toBeVisible();
      await expect(codeHosting.githubGroup.getByTestId(`owner-card-${group.id}`)).toHaveCount(0);
      await expect(integrations.ownerType(group.id)).toHaveText('Group');
      await expect(integrations.ownerType(personal.id)).toHaveText('Personal');
    },
  );

  test(
    'the form refuses no choice, an empty name, a subgroup path and a .git name with a message each (TC-BO-099)',
    { tag: [Tag.regression] },
    async ({ backoffice }) => {
      const { codeHosting } = backoffice;
      await codeHosting.open();
      await codeHosting.createOpen.click();

      await codeHosting.submit.click();
      await expect(codeHosting.ownerError).toHaveText('Choose group or personal namespace.');

      await codeHosting.chooseOwnerType('organization');
      await codeHosting.submit.click();
      await expect(codeHosting.ownerError).toHaveText('Enter the GitLab group or username.');

      await codeHosting.ownerName.fill('group/sub');
      await codeHosting.submit.click();
      await expect(codeHosting.ownerError).toContainText('Use only the top-level group, for example group');

      await codeHosting.ownerName.fill('foo.git');
      await codeHosting.submit.click();
      await expect(codeHosting.ownerError).toContainText(/isn.t a GitLab path/);
      await expect(codeHosting.createForm).toBeVisible();
    },
  );

  test(
    'a group that is already connected is refused with a link to it, whatever its letter case (TC-BO-100)',
    { tag: [Tag.regression] },
    async ({ backoffice, apiContextFor, adminApi, cleanup }) => {
      const { codeHosting } = backoffice;
      const org = uniqueId('group');
      const { target } = await setupGitlab({ apiContextFor, adminApi, cleanup }, named(org));
      await codeHosting.open();

      await codeHosting.create('organization', org.toUpperCase());

      await expect(codeHosting.ownerError).toContainText('is already connected');
      await expect(codeHosting.ownerError.getByRole('link', { name: 'Open it' })).toHaveAttribute(
        'href',
        `#integration-${target.id}`,
      );
    },
  );

  for (const [type, row] of [
    ['organization', 'TC-BO-101'],
    ['user', 'TC-BO-102'],
  ] as const) {
    test(
      `a valid ${type === 'user' ? 'personal namespace' : 'group'} creates a GitLab integration and opens its setup page (${row})`,
      { tag: [Tag.smoke] },
      async ({ backoffice, page, adminApi, cleanup }) => {
        const { codeHosting, gitlabSetup } = backoffice;
        const org = uniqueId(type === 'user' ? 'me' : 'group');
        await codeHosting.open();

        await codeHosting.create(type, org);

        await expect(page).toHaveURL(/#setup-gitlab-[0-9a-f]{6}$/);
        const id = new URL(page.url()).hash.replace('#setup-', '');
        cleanup.add(() => adminApi.deleteIntegration(id));
        await gitlabSetup.expectLoaded();
        const list = await expectJson(await adminApi.listIntegrations(), IntegrationListSchema);
        expect(list.find((i) => i.id === id)).toMatchObject({
          kind: 'gitlab',
          ownerType: type,
          org,
          name: `GitLab · ${org}`,
        });
      },
    );
  }

  test(
    'Esc closes the add form and returns focus to its button (TC-BO-103)',
    { tag: [Tag.regression] },
    async ({ backoffice }) => {
      const { codeHosting } = backoffice;
      await codeHosting.open();
      await codeHosting.createOpen.click();
      await expect(codeHosting.createForm).toBeVisible();

      await codeHosting.ownerName.focus();
      await codeHosting.closeWithEscape();

      await expect(codeHosting.createOpen).toBeFocused();
    },
  );
});

test.describe('backoffice · gitlab setup page', () => {
  test(
    'the setup page has the Payload URL and a secret token that is empty until Show and equals the revealed one (TC-BO-104)',
    { tag: [Tag.smoke] },
    async ({ backoffice, apiContextFor, adminApi, cleanup }) => {
      const { gitlabSetup } = backoffice;
      const { target } = await setupGitlab({ apiContextFor, adminApi, cleanup }, named(uniqueId('group')));
      const revealed = await expectJson(await adminApi.getSecret(target.id), GitlabRevealedSecretSchema);

      await gitlabSetup.open(target.id);

      await expect(gitlabSetup.url).toHaveValue(new RegExp(`${target.ingestPath}$`));
      await expect(gitlabSetup.secret).toHaveValue('');
      await gitlabSetup.showSecret.click();
      await expect(gitlabSetup.secret).toHaveValue(revealed.secret);
      await expect(gitlabSetup.doc).toBeVisible();
    },
  );

  test(
    'the six event ticks start as not seen and the Push one ticks when a signed push arrives (TC-BO-105)',
    { tag: [Tag.smoke] },
    async ({ backoffice, apiContextFor, adminApi, cleanup }) => {
      const { gitlabSetup } = backoffice;
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup }, named(uniqueId('group')));
      const scope = buildGitlabScope({ group: target.integration.org });
      await gitlabSetup.open(target.id);
      for (const slug of ['push', 'tag-push', 'note', 'issue', 'merge-request', 'pipeline'] as const) {
        await expect(gitlabSetup.event(slug)).toHaveAttribute('data-state', 'waiting');
      }

      await expectJson(
        await gitlab.send(target.ingestPath, 'Push Hook', buildPush(scope), {
          secret: target.secret,
          idempotencyKey: uniqueId('delivery'),
        }),
        GitlabAcceptedSchema,
        202,
      );

      await expect(gitlabSetup.event('push')).toHaveAttribute('data-state', 'seen');
      await expect(gitlabSetup.event('tag-push')).toHaveAttribute('data-state', 'waiting');
      await expect(gitlabSetup.event('pipeline')).toHaveAttribute('data-state', 'waiting');
    },
  );

  test(
    'the webhooks link is built from an https address and a project, and an http address is refused (TC-BO-106)',
    { tag: [Tag.regression] },
    async ({ backoffice, apiContextFor, adminApi, cleanup }) => {
      const { gitlabSetup } = backoffice;
      const org = uniqueId('group');
      const project = uniqueId('project');
      const { target } = await setupGitlab({ apiContextFor, adminApi, cleanup }, named(org));
      await gitlabSetup.open(target.id);

      await gitlabSetup.fillLink('http://gitlab.example.com', project);

      await expect(gitlabSetup.baseError).toBeVisible();
      await expect(gitlabSetup.baseError).toContainText('https://');
      await expect(gitlabSetup.openHooks).toHaveCount(0);

      await gitlabSetup.fillLink('https://gitlab.example.com/', project);

      await expect(gitlabSetup.baseError).toBeHidden();
      await expect(gitlabSetup.openHooks).toHaveAttribute(
        'href',
        `https://gitlab.example.com/${org}/${project}/-/hooks`,
      );
      await expect.poll(() => gitlabSetup.stored()).toEqual({ 'bt.gitlab.base': 'https://gitlab.example.com' });
    },
  );
});
