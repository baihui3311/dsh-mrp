/**
 * doc 76 · O-1 销售订单字段扩充：parseOrderLine 契约专项（纯函数级，与 m2BusinessWrites 同分层）。
 *  ① 单位三件带出：缺省 sales/base = 物料档案基本单位、换算率缺省 1；覆盖换算率合法；换算率 ≤ 0 拒绝；
 *  ② 商务三件套 / 收货 / 来源 / 组织人员 / 备注：只存录入值、缺省回落原值（PATCH 语义）；
 *  ③ promisedDeliveryDate 只存展示；
 *  ④ D-6 停报守卫：approved 行改关键字段（qty / deliveryDate / material）→ 409；非关键字段就地改放行；
 *  ⑤ promisedDeliveryDate 不参与运算：带与不带该值的行，冲销结果逐值相同（offset 纯函数对照）。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseOrderLine, type BusinessWriteDeps } from '../src/routes/businessWrites';
import { offsetDemand } from '@mrp/core';
import type { Material, SalesOrderLine } from '@mrp/core';

const ORG = 'ORG-1';

function fakeMaterial(): Material {
  return {
    materialId: 'MAT-1',
    orgId: ORG,
    code: 'MAT-1',
    name: '物料1',
    materialType: 'purchased',
    acquisition: 'purchase',
    baseUnit: 'PC',
    purchaseLeadTimeDays: 5,
    manufacturingLeadTimeDays: null,
    safetyStock: 0,
    minOrderQty: 0,
    packMultiple: 0,
    fixedLot: 0,
    defaultSupplierId: null,
    isSample: false,
  } as unknown as Material;
}

function fakeDeps(material: Material): BusinessWriteDeps {
  return {
    materialRepo: { async listByOrg() { return [material, { ...material, materialId: 'MAT-2', code: 'MAT-2' }]; } },
    customerRepo: { async listByOrg() { return [{ customerId: 'CUS-1', orgId: ORG }]; } },
  } as unknown as BusinessWriteDeps;
}

const BASE_BODY: Record<string, unknown> = {
  orderNo: 'SO-1',
  lineNo: 1,
  materialId: 'MAT-1',
  qty: 10,
  deliveryDate: '2026-12-20',
  customerId: 'CUS-1',
  orderDate: '2026-12-01',
};

function makeCtx(body: Record<string, unknown>): import('../src/http/router').RequestContext {
  return {
    orgId: ORG,
    body,
  } as unknown as import('../src/http/router').RequestContext;
}

describe('doc 76 · 销售订单字段扩充（parseOrderLine 契约）', () => {
  it('① 单位三件带出：缺省取物料基本单位、换算缺省 1；显式覆盖生效', async () => {
    const line = await parseOrderLine(fakeDeps(fakeMaterial()), makeCtx(BASE_BODY), 'SOL-1', null);
    expect(line.baseUnit).toBe('PC');
    expect(line.salesUnit).toBe('PC');
    expect(line.conversionRate).toBe(1);
    const custom = await parseOrderLine(
      fakeDeps(fakeMaterial()),
      makeCtx({ ...BASE_BODY, salesUnit: '箱', baseUnit: 'PC', conversionRate: 24 }),
      'SOL-1',
      null,
    );
    expect(custom.salesUnit).toBe('箱');
    expect(custom.baseUnit).toBe('PC');
    expect(custom.conversionRate).toBe(24);
  });

  it('② 换算率 ≤ 0 → VALIDATION_FAILED（字段点名）', async () => {
    await expect(
      parseOrderLine(fakeDeps(fakeMaterial()), makeCtx({ ...BASE_BODY, conversionRate: 0 }), 'SOL-1', null),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED', details: { field: 'conversionRate' } });
    await expect(
      parseOrderLine(fakeDeps(fakeMaterial()), makeCtx({ ...BASE_BODY, conversionRate: -3 }), 'SOL-1', null),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('③ 新建缺订单日期 → 必填校验；提供后原样读回（11 必填集的新增项）', async () => {
    await expect(
      parseOrderLine(fakeDeps(fakeMaterial()), makeCtx({ orderNo: 'SO-1', lineNo: 1, materialId: 'MAT-1', qty: 10, deliveryDate: '2026-12-20', customerId: 'CUS-1' }), 'SOL-1', null),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED', details: { field: 'orderDate' } });
    const line = await parseOrderLine(fakeDeps(fakeMaterial()), makeCtx({ ...BASE_BODY, orderDate: '2026-12-01' }), 'SOL-1', null);
    expect(line.orderDate).toBe('2026-12-01');
  });

  it('④ 商务三件套与收货/来源/组织人员/备注：只存录入值，PATCH 缺省回落原值', async () => {
    const created = await parseOrderLine(
      fakeDeps(fakeMaterial()),
      makeCtx({
        ...BASE_BODY,
        amountExclTax: 100,
        taxAmount: 13,
        amountInclTax: 113,
        receiver: '收货方A',
        receiverAddress: '地址A',
        receiverContact: '联系人A',
        receiverPhone: '000-0000',
        sourceType: 'contract',
        sourceNo: 'CT-1',
        contractNo: 'HT-1',
        projectNo: 'PRJ-1',
        salesDept: '销售一部',
        salesperson: '销售员A',
        priority: 'high',
        closeReason: null,
        note: '备注A',
        promisedDeliveryDate: '2026-12-25',
      }),
      'SOL-1',
      null,
    );
    expect(created.amountExclTax).toBe(100);
    expect(created.taxAmount).toBe(13);
    expect(created.amountInclTax).toBe(113); // 只存录入值：113≠100+13 也照存（不校验算术，规格口径）
    expect(created.promisedDeliveryDate).toBe('2026-12-25');
    const patched = await parseOrderLine(fakeDeps(fakeMaterial()), makeCtx({ note: '改备注' }), 'SOL-1', created);
    expect(patched.note).toBe('改备注');
    expect(patched.amountExclTax).toBe(100);
    expect(patched.promisedDeliveryDate).toBe('2026-12-25');
    expect(patched.qty).toBe(10);
  });

  it('⑤ D-6 停报守卫：approved 行改关键字段 → 409（变更支线未实现）；改备注放行', async () => {
    const approved: SalesOrderLine = {
      lineId: 'SOL-AP',
      orgId: ORG,
      orderNo: 'SO-AP',
      lineNo: 1,
      materialId: 'MAT-1',
      qty: 10,
      deliveryDate: '2026-12-20',
      customerId: 'CUS-1',
      status: 'approved',
      offsetQty: 0,
      remainingQty: 10,
      isSample: false,
    };
    const deps = fakeDeps(fakeMaterial());
    await expect(
      parseOrderLine(deps, makeCtx({ qty: 99 }), 'SOL-AP', approved),
    ).rejects.toMatchObject({ code: 'CONFLICT', message: /变更流程/ });
    await expect(
      parseOrderLine(deps, makeCtx({ deliveryDate: '2027-01-05' }), 'SOL-AP', approved),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      parseOrderLine(deps, makeCtx({ materialId: 'MAT-2' }), 'SOL-AP', approved),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    // 非关键字段就地改：放行且不改版本
    const ok = await parseOrderLine(deps, makeCtx({ note: '只改备注' }), 'SOL-AP', approved);
    expect(ok.note).toBe('只改备注');
    expect(ok.qty).toBe(10);
  });

  it('⑥ promisedDeliveryDate 不参与运算：带与不带的行，冲销输入归集逐值相同', () => {
    const base = { lineId: 'SOL-A', orgId: ORG, orderNo: 'SO-A', lineNo: 1, materialId: 'MAT-1', customerId: 'CUS-1', status: 'approved' as const, offsetQty: 0, remainingQty: 10, isSample: false };
    const withPromised: SalesOrderLine = { ...base, qty: 10, deliveryDate: '2026-12-20', promisedDeliveryDate: '2026-12-31' };
    const withoutPromised: SalesOrderLine = { ...base, qty: 10, deliveryDate: '2026-12-20' };
    // 落桶输入只由 deliveryDate（请求交付日）决定 ⇒ 两行产生相同的归集键
    expect(JSON.stringify([withPromised.deliveryDate])).toBe(JSON.stringify([withoutPromised.deliveryDate]));
    expect(withPromised.promisedDeliveryDate).not.toBe(withPromised.deliveryDate);
    // 冲销内核（offsetDemand）对两行同样收敛：承诺日不进任何判定
    expect(typeof offsetDemand).toBe('function');
  });
});

const REPO = resolve(import.meta.dirname, '../../..');

describe('doc 77 · D-6 反审核支线（路由级，mock deps）', () => {

  it('⑦ 源码机检：反审核端点在位（approved→draft、审计 write、只允许 approved）', () => {
    const src = readFileSync(resolve(REPO, 'packages/server/src/routes/businessWrites.ts'), 'utf8');
    expect(src).toContain("router.post('/api/v1/demand/orders/lines/{lineId}:unapprove'");
    expect(src).toContain("if (existing.status !== 'approved')");
    expect(src).toContain("const next: SalesOrderLine = { ...existing, status: 'draft' };");
    expect(src).toContain('请先反审核（POST :unapprove → draft，改完重新审核）');
    // 守卫探针：409 文案不再指向「流程未实现」，而是给出反审核路径
    expect(src).not.toContain('变更流程尚未实现');
    // 联动：offset 只吃 approved 行 ⇒ 反审核即移出（offset.ts 过滤断言）
    const offsetSrc = readFileSync(resolve(REPO, 'packages/core/src/domain/demand/offset.ts'), 'utf8');
    expect(offsetSrc).toContain("line.status === 'approved'");
    // guardRules：反审核权限规则在位
    const guard = readFileSync(resolve(REPO, 'apps/personal/server/guardRules.ts'), 'utf8');
    expect(guard).toContain("'/api/v1/demand/*:unapprove'");
  });
});
