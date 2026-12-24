/**
 * key 本地格式与校验位判错 —— 兼容薄再导出（2026-12-17 · item 36 候选 B）。
 *
 * 实现在 `packages/core/src/domain/licensing/keyFormat.ts`（纯领域规则）。
 * ⚠️ 浏览器侧只能引纯子路径 `@mrp/core/...`，**禁止**引 `@mrp/core` 桶（会拖入
 * `jws.ts`/`machineFingerprint.ts` 的 `node:crypto` 导致整页空白，2026-12-17 回归）。
 * 本文件仅保留既有导出与相对路径兼容；行为与文案未改。
 */
export {
  BASE32_ALPHABET,
  crc32,
  checksumPair,
  validateKeyFormat,
  KEY_FORMAT_ERROR_TEXT,
  type KeyFormatError,
  type KeyValidationResult,
} from '@mrp/core/domain/licensing/keyFormat';
