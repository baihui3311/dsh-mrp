/**
 * 许可 / 权限四码结构化错误态（docs/67）。
 *
 * docs/59 的四个互不覆盖的维度在界面上**必须能区分**（不能把「额度用完」显示成「版本不含此能力」，
 * 也不能把 FORBIDDEN「该找管理员」显示成许可问题）：
 *  - `LICENSE_LIMIT_EXCEEDED`（能力有但额度用完）→ 渲染 details 的 label / limit / current / prospective / edition；
 *  - `FEATURE_NOT_ENTITLED`（版本不含此能力）→ 指明当前版本与出路（变更许可）；
 *  - `LICENSE_READ_ONLY`（许可到期等只读态）→ 指明状态与出路（续期 / 重新激活）；
 *  - `FORBIDDEN`（角色权限位不足）→ 指明缺少的权限位与出路（找管理员），**明确与许可无关**。
 *
 * 文案红线：告知出路（变更许可 / 找管理员），**不得出现「数据将被锁定 / 删除」这类威胁表述**，
 * 不得编造价格或购买流程；版本文案取自 `details.edition` 经 `editionDisplayName` 的统一映射。
 * 历史教训（feedback-green-gate-must-cover）：错误绝不能渲染成「暂无数据」空态 ——
 * 本组件是独立于 EmptyState 的**错误态**呈现（role="alert"），由 DataState 的 error 分支专用。
 */
import type { ApiError } from '@mrp/api-client';
import { FEATURE_LABEL, PERMISSION_LABEL, REASON_CODE_LABEL } from './businessCopy';
import { editionDisplayName } from './navEdition';
import {
  featureLabel,
  genericErrorCopy,
  licenseStatusText,
  permissionLabel,
  reasonCodeLabel,
} from './businessCopy';

export interface LicenseErrorCopy {
  readonly title: string;
  readonly lines: readonly string[];
}

/** 版本显示名统一走 editionDisplayName；不把 personal / enterprise 枚举裸出到界面 */
function editionText(edition: unknown): string {
  const name = editionDisplayName(typeof edition === 'string' ? edition : null);
  return name;
}

function text(details: Record<string, unknown> | null, key: string): string {
  const value = details?.[key];
  return typeof value === 'string' && value.length > 0 ? value : '';
}

function num(details: Record<string, unknown> | null, key: string): string {
  const value = details?.[key];
  return typeof value === 'number' || typeof value === 'string' ? String(value) : '—';
}

/** details 缺字段时从业务消息里识别已知内部键（只用于映射为中文，不把原始键上屏） */
function extractKnown(message: string, table: Readonly<Record<string, string>>): string {
  for (const key of Object.keys(table)) {
    if (key !== 'read' && message.includes(key)) return key;
  }
  return '';
}

/**
 * 四码 → 结构化业务文案的**唯一**映射（纯函数，便于静态断言与机检）。
 * 只陈述「发生什么 + 下一步」，不出现功能键 / 权限键 / 原因码 / 版本枚举。
 */
export function licenseErrorCopy(
  code: string,
  message: string,
  details: Record<string, unknown> | null,
): LicenseErrorCopy {
  switch (code) {
    case 'LICENSE_LIMIT_EXCEEDED': {
      const label = text(details, 'label') || '当前项目';
      const status = text(details, 'licenseStatus');
      return {
        title: '已达许可数量上限，本次操作被拒绝',
        lines: [
          `「${label}」额度：当前 ${num(details, 'current')} 个，本次操作要达到 ${num(details, 'prospective')} 个，许可上限 ${num(details, 'limit')} 个。`,
          `许可版本：${editionText(details?.edition)}${status ? `（许可状态：${licenseStatusText(status)}）` : ''}。`,
          '下一步：在「设置 → 许可」页变更许可提升该上限，或联系管理员调整授权；已有数据不受影响。',
        ],
      };
    }
    case 'FEATURE_NOT_ENTITLED': {
      const feature = text(details, 'feature') || extractKnown(message, FEATURE_LABEL);
      return {
        title: '当前许可版本不包含此能力',
        lines: [
          `许可版本：${editionText(details?.edition)}${feature ? `，未包含「${featureLabel(feature)}」能力` : '，未包含该能力'}。`,
          '下一步：请联系管理员或发放方变更到包含该能力的许可版本；可在「许可与版本」页查看当前许可范围。',
        ],
      };
    }
    case 'LICENSE_READ_ONLY': {
      const reason = text(details, 'reasonCode') || extractKnown(message, REASON_CODE_LABEL);
      return {
        title: '许可已到期或处于只读状态，当前只能查看',
        lines: [
          `当前许可状态：${reasonCodeLabel(reason)}。`,
          '下一步：续期或重新激活许可后即可继续操作；可在「许可与版本」页查看当前状态与到期时间。',
        ],
      };
    }
    case 'FORBIDDEN':
      return {
        title: '当前账号没有此操作权限',
        lines: [
          `所需权限：${permissionLabel(text(details, 'requiredPermission') || extractKnown(message, PERMISSION_LABEL))}。`,
          '下一步：请联系管理员为你的角色开通该权限；可在「用户与权限」页查看当前角色。',
        ],
      };
    default: {
      const copy = genericErrorCopy(code, message);
      return { title: copy.title, lines: copy.lines };
    }
  }
}

/** DataState error 分支专用的错误态呈现（非 EmptyState：错误 ≠ 空态） */
export function LicenseErrorState({ error }: { error: ApiError }) {
  const copy = licenseErrorCopy(error.code, error.message, error.details);
  return (
    <div role="alert" style={{ display: 'grid', gap: 8, padding: '16px 0' }}>
      <strong>{copy.title}</strong>
      <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 4 }}>
        {copy.lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  );
}
