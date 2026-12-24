/**
 * doc 50 · P1-3（A-9）—— 静态 BOM 反查面板（PRD 5.3.2 / 5.7.3 互指）。
 *
 * 判定全在领域纯函数 `@mrp/core` 的 `domain/engine/whereUsed.ts`，本组件只排版：
 *  - **生效引用与未生效引用分列**：未生效的那份不静默丢，但也不能与「在用」混在一列里
 *    （混列的后果是用户把历史版本也算进「停这颗料会影响几个成品」）；
 *  - **追到顶与触到深度上限要分清**：`reachedTop=false` 时明说「没追到顶」；
 *  - **环如实列出**，链路文本由领域层给（`cycleTexts`），屏侧不另拼一份。
 * 面板是只读的：不发写请求、不改 BOM。
 */
import { useState } from 'react';
import { Card, CardContent, CardHeader, Select, businessErrorMessage } from '@mrp/ui';
import type { BomWhereUsed, WhereUsedChainView, WhereUsedReferenceView } from '@mrp/api-client';

export interface WhereUsedPanelProps {
  /** 候选物料（屏上已加载的 BOM 相关物料清单） */
  readonly materials: readonly { value: string; label: string }[];
  /** 取数口（由屏容器注入，便于脱离 DOM 直测） */
  readonly load: (materialId: string, asOfDate?: string) => Promise<BomWhereUsed>;
  /** 生效基准日；留空即不按生效期过滤 */
  readonly asOfDate?: string;
}

export function WhereUsedPanel({ materials, load, asOfDate }: WhereUsedPanelProps) {
  const [materialId, setMaterialId] = useState('');
  const [data, setData] = useState<BomWhereUsed | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function handleLookup(id: string) {
    setMaterialId(id);
    setError(null);
    if (id === '') {
      setData(null);
      return;
    }
    setBusy(true);
    try {
      setData(await load(id, asOfDate));
    } catch (caught) {
      setData(null);
      setError(businessErrorMessage(caught, '反查未完成，请稍后重试；若持续失败请联系管理员。'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader
        title="被哪些父件使用（向上反查）"
        description="按 BOM 档案直接反查，不需要先跑一次运算；生效版本口径与运算一致。"
        action={
          <Select
            aria-label="反查物料"
            value={materialId}
            onChange={(value) => handleLookup(value)}
            options={[{ value: '', label: '选择物料' }, ...materials]}
          />
        }
      />
      <CardContent>
        {error ? (
          <p role="alert" className="mrp-readonly-hint">
            {error}
          </p>
        ) : null}
        {busy ? <p className="mrp-readonly-hint">正在反查…</p> : null}
        {!busy && materialId === '' ? (
          <p className="mrp-readonly-hint">选一颗物料即可看到它被哪些父件引用、一路追到哪些成品。</p>
        ) : null}
        {!busy && materialId !== '' && data ? <WhereUsedResultView data={data} materials={materials} /> : null}
      </CardContent>
    </Card>
  );
}

/** 结果视图（独立导出便于静态渲染验收） */
export function WhereUsedResultView({
  data,
  materials,
}: {
  readonly data: BomWhereUsed;
  readonly materials?: readonly { value: string; label: string }[];
}) {
  const label = (id: string) => materials?.find((item) => item.value === id)?.label ?? id;
  return (
    <section className="mrp-where-used" aria-label="向上反查结果">
      <p className="mrp-readonly-hint">{whereUsedSummary(data, label)}</p>
      {data.unused ? (
        <p role="note" className="mrp-readonly-hint">
          这颗物料没有被任何生效 BOM 行引用（可能是独立需求件，或引用它的版本当前未生效）。
        </p>
      ) : null}
      {data.references.length > 0 ? (
        <table className="mrp-table">
          <caption className="mrp-readonly-hint">直接父件（生效引用）</caption>
          <thead>
            <tr>
              <th scope="col">父件</th>
              <th scope="col">版本</th>
              <th scope="col">用量</th>
              <th scope="col">损耗率</th>
              <th scope="col">偏置期(天)</th>
              <th scope="col">生效起 / 止</th>
            </tr>
          </thead>
          <tbody>
            {data.references.map((row) => (
              <tr key={`${row.lineId}-${row.parentMaterialId}`}>
                <th scope="row">{label(row.parentMaterialId)}</th>
                <td>{row.versionNo}</td>
                <td>{row.usage}</td>
                <td>{row.scrapRate}</td>
                <td>{row.offsetDays}</td>
                <td>{`${row.effectiveFrom} / ${row.effectiveTo ?? '长期有效'}`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {data.chains.length > 0 ? (
        <ul className="mrp-readonly-hint">
          {data.chains.map((chain) => (
            <li key={chain.path.join('>')}>{chainText(chain, label)}</li>
          ))}
        </ul>
      ) : null}
      {data.inactiveReferences.length > 0 ? (
        <>
          <p className="mrp-readonly-hint">{`另有 ${data.inactiveReferences.length} 条引用不参与运算（版本未生效或档案断链）：`}</p>
          <ul className="mrp-readonly-hint">
            {data.inactiveReferences.map((row) => (
              <li key={`${row.lineId}-inactive`}>{referenceText(row, label)}</li>
            ))}
          </ul>
        </>
      ) : null}
      {data.cycleTexts.length > 0 ? (
        <p role="alert" className="mrp-readonly-hint">
          {`检测到循环引用，反查在这些链上终止：${data.cycleTexts.join('；')}`}
        </p>
      ) : null}
    </section>
  );
}

export function whereUsedSummary(
  data: BomWhereUsed,
  label: (id: string) => string = (id) => id,
): string {
  const base = `${label(data.materialId)}：${data.parentCount} 个直接父件、向上追出 ${data.chains.length} 条链`;
  const tail = data.asOfDate === null ? '（未按时点筛生效版本，全部版本都算候选）' : `（生效基准日 ${data.asOfDate}）`;
  return data.truncated ? `${base}${tail}；链深达上限已截断，未追到顶` : `${base}${tail}`;
}

export function chainText(
  chain: WhereUsedChainView,
  label: (id: string) => string = (id) => id,
): string {
  const nodes = chain.path.map(label).join(' ← ');
  const top = chain.reachedTop ? '已追到顶' : '未追到顶（达链深上限）';
  return `${nodes}｜级数 ${chain.depth}｜单件累计用量 ${chain.cumulativeUsage}｜${top}`;
}

export function referenceText(
  row: WhereUsedReferenceView,
  label: (id: string) => string = (id) => id,
): string {
  return `${label(row.parentMaterialId)} · 版本 ${row.versionNo} · 用量 ${row.usage}${
    row.reason ? `｜${row.reason}` : ''
  }`;
}
