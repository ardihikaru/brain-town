import { test, expect } from '@fixtures';
import { setupGithub } from '@api/rest/github/github.setup';
import { buildGithubScope } from '@data/factories/github.factory';
import {
  AI_SERVICES,
  buildAiFinished,
  buildAiStarted,
  buildRequestParts,
  type AiService,
} from '@data/factories/ai-company.factory';
import type { LabelsSnapshot } from '@web/town/pages/town.page';
import type { TownApp } from '@web/town/town.app';
import { Tag } from '@utils/tags';

type Rect = readonly [number, number, number, number];
type Deps = Parameters<typeof setupGithub>[0];

function intersects(a: Rect, b: Rect): boolean {
  return a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
}

/** `count` started envelopes for one lane, each with its own unique request id. */
function startedRequests(lane: AiService, count: number) {
  return Array.from({ length: count }, () => buildAiStarted(buildRequestParts(lane)));
}

/** The live town with an empty event stream, paused so the labels and the plaza stand still. */
async function openPausedTown(town: TownApp, deps: Deps): Promise<void> {
  const scope = buildGithubScope();
  await setupGithub(deps, { org: scope.org, ownerType: scope.ownerType ?? 'organization' });
  await town.home.gotoIsolated();
  await town.home.expectAiHydrated();
  await town.home.pause();
}

/** 9 started requests per lane (badges exist) and one finished request with a duration (a tag exists). */
async function fillPlaza(town: TownApp): Promise<void> {
  const parts = buildRequestParts('stt');
  await town.home.emitPublic([
    ...AI_SERVICES.flatMap((lane) => startedRequests(lane, 9)),
    buildAiStarted(parts),
    buildAiFinished(parts, { data: { ...buildAiFinished(parts).data, durationMs: 1500 } }),
  ]);
  for (const lane of AI_SERVICES) {
    await expect.poll(async () => (await town.home.ai()).lanes[lane].inProgress).toBeGreaterThanOrEqual(9);
  }
  await expect.poll(async () => (await town.home.ai()).tags.some((t) => t.text === '1.5 s')).toBe(true);
}

function visible(snapshot: LabelsSnapshot) {
  return snapshot.labels.filter((l) => l.alpha > 0.02);
}

// Building labels yield to the AI Company queue: positions come from window.brainTown.labels() (canvas CSS px).

test.describe('town · building labels', () => {
  test(
    'no visible label touches an active AI obstacle or another label at any zoom (TC-TOWN-095)',
    { tag: [Tag.regression] },
    async ({ town, apiContextFor, adminApi, cleanup }) => {
      await openPausedTown(town, { apiContextFor, adminApi, cleanup });
      await fillPlaza(town);
      await town.home.zoomToMinimum();

      // 0.3, then three, two and two more steps: about 0.586, 0.916 and 1.43.
      for (const steps of [0, 3, 2, 2]) {
        await town.home.zoomInBy(steps);
        await town.home.expectLabelsSettled();
        const snapshot = await town.home.labels();
        const shown = visible(snapshot);
        const active = snapshot.obstacles.filter((o) => o.active);
        expect(shown.length, `labels shown at zoom ${snapshot.zoom}`).toBeGreaterThan(0);
        expect(active.length, `active obstacles at zoom ${snapshot.zoom}`).toBeGreaterThan(0);

        for (const label of shown) {
          for (const obstacle of active) {
            expect(
              intersects(label.rect, obstacle.rect),
              `${label.id} rect vs ${obstacle.id} at ${snapshot.zoom}`,
            ).toBe(false);
          }
        }
        for (const label of shown.filter((l) => l.leader !== null)) {
          for (const obstacle of active) {
            expect(
              intersects(label.leader!, obstacle.rect),
              `${label.id} leader vs ${obstacle.id} at ${snapshot.zoom}`,
            ).toBe(false);
          }
        }
        for (let i = 0; i < shown.length; i += 1) {
          for (let j = i + 1; j < shown.length; j += 1) {
            expect(
              intersects(shown[i]!.rect, shown[j]!.rect),
              `${shown[i]!.id} vs ${shown[j]!.id} at ${snapshot.zoom}`,
            ).toBe(false);
          }
        }
      }
    },
  );

  test(
    'the Instagram and TikTok labels move away from the plaza instead of vanishing (TC-TOWN-096)',
    { tag: [Tag.regression] },
    async ({ town, apiContextFor, adminApi, cleanup }) => {
      await openPausedTown(town, { apiContextFor, adminApi, cleanup });
      await fillPlaza(town);
      await town.home.zoomToMinimum();

      for (const steps of [3, 2]) {
        await town.home.zoomInBy(steps);
        await town.home.expectLabelsSettled();
        const snapshot = await town.home.labels();
        const byId = new Map(snapshot.labels.map((l) => [l.id, l]));
        for (const id of ['ig', 'tt']) {
          expect(byId.get(id)?.alpha, `${id} alpha at ${snapshot.zoom}`).toBeGreaterThan(0.02);
        }
        expect(byId.get('ig')).toMatchObject({ slot: 'facade', leader: null });
      }
    },
  );

  test(
    'clicking an AI queue slot or the desk opens the AI Company card (TC-TOWN-097)',
    { tag: [Tag.regression] },
    async ({ town, apiContextFor, adminApi, cleanup }) => {
      await openPausedTown(town, { apiContextFor, adminApi, cleanup });
      await fillPlaza(town);
      await town.home.zoomToMinimum();
      await town.home.zoomInBy(5);
      await town.home.hideFeed();
      await town.home.expectLabelsSettled();

      for (const id of ['ai-slot-ai-0', 'ai-desk-tts']) {
        const obstacle = (await town.home.labels()).obstacles.find((o) => o.id === id);
        expect(obstacle, id).toBeDefined();
        const [x, y, w, h] = obstacle!.rect;
        await town.home.clickCanvasAt(x + w / 2, y + h / 2);
        await expect(town.home.cardTitle, `card after clicking ${id}`).toHaveText('AI Company');
        await town.home.closeCard();
        await expect(town.home.cardTitle).toBeHidden();
      }
    },
  );

  test(
    'labels away from the plaza keep their slot and place when the queues fill (TC-TOWN-098)',
    { tag: [Tag.regression] },
    async ({ town, apiContextFor, adminApi, cleanup }) => {
      await openPausedTown(town, { apiContextFor, adminApi, cleanup });
      await town.home.zoomToMinimum();
      await town.home.zoomInBy(5);
      await town.home.expectLabelsSettled();
      // Social Row labels (fb, ig, tt, qa) may yield to the plaza by design; the AI label itself carries live lane text.
      const near = new Set(['ig', 'tt', 'fb', 'qa', 'ai']);
      const far = (s: LabelsSnapshot) => s.labels.filter((l) => !near.has(l.id));
      const before = far(await town.home.labels());
      expect(before.length).toBeGreaterThan(0);

      await fillPlaza(town);
      await town.home.expectLabelsSettled();

      const after = new Map(far(await town.home.labels()).map((l) => [l.id, l]));
      for (const label of before) {
        const now = after.get(label.id);
        expect(now, label.id).toBeDefined();
        expect(now!.slot, `${label.id} slot`).toBe(label.slot);
        for (let i = 0; i < 4; i += 1) {
          expect(Math.abs(now!.rect[i]! - label.rect[i]!), `${label.id} rect[${i}]`).toBeLessThanOrEqual(0.5);
        }
      }
    },
  );
});
