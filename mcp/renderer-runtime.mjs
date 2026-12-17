/** Адаптер рендера к ресурсам TFC; библиотека получает провайдеры явно. */
import fs from 'node:fs';
import { createRendererRuntime } from '@jason1258t/mc-item-icons/render';
import { mods } from './data.mjs';
import { jarList, jarToc, platform, platformAssets, readEntry } from './jars.mjs';
import * as resources from './resources.mjs';

// jarToc меняет объект при изменении mtime архива, даже с прежним числом записей.
const identities = new WeakMap();
let sequence = 0;
const identity = (object) => {
  if (!identities.has(object)) identities.set(object, ++sequence);
  return identities.get(object);
};
const fileStamp = (file) => {
  if (!file) return '';
  try {
    const s = fs.statSync(file);
    return `${file}:${s.mtimeMs}:${s.size}`;
  } catch {
    return `${file}:нет`;
  }
};
function stamp() {
  return JSON.stringify([
    jarList().map((jar) => [jar, identity(jarToc(jar))]),
    fileStamp(platform()?.classes),
    platformAssets().map(fileStamp),
  ]);
}

export const rendererRuntime = createRendererRuntime({
  resources: { ...resources, createLayers: resources.resourceLayers },
  jars: { jarList, jarToc, readEntry },
  platform: { platform, platformAssets },
  manifest: mods,
  stamp,
});
