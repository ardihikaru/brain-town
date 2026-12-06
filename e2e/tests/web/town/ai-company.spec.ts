import { test, expect } from '@fixtures';
import { expectStatus } from '@api/core/assertions';
import { setupGithub } from '@api/rest/github/github.setup';
import { buildGithubScope } from '@data/factories/github.factory';
import { buildAiFinished, buildAiStarted, buildRequestParts } from '@data/factories/ai-company.factory';
import { Tag } from '@utils/tags';

// The AI Company in the town: ai.request.* events from the ingest API → the town's own hook (aiSnapshot) and live feed.
// Requests are found by their unique id, so requests of parallel tests in the same lanes never matter.

test.describe('town · AI Company', () => {
  test(
    'a request joins its lane on started and leaves on finished, with one feed line (TC-TOWN-080)',
    { tag: [Tag.smoke] },
    async ({ town, ingestApi, integration, sse, apiContextFor, adminApi, cleanup }) => {
      // The town only leaves its sample mode once a real GitHub owner is known, so give it one.
      const scope = buildGithubScope();
      await setupGithub(
        { apiContextFor, adminApi, cleanup },
        { org: scope.org, ownerType: scope.ownerType ?? 'organization' },
      );
      const ai = await integration('ai');
      // Only this test's events reach the page: AI finishes of parallel specs would take the feed's one AI line per 2 s.
      const stream = await sse.connect('public');
      const feed = await town.home.gotoIsolated();
      await town.home.expectAiHydrated();
      const parts = buildRequestParts('ai');
      const okBefore = (await town.home.ai()).lastHour.ok;

      const started = buildAiStarted(parts);
      await expectStatus(await ingestApi.send(ai.ingestPath, started, { token: ai.token }), 202);
      feed.deliver(await stream.waitFor((e) => e.data.includes(started.id)));

      await expect.poll(async () => (await town.home.ai()).lanes.ai.requests).toContain(parts.request);
      expect((await town.home.ai()).lanes.ai.inProgress).toBeGreaterThan(0);

      const finished = buildAiFinished(parts, { data: { ...buildAiFinished(parts).data, durationMs: 1500 } });
      await expectStatus(await ingestApi.send(ai.ingestPath, finished, { token: ai.token }), 202);
      feed.deliver(await stream.waitFor((e) => e.data.includes(finished.id)));

      await expect.poll(async () => (await town.home.ai()).lanes.ai.requests).not.toContain(parts.request);
      await expect.poll(async () => (await town.home.ai()).lastHour.ok).toBeGreaterThan(okBefore);
      await expect(town.home.logLines.filter({ hasText: 'done in 1.5 s' })).toContainText('ai.request.finished');
      await expect(town.home.logLines.filter({ hasText: 'ai.request.started' })).toHaveCount(0);
    },
  );

  test(
    'a request started before the page loads is in progress after hydration (TC-TOWN-081)',
    { tag: [Tag.regression] },
    async ({ town, ingestApi, integration }) => {
      const ai = await integration('ai');
      const parts = buildRequestParts('tts');
      await expectStatus(await ingestApi.send(ai.ingestPath, buildAiStarted(parts), { token: ai.token }), 202);

      await town.home.goto();

      await town.home.expectAiHydrated();
      const snapshot = await town.home.ai();
      expect(snapshot.source).toBe('live');
      expect(snapshot.lanes.tts.requests).toContain(parts.request);
      expect(snapshot.lanes.tts.inProgress).toBeGreaterThan(0);
    },
  );

  test(
    'a finished request is not in progress after hydration (TC-TOWN-082)',
    { tag: [Tag.regression] },
    async ({ town, ingestApi, integration }) => {
      const ai = await integration('ai');
      const parts = buildRequestParts('stt');
      await expectStatus(await ingestApi.send(ai.ingestPath, buildAiStarted(parts), { token: ai.token }), 202);
      await expectStatus(await ingestApi.send(ai.ingestPath, buildAiFinished(parts), { token: ai.token }), 202);

      await town.home.goto();

      await town.home.expectAiHydrated();
      expect((await town.home.ai()).lanes.stt.requests).not.toContain(parts.request);
    },
  );

  test(
    'the simulator puts traffic in all three lanes, draws at most 36 figures and has the jump button (TC-TOWN-083)',
    { tag: [Tag.regression] },
    async ({ town }) => {
      await town.home.gotoSimulated();

      await expect(town.home.jumpAi).toBeVisible();
      await expect
        .poll(
          async () => {
            const { lanes, drawn } = await town.home.ai();
            expect(drawn).toBeLessThanOrEqual(36);
            return [lanes.ai.inProgress, lanes.stt.inProgress, lanes.tts.inProgress].every((n) => n > 0);
          },
          { timeout: 20_000 },
        )
        .toBe(true);
      expect((await town.home.ai()).source).toBe('sample');
    },
  );
});
