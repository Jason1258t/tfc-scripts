import test from 'node:test';
import assert from 'node:assert/strict';
import { declarationsText, declarationText } from '../stand-declaration.mjs';

test('stand_jobs и stand_wait видят только метаданные пула и сохраняют старый ответ', () => {
  const job = {
    id: 'stand-example',
    ref: { sha256: 'abc' },
    state: 'running',
    binding: { nodeId: 'mac' },
    uncertain: true,
  };
  const base = { identity: { version: '0.14.1', sha256: 'test' }, jobs: [] };
  assert.match(declarationsText(base), /Стенд свободен/);
  const status = declarationsText({
    ...base,
    pool: {
      version: 1,
      revision: 4,
      nodes: [
        { nodeId: 'windows', reason: 'Отключён' },
        { nodeId: 'mac', online: true, freeMiB: 640, profiles: ['light'], cpu: 34, memoryMiB: 128, reserveMiB: 384 },
      ],
    },
    jobs: [job, { state: 'queued', waiting: 'Резерв памяти' }],
  });
  for (const pattern of [/windows · Отключён/, /CPU 34%/, /Резерв памяти/, /исход неизвестен/])
    assert.match(status, pattern);
  assert.match(declarationText({ view: { job, events: [] } }), /Узел mac · исход неизвестен/);
});
