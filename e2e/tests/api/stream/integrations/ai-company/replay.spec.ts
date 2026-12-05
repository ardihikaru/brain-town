import { test, expect } from '@fixtures';
import { expectStatus } from '@api/core/assertions';
import { PublicEventSchema } from '@api/rest/admin/admin.schemas';
import { setupAiCompany } from '@api/stream/integrations/ai-company/ai-company.setup';
import { buildAiFinished, buildAiStarted, buildRequestParts } from '@data/factories/ai-company.factory';
import { buildGaosTask } from '@data/factories/gaos.factory';
import { Tag } from '@utils/tags';

test.describe('ai · replay', () => {
  test(
    '/events?replay=N&kind=ai returns ai events only, oldest first, and keeps filtering live events (TC-INTG-213)',
    { tag: [Tag.smoke] },
    async ({ ingestApi, integration, cleanup }) => {
      const ai = await integration('ai');
      const gaos = await integration('gaos');
      const parts = buildRequestParts('stt');
      const first = buildAiStarted(parts);
      const second = buildAiFinished(parts);
      const olderGaos = buildGaosTask();
      await expectStatus(await ingestApi.send(ai.ingestPath, first, { token: ai.token }), 202);
      await expectStatus(await ingestApi.send(gaos.ingestPath, olderGaos, { token: gaos.token }), 202);
      await expectStatus(await ingestApi.send(ai.ingestPath, second, { token: ai.token }), 202);
      const { replay } = setupAiCompany({ cleanup });

      const stream = await replay(500);
      const liveGaos = buildGaosTask();
      await expectStatus(await ingestApi.send(gaos.ingestPath, liveGaos, { token: gaos.token }), 202);
      const live = buildAiStarted();
      await expectStatus(await ingestApi.send(ai.ingestPath, live, { token: ai.token }), 202);

      await stream.waitForJson(PublicEventSchema, (e) => e.id === live.id);
      const frames = stream.jsonEvents(PublicEventSchema);
      expect(frames.every((e) => e.source === 'ai')).toBe(true);
      const ids = frames.map((e) => e.id);
      expect(ids).not.toContain(olderGaos.id);
      expect(ids).not.toContain(liveGaos.id);
      expect(ids.indexOf(first.id)).toBeGreaterThanOrEqual(0);
      expect(ids.indexOf(first.id)).toBeLessThan(ids.indexOf(second.id));
      expect(ids.indexOf(second.id)).toBeLessThan(ids.indexOf(live.id));
    },
  );
});
