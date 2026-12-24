/**
 * docs/89 · C-2 + 决策 6 · 外壳信号（许可 / 运算上下文 / 系统健康）的**三态收口**。
 *
 * 决策 6 原文（`30-output/plan/mrp-dual-edition/15-产品决策单.md`）：
 * 「收口为三态枚举（未知 / 正常 / 异常），**未知既不渲染门禁、也不当正常**；
 *   关键写操作**等服务端许可态到达后再启用按钮**」；理由是「用可空表达『未知』会让每个消费点
 * 各写一次 `?? ` 分支」。
 *
 * 落法（三态是**显式契约**，不是各处各写的 `??`）：
 *  - `ShellSignal = 'unknown' | 'ok' | 'error'`；
 *  - `ShellState<T>` = 三态 + 载荷（载荷可空）+ 异常说明；
 *  - `shellStateOf()` 是**唯一**归一点：外部仍可传旧的可空形态（`null` → 未知），
 *    但消费点（AppShell 的两种形态）只按 `signal` 分支，不再各写 `??`。
 *
 * 「未知」的行为（在渲染层钉死）：
 *  - 不渲染版本门禁（不把「没取到」当成「个人版」而误关功能）；
 *  - 不渲染「正常」徽标（不把「没取到」当成「正常」而误导）；
 *  - 破坏性写动作（清除示例数据）在许可态未知时**禁用**（等许可态到达再启用）。
 */
export type ShellSignal = 'unknown' | 'ok' | 'error';

export interface ShellState<T> {
  readonly signal: ShellSignal;
  /** 载荷：`ok` 时有值；`unknown` / `error` 时为 null */
  readonly value: T | null;
  /** 异常说明（仅 `error` 时有意义） */
  readonly message?: string;
}

/** 未知态 */
export function unknownState<T>(): ShellState<T> {
  return { signal: 'unknown', value: null };
}

/** 正常态 */
export function okState<T>(value: T): ShellState<T> {
  return { signal: 'ok', value };
}

/** 异常态 */
export function errorState<T>(message: string): ShellState<T> {
  return { signal: 'error', value: null, message };
}

/**
 * 唯一归一点：把「旧的可空传法」与「显式三态」统一成 `ShellState<T>`。
 *
 * - `undefined` / `null` → **未知**（不当正常）
 * - 显式 `ShellState` → 原样（尊重调用方的 `error` 态）
 * - 其它值 → 正常（载荷即值）
 */
export function shellStateOf<T>(
  input: T | ShellState<T> | null | undefined,
): ShellState<T> {
  if (input === null || input === undefined) return unknownState<T>();
  if (typeof input === 'object' && input !== null && 'signal' in input) {
    return input as ShellState<T>;
  }
  return okState(input as T);
}

/** 是否未知（不渲染门禁、不当正常） */
export function isUnknown<T>(state: ShellState<T>): boolean {
  return state.signal === 'unknown';
}

/** 是否正常 */
export function isOk<T>(state: ShellState<T>): boolean {
  return state.signal === 'ok';
}

/** 是否异常 */
export function isError<T>(state: ShellState<T>): boolean {
  return state.signal === 'error';
}

/** 正常态的载荷（非正常态返回 null） */
export function valueOf<T>(state: ShellState<T>): T | null {
  return state.signal === 'ok' ? state.value : null;
}
