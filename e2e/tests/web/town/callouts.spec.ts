import { test, expect } from '@fixtures';
import { setupGithub } from '@api/rest/github/github.setup';
import { buildGithubScope } from '@data/factories/github.factory';
import { AI_SERVICES, buildAiStarted, buildRequestParts } from '@data/factories/ai-company.factory';
import type { CalloutFrame } from '@web/town/pages/town.page';
import type { TownApp } from '@web/town/town.app';
import { uniqueId } from '@utils/unique';
import { Tag } from '@utils/tags';

type Rect = readonly [number, number, number, number];
type Deps = Parameters<typeof setupGithub>[0];

function intersects(a: Rect, b: Rect): boolean {
  return a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
}

const PLATFORMS = ['youtube', 'facebook', 'instagram', 'tiktok'] as const;

/**
 * One batch of town-bus events that pop a text callout each, on different buildings: the bureau (article.drafted),
 * the four platform rooms (channel.connected) and a failed upload on each. Titles are unique so the pop de-duplication
 * (same text at the same spot within 1.2 s) never swallows one.
 */
function calloutBatch(): Record<string, unknown>[] {
  return [
    ...[0, 1].map(() => ({ type: 'article.drafted', id: uniqueId('art'), title: uniqueId('draft') })),
    ...PLATFORMS.map((platform) => ({
      type: 'channel.connected',
      id: uniqueId('chan'),
      platform,
      channel: uniqueId('kanal'),
      anim: true,
    })),
    ...PLATFORMS.map((platform) => ({
      type: 'upload.failed',
      id: uniqueId('fail'),
      platform,
      title: uniqueId('vid'),
      channel: uniqueId('kanal'),
      attempt: 1,
      anim: true,
    })),
  ];
}

/** A running town with an empty event stream and one busy AI plaza, so the AI keep-clear rects are active. */
async function openRunningTown(town: TownApp, deps: Deps): Promise<void> {
  const scope = buildGithubScope();
  await setupGithub(deps, { org: scope.org, ownerType: scope.ownerType ?? 'organization' });
  await town.home.gotoIsolated();
  await town.home.expectAiHydrated();
  await town.home.emitPublic(
    AI_SERVICES.flatMap((lane) => Array.from({ length: 9 }, () => buildAiStarted(buildRequestParts(lane)))),
  );
  for (const lane of AI_SERVICES) {
    await expect.poll(async () => (await town.home.ai()).lanes[lane].inProgress).toBeGreaterThanOrEqual(9);
  }
}

function expectNoOverlap(frames: readonly CalloutFrame[]): void {
  for (const [n, frame] of frames.entries()) {
    for (const callout of frame.callouts) {
      for (const label of frame.labels) {
        expect(intersects(callout.rect, label.rect), `frame ${n}: callout ${callout.id} vs label ${label.id}`).toBe(
          false,
        );
      }
      for (const obstacle of frame.obstacles) {
        expect(
          intersects(callout.rect, obstacle.rect),
          `frame ${n}: callout ${callout.id} vs AI obstacle ${obstacle.id}`,
        ).toBe(false);
      }
    }
    for (let i = 0; i < frame.callouts.length; i += 1) {
      for (let j = i + 1; j < frame.callouts.length; j += 1) {
        expect(
          intersects(frame.callouts[i]!.rect, frame.callouts[j]!.rect),
          `frame ${n}: callout ${frame.callouts[i]!.id} vs ${frame.callouts[j]!.id}`,
        ).toBe(false);
      }
    }
  }
}

// Text callouts only take free space. The town is sampled on every animation frame for 3.5 s while a fresh batch of
// callout events arrives every 400 ms, which keeps the callout slots contended.
const WATCH_MS = 3500;
const BATCH_EVERY_MS = 400;

test.describe('town · text callouts', () => {
  test.describe('phone', () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test(
      'on a phone at most two callouts show and none covers a label, an AI obstacle or another callout (TC-TOWN-099)',
      { tag: [Tag.regression] },
      async ({ town, apiContextFor, adminApi, cleanup }) => {
        await openRunningTown(town, { apiContextFor, adminApi, cleanup });
        // The phone frames the AI tower by default, which leaves the anchors of the batch off screen. Social Row holds
        // the four platform rooms, so fly there first; the fly-to lasts about a second of the watch.
        await town.home.jumpTo('Social Row').click();
        const batches = Array.from({ length: 8 }, calloutBatch);

        const watch = await town.home.watchCallouts(WATCH_MS, batches, BATCH_EVERY_MS);

        expect(watch.withCallouts.length, 'frames with a callout on screen').toBeGreaterThan(0);
        expect(watch.maxShown, 'callouts shown at once').toBeLessThanOrEqual(2);
        expect(Math.max(...watch.withCallouts.map((f) => f.max))).toBe(2);
        expectNoOverlap(watch.withCallouts);
      },
    );
  });

  test.describe('desktop', () => {
    test.use({ viewport: { width: 1600, height: 900 } });

    test(
      'on a wide screen at most four callouts show and none covers a label, an AI obstacle or another callout (TC-TOWN-100)',
      { tag: [Tag.regression] },
      async ({ town, apiContextFor, adminApi, cleanup }) => {
        await openRunningTown(town, { apiContextFor, adminApi, cleanup });
        // The whole town in view, so the anchors of every batch are on screen.
        await town.home.zoomToMinimum();
        await town.home.zoomInBy(1);
        const batches = Array.from({ length: 8 }, calloutBatch);

        const watch = await town.home.watchCallouts(WATCH_MS, batches, BATCH_EVERY_MS);

        expect(watch.withCallouts.length, 'frames with a callout on screen').toBeGreaterThan(0);
        expect(watch.maxShown, 'callouts shown at once').toBeLessThanOrEqual(4);
        expect(Math.max(...watch.withCallouts.map((f) => f.max))).toBe(4);
        expectNoOverlap(watch.withCallouts);
      },
    );
  });
});
