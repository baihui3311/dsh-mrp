/**
 * doc 57 · D-1（滚动线审计带出的共享接入层缺陷）—— **HTTP 响应体禁外泄 SQL / 表名 / 约束名**。
 *
 * 起因：接入层兜底分支写的是 `sendError(res, 500, 'INTERNAL', error.message)`。
 * 两版驱动的约束冲突文案**自带库结构**（SQLite 实测 `UNIQUE constraint failed: replay_task.replay_id`），
 * 于是任何一条没走 `DomainError` 的写冲突都把表名、列名画给客户端，还把 bug 伪装成用户可懂的错误。
 *
 * 本文件只管只有 HTTP 边界才证得到的四件事：
 *  ① 指纹集能认出**真库实测**的驱动文案（不是照抄想象中的字符串）；
 *  ② 兜底分支真的把命中文本换掉了（真请求，不看响应自述）；
 *  ③ 领域代码自己抛的诚实中文**不许被顺手吞掉**（否则排障更难）；
 *  ④ `DomainError` 这条正路一字未动（判重该 409 仍 409、原文仍原文）。
 * 另有源码机检 + 反向探针（撤掉闸门调用必须红）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { BUSINESS_MIGRATIONS, SqliteConnection, runMigrations } from '@mrp/data';
import { DomainError } from '@mrp/core';
import {
  HttpError,
  REDACTED_INTERNAL_MESSAGE,
  Router,
  createServer,
  isDriverErrorMessage,
  redactUnexpectedErrorMessage,
} from '../src/index';

const REPO = resolve(import.meta.dirname, '../../..');
const closers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const close of closers.splice(0)) await close();
});

/** 真库一条真实驱动错误（不手搓字符串：指纹集必须匹配现实，不是匹配我们的想象） */
function realDriverMessage(): string {
  const dir = mkdtempSync(join(tmpdir(), 'o8b-redact-'));
  closers.push(
    async () =>
      new Promise<void>((done) => {
        rmSync(dir, { recursive: true, force: true });
        done();
      }),
  );
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  let message = '';
  try {
    const insert = (no: string) =>
      connection.run(
        `INSERT INTO snapshot_header (snapshot_no, organization_id, snapshot_date, input_hash, created_at)
         VALUES (?, 'ORG-X', '2026-12-21', 'hash', '2026-12-21T00:00:00.000Z')`,
        [no],
      );
    insert('SNAP-DUP');
    insert('SNAP-DUP');
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  } finally {
    connection.close();
  }
  expect(message, '真库没抛约束文案 = 这条探针压根没触发到驱动').not.toBe('');
  return message;
}

const DRIVER_SAMPLE = realDriverMessage();

async function callBoom(handler: () => unknown) {
  const router = new Router();
  router.get('/boom', async () => handler());
  const server = createServer(router, {
    resolveSession: async () => ({ orgId: 'ORG-X', operator: 't', user: null }),
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  closers.push(
    async () =>
      new Promise<void>((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      }),
  );
  const res = await fetch(`${base}/boom`);
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) as { error: { code: string; message: string } } };
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('doc 57 · D-1 内部错误文本闸门', { timeout: 20_000 }, () => {
  it('① 指纹集认得真库实测的约束冲突文案（并认得常见的几族底层文本）', () => {
    expect(isDriverErrorMessage(DRIVER_SAMPLE)).toBe(true);
    for (const sample of [
      'UNIQUE constraint failed: replay_task.replay_id',
      // node:sqlite 实测形态（本文件 ① 顶部那条真库样本的原始串就是这个形状）
      'UNIQUE constraint failed: t.a',
      'ERR_SQLITE_ERROR: UNIQUE constraint failed: snapshot_header.snapshot_no',
      'FOREIGN KEY constraint failed',
      'no such table: plan_order',
      'table snapshot_header has no column named org_id',
      'SQLiteError: incomplete input',
      "Violation of UNIQUE KEY constraint 'UQ_plan_id'",
    ]) {
      expect(isDriverErrorMessage(sample), sample).toBe(true);
    }
    // 反空转：普通中文与英文业务文本不许被判成驱动文案（否则诚实错误全被吞）
    for (const sample of ['许可档案读取失败，请重试。', '快照号 SNAP-1 已存在；库存快照不可覆盖。', 'boom']) {
      expect(isDriverErrorMessage(sample), sample).toBe(false);
    }
  });

  it('② 兜底分支真把驱动文案换成固定文本：真 HTTP 请求体里零库结构信息', async () => {
    const out = await callBoom(() => {
      throw new Error(DRIVER_SAMPLE);
    });
    expect(out.status).toBe(500);
    expect(out.json.error.code).toBe('INTERNAL');
    expect(out.json.error.message).toBe(REDACTED_INTERNAL_MESSAGE);
    for (const needle of ['snapshot_header', 'UNIQUE constraint', 'SQLITE', 'snapshot_no', 'organization_id']) {
      expect(out.text, `响应体仍含 ${needle}`).not.toContain(needle);
    }
  });

  it('③ 非驱动文本原样透传（闸门只裁泄漏，不裁掉领域代码的诚实说明）', async () => {
    const out = await callBoom(() => {
      throw new Error('许可档案读取失败，请重试。');
    });
    expect(out.status).toBe(500);
    expect(out.json.error.message).toBe('许可档案读取失败，请重试。');
  });

  it('④ DomainError 这条正路未受影响（判重仍是 409 + 原文）', async () => {
    const out = await callBoom(() => {
      throw new DomainError('CONFLICT', '重放标识 RP-1 已登记过。', { replayId: 'RP-1' });
    });
    expect(out.status).toBe(409);
    expect(out.json.error.code).toBe('CONFLICT');
    expect(out.json.error.message).toBe('重放标识 RP-1 已登记过。');
    // 流式分支本来就有自己的固定文本（本批只补兜底那一处，两处判据不重复实现）
    const code = readFileSync(resolve(REPO, 'packages/server/src/http/router.ts'), 'utf8');
    expect(code).toContain("'服务内部错误，请稍后重试。'");
  });

  it('⑤ doc 61 必须修①：已定性对象转手包的驱动原文也进不了响应体（HttpError / DomainError 两条分支）', async () => {
    // 形状：别处写了 `new HttpError(500, 'X', err.message)` 把驱动文本包进已定性错误 —— 抛出者身份不是判据，文本才是
    const viaHttp = await callBoom(() => {
      throw new HttpError(500, 'BOOM_WRAPPED', DRIVER_SAMPLE);
    });
    expect(viaHttp.status).toBe(500);
    expect(viaHttp.json.error.code).toBe('BOOM_WRAPPED'); // 错误码一字不改（只是换文本）
    expect(viaHttp.json.error.message).toBe(REDACTED_INTERNAL_MESSAGE);
    expect(viaHttp.text).not.toContain('snapshot_header');
    const viaDomain = await callBoom(() => {
      throw new DomainError('CONFLICT', `写入冲突：${DRIVER_SAMPLE}`, { replayId: 'RP-9' });
    });
    expect(viaDomain.status).toBe(409);
    expect(viaDomain.json.error.code).toBe('CONFLICT');
    expect(viaDomain.json.error.message).toBe(REDACTED_INTERNAL_MESSAGE);
    expect(viaDomain.text).not.toContain('snapshot_header');
    // 反空转：已定性对象的正常中文不受影响（上面 ④ 已钉 DomainError 原文，这里钉 HttpError）
    const plain = await callBoom(() => {
      throw new HttpError(400, 'VALIDATION_FAILED', '缺少入参：runId。');
    });
    expect(plain.json.error.message).toBe('缺少入参：runId。');
  });

  it('⑥ 机检：兜底 catch 必须过闸门（撤掉即红），且判据只有一份实现', () => {
    const code = readFileSync(resolve(REPO, 'packages/server/src/http/router.ts'), 'utf8');
    // doc 91-② 判据下沉 core：router 兜底改走 core 的 redactInternalErrorFromCore（原文只进 stderr）
    expect(code).toContain("redactInternalErrorFromCore('http:INTERNAL', error instanceof Error ? error : new Error('服务内部错误。'))");
    // 反向探针形态：若有人退回裸传，上面那条红；这里再钉一次「裸传形态不存在」，
    // 防有人把闸门调用挪走却留个死代码
    expect(code).not.toMatch(/sendError\(res, 500, 'INTERNAL', error instanceof Error/);
    // 反空转：闸门不许退化成恒等（否则 ② 只是自我确认）
    expect(redactUnexpectedErrorMessage('UNIQUE constraint failed: replay_task.replay_id')).toBe(
      REDACTED_INTERNAL_MESSAGE,
    );
    expect(redactUnexpectedErrorMessage('业务侧说明')).toBe('业务侧说明');
  });
});
