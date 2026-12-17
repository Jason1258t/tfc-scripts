/** Иконки сборки: ресурсы TFC, рендер и кеш из mc-item-icons. */
import { makeRenderer as createRenderer } from '@jason1258t/mc-item-icons/icons3d';
import { rendererRuntime } from '../mcp/renderer-runtime.mjs';
export const makeRenderer = (options) => createRenderer({ ...options, runtime: rendererRuntime });
