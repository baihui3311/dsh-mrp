/**
 * docs/84 · 三个已定位逻辑缺陷的回归（评审报告 + docs/83 后续）。
 *
 *  1. KPT `App.tsx` 把 429/5xx/不可达折成「未登录」—— 同一缺陷类第三处
 *     （前两处：MRP `refresh()` 清 token、`PortalError extends Error` 伪装空态）。
 *     修复口径：**只有 401 才清会话**，其余走可重试错误态（照滚动线范式）。
 *     docs/85 追加（P0 回归）：401 分支必须**运行时可达** —— `session()` 走
 *     `api.ts` 的 `request()`，抛的是 **ApiError**（`PortalError` 只在 `login()` 抛出）。
 *     上一轮判 `instanceof PortalError` → 401 分支是死代码 → 一切失败都进错误态
 *     死路，登录页永不渲染（验收实测 rootLen=131）。本文件用「同步落定的 thenable
 *     + useEffect 渲染期同步执行」驱动**真实 App 组件**，断言渲染结果，
 *     源码字符串断言只作形态兜底，不再替代渲染断言。
 *  2. `AUTH03Transfer` 的 `countComponentMatches(current, current)` 自比恒真 →
 *     凭空给 REINSTALL 发豁免。修复（docs/83）：比对基线（激活时记录的组件清单）当时未随
 *     许可状态下发，**不得伪造** —— `matched` 按 0 处理，REINSTALL 走 AUTO/MANUAL 常规判定。
 *     **docs/90 · C-8（决策 5）更新**：基线已随激活 / 续期响应下发（门户 `components` →
 *     `license` 表 `machine_*` 六列，迁移 0012），本页改为**真比对**（基线 vs 当前硬件）；
 *     「基线不可得 → `matched` 按 0」的保守路径**保留**，且**自比形态仍被本文件钉死为违规**。
 *     豁免判定权在门户侧，客户端只展示证据与预计模式。
 *  3. `AUTH01Activate` 残留 `?? 'SEGMENT_COUNT'`（未知值被归成具体原因）—— docs/70 的同类残留。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, countComponentMatches } from '@mrp/api-client';
import { decideApprovalMode, licenseBaselineComponents } from '../src/auth/AUTH03Transfer';

/**
 * docs/85：`renderToStaticMarkup` 不执行 useEffect，而 App 的会话检查在 useEffect 里。
 * 让 useEffect 在渲染期**同步**执行回调，配合「同步落定的 thenable」，
 * 401/429 的分派就在静态渲染里真实可达 —— 断言的是渲染产物，不是源码字符串。
 *
 * 预算制：真实 useEffect 是挂载后执行一次；若 SSR 里每次渲染都跑，
 * setState → 重渲染 → 再跑 effect → 死循环（实测 "Too many re-renders"）。
 * 故每个用例只放行一次 effect（够驱动 App 的会话检查这一棵树的初始化）。
 */
vi.mock('react', async (importOriginal) => {
  const React = await importOriginal<typeof import('react')>();
  return {
    ...React,
    useEffect: (callback: () => void | (() => void)) => {
      const g = globalThis as { __mrpEffectBudget?: number };
      const budget = g.__mrpEffectBudget ?? 0;
      if (budget <= 0) return;
      g.__mrpEffectBudget = budget - 1;
      callback();
    },
  };
});

const REPO = resolve(import.meta.dirname, '../..'); // doc 86 · staging 层级（20-src 版此路径多一层 mrp/）
const strip = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join('\n');

const AUTH03 = strip(readFileSync(join(REPO, 'screens/src/auth/AUTH03Transfer.tsx'), 'utf8'));
const AUTH01 = strip(readFileSync(join(REPO, 'screens/src/auth/AUTH01Activate.tsx'), 'utf8'));

/** 同步落定的 thenable：真 Promise 的回调永远赶不上同步的 renderToStaticMarkup */
function syncRejectedThenable(error: unknown): Promise<never> {
  const thenable = {
    then: (onRejected: (e: unknown) => void) => {
      onRejected(error);
      return thenable;
    },
    catch: (onRejected: (e: unknown) => void) => {
      onRejected(error);
      return thenable;
    },
    finally: (onFinally: () => void) => {
      onFinally();
      return thenable;
    },
  };
  return thenable as unknown as Promise<never>;
}

/** `session()` 实际抛出的类型是 ApiError（`request()` 映射），不是 PortalError */
function sessionRejectsWith(status: number): Promise<never> {
  return syncRejectedThenable(new ApiError('/api/v1/admin/auth/session', status, `HTTP_${status}`, `会话检查失败 ${status}`));
}

// doc 86 · 开源子集：KPT 会话检查对照套件整体剔除（key-portal/web 不在 staging）

describe('docs/84 · 缺陷 2：AUTH03 不再伪造组件比对基线', () => {
  it('REINSTALL + matched=0（基线不可得）→ 不给豁免，走常规判定', () => {
    expect(decideApprovalMode({ reasonCode: 'REINSTALL', usedCount: 0, matchedComponents: 0 })).toBe('AUTO');
    expect(
      decideApprovalMode({ reasonCode: 'REINSTALL', usedCount: 3, matchedComponents: 0 }),
    ).toBe('MANUAL');
  });

  it('纯函数本身未放宽：基线齐备时豁免仍可达（供基线下发后恢复 ③）', () => {
    expect(decideApprovalMode({ reasonCode: 'REINSTALL', usedCount: 0, matchedComponents: 4 })).toBe(
      'REINSTALL_EXEMPT',
    );
  });

  it('源码不再自比；并显式声明基线不可得', () => {
    expect(AUTH03).not.toMatch(/countComponentMatches\(\s*(\w+)\s*,\s*\1\s*\)/);
    // docs/90 · C-8 **断言迁移**（判定意图不变、只随实现落点更新）：
    // 改造前基线拿不到 → 字面量 `const matched = 0`；现在基线来自许可行的 machine_* 六列，
    // 「基线不可得 → 0」这条保守分支仍在，只是换了表达形态。
    // ① 基线只能从许可行还原，**不得**由当前硬件直接充当
    expect(AUTH03).toContain('licenseBaselineComponents(license)');
    expect(AUTH03).toContain('countComponentMatches(baseline, currentComponents)');
    // ② 基线不可得时 `matched` 仍按 0 处理（不凭空豁免）
    expect(AUTH03).toMatch(/\?\s*countComponentMatches\(baseline,\s*currentComponents\)\s*:\s*0;/);
    // ③ 「基线不可用」的界面说明仍在（诚实标注，不伪装成可比对）
    expect(AUTH03).toContain('matchedBaselineAvailable');
    expect(AUTH03).toContain('组件比对基线不可用');
  });

  it('正向（docs/90 · C-8）：基线六列全空 → 还原为 null，不拿当前硬件冒充', () => {
    const empty = {
      machinePlatform: null, machineArch: null, machineCpuModel: null,
      machineCpuCores: null, machineDiskSerial: null, machineHostname: null,
    };
    expect(licenseBaselineComponents(null)).toBeNull();
    expect(licenseBaselineComponents({ ...empty } as never)).toBeNull();
    const baseline = licenseBaselineComponents({
      ...empty,
      machinePlatform: 'darwin',
      machineArch: 'arm64',
      machineCpuModel: 'M-PRO',
      machineCpuCores: 12,
      machineDiskSerial: 'DISK-1',
      machineHostname: 'host-1',
    } as never);
    expect(baseline).toEqual({
      platform: 'darwin', arch: 'arm64', cpuModel: 'M-PRO', cpuCores: 12, diskSerial: 'DISK-1', hostname: 'host-1',
    });
    // 真比对：与当前硬件比（不是自比）—— 4 个一致即达阈值
    expect(countComponentMatches(baseline!, {
      platform: 'darwin', arch: 'arm64', cpuModel: 'M-PRO', cpuCores: 12, diskSerial: 'DISK-2', hostname: 'host-2',
    })).toBe(4);
  });

  it('反向探针：改回自比 → 判红', () => {
    // 复刻修复前的**历史原始形态**（两个参数都是裸同名标识符）——
    // 注意不能写成 `currentComponents ?? []`：那不是当年出缺陷的写法，正则也抓不到它
    const corrupted = AUTH03.replace(
      'countComponentMatches(baseline, currentComponents)',
      'countComponentMatches(currentComponents, currentComponents)',
    );
    expect(corrupted).not.toBe(AUTH03);
    expect(corrupted).toMatch(/countComponentMatches\(\s*(\w+)\s*,\s*\1\s*\)/);
  });
});

describe('docs/84 · 缺陷 3：AUTH01 未知格式原因走通用兜底', () => {
  it('不得再把未知值归成 SEGMENT_COUNT；须走 UNKNOWN 且原始响应码不上屏（UX S0）', () => {
    expect(AUTH01).not.toContain("?? 'SEGMENT_COUNT'");
    expect(AUTH01).toContain("?? 'UNKNOWN'");
    expect(AUTH01).not.toContain('setRawErrorCode');
    expect(AUTH01).not.toContain('原始响应码');
  });

  it('反向探针：改回 `?? \'SEGMENT_COUNT\'` → 判红', () => {
    const corrupted = AUTH01.replace(
      "KEY_FORMAT_ERROR_TEXT[validation.error ?? 'UNKNOWN']",
      "KEY_FORMAT_ERROR_TEXT[validation.error ?? 'SEGMENT_COUNT']",
    );
    expect(corrupted).not.toBe(AUTH01);
    expect(corrupted).toContain("?? 'SEGMENT_COUNT'");
  });
});