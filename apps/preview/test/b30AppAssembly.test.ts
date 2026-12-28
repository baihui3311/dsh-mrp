/**
 * 批30 · B-05 销售订单新增与编辑——装配与契约机检（先写失败，再最小改动）。
 *
 * 交接单第 8 项三缺口：
 *  ① 录入页请求的单行读取契约（`GET /api/v1/demand/orders/lines/{lineId}`）服务端不存在
 *     ⇒ 编辑模式回填必然失败；
 *  ② preview 装配层没把查询串 `?lineId=` 传进录入页 ⇒ 刷新编辑链接显示新建表单；
 *     列表路由没传 onNavigate ⇒ 宿主未传回调时点击新增 / 编辑静默无效；
 *  ③ 列表跳转用可选链直调 `onNavigate?.` 而不是内部 navigate()（缺回调时无回退）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO = resolve(import.meta.dirname, '../../..');
const read = (p: string): string => readFileSync(resolve(REPO, p), 'utf8');

describe('批30 · B-05 装配与契约机检', () => {
  it('① 服务端有单行读取契约：GET /api/v1/demand/orders/lines/{lineId}（按组织读、404 不存在）', () => {
    const src = read('packages/server/src/routes/businessWrites.ts');
    expect(src).toContain("router.get('/api/v1/demand/orders/lines/{lineId}'");
    // 按组织读（复用 findOrderLine 的组织过滤），不是全库裸查
    expect(src).toContain('findOrderLine(ctx.orgId, lineId)');
  });

  it('② preview 装配：查询串 lineId 进录入页 + 列表路由接 onNavigate', () => {
    const app = read('apps/preview/src/App.tsx');
    // 录入页从查询串取原行标识（刷新编辑链接仍显原行）
    expect(app).toContain("searchParams.get('lineId')");
    expect(app).toMatch(/lineId=\{[^}]*\}\s*\/>/);
    // 列表路由接导航回调（宿主未传时由 App 的 useNavigate 兜底）
    expect(app).toContain('path="/demand/orders"');
    // 批34 起：装配多行形态（orgName 注入随批35）——断言放宽到多行并追加 orgName 注入
    expect(app).toMatch(/path="\/demand\/orders"\s+element=\{\s*<MRP11SalesOrders[\s\S]{0,300}onNavigate=\{/);
    expect(app).toMatch(/orgName=\{orgContext\?\.orgName \?\? null\}/);
  });

  it('③ 列表跳转走内部 navigate（缺 onNavigate 时回退 useNavigate），不再可选链直调', () => {
    const src = read('screens/src/mrp/MRP11SalesOrders.tsx');
    expect(src).not.toContain("onNavigate?.('/demand/orders/new");
    expect(src).toContain("navigate('/demand/orders/new')");
    expect(src).toContain("navigate(`/demand/orders/new?lineId=");
  });

  it('④ 录入页：读取失败禁转新建（loadFailed 卫语句在场，禁止提交改走新建）', () => {
    const src = read('screens/src/mrp/MRP11OrderEntry.tsx');
    expect(src).toContain('if (loadFailed) {');
    expect(src).toContain('已禁止提交');
  });
});
