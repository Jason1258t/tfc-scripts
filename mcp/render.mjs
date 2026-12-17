/** Рендер моделей через mc-item-icons с ресурсами текущей сборки TFC. */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { rendererRuntime } from './renderer-runtime.mjs';
export { attachmentParts } from '@jason1258t/mc-item-icons/render';
export const {
  DRAWN_LOADERS,
  codeBlock,
  codeModel,
  flatLoaderSpecs,
  guiModel,
  ieObjDrawable,
  loadTexture,
  modelContext,
  objTriangles,
  palettedTextures,
  renderCli,
  renderFlat,
  renderGenerated,
  renderId,
  renderModel,
  textureImage,
} = rendererRuntime;
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  renderCli(process.argv.slice(2));
