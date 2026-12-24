/** 需求领域类型 —— PRD 8.4.5 / 8.4.6 / 8.4.7 / 8.4.8。 */

export type ForecastSource = 'erp' | 'excel';

export interface ForecastBatch {
  batchId: string;
  orgId: string;
  batchNo: string;
  source: ForecastSource;
  sourceBatch: string | null;
  importedAt: string;
  operator: string;
  isSample: boolean;
}

export interface ForecastLine {
  lineId: string;
  batchId: string;
  orgId: string;
  materialId: string;
  /** 周一起始，作为冲销周桶 */
  weekBucketStart: string;
  qty: number;
  offsetQty: number;
  remainingQty: number;
  isSample: boolean;
}

export type SalesOrderStatus = 'draft' | 'approved' | 'closed';

export interface SalesOrderLine {
  lineId: string;
  orgId: string;
  orderNo: string;
  lineNo: number;
  materialId: string;
  qty: number;
  /**
   * 请求交付日（doc 76 · D-3 双日期分离）：落预测周桶与进入运算输入的日期。
   * 语义在迁移 0026 与 PRD 5.4.2 钉死；承诺交付日见 {@link promisedDeliveryDate}。
   */
  deliveryDate: string;
  customerId: string;
  status: SalesOrderStatus;
  offsetQty: number;
  remainingQty: number;
  isSample: boolean;
  /* ── 迁移 0026 扩充列（全部可空；历史行保持 NULL，界面显示「未填」，运算不使用） ── */
  /** 承诺交付日：人工回复给客户的日期，仅记录展示（界面标「人工回复」），不参与运算 */
  readonly promisedDeliveryDate?: string | null;
  /** 订单日期（下单日） */
  readonly orderDate?: string | null;
  /** 销售单位（客户下单单位） */
  readonly salesUnit?: string | null;
  /** 基本单位（缺省带出物料档案基本单位） */
  readonly baseUnit?: string | null;
  /** 销售单位 → 基本单位换算率（>0；缺省 1 由 API 层带出物料档案缺省） */
  readonly conversionRate?: number | null;
  readonly customerPoNo?: string | null;
  /** 无税金额（只存录入值，不参与运算——N-8 边界见报告 69 §3.3） */
  readonly amountExclTax?: number | null;
  /** 税额（只存录入值） */
  readonly taxAmount?: number | null;
  /** 价税合计（只存录入值） */
  readonly amountInclTax?: number | null;
  readonly receiver?: string | null;
  readonly receiverAddress?: string | null;
  readonly receiverContact?: string | null;
  readonly receiverPhone?: string | null;
  readonly sourceType?: string | null;
  readonly sourceNo?: string | null;
  readonly contractNo?: string | null;
  readonly projectNo?: string | null;
  readonly salesDept?: string | null;
  readonly salesperson?: string | null;
  /** 优先级（不参与运算） */
  readonly priority?: string | null;
  /** 关闭原因（与 6.1 closed 语义配套，人工填写） */
  readonly closeReason?: string | null;
  readonly note?: string | null;
}

export interface OffsetDetail {
  detailId: string;
  runId: string;
  orderLineId: string;
  forecastLineId: string;
  qty: number;
  /** 先进先出序号 */
  sequence: number;
  offsetAt: string;
}
