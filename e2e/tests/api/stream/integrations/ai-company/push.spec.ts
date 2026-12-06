import { test, expect } from '@fixtures';
import { expectJson, expectStatus } from '@api/core/assertions';
import {
  AdminEventSchema,
  IntegrationListSchema,
  ProductsSchema,
  PublicEventSchema,
} from '@api/rest/admin/admin.schemas';
import { AiRawSchema } from '@api/stream/integrations/ai-company/ai-company.schemas';
import {
  buildAiFinished,
  buildAiStarted,
  buildRequestParts,
  type AiEnvelope,
  type AiService,
} from '@data/factories/ai-company.factory';
import { lockAiCompanyProduct } from '@utils/shared-lock';
import { Tag } from '@utils/tags';
import { uniqueId } from '@utils/unique';

// The contract tests push straight at the receiver (docs/integrations/ai-company.md). Assertions on the unmasked data
// read the stored `raw` on the admin stream; the public frame is checked only for fields that no masking removes
// (source, type, id, service, request), because the shared product "@ai-company" can be hidden by the masking spec.

interface Case {
  tc: string;
  type: string;
  service: AiService;
  build: (service: AiService) => AiEnvelope;
  tag: string;
}

const started = (service: AiService): AiEnvelope => buildAiStarted(buildRequestParts(service));
const finished = (service: AiService): AiEnvelope => buildAiFinished(buildRequestParts(service));

const cases: Case[] = [
  { tc: 'TC-INTG-160', type: 'ai.request.started', service: 'ai', build: started, tag: Tag.smoke },
  { tc: 'TC-INTG-161', type: 'ai.request.started', service: 'stt', build: started, tag: Tag.regression },
  { tc: 'TC-INTG-162', type: 'ai.request.started', service: 'tts', build: started, tag: Tag.regression },
  { tc: 'TC-INTG-163', type: 'ai.request.finished', service: 'ai', build: finished, tag: Tag.smoke },
  { tc: 'TC-INTG-164', type: 'ai.request.finished', service: 'stt', build: finished, tag: Tag.regression },
  { tc: 'TC-INTG-165', type: 'ai.request.finished', service: 'tts', build: finished, tag: Tag.regression },
];

test.describe('ai · push', () => {
  for (const { tc, type, service, build, tag } of cases) {
    test(
      `${type} for ${service} is accepted (202) and reaches /events as source ai (${tc})`,
      { tag: [tag] },
      async ({ ingestApi, integration, sse }) => {
        const ai = await integration('ai');
        const publicStream = await sse.connect('public');
        const adminStream = await sse.connect('admin');
        const envelope = build(service);

        await expectStatus(await ingestApi.send(ai.ingestPath, envelope, { token: ai.token }), 202);

        const frame = await publicStream.waitForJson(PublicEventSchema, (e) => e.id === envelope.id);
        expect(frame).toMatchObject({ source: 'ai', type, id: envelope.id });
        expect(frame.payload.data).toMatchObject({ service, request: envelope.data.request });
        const delivery = await adminStream.waitForJson(AdminEventSchema, (e) => e.id === envelope.id);
        expect(AiRawSchema.parse(delivery.raw)).toEqual({
          id: envelope.id,
          type,
          at: envelope.at,
          product: '@ai-company',
          data: envelope.data,
        });
      },
    );
  }

  test(
    'the public frame carries the product "@ai-company" (TC-INTG-166)',
    { tag: [Tag.regression, Tag.destructive] },
    async ({ ingestApi, integration, sse, cleanup }) => {
      cleanup.add(await lockAiCompanyProduct());
      const ai = await integration('ai');
      const publicStream = await sse.connect('public');
      const envelope = buildAiStarted();

      await expectStatus(await ingestApi.send(ai.ingestPath, envelope, { token: ai.token }), 202);

      const frame = await publicStream.waitForJson(PublicEventSchema, (e) => e.id === envelope.id);
      expect(JSON.stringify(frame.payload.product)).toContain('@ai-company');
      expect(frame.payload.data).toEqual(envelope.data);
    },
  );

  test(
    'an accepted event registers the public product "AI Company" (TC-INTG-167)',
    { tag: [Tag.regression] },
    async ({ adminApi, ingestApi, integration }) => {
      const ai = await integration('ai');

      await expectStatus(await ingestApi.send(ai.ingestPath, buildAiStarted(), { token: ai.token }), 202);

      const { products } = await expectJson(await adminApi.products(), ProductsSchema);
      const product = products.find((p) => p.key === '@ai-company');
      expect(product).toMatchObject({ name: 'AI Company', hall: 'AI Company tower' });
      expect(product?.sources).toContain('AI');
    },
  );

  test(
    'keys outside the allowlist (prompt, text, caller, ip) are dropped (TC-INTG-168)',
    { tag: [Tag.smoke] },
    async ({ ingestApi, integration, sse }) => {
      const ai = await integration('ai');
      const adminStream = await sse.connect('admin');
      const parts = buildRequestParts('ai');
      const marker = uniqueId('secret');
      const envelope = buildAiFinished(parts, {
        data: {
          ...buildAiFinished(parts).data,
          prompt: `prompt ${marker}`,
          text: `text ${marker}`,
          caller: `caller ${marker}`,
          ip: '203.0.113.9',
          error: `error ${marker}`,
          internal: { note: marker },
        },
      });

      await expectStatus(await ingestApi.send(ai.ingestPath, envelope, { token: ai.token }), 202);

      const delivery = await adminStream.waitForJson(AdminEventSchema, (e) => e.id === envelope.id);
      expect(AiRawSchema.parse(delivery.raw).data).toEqual(buildAiFinished(parts).data);
      const stored = JSON.stringify(delivery);
      for (const leaked of [marker, '203.0.113.9']) expect(stored).not.toContain(leaked);
    },
  );

  test(
    'an unknown operation, provider or model is dropped without a 422 (TC-INTG-169)',
    { tag: [Tag.regression] },
    async ({ ingestApi, integration, sse }) => {
      const ai = await integration('ai');
      const adminStream = await sse.connect('admin');
      const parts = buildRequestParts('tts');
      const envelope = buildAiFinished(parts, {
        data: {
          service: 'tts',
          request: parts.request,
          status: 'ok',
          operation: 'dance',
          provider: 'Has Spaces',
          model: 'bad model!',
        },
      });

      await expectStatus(await ingestApi.send(ai.ingestPath, envelope, { token: ai.token }), 202);

      const delivery = await adminStream.waitForJson(AdminEventSchema, (e) => e.id === envelope.id);
      expect(AiRawSchema.parse(delivery.raw).data).toEqual({ service: 'tts', request: parts.request, status: 'ok' });
    },
  );

  test(
    'a provider with capitals and a too long model are dropped (TC-INTG-170)',
    { tag: [Tag.regression] },
    async ({ ingestApi, integration, sse }) => {
      const ai = await integration('ai');
      const adminStream = await sse.connect('admin');
      const parts = buildRequestParts('ai');
      const envelope = buildAiStarted(parts, {
        data: {
          service: 'ai',
          request: parts.request,
          operation: 'vision',
          provider: 'Claude',
          model: 'm'.repeat(65),
        },
      });

      await expectStatus(await ingestApi.send(ai.ingestPath, envelope, { token: ai.token }), 202);

      const delivery = await adminStream.waitForJson(AdminEventSchema, (e) => e.id === envelope.id);
      expect(AiRawSchema.parse(delivery.raw).data).toEqual({
        service: 'ai',
        request: parts.request,
        operation: 'vision',
      });
    },
  );

  const badDurations: { tc: string; name: string; value: unknown }[] = [
    { tc: 'TC-INTG-171', name: 'negative', value: -1 },
    { tc: 'TC-INTG-172', name: 'above 24 hours', value: 86_400_001 },
    { tc: 'TC-INTG-173', name: 'a string', value: '1840' },
    { tc: 'TC-INTG-174', name: 'null', value: null },
  ];
  for (const { tc, name, value } of badDurations) {
    test(
      `a durationMs that is ${name} is dropped without a 422 (${tc})`,
      { tag: [Tag.regression] },
      async ({ ingestApi, integration, sse }) => {
        const ai = await integration('ai');
        const adminStream = await sse.connect('admin');
        const parts = buildRequestParts('stt');
        const base = buildAiFinished(parts);
        const envelope = buildAiFinished(parts, { data: { ...base.data, durationMs: value } });

        await expectStatus(await ingestApi.send(ai.ingestPath, envelope, { token: ai.token }), 202);

        const delivery = await adminStream.waitForJson(AdminEventSchema, (e) => e.id === envelope.id);
        const data = AiRawSchema.parse(delivery.raw).data;
        expect(data).not.toHaveProperty('durationMs');
        expect(data).toMatchObject({ status: 'ok', service: 'stt' });
      },
    );
  }

  test(
    'durationMs is rounded to an integer and the limits 0 and 86400000 are kept (TC-INTG-175)',
    { tag: [Tag.regression] },
    async ({ ingestApi, integration, sse }) => {
      const ai = await integration('ai');
      const adminStream = await sse.connect('admin');
      const expected = [
        { sent: 1840.4, stored: 1840 },
        { sent: 1840.6, stored: 1841 },
        { sent: 0, stored: 0 },
        { sent: 86_400_000, stored: 86_400_000 },
      ];

      for (const { sent, stored } of expected) {
        const parts = buildRequestParts('ai');
        const envelope = buildAiFinished(parts, { data: { ...buildAiFinished(parts).data, durationMs: sent } });
        await expectStatus(await ingestApi.send(ai.ingestPath, envelope, { token: ai.token }), 202);
        const delivery = await adminStream.waitForJson(AdminEventSchema, (e) => e.id === envelope.id);
        expect(AiRawSchema.parse(delivery.raw).data.durationMs, `durationMs ${sent}`).toBe(stored);
      }
    },
  );

  test(
    'status and durationMs on a started event are ignored (TC-INTG-176)',
    { tag: [Tag.regression] },
    async ({ ingestApi, integration, sse }) => {
      const ai = await integration('ai');
      const adminStream = await sse.connect('admin');
      const parts = buildRequestParts('tts');
      const base = buildAiStarted(parts);
      const envelope = buildAiStarted(parts, { data: { ...base.data, status: 'ok', durationMs: 5 } });

      await expectStatus(await ingestApi.send(ai.ingestPath, envelope, { token: ai.token }), 202);

      const delivery = await adminStream.waitForJson(AdminEventSchema, (e) => e.id === envelope.id);
      expect(AiRawSchema.parse(delivery.raw).data).toEqual(base.data);
    },
  );

  for (const [tc, status] of [
    ['TC-INTG-177', 'ok'],
    ['TC-INTG-178', 'error'],
    ['TC-INTG-179', 'rejected'],
  ] as const) {
    test(
      `a finished event with status ${status} is accepted (${tc})`,
      { tag: [Tag.regression] },
      async ({ ingestApi, integration, sse }) => {
        const ai = await integration('ai');
        const adminStream = await sse.connect('admin');
        const parts = buildRequestParts('ai');
        const envelope = buildAiFinished(parts, { data: { ...buildAiFinished(parts).data, status } });

        await expectStatus(await ingestApi.send(ai.ingestPath, envelope, { token: ai.token }), 202);

        const delivery = await adminStream.waitForJson(AdminEventSchema, (e) => e.id === envelope.id);
        expect(AiRawSchema.parse(delivery.raw).data).toMatchObject({ status });
      },
    );
  }

  test(
    'the org of the integration is kept on the stored event (TC-INTG-180)',
    { tag: [Tag.regression] },
    async ({ ingestApi, integration, sse }) => {
      const org = uniqueId('org');
      const ai = await integration('ai', { org });
      const adminStream = await sse.connect('admin');
      const envelope = buildAiStarted();

      await expectStatus(await ingestApi.send(ai.ingestPath, envelope, { token: ai.token }), 202);

      const delivery = await adminStream.waitForJson(AdminEventSchema, (e) => e.id === envelope.id);
      expect(AiRawSchema.parse(delivery.raw)).toMatchObject({ org, product: '@ai-company' });
    },
  );

  test(
    'an integration of kind ai is created with an /ingest/ai endpoint and is listed (TC-INTG-181)',
    { tag: [Tag.smoke] },
    async ({ adminApi, integration }) => {
      const name = uniqueId('ai');

      const ai = await integration('ai', { name });

      expect(ai.id).toMatch(/^ai-[0-9a-f]{6}$/);
      expect(ai.ingestPath).toBe(`/ingest/ai/${ai.id}`);
      expect(ai.token).toMatch(/^bt_live_/);
      expect(ai.integration).toMatchObject({ kind: 'ai', name });
      const list = await expectJson(await adminApi.listIntegrations(), IntegrationListSchema);
      expect(list.find((i) => i.id === ai.id)).toMatchObject({ kind: 'ai', name });
    },
  );
});
