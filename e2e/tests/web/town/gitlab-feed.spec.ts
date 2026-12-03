import { test, expect } from '@fixtures';
import { expectJson } from '@api/core/assertions';
import { GithubAcceptedSchema } from '@api/rest/github/github.schemas';
import { setupGithub } from '@api/rest/github/github.setup';
import { GitlabAcceptedSchema } from '@api/rest/gitlab/gitlab.schemas';
import { setupGitlab } from '@api/rest/gitlab/gitlab.setup';
import { buildGithubScope, buildIssue, buildIssuesEvent } from '@data/factories/github.factory';
import { buildGitlabIssue, buildGitlabScope, buildIssueHook } from '@data/factories/gitlab.factory';
import { uniqueId } from '@utils/unique';
import { Tag } from '@utils/tags';

// GitLab owners share Code Valley's gates with GitHub owners; the gate of a GitLab-only owner carries host "gitlab" in the
// town's plain-data hook (the canvas has no DOM). Arrange via API, open the town, read the hook.

test.describe('town · gitlab feed and gates', () => {
  test(
    'an issue opened in a GitLab project appears in the feed under the project name (TC-TOWN-070)',
    { tag: [Tag.smoke] },
    async ({ town, apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      await town.home.goto();
      await expect(town.home.mode).toHaveText('live SSE');
      const scope = buildGitlabScope();
      const issue = buildGitlabIssue();

      await expectJson(
        await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(scope, 'open', issue), {
          secret: target.secret,
          idempotencyKey: uniqueId('delivery'),
        }),
        GitlabAcceptedSchema,
        202,
      );

      const line = town.home.logLines.filter({ hasText: scope.project });
      await expect(line).toContainText('issue.opened');
      await expect(line).toContainText(`#${issue.iid}`);
    },
  );

  test(
    'a new GitLab group that first appears while the page is open gets a gate with host gitlab (TC-TOWN-071)',
    { tag: [Tag.smoke] },
    async ({ town, apiContextFor, adminApi, cleanup }) => {
      const scope = buildGitlabScope();
      // No org on the integration: it adopts the group of the first delivery, so the owner appears mid-session.
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup }, { ownerType: 'organization' });
      await town.home.goto();
      await expect(town.home.mode).toHaveText('live SSE');
      expect((await town.home.valley()).owners[scope.group]).toBeUndefined();

      await expectJson(
        await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(scope, 'open'), {
          secret: target.secret,
          idempotencyKey: uniqueId('delivery'),
        }),
        GitlabAcceptedSchema,
        202,
      );

      await expect
        .poll(async () => (await town.home.valley()).owners[scope.group], {
          message: 'the GitLab group is added with the host its event carried',
        })
        .toMatchObject({ host: 'gitlab', halls: [scope.project] });
    },
  );

  test(
    'a GitLab group that exists before the page loads is drawn from the snapshot with host gitlab (TC-TOWN-072)',
    { tag: [Tag.regression] },
    async ({ town, apiContextFor, adminApi, cleanup }) => {
      const scope = buildGitlabScope();
      const { gitlab, target } = await setupGitlab(
        { apiContextFor, adminApi, cleanup },
        { org: scope.group, ownerType: 'organization' },
      );
      await expectJson(
        await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(scope, 'open'), {
          secret: target.secret,
          idempotencyKey: uniqueId('delivery'),
        }),
        GitlabAcceptedSchema,
        202,
      );

      await town.home.goto();

      await expect
        .poll(async () => (await town.home.valley()).owners[scope.group], {
          message: 'the owner is drawn from /api/town with its kind',
        })
        .toMatchObject({ host: 'gitlab', type: 'organization', hidden: false, halls: [scope.project] });
    },
  );

  test(
    'a GitHub owner keeps host github next to GitLab ones (TC-TOWN-073)',
    { tag: [Tag.regression] },
    async ({ town, apiContextFor, adminApi, cleanup }) => {
      const scope = buildGithubScope();
      const { github, target } = await setupGithub(
        { apiContextFor, adminApi, cleanup },
        { org: scope.org, ownerType: scope.ownerType ?? 'organization' },
      );
      await expectJson(
        await github.send(target.ingestPath, 'issues', buildIssuesEvent(scope, 'opened', buildIssue()), {
          secret: target.secret,
          delivery: uniqueId('delivery'),
        }),
        GithubAcceptedSchema,
        202,
      );

      await town.home.goto();

      await expect
        .poll(async () => (await town.home.valley()).owners[scope.org], { message: 'the GitHub owner is drawn' })
        .toMatchObject({ host: 'github', halls: [scope.repo] });
    },
  );
});
