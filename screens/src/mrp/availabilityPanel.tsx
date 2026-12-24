/**
 * 可满足性面板 —— PRD 5.7.3 追加段 / doc 49 · P1-2（A-7，裁决 C-5）。
 *
 * 单独成组件的原因与 `PlanSourceBreakdown` 同例：抽屉内容只在点开时才渲染，
 * 混在屏组件里就没法静态渲染验收；抽出来后可以逐状态钉住（有数 / 算不出 / 取数失败 / 未接入）。
 *
 * 三条硬约束：
 *  1. **措辞**：对外固定「可满足性」，不出现被禁缩写（全仓机检 `wordingGuard.test.ts`）；
 *  2. **不复算**：所有数字与日期都来自服务端，面板只做显示——屏侧一旦出现算式就有了第二套判定；
 *  3. **不给假数**：取数中 / 失败 / 无数据三种状态都**不渲染数字**，
 *     算不出承诺日时把服务端给的原因原样念出来（不写「未知」这种没用的话，也不自己补一个日期）。
 */
import type { PlanAllocationSources, PlanAvailability } from '@mrp/api-client';

export interface AvailabilityPanelProps {
  readonly data: PlanAvailability | null;
  readonly loading: boolean;
  /** 取数失败的消息（服务端错误体里的 message，原样显示） */
  readonly error: string | null;
  /** 客户端没有该取数口（旧版本）时的说明 */
  readonly unavailable?: boolean;
  /**
   * doc 50 · A-8：已分配拆来源单据（同一次打开详情时一并取，缺省不显示该节）。
   * 它是**按规则摊分**的结果，不是逐单记录的占用事实——面板必须把这句一起显示出来。
   */
  readonly allocation?: PlanAllocationSources | null;
  readonly allocationError?: string | null;
}

export function AvailabilityPanel({
  data,
  loading,
  error,
  unavailable = false,
  allocation = null,
  allocationError = null,
}: AvailabilityPanelProps) {
  return (
    <section className="mrp-availability" aria-label="可满足性">
      <h4 className="mrp-field-grid__label">可满足性（仅物料承诺，不含产能）</h4>
      {error ? (
        <p role="alert" className="mrp-readonly-hint">
          {`可满足性取数失败：${error}`}
        </p>
      ) : null}
      {unavailable ? <p className="mrp-readonly-hint">当前客户端未提供可满足性取数口。</p> : null}
      {data ? (
        <>
          <div className="mrp-field-grid">
            <span className="mrp-field-grid__label">可承诺量</span>
            <span className="mrp-field-grid__value">
              {`${data.availability.promisedQty} / 需求 ${data.plan.demandQty}`}
            </span>
            <span className="mrp-field-grid__label">最早可满足日</span>
            <span className="mrp-field-grid__value">
              {data.availability.earliestDate ?? '无法推算（见下方原因）'}
            </span>
            <span className="mrp-field-grid__label">齐套缺口</span>
            <span className="mrp-field-grid__value">{data.availability.shortage}</span>
            <span className="mrp-field-grid__label">供给合计</span>
            <span className="mrp-field-grid__value">{data.availability.supplyQty}</span>
            <span className="mrp-field-grid__label">今日已有</span>
            <span className="mrp-field-grid__value">{data.availability.basis.availableToday}</span>
            <span className="mrp-field-grid__label">推算日历</span>
            <span className="mrp-field-grid__value">{`${data.calendarId}｜今天 ${data.today}`}</span>
          </div>
          {data.availability.rolledFrom ? (
            <p className="mrp-readonly-hint">
              {`补齐日 ${data.availability.rolledFrom} 落在非工作日，已按组织工作日历顺延到 ${data.availability.earliestDate}。`}
            </p>
          ) : null}
          {data.availability.lateWorkingDays > 0 ? (
            <p className="mrp-readonly-hint">
              {`最早可满足日晚于需求日 ${data.availability.lateWorkingDays} 个工作日——接单前先与客户确认交期。`}
            </p>
          ) : null}
          {data.availability.basis.unmetReason ? (
            <p role="alert" className="mrp-readonly-hint">
              {data.availability.basis.unmetReason}
            </p>
          ) : null}
          {data.availability.basis.arrivals.length > 0 ? (
            <p className="mrp-readonly-hint">
              {`参与补齐日推算的批次：${data.availability.basis.arrivals
                .map((item) => `${item.batchNo}（${item.qty}，到货 ${item.expectedDate ?? '未知'}）`)
                .join('；')}`}
            </p>
          ) : null}
          {data.availability.basis.unknownDateQty > 0 ? (
            <p className="mrp-readonly-hint">
              {`另有 ${data.availability.basis.unknownDateQty} 的供给没有预计到货日，只计入数量、不参与日期推算。`}
            </p>
          ) : null}
          <p role="note" className="mrp-readonly-hint">
            {data.scopeNote}
          </p>
          {data.availability.notes.map((note) => (
            <p key={note} className="mrp-readonly-hint">
              {note}
            </p>
          ))}
          {data.basedOnRun.stage !== 'completed' ? (
            <p role="alert" className="mrp-readonly-hint">
              {`本行所属运算 ${data.basedOnRun.runId} 当前阶段是「${data.basedOnRun.stage}」，结果可能不完整，承诺前请等运算跑完。`}
            </p>
          ) : null}
        </>
      ) : loading && !error && !unavailable ? (
        <p className="mrp-readonly-hint">正在按当前供应与已确认计划推算可满足性…</p>
      ) : null}
      {allocation ? (
        <div className="mrp-allocation-sources">
          <h5 className="mrp-field-grid__label">{allocationOriginCopy(allocation.allocation.origin).heading}</h5>
          <p className="mrp-readonly-hint">
            {`已分配 ${allocation.allocation.allocated}：${allocationOriginCopy(allocation.allocation.origin).summarizeVerb} ` +
              `${allocation.allocation.rows.length} 张需求单据共 ${allocation.allocation.recordedQty}` +
              `，未记录到单据粒度 ${allocation.allocation.unrecordedQty}。`}
          </p>
          {allocation.allocation.overRegistered ? (
            <p role="alert" className="mrp-readonly-hint">
              登记的占用合计已超过这颗料的已分配量，两侧口径不一致：本节数字不可用于决定，请重新运算一次再核对。
            </p>
          ) : null}
          {!allocation.allocation.balanced && !allocation.allocation.overRegistered ? (
            <p role="alert" className="mrp-readonly-hint">
              拆分的合计与已分配量对不上，本节数字不可用于决定。
            </p>
          ) : null}
          {allocation.allocation.noDocumentEvidence ? (
            <p role="alert" className="mrp-readonly-hint">
              这次的计划来源没有带出单据号，拆不到具体单据：已分配量全部列在「未记录到单据粒度」里。
              这不代表没有占用，而是系统没有记到单据级，请先补录来源单据号。
            </p>
          ) : null}
          {allocation.allocation.rows.length > 0 ? (
            <ul className="mrp-readonly-hint">
              {allocation.allocation.rows.map((row) => (
                <li key={`${row.docNo}-${row.lineNo ?? ''}-${row.docType}`}>
                  {`${allocationDocLabel(row.docType)} ${row.docNo}${row.lineNo ? ` 第 ${row.lineNo} 行` : ''}：占 ${row.occupiedQty}（需求日 ${row.needDate ?? '未记录'}）｜${row.basis}`}
                </li>
              ))}
            </ul>
          ) : null}
          <p role="note" className="mrp-readonly-hint">
            {allocationOriginCopy(allocation.allocation.origin).note}
          </p>
        </div>
      ) : allocationError ? (
        <p role="alert" className="mrp-readonly-hint">
          {`已分配来源取数失败：${allocationError}`}
        </p>
      ) : null}
    </section>
  );
}

/** 单据类型中文（可见文案禁技术词，这里给业务读法） */
export function allocationDocLabel(docType: string): string {
  if (docType === 'sales-order') return '销售订单';
  if (docType === 'forecast') return '预测批次';
  return '需求单据';
}

/**
 * 三种来源的界面文案（doc 53 · O7b）。
 *
 * 为什么由屏侧写这三句而不由服务端发整句：判定（登记 / 摊分 / 无证据）在服务端唯一一份，
 * 但「怎么向计划员解释这一节的来历」是界面职责；屏测 `availabilityPanel.test.ts` 钉住三种形状
 * 各自的标题与说明句必须不同 —— 混用同一句就是把当场摊分冒充成登记结果，那是谎报。
 */
export function allocationOriginCopy(origin?: 'registered' | 'apportioned' | 'none'): {
  heading: string;
  summarizeVerb: string;
  note: string;
} {
  if (origin === 'registered') {
    return {
      heading: '已分配拆来源（这一轮运算登记）',
      summarizeVerb: '按这一轮登记落到',
      note:
        '这些占用是这一轮运算在分配生效时登记下来的，每行都带可复算依据；它仍是系统按分配规则登记的结果，' +
        '不等于上游系统逐单登记的占用事实。',
    };
  }
  if (origin === 'none') {
    return {
      heading: '已分配拆来源（无单据证据）',
      summarizeVerb: '拆到',
      note:
        '这一轮的分配没有留下可拆的单据信息，已分配量只能整笔列在「未记录到单据粒度」里；' +
        '本节不猜单据、也不凑数。',
    };
  }
  return {
    heading: '已分配拆来源（规则摊分，无真实登记）',
    summarizeVerb: '按规则摊到',
    note:
      '这一轮没有占用登记记录（更早版本跑的运算不留这条账），本节是当场按「需求日最早优先、同日按单号与行号」' +
      '摊分的结果，不是逐单登记的占用事实；重新运算一次即可得到登记版。',
  };
}
