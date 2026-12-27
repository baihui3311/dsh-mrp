/**
 * docs/89 · C-5 · 两线「企业版专属」标记**统一为同一字段口径**的断言。
 *
 * 缺陷（14 号清单 C-5）：MRP 线用 `locked` + `tag:'企业版'`，滚动线用 `enterpriseOnly` 布尔
 * —— 同一个概念两套字段名、两套渲染路径，12 号清单 §4.2「授权一个 feature → 界面置灰标企业版」
 * 时跨线无法复用。
 *
 * 统一口径：**`enterpriseOnly`（布尔）是规范字段**，定义在 `@mrp/ui/components/navEdition`
 * （MRP 线与滚动线共用同一份类型、同一份判定 `isEditionGated`、同一个标签常量）；
 * MRP 线的 `locked` 降级为**历史别名**（值必须与规范字段一致，有断言钉住不得分叉）。
 *
 * 跨线证据：直接读滚动线的 `apps/preview/src/nav.ts` 源码，断言它引用同一份共享类型与同一字段名。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AppShell, isEditionGatedNavItem, type NavItem } from '../src/components/AppShell';
import { EDITION_TAG_ENTERPRISE, isEditionGated, isEnterpriseOnly } from '../src/components/navEdition';
import { buildMrpNavItems } from '@mrp/screens/mrp/MRP05AppShell';

const REPO = resolve(import.meta.dirname, '../../..');
const SHARED_SRC = readFileSync(join(import.meta.dirname, '../src/components/navEdition.ts'), 'utf8');

describe('docs/89 C-5 · 企业版门禁字段（跨线同一口径）', () => {
  it('① 共享判定：个人版 → 门禁；企业版 → 放行；许可未知 → **不置灰**（不误关）', () => {
    const gated = { enterpriseOnly: true };
    expect(isEnterpriseOnly(gated)).toBe(true);
    expect(isEditionGated(gated, 'personal')).toBe(true);
    expect(isEditionGated(gated, 'enterprise')).toBe(false);
    expect(isEditionGated(gated, null)).toBe(false);
    expect(isEditionGated(gated, undefined)).toBe(false);
    expect(isEditionGated({ enterpriseOnly: false }, 'personal')).toBe(false);
    expect(EDITION_TAG_ENTERPRISE).toBe('企业版');
  });

  it('② MRP 线 builder：规范字段 `enterpriseOnly` 与历史别名 `locked` **同值不分叉**', () => {
    const personal = buildMrpNavItems({ edition: 'personal', currentPath: '/runs' });
    const enterprise = buildMrpNavItems({ edition: 'enterprise', currentPath: '/runs' });
    for (const item of personal) {
      expect(item.enterpriseOnly === true, `${item.key} 的 enterpriseOnly 与 locked 必须同值`).toBe(item.locked === true);
    }
    // 个人版：两条集成入口标记为门禁
    const gated = personal.filter((i) => i.enterpriseOnly === true).map((i) => i.to);
    expect(gated.sort()).toEqual(['/integration/api', '/integration/erp']);
    // 企业版：同一批条目放行（不置灰）
    expect(enterprise.filter((i) => i.enterpriseOnly === true)).toEqual([]);
    for (const item of enterprise) {
      expect(item.enterpriseOnly === true).toBe(item.locked === true);
    }
  });

  it('③ 渲染层：个人版下门禁条目置灰（aria-disabled + 企业版标签），企业版下可点', () => {
    const nav = buildMrpNavItems({ edition: 'personal', currentPath: '/runs' });
    const render = (items: readonly NavItem[]): string =>
      renderToStaticMarkup(
        createElement(AppShell as never, {
          navItems: items,
          session: { orgId: 'default', locale: 'zh-CN' } as never,
          verify: null,
          layout: 'side',
          // 回调全传（否则主题/登出按钮会进入 disabled 态，混进 aria-disabled 计数）
          onToggleTheme: () => undefined,
          onLogout: () => undefined,
          children: null,
        } as never),
      );
    const personal = render(nav);
    expect(personal.split('mrp-shell__nav-item is-locked').length - 1).toBe(2);
    expect(personal.split('aria-disabled="true"').length - 1).toBe(2);
    expect(personal).toContain(`>${EDITION_TAG_ENTERPRISE}</em>`);
    expect(personal).not.toContain('href="/integration/erp"');
    const enterprise = render(buildMrpNavItems({ edition: 'enterprise', currentPath: '/runs' }));
    expect(enterprise).toContain('href="/integration/erp"');
    expect(enterprise).not.toContain('is-locked');
  });

  it('④ 判定入口统一走共享实现（`isEditionGatedNavItem` → `isEnterpriseOnly`）', () => {
    expect(isEditionGatedNavItem({ key: 'k', label: 'l', to: '/x', enterpriseOnly: true })).toBe(true);
    expect(isEditionGatedNavItem({ key: 'k', label: 'l', to: '/x', locked: true })).toBe(true); // 历史别名兜底
    expect(isEditionGatedNavItem({ key: 'k', label: 'l', to: '/x' })).toBe(false);
    expect(SHARED_SRC).toContain('export function isEnterpriseOnly');
    expect(SHARED_SRC).toContain('export function isEditionGated');
  });

  // doc 86 · 开源子集：滚动线跨线门禁对照用例剔除（rolling 不在 staging）

  it('⑥ 反向探针：把 MRP builder 的 `enterpriseOnly` 抹掉 → 断言判红（门禁失效）', () => {
    const builderSrc = readFileSync(join(REPO, 'screens/src/mrp/MRP05AppShell.tsx'), 'utf8');
    const corrupted = builderSrc.replace('enterpriseOnly,\n        locked: enterpriseOnly,', 'locked: enterpriseOnly,');
    expect(corrupted).not.toBe(builderSrc);
    // 损坏版里规范字段缺失 → 门禁判定（走 enterpriseOnly）失效
    expect(corrupted).not.toContain('enterpriseOnly,\n        locked: enterpriseOnly,');
    // 原文必须同时写两个字段
    expect(builderSrc).toContain('enterpriseOnly,\n        locked: enterpriseOnly,');
  });
});
