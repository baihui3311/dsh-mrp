/**
 * key 本地格式与校验位判错单测（2026-12-17 · item 36 候选 B）。
 *
 * 实现自 `screens/src/auth/keyFormat.ts` 原样迁入
 * `packages/core/src/domain/licensing/keyFormat.ts`；本文件直接钉住校验/文案行为，
 * 防止搬迁时出现字节/行为漂移。
 */
import { describe, expect, it } from 'vitest';
import {
  BASE32_ALPHABET,
  KEY_FORMAT_ERROR_TEXT,
  checksumPair,
  crc32,
  validateKeyFormat,
  type KeyFormatError,
} from '../src/index';

const BODY = 'A'.repeat(20);
const VALID_KEY = (() => {
  const chk = checksumPair(`BHMR2026${BODY}`);
  return `BH-MR-2026-${BODY}-${chk}`;
})();

describe('core keyFormat · 常量与校验位算法', () => {
  it('Base32 字符表为 32 个互异字符（排除 0/O/1/I，保留 L）', () => {
    expect(BASE32_ALPHABET).toBe('23456789ABCDEFGHJKLMNPQRSTUVWXYZ');
    expect(BASE32_ALPHABET).toHaveLength(32);
    expect(new Set(BASE32_ALPHABET).size).toBe(32);
  });

  it('crc32 与标准测试向量一致', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it('checksumPair 稳定产出 2 个 Base32 字符', () => {
    const first = checksumPair(`BHMR2026${BODY}`);
    const second = checksumPair(`BHMR2026${BODY}`);
    expect(first).toBe(second);
    expect(first).toHaveLength(2);
    for (const ch of first) expect(BASE32_ALPHABET).toContain(ch);
  });
});

describe('core keyFormat · validateKeyFormat 行为', () => {
  it('合法 key 通过并归一化（去分隔符 + 大写，容忍首尾空白/小写）', () => {
    expect(validateKeyFormat(VALID_KEY)).toEqual({
      ok: true,
      error: null,
      normalized: `BHMR2026${BODY}${checksumPair(`BHMR2026${BODY}`)}`,
    });
    expect(validateKeyFormat(`  ${VALID_KEY.toLowerCase()}  `)).toEqual(validateKeyFormat(VALID_KEY));
  });

  it.each([
    ['', 'EMPTY'],
    ['BH-MR-2026', 'SEGMENT_COUNT'],
    [`XX-MR-2026-${BODY}-${checksumPair(`BHMR2026${BODY}`)}`, 'PREFIX'],
    [`BH-M-2026-${BODY}-${checksumPair(`BHMR2026${BODY}`)}`, 'LINE'],
    [`BH-1R-2026-${BODY}-${checksumPair(`BHMR2026${BODY}`)}`, 'LINE'],
    [`BH-MR-26-${BODY}-${checksumPair(`BHMR2026${BODY}`)}`, 'YEAR'],
    [`BH-MR-2026-${'A'.repeat(19)}-${checksumPair(`BHMR2026${BODY}`)}`, 'BODY'],
    [`BH-MR-2026-${'0'.repeat(20)}-${checksumPair(`BHMR2026${BODY}`)}`, 'BODY'],
    [`BH-MR-2026-${BODY}-0A`, 'CHECKSUM_CHARS'],
    [`BH-MR-2026-${BODY}-A`, 'CHECKSUM_CHARS'],
  ] as const)('非法 key %j → %s', (raw, expectedError) => {
    const result = validateKeyFormat(raw);
    expect(result.ok).toBe(false);
    expect(result.error).toBe(expectedError);
  });

  it('校验位不匹配返回 CHECKSUM_MISMATCH（不抛错）', () => {
    const chk = checksumPair(`BHMR2026${BODY}`);
    const wrong = chk[0] === 'A' ? 'B' : 'A';
    const badKey = `BH-MR-2026-${BODY}-${wrong}${chk[1]}`;
    expect(validateKeyFormat(badKey)).toEqual({
      ok: false,
      error: 'CHECKSUM_MISMATCH',
      normalized: `BHMR2026${BODY}${wrong}${chk[1]}`,
    });
  });

  it('KEY_FORMAT_ERROR_TEXT 覆盖全部错误码且文案非空', () => {
    const codes: readonly KeyFormatError[] = [
      'EMPTY',
      'SEGMENT_COUNT',
      'PREFIX',
      'LINE',
      'YEAR',
      'BODY',
      'CHECKSUM_CHARS',
      'CHECKSUM_MISMATCH',
      'CHECKSUM_UNAVAILABLE',
      'UNKNOWN',
    ];
    expect(Object.keys(KEY_FORMAT_ERROR_TEXT).sort()).toEqual([...codes].sort());
    for (const code of codes) {
      expect(KEY_FORMAT_ERROR_TEXT[code], `缺文案：${code}`).toBeTruthy();
    }
    expect(KEY_FORMAT_ERROR_TEXT.EMPTY).toBe('请输入激活 key。');
    expect(KEY_FORMAT_ERROR_TEXT.CHECKSUM_MISMATCH).toContain('本次未消耗激活配额');
  });
});
