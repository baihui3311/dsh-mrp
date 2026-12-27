/**
 * doc 61 · 评审 58 必须修① 的第 3 项 —— **机检从「闸 router 兜底」升级为「闸所有 message 进响应体 / 可回读字段的路径」**。
 *
 * ## 为什么旧机检不够
 * `internalErrorRedaction.test.ts` ⑤ 只钉了 `router.ts` 兜底那一行。但把错误文本交给客户端的通道不止一条：
 *  ① 响应体：`new HttpError(status, code, <文本>)` / `sendError(res, …, <文本>)`；
 *  ② **可回读字段**（落库即等于响应，router 兜底管不到）：`mcp_call_log.error_message`、
 *     `erp_sync_failure.error_message`、`webhook_outbox.last_error_message` / `delivery_log.error_message`、
 *     `agent_approval.error_message` / `agent_tool_call.error_message`、
 *     `license_state_event.reason_message` 与 `license.revoke_reason`。
 * 所以本文件做的是「扫描面 + 判定 + 白名单」，不是再钉一行字符串。
 *
 * ## 判定口径
 *  - `redacted`：表达式（或可回溯到的局部变量初值）过了 `redactUnexpectedErrorMessage` / `redactInternalError`；
 *  - `fixed`：服务端固定文本，或只插值标识/数字（`${toolName}`、`${String(res.status)}`）；
 *  - `param`：裸标识符在本文件里回溯不到初值（多为函数形参）⇒ **必须逐条白名单**；
 *  - `leak`：表达式（含模板串插值、三元分支）引用了错误对象文本且没过闸门。
 * `leak` / `param` 都要在白名单里有理由；白名单条目若不再命中任何站点也判红（防白名单腐烂）。
 *
 * ## 反向探针（必须红）
 * `classify()` 是纯函数，本文件用合成源码钉住「新增泄漏路径必红」：裸 `error.message` 入 HttpError /
 * 入 `errorMessage:` 字段 / 入 `sendError(...)` / 嵌进模板串 / 经 `const detail` 同源转发，
 * 每一类都配一个「同形但过了闸门」的对照样本判绿 —— 否则判红只是恒真。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const MRP_ROOT = resolve(import.meta.dirname, '../../..');

type Line = 'mrp'; // doc 86/91-② · 子集：rolling 扫描面剔除
export type Verdict = 'redacted' | 'fixed' | 'param' | 'leak';

interface ScanTarget {
  readonly line: Line;
  readonly root: string;
}

const SCAN_TARGETS: readonly ScanTarget[] = [
  // doc 86/91-② · staging 子集相对根（rolling 不在子集剔；core 纳入扫描面）
  { line: 'mrp', root: 'packages/server/src' },
  { line: 'mrp', root: 'apps/personal/server' },
  { line: 'mrp', root: 'packages/core/src/application' },
  { line: 'mrp', root: 'packages/core/src/domain/errors' },
];

function listSources(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = `${dir}/${entry}`;
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith('.ts')) out.push(full);
    }
  };
  walk(resolve(MRP_ROOT, root));
  return out.sort();
}

/**
 * 掩掉注释（保留换行与行号），并正确跳过字符串 / 模板串 / 正则字面量。
 * 不识别正则字面量的后果：`/\bnear "[^"]*"/` 会让后续整段文本被当成「串内」，
 * 于是**真站点被静默吞掉**——漏检比误报更坏。
 */
function maskComments(code: string): string {
  let out = '';
  let i = 0;
  let prevSig = '';
  const REGEX_OK = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^', '\n', '']);
  const isQuote = (ch: string): boolean => ch === "'" || ch === '"' || ch === '`';
  while (i < code.length) {
    const ch = code[i];
    const two = code.slice(i, i + 2);
    if (two === '//' && !isQuote(prevSig)) {
      while (i < code.length && code[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (two === '/*' && !isQuote(prevSig)) {
      out += '  ';
      i += 2;
      while (i < code.length && code.slice(i, i + 2) !== '*/') {
        out += code[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      out += '  ';
      i += 2;
      continue;
    }
    if (isQuote(ch)) {
      let j = i + 1;
      while (j < code.length) {
        if (code[j] === '\\') j += 2;
        else if (code[j] === ch) break;
        else j += 1;
      }
      out += code.slice(i, Math.min(j + 1, code.length));
      prevSig = ch;
      i = j + 1;
      continue;
    }
    if (ch === '/' && REGEX_OK.has(prevSig)) {
      let j = i + 1;
      let inClass = false;
      while (j < code.length && code[j] !== '\n') {
        if (code[j] === '\\') {
          j += 2;
          continue;
        }
        if (code[j] === '[') inClass = true;
        else if (code[j] === ']') inClass = false;
        else if (code[j] === '/' && !inClass) break;
        j += 1;
      }
      out += code.slice(i, j + 1);
      prevSig = '/';
      i = j + 1;
      continue;
    }
    out += ch;
    if (ch !== ' ' && ch !== '\t') prevSig = ch;
    i += 1;
  }
  return out;
}

/** 从左括号处取顶层实参（嵌套括号不切） */
function topLevelArgs(masked: string, openIdx: number): string[] {
  const res: string[] = [];
  let depth = 0;
  let cur = '';
  for (let i = openIdx; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      if (depth === 1) continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) {
        res.push(cur.trim());
        return res;
      }
    }
    if (ch === ',' && depth === 1) {
      res.push(cur.trim());
      cur = '';
      continue;
    }
    if (depth >= 1) cur += ch;
  }
  return res;
}

/** 从字段冒号后读到顶层结束（逗号 / 分号 / 换行，且括号深度为 0） */
function readValue(masked: string, from: number): string {
  let i = from;
  let depth = 0;
  let value = '';
  while (i < masked.length) {
    const ch = masked[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) break;
      depth -= 1;
    } else if ((ch === ',' || ch === '\n' || ch === ';') && depth === 0) break;
    value += ch;
    i += 1;
  }
  return value.trim();
}

/** 引用了「错误对象文本」的特征（这些必须过闸门，除非整条在白名单里说明去向） */
const TEXT_SOURCE =
  /\.message\b|\.stack\b|String\(\s*(?:error|err|e)\b|\(\s*(?:error|err|e)\s+as\s+(?:Error|string)\s*\)|\berror\s+instanceof\s+Error\s*\?|businessMessageOf\(|\boutcome\.error\b|failureText|lastErrorMessage/;
// 只认这两个函数：`logInternalError` 只写日志、不改文本，不算「已脱敏」
const REDACT_CALL = /\b(?:redactUnexpectedErrorMessage|redactInternalError)\s*\(/;

/** 模板串里的 `${…}` 片段（支持一层嵌套花括号） */
function interpolations(text: string): string[] {
  const parts: string[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '$' || text[i + 1] !== '{') continue;
    let depth = 0;
    let j = i + 1;
    for (; j < text.length; j += 1) {
      if (text[j] === '{') depth += 1;
      else if (text[j] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    parts.push(text.slice(i + 2, j));
    i = j;
  }
  return parts;
}

/**
 * 判定一个 message 表达式。`maskedFile` 是掩码后的整文件文本、`line` 是站点行号（1 起），
 * 用于把裸标识符回溯到它**最近一次** `const/let` 初值（覆盖 `const message = redact…(…)` 这种同源变量形态）。
 */
export function classify(maskedFile: string, line: number, arg: string, depth = 0): Verdict {
  const text = arg.replace(/\s+/g, ' ').trim();
  if (text === '' || text === 'null') return 'fixed';
  if (REDACT_CALL.test(text)) return 'redacted';
  if (/^[A-Za-z_$][\w$]*$/.test(text)) {
    if (depth >= 3 || text === 'true' || text === 'false') return TEXT_SOURCE.test(text) ? 'leak' : 'fixed';
    const lines = maskedFile.split('\n');
    for (let i = Math.min(line, lines.length) - 1; i >= 0; i -= 1) {
      const decl = new RegExp(`\\b(?:const|let)\\s+${text}\\s*=\\s*(.+)$`).exec(lines[i]);
      if (decl?.[1] !== undefined) return classify(maskedFile, i + 1, decl[1], depth + 1);
    }
    return 'param'; // 回溯不到初值：形参或跨文件注入，必须白名单登记
  }
  const quoted = /^(['"`])([\s\S]*)\1$/.exec(text);
  if (quoted?.[2] !== undefined) {
    let guarded = false;
    for (const inner of interpolations(quoted[2])) {
      const verdict = classify(maskedFile, line, inner, depth + 1);
      if (verdict === 'leak') return 'leak';
      if (verdict === 'redacted') guarded = true;
    }
    if (guarded) return 'redacted'; // 模板里嵌的是「已过闸门的同源变量」⇒ 整条算受闸
    return TEXT_SOURCE.test(text) ? 'leak' : 'fixed';
  }
  if (TEXT_SOURCE.test(text)) {
    // 三元 / 拼接的复合形态：逐分支判，只要有一支没被闸掉就算泄漏
    const branches = text.split(/\s*\?\s*|\s*:\s*|\s+\+\s+/).filter((b) => b !== '');
    const guarded = branches.every((b) => REDACT_CALL.test(b) || !TEXT_SOURCE.test(b));
    if (guarded) return 'redacted';
    return 'leak';
  }
  return 'fixed';
}

interface Hit {
  readonly line: Line;
  readonly file: string;
  readonly ln: number;
  readonly kind: 'call' | 'field';
  readonly arg: string;
  readonly verdict: Verdict;
}

/**
 * 白名单（逐条给去向，不是「未知先放过」）：
 *  - 透传既有已定性错误对象的站点，其**出体点**统一由 `router.ts` 三条 sendError 分支过闸门；
 *  - 形参类站点，其调用点全部传固定中文。
 */
const WHITELIST: readonly { file: string; arg: string; reason: string }[] = [
  {
    file: 'packages/server/src/http/router.ts',
    arg: 'denied.message',
    reason: '守卫拒绝决策（本仓固定文本构造的 HttpError）；同文件三条 sendError 出口已全部过闸门',
  },
  {
    file: 'packages/server/src/http/router.ts',
    arg: 'decision.message',
    reason: '功能位/许可判定返回的既有 HttpError，同上',
  },
  {
    file: 'packages/server/src/middleware/roleGuard.ts',
    arg: 'err.message',
    reason: '权限矩阵 403 只是重新包装既有 HttpError（状态码/码/文本同源），出体前由 router.ts sendError 分支过闸门',
  },
  {
    file: 'apps/personal/server/heartbeat.ts',
    arg: 'reasonMessage',
    reason: 'appendFail 的对象简写转发（形参）：四个调用点传入的文本全部已过闸门，由本文件 ④ 的闸门次数下限钉住',
  },
  {
    file: 'packages/server/src/agent/approvalExecutor.ts',
    arg: 'message',
    reason: 'mapExecutionError / failValidation 的形参：唯一取值来自同文件 businessMessageOf()（其 error.message 出口已过闸门）与本仓写死的校验说明句',
  },
  {
    file: 'packages/server/src/routes/aiSuggestions.ts',
    arg: 'message',
    reason: 'requirePermission 的形参：本文件五个调用点全部传固定中文说明句（无错误对象文本）',
  },
  {
    file: 'packages/server/src/routes/licensing.ts',
    arg: "KEY_FORMAT_ERROR_TEXT[result.error ?? 'UNKNOWN']",
    reason: '固定文案映射表按键取值，值都是本仓写死的中文',
  },
];

function collectHits(): Hit[] {
  const hits: Hit[] = [];
  for (const target of SCAN_TARGETS) {
    for (const abs of listSources(target.root)) {
      const rel = abs.slice(MRP_ROOT.length + 1);
      const masked = maskComments(readFileSync(abs, 'utf8'));
      const lineOf = (idx: number): number => masked.slice(0, idx).split('\n').length;
      for (const site of [
        { re: /\bnew HttpError\s*\(/g, msgIdx: 2 },
        { re: /\bsendError\(\s*res\s*,/g, msgIdx: 3 },
      ]) {
        const re = new RegExp(site.re.source, 'g');
        let m: RegExpExecArray | null;
        while ((m = re.exec(masked)) !== null) {
          const before = masked.slice(Math.max(0, m.index - 16), m.index);
          if (/\bfunction\s*$/.test(before)) continue; // 声明不是站点
          const args = topLevelArgs(masked, m.index + m[0].indexOf('('));
          const arg = args[site.msgIdx];
          if (arg === undefined || arg === '') continue;
          const ln = lineOf(m.index);
          hits.push({ line: target.line, file: rel, ln, kind: 'call', arg, verdict: classify(masked, ln, arg) });
        }
      }
      // 键名形态：*Message / revokeReason / reasonText（`:` 后紧跟 `:` 的是三元不是键）
      const fre = /\b((?:[A-Za-z_$][\w$]*[Mm]essage|revokeReason|reasonText))\s*:(?!:)\s*/g;
      let f: RegExpExecArray | null;
      while ((f = fre.exec(masked)) !== null) {
        const arg = readValue(masked, f.index + f[0].length);
        if (arg === '' || arg === 'string' || arg === 'unknown' || arg === 'number') continue;
        const ln = lineOf(f.index);
        hits.push({ line: target.line, file: rel, ln, kind: 'field', arg, verdict: classify(masked, ln, arg) });
      }
      /**
       * 对象里的简写形态（`{ reasonMessage, }` —— 参数转发进可回读字段）：
       * 名字本身就是值，判定时按标识符回溯初值；回溯不到即 `param`，要显式登记去向。
       */
      const shr = /\b((?:[A-Za-z_$][\w$]*[Mm]essage|revokeReason))\s*,/g;
      let sh: RegExpExecArray | null;
      while ((sh = shr.exec(masked)) !== null) {
        const name = sh[1] ?? '';
        if (name === '') continue;
        // 噪声排除：类型名（PascalCase，如 IncomingMessage）与 import/export 名单里的同名符号不是「字段写入」
        if (!/^[a-z_$]/.test(name)) continue;
        const hitLine = (masked.slice(0, sh.index).split('\n').pop() ?? '').trimStart();
        if (/^(?:import|export)\b/.test(hitLine) || /\bfrom\s+['"]/.test(hitLine)) continue;
        // 跨行 import/export 名单（`export {\n  isDriverErrorMessage,` ）同样不是字段写入
        if (/(?:^|[;}]|\n)\s*(?:export|import)\s*(?:type\s+)?\{[^}]*$/.test(masked.slice(0, sh.index))) continue;
        // 前一个有意义字符是 `.` 或标识符字符 ⇒ 这是「读属性」（`previous.record.revokeReason,`）不是对象键
        const before = masked.slice(Math.max(0, sh.index - 40), sh.index).replace(/\s+$/, '');
        const prevChar = before.slice(-1);
        if (prevChar === '.' || /[\w$]/.test(prevChar)) continue;
        const after = masked.slice(sh.index + sh[0].length, sh.index + sh[0].length + 24);
        if (!/^[)\s},]/.test(after)) continue; // 简写后面必须紧跟对象边界/空白，否则是别的语法位置
        const ln = lineOf(sh.index);
        hits.push({ line: target.line, file: rel, ln, kind: 'field', arg: name, verdict: classify(masked, ln, name) });
      }
    }
  }
  return hits;
}

describe('doc 61 · 脱敏覆盖面机检（响应体 + 可回读字段）', () => {
  const hits = collectHits();
  const needsCover = hits.filter((h) => h.verdict === 'leak' || h.verdict === 'param');

  it('⑥（doc 91-② / 82-①）runMrp/replayRun errorMessage 落库出口过脱敏闸（源码机检）', () => {
    for (const f of [
      'packages/core/src/application/usecases/runMrp.ts',
      'packages/core/src/application/usecases/replayRun.ts',
    ]) {
      const src = readFileSync(resolve(MRP_ROOT, f), 'utf8');
      const masked = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      expect(masked, `${f} errorMessage 落库前必须过 redactInternalError`).toContain('redactInternalError(');
      expect(masked, `${f} 不得直写 error.message 进 errorMessage`).not.toMatch(/errorMessage = error instanceof Error \? error\.message/);
    }
  });

  it('① 扫描面非空且两线关键文件都在面内（防「路径写错导致恒绿」）', () => {
    const mrp = hits.filter((h) => h.line === 'mrp').length;
        expect(hits.length, `扫描面过小，疑似目录/正则失配：mrp=${String(mrp)}`).toBeGreaterThan(120);
    expect(mrp, 'MRP 线一个站点都没扫到 = 路径失效').toBeGreaterThan(60);
    for (const must of [
      'packages/server/src/http/router.ts',
      'packages/server/src/routes/mcp.ts',
      'packages/server/src/routes/licensing.ts',
      'packages/server/src/agent/approvalExecutor.ts',
      'packages/server/src/agent/orchestrator.ts',
      'apps/personal/server/heartbeat.ts',
      // doc 91-② / 82-①：packages/core 纳入扫描面（runMrp/replayRun errorMessage 出口）
      'packages/core/src/application/usecases/runMrp.ts',
      'packages/core/src/application/usecases/replayRun.ts',
    ]) {
      expect(hits.some((h) => h.file === must), `扫描面缺 ${must}`).toBe(true);
    }
  });

  it('② 除白名单外，零站点的消息文本未经脱敏且非固定文本', () => {
    const uncovered = needsCover.filter((h) => !WHITELIST.some((w) => h.file.endsWith(w.file) && w.arg === h.arg));
    expect(
      uncovered.map((h) => `${h.file}:${String(h.ln)} ${h.verdict} ${h.kind} [${h.arg.slice(0, 80)}]`).sort(),
      '新增未脱敏的 message 站点（响应体或可回读字段）',
    ).toEqual([]);
  });

  it('③ 白名单条目全部仍命中且有理由（撤掉闸门后改写形状 ⇒ 条目失效即红）', () => {
    for (const w of WHITELIST) {
      const matched = hits.filter((h) => h.file.endsWith(w.file) && h.arg === w.arg);
      expect(matched.length, `白名单条目已失效（本仓已无该站点）：${w.file} [${w.arg}] ⇒ 请删掉条目`).toBeGreaterThan(0);
      expect(w.reason.length, `白名单缺理由：${w.file}`).toBeGreaterThan(12);
    }
  });

  it('④ 每条「落库即可回读」通道都有脱敏站点兜底（撤掉闸门调用即红）', () => {
    const minGates: Record<string, number> = {
      'packages/server/src/http/router.ts': 2, // doc 91-② 脱敏判据下沉 core：本地仅 1 处兜底调用 + 转发
      'packages/core/src/domain/errors/redact.ts': 3, // 判据唯一份：redactUnexpectedErrorMessage + redactInternalError 闸门实现
      'packages/server/src/routes/mcp.ts': 5, // 四处 mcp_call_log.error_message + 抛给响应体的那一处
      'packages/server/src/routes/licensing.ts': 4, // 门户不可达文案 + runLocalStep + 许可状态两处落库字段
      'apps/personal/server/heartbeat.ts': 5, // license_state_event.reason_message / revoke_reason / 三类失败落库
      'packages/server/src/agent/approvalExecutor.ts': 1, // businessMessageOf 唯一出口
      'packages/server/src/agent/orchestrator.ts': 1, // agent_tool_call.error_message
    };
    for (const [file, min] of Object.entries(minGates)) {
      const src = readFileSync(resolve(MRP_ROOT, file), 'utf8');
      const n = (src.match(/\b(?:redactUnexpectedErrorMessage|redactInternalError)\s*\(/g) ?? []).length;
      expect(n, `${file} 的闸门调用次数 ${String(n)} < ${String(min)}（撤掉脱敏即红）`).toBeGreaterThanOrEqual(min);
    }
    // 站点级：可回读字段确实被判成「受闸」，而不是靠字符串匹配蒙过去
    const siteFloors: Record<string, number> = {
      'packages/server/src/routes/mcp.ts': 6,
      'packages/server/src/routes/licensing.ts': 4,
      'packages/server/src/http/router.ts': 3,
      'apps/personal/server/heartbeat.ts': 2,
    };
    for (const [file, min] of Object.entries(siteFloors)) {
      const n = hits.filter((h) => h.file === file && h.verdict === 'redacted').length;
      expect(n, `${file} 判为受闸的 message 站点数 ${String(n)} < ${String(min)}`).toBeGreaterThanOrEqual(min);
    }
    expect(hits.filter((h) => h.verdict === 'redacted').length).toBeGreaterThan(15); // doc 86 · 子集扫描面换挡（剔 rolling 后如实降）;
  });

  it('⑤ 反向探针：新增泄漏路径必判红，过了闸门的同形对照必判绿', () => {
    const probes: readonly { src: string; expect: Verdict }[] = [
      // A 响应体：裸 error.message
      { src: "function h() { throw new HttpError(500, 'BOOM', err.message); }", expect: 'leak' },
      { src: "function h() { throw new HttpError(500, 'BOOM', redactUnexpectedErrorMessage(err.message)); }", expect: 'redacted' },
      // B 可回读字段
      { src: 'const row = { errorCode: 1, errorMessage: err.message };', expect: 'leak' },
      { src: 'const row = { errorCode: 1, errorMessage: redactUnexpectedErrorMessage(err.message) };', expect: 'redacted' },
      // C 接入层直发
      { src: "sendError(res, 500, 'INTERNAL', error.message, null);", expect: 'leak' },
      { src: "sendError(res, 500, 'INTERNAL', redactInternalError('a:b', error), null);", expect: 'redacted' },
      // D 模板串里嵌错误文本（最容易被「看着像固定文本」放过的一种）
      { src: 'function h() { throw new HttpError(500, 2, `执行失败：${error.message}`); }', expect: 'leak' },
      { src: 'const message = redactUnexpectedErrorMessage(error.message);\nfunction h() { throw new HttpError(500, 2, `执行失败：${message}`); }', expect: 'redacted' },
      // E 同源变量转发
      { src: 'const detail = err.message;\nconst row = { errorMessage: detail };', expect: 'leak' },
      { src: 'const detail = redactUnexpectedErrorMessage(err.message);\nconst row = { errorMessage: detail };', expect: 'redacted' },
      // F 固定文本与标识插值不得误判；形参类必须显式登记
      { src: "function h() { throw new HttpError(400, 'MISSING_PARAM', `缺少入参：${missing.join(', ')}。`); }", expect: 'fixed' },
      { src: "function h(m) { throw new HttpError(403, 'FORBIDDEN', m); }", expect: 'param' },
    ];
    for (const probe of probes) {
      const masked = maskComments(probe.src);
      const call = /\bnew HttpError\s*\(/.exec(masked) ?? /\bsendError\(\s*res\s*,/.exec(masked);
      let arg = '';
      let ln = 1;
      if (call !== null) {
        const args = topLevelArgs(masked, call.index + call[0].indexOf('('));
        arg = args[/HttpError/.test(call[0]) ? 2 : 3] ?? '';
        ln = masked.slice(0, call.index).split('\n').length;
      } else {
        const field = /\berrorMessage\s*:\s*/.exec(masked);
        expect(field, `探针没匹配到站点：${probe.src}`).not.toBeNull();
        arg = readValue(masked, field!.index + field![0].length);
        ln = masked.slice(0, field!.index).split('\n').length;
      }
      expect(classify(masked, ln, arg), `探针判定错：${probe.src}`).toBe(probe.expect);
    }
  });

  it('⑥ 心跳「本地环节」与「门户外呼」已分叉（本地失败不得冠不可达）', () => {
    const src = readFileSync(resolve(MRP_ROOT, 'apps/personal/server/heartbeat.ts'), 'utf8');
    expect(src).toContain("throw new LocalStateFailure('renew:local-state'");
    expect(src).toContain("appendFail(fromStatus, 'LOCAL_STATE_FAILED'");
    expect(src.match(/appendFail\(fromStatus, 'PORTAL_UNREACHABLE'/g)?.length).toBe(1);
    expect(src).toContain("redactUnexpectedErrorMessage(error.message)");
  });
});
