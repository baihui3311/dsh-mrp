/**
 * 运算任务队列 —— PRD 2.6「数据库任务表加进程内工作器」。
 *
 * - 队列表就是 `run_task`：入队写 `stage = 'queued'`，工作器按 `started_at` 先进先出取。
 * - **同一组织同一时刻只允许一个运算在跑**（PRD 09 并发）：双重保证 ——
 *   ① 进程内 `busyOrgs` 集合；② 落库前再查一次 `run_task.findActive(orgId)`。
 * - 失败保留错误信息，可重试；重试产生新快照而不是覆盖原快照（PRD 5.1.8）。
 */
import type { SqliteConnection } from './connection';
import { createBusinessRepositories, type BusinessRepositories } from './repositories';
import type { RunTaskRecord } from './repositories/run';
import { UnitOfWork } from './unitOfWork';

export type RunTaskHandler = (task: RunTaskRecord, uow: UnitOfWork) => void | Promise<void>;

export interface RunTaskQueueOptions {
  readonly pollIntervalMs?: number;
  readonly now?: () => string;
}

export interface EnqueueRunInput {
  readonly runId: string;
  readonly orgId: string;
  readonly snapshotNo: string;
  readonly snapshotDate: string;
  readonly inputHash: string;
  readonly algorithmVersion: string;
  readonly parameterVersion: string;
  readonly inputContainsSampleData: boolean;
}

export class RunTaskQueue {
  private readonly repositories: BusinessRepositories;
  private readonly uow: UnitOfWork;
  private readonly busyOrgs = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly connection: SqliteConnection,
    private readonly handler: RunTaskHandler,
    private readonly options: RunTaskQueueOptions = {},
  ) {
    this.repositories = createBusinessRepositories(connection);
    this.uow = new UnitOfWork(connection, this.repositories);
  }

  private now(): string {
    return this.options.now?.() ?? new Date().toISOString();
  }

  /** 入队：写 `stage = 'queued'`，不覆盖任何已有运算结果 */
  enqueue(input: EnqueueRunInput): RunTaskRecord {
    const record: RunTaskRecord = {
      runId: input.runId,
      orgId: input.orgId,
      snapshotNo: input.snapshotNo,
      snapshotDate: input.snapshotDate,
      inputHash: input.inputHash,
      algorithmVersion: input.algorithmVersion,
      parameterVersion: input.parameterVersion,
      stage: 'queued',
      progress: 0,
      errorMessage: null,
      inputContainsSampleData: input.inputContainsSampleData,
      startedAt: this.now(),
      endedAt: null,
    };
    this.uow.run((repositories) => repositories.runTask.save(record));
    return record;
  }

  /** 可领取的任务：排队中，且所属组织当前没有在跑的运算 */
  claimable(): RunTaskRecord[] {
    const rows = this.connection.all<Record<string, unknown>>(
      `SELECT * FROM run_task WHERE stage = 'queued' ORDER BY started_at, run_id`,
    );
    const result: RunTaskRecord[] = [];
    const seenOrgs = new Set<string>();
    for (const row of rows) {
      const orgId = String(row.organization_id);
      if (seenOrgs.has(orgId)) continue;
      if (this.busyOrgs.has(orgId)) continue;
      if (this.repositories.runTask.findActive(orgId) !== undefined) continue;
      seenOrgs.add(orgId);
      const task = this.repositories.runTask.findById(String(row.run_id));
      if (task) result.push(task);
    }
    return result;
  }

  /** 处理一批（每个组织至多一个），返回本次实际执行的任务 */
  async processOnce(): Promise<RunTaskRecord[]> {
    if (this.running) return [];
    this.running = true;
    const executed: RunTaskRecord[] = [];
    try {
      for (const task of this.claimable()) {
        if (this.busyOrgs.has(task.orgId)) continue;
        this.busyOrgs.add(task.orgId);
        try {
          await this.execute(task);
          executed.push(task);
        } finally {
          this.busyOrgs.delete(task.orgId);
        }
      }
    } finally {
      this.running = false;
    }
    return executed;
  }

  private async execute(task: RunTaskRecord): Promise<void> {
    // 领取：排队 → 取快照（乐观锁，重复领取会因 stage 已变而失败）
    const claimed = this.uow.run((repositories) => {
      const current = repositories.runTask.findById(task.runId);
      if (!current || current.stage !== 'queued') return false;
      repositories.runTask.updateStage(task.runId, 'snapshot', 5);
      return true;
    });
    if (!claimed) return;

    try {
      await this.handler(task, this.uow);
      this.uow.run((repositories) => {
        repositories.runTask.updateStage(task.runId, 'completed', 100, this.now());
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.uow.run((repositories) => {
        repositories.runTask.fail(task.runId, message, this.now());
      });
      throw error;
    }
  }

  /** 启动进程内工作器 */
  start(): void {
    if (this.timer !== null) return;
    const interval = this.options.pollIntervalMs ?? 1000;
    this.timer = setInterval(() => {
      void this.processOnce().catch(() => {
        /* 失败已落到 run_task.error_message；工作器继续轮询 */
      });
    }, interval);
    // 不阻止进程退出
    const unref = (this.timer as { unref?: () => void }).unref;
    if (typeof unref === 'function') unref.call(this.timer);
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  get isRunning(): boolean {
    return this.timer !== null;
  }
}
