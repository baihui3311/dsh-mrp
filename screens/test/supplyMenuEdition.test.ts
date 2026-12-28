/**
 * 批8（doc 98 · PRD V2.29 定稿收口）：供应与库存两屏（mrp-13 库存快照 / mrp-14 供应批次）
 * **个人版菜单撤入口、企业版保留**（PRD 1.4 版本分层表 / 5.5 章头 / D.12·D.13 · 报告 97 移交）。
 *
 *  ① 三态菜单断言：personal 无两入口，供应链管理类（批10 归类）不含供应两入口；
 *     enterprise 与 `null`（许可快照未取到 → 不门禁既定口径，docs/60）两项仍在；
 *  ② 判据同源机检：导航撤入口与内核毛需求制分支（`packages/server/src/routes/index.ts` 注入
 *     `runMrp` 的 `grossRequirementsOnly`）用**同一判据串** `edition === 'personal'`——
 *     改判据源时此处同步红（含反向探针：撤掉过滤的合成版判红）；
 *  ③ 直达路由兜底机检：App.tsx 两 Route 在场且把 `edition` 传到屏（路由保留不 404）；
 *  ④ 渲染断言：View 收 personal 口径提示渲染 `data-edition-note="personal"`；
 *     enterprise / 缺省不渲染；文案 `SUPPLY_EDITION_NOTE` 与 PRD V2.29 同源措辞（含「毛需求」、
 *     「企业版」，屏侧按显示层称呼用「标准版」——机检禁「个人版」字面量）。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ResourceState } from '@mrp/ui';
import { buildMrpNavItems } from '@mrp/screens/mrp/MRP05AppShell';
import { MRP13InventoryView } from '@mrp/screens/mrp/MRP13Inventory';
import { MRP14SupplyBatchView } from '@mrp/screens/mrp/MRP14SupplyBatch';
import { SUPPLY_EDITION_NOTE } from '@mrp/screens/mrp/masterDataModel';

const SCREENS = resolve(import.meta.dirname, '../src/mrp');
const SHELL_SRC = readFileSync(join(SCREENS, 'MRP05AppShell.tsx'), 'utf8');
const MRP13_SRC = readFileSync(join(SCREENS, 'MRP13Inventory.tsx'), 'utf8');
const MRP14_SRC = readFileSync(join(SCREENS, 'MRP14SupplyBatch.tsx'), 'utf8');
const APP_SRC = readFileSync(resolve(import.meta.dirname, '../../apps/preview/src/App.tsx'), 'utf8');
const ROUTES_SRC = readFileSync(
  resolve(import.meta.dirname, '../../packages/server/src/routes/index.ts'),
  'utf8',
);

function stripComments(source: string): string {
  const blockRemoved = source.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, ' ');
  return blockRemoved
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*')) return '';
      const at = line.indexOf('//');
      if (at > 0 && line[at - 1] !== ':') return line.slice(0, at);
      return line;
    })
    .join('\n');
}

function ready<T>(data: T): ResourceState<T> {
  return { data, loading: false, unavailable: false, error: null, reload: () => undefined };
}

/* ───────────── ① 三态菜单断言 ───────────── */

describe('① 供应与库存两入口按版本档位撤除（PRD V2.29 · 判据 edition===personal）', () => {
  it('personal：无 mrp-13 / mrp-14，且「供应链管理」类不含供应两入口（批10 归类后判据不变）', () => {
    const items = buildMrpNavItems({ edition: 'personal', currentPath: '/runs' });
    expect(items.some((it) => it.key === 'mrp-13')).toBe(false);
    expect(items.some((it) => it.key === 'mrp-14')).toBe(false);
    expect(items.some((it) => it.label === '库存快照')).toBe(false);
    expect(items.some((it) => it.label === '供应批次')).toBe(false);
    // 批10：供应侧归入「供应链管理」类，标准版该类不含供应两入口
    const chain = items.filter((it) => it.group === '供应链管理');
    expect(chain.some((it) => it.key === 'mrp-13' || it.key === 'mrp-14')).toBe(false);
    // 其余条目不受影响（撤除是精确按档位，不是整片消失）
    expect(items.some((it) => it.key === 'mrp-12')).toBe(true);
    expect(chain.some((it) => it.key === 'mrp-11')).toBe(true);
    expect(chain.some((it) => it.key === 'mrp-24')).toBe(true);
    expect(chain.some((it) => it.key === 'mrp-25')).toBe(true);
  });

  it('personal 条目数 = enterprise 条目数 − 2（只撤两条，不多不少）', () => {
    const personal = buildMrpNavItems({ edition: 'personal', currentPath: '/runs' });
    const enterprise = buildMrpNavItems({ edition: 'enterprise', currentPath: '/runs' });
    expect(enterprise.length - personal.length).toBe(2);
  });

  it('enterprise：两入口仍在且归「供应链管理」类（企业版保留，PRD D.12 / D.13；批10 归类）', () => {
    const items = buildMrpNavItems({ edition: 'enterprise', currentPath: '/runs' });
    expect(items.some((it) => it.key === 'mrp-13' && it.label === '库存快照')).toBe(true);
    expect(items.some((it) => it.key === 'mrp-14' && it.label === '供应批次')).toBe(true);
    expect(items.filter((it) => it.group === '供应链管理').map((it) => it.key)).toEqual([
      'mrp-10',
      'mrp-24',
      'mrp-25',
      'mrp-11',
      'mrp-12',
      'mrp-13',
      'mrp-14',
    ]);
  });

  it('edition=null（许可快照未取到）不撤——与 editionGate「不门禁」既定口径一致', () => {
    const items = buildMrpNavItems({ edition: null, currentPath: '/runs' });
    expect(items.some((it) => it.key === 'mrp-13')).toBe(true);
    expect(items.some((it) => it.key === 'mrp-14')).toBe(true);
  });
});

/* ───────────── ② 判据同源机检（改 runMrp 判据源时此处同步红） ───────────── */

describe('② 判据同源：导航撤入口与内核毛需求制分支同一判据串（反向探针判红）', () => {
  it('服务端 grossRequirementsOnly 注入按 resolveVerify().edition === personal（判据唯一事实源）', () => {
    const src = stripComments(ROUTES_SRC);
    expect(src).toContain('grossRequirementsOnly');
    expect(src).toContain("verify.edition === 'personal'");
  });

  it('导航撤入口用同一判据串 edition === personal（不另造第二口径）', () => {
    const src = stripComments(SHELL_SRC);
    expect(src).toContain("edition === 'personal'");
    expect(src).toContain("it.key !== 'mrp-13' && it.key !== 'mrp-14'");
  });

  it('反向探针：把撤除过滤换成恒不撤的合成版 → 判红', () => {
    const corrupted = SHELL_SRC.replace(
      "edition === 'personal'\n      ? withCurrent.filter((it) => it.key !== 'mrp-13' && it.key !== 'mrp-14')\n      : withCurrent",
      'false ? withCurrent : withCurrent',
    );
    expect(corrupted).not.toBe(SHELL_SRC);
    expect(stripComments(corrupted)).not.toContain("it.key !== 'mrp-13'");
  });
});

/* ───────────── ③ 直达路由兜底机检 ───────────── */

describe('③ 直达 URL 兜底：路由保留并把 edition 传到屏（personal 直链不 404 且屏头有口径提示）', () => {
  it('App.tsx 两 Route 在场且传 edition={editionState.edition}', () => {
    expect(APP_SRC).toContain('path="/supply/inventory"');
    expect(APP_SRC).toContain('path="/supply/batches"');
    expect(APP_SRC).toContain('edition={editionState.edition}');
  });

  it('两屏外层组件消费 edition 并接 SUPPLY_EDITION_NOTE（personal 才渲染）', () => {
    for (const src of [MRP13_SRC, MRP14_SRC]) {
      const code = stripComments(src);
      expect(code).toContain("edition === 'personal' ? SUPPLY_EDITION_NOTE : null");
    }
  });
});

/* ───────────── ④ 渲染断言 + 文案同源 ───────────── */

const MRP13_FIXTURE = {
  state: ready({ onHandBatches: { items: [], total: 0 }, inTransit: { items: [], total: 0 } }),
  canWrite: false,
  materials: [],
  timeZone: 'Asia/Shanghai',
  notice: null,
  onOpenCreate: () => undefined,
  snapshots: ready({ snapshots: [], notes: [] }),
  onOpenCapture: () => undefined,
  onOpenImport: () => undefined,
};

const MRP14_FIXTURE = {
  state: ready({ batches: { items: [], total: 0 }, wip: { items: [], total: 0 } }),
  canWrite: false,
  materials: [],
  timeZone: 'Asia/Shanghai',
  notice: null,
  onOpenCreate: () => undefined,
  onOpenEdit: () => undefined,
  onOpenStop: () => undefined,
};

describe('④ 屏头口径提示渲染（personal 渲染 / enterprise 与缺省不渲染；文案与 PRD 同源）', () => {
  it('MRP-13：editionNote 在场 → data-edition-note 条渲染文案；缺省不渲染', () => {
    const personal = renderToStaticMarkup(
      createElement(MRP13InventoryView as never, { ...MRP13_FIXTURE, editionNote: SUPPLY_EDITION_NOTE } as never),
    );
    expect(personal).toContain('data-edition-note="personal"');
    expect(personal).toContain('标准版按毛需求运算');
    const absent = renderToStaticMarkup(createElement(MRP13InventoryView as never, MRP13_FIXTURE as never));
    expect(absent).not.toContain('data-edition-note');
  });

  it('MRP-14：同口径', () => {
    const personal = renderToStaticMarkup(
      createElement(MRP14SupplyBatchView as never, { ...MRP14_FIXTURE, editionNote: SUPPLY_EDITION_NOTE } as never),
    );
    expect(personal).toContain('data-edition-note="personal"');
    expect(personal).toContain('供应与库存模块为企业版能力');
    const absent = renderToStaticMarkup(createElement(MRP14SupplyBatchView as never, MRP14_FIXTURE as never));
    expect(absent).not.toContain('data-edition-note');
  });

  it('文案与 PRD V2.29 同源措辞：含「毛需求」「企业版」，且不用「个人版」字面量（显示层称呼=标准版）', () => {
    expect(SUPPLY_EDITION_NOTE).toContain('毛需求');
    expect(SUPPLY_EDITION_NOTE).toContain('企业版');
    expect(SUPPLY_EDITION_NOTE).not.toContain('个人版');
    // 两屏源码同样不含「个人版」（屏包既有机检口径，此处双保险）
    expect(MRP13_SRC).not.toContain('个人版');
    expect(MRP14_SRC).not.toContain('个人版');
  });
});
