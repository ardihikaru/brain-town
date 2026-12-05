import { test, expect } from '@fixtures';
import { expectError, expectJson, expectStatus } from '@api/core/assertions';
import { AdminEventListSchema } from '@api/rest/admin/admin.schemas';
import {
  buildAiFinished,
  buildAiStarted,
  buildRequestParts,
  without,
  type AiEnvelope,
} from '@data/factories/ai-company.factory';
import { buildGaosTask } from '@data/factories/gaos.factory';
import { Tag } from '@utils/tags';

test.describe('ai · duplicates and validation', () => {
  test(
    'sending the same id twice is refused the second time (409) (TC-INTG-190)',
    { tag: [Tag.smoke] },
    async ({ ingestApi, integration }) => {
      const ai = await integration('ai');
      const envelope = buildAiStarted();
      await expectStatus(await ingestApi.send(ai.ingestPath, envelope, { token: ai.token }), 202);

      await expectError(await ingestApi.send(ai.ingestPath, envelope, { token: ai.token }), 409, 'id');
    },
  );

  test(
    'a repeated Idempotency-Key is refused even with another id (409) (TC-INTG-191)',
    { tag: [Tag.regression] },
    async ({ ingestApi, integration }) => {
      const ai = await integration('ai');
      const key = buildAiStarted().id;
      await expectStatus(
        await ingestApi.send(ai.ingestPath, buildAiStarted(), { token: ai.token, idempotencyKey: key }),
        202,
      );

      await expectError(
        await ingestApi.send(ai.ingestPath, buildAiStarted(), { token: ai.token, idempotencyKey: key }),
        409,
        'id',
      );
    },
  );

  interface InvalidCase {
    tc: string;
    name: string;
    envelope: () => AiEnvelope;
    field: string;
  }
  const finishedData = (): Record<string, unknown> => buildAiFinished().data;
  const invalid: InvalidCase[] = [
    {
      tc: 'TC-INTG-192',
      name: 'a started event without a service',
      envelope: () => buildAiStarted(buildRequestParts(), { data: without(buildAiStarted().data, 'service') }),
      field: 'data.service',
    },
    {
      tc: 'TC-INTG-193',
      name: 'a service outside ai, stt and tts',
      envelope: () => buildAiStarted(buildRequestParts(), { data: { ...buildAiStarted().data, service: 'llm' } }),
      field: 'data.service',
    },
    {
      tc: 'TC-INTG-194',
      name: 'a started event without a request',
      envelope: () => buildAiStarted(buildRequestParts(), { data: without(buildAiStarted().data, 'request') }),
      field: 'data.request',
    },
    {
      tc: 'TC-INTG-195',
      name: 'a request with characters outside A-Za-z0-9_-',
      envelope: () => buildAiStarted(buildRequestParts(), { data: { ...buildAiStarted().data, request: 'a b/c' } }),
      field: 'data.request',
    },
    {
      tc: 'TC-INTG-196',
      name: 'a request longer than 64 characters',
      envelope: () =>
        buildAiStarted(buildRequestParts(), { data: { ...buildAiStarted().data, request: 'r'.repeat(65) } }),
      field: 'data.request',
    },
    {
      tc: 'TC-INTG-197',
      name: 'a finished event without a status',
      envelope: () => buildAiFinished(buildRequestParts(), { data: without(finishedData(), 'status') }),
      field: 'data.status',
    },
    {
      tc: 'TC-INTG-198',
      name: 'a finished event with a status outside ok, error and rejected',
      envelope: () => buildAiFinished(buildRequestParts(), { data: { ...finishedData(), status: 'done' } }),
      field: 'data.status',
    },
    {
      tc: 'TC-INTG-199',
      name: 'an unknown event type',
      envelope: () => buildAiStarted(buildRequestParts(), { type: 'ai.request.cancelled' }),
      field: 'type',
    },
    {
      tc: 'TC-INTG-200',
      name: 'an event with neither service nor request (the service is checked first)',
      envelope: () => buildAiFinished(buildRequestParts(), { data: {} }),
      field: 'data.service',
    },
  ];
  for (const { tc, name, envelope, field } of invalid) {
    test(
      `${name} is refused (422) naming ${field} (${tc})`,
      { tag: [Tag.regression] },
      async ({ adminApi, ingestApi, integration }) => {
        const ai = await integration('ai');

        await expectError(await ingestApi.send(ai.ingestPath, envelope(), { token: ai.token }), 422, field);

        const rejected = await expectJson(
          await adminApi.events({ integration: ai.id, delivery: 'rejected' }),
          AdminEventListSchema,
        );
        expect(rejected.map((e) => e.status)).toEqual([422]);
      },
    );
  }
});

test.describe('ai · authentication', () => {
  test(
    'no Authorization header is refused (401) (TC-INTG-201)',
    { tag: [Tag.smoke] },
    async ({ ingestApi, integration }) => {
      const ai = await integration('ai');

      await expectError(await ingestApi.send(ai.ingestPath, buildAiStarted()), 401);
    },
  );

  test(
    'a wrong token is refused (401) (TC-INTG-202)',
    { tag: [Tag.regression] },
    async ({ ingestApi, integration }) => {
      const ai = await integration('ai');

      await expectError(await ingestApi.send(ai.ingestPath, buildAiStarted(), { token: `${ai.token}x` }), 401);
    },
  );

  test(
    'the token of another kind of integration is refused on an ai endpoint (401) (TC-INTG-203)',
    { tag: [Tag.regression] },
    async ({ ingestApi, integration }) => {
      const ai = await integration('ai');
      const gaos = await integration('gaos');

      await expectError(await ingestApi.send(ai.ingestPath, buildAiStarted(), { token: gaos.token }), 401);
    },
  );

  test(
    'an ai token is refused on the endpoint of another source (401) (TC-INTG-204)',
    { tag: [Tag.regression] },
    async ({ ingestApi, integration }) => {
      const ai = await integration('ai');
      const gaos = await integration('gaos');

      await expectError(await ingestApi.send(gaos.ingestPath, buildGaosTask(), { token: ai.token }), 401);
      await expectError(await ingestApi.send(`/ingest/gaos/${ai.id}`, buildGaosTask(), { token: ai.token }), 401);
    },
  );

  test(
    'an unknown integration id is refused (401) (TC-INTG-205)',
    { tag: [Tag.regression] },
    async ({ ingestApi, integration }) => {
      const ai = await integration('ai');

      await expectError(await ingestApi.send('/ingest/ai/ai-000000', buildAiStarted(), { token: ai.token }), 401);
    },
  );
});
