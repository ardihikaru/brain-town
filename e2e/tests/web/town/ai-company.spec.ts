import { test, expect } from '@fixtures';
import { expectStatus } from '@api/core/assertions';
import { setupGithub } from '@api/rest/github/github.setup';
import { buildGithubScope } from '@data/factories/github.factory';
import {
  AI_SERVICES,
  buildAiFinished,
  buildAiStarted,
  buildRequestParts,
  minutesAgo,
  type AiService,
} from '@data/factories/ai-company.factory';
import type { AiSnapshot } from '@web/town/pages/town.page';
import type { TownApp } from '@web/town/town.app';
import { Tag } from '@utils/tags';

type Rect = readonly [number, number, number, number];
type Deps = Parameters<typeof setupGithub>[0];

/** What must not change while the town is paused: the plaza clock and everything drawn from it. */
function motionOf(ai: AiSnapshot) {
  return {
    clock: ai.clock,
    figs: AI_SERVICES.map((lane) => ai.lanes[lane].figs),
    out: ai.out,
    sparks: ai.sparks,
  };
}

function intersects(a: Rect, b: Rect): boolean {
  return a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
}

/** `count` started envelopes for one lane, each with its own unique request id. */
function startedRequests(lane: AiService, count: number) {
  return Array.from({ length: count }, () => buildAiStarted(buildRequestParts(lane)));
}

/** The live town with an empty event stream: only the requests a test emits are in the lanes. */
async function openPlaza(town: TownApp, deps: Deps): Promise<void> {
  const scope = buildGithubScope();
  await setupGithub(deps, { org: scope.org, ownerType: scope.ownerType ?? 'organization' });
  await town.home.gotoIsolated();
  await town.home.expectAiHydrated();
}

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
    async ({ town, ingestApi, integration, cleanup }) => {
      const ai = await integration('ai');
      const parts = buildRequestParts('tts');
      await expectStatus(await ingestApi.send(ai.ingestPath, buildAiStarted(parts), { token: ai.token }), 202);
      // An open request stays in its lane for 30 minutes and the hook lists only the 20 oldest: finish it so repeated
      // or parallel runs do not push the next run's request out of that list.
      cleanup.add(async () => {
        await ingestApi.send(ai.ingestPath, buildAiFinished(parts), { token: ai.token });
      });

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
      // The simulator's four opening requests are never rejected, so every load starts with all three lanes busy at once:
      // the page records every frame and the test checks that moment, not a lucky sample.
      await town.home.recordAiTraffic();
      await town.home.gotoSimulated();

      await expect(town.home.jumpAi).toBeVisible();
      await expect
        .poll(async () => (await town.home.aiTraffic()).allBusy, {
          message: 'ai, stt and tts had a request in progress in the same frame',
          // Guaranteed from the first frames; the budget only covers a loaded runner (16 workers) that paints the first
          // frame late, so it is far above the happy path and far below the test timeout.
          timeout: 30_000,
        })
        .toBe(true);
      expect(Object.values((await town.home.aiTraffic()).busy).every(Boolean)).toBe(true);
      expect((await town.home.aiTraffic()).maxDrawn).toBeLessThanOrEqual(36);
      expect((await town.home.ai()).source).toBe('sample');
    },
  );

  // Orphans: a sender that died after `started` never sends `finished`. The town drops a start whose own `at` is older
  // than 30 min (120 min for operation "stream"), on hydration and live, and counts the last hour from finished events only.
  // Backdated starts sort first in their lane (the hook lists the 20 oldest open requests), so they stay visible in
  // `requests` whatever parallel tests have open, and every check is by request id, never by a global count.
  test(
    'orphan starts older than their window are not in progress after hydration; a stream start still is (TC-TOWN-091)',
    { tag: [Tag.regression] },
    async ({ town, ingestApi, integration, cleanup }) => {
      const ai = await integration('ai');
      const chat = buildRequestParts('ai');
      const streamInside = buildRequestParts('ai', { operation: 'stream' });
      const streamOutside = buildRequestParts('ai', { operation: 'stream' });
      const speech = buildRequestParts('tts');
      const orphans = [
        { parts: chat, minutes: 45 },
        { parts: streamInside, minutes: 45 },
        { parts: streamOutside, minutes: 125 },
        { parts: speech, minutes: 45 },
      ];
      for (const { parts, minutes } of orphans) {
        await expectStatus(
          await ingestApi.send(ai.ingestPath, buildAiStarted(parts, { at: minutesAgo(minutes) }), { token: ai.token }),
          202,
        );
        cleanup.add(async () => {
          await ingestApi.send(ai.ingestPath, buildAiFinished(parts), { token: ai.token });
        });
      }

      await town.home.goto();

      await town.home.expectAiHydrated();
      const snapshot = await town.home.ai();
      expect(snapshot.lanes.ai.requests).toContain(streamInside.request);
      expect(snapshot.lanes.ai.requests).not.toContain(chat.request);
      expect(snapshot.lanes.ai.requests).not.toContain(streamOutside.request);
      expect(snapshot.lanes.tts.requests).not.toContain(speech.request);
    },
  );

  test(
    'orphan starts sent live are ignored the same way and leave the last-hour counts alone (TC-TOWN-092)',
    { tag: [Tag.regression] },
    async ({ town, apiContextFor, adminApi, cleanup }) => {
      await openPlaza(town, { apiContextFor, adminApi, cleanup });
      const before = (await town.home.ai()).lastHour;
      const chat = buildRequestParts('ai');
      const streamInside = buildRequestParts('ai', { operation: 'stream' });
      const streamOutside = buildRequestParts('ai', { operation: 'stream' });

      await town.home.emitPublic([
        buildAiStarted(chat, { at: minutesAgo(45) }),
        buildAiStarted(streamInside, { at: minutesAgo(45) }),
        buildAiStarted(streamOutside, { at: minutesAgo(125) }),
      ]);

      // The isolated town only has these events, so the lane holds exactly the stream start inside its 2 h window.
      await expect.poll(async () => (await town.home.ai()).lanes.ai.requests).toEqual([streamInside.request]);
      const after = await town.home.ai();
      expect(after.lanes.ai.inProgress).toBe(1);
      expect(after.lastHour).toEqual(before);
    },
  );

  test(
    'a live start 29 min old is in progress and expires 30 min after its own time, as after a reload (TC-TOWN-102)',
    { tag: [Tag.regression] },
    async ({ town, apiContextFor, adminApi, cleanup }) => {
      // The page's own clock is faked (Playwright page.clock) so 30 minutes pass without waiting.
      await town.home.installClock(new Date());
      await openPlaza(town, { apiContextFor, adminApi, cleanup });
      const old = buildRequestParts('ai');

      await town.home.emitPublic([buildAiStarted(old, { at: minutesAgo(29) })]);

      await expect.poll(async () => (await town.home.ai()).lanes.ai.requests).toEqual([old.request]);

      // 29.5 minutes after its own `at`: still inside the window, however many prune passes ran.
      await town.home.fastForwardClock(30_000);
      await town.home.nextFrames(2);
      expect((await town.home.ai()).lanes.ai.requests).toEqual([old.request]);

      // 30.5 minutes after its own `at`: past the window, so the next prune removes it.
      await town.home.fastForwardClock(60_000);
      await expect.poll(async () => (await town.home.ai()).lanes.ai.requests).toEqual([]);
    },
  );

  test.describe('plaza motion and badge', () => {
    // The town starts paused under prefers-reduced-motion; these tests need it running unless they pause it themselves.
    test.use({ reducedMotion: 'no-preference' });

    test(
      'a paused town freezes the plaza: clock, figures, exits and sparks stay identical (TC-TOWN-084)',
      { tag: [Tag.regression] },
      async ({ town, apiContextFor, adminApi, cleanup }) => {
        await openPlaza(town, { apiContextFor, adminApi, cleanup });
        const traffic = AI_SERVICES.flatMap((lane) => startedRequests(lane, 4));
        await town.home.emitPublic([...traffic, buildAiFinished(buildRequestParts('ai'))]);
        // Figures walk in from the spawn point for about a second and a half: pause while they still move.
        await expect.poll(async () => (await town.home.ai()).lanes.ai.figs.some((f) => f.moving)).toBe(true);

        await town.home.pause();
        const before = await town.home.ai();
        const since = await town.home.wallMs();
        await town.home.waitWallSince(since, 1000);
        const after = await town.home.ai();

        expect(before.paused).toBe(true);
        expect(motionOf(after)).toEqual(motionOf(before));
      },
    );

    test(
      'a request started while paused appears at its final spot at once, without touching other lanes (TC-TOWN-085)',
      { tag: [Tag.regression] },
      async ({ town, apiContextFor, adminApi, cleanup }) => {
        await openPlaza(town, { apiContextFor, adminApi, cleanup });
        await town.home.pause();
        await town.home.emitPublic([buildAiStarted(buildRequestParts('ai'))]);
        await expect.poll(async () => (await town.home.ai()).lanes.ai.figs.length).toBe(1);
        const otherBefore = (await town.home.ai()).lanes.ai;
        const clockBefore = (await town.home.ai()).clock;
        const parts = buildRequestParts('tts');

        await town.home.emitPublic([buildAiStarted(parts)]);

        await expect.poll(async () => (await town.home.ai()).lanes.tts.figs.length).toBe(1);
        const after = await town.home.ai();
        expect(after.lanes.tts.inProgress).toBe(1);
        expect(after.lanes.tts.requests).toContain(parts.request);
        expect(after.lanes.tts.figs[0]).toMatchObject({ moving: false, a: 1 });
        expect(after.lanes.ai).toEqual(otherBefore);
        expect(after.clock).toBe(clockBefore);
      },
    );

    test(
      'a request finished while paused leaves at once with no exit motion; its duration tag stays until Play (TC-TOWN-086)',
      { tag: [Tag.regression] },
      async ({ town, apiContextFor, adminApi, cleanup }) => {
        await openPlaza(town, { apiContextFor, adminApi, cleanup });
        await town.home.pause();
        const parts = buildRequestParts('stt');
        await town.home.emitPublic([buildAiStarted(parts)]);
        await expect.poll(async () => (await town.home.ai()).lanes.stt.requests).toContain(parts.request);

        await town.home.emitPublic([
          buildAiFinished(parts, { data: { ...buildAiFinished(parts).data, durationMs: 1500 } }),
        ]);

        await expect.poll(async () => (await town.home.ai()).lanes.stt.requests).not.toContain(parts.request);
        const since = await town.home.wallMs();
        await town.home.waitWallSince(since, 1000);
        const paused = await town.home.ai();
        expect(paused.out).toBe(0);
        expect(paused.lanes.stt.figs).toHaveLength(0);
        expect(paused.tags).toContainEqual({ lane: 'stt', text: '1.5 s' });

        await town.home.play();

        // The tag fades over 1.6 plaza seconds. The plaza clock lags wall time on a loaded runner (each frame is clamped
        // to 50 ms), so wait until it has advanced past the fade, not for a number of wall seconds.
        await expect
          .poll(async () => (await town.home.ai()).clock - paused.clock, {
            message: 'the plaza clock runs on past the 1.6 s fade',
            timeout: 30_000,
          })
          .toBeGreaterThanOrEqual(2);
        expect((await town.home.ai()).tags).not.toContainEqual({ lane: 'stt', text: '1.5 s' });
      },
    );

    test(
      'the plaza clock runs faster at 4x than at 1x (TC-TOWN-087)',
      { tag: [Tag.regression] },
      async ({ town, apiContextFor, adminApi, cleanup }) => {
        await openPlaza(town, { apiContextFor, adminApi, cleanup });
        const slow = await town.home.plazaClockPerStep(30);

        await town.home.setSpeed(4);
        const fast = await town.home.plazaClockPerStep(30);

        // Per frame step, so a slow runner (the town clamps each frame to 50 ms) cannot skew it: 1x is ~1, 4x is ~4.
        expect(slow).toBeGreaterThan(0.6);
        expect(slow).toBeLessThan(1.5);
        expect(fast / slow).toBeGreaterThan(2.5);
        expect(fast / slow).toBeLessThan(6);
      },
    );

    const OVERFLOW_STEPS = [
      { open: 8, text: null },
      { open: 9, text: '+1' },
      { open: 99, text: '+91' },
      { open: 150, text: '99+' },
    ];

    test(
      'each lane shows the +n overflow text only beyond 8 open requests, capped at 99+ (TC-TOWN-088)',
      { tag: [Tag.regression] },
      async ({ town, apiContextFor, adminApi, cleanup }) => {
        await openPlaza(town, { apiContextFor, adminApi, cleanup });
        let open = 0;

        for (const step of OVERFLOW_STEPS) {
          await test.step(`${step.open} open requests -> ${step.text ?? 'no badge'}`, async () => {
            const more = AI_SERVICES.flatMap((lane) => startedRequests(lane, step.open - open));
            open = step.open;
            await town.home.emitPublic(more);

            for (const lane of AI_SERVICES) {
              await expect.poll(async () => (await town.home.ai()).lanes[lane].badge.text).toBe(step.text);
              expect((await town.home.ai()).lanes[lane].inProgress).toBe(step.open);
            }
          });
        }
      },
    );

    test(
      'the +n badge is drawn from zoom 0.8 up and hidden below, its text stays (TC-TOWN-089)',
      { tag: [Tag.regression] },
      async ({ town, apiContextFor, adminApi, cleanup }) => {
        await openPlaza(town, { apiContextFor, adminApi, cleanup });
        await town.home.emitPublic(AI_SERVICES.flatMap((lane) => startedRequests(lane, 9)));
        // From the minimum zoom (0.3), the 4th zoom-in step gives 0.73 and the 5th 0.92.
        await town.home.zoomToMinimum();
        for (const lane of AI_SERVICES) {
          await expect.poll(async () => (await town.home.ai()).lanes[lane].badge.text).toBe('+1');
          expect((await town.home.ai()).lanes[lane].badge.visible).toBe(false);
        }

        await town.home.zoomInBy(4);
        for (const lane of AI_SERVICES) {
          expect((await town.home.ai()).lanes[lane].badge).toMatchObject({ visible: false, text: '+1', rect: null });
        }

        await town.home.zoomInBy(1);
        for (const lane of AI_SERVICES) {
          const { badge } = (await town.home.ai()).lanes[lane];
          expect(badge).toMatchObject({ visible: true, text: '+1' });
          expect(badge.rect).not.toBeNull();
        }

        await town.home.zoomOutBy(1);
        for (const lane of AI_SERVICES) {
          expect((await town.home.ai()).lanes[lane].badge).toMatchObject({ visible: false, text: '+1' });
        }
      },
    );

    test(
      'the three +n badges do not overlap and lie within the canvas at zoom 1 (TC-TOWN-090)',
      { tag: [Tag.regression] },
      async ({ town, apiContextFor, adminApi, cleanup }, testInfo) => {
        await openPlaza(town, { apiContextFor, adminApi, cleanup });
        await town.home.emitPublic(AI_SERVICES.flatMap((lane) => startedRequests(lane, 99)));
        await town.home.zoomToMinimum();
        await town.home.zoomInBy(6);
        await expect.poll(async () => (await town.home.ai()).lanes.ai.badge.visible).toBe(true);

        const lanes = (await town.home.ai()).lanes;
        const rects = AI_SERVICES.map((lane) => lanes[lane].badge.rect as Rect);
        const canvas = await town.home.canvasSize();

        for (const rect of rects) {
          expect(rect).not.toBeNull();
          expect(rect[0]).toBeGreaterThanOrEqual(0);
          expect(rect[1]).toBeGreaterThanOrEqual(0);
          expect(rect[0] + rect[2]).toBeLessThanOrEqual(canvas.width);
          expect(rect[1] + rect[3]).toBeLessThanOrEqual(canvas.height);
        }
        expect(intersects(rects[0]!, rects[1]!)).toBe(false);
        expect(intersects(rects[0]!, rects[2]!)).toBe(false);
        expect(intersects(rects[1]!, rects[2]!)).toBe(false);
        await testInfo.attach('plaza-badges', {
          body: await town.home.screenshotAround(rects),
          contentType: 'image/png',
        });
      },
    );
  });
});
