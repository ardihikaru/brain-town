import { test, expect } from '@fixtures';
import { expectJson } from '@api/core/assertions';
import { GitlabAcceptedSchema, GitlabPublicEventSchema } from '@api/rest/gitlab/gitlab.schemas';
import { setupGitlab } from '@api/rest/gitlab/gitlab.setup';
import { ConsumerEventSchema } from '@api/rest/admin/admin.schemas';
import { GithubAcceptedSchema } from '@api/rest/github/github.schemas';
import { setupGithub } from '@api/rest/github/github.setup';
import { buildGithubScope, buildIssue, buildIssuesEvent } from '@data/factories/github.factory';
import {
  buildDocumentedPushSample,
  buildGitlabIssue,
  buildGitlabMergeRequest,
  buildGitlabScope,
  buildIssueHook,
  buildMergeRequestHook,
  buildNoteHook,
  buildPipelineHook,
  buildPush,
  buildTagPush,
} from '@data/factories/gitlab.factory';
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
    "GitLab's Test > Push events sample is pushed as a repo.pushed rollup for the derived repo (TC-STR-095)",
    { tag: [Tag.smoke] },
    async ({ sse, apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const stream = await sse.connect('public');
      const scope = buildGitlabScope();
      const delivery = uniqueId('delivery');

      await expectJson(
        await gitlab.send(target.ingestPath, 'Push Hook', buildDocumentedPushSample(scope), {
          secret: target.secret,
          idempotencyKey: delivery,
        }),
        GitlabAcceptedSchema,
        202,
      );

      const rollup = await stream.waitForJson(
        GitlabPublicEventSchema,
        (e) => e.type === 'repo.pushed' && e.payload.product?.key === scope.project,
        ROLLUP_WINDOW_MS + 10_000,
      );
      expect(rollup.payload).toMatchObject({
        id: `gl-roll-${delivery}`,
        org: scope.group,
        data: { commits: 4, branch: 'master' },
      });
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

  test(
    'a tag push, an issue note, an approval and a pipeline are pushed as their rollups with their data (TC-STR-093)',
    { tag: [Tag.regression] },
    async ({ sse, apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const stream = await sse.connect('public');
      const scope = buildGitlabScope();
      const tag = uniqueId('v');
      const issue = buildGitlabIssue();
      const mr = buildGitlabMergeRequest();
      const runId = Math.floor(Math.random() * 9000) + 100;
      const hooks = [
        ['Tag Push Hook', buildTagPush(scope, tag, 'created')],
        ['Note Hook', buildNoteHook(scope, 'Issue', issue.iid)],
        ['Merge Request Hook', buildMergeRequestHook(scope, 'approval', mr)],
        ['Pipeline Hook', buildPipelineHook(scope, 'success', { runId, jobs: 3 })],
      ] as const;

      for (const [event, payload] of hooks) {
        await expectJson(
          await gitlab.send(target.ingestPath, event, payload, {
            secret: target.secret,
            idempotencyKey: uniqueId('delivery'),
          }),
          GitlabAcceptedSchema,
          202,
        );
      }

      // All four are grouped, so they leave after the 15 s window: one bounded wait until every type of this project has arrived.
      const types = ['ref.created', 'issue.commented', 'pr.reviewed', 'ci.run'];
      await stream.waitForJson(
        GitlabPublicEventSchema,
        (e) => {
          const seen = stream
            .jsonEvents(GitlabPublicEventSchema)
            .filter((x) => x.payload.product?.key === scope.project)
            .map((x) => x.type);
          return e.payload.product?.key === scope.project && types.every((t) => seen.includes(t));
        },
        ROLLUP_WINDOW_MS + 10_000,
      );

      const mine = stream.jsonEvents(GitlabPublicEventSchema).filter((e) => e.payload.product?.key === scope.project);
      const byType = (type: string) => mine.filter((e) => e.type === type);
      expect(byType('ref.created')).toHaveLength(1);
      expect(byType('ref.created')[0]?.payload).toMatchObject({
        org: scope.group,
        data: { refType: 'tag', ref: tag, count: 1 },
      });
      expect(byType('issue.commented')[0]?.payload).toMatchObject({
        task: { id: String(issue.iid), kind: 'issue' },
        data: { count: 1 },
      });
      expect(byType('pr.reviewed')[0]?.payload).toMatchObject({ data: { pr: mr.iid, approved: 1 } });
      expect(byType('ci.run')[0]?.payload).toMatchObject({
        data: { run: runId, status: 'passed', jobs: { total: 3, failed: 0 } },
      });
      for (const e of mine) expect(e.payload.id).toMatch(/^gl-roll-/);
    },
  );

  test(
    'a consumer scoped to kind gitlab receives a GitLab event and not a GitHub one (TC-STR-094)',
    { tag: [Tag.regression] },
    async ({ sse, apiContextFor, adminApi, cleanup, consumer }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const { github, target: ghTarget } = await setupGithub({ apiContextFor, adminApi, cleanup });
      const reader = await consumer({ scope: { kinds: ['gitlab'] } });
      const stream = await sse.connect('consumer', { headers: { authorization: `Bearer ${reader.token}` } });
      const ghDelivery = uniqueId('delivery');
      const glDelivery = uniqueId('delivery');
      const glScope = buildGitlabScope();

      // GitHub first: the stream delivers in order, so once the GitLab event has arrived a GitHub one would have too.
      await expectJson(
        await github.send(ghTarget.ingestPath, 'issues', buildIssuesEvent(buildGithubScope(), 'opened', buildIssue()), {
          secret: ghTarget.secret,
          delivery: ghDelivery,
        }),
        GithubAcceptedSchema,
        202,
      );
      await expectJson(
        await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(glScope, 'open'), {
          secret: target.secret,
          idempotencyKey: glDelivery,
        }),
        GitlabAcceptedSchema,
        202,
      );

      const body = await stream.waitForJson(ConsumerEventSchema, (e) => e.payload.id === `gl-${glDelivery}`);
      expect(body.source).toBe('gitlab');
      expect(body.productKey).toBe(glScope.project);
      expect(body.orgLogin).toBe(glScope.group);
      const sources = stream.jsonEvents(ConsumerEventSchema).map((e) => e.source);
      expect(sources).not.toContain('github');
      expect(stream.jsonEvents(ConsumerEventSchema).map((e) => e.payload.id)).not.toContain(`gh-${ghDelivery}`);
    },
  );
});
