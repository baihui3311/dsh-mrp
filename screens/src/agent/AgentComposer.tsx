/**
 * affectUI Chat Composer 的 MRP 外层包装（item 40）。
 *
 * - 官方 Pro 组件源码原样保留（`./vendor/affectui/chat-composer.tsx`），这里只做：
 *   ① 传入业务化中文占位、单一模式项「自动 · 写操作需审批」；
 *   ② 关闭不真实的菜单项（apps / folders 传空数组 → 组件不渲染「apps 演示件（批36b 已移除）」「folder/app 演示行（批36b 已移除）」）；
 *   ③ 附件按钮绑定真实说明（当前不支持上传/引用 → 由父级显示业务提示，不弹假上传框）；
 *   ④ 外层容器提供主题变量协调与隐藏无真实能力的语音/审批演示控件（外层样式，不改组件源码）；
 *   ⑤ Enter 发送 / Shift+Enter 换行与空输入禁用发送由组件内建行为提供。
 */
import { useEffect, useRef } from 'react';
import { AGENT_MODE_CHIP, applyComposerText } from './agentModel';
import { ChatComposer, type ChatModel } from './vendor/affectui/chat-composer';

const COMPOSER_MODEL: ChatModel = {
  id: 'auto',
  name: AGENT_MODE_CHIP,
  description: '只读分析自动执行；写操作会先请求审批',
};

export interface AgentComposerProps {
  readonly placeholder: string;
  readonly onSend: (message: string) => void;
  readonly onAttach?: () => void;
  readonly busy?: boolean;
  readonly autoFocus?: boolean;
  readonly ariaLabel?: string;
  /**
   * 快捷 chips 的预填（doc 68）：同一段文字连点两次也要重新写入并聚焦，
   * 因此带递增 `token`（值相同 React 不会重跑 effect）。写入走 `applyComposerText`
   * （原生 value setter + input 事件，才进得了 affectUI composer 的受控 state）。
   */
  readonly prefill?: { text: string; token: number } | null;
}

export function AgentComposer({
  placeholder,
  onSend,
  onAttach,
  busy = false,
  autoFocus = false,
  ariaLabel,
  prefill = null,
}: AgentComposerProps) {
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!autoFocus) return;
    const root = wrapRef.current;
    if (!root || busy) return;
    const textareas = [...root.querySelectorAll<HTMLTextAreaElement>('textarea.ui-chat-composer__message')];
    const input = textareas.find((el) => el.getAttribute('aria-hidden') !== 'true');
    input?.focus();
  }, [autoFocus, busy]);

  // chips 预填：写入 composer 并聚焦（不自动发送——发送权留给用户，写操作仍要先过审批）
  useEffect(() => {
    if (prefill === null || prefill.text === '') return;
    const root = wrapRef.current;
    if (!root) return;
    const textareas = [...root.querySelectorAll<HTMLTextAreaElement>('textarea.ui-chat-composer__message')];
    const input = textareas.find((el) => el.getAttribute('aria-hidden') !== 'true') ?? null;
    applyComposerText(input, prefill.text, { focus: input ? () => input.focus() : undefined });
  }, [prefill?.token, prefill?.text]);

  // 生成中：让输入区暂不可交互（避免把新消息误提交到同一条进行中的流；需先「停止生成」）
  useEffect(() => {
    const root = wrapRef.current;
    if (!root) return;
    if (busy) root.setAttribute('inert', '');
    else root.removeAttribute('inert');
  }, [busy]);

  return (
    <div
      ref={wrapRef}
      className="mrp-agent-composer"
      data-busy={busy ? 'true' : 'false'}
      data-testid="agent-composer"
      aria-label={ariaLabel ?? '提问输入区'}
      title="Enter 发送 · Shift+Enter 换行"
    >
      <ChatComposer
        voiceEnabled={false} // 批33 · C-03：未对接真实转写——隐藏录音演示（假文稿）
        placeholder={placeholder}
        models={[COMPOSER_MODEL]}
        apps={[]}
        folders={[]}
        connectedApps={[]}
        onAttach={onAttach}
        onSend={(message) => {
          if (busy) return;
          const trimmed = message.trim();
          if (trimmed === '') return;
          onSend(trimmed);
        }}
      />
    </div>
  );
}
