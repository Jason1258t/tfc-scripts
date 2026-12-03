/**
 * Преload для Firebase CLI под Node 26: пакет buffer-equal-constant-time (в дереве firebase-tools: jwa →
 * jsonwebtoken) при загрузке читает buffer.SlowBuffer, а в Node 26 его удалили — CLI падает с TypeError
 * «Cannot read properties of undefined (reading 'prototype')» ещё до вывода (dev #452). SlowBuffer — это тот же
 * Buffer, и пакету от него нужен только Buffer.prototype.equal, поэтому возвращаем удалённый псевдоним.
 * Под Node < 26 файл ничего не меняет. Подключается через NODE_OPTIONS=--require (см. scripts/firebase-runtime.mjs).
 */
const buffer = require('buffer');

if (!buffer.SlowBuffer) buffer.SlowBuffer = buffer.Buffer;
