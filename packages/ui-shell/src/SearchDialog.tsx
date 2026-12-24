/**
 * 全局搜索弹层（⌘K）—— 源自 S02 `src/App.tsx:214-259` 的 `SearchDialog`，**形态照搬、数据源与基础件换掉**。
 *
 * ## 三处改造（逐条可核）
 *
 * ① **数据源**：S02 搜的是壳内硬编码 `ENABLED_ITEMS`；这里搜装配层传进来的 `navItems`
 *    （= `buildMrpNavItems()` 的产出，已做完版本门禁与权限位过滤）。
 *    搜索池再排掉**版本门禁项**（`searchableNavItems`）：结果里每一项都该是「点了能到」的页面，
 *    把置灰项混进来，用户点下去什么也不会发生。
 *    注意这与「入口不隐式消失」不冲突 —— 那条口径管的是**导航里**照常列出并置灰（Rail 仍渲染它）。
 * ② **匹配字段**：S02 只匹配页面名；这里匹配**页面名或路由**（`matchesQuery`），
 *    因为 MRP 用户经常只记得 URL 片段（如 `inventory`、`bom`）。
 * ③ **基础件**：S02 用自家的 `DshDialog` / `DshInput`（`lib/kevinui/compat`）；
 *    这里用 MRP 既有的 `Dialog` / `TextField`（`@mrp/ui`）—— vendor 只读、且 MRP 的包装层带
 *    i18n 文案与 aria，迁 `Dsh*` 等于绕过 i18n 层重造一套（方案文档 §2.1 #26）。
 *
 * ## 照搬的交互细节
 *
 * - 打开即自动聚焦输入框；
 * - `Enter` 直达**第一条**结果（无结果时不跳，不静默吞掉）；
 * - 空关键词 = 列出全部可跳页面（不是空列表 —— 弹层开了却什么都没，用户不知道能干什么）；
 * - 无匹配时给诚实文案「没有匹配的页面，换个关键词试试。」，**不伪造结果**。
 *
 * S02 原件是冻结只读定稿，本文件是仓内副本，改动不回写 S02。
 */
import { useMemo, useState, type KeyboardEvent } from 'react';
import { Dialog, TextField, type NavItem } from '@mrp/ui';
import { groupLabelOf, matchesQuery, searchableNavItems } from './navGroups';
import shell from './shell.module.css';

export interface SearchDialogProps {
  readonly open: boolean;
  readonly navItems: readonly NavItem[];
  readonly onClose: () => void;
  readonly onNavigate: (to: string) => void;
}

export function SearchDialog({ open, navItems, onClose, onNavigate }: SearchDialogProps) {
  const [query, setQuery] = useState('');

  const pool = useMemo(() => searchableNavItems(navItems), [navItems]);
  const results = useMemo(
    () => pool.filter((item) => matchesQuery(item, query)),
    [pool, query],
  );

  const go = (to: string): void => {
    setQuery('');
    onNavigate(to);
  };

  const onInputKey = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const first = results[0];
    // 没有结果时**不跳**：既不乱跳，也不把空列表当成「可以回车」
    if (first) go(first.to);
  };

  return (
    <Dialog
      open={open}
      title="搜索与跳转"
      description="搜索页面 · ⌘K"
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <div className={shell.searchBody}>
        <TextField
          label="搜索页面"
          value={query}
          placeholder="如 库存、BOM、审计、/supply"
          autoFocus
          onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={onInputKey}
        />
        <div className={shell.searchList}>
          {results.map((item) => (
            <button
              key={item.key}
              type="button"
              className={shell.searchRow}
              onClick={() => go(item.to)}
            >
              <span>{item.label}</span>
              {/* 右侧显分组（PRD 原词）与路由，便于分辨同名的两条入口 */}
              <em>{[groupLabelOf(navItems, item.key), item.to].filter(Boolean).join(' · ')}</em>
            </button>
          ))}
          {!results.length ? <p className={shell.searchEmpty}>没有匹配的页面，换个关键词试试。</p> : null}
        </div>
      </div>
    </Dialog>
  );
}