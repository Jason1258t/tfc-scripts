// Сайт сохраняет своё соглашение camelCaseOnly, общий индекс принадлежит npm-пакету.
import { buildIndex as buildPackageIndex } from 'css-module-audit';

export * from 'css-module-audit';

export function buildIndex(root, options = {}) {
  return buildPackageIndex(root, { localsConvention: 'camelCaseOnly', ...options });
}
