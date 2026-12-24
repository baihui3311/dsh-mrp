/**
 * doc 50 · P1-3 —— what-if 试算面板（挂在 MRP-03 运算屏，PRD 5.6.6）。
 *
 * 三条设计约束：
 *  1. **对比表在详情面板里，不是页面主列表**：屏规格「列表最多 6 个数据列」管的是主列表；
 *     试算并排比有六类信息 × 两侧（量 / 需求日 / 最晚下单日 / 净需求 / 类型 / 行存在性），
 *     塞进主列表会破规格，放进详情面板则不受该上限约束（同 MRP-04 详情抽屉的先例）。
 *     这条口径在 doc 50 §3 登记，PRD 5.6.6 也写了一句。
 *  2. **缺侧不填 0**：`仅原运算有` / `仅试算产生` 的行，另一侧一律显示「—（无此行）」。
 *  3. **常驻边界句**：不保存、刷新即失、不能提交或确认——试算结果长得和真结果一样，
 *     不写清边界就一定有人拿它去接单。
 *  4. 触发按钮用**次级变体**：MRP-03 的唯一主操作是「重新运算」（会真改数据），
 *     试算不写数据、不能与它并列成两个主按钮（屏侧文案 lint 钉住「同屏仅一个 primary」）。
 */
import { useState } from 'react';
import { Button, Card, CardContent, CardHeader, NumberInput, Select, Switch, businessErrorMessage } from '@mrp/ui';
import type { RunTask, RunsApi, WhatIfResult } from '@mrp/api-client';
import {
  MISSING_SIDE_LABEL,
  PRESENCE_LABEL,
  WHAT_IFNoOverrideHint,
  WHAT_IF_PARAMETER_SPECS,
  WHAT_IF_PANEL_HINT,
  buildOverrides,
  formatSide,
  overrideChips,
  summarizeWhatIf,
  type OverrideDraft,
  type WhatIfCurrentParameters,
} from './whatIfModel';

export interface WhatIfPanelProps {
  readonly runsApi: RunsApi;
  /** 当前参数（回读值，字段名与服务端一致）；未取到时面板只给提示不给出可提交的表单 */
  readonly parameters: WhatIfCurrentParameters | null;
  /** 可作为基线的运算（调用方按「已完成」过滤后传入） */
  readonly baseRuns: readonly RunTask[];
  /** 组织内日历档案（工作日历覆盖项的下拉源） */
  readonly calendarOptions?: readonly { value: string; label: string }[];
  /** 无已完成运算时的说明（试算必须有基线） */
  readonly disabledReason?: string | null;
}

export function WhatIfPanel({
  runsApi,
  parameters,
  baseRuns,
  calendarOptions = [],
  disabledReason = null,
}: WhatIfPanelProps) {
  const [baseRunId, setBaseRunId] = useState('');
  const [draft, setDraft] = useState<OverrideDraft>({});
  const [result, setResult] = useState<WhatIfResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const overrides = buildOverrides(parameters, draft);
  const overrideCount = Object.keys(overrides).length;

  async function handleRun() {
    setBusy(true);
    setError(null);
    try {
      const next = await runsApi.whatIf({
        ...(baseRunId === '' ? {} : { baseRunId }),
        parameterOverrides: overrides,
      });
      setResult(next);
    } catch (caught) {
      setResult(null);
      setError(businessErrorMessage(caught, '试算未完成，请稍后重试；若持续失败请联系管理员。'));
    } finally {
      setBusy(false);
    }
  }

  function handleReset() {
    setDraft({});
    setResult(null);
    setError(null);
  }

  return (
    <Card>
      <CardHeader
        title="试算（不改任何数据）"
        description="改一组参数再算一遍，只看结果差在哪；不写入任何数据，也不能提交或确认。"
        action={
          <Button variant="secondary" size="sm" onClick={handleRun} disabled={busy || parameters === null || disabledReason !== null}>
            {busy ? '试算中' : '仅试算'}
          </Button>
        }
      />
      <CardContent>
        <p role="note" className="mrp-readonly-hint">
          {WHAT_IF_PANEL_HINT}
        </p>
        {disabledReason ? (
          <p role="alert" className="mrp-readonly-hint">
            {disabledReason}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="mrp-readonly-hint">
            {error}
          </p>
        ) : null}
        {parameters === null ? (
          <p className="mrp-readonly-hint">参数未就绪，暂时不能试算。</p>
        ) : (
          <div className="mrp-field-grid">
            <span className="mrp-field-grid__label">基线运算</span>
            <span className="mrp-field-grid__value">
              <Select
                aria-label="基线运算"
                value={baseRunId}
                onChange={(value) => setBaseRunId(value)}
                options={[
                  { value: '', label: '最近一轮已完成运算' },
                  ...baseRuns.map((run) => ({
                    value: run.runId,
                    label: `${run.snapshotDate} · ${run.parameterVersion}`,
                  })),
                ]}
              />
            </span>
            {WHAT_IF_PARAMETER_SPECS.map((spec) => (
              <ParameterRow
                key={spec.field}
                spec={spec}
                current={parameters[spec.field]}
                value={draft[spec.field]}
                calendarOptions={calendarOptions}
                onChange={(next) => setDraft({ ...draft, [spec.field]: next })}
              />
            ))}
          </div>
        )}
        <p className="mrp-readonly-hint">
          {overrideCount === 0 ? WHAT_IFNoOverrideHint : `已改 ${overrideCount} 项参数（只发送改过的项）。`}
        </p>
        <div className="mrp-field-grid">
          <span className="mrp-field-grid__label" />
          <span className="mrp-field-grid__value">
            <Button variant="ghost" size="sm" onClick={handleReset} disabled={busy}>
              清空改动
            </Button>
          </span>
        </div>
        {result ? <WhatIfResultView result={result} /> : null}
      </CardContent>
    </Card>
  );
}

function ParameterRow(props: {
  readonly spec: (typeof WHAT_IF_PARAMETER_SPECS)[number];
  readonly current: unknown;
  readonly value: string | number | boolean | undefined;
  readonly calendarOptions: readonly { value: string; label: string }[];
  readonly onChange: (next: string | number | boolean) => void;
}) {
  const { spec, current, value, calendarOptions, onChange } = props;
  const shown = value ?? current;
  return (
    <>
      <span className="mrp-field-grid__label">{spec.label}</span>
      <span className="mrp-field-grid__value">
        {spec.kind === 'select' ? (
          <Select
            aria-label={spec.label}
            value={String(shown ?? '')}
            onChange={(value) => onChange(value)}
            options={[...(spec.options ?? []), ...calendarOptions]}
          />
        ) : spec.kind === 'switch' ? (
          <Switch
            aria-label={spec.label}
            checked={shown === true}
            onChange={(event) => onChange(event.target.checked === true)}
          />
        ) : (
          <NumberInput
            aria-label={spec.label}
            value={typeof shown === 'number' ? shown : null}
            onValueChange={(next) => onChange(next ?? '')}
          />
        )}
        {current !== undefined && current !== null ? (
          <em className="mrp-topbar__sub-tag">当前 {formatSide(current)}</em>
        ) : null}
      </span>
    </>
  );
}

/** 对比结果视图（独立导出便于静态渲染验收；全部数字来自响应，这里不算任何东西） */
export function WhatIfResultView({ result }: { readonly result: WhatIfResult }) {
  const summary = summarizeWhatIf(result);
  const chips = overrideChips(result);
  return (
    <section className="mrp-whatif-result" aria-label="试算结果对比">
      <h4 className="mrp-field-grid__label">试算结果对比</h4>
      {!summary.consistent ? (
        <p role="alert" className="mrp-readonly-hint">
          {summary.inconsistentText}
        </p>
      ) : null}
      <p className="mrp-readonly-hint">
        {`原运算 ${result.comparison.planRowCount.original} 行 → 试算 ${result.comparison.planRowCount.replay} 行；` +
          `量变 ${summary.qtyChanged} 项、需求日变 ${summary.dateChanged} 项、最晚下单日变 ${summary.orderDateChanged} 项` +
          `（新增 ${summary.added} 行、消失 ${summary.removed} 行）。`}
      </p>
      {chips.length > 0 ? (
        <p className="mrp-readonly-hint">{`本次覆盖：${chips.join('；')}`}</p>
      ) : (
        <p className="mrp-readonly-hint">本次未覆盖任何参数。</p>
      )}
      <p className="mrp-readonly-hint">
        {`参数版本沿用 ${result.comparison.whatIfParameterVersion}（覆盖不落参数表，不生成新版本）。`}
      </p>
      <table className="mrp-table">
        <caption className="mrp-readonly-hint">逐物料并排比（缺侧显示「无此行」，不填 0）</caption>
        <thead>
          <tr>
            <th scope="col">物料</th>
            <th scope="col">行存在性</th>
            <th scope="col">建议量（原 → 试算）</th>
            <th scope="col">需求日（原 → 试算）</th>
            <th scope="col">最晚下单日（原 → 试算）</th>
            <th scope="col">净需求（原 → 试算）</th>
          </tr>
        </thead>
        <tbody>
          {result.comparison.rows.map((row) => {
            const qty = row.suggestedQty
              ? `${formatSide(row.suggestedQty.original)} → ${formatSide(row.suggestedQty.replay)}`
              : '—';
            const demand = row.demandDate
              ? `${formatSide(row.demandDate.original)} → ${formatSide(row.demandDate.replay)}`
              : '—';
            const order = row.latestOrderDate
              ? `${formatSide(row.latestOrderDate.original)} → ${formatSide(row.latestOrderDate.replay)}`
              : '—';
            return (
              <tr key={row.materialId}>
                <th scope="row">{`${row.materialCode} ${row.materialName}`}</th>
                <td>{PRESENCE_LABEL[row.presence]}</td>
                <td>{qty}</td>
                <td>{demand}</td>
                <td>{order}</td>
                <td>{`${formatSide(row.netRequirement.base)} → ${formatSide(row.netRequirement.whatIf)}`}</td>
              </tr>
            );
          })}
          {result.comparison.rows.length === 0 ? (
            <tr>
              <td colSpan={6}>
                {result.comparison.identical
                  ? `两侧结果逐值一致${rowNote(result)}。`
                  : `差异表为空但汇总为不一致${rowNote(result)}。`}
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
      {result.blockedWrites.length > 0 ? (
        <p role="note" className="mrp-readonly-hint">
          {`试算过程中被拦下的写入共 ${result.blockedWrites.length} 类，因此本次不产生任何数据（不占快照留存）。`}
        </p>
      ) : (
        <p role="alert" className="mrp-readonly-hint">
          本次未拦到任何写入操作，说明试算路径没有按预期执行，结果不可信。
        </p>
      )}
      {result.comparison.notes.map((note) => (
        <p key={note} className="mrp-readonly-hint">
          {note}
        </p>
      ))}
    </section>
  );
}

/** 一致时补一句它验的是什么（否则用户以为「没差异」=「参数没生效」） */
function rowNote(result: WhatIfResult): string {
  return result.overriddenParameters.length === 0
    ? `（基线 ${result.baseRun.runId}，同一套参数）`
    : `（覆盖 ${result.overriddenParameters.length} 项参数后仍无差异：这不代表参数没被读取，只是这次输入下没有体现）`;
}

export { MISSING_SIDE_LABEL };
