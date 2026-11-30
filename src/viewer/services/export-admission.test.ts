import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { withExportAdmission } from './export-admission.js';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

test('export admission rejects concurrent work before loading data and releases after failure', async () => {
  const app = Fastify() satisfies FastifyInstance;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let loads: number = 0;
  app.get('/export', async (_request, reply) =>
    withExportAdmission(reply, async () => {
      loads++;
      if (loads === 1) {
        entered();
        await gate;
        throw new Error('generation failed');
      }
      return { ok: true };
    }),
  );
  try {
    const first: Promise<LightMyRequestResponse> = app.inject('/export');
    // inject is thenable and starts on consumption.
    const firstResult: Promise<LightMyRequestResponse> = Promise.resolve(first);
    await ready;
    assert.equal((await app.inject('/export')).statusCode, 503);
    assert.equal(loads, 1);
    release();
    assert.equal((await firstResult).statusCode, 500);
    assert.equal((await app.inject('/export')).statusCode, 200);
  } finally {
    release();
    await app.close();
  }
});
