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
import type { LabelHeights, LabelsSnapshot } from '@web/town/pages/town.page';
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

/** The "bur" and "ai" labels: neighbours since the AI Company moved to the centre block. */
function bureauAndAi(snapshot: LabelsSnapshot) {
  const byId = new Map(snapshot.labels.map((l) => [l.id, l]));
  return { bur: byId.get('bur'), ai: byId.get('ai') };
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

  for (const steps of [3, 5]) {
    test(
      `the Article Bureau and AI Company labels stay on their home slot without touching at zoom step ${steps} (TC-TOWN-096)`,
      { tag: [Tag.regression] },
      async ({ town, apiContextFor, adminApi, cleanup }) => {
        await openPausedTown(town, { apiContextFor, adminApi, cleanup });
        await fillPlaza(town);
        await town.home.zoomToMinimum();
        await town.home.zoomInBy(steps);
        await town.home.expectLabelsSettled();

        const snapshot = await town.home.labels();
        const { bur, ai } = bureauAndAi(snapshot);
        expect(bur, `bur label at zoom ${snapshot.zoom}`).toBeDefined();
        expect(ai, `ai label at zoom ${snapshot.zoom}`).toBeDefined();
        for (const label of [bur!, ai!]) {
          expect(label.alpha, `${label.id} alpha at ${snapshot.zoom}`).toBeGreaterThan(0.02);
          expect(label.slot, `${label.id} slot at ${snapshot.zoom}`).toBe('home');
        }
        expect(intersects(bur!.rect, ai!.rect), `bur vs ai rects at ${snapshot.zoom}`).toBe(false);
      },
    );
  }

  test.describe('phone default view', () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test(
      'the Article Bureau and AI Company labels stay on their home slot without touching at the phone default (TC-TOWN-096)',
      { tag: [Tag.regression] },
      async ({ town, apiContextFor, adminApi, cleanup }) => {
        await openPausedTown(town, { apiContextFor, adminApi, cleanup });
        await fillPlaza(town);
        await town.home.expectLabelsSettled();

        const snapshot = await town.home.labels();
        expect(snapshot.zoom, 'the phone default camera zoom').toBeCloseTo(0.5, 2);
        const { bur, ai } = bureauAndAi(snapshot);
        expect(bur, 'bur label').toBeDefined();
        expect(ai, 'ai label').toBeDefined();
        for (const label of [bur!, ai!]) {
          expect(label.alpha, `${label.id} alpha`).toBeGreaterThan(0.02);
          expect(label.slot, `${label.id} slot`).toBe('home');
        }
        expect(intersects(bur!.rect, ai!.rect), 'bur vs ai rects').toBe(false);
      },
    );
  });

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
    'labels away from the AI label and its neighbour keep their slot and place when the queues fill (TC-TOWN-098)',
    { tag: [Tag.regression] },
    async ({ town, apiContextFor, adminApi, cleanup }) => {
      await openPausedTown(town, { apiContextFor, adminApi, cleanup });
      await town.home.zoomToMinimum();
      await town.home.zoomInBy(5);
      await town.home.expectLabelsSettled();
      // The AI label carries live lane text and the Article Bureau label is its neighbour, so both may move by design;
      // the Social Row (fb, ig, tt, qa) no longer borders the plaza and must stay exactly where it is.
      const near = new Set(['ai', 'bur']);
      const far = (s: LabelsSnapshot) => s.labels.filter((l) => !near.has(l.id));
      const before = far(await town.home.labels());
      expect(before.length).toBeGreaterThan(0);
      expect(
        before.map((l) => l.id),
        'the Social Row labels are among the ones that must stay put',
      ).toEqual(expect.arrayContaining(['ig', 'tt']));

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

  test(
    'every label keeps a 16 px CSS height on each frame after a zoom step, also while it fades out of its old slot (TC-TOWN-101)',
    { tag: [Tag.regression] },
    async ({ town, apiContextFor, adminApi, cleanup }) => {
      await openPausedTown(town, { apiContextFor, adminApi, cleanup });
      await fillPlaza(town);
      await town.home.zoomToMinimum();
      await town.home.expectLabelsSettled();

      // Out to 0.3 and in again step by step: some step moves labels between slots, which makes them fade.
      const directions = [...Array<'in'>(8).fill('in'), ...Array<'out'>(8).fill('out')];
      const samples: LabelHeights[] = [];
      for (const direction of directions) {
        samples.push(await town.home.zoomStepAndSample(direction, 90));
      }

      expect(
        samples.some((s) => s.fadingSeen),
        'at least one label was seen fading, otherwise this proves nothing',
      ).toBe(true);
      for (const sample of samples) {
        for (const { id, fading, height } of sample.heights) {
          expect(Math.abs(height - 16), `${id} (fading ${fading}) height at zoom ${sample.zoom}`).toBeLessThanOrEqual(
            0.5,
          );
        }
      }
    },
  );

  test(
    'the AI Company slots are in the default desktop view; clicking one opens its card (TC-TOWN-103)',
    { tag: [Tag.regression] },
    async ({ town, apiContextFor, adminApi, cleanup }) => {
      await openPausedTown(town, { apiContextFor, adminApi, cleanup });
      await fillPlaza(town);
      await town.home.hideFeed();
      await town.home.expectLabelsSettled();
      const canvas = await town.home.canvasSize();

      const slot = (await town.home.labels()).obstacles.find((o) => o.id === 'ai-slot-stt-0');

      expect(slot, 'ai-slot-stt-0').toBeDefined();
      const [x, y, w, h] = slot!.rect;
      expect(x, 'slot inside the canvas (left)').toBeGreaterThanOrEqual(0);
      expect(y, 'slot inside the canvas (top)').toBeGreaterThanOrEqual(0);
      expect(x + w, 'slot inside the canvas (right)').toBeLessThanOrEqual(canvas.width);
      expect(y + h, 'slot inside the canvas (bottom)').toBeLessThanOrEqual(canvas.height);
      await town.home.clickCanvasAt(x + w / 2, y + h / 2);
      await expect(town.home.cardTitle).toHaveText('AI Company');
    },
  );

  test(
    'the AI Company jump button brings the whole plaza into view (TC-TOWN-103)',
    { tag: [Tag.regression] },
    async ({ town, apiContextFor, adminApi, cleanup }) => {
      await openPausedTown(town, { apiContextFor, adminApi, cleanup });
      await fillPlaza(town);
      await town.home.zoomToMinimum();
      await town.home.expectLabelsSettled();
      const canvas = await town.home.canvasSize();

      await town.home.jumpAi.click();

      await expect
        .poll(
          async () => {
            const slots = (await town.home.labels()).obstacles.filter((o) => o.id.startsWith('ai-slot-'));
            return {
              count: slots.length,
              inside: slots.every(
                ({ rect: [x, y, w, h] }) => x >= 0 && y >= 0 && x + w <= canvas.width && y + h <= canvas.height,
              ),
            };
          },
          { message: 'every AI slot obstacle is inside the canvas after the jump' },
        )
        .toEqual({ count: 24, inside: true });
    },
  );
});
