import { test, expect } from '@fixtures';
import { expectJson, expectStatus } from '@api/core/assertions';
import { AdminEventSchema, OrgSchema, ProductSchema, PublicEventSchema } from '@api/rest/admin/admin.schemas';
import { AiRawSchema } from '@api/stream/integrations/ai-company/ai-company.schemas';
import { buildAiFinished, buildAiStarted, buildRequestParts } from '@data/factories/ai-company.factory';
import { skipUnlessDestructiveAllowed } from '@utils/guards';
import { lockAiCompanyProduct } from '@utils/shared-lock';
import { Tag } from '@utils/tags';
import { uniqueId } from '@utils/unique';

// A hidden org or product replaces product and org by their aliases and removes provider and model from `data`;
// service, request, operation, status and durationMs stay. The unmasked record stays in the stored `raw`.

test.describe('ai · masking', () => {
  test(
    'a hidden org shows its alias and masks provider and model but keeps the rest (TC-INTG-210)',
    { tag: [Tag.regression, Tag.destructive] },
    async ({ adminApi, ingestApi, integration, sse, cleanup }) => {
      skipUnlessDestructiveAllowed();
      const org = uniqueId('org');
      const alias = uniqueId('Tower');
      const ai = await integration('ai', { org });
      await expectStatus(await ingestApi.send(ai.ingestPath, buildAiStarted(), { token: ai.token }), 202);
      cleanup.add(() => adminApi.putOrg(org, { visibility: 'public' }));
      await expectJson(await adminApi.putOrg(org, { visibility: 'hidden', alias }), OrgSchema);
      const publicStream = await sse.connect('public');
      const adminStream = await sse.connect('admin');
      const parts = buildRequestParts('tts');
      const envelope = buildAiFinished(parts, {
        data: { ...buildAiFinished(parts).data, provider: 'minimax', model: 'speech-02' },
      });

      await expectStatus(await ingestApi.send(ai.ingestPath, envelope, { token: ai.token }), 202);

      const frame = await publicStream.waitForJson(PublicEventSchema, (e) => e.id === envelope.id);
      expect(frame.payload).toMatchObject({ org: alias });
      expect(frame.payload.data).toEqual({
        service: 'tts',
        request: parts.request,
        status: 'ok',
        durationMs: 1840,
        operation: 'synthesize',
      });
      const publicJson = JSON.stringify(frame);
      for (const hidden of [org, 'minimax', 'speech-02']) expect(publicJson).not.toContain(hidden);
      const delivery = await adminStream.waitForJson(AdminEventSchema, (e) => e.id === envelope.id);
      expect(AiRawSchema.parse(delivery.raw)).toMatchObject({
        org,
        data: { provider: 'minimax', model: 'speech-02' },
      });
    },
  );

  test(
    'the hidden product "@ai-company" shows only its alias and masks provider and model (TC-INTG-211)',
    { tag: [Tag.regression, Tag.destructive] },
    async ({ adminApi, ingestApi, integration, sse, cleanup }) => {
      skipUnlessDestructiveAllowed();
      cleanup.add(await lockAiCompanyProduct());
      const alias = uniqueId('Tower');
      const ai = await integration('ai');
      // The product exists once its first event is accepted; it is shared by every ai integration, so it is
      // restored to public right after the test (and the other specs only read fields that masking never removes).
      await expectStatus(await ingestApi.send(ai.ingestPath, buildAiStarted(), { token: ai.token }), 202);
      cleanup.add(() => adminApi.putProduct('@ai-company', { visibility: 'public' }));
      await expectJson(await adminApi.putProduct('@ai-company', { visibility: 'hidden', alias }), ProductSchema);
      const publicStream = await sse.connect('public');
      const parts = buildRequestParts('ai');
      const envelope = buildAiStarted(parts);

      await expectStatus(await ingestApi.send(ai.ingestPath, envelope, { token: ai.token }), 202);

      const frame = await publicStream.waitForJson(PublicEventSchema, (e) => e.id === envelope.id);
      expect(frame.payload.product).toBe(alias);
      expect(frame.payload.data).toEqual({ service: 'ai', request: parts.request, operation: 'chat' });
      const publicJson = JSON.stringify(frame);
      expect(publicJson).not.toContain('@ai-company');
      expect(publicJson).not.toContain('claude');
    },
  );

  test(
    'a hidden product also masks provider and model on a started event of every service (TC-INTG-212)',
    { tag: [Tag.regression, Tag.destructive] },
    async ({ adminApi, ingestApi, integration, sse, cleanup }) => {
      skipUnlessDestructiveAllowed();
      cleanup.add(await lockAiCompanyProduct());
      const alias = uniqueId('Tower');
      const ai = await integration('ai');
      await expectStatus(await ingestApi.send(ai.ingestPath, buildAiStarted(), { token: ai.token }), 202);
      cleanup.add(() => adminApi.putProduct('@ai-company', { visibility: 'public' }));
      await expectJson(await adminApi.putProduct('@ai-company', { visibility: 'hidden', alias }), ProductSchema);
      const publicStream = await sse.connect('public');

      for (const service of ['ai', 'stt', 'tts'] as const) {
        const envelope = buildAiStarted(buildRequestParts(service));
        await expectStatus(await ingestApi.send(ai.ingestPath, envelope, { token: ai.token }), 202);
        const frame = await publicStream.waitForJson(PublicEventSchema, (e) => e.id === envelope.id);
        expect(frame.payload.data).not.toHaveProperty('provider');
        expect(frame.payload.data).not.toHaveProperty('model');
        expect(frame.payload.data).toMatchObject({ service, request: envelope.data.request });
      }
    },
  );
});
