/**
 * Запись в Firestore из скриптов — через REST. Токен — из сервисного ключа, если задан
 * TFC_FIRESTORE_KEY или GOOGLE_APPLICATION_CREDENTIALS (сервер сборки), иначе от имени залогиненного firebase CLI (`firebase login`).
 * Правила Firestore на такие запросы не действуют, поэтому скриптами пишутся коллекции, закрытые для сайта:
 * packUpdates, config, locks (аренда на выпуск релиза — release-lease.mjs).
 */
import { execFileSync } from "node:child_process";
import { createSign } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  ensureFirebaseRuntime,
  firebaseToolsDir,
} from "./firebase-runtime.mjs";

export { firebaseToolsDir };

import { defaultRoot } from "./repo-root.mjs";

export const ROOT = defaultRoot(import.meta.url, {
  envKeys: ["TFC_PACK_ROOT", "TFC_SITE_ROOT"],
});
let PROJECT = process.env.TFC_FIREBASE_PROJECT?.trim() || undefined;
if (!PROJECT) {
  try {
    PROJECT = JSON.parse(
      fs.readFileSync(path.join(ROOT, ".firebaserc"), "utf8"),
    ).projects.default;
  } catch {
    // Автономный запуск без .firebaserc: PROJECT/SITE/DOCS останутся undefined;
    // модули, которым нужен проект, должны проверить это или задать TFC_FIREBASE_PROJECT.
    PROJECT = undefined;
  }
}

/** Проект Firebase обязателен для чтения/записи Firestore; иначе — понятная ошибка до сетевого запроса. */
export function requireProject() {
  if (!PROJECT || !DOCS)
    throw new Error(
      "Не задан проект Firebase: установите TFC_FIREBASE_PROJECT или положите .firebaserc в корень проекта (TFC_PACK_ROOT/TFC_SITE_ROOT)",
    );
  return { project: PROJECT, docs: DOCS, site: SITE };
}
export { PROJECT };
export const SITE = PROJECT ? `https://${PROJECT}.web.app` : undefined;
export const DOCS = PROJECT
  ? `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`
  : undefined;

export function toValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number")
    return Number.isInteger(v)
      ? { integerValue: String(v) }
      : { doubleValue: v };
  if (typeof v === "string") return { stringValue: v };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  // Firestore не хранит массив прямо в массиве (списки списков бывают в TOML-конфигах): внутренний — map { __array }
  if (Array.isArray(v))
    return {
      arrayValue: {
        values: v.map((x) =>
          Array.isArray(x)
            ? { mapValue: { fields: { __array: toValue(x) } } }
            : toValue(x),
        ),
      },
    };
  return {
    mapValue: {
      fields: Object.fromEntries(
        Object.entries(v).map(([k, x]) => [k, toValue(x)]),
      ),
    },
  };
}

export function fromValue(v) {
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) return Date.parse(v.timestampValue);
  if ("bytesValue" in v) return Buffer.from(v.bytesValue, "base64");
  if ("arrayValue" in v) return (v.arrayValue.values ?? []).map(fromValue);
  if ("mapValue" in v) {
    const f = v.mapValue.fields ?? {};
    if (Object.keys(f).length === 1 && f.__array?.arrayValue)
      return fromValue(f.__array);
    return Object.fromEntries(
      Object.entries(f).map(([k, x]) => [k, fromValue(x)]),
    );
  }
  return null;
}

const SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const b64url = (v) =>
  Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString(
    "base64url",
  );

/** Токен по сервисному ключу: JWT RS256 → oauth2 token (grant jwt-bearer), без библиотек Google */
async function serviceAccountToken(file) {
  const key = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!key.client_email || !key.private_key)
    throw new Error(
      `${file}: это не сервисный ключ (нет client_email/private_key)`,
    );
  const aud = key.token_uri ?? "https://oauth2.googleapis.com/token";
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url({ alg: "RS256", typ: "JWT", ...(key.private_key_id ? { kid: key.private_key_id } : {}) })}.${b64url(
    {
      iss: key.client_email,
      scope: SCOPE,
      aud,
      iat: now,
      exp: now + 3600,
    },
  )}`;
  const sig = createSign("RSA-SHA256")
    .update(unsigned)
    .sign(key.private_key)
    .toString("base64url");
  const r = await fetch(aud, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${sig}`,
    }),
  });
  if (!r.ok)
    throw new Error(
      `сервисный ключ: ${r.status} ${(await r.text()).slice(0, 300)}`,
    );
  const { access_token, expires_in } = await r.json();
  return {
    value: access_token,
    until: Date.now() + (expires_in ?? 3600) * 1000 - 60_000,
  };
}

/**
 * Модуль авторизации firebase CLI (`firebase login`) — getGlobalDefaultAccount, getAccessToken.
 * Каталог firebase-tools и выбор Node под CLI — в scripts/firebase-runtime.mjs (общий код): под Node 26 без
 * buffer.SlowBuffer CLI не запускается, и скрипт перезапускается под совместимым Node.
 */
export function firebaseAuth() {
  ensureFirebaseRuntime();
  return createRequire(import.meta.url)(
    path.join(firebaseToolsDir(), "lib/auth"),
  );
}

const cached = new Map();
/** fresh — обновить токен выбранного ключа; keyFile позволяет Hosting использовать отдельный аккаунт */
export async function token({
  fresh = false,
  keyFile = process.env.TFC_FIRESTORE_KEY ||
    process.env.GOOGLE_APPLICATION_CREDENTIALS,
} = {}) {
  requireProject();
  if (keyFile) {
    const file = path.resolve(keyFile);
    if (fresh || !cached.has(file) || cached.get(file).until < Date.now())
      cached.set(file, await serviceAccountToken(file));
    return cached.get(file).value;
  }
  const auth = firebaseAuth();
  const acc = auth.getGlobalDefaultAccount();
  if (!acc) throw new Error("Нужно выполнить firebase login");
  const { access_token } = await auth.getAccessToken(acc.tokens.refresh_token, [
    SCOPE,
  ]);
  return access_token;
}

/** Документы config/{id} целиком (PATCH без updateMask — заменяет документ, создаёт, если не было) */
export async function writeConfigDocs(docs) {
  requireProject();
  const headers = {
    Authorization: `Bearer ${await token()}`,
    "Content-Type": "application/json",
  };
  for (const d of docs) {
    const r = await fetch(`${DOCS}/config/${encodeURIComponent(d.id)}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ fields: toValue(d.data).mapValue.fields }),
    });
    if (!r.ok)
      throw new Error(
        `Firestore ${r.status} на ${d.id}: ${(await r.text()).slice(0, 300)}`,
      );
  }
}

/** Ник для подписи записей: TFC_NICK или git user.name */
export function deployer(fallback = "deploy") {
  if (process.env.TFC_NICK) return process.env.TFC_NICK;
  try {
    return (
      execFileSync("git", ["config", "user.name"], {
        encoding: "utf8",
      }).trim() || fallback
    );
  } catch {
    return fallback;
  }
}
