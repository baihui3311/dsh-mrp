/**
 * item 40 · 默认入口迁移机检（`/` = AI 原生新会话入口；`/agent/sessions/:id` 会话中）。
 *
 * 防的是：把默认 `/` 改回旧 `Navigate to="/runs"`、登录后仍回 `/runs`、或把业务屏/ MrpShell 装配弄丢。
 * 含反向探针：回退默认入口 / 登录回跳 → 判红。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AGENT_ENTRY_PATH,
  agentSessionIdFromPath,
  agentSessionPath,
  isAgentRoutePath,
} from '../src/agentRouting';

const REPO = resolve(import.meta.dirname, '../../..');
const APP_SRC = readFileSync(join(REPO, 'apps/preview/src/App.tsx'), 'utf8');

function stripComments(source: string): string {
  const out: string[] = [];
  let inBlock = false;
  for (const rawLine of source.split('\n')) {
    let line = rawLine;
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    if (/^\s*\/\*/.test(line)) {
      if (!line.includes('*/')) {
        inBlock = true;
        continue;
      }
      line = line.replace(/^\s*\/\*.*?\*\//, '');
    }
    line = line.replace(/\/\*[\s\S]*?\*\//g, '');
    if (/^\s*\/\//.test(line)) continue;
    const at = line.indexOf('//');
    if (at > 0 && line[at - 1] !== ':') line = line.slice(0, at);
    out.push(line);
  }
  return out.join('\n');
}

/**
 * 装配判据（doc 68 起）：助手页必须在**同一档 `MrpShell` 内**作为路由内容渲染，
 * 而不是「是助手路由就跳过壳」。抓手是壳区间内出现 AgentWorkspace + 两条路由，且不存在绕过三元。
 */
function agentEntryWired(src: string): boolean {
  const code = stripComments(src);
  if (!code.includes("import { AGENT_ENTRY_PATH, agentSessionIdFromPath, agentSessionPath } from './agentRouting'")) {
    return false;
  }
  // doc 71：时区全线化后装配层不再需要 `isAgentRoute` 标量（此前它只喂「绕过壳」的三元）。
  // 绕过的本质抓手改成：`<AgentWorkspace` 全文件**恰一次**、且在 `const agentElement = (` 定义体内；
  // 任何人把助手页渲染到壳区间外（三元 / early return / 条件渲染），这里都判红。
  if (!code.includes('const routeSessionId = agentSessionIdFromPath(location.pathname)')) return false;
  if (!code.includes('<AgentWorkspace')) return false;
  if (!code.includes('sessionId={routeSessionId}')) return false;
  if (!code.includes('onOpenSession={(sessionId) => navigate(agentSessionPath(sessionId))}')) return false;
  if (!code.includes('onNewSession={() => navigate(AGENT_ENTRY_PATH)}')) return false;
  // 默认 `/` 不再是旧的重定向
  if (code.includes('<Route path="/" element={<Navigate to="/runs" replace />} />')) return false;
  // 登录成功回默认新会话入口
  if (!code.includes('window.location.assign(\'/\')')) return false;
  if (code.includes("window.location.assign('/runs')")) return false;
  // 业务屏与 MrpShell 仍可达
  if (!code.includes('<MrpShell')) return false;
  // doc 68：助手页落在壳区间内，且没有「助手路由跳过壳」的绕过分支/退役壳接线
  const shellAt = code.indexOf('<MrpShell');
  const shellEnd = code.indexOf('</MrpShell>');
  if (shellAt < 0 || shellEnd < shellAt) return false;
  const region = code.slice(shellAt, shellEnd);
  // 装配形状：`agentElement`（内含 AgentWorkspace）在壳区间内被两条路由复用。
  // 不要求 JSX 内联在壳里——内联会把十来行 props 抄两遍，两份 props 漂移比「绕壳」更难发现。
  const agentDef = /const agentElement = \(([\s\S]*?)\n  \);/.exec(code);
  if (agentDef?.[1] === undefined) return false;
  if (!agentDef[1].includes('<AgentWorkspace')) return false;
  if ((code.match(/<AgentWorkspace/g) ?? []).length !== 1) return false;
  if ((region.match(/element=\{agentElement\}/g) ?? []).length < 2) return false;
  if (!region.includes('path="/agent/sessions/:sessionId"')) return false;
  if (!region.includes('path="/"')) return false;
  if (/isAgentRoute\s*\?[\s\S]{0,120}<AgentWorkspace/.test(code)) return false;
  if (code.includes('AgentShell')) return false;
  for (const route of ['/runs', '/runs/:runId/plans', '/master/materials', '/settings/organizations', '/settings/license']) {
    if (!code.includes(`path="${route}"`)) return false;
  }
  // 通配兜底回新会话入口
  if (!code.includes('<Route path="*" element={<Navigate to="/" replace />} />')) return false;
  return true;
}

describe('AI 原生入口路由纯函数', () => {
  it('默认 `/` 与 `/agent/sessions/:id` 走 Agent 会话壳；业务路径不走', () => {
    expect(AGENT_ENTRY_PATH).toBe('/');
    expect(isAgentRoutePath('/')).toBe(true);
    expect(isAgentRoutePath('/agent/sessions/AGSESS-1')).toBe(true);
    expect(isAgentRoutePath('/agent/sessions/AGSESS-1/')).toBe(true);
    expect(isAgentRoutePath('/agent/sessions/%E4%B8%AD%E6%96%87')).toBe(true);
    expect(isAgentRoutePath('/runs')).toBe(false);
    expect(isAgentRoutePath('/runs/current/plans')).toBe(false);
    expect(isAgentRoutePath('/master/materials')).toBe(false);
    expect(isAgentRoutePath('/settings/organizations')).toBe(false);
    expect(isAgentRoutePath('/agent/other')).toBe(false);
  });

  it('会话 id 解析与编码：非法编码 / 空 id 返回 null，不抛错', () => {
    expect(agentSessionIdFromPath('/agent/sessions/AGSESS-1')).toBe('AGSESS-1');
    expect(agentSessionIdFromPath('/agent/sessions/AGSESS%2F1')).toBe('AGSESS/1');
    expect(agentSessionIdFromPath('/agent/sessions/')).toBeNull();
    expect(agentSessionIdFromPath('/')).toBeNull();
    expect(agentSessionIdFromPath('/agent/sessions/%E0%A4%A')).toBeNull();
    expect(agentSessionPath('AGSESS/1')).toBe('/agent/sessions/AGSESS%2F1');
    expect(agentSessionIdFromPath(agentSessionPath('AGSESS-1'))).toBe('AGSESS-1');
  });
});

describe('装配机检：默认 `/` 改为 AI 原生新会话入口且业务屏保留 MrpShell（含反向探针）', () => {
  it('正向：isAgentRoutePath 装配 AgentWorkspace，登录回 `/`，旧业务路由全部保留', () => {
    expect(agentEntryWired(APP_SRC)).toBe(true);
  });

  it('反向探针①：把默认 `/` 回退成旧 `<Route path="/" element={<Navigate to="/runs" replace />} />` → 判红', () => {
    const regressed = APP_SRC.replace(
      'const routeSessionId = agentSessionIdFromPath(location.pathname);',
      'const routeSessionId = agentSessionIdFromPath(location.pathname);\n        // injected\n        const legacyDefault = <Route path="/" element={<Navigate to="/runs" replace />} />;',
    );
    expect(regressed).not.toBe(APP_SRC);
    expect(agentEntryWired(regressed)).toBe(false);
  });

  it('反向探针②：登录成功仍回 `/runs`（旧行为回退）→ 判红', () => {
    const regressed = APP_SRC.replace("window.location.assign('/')", "window.location.assign('/runs')");
    expect(regressed).not.toBe(APP_SRC);
    expect(agentEntryWired(regressed)).toBe(false);
  });

  it('反向探针③：抹掉 AgentWorkspace 装配 / 业务屏路由 → 判红', () => {
    // 在**去注释后的代码**上做替换：注释里提到同名 token 会让「替换第一处」打在注释上，探针就空转了
    const code = stripComments(APP_SRC);
    const noAgent = code.replace('<AgentWorkspace', '<div');
    expect(noAgent).not.toBe(code);
    expect(agentEntryWired(noAgent)).toBe(false);
    const noRuns = code.replace('path="/runs"', 'path="/runs-disabled"');
    expect(agentEntryWired(noRuns)).toBe(false);
  });

  it('反向探针④：把「助手路由跳过壳」的旧分支写回去（doc 68/71 退役形状）→ 判红', () => {
    // 绕过分支的现实写法必然再渲染一次 AgentWorkspace（壳区间外）⇒ 「恰一次」判据立即红
    const bypass = stripComments(APP_SRC).replace(
      '<MrpShell',
      '{isAgentRoutePath(location.pathname) ? <AgentWorkspace agentApi={agentApi} /> : null}\n    <MrpShell',
    );
    expect(bypass).not.toBe(APP_SRC);
    expect(agentEntryWired(bypass)).toBe(false);
  });

  it('反向探针⑤：把退役的 AgentShell 重新接进装配层 → 判红', () => {
    const rewired = `${stripComments(APP_SRC)}\nconst legacyShell = <AgentShell crumb="x" />;`;
    expect(agentEntryWired(rewired)).toBe(false);
  });
});
