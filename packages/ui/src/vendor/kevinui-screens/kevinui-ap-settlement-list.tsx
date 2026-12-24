import { DataTable, type DataColumn, type DataRow } from "./data-table";
import { KevinuiScreenShell } from "./kevinui-screen-shell";

const columns: DataColumn[] = [
  { key: "settlement_no", label: "结算单号" },
  { key: "supplier", label: "供应商" },
  { key: "purchase_order", label: "关联采购单" },
  { key: "payable", label: "应付金额" },
  { key: "paid", label: "已付金额" },
  { key: "unpaid", label: "未付金额" },
  { key: "due_date", label: "账期到期日" },
  { key: "status", label: "结算状态" },
  { key: "approval", label: "审批状态" },
  { key: "actions", label: "可执行操作" },
];

const rows: DataRow[] = [
  {
    id: "结算单-二〇二五-〇一",
    settlement_no: "结算单-二〇二五-〇一",
    supplier: "华东精密制造有限公司",
    purchase_order: "采购单-二〇二五-〇一八六",
    payable: "¥ 128,600.00",
    paid: "¥ 0.00",
    unpaid: "¥ 128,600.00",
    due_date: "2025-03-18",
    status: "待付",
    approval: "待审批",
    actions: "登记付款 · 核销",
  },
  {
    id: "结算单-二〇二五-〇二",
    settlement_no: "结算单-二〇二五-〇二",
    supplier: "江南电子材料有限公司",
    purchase_order: "采购单-二〇二五-〇二〇三",
    payable: "¥ 76,240.00",
    paid: "¥ 30,000.00",
    unpaid: "¥ 46,240.00",
    due_date: "2025-03-25",
    status: "部分付款",
    approval: "审批通过",
    actions: "登记付款 · 核销",
  },
  {
    id: "结算单-二〇二五-〇三",
    settlement_no: "结算单-二〇二五-〇三",
    supplier: "北方工业设备有限公司",
    purchase_order: "采购单-二〇二五-〇二一八",
    payable: "¥ 245,800.00",
    paid: "¥ 245,800.00",
    unpaid: "¥ 0.00",
    due_date: "2025-03-12",
    status: "已结清",
    approval: "审批通过",
    actions: "登记付款 · 核销",
  },
  {
    id: "结算单-二〇二五-〇四",
    settlement_no: "结算单-二〇二五-〇四",
    supplier: "南方包装科技有限公司",
    purchase_order: "采购单-二〇二五-〇二二七",
    payable: "¥ 58,900.00",
    paid: "¥ 0.00",
    unpaid: "¥ 58,900.00",
    due_date: "2025-03-08",
    status: "逾期",
    approval: "待审批",
    actions: "登记付款 · 核销",
  },
  {
    id: "结算单-二〇二五-〇五",
    settlement_no: "结算单-二〇二五-〇五",
    supplier: "西南物流服务有限公司",
    purchase_order: "采购单-二〇二五-〇二三一",
    payable: "¥ 39,680.00",
    paid: "¥ 19,840.00",
    unpaid: "¥ 19,840.00",
    due_date: "2025-04-02",
    status: "部分付款",
    approval: "审批通过",
    actions: "登记付款 · 核销",
  },
  {
    id: "结算单-二〇二五-〇六",
    settlement_no: "结算单-二〇二五-〇六",
    supplier: "海城化工原料有限公司",
    purchase_order: "采购单-二〇二五-〇二三九",
    payable: "¥ 182,350.00",
    paid: "¥ 0.00",
    unpaid: "¥ 182,350.00",
    due_date: "2025-04-10",
    status: "待付",
    approval: "待审批",
    actions: "登记付款 · 核销",
  },
  {
    id: "结算单-二〇二五-〇七",
    settlement_no: "结算单-二〇二五-〇七",
    supplier: "中原能源设备有限公司",
    purchase_order: "采购单-二〇二五-〇二四六",
    payable: "¥ 96,500.00",
    paid: "¥ 96,500.00",
    unpaid: "¥ 0.00",
    due_date: "2025-04-15",
    status: "已结清",
    approval: "审批通过",
    actions: "登记付款 · 核销",
  },
  {
    id: "结算单-二〇二五-〇八",
    settlement_no: "结算单-二〇二五-〇八",
    supplier: "远航办公用品有限公司",
    purchase_order: "采购单-二〇二五-〇二五二",
    payable: "¥ 24,760.00",
    paid: "¥ 0.00",
    unpaid: "¥ 24,760.00",
    due_date: "2025-03-30",
    status: "逾期",
    approval: "待审批",
    actions: "登记付款 · 核销",
  },
  {
    id: "结算单-二〇二五-〇九",
    settlement_no: "结算单-二〇二五-〇九",
    supplier: "星港信息科技有限公司",
    purchase_order: "采购单-二〇二五-〇二六〇",
    payable: "¥ 63,450.00",
    paid: "¥ 31,725.00",
    unpaid: "¥ 31,725.00",
    due_date: "2025-04-20",
    status: "部分付款",
    approval: "审批通过",
    actions: "登记付款 · 核销",
  },
  {
    id: "结算单-二〇二五-一〇",
    settlement_no: "结算单-二〇二五-一〇",
    supplier: "锦程商业服务有限公司",
    purchase_order: "采购单-二〇二五-〇二六八",
    payable: "¥ 47,920.00",
    paid: "¥ 47,920.00",
    unpaid: "¥ 0.00",
    due_date: "2025-04-25",
    status: "已结清",
    approval: "审批通过",
    actions: "登记付款 · 核销",
  },
];

const STYLE = `
.screen {
  min-height: 100%;
  padding: var(--aui-space-6, 24px);
  color: var(--oui-text-primary, #172033);
  background: var(--oui-bg-page, #f6f8fb);
}

.hero {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--oui-space-5, 20px);
  margin-bottom: var(--oui-space-5, 20px);
}

.heroCopy {
  min-width: 0;
}

.eyebrow {
  margin: 0 0 var(--oui-space-2, 8px);
  color: var(--oui-accent, #315efb);
  font-size: var(--oui-font-size-xs, 12px);
  font-weight: 700;
  letter-spacing: 0.12em;
}

.title {
  margin: 0;
  color: var(--oui-text-primary, #172033);
  font-size: var(--oui-font-size-2xl, 28px);
  line-height: 1.25;
}

.subtitle {
  max-width: 720px;
  margin: var(--oui-space-2, 8px) 0 0;
  color: var(--oui-text-secondary, #667085);
  font-size: var(--oui-font-size-sm, 14px);
  line-height: 1.7;
}

.actionGroup {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--oui-space-2, 8px);
}

.actionButton {
  min-height: 38px;
  padding: 0 var(--oui-space-4, 16px);
  border: 1px solid var(--oui-border-strong, #cbd5e1);
  border-radius: var(--oui-radius-md, 10px);
  color: var(--oui-text-primary, #172033);
  background: var(--oui-bg-surface, #ffffff);
  font: inherit;
  font-size: var(--oui-font-size-sm, 14px);
  font-weight: 600;
  cursor: pointer;
  transition: transform 160ms ease, border-color 160ms ease, box-shadow 160ms ease;
}

.actionButton:hover {
  border-color: var(--oui-accent, #315efb);
  box-shadow: var(--oui-shadow-sm, 0 4px 12px rgba(49, 94, 251, 0.12));
  transform: translateY(-1px);
}

.actionPrimary {
  border-color: var(--oui-accent, #315efb);
  color: var(--oui-accent-contrast, #ffffff);
  background: var(--oui-accent, #315efb);
}

.actionSecondary {
  color: var(--oui-accent, #315efb);
  background: var(--oui-accent-soft, #eef2ff);
}

.metrics {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--oui-space-3, 12px);
  margin-bottom: var(--oui-space-5, 20px);
}

.metricCard {
  padding: var(--oui-space-4, 16px);
  border: 1px solid var(--oui-border, #e5eaf1);
  border-radius: var(--oui-radius-lg, 14px);
  background: var(--oui-bg-surface, #ffffff);
  box-shadow: var(--oui-shadow-xs, 0 1px 3px rgba(16, 24, 40, 0.05));
}

.metricLabel {
  color: var(--oui-text-secondary, #667085);
  font-size: var(--oui-font-size-sm, 14px);
}

.metricValue {
  margin-top: var(--oui-space-2, 8px);
  color: var(--oui-text-primary, #172033);
  font-size: var(--oui-font-size-2xl, 28px);
  font-weight: 750;
  line-height: 1.1;
}

.metricNote {
  margin-top: var(--oui-space-2, 8px);
  color: var(--oui-text-tertiary, #98a2b3);
  font-size: var(--oui-font-size-xs, 12px);
}

.contentCard {
  overflow: hidden;
  border: 1px solid var(--oui-border, #e5eaf1);
  border-radius: var(--oui-radius-lg, 14px);
  background: var(--oui-bg-surface, #ffffff);
  box-shadow: var(--oui-shadow-xs, 0 1px 3px rgba(16, 24, 40, 0.05));
}

.cardHeader {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--oui-space-4, 16px);
  padding: var(--oui-space-4, 16px) var(--oui-space-5, 20px);
  border-bottom: 1px solid var(--oui-border, #e5eaf1);
}

.cardHeading {
  margin: 0;
  color: var(--oui-text-primary, #172033);
  font-size: var(--oui-font-size-lg, 18px);
}

.cardDescription {
  margin: var(--oui-space-1, 4px) 0 0;
  color: var(--oui-text-secondary, #667085);
  font-size: var(--oui-font-size-xs, 12px);
}

.legend {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--oui-space-3, 12px);
}

.legendItem {
  display: inline-flex;
  align-items: center;
  gap: var(--oui-space-1, 4px);
  color: var(--oui-text-secondary, #667085);
  font-size: var(--oui-font-size-xs, 12px);
}

.legendDot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--oui-info, #2f80ed);
}

.legendPartial {
  background: var(--oui-warning, #f59e0b);
}

.legendSettled {
  background: var(--oui-success, #16a34a);
}

.legendOverdue {
  background: var(--oui-danger, #dc2626);
}

.tableFrame {
  width: 100%;
  overflow-x: auto;
}

.tableHint {
  margin: 0;
  padding: var(--oui-space-3, 12px) var(--oui-space-5, 20px);
  color: var(--oui-text-tertiary, #98a2b3);
  background: var(--oui-bg-subtle, #f8fafc);
  font-size: var(--oui-font-size-xs, 12px);
}

.foot {
  padding: var(--oui-space-3, 12px) var(--oui-space-5, 20px);
  border-top: 1px solid var(--oui-border, #e5eaf1);
}

.footText {
  margin: 0;
  color: var(--oui-text-tertiary, #98a2b3);
  font-size: var(--oui-font-size-xs, 12px);
}

:where(.dark, [data-theme="dark"]) .screen {
  color: var(--oui-text-primary, #e5eaf1);
  background: var(--oui-bg-page, #111827);
}

:where(.dark, [data-theme="dark"]) .title,
:where(.dark, [data-theme="dark"]) .metricValue,
:where(.dark, [data-theme="dark"]) .cardHeading,
:where(.dark, [data-theme="dark"]) .actionButton {
  color: var(--oui-text-primary, #e5eaf1);
}

:where(.dark, [data-theme="dark"]) .metricCard,
:where(.dark, [data-theme="dark"]) .contentCard {
  border-color: var(--oui-border, #334155);
  background: var(--oui-bg-surface, #1f2937);
}

@media (max-width: 960px) {
  .metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .hero {
    flex-direction: column;
  }

  .actionGroup {
    justify-content: flex-start;
  }
}

@media (max-width: 560px) {
  .screen {
    padding: var(--oui-space-4, 16px);
  }

  .metrics {
    grid-template-columns: 1fr;
  }

  .cardHeader {
    flex-direction: column;
  }

  .legend {
    justify-content: flex-start;
  }
}

@media (prefers-reduced-motion: reduce) {
  .actionButton {
    transition: none;
  }

  .actionButton:hover {
    transform: none;
  }
}
`;

export function KevinuiApSettlementList() {
  return (
    <KevinuiScreenShell title="应付结算维护列表">
      <style href="kevinui-ap-settlement-list" precedence="default">{STYLE}</style>
      <main className="screen">
        <section className="hero" aria-labelledby="settlement-list-title">
          <div className="heroCopy">
            <p className="eyebrow">应付管理 · 结算中心</p>
            <h1 id="settlement-list-title" className="title">应付结算维护列表</h1>
            <p className="subtitle">统一维护供应商结算记录、付款进度与审批状态，支持登记付款、核销及清单导出。</p>
          </div>
          <div className="actionGroup" aria-label="结算操作">
            <button className="actionButton actionPrimary" type="button">登记付款</button>
            <button className="actionButton actionSecondary" type="button">核销</button>
            <button className="actionButton" type="button">导出</button>
          </div>
        </section>

        <section className="metrics" aria-label="结算概览">
          <article className="metricCard">
            <div className="metricLabel">结算单总数</div>
            <div className="metricValue">10</div>
            <div className="metricNote">当前维护的结算记录</div>
          </article>
          <article className="metricCard">
            <div className="metricLabel">应付总额</div>
            <div className="metricValue">¥ 963,200</div>
            <div className="metricNote">含全部供应商应付款项</div>
          </article>
          <article className="metricCard">
            <div className="metricLabel">未付金额</div>
            <div className="metricValue">¥ 490,825</div>
            <div className="metricNote">请优先处理逾期结算单</div>
          </article>
          <article className="metricCard">
            <div className="metricLabel">待审批</div>
            <div className="metricValue">4</div>
            <div className="metricNote">审批完成后可继续核销</div>
          </article>
        </section>

        <section className="contentCard" aria-labelledby="settlement-table-title">
          <header className="cardHeader">
            <div>
              <h2 id="settlement-table-title" className="cardHeading">结算记录</h2>
              <p className="cardDescription">共 10 条记录，金额单位为人民币元</p>
            </div>
            <div className="legend" aria-label="状态图例">
              <span className="legendItem"><span className="legendDot"></span>待付</span>
              <span className="legendItem"><span className="legendDot legendPartial"></span>部分付款</span>
              <span className="legendItem"><span className="legendDot legendSettled"></span>已结清</span>
              <span className="legendItem"><span className="legendDot legendOverdue"></span>逾期</span>
            </div>
          </header>
          <div className="tableFrame">
            <DataTable title="结算记录" columns={columns} rows={rows} />
          </div>
          <p className="tableHint">提示：登记付款后将更新已付金额与未付金额，核销操作需先完成审批。</p>
          <footer className="foot">
            <p className="footText">数据更新时间：2025-03-18 09:30</p>
          </footer>
        </section>
      </main>
    </KevinuiScreenShell>
  );
}
