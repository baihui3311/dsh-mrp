/**
 * 界面语言上下文 —— P-02 多语言。
 *
 * 组织级 / 用户级语言偏好；切换后界面文案同步变化。
 * 缺键时回退中文基线，**绝不报错、绝不显示空白**（PRD 5.2.2）。
 *
 * ⚠️ 本模块**不依赖 `@mrp/core`**（UI 层禁止从领域包桶导入，
 * 桶会拖进 `node:crypto` 致整页卸载且控制台不报错）。
 */
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  DEFAULT_LOCALE,
  LOCALE_LABEL,
  SUPPORTED_LOCALES,
  isSupportedLocale,
  translate,
  type LocaleCode,
  type MessageKey,
} from './locales';

const STORAGE_KEY = 'bhmrp.locale';

export interface LocaleContextValue {
  readonly locale: LocaleCode;
  readonly setLocale: (next: LocaleCode) => void;
  readonly t: (key: MessageKey) => string;
  readonly options: readonly { value: LocaleCode; label: string }[];
}

const LocaleContext = createContext<LocaleContextValue | null>(null);

function readInitialLocale(): LocaleCode {
  if (typeof window === 'undefined') return DEFAULT_LOCALE;
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (isSupportedLocale(stored)) return stored;
  } catch {
    /* localStorage 不可用（隐私模式等）：回退默认，不抛错 */
  }
  return DEFAULT_LOCALE;
}

export interface LocaleProviderProps {
  readonly children: ReactNode;
  /** 服务端下发的语言（优先级高于本地存储） */
  readonly initialLocale?: LocaleCode;
  /** 语言变更回调（用于回写服务端用户偏好） */
  readonly onLocaleChange?: (next: LocaleCode) => void;
}

export function LocaleProvider({ children, initialLocale, onLocaleChange }: LocaleProviderProps) {
  const [locale, setLocaleState] = useState<LocaleCode>(() => initialLocale ?? readInitialLocale());

  useEffect(() => {
    if (initialLocale && isSupportedLocale(initialLocale)) setLocaleState(initialLocale);
  }, [initialLocale]);

  const value = useMemo<LocaleContextValue>(
    () => ({
      locale,
      setLocale: (next) => {
        if (!isSupportedLocale(next)) return;
        setLocaleState(next);
        try {
          window.localStorage.setItem(STORAGE_KEY, next);
        } catch {
          /* 忽略：不影响切换本身 */
        }
        onLocaleChange?.(next);
      },
      t: (key) => translate(locale, key),
      options: SUPPORTED_LOCALES.map((value) => ({ value, label: LOCALE_LABEL[value] })),
    }),
    [locale, onLocaleChange],
  );

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

/** 取语言上下文；未包裹 Provider 时回退默认语言（不抛错，避免整页卸载） */
export function useLocale(): LocaleContextValue {
  const ctx = useContext(LocaleContext);
  if (ctx) return ctx;
  return {
    locale: DEFAULT_LOCALE,
    setLocale: () => {},
    t: (key) => translate(DEFAULT_LOCALE, key),
    options: SUPPORTED_LOCALES.map((value) => ({ value, label: LOCALE_LABEL[value] })),
  };
}
