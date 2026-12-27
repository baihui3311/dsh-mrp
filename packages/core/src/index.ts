export * from './shared/decimal';
export * from './shared/date';
export * from './domain/errors/codes';
export * from './domain/masterdata/types';
/* M1 · A-1 领域对象补齐：物料值对象 / BOM 版本选取与环检测 / 工作日历 */
export * from './domain/masterdata/material';
export * from './domain/masterdata/bom';
export * from './domain/masterdata/workCalendar';
/* doc 46 · O6a：示例父记录含真实子行时的 fail-closed 守卫（措辞与错误码唯一一份） */
export * from './domain/masterdata/sampleGuard';
export * from './domain/demand/types';
export * from './domain/demand/offset';
export * from './domain/engine/netRequirement';
export * from './domain/engine/lotSizing';
export * from './domain/engine/backwardSchedule';
export * from './domain/engine/explode';
// doc 33 · A-1：BOM 行级偏置期参与需求日推算（唯一一份实现）
export * from './domain/engine/bomOffset';
// 报告 33 · A-2：期间批量（7.4 第五条，默认关闭）
export * from './domain/engine/periodLotSizing';
// doc 39：期间批量的子件贡献回灌（二次展开求不动点）
export * from './domain/engine/periodFeedback';
export * from './domain/engine/kitting';
export * from './domain/engine/requirementGrid';
/* M1 · A-1 / A-2 / A-3 / B-8：计划订单状态机 / 运算参数 / 问题清单 / 多路径拆回 */
export * from './domain/plan/planOrderStatus';
export * from './domain/plan/runParameters';
export * from './domain/plan/issues';
/* doc 40 · A-3：例外码词汇表与计划员处置队列判定（PRD 5.7.5 / 5.7.6） */
export * from './domain/plan/exceptionCodes';
/* doc 41 · A-5：建议锁定与「上一次已完成运算」基准（三处调用共用一份选法） */
export * from './domain/plan/planLock';
export * from './domain/plan/priorRun';
export * from './domain/plan/explosionPaths';
/* docs/91 · M2 · A-6：计划下推（PRD 6.2 三条下推关系与数量控制） */
export * from './domain/plan/discharge';
/* item 46 · AI 原生 R1：Agent 会话 / 意图领域口径 */
export * from './domain/agent/types';
export * from './domain/agent/intent';
/* M3 · AI 建议规则引擎与 MCP 六工具领域口径（docs/96） */
export * from './domain/ai/suggestions';
export * from './domain/ai/attribution';
export * from './domain/mcp/tools';
/* M1 · A-1：供应批次值对象（`domain/supply/` 改造前是空目录） */
export * from './domain/supply/supplyBatch';
// doc 54 · O8a（PRD 5.5.1）：库存快照录入校验与取数选择
export * from './domain/supply/inventorySnapshot';
export * from './application/usecases/inventorySnapshotCapture';
export * from './application/usecases/snapshotRetention';
export * from './domain/setup/steps';
export * from './domain/setup/progress';
export * from './domain/licensing/ports';
export * from './application/ports/repositories';
export * from './application/usecases/runMrp';
/* doc 50 · P1-3（A-8）：已分配拆来源单据（只读摊分视图，摊不平的余额如实留白） */
export * from './domain/engine/allocationSources';
export * from './application/usecases/planAllocationSources';
// doc 53 · O7b：来源单号 + 逐单占用登记的唯一构造器（运算与重放共用）
export * from './application/usecases/demandWrites';
/* doc 50 · P1-3（A-9）：静态 BOM 反查（where-used，只读、不触发引擎） */
export * from './domain/engine/whereUsed';
/* doc 49 · P1-2（A-7）：可满足性视图（只读计算，措辞禁 ATP，裁决 C-5） */
export * from './domain/engine/availability';
export * from './application/usecases/planAvailability';
/* doc 48 · P1-1（A-6）：what-if 试算 —— 同一条内核路径 + 写闸门，零落库（裁决 C-3） */
export * from './application/usecases/runWhatIf';
/* docs/91 · M2 · A-4 / A-5 / A-6：计划订单生命周期编排（状态机落库 + 事务边界 + 下推与出向） */
export * from './application/usecases/planLifecycle';
/* docs/97 · M3：计划状态流转唯一实现（状态 + 版本 + 审计） */
export * from './application/usecases/planStatusChange';
/* M3 · AI 建议用例编排（docs/96） */
export * from './application/usecases/aiSuggestions';
export * from './domain/licensing/errors';
export * from './domain/licensing/jws';
/* 2026-12-17（item 36 · 候选 B）：key 本地格式/校验位判错（领域规则，由 screens 原样迁入） */
export * from './domain/licensing/keyFormat';
export * from './domain/licensing/publicKeys';
export * from './domain/licensing/releaseKeys';
export * from './domain/licensing/machineFingerprint';
export * from './domain/licensing/stateMachine';
export * from './domain/licensing/personalKeyVerifier';
export * from './domain/licensing/enterpriseLicenseVerifier';
export * from './application/ports/licensing';
export * from './application/guards/licensing';
export * from './domain/platform/roles';
export * from './domain/platform/timezone';
export * from './domain/errors/redact';
