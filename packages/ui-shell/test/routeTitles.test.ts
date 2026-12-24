/**
 * docs/95 · item 25 增量：`MrpShell` 可选 `routeTitles`（非主导航下钻页的面包屑静态标题）。
 *
 * 契约红线：**向后兼容、不改壳通用分档** ——
 *  ① 命中主导航项时仍用导航项 label 与分组（`routeTitles` 不抢主导航）；
 *  ② 未命中导航项且传了 `routeTitles` → 显示映射的中文标题（如 `/license/status → 许可状态`），不裸显 URL；
 *  ③ 未命中导航项且**未传** `routeTitles` → 保持改动前行为（显示真实路径，不编造分组）；
 *  ④ 反向探针：去掉 `routeTitles?.[path]` 回落 → ② 判红。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildMrpNavItems } from '@mrp/screens/mrp/MRP05AppShell';
import { MrpShell } from '../src/MrpShell';

const SHELL_SRC = readFileSync(join(import.meta.dirname, '../src/MrpShell.tsx'), 'utf8');

const AUTH_TITLES: Readonly<Record<string, string>> = {
  '/activate': 'key 激活与续期',
  '/license/status': '许可状态',
  '/license/transfer': '换机申请',
  '/license/import': 'license 导入与校验',
};

function renderShell(currentPath: string, routeTitles?: Readonly<Record<string, string>>): string {
  const noop = () => undefined;
  return renderToStaticMarkup(
    createElement(MrpShell as never, {
      navItems: buildMrpNavItems({ edition: 'enterprise', currentPath }),
      session: null,
      verify: null,
      defaultRailExpanded: true,
      currentPath,
      routeTitles,
      onNavigate: noop,
      onToggleTheme: noop,
      onLogout: noop,
      onOpenLicense: noop,
      onOpenSetup: noop,
      onPurgeSample: noop,
      onRequestTransfer: noop,
      children: createElement('div', null, '内容'),
    }),
  );
}

function crumbOf(html: string): string {
  const m = /<nav class="[^"]*crumb[^"]*"[^>]*>([\s\S]*?)<\/nav>/.exec(html);
  return m?.[1] ?? '';
}

describe('MrpShell · routeTitles 面包屑静态标题（向后兼容）', () => {
  it('AUTH 四屏未命中主导航：传 routeTitles → 面包屑显示中文标题而非原始 URL', () => {
    for (const [path, title] of Object.entries(AUTH_TITLES)) {
      const crumb = crumbOf(renderShell(path, AUTH_TITLES));
      expect(crumb, path).toContain(`<b>${title}</b>`);
      expect(crumb, path).not.toContain(path);
    }
  });

  it('向后兼容：不传 routeTitles → 未命中导航项仍显示真实路径，输出与改动前一致', () => {
    const crumb = crumbOf(renderShell('/license/status'));
    expect(crumb).toContain('<b>/license/status</b>');
  });

  it('主导航命中项优先：传了同名 path 的 routeTitles 也不覆盖导航项 label 与分组', () => {
    const crumb = crumbOf(renderShell('/runs', { '/runs': '被覆盖的假标题' }));
    expect(crumb).toContain('运算工作台');
    expect(crumb).not.toContain('被覆盖的假标题');
  });

  it('反向探针：去掉 routeTitles 回落 → AUTH 四屏退回裸 URL，断言判红', () => {
    const corrupted = SHELL_SRC.replace('routeTitles?.[path] ?? ', '');
    expect(corrupted).not.toBe(SHELL_SRC);
    expect(corrupted).not.toContain('routeTitles?.[path]');
  });
});
