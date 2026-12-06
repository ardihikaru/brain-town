import { expect, type Locator } from '@playwright/test';
import { z } from 'zod';
import { BasePage } from '@web/shared/base.page';

const ValleySchema = z.object({
  source: z.enum(['sample', 'live']),
  owners: z.record(
    z.string(),
    z.object({
      type: z.enum(['', 'user', 'organization']),
      hidden: z.boolean(),
      placed: z.boolean(),
      halls: z.array(z.string()),
      over: z.number().int().nonnegative(),
      host: z.enum(['github', 'gitlab', 'both']).optional(),
      gate: z.union([z.literal(0), z.literal(1), z.literal(2), z.null()]).optional(),
    }),
  ),
  unowned: z.unknown().optional(),
});
export type Valley = z.infer<typeof ValleySchema>;

const PlatformSchema = z.object({
  scheduled: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  live: z.number().int().nonnegative(),
  published: z.number().int().nonnegative(),
  channels: z.number().int().nonnegative(),
});
const VideoSchema = z.object({
  source: z.enum(['sample', 'live']),
  hydrated: z.boolean().optional(),
  rendered: z.number().int().nonnegative(),
  platforms: z.record(z.string(), PlatformSchema),
});
export type Video = z.infer<typeof VideoSchema>;

const LaneSchema = z.object({
  inProgress: z.number().int().nonnegative(),
  atDesk: z.number().int().nonnegative(),
  inLine: z.number().int().nonnegative(),
  overflow: z.number().int().nonnegative(),
  requests: z.array(z.string()),
  figs: z.array(
    z.object({
      i: z.number().int().nonnegative(),
      x: z.number(),
      y: z.number(),
      a: z.number(),
      moving: z.boolean(),
      win: z.number().int(),
    }),
  ),
  /** The "+n" overflow badge: `text` is null with no overflow; `rect` (canvas CSS px) only while it is drawn. */
  badge: z.object({
    text: z.string().nullable(),
    visible: z.boolean(),
    rect: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable(),
  }),
});
const AiSchema = z.object({
  source: z.enum(['sample', 'live']),
  hydrated: z.boolean(),
  drawn: z.number().int().nonnegative(),
  lanes: z.object({ ai: LaneSchema, stt: LaneSchema, tts: LaneSchema }),
  lastHour: z.object({
    ok: z.number().int().nonnegative(),
    error: z.number().int().nonnegative(),
    rejected: z.number().int().nonnegative(),
  }),
  last: z.object({ service: z.string(), request: z.string(), status: z.string() }).passthrough().nullable(),
  /** The plaza's own clock (seconds); it only advances while the town runs. */
  clock: z.number(),
  paused: z.boolean(),
  speed: z.number(),
  out: z.number().int().nonnegative(),
  sparks: z.number().int().nonnegative(),
  tags: z.array(z.object({ lane: z.string(), text: z.string() })),
});
const AiTrafficSchema = z.object({
  frames: z.number().int().nonnegative(),
  busy: z.object({ ai: z.boolean(), stt: z.boolean(), tts: z.boolean() }),
  /** True once a single frame had a request in progress in ai, stt and tts at the same time. */
  allBusy: z.boolean(),
  maxDrawn: z.number().int().nonnegative(),
});
export type AiSnapshot = z.infer<typeof AiSchema>;
export type AiTraffic = z.infer<typeof AiTrafficSchema>;
export type AiLane = keyof AiSnapshot['lanes'];

const Rect4 = z.tuple([z.number(), z.number(), z.number(), z.number()]);
const LabelsSchema = z.object({
  zoom: z.number(),
  settled: z.boolean(),
  labels: z.array(
    z.object({
      id: z.string(),
      major: z.boolean(),
      slot: z.enum(['home', 'lift', 'facade', 'hidden']),
      /** True while the label cross-fades out of its old slot. */
      fading: z.boolean(),
      alpha: z.number(),
      target: z.number(),
      hit: z.boolean(),
      rect: Rect4,
      leader: Rect4.nullable(),
      /** Horizontal shift in px that keeps the label inside the free area. */
      nudge: z.number(),
      /** True when the AI label slid down from its home y under a panel or the top edge. */
      pinned: z.boolean(),
      /** Why the label is hidden: 'free' (no room in the free area) or 'clash'; null while shown. */
      reason: z.enum(['free', 'clash']).nullable(),
      visible: z.boolean(),
      /** AI label only: its three chips (ai, stt, tts). */
      chips: z.array(z.object({ id: z.string(), rect: Rect4 })).optional(),
    }),
  ),
  viewport: z.object({ w: z.number(), h: z.number(), margin: z.number() }),
  occluders: z.array(z.object({ id: z.string(), rect: Rect4 })),
  obstacles: z.array(z.object({ id: z.string(), owner: z.string(), active: z.boolean(), rect: Rect4 })),
});
export type LabelsSnapshot = z.infer<typeof LabelsSchema>;

const CalloutsSchema = z.object({
  zoom: z.number(),
  max: z.number().int().positive(),
  items: z.array(
    z.object({
      id: z.number().int(),
      state: z.enum(['wait', 'shown', 'gone']),
      alpha: z.number(),
      rect: Rect4.nullable(),
      anchor: z.tuple([z.number(), z.number()]),
    }),
  ),
});
export type CalloutsSnapshot = z.infer<typeof CalloutsSchema>;

/** One animation frame seen by `watchCallouts`: only frames with a callout on screen are kept. */
export interface CalloutFrame {
  max: number;
  shown: number;
  callouts: { id: number; rect: [number, number, number, number] }[];
  labels: { id: string; rect: [number, number, number, number] }[];
  obstacles: { id: string; rect: [number, number, number, number] }[];
}
export interface CalloutWatch {
  frames: number;
  /** Largest number of callouts in state 'shown' in one frame. */
  maxShown: number;
  withCallouts: CalloutFrame[];
}

/** Label heights seen by `zoomStepAndSample`, frame by frame after one zoom step. */
export interface LabelHeights {
  zoom: number;
  frames: number;
  fadingSeen: boolean;
  heights: { id: string; fading: boolean; height: number }[];
}

/** The town (/). It reads /events (SSE) live; `?sim=1` forces the built-in simulator. */
export class TownPage extends BasePage {
  protected readonly path = './';

  /** Connection pill: "connecting", "live SSE", "reconnecting" or "simulated". */
  readonly mode = this.page.getByTestId('town-mode');
  /** The "Live feed" list (newest first, max 60 lines). */
  readonly log = this.page.getByTestId('town-log');
  readonly logLines = this.log.getByRole('listitem');

  async expectLoaded(): Promise<void> {
    await expect(this.page.getByRole('heading', { name: 'Live feed' })).toBeVisible();
  }

  /**
   * Opens the QA Lab "Board" view through the town's own hook. The canvas has no accessible building list, so the
   * detail is opened with window.brainTown.openDetail(id, view).
   */
  async openQaBoard(): Promise<void> {
    const opened = await this.page.evaluate(() => {
      const town = (window as unknown as { brainTown: { openDetail(id: string, view: string): boolean } }).brainTown;
      return town.openDetail('qa', 'board');
    });
    expect(opened).toBe(true);
  }

  /** One QA tool group of the board, found by the tool name it was given. */
  qaGroup(tool: string) {
    return this.page.locator(`[data-testid="qa-group"][data-tool=${JSON.stringify(tool)}]`);
  }

  /** The run card of one spec inside a group. */
  qaCard(group: Locator, spec: string) {
    return group.getByTestId('qa-card').filter({ hasText: spec });
  }

  /**
   * The org label of the run columns inside a group, filtered by its text. Needs `data-testid="qa-card-org"` on the
   * `<i>` org label in `qaBoard()` (web/town/index.html); the label is a sibling of the card, so it is scoped to the group.
   */
  qaOrgLabel(group: Locator, text: string) {
    return group.getByTestId('qa-card-org').filter({ hasText: text });
  }

  /** The "no runs yet" empty state of the QA Lab board. */
  readonly qaBoardEmpty = this.page.getByTestId('qa-board-empty');

  /**
   * Opens the town with its /events stream replaced by one this test controls, so no event from a parallel test
   * can reach the page. The stream is empty (valid SSE, reconnecting every 100 ms) until `deliver` hands it frames (queued, all handed over on the next reconnect),
   * copied from the real public stream; /api/town stays the real one; returns once the page has switched from the sample town to the live one.
   */
  async gotoIsolated(zone?: string): Promise<{ deliver(frame: { id: string; event: string; data: string }): void }> {
    let pending = '';
    await this.page.route('**/events', async (route) => {
      const body = `retry: 100\n\n${pending}`;
      pending = '';
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body });
    });
    // The town also reads the last 100 Animora events once (`?replay=100&kind=animora`) to rebuild its video state after a
    // reload; that history would carry the events of parallel tests, so it is empty here too.
    await this.page.route('**/events?*replay=*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'retry: 100\n\n' });
    });
    const snapshot = this.page.waitForResponse((r) => new URL(r.url()).pathname === '/api/town');
    await this.page.goto(zone ? `./?tz=${encodeURIComponent(zone)}` : this.path);
    await this.expectLoaded();
    expect((await snapshot).ok()).toBe(true);
    // The sample town (with its demo QA cards) is swapped for the live one once the snapshot is bound.
    await expect.poll(async () => (await this.valley()).source).toBe('live');
    return {
      deliver: (f) => {
        pending += `id: ${f.id}\nevent: ${f.event}\ndata: ${f.data}\n\n`;
      },
    };
  }

  /** The Video Generator "Board" (rendered, scheduled, published) through the town's own hook. */
  async openVideoBoard(): Promise<void> {
    await this.openDetail('yt', 'queues');
  }

  /** The upload-room "Board" of one platform company. */
  async openPlatformBoard(platform: 'youtube' | 'facebook' | 'instagram' | 'tiktok'): Promise<void> {
    await this.openDetail('plat', 'board', platform);
  }

  private async openDetail(id: string, view: string, sub?: string): Promise<void> {
    const opened = await this.page.evaluate(
      ([i, v, s]) => {
        const town = (
          window as unknown as { brainTown: { openDetail(id: string, view: string, sub?: string): boolean } }
        ).brainTown;
        return town.openDetail(i as string, v as string, s ?? undefined);
      },
      [id, view, sub ?? null],
    );
    expect(opened).toBe(true);
  }

  readonly videoBoardEmpty = this.page.getByTestId('video-board-empty');
  readonly platBoardEmpty = this.page.getByTestId('plat-board-empty');

  /** Video cards of the Video Generator board, found by the title they carry. */
  videoCards(title: string) {
    return this.page.getByTestId('video-card').filter({ hasText: title });
  }

  /** Platform cards (upload room board), found by the title they carry. */
  platCards(title: string) {
    return this.page.getByTestId('plat-card').filter({ hasText: title });
  }

  /** The Animora part of the hook snapshot: counts only, no titles. */
  async video(): Promise<Video> {
    const raw = await this.page.evaluate(() => {
      const hook = (window as unknown as { brainTown: { snapshot: () => { video: unknown } } }).brainTown;
      return hook.snapshot().video;
    });
    return VideoSchema.parse(raw);
  }

  /** The AI Company part of the hook (`window.brainTown.aiSnapshot()`): lanes, last-hour counts, last finish. */
  async ai(): Promise<AiSnapshot> {
    const raw = await this.page.evaluate(() =>
      (window as unknown as { brainTown: { aiSnapshot: () => unknown } }).brainTown.aiSnapshot(),
    );
    return AiSchema.parse(raw);
  }

  /**
   * Starts recording the AI lanes on every animation frame of the NEXT page load (call it before `goto`).
   * The simulator's traffic is random and runs on plaza time, which lags wall time on a loaded runner, and a lane can be
   * busy for under a second. Sampling from a test would miss it; sampling on every frame cannot.
   */
  async recordAiTraffic(): Promise<void> {
    await this.page.addInitScript(() => {
      type Hook = { aiSnapshot: () => { drawn: number; lanes: Record<string, { inProgress: number }> } };
      const w = window as unknown as {
        brainTown?: Hook;
        __aiTraffic: { frames: number; busy: Record<string, boolean>; allBusy: boolean; maxDrawn: number };
      };
      w.__aiTraffic = { frames: 0, busy: { ai: false, stt: false, tts: false }, allBusy: false, maxDrawn: 0 };
      const sample = () => {
        if (w.brainTown) {
          const { lanes, drawn } = w.brainTown.aiSnapshot();
          w.__aiTraffic.frames += 1;
          w.__aiTraffic.maxDrawn = Math.max(w.__aiTraffic.maxDrawn, drawn);
          for (const [lane, { inProgress }] of Object.entries(lanes)) {
            if (inProgress > 0) w.__aiTraffic.busy[lane] = true;
          }
          if (Object.values(lanes).every((l) => l.inProgress > 0)) w.__aiTraffic.allBusy = true;
        }
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
  }

  /** What `recordAiTraffic` saw so far: frames sampled, the lanes that had a request in progress, whether all three were busy in one frame, the most figures drawn. */
  async aiTraffic(): Promise<AiTraffic> {
    return AiTrafficSchema.parse(
      await this.page.evaluate(() => (window as unknown as { __aiTraffic: unknown }).__aiTraffic),
    );
  }

  /** Waits until the live AI state exists and the silent history replay has been applied. */
  async expectAiHydrated(): Promise<void> {
    await expect.poll(async () => (await this.ai()).hydrated).toBe(true);
  }

  /** The town's Pause/Play toggle. */
  readonly playToggle = this.page.locator('#play');
  /** The 1x/2x/4x speed buttons, by speed. */
  speedButton(speed: 1 | 2 | 4) {
    return this.page.locator(`.spd[data-s="${speed}"]`);
  }
  readonly zoomIn = this.page.getByRole('button', { name: 'Zoom in' });
  readonly zoomOut = this.page.getByRole('button', { name: 'Zoom out' });
  readonly canvas = this.page.getByLabel(/Isometric ink drawing/);

  /**
   * Presses a zoom button `times` times inside one page call. The handler is synchronous (cam.z = cam.z x 1.25 or / 1.25),
   * so the result is the same as real clicks, but a busy canvas (many figures, parallel workers) makes each Playwright
   * click wait seconds for a stable frame: 14 of them used to eat the whole test timeout.
   */
  private async pressZoom(button: Locator, times: number): Promise<void> {
    await button.evaluate((el, n) => {
      for (let i = 0; i < n; i += 1) (el as HTMLButtonElement).click();
    }, times);
  }

  /** Zooms out to the minimum (0.3), the one known zoom; each zoom-in step is then x1.25 (0.375, 0.47, 0.59, 0.73, 0.92, 1.14). */
  async zoomToMinimum(): Promise<void> {
    await this.pressZoom(this.zoomOut, 8);
  }

  /** Zooms in by `steps` button presses (x1.25 each). */
  async zoomInBy(steps: number): Promise<void> {
    await this.pressZoom(this.zoomIn, steps);
  }

  /** Zooms out by `steps` button presses (/1.25 each). */
  async zoomOutBy(steps: number): Promise<void> {
    await this.pressZoom(this.zoomOut, steps);
  }

  /** Pauses the town and waits until the page has settled the frame (the toggle then reads "Play"). */
  async pause(): Promise<void> {
    // Short landscape screens open with the title panel minimised, which hides the toggle: open it, press, minimise again.
    const headToggle = this.page.locator('#head-toggle');
    const hidden = !(await this.playToggle.isVisible());
    if (hidden) await headToggle.click();
    await this.playToggle.click();
    await expect(this.playToggle).toHaveText('Play');
    if (hidden) await headToggle.click();
    await this.nextFrames(2);
  }

  /** Resumes the town. */
  async play(): Promise<void> {
    await this.playToggle.click();
    await expect(this.playToggle).toHaveText('Pause');
  }

  async setSpeed(speed: 1 | 2 | 4): Promise<void> {
    await this.speedButton(speed).click();
    await expect(this.speedButton(speed)).toHaveAttribute('aria-pressed', 'true');
  }

  /** Resolves after `n` animation frames, so the page has drawn and settled what was emitted before. */
  async nextFrames(n: number): Promise<void> {
    await this.page.evaluate(async (count) => {
      for (let i = 0; i < count; i += 1) await new Promise<void>((r) => requestAnimationFrame(() => r()));
    }, n);
  }

  /** The page's own monotonic wall time in ms: the reference for "this much time passed" checks. */
  async wallMs(): Promise<number> {
    return this.page.evaluate(() => performance.now());
  }

  /** Waits (polling, no sleep) until `ms` of wall time have passed in the page since `since`. */
  async waitWallSince(since: number, ms: number): Promise<void> {
    await expect.poll(async () => (await this.wallMs()) - since, { timeout: ms + 10_000 }).toBeGreaterThanOrEqual(ms);
  }

  /**
   * How many plaza-clock seconds pass per second of simulated frame time over `frames` animation frames, measured
   * inside one `page.evaluate`. The town clamps each frame's step to 50 ms, so the step is summed with the same clamp;
   * the result is then the speed multiplier (1, 2 or 4) however slow the machine renders, unlike a wall-clock rate.
   */
  async plazaClockPerStep(frames: number): Promise<number> {
    return this.page.evaluate(
      (n) =>
        new Promise<number>((resolve) => {
          const town = (window as unknown as { brainTown: { aiSnapshot: () => { clock: number } } }).brainTown;
          let count = 0;
          let prev = 0;
          let clock0 = 0;
          let steps = 0;
          const tick = (now: number) => {
            if (count > 0) steps += Math.min(0.05, (now - prev) / 1000);
            if (count === 0) clock0 = town.aiSnapshot().clock;
            prev = now;
            if (count === n) return resolve((town.aiSnapshot().clock - clock0) / steps);
            count += 1;
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }),
      frames,
    );
  }

  /**
   * Feeds public envelopes (as the ingest API publishes them) through the town's own parser into its event bus, like
   * a frame of the live stream would. Needs a town opened with `gotoIsolated`, so no other event reaches the lanes.
   */
  async emitPublic(
    envelopes: readonly { id: string; type: string; at: string; data: Record<string, unknown> }[],
  ): Promise<void> {
    await this.page.evaluate((list) => {
      const town = (
        window as unknown as {
          brainTown: { fromPublic(m: unknown): unknown[]; emit(e: unknown): void };
        }
      ).brainTown;
      for (const env of list) for (const ev of town.fromPublic(env)) town.emit(ev);
    }, envelopes);
  }

  /** The visible canvas size in CSS px (the space of the badge `rect`s). */
  async canvasSize(): Promise<{ width: number; height: number }> {
    const box = await this.canvas.boundingBox();
    expect(box).not.toBeNull();
    return { width: box!.width, height: box!.height };
  }

  /** Bottom edge of the title panel and top edge of the live feed panel, in canvas CSS px. */
  async panelEdges(): Promise<{ titleBottom: number; feedTop: number }> {
    const canvas = await this.canvas.boundingBox();
    const head = await this.page.locator('#head').boundingBox();
    const feed = await this.page.locator('#feed').boundingBox();
    expect(canvas).not.toBeNull();
    expect(head).not.toBeNull();
    expect(feed).not.toBeNull();
    return { titleBottom: head!.y + head!.height - canvas!.y, feedTop: feed!.y - canvas!.y };
  }

  /** A building record from the read-only hook `window.brainTown.building(id)`: footprint and height, or null. */
  async building(id: string): Promise<{ id: string; x: number; y: number; w: number; d: number; h: number } | null> {
    const raw = await this.page.evaluate(
      (key) => (window as unknown as { brainTown: { building: (id: string) => unknown } }).brainTown.building(key),
      id,
    );
    return z
      .object({ id: z.string(), x: z.number(), y: z.number(), w: z.number(), d: z.number(), h: z.number() })
      .nullable()
      .parse(raw);
  }

  /** A screenshot of the canvas area around the given canvas-relative rects, for the test report only. */
  async screenshotAround(rects: readonly (readonly number[])[]): Promise<Buffer> {
    const box = (await this.canvas.boundingBox())!;
    const pad = 60;
    const x0 = Math.max(0, Math.min(...rects.map((r) => r[0]!)) - pad);
    const y0 = Math.max(0, Math.min(...rects.map((r) => r[1]!)) - pad);
    const x1 = Math.min(box.width, Math.max(...rects.map((r) => r[0]! + r[2]!)) + pad);
    const y1 = Math.min(box.height, Math.max(...rects.map((r) => r[1]! + r[3]!)) + pad);
    return this.page.screenshot({ clip: { x: box.x + x0, y: box.y + y0, width: x1 - x0, height: y1 - y0 } });
  }

  /** The "AI Company" jump button of the town's building list. */
  readonly jumpAi = this.page.getByTestId('town-jump-ai');

  /** A district jump button of the town's building list, by its visible name (e.g. "Social Row"). */
  jumpTo(district: string): Locator {
    return this.page.getByRole('navigation', { name: 'Jump to district' }).getByRole('button', { name: district });
  }

  /** The header clock: `data-tz` is the zone, the text is "HH:MM:SS <label>". */
  readonly clock = this.page.getByTestId('town-clock');

  /** Opens the town with the zone forced by `?tz=` (it then wins over the zone in GET /api/town). */
  async gotoInZone(zone: string): Promise<void> {
    await this.page.goto(`./?tz=${encodeURIComponent(zone)}`);
    await this.expectLoaded();
  }

  /** Starts the page's fake clock at `time` before the first navigation; time keeps flowing until `pauseClockAt`. */
  async installClock(time: Date): Promise<void> {
    await this.page.clock.install({ time });
  }

  /** Jumps the fake clock to `time` and stops it: timers (the header tick) only run on `tickClock`. */
  async pauseClockAt(time: Date): Promise<void> {
    await this.page.clock.pauseAt(time);
  }

  /** Runs the page's timers for `ms` of fake time. */
  async tickClock(ms: number): Promise<void> {
    await this.page.clock.runFor(ms);
  }

  /** The Channels view of one platform room (tabs People, Channels, Board). */
  async openPlatformChannels(platform: 'youtube' | 'facebook' | 'instagram' | 'tiktok'): Promise<void> {
    await this.openDetail('plat', 'channels', platform);
  }

  readonly channelsEmpty = this.page.getByTestId('plat-channels-empty');
  /** The "times in <label>" legend (the room intro and the Channels view each carry one; they always agree). */
  readonly tzLegend = this.page.getByTestId('plat-tz-legend');
  /** The whole page text, to prove a masked name is nowhere on it. */
  readonly body = this.page.locator('body');

  /** One channel card of the Channels view, found by the channel name. */
  channelCard(channel: string) {
    return this.page.locator(`[data-testid="plat-channel"][data-channel=${JSON.stringify(channel)}]`);
  }

  /** The private channel card (every hidden channel shares it). */
  readonly privateChannelCard = this.page.locator('[data-testid="plat-channel"][data-private="true"]');

  /** One concept row inside a channel card. */
  conceptRow(card: Locator, concept: string) {
    return card.locator(`[data-testid="plat-concept"][data-concept=${JSON.stringify(concept)}]`);
  }

  /** Every concept row inside a channel card. */
  conceptRows(card: Locator) {
    return card.getByTestId('plat-concept');
  }

  /** The waiting-list item of a card with the given slot (epoch ms). */
  queueItemAt(card: Locator, slotMs: number) {
    return this.queueItems(card).and(this.page.locator(`[data-slot="${slotMs}"]`));
  }

  /** Slot, concept and title of the waiting-list items of a card, in the order shown. */
  async queueOrder(card: Locator): Promise<{ slot: number; concept: string | null; title: string }[]> {
    return this.queueItems(card).evaluateAll((items) =>
      items.map((el) => ({
        slot: Number((el as HTMLElement).dataset['slot']),
        concept: (el as HTMLElement).dataset['concept'] ?? null,
        title: el.querySelector('.t')?.textContent ?? '',
      })),
    );
  }

  /** The waiting-list items of a channel card, in the order shown. */
  queueItems(card: Locator) {
    return card.getByTestId('plat-channel-queue').getByTestId('plat-queue-item');
  }

  /** Waits until the live video state exists and the silent history replay has been applied. */
  async expectVideoHydrated(): Promise<void> {
    await expect.poll(async () => (await this.video()).hydrated).toBe(true);
  }

  async gotoSimulated(): Promise<void> {
    await this.page.goto('./?sim=1');
    await this.expectLoaded();
  }

  /** The valley part of the read-only test hook `window.brainTown.snapshot()` (plain data, no titles). */
  async valley(): Promise<Valley> {
    const raw = await this.page.evaluate(() => {
      const hook = (window as unknown as { brainTown: { snapshot: () => { valley: unknown } } }).brainTown;
      return hook.snapshot().valley;
    });
    return ValleySchema.parse(raw);
  }

  /** The whole hook snapshot as text, to prove a name never reached the page's own state. */
  async snapshotText(): Promise<string> {
    return this.page.evaluate(() => {
      const hook = (window as unknown as { brainTown: { snapshot: () => unknown } }).brainTown;
      return JSON.stringify(hook.snapshot());
    });
  }

  /** Building labels and the hard obstacles they avoid (`window.brainTown.labels()`), in canvas CSS px. */
  async labels(): Promise<LabelsSnapshot> {
    const raw = await this.page.evaluate(() =>
      (window as unknown as { brainTown: { labels: () => unknown } }).brainTown.labels(),
    );
    return LabelsSchema.parse(raw);
  }

  /** The text callouts (`window.brainTown.callouts()`): state, alpha and screen rect in canvas CSS px. */
  async callouts(): Promise<CalloutsSnapshot> {
    const raw = await this.page.evaluate(() =>
      (window as unknown as { brainTown: { callouts: () => unknown } }).brainTown.callouts(),
    );
    return CalloutsSchema.parse(raw);
  }

  /**
   * Emits town-bus events (the town's own shape, as `fromPublic` would produce them) that pop text callouts.
   * Needs a town opened with `gotoIsolated`, so nothing else competes for the callout space.
   */
  async emitBus(events: readonly Record<string, unknown>[]): Promise<void> {
    await this.page.evaluate((list) => {
      const town = (window as unknown as { brainTown: { emit(e: unknown): void } }).brainTown;
      for (const ev of list) town.emit(ev);
    }, events);
  }

  /**
   * Watches the callouts on every animation frame for `ms` of wall time and emits `burst()` every `everyMs`, so the
   * check does not depend on when a poll happens to run. Each frame reads labels, obstacles and callouts together.
   * `batches` are the event lists to emit in turn (they are plain data, so they cross into the page).
   */
  async watchCallouts(
    ms: number,
    batches: readonly (readonly Record<string, unknown>[])[],
    everyMs: number,
  ): Promise<CalloutWatch> {
    return this.page.evaluate(
      ({ duration, list, every }) =>
        new Promise<{
          frames: number;
          maxShown: number;
          withCallouts: {
            max: number;
            shown: number;
            callouts: { id: number; rect: [number, number, number, number] }[];
            labels: { id: string; rect: [number, number, number, number] }[];
            obstacles: { id: string; rect: [number, number, number, number] }[];
          }[];
        }>((resolve) => {
          type R4 = [number, number, number, number];
          const town = (
            window as unknown as {
              brainTown: {
                emit(e: unknown): void;
                callouts(): { max: number; items: { id: number; state: string; alpha: number; rect: R4 | null }[] };
                labels(): {
                  labels: { id: string; alpha: number; rect: R4 }[];
                  obstacles: { id: string; active: boolean; rect: R4 }[];
                };
              };
            }
          ).brainTown;
          const out = { frames: 0, maxShown: 0, withCallouts: [] as never[] } as {
            frames: number;
            maxShown: number;
            withCallouts: unknown[];
          };
          const t0 = performance.now();
          let next = 0;
          let batch = 0;
          const tick = () => {
            const now = performance.now();
            if (now - t0 >= duration) return resolve(out as never);
            if (now >= next) {
              next = now + every;
              for (const ev of list[batch % list.length]!) town.emit(ev);
              batch += 1;
            }
            const c = town.callouts();
            const shown = c.items.filter((i) => i.state === 'shown');
            out.frames += 1;
            out.maxShown = Math.max(out.maxShown, shown.length);
            const visible = shown.filter((i) => i.alpha > 0.02 && i.rect !== null);
            if (visible.length > 0) {
              const l = town.labels();
              out.withCallouts.push({
                max: c.max,
                shown: shown.length,
                callouts: visible.map((i) => ({ id: i.id, rect: i.rect as R4 })),
                labels: l.labels.filter((x) => x.alpha > 0.02).map((x) => ({ id: x.id, rect: x.rect })),
                obstacles: l.obstacles.filter((o) => o.active).map((o) => ({ id: o.id, rect: o.rect })),
              });
            }
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }),
      { duration: ms, list: batches, every: everyMs },
    );
  }

  /**
   * Presses a zoom button once, then reads every label's CSS rect height on each following animation frame until the
   * labels settle (at most `maxFrames`). The first reading is taken in the same frame as the press.
   */
  async zoomStepAndSample(direction: 'in' | 'out', maxFrames: number): Promise<LabelHeights> {
    const button = direction === 'in' ? this.zoomIn : this.zoomOut;
    const handle = await button.elementHandle();
    expect(handle).not.toBeNull();
    return this.page.evaluate(
      ({ el, frames }) =>
        new Promise<{
          zoom: number;
          frames: number;
          fadingSeen: boolean;
          heights: { id: string; fading: boolean; height: number }[];
        }>((resolve) => {
          const town = (
            window as unknown as {
              brainTown: {
                labels(): {
                  zoom: number;
                  settled: boolean;
                  labels: { id: string; fading: boolean; rect: number[] }[];
                };
              };
            }
          ).brainTown;
          (el as HTMLButtonElement).click();
          const out = {
            zoom: 0,
            frames: 0,
            fadingSeen: false,
            heights: [] as { id: string; fading: boolean; height: number }[],
          };
          const tick = () => {
            const s = town.labels();
            out.zoom = s.zoom;
            out.frames += 1;
            for (const l of s.labels) {
              if (l.fading) out.fadingSeen = true;
              out.heights.push({ id: l.id, fading: l.fading, height: l.rect[3]! });
            }
            // The first frames may still show the pre-step state, so settling only counts from the fourth frame on.
            if ((s.settled && out.frames >= 4) || out.frames >= frames) return resolve(out);
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }),
      { el: handle, frames: maxFrames },
    );
  }

  /** Drags the canvas with a real mouse from a canvas point by (dx, dy) screen px; the scene follows the pointer. */
  async dragCanvas(from: { x: number; y: number }, dx: number, dy: number): Promise<void> {
    const box = await this.canvas.boundingBox();
    expect(box).not.toBeNull();
    await this.page.mouse.move(box!.x + from.x, box!.y + from.y);
    await this.page.mouse.down();
    await this.page.mouse.move(box!.x + from.x + dx / 2, box!.y + from.y + dy / 2, { steps: 4 });
    await this.page.mouse.move(box!.x + from.x + dx, box!.y + from.y + dy, { steps: 4 });
    await this.page.mouse.up();
  }

  /**
   * Reads every label's `target` on each animation frame for `ms` of wall time with the camera untouched, and returns
   * the distinct values seen (rounded to 3 decimals) plus the number of frames sampled.
   */
  async sampleLabelTargets(ms: number): Promise<{ frames: number; targets: number[] }> {
    return this.page.evaluate(
      (duration) =>
        new Promise<{ frames: number; targets: number[] }>((resolve) => {
          const town = (window as unknown as { brainTown: { labels(): { labels: { target: number }[] } } }).brainTown;
          const seen = new Set<number>();
          let frames = 0;
          const start = performance.now();
          const tick = () => {
            frames += 1;
            for (const l of town.labels().labels) seen.add(l.target);
            if (performance.now() - start >= duration) return resolve({ frames, targets: [...seen].sort() });
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }),
      ms,
    );
  }

  /** Jumps the page's fake clock forward by `ms` (due timers fire once; `Date` and `performance.now` move). */
  async fastForwardClock(ms: number): Promise<void> {
    await this.page.clock.fastForward(ms);
  }

  /** Waits until every label has reached its alpha target and no slot switch is pending (a walker may delay it briefly). */
  async expectLabelsSettled(): Promise<void> {
    await expect.poll(async () => (await this.labels()).settled, { timeout: 20_000 }).toBe(true);
  }

  /** A real mouse click on a canvas point given in canvas CSS px (as the label hook reports them). */
  async clickCanvasAt(x: number, y: number): Promise<void> {
    await this.canvas.click({ position: { x, y } });
  }

  /** The building card (title and live line) the town shows after a click. */
  readonly cardTitle = this.page.locator('#card-name');

  /** Hides the "Live feed" panel, which can sit over canvas points a test wants to click. */
  async hideFeed(): Promise<void> {
    await this.page.locator('#feed-toggle').click();
    await expect(this.page.locator('#feed')).toHaveClass(/closed/);
  }

  /** Closes the building card with its × button. */
  async closeCard(): Promise<void> {
    await this.page.getByRole('button', { name: 'Close' }).first().click();
  }
}
