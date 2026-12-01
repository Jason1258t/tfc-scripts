/** Суточная очистка просроченных заходов. Без --apply — только просмотр одной порции. */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DOCS, token } from './firestore-rest.mjs';

const BATCH_SIZE = 200;
const MAX_DELETIONS = 2000;

export async function cleanupVisits({ request, apply = false, now = new Date(), log = console.log }) {
  const cutoff = now.toISOString();
  let deleted = 0;
  for (;;) {
    const rows = await request(':runQuery', {
      structuredQuery: {
        select: { fields: [{ fieldPath: 'expireAt' }] },
        from: [{ collectionId: 'visits' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'expireAt' },
            op: 'LESS_THAN',
            value: { timestampValue: cutoff },
          },
        },
        limit: BATCH_SIZE,
      },
    });
    const docs = rows.flatMap((row) => (row.document ? [row.document] : []));
    // Проверяем ответ до удаления: коллекция, срок и версия обязательны.
    for (const doc of docs) {
      const expiry = Date.parse(doc.fields?.expireAt?.timestampValue);
      if (
        !doc.name?.startsWith(`${DOCS.slice(DOCS.indexOf('/projects/') + 1)}/visits/`) ||
        doc.name.split('/').length !== 7 ||
        !doc.updateTime ||
        !Number.isFinite(expiry) ||
        expiry >= now.getTime()
      )
        throw new Error('Firestore вернул документ вне условий очистки');
    }
    if (!apply) {
      log(JSON.stringify({ mode: 'просмотр', cutoff, expiredInBatch: docs.length, batchSize: BATCH_SIZE }));
      return { deleted: 0, found: docs.length };
    }
    if (!docs.length) break;
    await request(':commit', {
      writes: docs.map((doc) => ({ delete: doc.name, currentDocument: { updateTime: doc.updateTime } })),
    });
    deleted += docs.length;
    log(JSON.stringify({ mode: 'очистка', cutoff, deleted }));
    if (docs.length < BATCH_SIZE) break;
    if (deleted >= MAX_DELETIONS) throw new Error(`Достигнут суточный предел ${MAX_DELETIONS}; продолжим завтра`);
  }
  log(JSON.stringify({ mode: 'готово', cutoff, deleted }));
  return { deleted };
}

async function main() {
  if (process.argv.slice(2).some((arg) => !['--apply', '--dry-run'].includes(arg)))
    throw new Error('Использование: node scripts/visits-cleanup.mjs [--dry-run | --apply]');
  if (process.argv.includes('--apply') && process.argv.includes('--dry-run'))
    throw new Error('Выберите один режим: --dry-run или --apply');
  if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) throw new Error('Нужен GOOGLE_APPLICATION_CREDENTIALS');
  await cleanupVisits({
    apply: process.argv.includes('--apply'),
    async request(suffix, body) {
      const r = await fetch(`${DOCS}${suffix}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
      if (!r.ok) throw new Error(`Firestore ${suffix}: ${r.status} ${(await r.text()).slice(0, 300)}`);
      return r.json();
    },
  });
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? '')).href)
  main().catch((error) => {
    console.error('Очистка visits:', error.message);
    process.exitCode = 1;
  });
