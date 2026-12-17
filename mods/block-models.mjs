/** Сборка моделей схем с общим контекстом ресурсов и текстур TFC. */
import { writeBlockModels as writeModels } from '@jason1258t/mc-block-models';
import { rendererRuntime } from '../mcp/renderer-runtime.mjs';
export { BLOCK_MODELS_VERSION, PARTIAL_NAMESPACES } from '@jason1258t/mc-block-models';
export const writeBlockModels = (options) => writeModels({ ...options, runtime: rendererRuntime });
