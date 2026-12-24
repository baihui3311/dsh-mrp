/**
 * 业务界面文案映射（UX S0 · item 39）。
 *
 * 原则：内部枚举 / 权限键 / 能力键 / 原因码只用于判定与契约，
 * 上屏一律经过本模块映射为中文业务名；未知值给出诚实的「其他」或业务兜底，
 * 绝不把技术键、错误码、路径或英文占位直接显示给用户。
 */
import { ApiError, ApiUnavailableError } from '@mrp/api-client';
import { LICENSE_STATUS_LABEL } from './StatusBadge';

/** 能力（原 entitlements.features）→ 业务名 */
export const FEATURE_LABEL: Readonly<Record<string, string>> = {
  mcp: 'MCP 服务',
  'erp-adapter': 'ERP 适配',
  'open-api': '开放接口',
  webhook: 'Webhook',
  'scheduled-run': '定时运算',
  'multi-org': '多组织',
  'ai-suggestion': 'AI 建议',
  'plan-execution': '计划执行',
  'enterprise-license': '许可文件导入',
  'personal-key': '激活 key 流程',
};

export function featureLabel(key: unknown): string {
  if (typeof key !== 'string' || key === '') return '该能力';
  return FEATURE_LABEL[key] ?? '其他能力';
}

/** 权限键 → 业务名 */
export const PERMISSION_LABEL: Readonly<Record<string, string>> = {
  read: '查看',
  export: '导出',
  'write-masterdata': '维护主数据',
  'write-demand': '维护需求',
  'write-supply': '维护供应',
  'trigger-run': '发起运算',
  'confirm-plan': '确认计划',
  'force-close-plan': '强制关闭计划',
  'save-parameters': '保存运算参数',
  'manage-orgs': '管理组织',
  'manage-users': '管理用户',
  'manage-integration': '管理集成配置',
};

export function permissionLabel(key: unknown): string {
  if (typeof key !== 'string' || key === '') return '该操作';
  return PERMISSION_LABEL[key] ?? '该操作';
}

/** 许可 / 只读原因码 → 业务状态 */
export const REASON_CODE_LABEL: Readonly<Record<string, string>> = {
  ACTIVE: '正常',
  ACTIVATED: '已激活',
  IN_GRACE: '宽限期',
  LICENSE_EXPIRED: '已到期',
  LICENSE_REVOKED: '已吊销',
  LICENSE_TRANSFER_PENDING: '换机待处理',
  TRANSFER_PENDING: '换机待处理',
  CLOCK_SKEW: '系统时钟异常',
  CLOCK_SKEW_DETECTED: '系统时钟异常',
  SIGNATURE_INVALID: '签名校验失败',
  KEY_REVOKED: '激活 key 已吊销',
  KEY_EXPIRED: '激活 key 已过期',
  RATE_LIMITED: '操作过于频繁',
};

export function reasonCodeLabel(code: unknown): string {
  if (typeof code !== 'string' || code === '') return '其他';
  return REASON_CODE_LABEL[code] ?? '其他';
}

export function licenseStatusText(status: unknown): string {
  if (typeof status === 'string' && status in LICENSE_STATUS_LABEL) {
    return LICENSE_STATUS_LABEL[status as keyof typeof LICENSE_STATUS_LABEL];
  }
  return '其他';
}

export function productLineLabel(line: unknown): string {
  if (line === 'mrp') return 'MRP';
  if (line === 'rolling') return '滚动计划';
  return '产品线';
}

export interface EntitlementLike {
  readonly line: string;
  readonly enabled: boolean;
  readonly features: readonly string[];
}

/** 许可包含的能力（表格 / 明细统一展示）：中文业务名，不显示原始 feature 键 */
export function entitlementsText(rows: readonly EntitlementLike[]): string {
  if (rows.length === 0) return '无';
  return rows
    .map((row) => {
      if (!row.enabled) return `${productLineLabel(row.line)}：未启用`;
      const names = row.features.map((f) => featureLabel(f));
      return `${productLineLabel(row.line)}：${names.length > 0 ? names.join('、') : '无'}`;
    })
    .join('；');
}

/** 权限集合（用户列表等）统一展示：中文业务名，不显示原始权限键 */
export function permissionsText(keys: readonly string[]): string {
  if (keys.length === 0) return '—';
  return keys.map((k) => permissionLabel(k)).join('、');
}

/** 已知技术词（用于检查消息是否会把技术字面量带上屏） */
export const TECHNICAL_VISIBLE_PATTERN =
  /功能位|权限位|entitlement|plan-execution|ai-suggestion|FEATURE_NOT_ENTITLED|LICENSE_READ_ONLY|LICENSE_LIMIT_EXCEEDED|FORBIDDEN|reasonCode|runId|Choose…|Select…|Please\s|\/api\/|HTTP_\d{3}|\b[A-Z]{2,}_[A-Z0-9_]+\b/;

/** 把服务端消息里可识别的内部键替换为业务名（仅用于展示，不改变接口语义） */
export function humanizeInternalKeys(text: string): string {
  let out = text;
  for (const [key, label] of Object.entries(PERMISSION_LABEL)) {
    if (key === 'read') continue;
    out = out.replaceAll(key, label);
  }
  for (const [key, label] of Object.entries(FEATURE_LABEL)) {
    out = out.replaceAll(key, label);
  }
  for (const [key, label] of Object.entries(REASON_CODE_LABEL)) {
    out = out.replaceAll(key, label);
  }
  out = out
    .replaceAll('功能位', '能力')
    .replaceAll('权限位', '权限')
    .replaceAll('接口返回错误', '操作未完成')
    .replaceAll('服务端', '系统');
  const roles: Readonly<Record<string, string>> = {
    admin: '管理员',
    approver: '审批人',
    planner: '计划员',
    readonly: '只读',
    'api-caller': '接口调用方',
    solo: '单人账号',
  };
  for (const [key, label] of Object.entries(roles)) {
    out = out.replace(new RegExp(`\\b${key}\\b`, 'g'), label);
  }
  return out;
}

/** 业务可读的服务端消息；含技术字面量时返回 null（调用方走业务兜底） */
export function safeBusinessMessage(message: unknown): string | null {
  if (typeof message !== 'string') return null;
  let text = message.trim();
  if (text === '') return null;
  // 去掉「错误码：」前缀，不把裸码作为开头
  text = text.replace(/^[A-Z][A-Z0-9_]{2,}\s*[：:]\s*/, '').trim();
  if (text === '') return null;
  text = humanizeInternalKeys(text);
  if (TECHNICAL_VISIBLE_PATTERN.test(text)) return null;
  if (/\b(?:personal|enterprise)\b/.test(text)) return null;
  return text;
}

export interface BusinessErrorCopy {
  readonly title: string;
  readonly lines: readonly string[];
}

/** 通用错误（非许可四码）：发生什么 + 下一步，绝不裸出错误码 */
export function genericErrorCopy(code: string, message?: string | null): BusinessErrorCopy {
  const detail = safeBusinessMessage(message);
  const withDetail = (title: string, next: string): BusinessErrorCopy => ({
    title,
    lines: detail ? [detail, next] : [next],
  });
  switch (code) {
    case 'UNAUTHORIZED':
      return { title: '登录状态已失效', lines: ['请重新登录后继续操作。'] };
    case 'VALIDATION_FAILED':
      return withDetail('填写内容有误，请检查后重试', '请核对各字段后重新提交。');
    case 'CONFLICT':
      return withDetail('数据已发生变化，请刷新后重试', '刷新页面或列表后重新操作。');
    case 'INTERNAL_ERROR':
      return { title: '操作未完成', lines: ['请稍后重试；若持续失败请联系管理员。'] };
    case 'UNAVAILABLE':
      return { title: '本机服务尚未启动或接口不可用', lines: ['请确认本机服务已启动后重试。'] };
    default:
      return withDetail('操作未完成，请稍后重试', '若持续失败请联系管理员。');
  }
}

/** 把任意异常（ApiError / ApiUnavailableError / Error）转成业务可读的短句（供 alert 行使用） */
export function businessErrorMessage(error: unknown, fallback = '操作未完成，请稍后重试；若持续失败请联系管理员。'): string {
  if (error instanceof ApiUnavailableError) {
    return '本机服务尚未启动或接口不可用，请确认本机服务已启动后重试。';
  }
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'FEATURE_NOT_ENTITLED':
        return '当前许可版本不包含此能力；可在「许可与版本」页查看当前许可范围，或联系管理员变更许可。';
      case 'LICENSE_READ_ONLY':
        return '许可已到期或处于只读状态，当前只能查看；续期或重新激活许可后即可继续操作。';
      case 'LICENSE_LIMIT_EXCEEDED':
        return '已达许可数量上限，本次操作被拒绝；可在「许可与版本」页查看上限或联系管理员调整授权。';
      case 'FORBIDDEN':
        return '当前账号没有此操作权限；请联系管理员为你的角色开通。';
      default:
        break;
    }
    if (error.status === 0 || error.code === 'UNAVAILABLE' || error.code === 'UNAUTHORIZED' || error.status === 401) {
      return genericErrorCopy(error.status === 401 ? 'UNAUTHORIZED' : error.code).title + '：' +
        genericErrorCopy(error.status === 401 ? 'UNAUTHORIZED' : error.code).lines.join(' ');
    }
    const copy = genericErrorCopy(error.code, error.message);
    if (error.code === 'VALIDATION_FAILED' || error.code === 'CONFLICT' || error.code === 'INTERNAL_ERROR') {
      return `${copy.title}：${copy.lines.join(' ')}`;
    }
    const safe = safeBusinessMessage(error.message);
    if (safe !== null) return safe;
    switch (error.status) {
      case 400:
      case 409:
        return '提交内容不符合要求，请检查后重试。';
      case 403:
        return '当前账号没有此操作权限，请联系管理员为你的角色开通。';
      case 404:
        return '未找到对应数据，请刷新后重试。';
      case 429:
        return '操作过于频繁，请稍后重试。';
      default:
        return error.status >= 500
          ? '服务暂时无法完成操作，请稍后重试；若持续失败请联系管理员。'
          : fallback;
    }
  }
  if (error instanceof Error) {
    const safe = safeBusinessMessage(error.message);
    if (safe !== null) return safe;
  }
  return fallback;
}
