import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { submitOnce, preventSubmission } from '../stand-submit-receipt.mjs';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stand-intent-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const job = { id: '20261201-100000-abcd', by: 'fixture', note: 'test', createdAt: '2026-12-01' };
  const connection = { kind: 'bridge', socket: '/fixture/socket', file: '/fixture/target', token: 'not-stored' };
  const ref = { sha256: 'a'.repeat(64), size: 234 };
  const key = 'c'.repeat(64);
  const receipt = { key, ref, by: job.by, note: job.note, id: 'stand-' + randomUUID(), retryOf: null, state: 'queued' };
  let sends = 0;
  const options = {
    directory,
    job,
    connection,
    ref,
    key,
    send: async () => {
      sends++;
      throw new Error('lost');
    },
    list: async () => ({ jobs: [receipt] }),
  };
  return { options, receipt, sends: () => sends, file: path.join(directory, 'submission.json') };
}
test('потеря ответа и повторное открытие приводят только к чтению своей квитанции', async (t) => {
  const { options, receipt, sends, file } = fixture(t);
  for (const result of await Promise.all([submitOnce(options), submitOnce(options)]))
    assert.deepEqual(result.job, receipt);
  assert.equal(sends(), 1);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /not-stored|fixture|socket/);
  assert.equal((await submitOnce({ ...options, send: null })).job.id, receipt.id);
});
test('неизвестный результат не разрешает повтор при отсутствии, неоднозначности или изменении квитанции', async (t) => {
  const { options, receipt, sends } = fixture(t);
  for (const jobs of [
    [],
    [receipt, receipt],
    [receipt, { ...receipt, key: 'other' }],
    ...[
      { key: 'other' },
      { by: 'other' },
      { id: 'invalid' },
      { missing: true },
      { ref: { ...receipt.ref, size: 3 } },
      { ref: { ...receipt.ref, sha256: 'f'.repeat(64) } },
      { note: 'other' },
      { state: 'unknown' },
      { retryOf: receipt.id },
    ].map((patch) => [{ ...receipt, ...patch }]),
  ]) {
    await assert.rejects(submitOnce({ ...options, list: async () => ({ jobs }) }), /не подтверждена/);
  }
  assert.equal(sends(), 1);
});
test('повреждённое намерение и смена сокета не приводят к повторному POST', async (t) => {
  const { options, sends, file } = fixture(t);
  await assert.rejects(
    submitOnce({
      ...options,
      list: async () => {
        throw new Error('offline');
      },
    }),
    /не подтверждена/,
  );
  await assert.rejects(
    submitOnce({ ...options, connection: { ...options.connection, socket: '/other' } }),
    /не подтверждена/,
  );
  fs.writeFileSync(file, '{');
  await assert.rejects(submitOnce(options), /не подтверждена/);
  assert.equal(sends(), 1);
});
test('неверный ответ POST требует сверки, положительный ответ сохраняет события без чтения', async (t) => {
  const { options, receipt } = fixture(t);
  const result = await submitOnce({ ...options, send: async () => ({ job: { ...receipt, key: 'wrong' } }) });
  assert.deepEqual(result.job, receipt);
  const next = fixture(t);
  const response = { job: next.receipt, events: [{ seq: 1 }] };
  assert.equal(
    await submitOnce({ ...next.options, send: async () => response, list: async () => assert.fail() }),
    response,
  );
});

test('решения об отправке и завершении без отправки взаимно исключаются', async (t) => {
  for (const state of ['cancelled', 'error']) {
    const { options, sends } = fixture(t);
    preventSubmission(options.directory, options.job.id, state);
    await assert.rejects(submitOnce(options), /не подтверждена/);
    assert.equal(sends(), 0);
    const started = fixture(t);
    const active = submitOnce(started.options);
    assert.throws(() => preventSubmission(started.options.directory, started.options.job.id, state), /не подтверждена/);
    await active;
    assert.equal(started.sends(), 1);
  }
});
