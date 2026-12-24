/**
 * item 34：真实隔离 HTTP 验证（临时库 + `listen(0)`；不碰 5089/4318、不写 `.dev-data`）。
 *
 * 目的：把「服务端 GET /api/v1/runs 的排序语义」与「前端 `selectLatestCompletedRun` /
 * `resolveCurrentPlans`」放在同一条真实链路里对拍：
 *  - 真实 `RunTaskRepository.listByOrg` 按 `started_at DESC` 返回；
 *  - 列表里插入更晚的 failed / 运行中 / queued 任务后，前端仍选中「最新一次已完成运算」；
 *  - 查询串 `?tab=grid` 保留在重定向目标里。
 * 另以真实 HTTP 500 验证「其它接口错误如实呈现」（非 401；401 仍由 X-01 统一跳 /login）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BUSINESS_MIGRATIONS,
  SAMPLE_ORG_ID,
  SqliteConnection,
  createBusinessRepositories,
  runMigrations,
  seedSampleData,
  type BusinessRepositories,
} from '@mrp/data';
import { buildRouter, createServer } from '@mrp/server';
import { ApiError, createApiClient, createRunsApi } from '@mrp/api-client';
import { resolveCurrentPlans, selectLatestCompletedRun } from '../src/currentPlans';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Isolated {
  readonly base: string;
  close(): Promise<void>;
}

async function startIsolated(options?: {
  readonly listByOrg?: (orgId: string) => Promise<never[]>;
  readonly seed?: (repos: BusinessRepositories) => void;
}): Promise<Isolated> {
  const dir = mkdtempSync(join(tmpdir(), 'mrp-item34-current-plans-'));
  dirs.push(dir);
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  const repos = createBusinessRepositories(connection);
  options?.seed?.(repos);

  const runRepo = {
    listByOrg: options?.listByOrg ?? (async (orgId: string) => repos.runTask.listByOrg(orgId)),
  };
  const router = buildRouter({
    runRepo,
    ids: { next: (prefix?: string) => `${prefix ?? 'ID'}-test` },
    clock: { now: () => new Date() },
    orgTimeZone: 'Asia/Shanghai',
    hasher: { sha256Hex: (input: string) => input },
    accounts: {},
    sampleData: {},
    licenseStatus: async () => ({}),
  } as never);
  const server = createServer(router, {
    // 隔离实例只验证 GET /api/v1/runs 的读链路：固定返回示例组织，不接鉴权/许可中间件
    resolveSession: async () => ({ orgId: SAMPLE_ORG_ID, operator: 'isolated-test' }),
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    base,
    close: async () => {
      server.closeAllConnections?.();
      await Promise.race([
        new Promise<void>((r) => server.close(() => r())),
        new Promise<void>((r) => setTimeout(r, 2000)),
      ]);
      connection.close();
    },
  };
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('真实隔离 HTTP：GET /api/v1/runs 排序 + 当前运算解析', { timeout: 20_000 }, () => {
  it('更晚的 failed / 运行中 / queued 不抢「当前运算」；选最新已完成并保留 ?tab=grid', async () => {
    let sampleRunIds: string[] = [];
    const iso = await startIsolated({
      seed: (repos) => {
        const sampleRuns = repos.runTask.listByOrg(SAMPLE_ORG_ID);
        sampleRunIds = sampleRuns.map((r) => r.runId);
        const template = sampleRuns[0]!;
        const saveRun = (
          runId: string,
          stage: 'completed' | 'failed' | 'offset' | 'queued',
          startedAt: string,
        ) => {
          repos.runTask.save({
            runId,
            orgId: SAMPLE_ORG_ID,
            snapshotNo: template.snapshotNo,
            snapshotDate: template.snapshotDate,
            inputHash: template.inputHash,
            algorithmVersion: template.algorithmVersion,
            parameterVersion: template.parameterVersion,
            stage,
            progress: stage === 'completed' ? 100 : 30,
            errorMessage: stage === 'failed' ? '模拟失败' : null,
            inputContainsSampleData: true,
            startedAt,
            endedAt: stage === 'completed' || stage === 'failed' ? startedAt : null,
          });
        };
        saveRun('RUN-current-completed', 'completed', '2026-12-10T01:00:00.000Z');
        saveRun('RUN-current-running', 'offset', '2026-12-11T01:00:00.000Z');
        saveRun('RUN-current-failed', 'failed', '2026-12-12T01:00:00.000Z');
        saveRun('RUN-current-queued', 'queued', '2026-12-13T01:00:00.000Z');
      },
    });
    try {
      const runsApi = createRunsApi(createApiClient({ baseUrl: iso.base }));
      const runs = await runsApi.list(SAMPLE_ORG_ID);
      // 服务端实盘口径：started_at DESC
      expect(sampleRunIds.length).toBeGreaterThan(0);
      expect(runs.map((run) => run.runId)).toEqual([
        'RUN-current-queued',
        'RUN-current-failed',
        'RUN-current-running',
        'RUN-current-completed',
        ...sampleRunIds,
      ]);
      // 前端纯函数在同一份真实列表上选中最新已完成（忽略更晚的 queued/failed/running）
      expect(selectLatestCompletedRun(runs)?.runId).toBe('RUN-current-completed');
      expect(resolveCurrentPlans({ loading: false, runs }, '?tab=grid')).toEqual({
        kind: 'redirect',
        runId: 'RUN-current-completed',
        to: '/runs/RUN-current-completed/plans?tab=grid',
      });
    } finally {
      await iso.close();
    }
  }, 20000);

  it('真实 HTTP 500（非 401）→ 前端拿到 ApiError，解析为诚实错误态而非空态/假重定向', async () => {
    const iso = await startIsolated({
      listByOrg: async () => {
        throw new Error('模拟数据库故障');
      },
    });
    try {
      const runsApi = createRunsApi(createApiClient({ baseUrl: iso.base }));
      let caught: unknown = null;
      try {
        await runsApi.list(SAMPLE_ORG_ID);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ApiError);
      const apiError = caught as ApiError;
      expect(apiError.status).toBe(500);
      expect(apiError.code).toBe('INTERNAL');
      const resolution = resolveCurrentPlans({ loading: false, error: apiError, runs: null });
      expect(resolution.kind).toBe('error');
      if (resolution.kind === 'error') {
        expect(resolution.error.code).toBe('INTERNAL');
        expect(resolution.error.message).toContain('模拟数据库故障');
      }
    } finally {
      await iso.close();
    }
  }, 20000);
});
