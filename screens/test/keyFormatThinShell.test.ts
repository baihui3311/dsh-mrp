/**
 * screens 侧 keyFormat 兼容薄壳（item 36 候选 B）：
 * 实现已迁 `@mrp/core`，本文件钉住薄壳与 `@mrp/core` 导出同引用/同行为，
 * 以及 `@mrp/screens` 桶导出未破坏。
 */
import { describe, expect, it } from 'vitest';
import * as core from '@mrp/core';
import * as shell from '../src/auth/keyFormat';
import { KEY_FORMAT_ERROR_TEXT as BUCKET_TEXT, validateKeyFormat as BUCKET_VALIDATE } from '../src/index';

describe('screens keyFormat 兼容薄壳', () => {
  it('薄壳与 core 导出同引用，@mrp/screens 桶保持兼容', () => {
    expect(shell.BASE32_ALPHABET).toBe(core.BASE32_ALPHABET);
    expect(shell.crc32).toBe(core.crc32);
    expect(shell.checksumPair).toBe(core.checksumPair);
    expect(shell.validateKeyFormat).toBe(core.validateKeyFormat);
    expect(shell.KEY_FORMAT_ERROR_TEXT).toBe(core.KEY_FORMAT_ERROR_TEXT);
    expect(BUCKET_VALIDATE).toBe(core.validateKeyFormat);
    expect(BUCKET_TEXT).toBe(core.KEY_FORMAT_ERROR_TEXT);
  });

  it('薄壳校验行为与 core 一致（合法/非法样例）', () => {
    const body = 'A'.repeat(20);
    const chk = core.checksumPair(`BHMR2026${body}`);
    const key = `BH-MR-2026-${body}-${chk}`;
    expect(shell.validateKeyFormat(key)).toEqual(core.validateKeyFormat(key));
    expect(shell.validateKeyFormat(key)).toMatchObject({ ok: true, error: null });
    expect(shell.validateKeyFormat('BAD')).toEqual(core.validateKeyFormat('BAD'));
    expect(shell.validateKeyFormat('BAD').error).toBe('SEGMENT_COUNT');
  });
});
