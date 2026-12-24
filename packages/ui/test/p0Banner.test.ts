/**
 * P0-6 防回归：`LicenseBanner` 对 string 调 `.getTime()`。
 *
 * 该组件**全局挂载于 AppShell**，grace 态下 `graceEndsAt` 来自 HTTP JSON 是字符串，
 * 直接 `.getTime()` 会抛 TypeError → **卸载整个外壳且控制台不报错**。
 */
import { describe, expect, it } from 'vitest';
import { bannerMessage } from '../src/components/LicenseBanner';
import type { VerifyResult } from '@mrp/core';

function verify(overrides: Partial<VerifyResult> = {}): VerifyResult {
  return {
    status: 'grace',
    edition: 'personal',
    entitlements: [],
    limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    readOnly: false,
    reasonCode: 'IN_GRACE',
    reasonMessage: '',
    ...overrides,
  } as VerifyResult;
}

describe('P0-6 · LicenseBanner 兼容 string / Date / null', () => {
  it('graceEndsAt 为 ISO 字符串时不抛（修复前会 TypeError 卸载外壳）', () => {
    const now = new Date('2026-12-08T00:00:00.000Z');
    expect(() =>
      bannerMessage(verify({ graceEndsAt: '2026-12-20T00:00:00.000Z' as never }), now),
    ).not.toThrow();
    const text = bannerMessage(verify({ graceEndsAt: '2026-12-20T00:00:00.000Z' as never }), now);
    expect(text).toContain('剩余');
    expect(text).toContain('天');
  });

  it('graceEndsAt 为 Date 时仍正常', () => {
    const now = new Date('2026-12-08T00:00:00.000Z');
    const text = bannerMessage(verify({ graceEndsAt: new Date('2026-12-20T00:00:00.000Z') }), now);
    expect(text).toContain('剩余 12 天');
  });

  it('graceEndsAt 为 null / 非法字符串时不抛', () => {
    const now = new Date('2026-12-08T00:00:00.000Z');
    expect(() => bannerMessage(verify({ graceEndsAt: null as never }), now)).not.toThrow();
    expect(() => bannerMessage(verify({ graceEndsAt: 'not-a-date' as never }), now)).not.toThrow();
  });

  it('降级文案不得出现「数据将被锁定/删除」这类失实承诺', () => {
    const now = new Date('2026-12-08T00:00:00.000Z');
    for (const status of ['expired', 'revoked', 'transfer-pending'] as const) {
      const text = bannerMessage(verify({ status }), now);
      // 「不可新增 / 修改 / 删除数据」是**能力说明**（你不能删），不是「数据将被删除」的威胁
      expect(text).not.toMatch(/数据将被|将被锁定|将被删除|永久锁定/);
      // 必须体现「可查看、可导出、可备份」
      expect(text).toMatch(/可查看|只读/);
    }
  });
});
