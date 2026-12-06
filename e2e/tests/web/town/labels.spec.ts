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

const TOL = 0.5;

async function applyView(town: TownApp, view: string): Promise<void> {
  if (view === 'after the AI jump') await town.home.jumpAi.click();
}

/** Why the snapshot breaks the free-area rule: a visible label outside [margin, size - margin] or touching a panel. */
function freeAreaViolations(snapshot: LabelsSnapshot): string[] {
  const { w, h, margin } = snapshot.viewport;
  const problems: string[] = [];
  for (const label of snapshot.labels.filter((l) => l.visible)) {
    const [x, y, lw, lh] = label.rect;
    if (x < margin - TOL || y < margin - TOL || x + lw > w - margin + TOL || y + lh > h - margin + TOL) {
      problems.push(`${label.id} outside the viewport inset: ${JSON.stringify(label.rect)} in ${w}x${h}`);
    }
    for (const o of snapshot.occluders.filter((occ) => intersects(label.rect, occ.rect))) {
      problems.push(`${label.id} touches #${o.id}: ${JSON.stringify(label.rect)} vs ${JSON.stringify(o.rect)}`);
    }
  }
  return problems;
}

/** The AI label must be visible with its three chips inside its own rect. */
function aiLabelProblems(snapshot: LabelsSnapshot): string[] {
  const ai = snapshot.labels.find((l) => l.id === 'ai');
  if (!ai) return ['no ai label'];
  const problems: string[] = [];
  if (!ai.visible || ai.alpha < 0.95) problems.push(`ai not shown: visible ${ai.visible}, alpha ${ai.alpha}`);
  const chips = ai.chips ?? [];
  if (chips.length !== 3) problems.push(`ai has ${chips.length} chips`);
  const [x, y, w, h] = ai.rect;
  for (const chip of chips) {
    const [cx, cy, cw, ch] = chip.rect;
    if (cx < x - TOL || cy < y - TOL || cx + cw > x + w + TOL || cy + ch > y + h + TOL) {
      problems.push(`chip ${chip.id} ${JSON.stringify(chip.rect)} outside the ai rect ${JSON.stringify(ai.rect)}`);
    }
  }
  return problems;
}

function visible(snapshot: LabelsSnapshot) {
  return snapshot.labels.filter((l) => l.alpha > 0.02);
}

// Labels avoid the AI Company queue and stay in the free area (inside the viewport, clear of the panels): positions come from window.brainTown.labels() (canvas CSS px).

test.describe('town · building labels', () => {
  test(
    'the AI Company footprint lies within x 31-36, y 19-24 and its tower is the tallest landmark (TC-TOWN-104)',
    { tag: [Tag.regression] },
    async ({ town, apiContextFor, adminApi, cleanup }) => {
      await openPausedTown(town, { apiContextFor, adminApi, cleanup });
      const ai = await town.home.building('ai');
      expect(ai, 'ai building record').not.toBeNull();
      expect(ai!.x, 'x').toBeGreaterThanOrEqual(31);
      expect(ai!.y, 'y').toBeGreaterThanOrEqual(19);
      expect(ai!.x + ai!.w, 'x + w').toBeLessThanOrEqual(36);
      expect(ai!.y + ai!.d, 'y + d').toBeLessThanOrEqual(24);
      for (const id of ['castle', 'bur', 'hall', 'min', 'backlog']) {
        const other = await town.home.building(id);
        expect(other, `${id} building record`).not.toBeNull();
        expect(ai!.h, `ai height vs ${id}`).toBeGreaterThan(other!.h);
      }
    },
  );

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

        // A label may touch the hard obstacles of its own building (the AI label's leader ends at its beacon).
        for (const label of shown) {
          for (const obstacle of active.filter((o) => o.owner !== label.id)) {
            expect(
              intersects(label.rect, obstacle.rect),
              `${label.id} rect vs ${obstacle.id} at ${snapshot.zoom}`,
            ).toBe(false);
          }
        }
        for (const label of shown.filter((l) => l.leader !== null)) {
          for (const obstacle of active.filter((o) => o.owner !== label.id)) {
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
      'the AI Company label is home, opaque, inside the canvas and clear of other labels at the phone default (TC-TOWN-096)',
      { tag: [Tag.regression] },
      async ({ town, apiContextFor, adminApi, cleanup }) => {
        await openPausedTown(town, { apiContextFor, adminApi, cleanup });
        await fillPlaza(town);
        await town.home.expectLabelsSettled();

        const snapshot = await town.home.labels();
        const canvas = await town.home.canvasSize();
        const { ai } = bureauAndAi(snapshot);
        expect(ai, 'ai label').toBeDefined();
        expect(ai!.slot, 'ai slot').toBe('home');
        expect(ai!.alpha, 'ai alpha').toBeGreaterThanOrEqual(0.95);
        const [x, y, w, h] = ai!.rect;
        expect(x, 'ai label left').toBeGreaterThanOrEqual(0);
        expect(y, 'ai label top').toBeGreaterThanOrEqual(0);
        expect(x + w, 'ai label right').toBeLessThanOrEqual(canvas.width);
        expect(y + h, 'ai label bottom').toBeLessThanOrEqual(canvas.height);
        for (const other of visible(snapshot).filter((l) => l.id !== 'ai')) {
          expect(intersects(ai!.rect, other.rect), `ai vs ${other.id} rects`).toBe(false);
        }
      },
    );
  });

  for (const size of [
    { width: 390, height: 844 },
    { width: 360, height: 740 },
  ]) {
    test.describe(`phone ${size.width}×${size.height}`, () => {
      test.use({ viewport: size });

      test(
        `the AI label and the active queue obstacles fit between the title panel and the live feed at ${size.width}×${size.height} (TC-TOWN-105)`,
        { tag: [Tag.regression] },
        async ({ town, apiContextFor, adminApi, cleanup }) => {
          await openPausedTown(town, { apiContextFor, adminApi, cleanup });
          await fillPlaza(town);
          await town.home.expectLabelsSettled();

          const snapshot = await town.home.labels();
          const canvas = await town.home.canvasSize();
          const { titleBottom, feedTop } = await town.home.panelEdges();
          const ai = snapshot.labels.find((l) => l.id === 'ai');
          expect(ai, 'ai label').toBeDefined();
          const obstacles = snapshot.obstacles.filter(
            (o) => o.active && (o.id.startsWith('ai-slot-') || o.id.startsWith('ai-badge-')),
          );
          expect(obstacles.length, `active queue obstacles at zoom ${snapshot.zoom}`).toBeGreaterThan(0);

          for (const { id, rect } of [{ id: 'ai label', rect: ai!.rect }, ...obstacles]) {
            const [x, y, w, h] = rect;
            const where = `${id} at zoom ${snapshot.zoom}`;
            expect(x, `${where} left`).toBeGreaterThanOrEqual(0);
            expect(x + w, `${where} right`).toBeLessThanOrEqual(canvas.width);
            expect(y, `${where} below the title panel`).toBeGreaterThanOrEqual(titleBottom);
            expect(y + h, `${where} above the live feed`).toBeLessThanOrEqual(feedTop);
          }
        },
      );
    });
  }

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
    'labels away from the AI label and its neighbour keep their slot and place when the queues fill and the panels stay the same (TC-TOWN-098)',
    { tag: [Tag.regression] },
    async ({ town, apiContextFor, adminApi, cleanup }) => {
      await openPausedTown(town, { apiContextFor, adminApi, cleanup });
      await town.home.zoomToMinimum();
      await town.home.zoomInBy(5);
      // The open live feed grows with every line the traffic adds, and a label next to it is nudged away from it on
      // purpose (the free area changed), so the feed is closed to keep the panels, not the traffic, constant.
      await town.home.hideFeed();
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

  for (const size of [
    { width: 390, height: 844 },
    { width: 844, height: 390 },
    { width: 1600, height: 900 },
  ]) {
    test.describe(`free area ${size.width}×${size.height}`, () => {
      test.use({ viewport: size });

      for (const view of ['default view', 'after the AI jump']) {
        test(
          `every visible label lies inside the viewport inset and clear of the panels, and the AI label shows its 3 chips, at the ${view} on ${size.width}×${size.height} (TC-TOWN-106)`,
          { tag: [Tag.regression] },
          async ({ town, apiContextFor, adminApi, cleanup }) => {
            await openPausedTown(town, { apiContextFor, adminApi, cleanup });
            await fillPlaza(town);
            await applyView(town, view);

            await expect
              .poll(
                async () => {
                  const snapshot = await town.home.labels();
                  if (!snapshot.settled) return ['labels not settled'];
                  return [...freeAreaViolations(snapshot), ...aiLabelProblems(snapshot)];
                },
                { message: `free-area and AI label rules at the ${view}`, timeout: 20_000 },
              )
              .toEqual([]);
            const snapshot = await town.home.labels();
            expect(snapshot.viewport.w, 'viewport width').toBe(size.width);
            expect(snapshot.labels.filter((l) => l.visible).length, 'visible labels').toBeGreaterThan(0);
          },
        );
      }
    });
  }

  test.describe('panned 1600×900', () => {
    test.use({ viewport: { width: 1600, height: 900 } });

    test(
      'with the spire panned near the top edge the AI label is visible, pinned and clear of the panels (TC-TOWN-107)',
      { tag: [Tag.regression] },
      async ({ town, apiContextFor, adminApi, cleanup }) => {
        await openPausedTown(town, { apiContextFor, adminApi, cleanup });
        await fillPlaza(town);
        await town.home.expectLabelsSettled();
        const before = (await town.home.labels()).labels.find((l) => l.id === 'ai');
        expect(before, 'ai label').toBeDefined();
        expect(before!.pinned, 'not pinned at the default view').toBe(false);

        // The scene follows the pointer: drag up from the canvas middle (no panel there) so the label home lies above the top edge.
        const canvas = await town.home.canvasSize();
        await town.home.dragCanvas({ x: canvas.width / 2, y: canvas.height / 2 }, 0, -(before!.rect[1] + 20));

        await expect
          .poll(
            async () => {
              const snapshot = await town.home.labels();
              const ai = snapshot.labels.find((l) => l.id === 'ai');
              return {
                settled: snapshot.settled,
                visible: ai?.visible,
                pinned: ai?.pinned,
                problems: freeAreaViolations(snapshot),
              };
            },
            { message: 'ai label pinned and visible with every label in the free area', timeout: 20_000 },
          )
          .toEqual({ settled: true, visible: true, pinned: true, problems: [] });
      },
    );
  });

  test(
    'with the camera still and the town running no label target is ever anything but 0 or 1 (TC-TOWN-108)',
    { tag: [Tag.regression] },
    async ({ town }) => {
      await town.home.gotoSimulated();
      await town.home.expectLabelsSettled();

      const sample = await town.home.sampleLabelTargets(4000);

      expect(sample.frames, 'frames sampled').toBeGreaterThan(10);
      expect(
        sample.targets.every((t) => t === 0 || t === 1),
        `targets seen ${sample.targets.join(', ')}`,
      ).toBe(true);
      expect(sample.targets, 'visible labels are targeted at 1').toContain(1);
    },
  );
});
