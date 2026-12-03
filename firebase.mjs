#!/usr/bin/env node
/**
 * Firebase CLI под совместимым Node (scripts/firebase-runtime.mjs): под Node 26 CLI падает из-за удалённого
 * buffer.SlowBuffer, а искать рабочий Node руками при каждой выкладке не надо — обёртка выбирает рантайм сама.
 *
 *   node scripts/firebase.mjs login:list
 *   node scripts/firebase.mjs deploy --only firestore:rules
 */
import { runFirebase } from './firebase-runtime.mjs';

process.exit(await runFirebase(process.argv.slice(2), { cwd: process.cwd() }));
