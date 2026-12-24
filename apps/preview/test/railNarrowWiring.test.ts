/**
 * doc 71 · rail 收窄批 + 时区全线化的**装配机检**（apps/preview 侧）。
 *
 * 防三件事：
 *  ① 用户裁决「默认收起 56px 图标 rail」被装配层用 `defaultRailExpanded` 静默改回展开
 *     （该 prop 是给「必须看到展开态 DOM」的测试与非浏览器宿主的初值覆盖，**生产装配层不得传**）；
 *  ② 时区顶栏位退回「仅助手路由」（doc 68 的过渡形态）——本轮裁决是**全线化**（S02 照搬），
 *     且值必须是既有单权威 `activeOrgTimeZone`（会话 timeZone → 组织 timezone 兜底），不新造状态；
 *  ③ 铃被擅自全局化（无跨会话待审批接口，硬上必造数 —— 团长裁：铃保持页级真实待审批数）。
 * 全部走源码机检（去注释后判定）+ 反向探针（变异后必须判红，不是恒真）。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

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

describe('doc 71 · rail 收窄 + 时区全线化的装配机检（含反向探针）', () => {
  it('① 装配层不传 defaultRailExpanded（默认收起不得被宿主悄悄改回展开）', () => {
    const code = stripComments(APP_SRC);
    expect(code, '装配层把 rail 默认展开覆盖掉了（用户裁决回退）').not.toContain('defaultRailExpanded');
    // 反向探针：注入该 prop → 判红
    const injected = `${code}\nconst reverted = <MrpShell defaultRailExpanded navItems={[]} session={null} verify={null} />;`;
    expect(stripComments(injected)).toContain('defaultRailExpanded');
  });

  it('② 时区位全线化：无条件传既有单权威 activeOrgTimeZone，不再挂助手路由条件', () => {
    const code = stripComments(APP_SRC);
    expect(code).toContain('timezoneLabel={activeOrgTimeZone}');
    // 反向探针①：退回「仅助手路由」的条件传值（doc 68 过渡形态）→ 判红
    const reverted = code.replace(
      'timezoneLabel={activeOrgTimeZone}',
      'timezoneLabel={isAgentRoute ? activeOrgTimeZone : null}',
    );
    expect(reverted).not.toBe(code);
    expect(stripComments(reverted)).not.toContain('timezoneLabel={activeOrgTimeZone}');
    // 反向探针②：整位撤掉 → 判红
    const removed = code.replace('timezoneLabel={activeOrgTimeZone}', '');
    expect(stripComments(removed)).not.toContain('timezoneLabel=');
    // 值的来源是既有单权威（会话/组织时区派生），不是新造的第二份状态
    expect(code).toContain(
      'const activeOrgTimeZone =\n    orgSession?.timeZone ?? orgRows.find((o) => o.organizationId === orgId)?.timezone ?? null;',
    );
  });

  it('③ 铃不全局化：装配层不得给壳传任何通知/铃 prop（页级真实待审批数留在助手页内）', () => {
    const code = stripComments(APP_SRC);
    expect(code).not.toMatch(/\bnotifications\s*[=:]/);
    expect(code).not.toMatch(/\bbell\b/i);
    // 反向探针：注入全局铃 prop → 判红（等接口批次真要上时，应连本条一起改，而不是绕过）
    const injected = code.replace('timezoneLabel={activeOrgTimeZone}', 'notifications={[]} timezoneLabel={activeOrgTimeZone}');
    expect(stripComments(injected)).toMatch(/\bnotifications\s*[=:]/);
  });
});
