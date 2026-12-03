import { test, expect } from '@fixtures';
import { expectJson } from '@api/core/assertions';
import { GitlabAcceptedSchema, GitlabPublicEventSchema } from '@api/rest/gitlab/gitlab.schemas';
import { setupGitlab } from '@api/rest/gitlab/gitlab.setup';
import { buildGitlabIssue, buildGitlabScope, buildIssueHook, buildPush } from '@data/factories/gitlab.factory';
import { uniqueId } from '@utils/unique';
import { Tag } from '@utils/tags';

// Subscribe first, then deliver through the GitLab client, then assert the pushed event (AGENTS.md §7.2).

/** The window in which grouped deliveries are merged (the e2e stack keeps the production 15 s, as for GitHub). */
const ROLLUP_WINDOW_MS = 15_000;

test.describe('stream · gitlab events', () => {
  test(
    'an issue opened is pushed on /events with a gl- id and the town envelope (TC-STR-090)',
    { tag: [Tag.smoke] },
    async ({ sse, apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const stream = await sse.connect('public');
      const scope = buildGitlabScope();
      const issue = buildGitlabIssue();
      const delivery = uniqueId('delivery');

      await expectJson(
        await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(scope, 'open', issue), {
          secret: target.secret,
          idempotencyKey: delivery,
        }),
        GitlabAcceptedSchema,
        202,
      );

      const pushed = await stream.waitFor(
        (e) => GitlabPublicEventSchema.safeParse(e.json).data?.id === `gl-${delivery}`,
      );
      const body = GitlabPublicEventSchema.parse(pushed.json);
      expect(pushed.event).toBe('issue.opened');
      expect(pushed.id).toBe(String(body.seq));
      expect(body.payload).toEqual({
        id: `gl-${delivery}`,
        type: 'issue.opened',
        at: body.payload.at,
        org: scope.group,
        product: { key: scope.project, name: scope.project, visibility: 'public' },
        task: { id: String(issue.iid), title: issue.title, kind: 'issue' },
        data: { labels: ['#d73a4a'] },
      });
    },
  );

  test(
    'two pushes to one branch become one gl-roll- repo.pushed rollup with the commits summed (TC-STR-091)',
    { tag: [Tag.smoke] },
    async ({ sse, apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const stream = await sse.connect('public');
      const scope = buildGitlabScope();
      const deliveries = [uniqueId('delivery'), uniqueId('delivery')];
      const commits = [2, 3];

      for (const [i, delivery] of deliveries.entries()) {
        const response = await gitlab.send(
          target.ingestPath,
          'Push Hook',
          buildPush(scope, { commits: commits[i], branch: 'main' }),
          { secret: target.secret, idempotencyKey: delivery },
        );
        await expectJson(response, GitlabAcceptedSchema, 202);
      }

      // The server holds grouped deliveries for a 15 s window before it publishes one event, so this is
      // the one bounded wait that must outlast it: window plus one second of flush tick plus a margin.
      const rollup = await stream.waitForJson(
        GitlabPublicEventSchema,
        (e) => e.type === 'repo.pushed' && e.payload.product?.key === scope.project,
        ROLLUP_WINDOW_MS + 10_000,
      );
      expect(rollup.payload).toMatchObject({
        id: `gl-roll-${deliveries[0]}`,
        type: 'repo.pushed',
        org: scope.group,
        data: { commits: 5, branch: 'main' },
      });
      const rollups = stream
        .jsonEvents(GitlabPublicEventSchema)
        .filter((e) => e.type === 'repo.pushed' && e.payload.product?.key === scope.project);
      expect(rollups).toHaveLength(1);
    },
  );

  test(
    'an issue in a private project is pushed under an alias with no title (TC-STR-092)',
    { tag: [Tag.smoke] },
    async ({ sse, apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const stream = await sse.connect('public');
      const scope = buildGitlabScope({ visibilityLevel: 0 });
      const issue = buildGitlabIssue();
      const delivery = uniqueId('delivery');

      await expectJson(
        await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(scope, 'open', issue), {
          secret: target.secret,
          idempotencyKey: delivery,
        }),
        GitlabAcceptedSchema,
        202,
      );

      const body = await stream.waitForJson(GitlabPublicEventSchema, (e) => e.id === `gl-${delivery}`);
      expect(body.payload.product).toMatchObject({ visibility: 'hidden' });
      expect(body.payload.product?.name).not.toBe(scope.project);
      expect(body.payload.task).toEqual({ id: String(issue.iid), kind: 'issue' });
      expect(JSON.stringify(body)).not.toContain(issue.title);
      expect(JSON.stringify(body)).not.toContain(scope.project);
    },
  );
});
