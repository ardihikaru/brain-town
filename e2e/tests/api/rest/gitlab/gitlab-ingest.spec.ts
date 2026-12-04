import { randomUUID } from 'node:crypto';
import { test, expect } from '@fixtures';
import { expectError, expectJson } from '@api/core/assertions';
import { AdminEventListSchema, IntegrationListSchema } from '@api/rest/admin/admin.schemas';
import {
  CreatedGitlabIntegrationSchema,
  GitlabAcceptedSchema,
  GitlabEnvelopeSchema,
  GitlabIgnoredSchema,
  GitlabRevealedSecretSchema,
  GitlabRotatedSecretSchema,
  GitlabSkippedSchema,
} from '@api/rest/gitlab/gitlab.schemas';
import { setupGitlab } from '@api/rest/gitlab/gitlab.setup';
import { setupGithub } from '@api/rest/github/github.setup';
import {
  buildDocumentedPushSample,
  buildGitlabBotUsername,
  buildGitlabIssue,
  buildGitlabMergeRequest,
  buildGitlabScope,
  buildGitlabUsername,
  buildIssueHook,
  buildMergeRequestHook,
  buildNoteHook,
  buildPipelineHook,
  buildPush,
  buildTagPush,
  draftToReadyChanges,
  projectIdOf,
  withoutPathWithNamespace,
  withoutProjectField,
  withoutVisibility,
  type GitlabPayload,
} from '@data/factories/gitlab.factory';
import { uniqueId } from '@utils/unique';
import { Tag } from '@utils/tags';

// Contract: docs/integrations/gitlab.md. Grouped hooks (push, tag push, notes, approvals, pipelines) are queued in a
// rollup and reach the store after its window, so single-event assertions use the hooks that are not grouped.

test.describe('ingest · gitlab webhook', () => {
  test(
    'an issue opened, assigned and closed is accepted (202) and stored as town events (TC-ING-080)',
    { tag: [Tag.smoke] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const scope = buildGitlabScope();
      const issue = buildGitlabIssue();
      const steps: { action: 'open' | 'update' | 'close'; payload: GitlabPayload; key: string }[] = [
        { action: 'open', payload: buildIssueHook(scope, 'open', issue), key: uniqueId('delivery') },
        {
          action: 'update',
          payload: buildIssueHook(scope, 'update', issue, { assignees: [buildGitlabUsername()] }),
          key: uniqueId('delivery'),
        },
        { action: 'close', payload: buildIssueHook(scope, 'close', issue), key: uniqueId('delivery') },
      ];

      for (const step of steps) {
        const response = await gitlab.send(target.ingestPath, 'Issue Hook', step.payload, {
          secret: target.secret,
          idempotencyKey: step.key,
        });
        await expectJson(response, GitlabAcceptedSchema, 202);
      }

      const events = await expectJson(await adminApi.events({ integration: target.id }), AdminEventListSchema);
      expect(events.map((e) => e.type)).toEqual(['issue.closed', 'issue.assigned', 'issue.opened']);
      expect(events.map((e) => e.id)).toEqual(steps.map((s) => `gl-${s.key}`).reverse());
      expect(events[0]?.kind).toBe('gitlab');
      const opened = GitlabEnvelopeSchema.parse(events[2]?.raw);
      expect(opened).toMatchObject({
        org: scope.group,
        product: { key: scope.project, name: scope.project, visibility: 'public' },
        task: { id: String(issue.iid), title: issue.title, kind: 'issue' },
        data: { labels: ['#d73a4a'] },
      });
      expect(GitlabEnvelopeSchema.parse(events[0]?.raw).data).toEqual({ reason: 'completed' });
    },
  );

  test(
    'a delivery with another X-Gitlab-Token is refused (401) and logged as rejected (TC-ING-081)',
    { tag: [Tag.smoke] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });

      const response = await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(buildGitlabScope(), 'open'), {
        secret: target.secret,
        token: 'whsec_not-the-integrations-secret',
        idempotencyKey: uniqueId('delivery'),
      });

      await expectError(response, 401);
      const rejected = await expectJson(
        await adminApi.events({ integration: target.id, delivery: 'rejected' }),
        AdminEventListSchema,
      );
      expect(rejected).toHaveLength(1);
      expect(rejected[0]).toMatchObject({ kind: 'gitlab', type: 'Issue Hook', status: 401 });
    },
  );

  test(
    'a delivery without X-Gitlab-Token is refused (401) (TC-ING-082)',
    { tag: [Tag.smoke] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });

      const response = await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(buildGitlabScope(), 'open'), {
        secret: target.secret,
        noToken: true,
        idempotencyKey: uniqueId('delivery'),
      });

      await expectError(response, 401);
    },
  );

  test(
    'the GitLab path of a GitHub integration is refused (401) even with its secret (TC-ING-083)',
    { tag: [Tag.regression] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const { target: github } = await setupGithub({ apiContextFor, adminApi, cleanup });

      const response = await gitlab.send(
        `/ingest/gitlab/${github.id}`,
        'Issue Hook',
        buildIssueHook(buildGitlabScope(), 'open'),
        { secret: github.secret, idempotencyKey: uniqueId('delivery') },
      );

      await expectError(response, 401);
    },
  );

  test(
    'a delivery of another content type is refused (415) (TC-ING-084)',
    { tag: [Tag.regression] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });

      const response = await gitlab.send(
        target.ingestPath,
        'Issue Hook',
        JSON.stringify(buildIssueHook(buildGitlabScope(), 'open')),
        { secret: target.secret, idempotencyKey: uniqueId('delivery'), contentType: 'text/plain' },
      );

      await expectError(response, 415);
    },
  );

  test(
    'an event the town does not use is ignored (202) and not stored (TC-ING-085)',
    { tag: [Tag.regression] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });

      const response = await gitlab.send(
        target.ingestPath,
        'Wiki Page Hook',
        { object_kind: 'wiki_page', project: { path_with_namespace: `${uniqueId('group')}/${uniqueId('project')}` } },
        { secret: target.secret, idempotencyKey: uniqueId('delivery') },
      );

      await expectJson(response, GitlabIgnoredSchema, 202);
      const events = await expectJson(await adminApi.events({ integration: target.id }), AdminEventListSchema);
      expect(events).toEqual([]);
    },
  );

  test(
    'a confidential issue is ignored (202) and never stored, by event name or by flag (TC-ING-086)',
    { tag: [Tag.smoke] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const scope = buildGitlabScope();
      const issue = buildGitlabIssue({ confidential: true });

      const byFlag = await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(scope, 'open', issue), {
        secret: target.secret,
        idempotencyKey: uniqueId('delivery'),
      });
      const byName = await gitlab.send(
        target.ingestPath,
        'Confidential Issue Hook',
        buildIssueHook(scope, 'open', issue),
        { secret: target.secret, idempotencyKey: uniqueId('delivery') },
      );

      await expectJson(byFlag, GitlabIgnoredSchema, 202);
      await expectJson(byName, GitlabIgnoredSchema, 202);
      const events = await expectJson(await adminApi.events({ integration: target.id }), AdminEventListSchema);
      expect(events).toEqual([]);
    },
  );

  test(
    'a delivery with no Idempotency-Key and no X-Gitlab-Event-UUID is refused (422, field Idempotency-Key) (TC-ING-087)',
    { tag: [Tag.smoke] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });

      const response = await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(buildGitlabScope(), 'open'), {
        secret: target.secret,
      });

      await expectError(response, 422, 'Idempotency-Key');
    },
  );

  test(
    'X-Gitlab-Webhook-UUID alone is not a delivery id (422), because it is constant per hook (TC-ING-088)',
    { tag: [Tag.smoke] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });

      const response = await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(buildGitlabScope(), 'open'), {
        secret: target.secret,
        webhookUuid: randomUUID(),
      });

      await expectError(response, 422, 'Idempotency-Key');
    },
  );

  test(
    'X-Gitlab-Event-UUID is the delivery id when there is no Idempotency-Key, and a shared webhook uuid never dedupes (TC-ING-089)',
    { tag: [Tag.regression] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const scope = buildGitlabScope();
      const webhookUuid = randomUUID();
      const eventUuid = randomUUID();

      await expectJson(
        await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(scope, 'open'), {
          secret: target.secret,
          eventUuid,
          webhookUuid,
        }),
        GitlabAcceptedSchema,
        202,
      );
      await expectJson(
        await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(scope, 'open'), {
          secret: target.secret,
          idempotencyKey: uniqueId('delivery'),
          webhookUuid,
        }),
        GitlabAcceptedSchema,
        202,
      );

      const events = await expectJson(await adminApi.events({ integration: target.id }), AdminEventListSchema);
      expect(events.map((e) => e.id)).toContain(`gl-${eventUuid}`);
      expect(events).toHaveLength(2);
    },
  );

  test(
    'the same Idempotency-Key twice is a duplicate (409, field Idempotency-Key) (TC-ING-090)',
    { tag: [Tag.smoke] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const body = buildIssueHook(buildGitlabScope(), 'open');
      const idempotencyKey = uniqueId('delivery');
      await expectJson(
        await gitlab.send(target.ingestPath, 'Issue Hook', body, { secret: target.secret, idempotencyKey }),
        GitlabAcceptedSchema,
        202,
      );

      const resend = await gitlab.send(target.ingestPath, 'Issue Hook', body, {
        secret: target.secret,
        idempotencyKey,
      });

      await expectError(resend, 409, 'Idempotency-Key');
      const events = await expectJson(await adminApi.events({ integration: target.id }), AdminEventListSchema);
      expect(events).toHaveLength(1);
    },
  );

  test(
    'a merge request opened, merged and closed is stored as pr.opened, pr.merged and pr.closed (TC-ING-091)',
    { tag: [Tag.smoke] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const scope = buildGitlabScope();
      const issue = buildGitlabIssue();
      const mr = buildGitlabMergeRequest({ description: `Closes #${issue.iid}`, draft: true });

      for (const action of ['open', 'merge', 'close']) {
        const response = await gitlab.send(
          target.ingestPath,
          'Merge Request Hook',
          buildMergeRequestHook(scope, action, mr),
          {
            secret: target.secret,
            idempotencyKey: uniqueId('delivery'),
          },
        );
        await expectJson(response, GitlabAcceptedSchema, 202);
      }

      const events = await expectJson(await adminApi.events({ integration: target.id }), AdminEventListSchema);
      expect(events.map((e) => e.type)).toEqual(['pr.closed', 'pr.merged', 'pr.opened']);
      const opened = GitlabEnvelopeSchema.parse(events[2]?.raw);
      expect(opened.task).toMatchObject({ id: String(mr.iid), kind: 'pr', title: mr.title });
      expect(opened.data).toEqual({
        pr: mr.iid,
        issue: issue.iid,
        draft: true,
        gitlab: {
          host: 'gitlab.example.com',
          pathWithNamespace: `${scope.group}/${scope.project}`,
          projectId: expect.any(Number),
        },
      });
      expect(GitlabEnvelopeSchema.parse(events[1]?.raw).data).toMatchObject({ pr: mr.iid, issue: issue.iid });
    },
  );

  test(
    'push, tag push, note, approval and pipeline hooks are accepted (202) into their rollups (TC-ING-092)',
    { tag: [Tag.smoke] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const scope = buildGitlabScope();
      const issue = buildGitlabIssue();
      const mr = buildGitlabMergeRequest();
      const hooks: [string, GitlabPayload][] = [
        ['Push Hook', buildPush(scope, { commits: 2 })],
        ['Push Hook', buildPush(scope, { kind: 'created', branch: 'feature' })],
        ['Push Hook', buildPush(scope, { kind: 'deleted', branch: 'feature' })],
        ['Tag Push Hook', buildTagPush(scope, 'v1.0.0', 'created')],
        ['Tag Push Hook', buildTagPush(scope, 'v1.0.0', 'deleted')],
        ['Note Hook', buildNoteHook(scope, 'Issue', issue.iid)],
        ['Note Hook', buildNoteHook(scope, 'MergeRequest', mr.iid)],
        ['Merge Request Hook', buildMergeRequestHook(scope, 'approval', mr)],
        ['Pipeline Hook', buildPipelineHook(scope, 'success', { mr: mr.iid })],
        ['Pipeline Hook', buildPipelineHook(scope, 'failed')],
      ];

      for (const [event, payload] of hooks) {
        const response = await gitlab.send(target.ingestPath, event, payload, {
          secret: target.secret,
          idempotencyKey: uniqueId('delivery'),
        });
        await expectJson(response, GitlabAcceptedSchema, 202);
      }
    },
  );

  test(
    'actions the town does not use are ignored (202) and not stored (TC-ING-093)',
    { tag: [Tag.regression] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const scope = buildGitlabScope();
      const mr = buildGitlabMergeRequest();
      const hooks: [string, GitlabPayload][] = [
        ['Push Hook', buildPush(scope, { commits: 0 })],
        ['Merge Request Hook', buildMergeRequestHook(scope, 'update', mr)],
        ['Merge Request Hook', buildMergeRequestHook(scope, 'approved', mr)],
        ['Merge Request Hook', buildMergeRequestHook(scope, 'unapproval', mr)],
        ['Issue Hook', buildIssueHook(scope, 'update', buildGitlabIssue())],
        ['Note Hook', buildNoteHook(scope, 'Commit', 1)],
        ['Pipeline Hook', buildPipelineHook(scope, 'running')],
      ];

      for (const [event, payload] of hooks) {
        const response = await gitlab.send(target.ingestPath, event, payload, {
          secret: target.secret,
          idempotencyKey: uniqueId('delivery'),
        });
        await expectJson(response, GitlabIgnoredSchema, 202);
      }

      const events = await expectJson(await adminApi.events({ integration: target.id }), AdminEventListSchema);
      expect(events).toEqual([]);
    },
  );

  test(
    'a note and an approval from a bot are skipped (202) and not stored (TC-ING-094)',
    { tag: [Tag.regression] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const scope = buildGitlabScope();
      const bot = buildGitlabBotUsername();
      const mr = buildGitlabMergeRequest();

      const note = await gitlab.send(
        target.ingestPath,
        'Note Hook',
        buildNoteHook(scope, 'Issue', buildGitlabIssue().iid, { username: bot }),
        { secret: target.secret, idempotencyKey: uniqueId('delivery') },
      );
      const approval = await gitlab.send(
        target.ingestPath,
        'Merge Request Hook',
        buildMergeRequestHook(scope, 'approval', mr, { username: bot }),
        { secret: target.secret, idempotencyKey: uniqueId('delivery') },
      );

      await expectJson(note, GitlabSkippedSchema, 202);
      await expectJson(approval, GitlabSkippedSchema, 202);
      const events = await expectJson(await adminApi.events({ integration: target.id }), AdminEventListSchema);
      expect(events).toEqual([]);
    },
  );

  for (const [label, row, level] of [
    ['private', 'TC-ING-095', 0],
    ['internal', 'TC-ING-096', 10],
  ] as const) {
    test(
      `an issue in a ${label} project is a hidden product and its public view is masked (${row})`,
      { tag: [Tag.smoke] },
      async ({ apiContextFor, adminApi, cleanup }) => {
        const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
        const scope = buildGitlabScope({ visibilityLevel: level });
        const issue = buildGitlabIssue();

        await expectJson(
          await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(scope, 'open', issue), {
            secret: target.secret,
            idempotencyKey: uniqueId('delivery'),
          }),
          GitlabAcceptedSchema,
          202,
        );

        const events = await expectJson(await adminApi.events({ integration: target.id }), AdminEventListSchema);
        expect(events).toHaveLength(1);
        const publicPayload = GitlabEnvelopeSchema.parse(events[0]?.public.payload);
        expect(publicPayload.product).toMatchObject({ visibility: 'hidden' });
        expect(publicPayload.product?.name).not.toBe(scope.project);
        expect(publicPayload.task).toEqual({ id: String(issue.iid), kind: 'issue' });
        const publicText = JSON.stringify(events[0]?.public);
        expect(publicText).not.toContain(scope.project);
        expect(publicText).not.toContain(issue.title);
      },
    );
  }

  test(
    'a project without visibility_level is treated as hidden (TC-ING-097)',
    { tag: [Tag.regression] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const scope = buildGitlabScope();

      await expectJson(
        await gitlab.send(target.ingestPath, 'Issue Hook', withoutVisibility(buildIssueHook(scope, 'open')), {
          secret: target.secret,
          idempotencyKey: uniqueId('delivery'),
        }),
        GitlabAcceptedSchema,
        202,
      );

      const events = await expectJson(await adminApi.events({ integration: target.id }), AdminEventListSchema);
      expect(GitlabEnvelopeSchema.parse(events[0]?.public.payload).product).toMatchObject({ visibility: 'hidden' });
      expect(JSON.stringify(events[0]?.public)).not.toContain(scope.project);
    },
  );

  test(
    "a delivery for another group than the integration's is refused (422, field organization) (TC-ING-098)",
    { tag: [Tag.smoke] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const scope = buildGitlabScope();
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup }, { org: scope.group });

      const response = await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(buildGitlabScope(), 'open'), {
        secret: target.secret,
        idempotencyKey: uniqueId('delivery'),
      });

      await expectError(response, 422, 'organization');
      const rejected = await expectJson(
        await adminApi.events({ integration: target.id, delivery: 'rejected' }),
        AdminEventListSchema,
      );
      expect(rejected).toHaveLength(1);
      expect(rejected[0]).toMatchObject({ status: 422, type: 'Issue Hook' });
    },
  );

  test(
    'the group is compared case-insensitively and an integration without one adopts the first (TC-ING-099)',
    { tag: [Tag.regression] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const scope = buildGitlabScope();
      const known = await setupGitlab({ apiContextFor, adminApi, cleanup }, { org: scope.group });
      const unset = await setupGitlab({ apiContextFor, adminApi, cleanup });

      const upper = await known.gitlab.send(
        known.target.ingestPath,
        'Issue Hook',
        buildIssueHook({ ...scope, group: scope.group.toUpperCase() }, 'open'),
        { secret: known.target.secret, idempotencyKey: uniqueId('delivery') },
      );
      await expectJson(upper, GitlabAcceptedSchema, 202);
      const adopted = buildGitlabScope();
      await expectJson(
        await unset.gitlab.send(unset.target.ingestPath, 'Issue Hook', buildIssueHook(adopted, 'open'), {
          secret: unset.target.secret,
          idempotencyKey: uniqueId('delivery'),
        }),
        GitlabAcceptedSchema,
        202,
      );

      const list = await expectJson(await adminApi.listIntegrations(), IntegrationListSchema);
      expect(list.find((i) => i.id === unset.target.id)?.org).toBe(adopted.group);
    },
  );

  test(
    'creating a GitLab integration returns a whsec_ secret and the payload path (TC-ING-100)',
    { tag: [Tag.smoke] },
    async ({ adminApi, cleanup }) => {
      const created = await expectJson(
        await adminApi.createIntegration({ kind: 'gitlab', name: uniqueId('gitlab') }),
        CreatedGitlabIntegrationSchema,
        201,
      );
      cleanup.add(() => adminApi.deleteIntegration(created.integration.id));

      expect(created.integration.kind).toBe('gitlab');
      expect(created.ingestPath).toBe(`/ingest/gitlab/${created.integration.id}`);
      expect(created.integration.tokenHint).toBe(created.token.slice(-4));
    },
  );

  test(
    'the secret can be revealed again and it is the X-Gitlab-Token that is accepted (TC-ING-101)',
    { tag: [Tag.smoke] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });

      const revealed = await expectJson(await adminApi.getSecret(target.id), GitlabRevealedSecretSchema);

      expect(revealed.secret).toBe(target.secret);
      const response = await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(buildGitlabScope(), 'open'), {
        secret: revealed.secret,
        idempotencyKey: uniqueId('delivery'),
      });
      await expectJson(response, GitlabAcceptedSchema, 202);
    },
  );

  test(
    'rotating makes the old secret fail (401) and the new one pass (TC-ING-102)',
    { tag: [Tag.smoke] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const body = buildIssueHook(buildGitlabScope(), 'open');

      const rotated = await expectJson(await adminApi.rotateToken(target.id), GitlabRotatedSecretSchema);

      expect(rotated.token).not.toBe(target.secret);

      await test.step('the old secret is refused', async () => {
        const response = await gitlab.send(target.ingestPath, 'Issue Hook', body, {
          secret: target.secret,
          idempotencyKey: uniqueId('delivery'),
        });
        await expectError(response, 401);
      });

      await test.step('the new secret is accepted and is what reveal returns', async () => {
        const response = await gitlab.send(target.ingestPath, 'Issue Hook', body, {
          secret: rotated.token,
          idempotencyKey: uniqueId('delivery'),
        });
        await expectJson(response, GitlabAcceptedSchema, 202);
        const revealed = await expectJson(await adminApi.getSecret(target.id), GitlabRevealedSecretSchema);
        expect(revealed.secret).toBe(rotated.token);
      });
    },
  );

  test(
    'a delivery records its X-Gitlab-Event name on the integration (TC-ING-103)',
    { tag: [Tag.regression] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });

      await expectJson(
        await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(buildGitlabScope(), 'open'), {
          secret: target.secret,
          idempotencyKey: uniqueId('delivery'),
        }),
        GitlabAcceptedSchema,
        202,
      );

      const list = await expectJson(await adminApi.listIntegrations(), IntegrationListSchema);
      expect(list.find((i) => i.id === target.id)?.events).toEqual(['Issue Hook']);
    },
  );

  test(
    "GitLab's own Test > Push events sample, with no project.path, is accepted (202) (TC-ING-104)",
    { tag: [Tag.smoke] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const sample = buildDocumentedPushSample(buildGitlabScope());

      const response = await gitlab.send(target.ingestPath, 'Push Hook', sample, {
        secret: target.secret,
        idempotencyKey: uniqueId('delivery'),
      });

      expect(sample.project).not.toHaveProperty('path');
      await expectJson(response, GitlabAcceptedSchema, 202);
    },
  );

  test(
    'a project in nested subgroups is keyed by its last segment under the top group (TC-ING-105)',
    { tag: [Tag.regression] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const scope = buildGitlabScope({ subgroups: [uniqueId('sub')] });

      await expectJson(
        await gitlab.send(target.ingestPath, 'Issue Hook', buildIssueHook(scope, 'open'), {
          secret: target.secret,
          idempotencyKey: uniqueId('delivery'),
        }),
        GitlabAcceptedSchema,
        202,
      );

      const events = await expectJson(await adminApi.events({ integration: target.id }), AdminEventListSchema);
      expect(events).toHaveLength(1);
      expect(GitlabEnvelopeSchema.parse(events[0]?.raw)).toMatchObject({
        org: scope.group,
        product: { key: scope.project, name: scope.project, visibility: 'public' },
      });
    },
  );

  test(
    'a project with no path_with_namespace and no path is refused (422, field project) (TC-ING-106)',
    { tag: [Tag.regression] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const payload = withoutPathWithNamespace(buildIssueHook(buildGitlabScope(), 'open'));

      const response = await gitlab.send(target.ingestPath, 'Issue Hook', payload, {
        secret: target.secret,
        idempotencyKey: uniqueId('delivery'),
      });

      await expectError(response, 422, 'project');
    },
  );

  test(
    'a confidential note sent as Note Hook with event_type confidential_note is ignored (202) and not stored (TC-ING-107)',
    { tag: [Tag.regression] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const payload = buildNoteHook(buildGitlabScope(), 'Issue', buildGitlabIssue().iid, { confidential: true });

      const response = await gitlab.send(target.ingestPath, 'Note Hook', payload, {
        secret: target.secret,
        idempotencyKey: uniqueId('delivery'),
      });

      expect(payload.event_type).toBe('confidential_note');
      await expectJson(response, GitlabIgnoredSchema, 202);
      const events = await expectJson(await adminApi.events({ integration: target.id }), AdminEventListSchema);
      expect(events).toEqual([]);
    },
  );

  test(
    'every merge request event carries data.gitlab in the stored envelope and not in the public view (TC-ING-108)',
    { tag: [Tag.smoke] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const scope = buildGitlabScope({ host: 'gitlab.team.example' });
      const mr = buildGitlabMergeRequest();

      for (const action of ['open', 'merge', 'close']) {
        const payload = buildMergeRequestHook(scope, action, mr);
        await expectJson(
          await gitlab.send(target.ingestPath, 'Merge Request Hook', payload, {
            secret: target.secret,
            idempotencyKey: uniqueId('delivery'),
          }),
          GitlabAcceptedSchema,
          202,
        );
      }

      const events = await expectJson(await adminApi.events({ integration: target.id }), AdminEventListSchema);
      expect(events.map((e) => e.type).sort()).toEqual(['pr.closed', 'pr.merged', 'pr.opened']);
      for (const e of events) {
        expect(GitlabEnvelopeSchema.parse(e.raw).data).toMatchObject({
          gitlab: {
            host: 'gitlab.team.example',
            pathWithNamespace: `${scope.group}/${scope.project}`,
            projectId: expect.any(Number),
          },
        });
        expect(JSON.stringify(e.public)).not.toContain('pathWithNamespace');
        expect((e.public.payload.data as Record<string, unknown>)?.gitlab).toBeUndefined();
      }
    },
  );

  test(
    'a project id or web_url that is missing leaves data.gitlab out and the event is still stored (TC-ING-109)',
    { tag: [Tag.regression] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const scope = buildGitlabScope();
      const whole = buildMergeRequestHook(scope, 'open', buildGitlabMergeRequest());
      const hooks: GitlabPayload[] = [
        withoutProjectField(whole, 'id'),
        withoutProjectField(buildMergeRequestHook(scope, 'open', buildGitlabMergeRequest()), 'web_url'),
      ];
      expect(projectIdOf(whole)).toEqual(expect.any(Number));

      for (const payload of hooks) {
        await expectJson(
          await gitlab.send(target.ingestPath, 'Merge Request Hook', payload, {
            secret: target.secret,
            idempotencyKey: uniqueId('delivery'),
          }),
          GitlabAcceptedSchema,
          202,
        );
      }

      const events = await expectJson(await adminApi.events({ integration: target.id }), AdminEventListSchema);
      expect(events).toHaveLength(2);
      for (const e of events) {
        const data = GitlabEnvelopeSchema.parse(e.raw).data ?? {};
        expect(data).toHaveProperty('pr');
        expect(data).not.toHaveProperty('gitlab');
      }
    },
  );

  test(
    'the integration is pinned to the host of its first delivery and another host is refused (422, field project) (TC-ING-110)',
    { tag: [Tag.smoke] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const scope = buildGitlabScope({ host: 'gitlab.first.example' });
      const send = (payload: GitlabPayload) =>
        gitlab.send(target.ingestPath, 'Issue Hook', payload, {
          secret: target.secret,
          idempotencyKey: uniqueId('delivery'),
        });

      await expectJson(await send(buildIssueHook(scope, 'open')), GitlabAcceptedSchema, 202);
      const pinned = await expectJson(await adminApi.listIntegrations(), IntegrationListSchema);
      expect(pinned.find((i) => i.id === target.id)?.instance).toBe('gitlab.first.example');

      await expectError(await send(buildIssueHook({ ...scope, host: 'gitlab.other.example' }, 'open')), 422, 'project');
      const rejected = await expectJson(
        await adminApi.events({ integration: target.id, delivery: 'rejected' }),
        AdminEventListSchema,
      );
      expect(rejected).toHaveLength(1);
      expect(rejected[0]).toMatchObject({ status: 422 });

      await expectJson(await send(buildIssueHook(scope, 'open')), GitlabAcceptedSchema, 202);
      const again = await expectJson(await adminApi.listIntegrations(), IntegrationListSchema);
      expect(again.find((i) => i.id === target.id)?.instance).toBe('gitlab.first.example');
    },
  );

  test(
    'a merge request update that turns a draft into a ready one is stored as pr.opened with draft false (TC-ING-111)',
    { tag: [Tag.smoke] },
    async ({ apiContextFor, adminApi, cleanup }) => {
      const { gitlab, target } = await setupGitlab({ apiContextFor, adminApi, cleanup });
      const scope = buildGitlabScope();
      const mr = buildGitlabMergeRequest({ draft: false });

      await expectJson(
        await gitlab.send(
          target.ingestPath,
          'Merge Request Hook',
          buildMergeRequestHook(scope, 'update', mr, { changes: draftToReadyChanges() }),
          { secret: target.secret, idempotencyKey: uniqueId('delivery') },
        ),
        GitlabAcceptedSchema,
        202,
      );

      const events = await expectJson(await adminApi.events({ integration: target.id }), AdminEventListSchema);
      expect(events.map((e) => e.type)).toEqual(['pr.opened']);
      const data = GitlabEnvelopeSchema.parse(events[0]?.raw).data;
      expect(data).toMatchObject({
        pr: mr.iid,
        draft: false,
        gitlab: { pathWithNamespace: `${scope.group}/${scope.project}` },
      });
    },
  );
});
