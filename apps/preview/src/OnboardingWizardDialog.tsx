/**
 * 批33 · 首页插画弹窗向导（总单路径 2）——替代独立引导页（批33 任务 1 已删路由层）。
 *
 * 契约（批32 后端，直接消费勿重建）：
 *  - `GET /api/v1/setup/progress/user`：**未开始才弹**（started:false）；进行中恢复断点；
 *  - `POST /api/v1/setup/progress/user`：每页步进保存（用户 × 组织 × 引导版本，0030 伴表）。
 *
 * 硬约束（交接单/总单）：
 *  - 每页一图一动作（PRD §5.1）；弹窗用 kevinui `Dialog`（弃用 AlertDialog）；
 *  - 步进文案与默认步序为本批原创（PRD §5.1 口径），不照搬旧引导组件的示例内容；
 *  - **禁止用读完介绍冒充组织校验通过**——不触发示例数据装载、不写组织级就绪标记
 *   （组织就绪状态由后端组织级接口单独管理）；
 *  - 关闭后留在总览且重看不反复打扰：关闭即按已开始的断点保存（started:true），
 *    再次进入不再自动弹出（可从帮助恢复——挂账）。
 */
import { useEffect, useState } from 'react';
import { Dialog } from '@mrp/ui';

/** PRD §5.1：每页一图一动作（插画占位 = 线框图示；动作 = 单一主按钮） */
/** 批34 · 任务 5：每页一图（几何 SVG data-URI 占位；结构支持替换为正式插画资源——图片资源挂账） */
const svg = (label: string): string =>
  `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="336" height="192"><rect width="336" height="192" rx="20" fill="#f3f4f6"/><circle cx="60" cy="96" r="28" fill="#dbeafe"/><rect x="120" y="60" width="180" height="16" rx="8" fill="#bfdbfe"/><rect x="120" y="92" width="140" height="16" rx="8" fill="#e5e7eb"/><rect x="120" y="124" width="160" height="16" rx="8" fill="#e5e7eb"/><text x="30" y="180" font-size="14" fill="#6b7280">${label}</text></svg>`,
  )}`;

const PAGES: readonly { title: string; body: string; action: string; illustration: string }[] = [
  { title: '欢迎来到茂佳 MRP', illustration: svg('引导第 1 页'), body: '三步把组织跑起来：就绪检查 → 装入演示数据 → 第一轮运算。', action: '下一步' },
  { title: '就绪检查', illustration: svg('引导第 2 页'), body: '确认组织、用户与许可就绪。组织就绪状态由系统单独判定，不因浏览介绍而变化。', action: '下一步' },
  { title: '演示数据（可选）', illustration: svg('引导第 3 页'), body: '可在引导里装入演示数据体验全链路；正式账套不受影响。', action: '开始使用' },
];

const SESSION_STORAGE_KEY = 'mrp.session.token';

export interface OnboardingWizardDialogProps {
  /** 关闭回调（关闭后父级不再自动弹出） */
  readonly onClose: () => void;
}

export function OnboardingWizardDialog({ onClose }: OnboardingWizardDialogProps) {
  const base = '';
  const token = localStorage.getItem(SESSION_STORAGE_KEY) ?? '';
  const [visible, setVisible] = useState(false);
  const [page, setPage] = useState(0);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let alive = true;
    void fetch('/api/v1/setup/progress/user', { headers: { 'x-session': token } })
      .then((res) => res.json() as Promise<{ started?: boolean; currentStep?: string; phase?: string }>)
      .then((progress) => {
        if (!alive) return;
        // 未开始才弹；进行中恢复断点；已 completed 不再打扰
        if (progress.started === false) setVisible(true);
        else {
          const idx = PAGES.findIndex((p) => p.title === progress.currentStep);
          if (progress.phase !== 'completed' && idx >= 0) {
            setPage(idx);
            setVisible(true);
          }
        }
        setLoaded(true);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [base, token]);

  const save = (stepTitle: string, phase: string): void => {
    void fetch('/api/v1/setup/progress/user', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session': token },
      body: JSON.stringify({ setupVersion: 'V1', phase, currentStep: stepTitle }),
    }).catch(() => undefined);
  };

  if (!visible || !loaded) return null;
  const page_ = PAGES[page]!;
  const isLast = page === PAGES.length - 1;

  return (
    <Dialog
      open
      title={page_.title}
      onOpenChange={(open) => {
        // 关闭即保存断点（started:true）——重看不反复打扰；不写组织就绪状态
        if (!open) {
          save(page_.title, page === PAGES.length - 1 ? 'completed' : 'phase-1');
          onClose();
        }
      }}
    >
      <div style={{ display: 'grid', justifyItems: 'center', gap: 'var(--aui-space-4, 16px)', padding: '8px 4px' }}>
        {/* 批34 · 任务 5：每页一图（img 结构支持替换为正式插画资源；图片资源挂账） */}
        <img
          src={page_.illustration}
          alt={`引导插画 ${String(page + 1)}/${String(PAGES.length)}`}
          width={336}
          height={192}
          style={{ borderRadius: 10 }}
        />
        <p style={{ margin: 0, color: 'var(--aui-text, #111827)', fontSize: 'var(--aui-fs-md, 14px)' }}>{page_.body}</p>
        <button
          type="button"
          data-testid="wizard-next"
          onClick={() => {
            const nextPhase = isLast ? 'completed' : 'phase-1';
            save(page_.title, nextPhase);
            if (isLast) onClose();
            else setPage(page + 1);
          }}
          style={{
            borderRadius: 7,
            padding: '8px 20px',
            background: 'var(--aui-primary, #2563eb)',
            color: '#fff',
            border: 'none',
            cursor: 'pointer',
          }}
        >
          {page_.action}
        </button>
      </div>
    </Dialog>
  );
}
