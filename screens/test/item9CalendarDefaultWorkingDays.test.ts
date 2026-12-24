/**
 * item 9 联调 · 第 1 项：MRP-09 日历屏默认周工作模式 `defaultWorkingDays` 逐日配置（无 jsdom 手法）。
 *
 * 覆盖：
 *  ① 纯模型：旧数据/缺省回显周一至周五；6 天工作制保留；7 天标签；前后端同口径校验
 *     （7 布尔、至少一天工作日）；新建/编辑 payload 提交 7 布尔；服务端 400 `details.field='defaultWorkingDays'`
 *     映射字段红字且不刷新；前端全 false 零请求；
 *  ② 弹窗元素树：7 个 Checkbox「周一…周日」勾选态回显 + 切换回调；字段红字；
 *  ③ 列表视图：日历表展示「默认工作日」列（旧数据回显周一至周五）；源码机检；
 *  ④ 反向探针：去掉「至少一天工作日」前端校验 → 本测试判红（复原后一致）。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Fragment, createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, type ApiClient } from '@mrp/api-client';
import {
  AlertDialog,
  Button,
  Checkbox,
  DataTable,
  Dialog,
  NumberInput,
  Select,
  TextField,
  type ResourceState,
} from '@mrp/ui';
import { MRP09CalendarView, CalendarFormDialog } from '@mrp/screens/mrp/MRP09Calendar';
import {
  CALENDAR_WEEKDAY_LABELS,
  DEFAULT_CALENDAR_WORKING_DAYS,
  EMPTY_CALENDAR_FORM,
  buildCalendarPayload,
  calendarToFormValues,
  formatCalendarWorkingDays,
  normalizeDefaultWorkingDays,
  submitCalendar,
  validateCalendarForm,
  type ApiRequester,
  type CalendarFormValues,
  type CalendarRow,
} from '@mrp/screens/mrp/masterDataModel';

const SCREENS_DIR = resolve(import.meta.dirname, '../src/mrp');
const readSource = (name: string): string => readFileSync(join(SCREENS_DIR, name), 'utf8');

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => {
      const at = line.indexOf('//');
      return at > 0 && line[at - 1] !== ':' ? line.slice(0, at) : line;
    })
    .join('\n');
}

const SIX_DAY = [true, true, true, true, true, true, false] as const;
const ALL_OFF = [false, false, false, false, false, false, false] as const;

function ready<T>(data: T): ResourceState<T> {
  return { data, loading: false, unavailable: false, error: null, reload: () => undefined };
}

function createRequester(error?: ApiError): { requester: ApiRequester; calls: { path: string; options: unknown }[] } {
  const calls: { path: string; options: unknown }[] = [];
  const request = (async (path: string, options?: unknown) => {
    calls.push({ path, options });
    if (error) throw error;
    return {};
  }) as ApiClient['request'];
  return { requester: { request }, calls };
}

function values(overrides: Partial<CalendarFormValues> = {}): CalendarFormValues {
  return { code: 'CAL-6D', name: '六天工作制', defaultWorkingDays: [...SIX_DAY], ...overrides };
}

/* 元素树：只展开无 hook 的 MRP 组件；@mrp/ui 交互原语为边界组件（保留 props 供断言） */
const HOOK_BOUNDARY: ReadonlySet<unknown> = new Set([
  Button,
  Dialog,
  AlertDialog,
  Select,
  TextField,
  NumberInput,
  Checkbox,
  DataTable,
]);

function collectCheckboxes(node: ReactNode, out: ReactElement<Record<string, unknown>>[] = []): ReactElement<Record<string, unknown>>[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectCheckboxes(child, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === Checkbox) {
    out.push(el);
    return out;
  }
  if (el.type === Fragment) {
    collectCheckboxes(el.props.children as ReactNode, out);
    return out;
  }
  if (typeof el.type === 'function' && !HOOK_BOUNDARY.has(el.type)) {
    collectCheckboxes((el.type as (p: unknown) => ReactNode)(el.props), out);
    return out;
  }
  collectCheckboxes(el.props.children as ReactNode, out);
  collectCheckboxes(el.props.footer as ReactNode, out);
  return out;
}

describe('① 纯模型：回显 / 校验 / 载荷 / 服务端字段错误映射', () => {
  it('7 天标签与默认周一至周五；旧数据/缺省/非法长度回落周一至周五', () => {
    expect(CALENDAR_WEEKDAY_LABELS).toEqual(['周一', '周二', '周三', '周四', '周五', '周六', '周日']);
    expect(DEFAULT_CALENDAR_WORKING_DAYS).toEqual([true, true, true, true, true, false, false]);
    expect(normalizeDefaultWorkingDays(undefined)).toEqual([true, true, true, true, true, false, false]);
    expect(normalizeDefaultWorkingDays(null)).toEqual([true, true, true, true, true, false, false]);
    expect(normalizeDefaultWorkingDays([true, false])).toEqual([true, true, true, true, true, false, false]);
    expect(normalizeDefaultWorkingDays([true, true, true, true, true, true, false])).toEqual([...SIX_DAY]);
  });

  it('formatCalendarWorkingDays：旧数据回显「周一至周五」；六天「周一至周六」；非连续顿号；全 false「—」', () => {
    expect(formatCalendarWorkingDays(undefined)).toBe('周一至周五');
    expect(formatCalendarWorkingDays(DEFAULT_CALENDAR_WORKING_DAYS)).toBe('周一至周五');
    expect(formatCalendarWorkingDays(SIX_DAY)).toBe('周一至周六');
    expect(formatCalendarWorkingDays([true, false, true, false, true, false, false])).toBe('周一、周三、周五');
    expect(formatCalendarWorkingDays(ALL_OFF)).toBe('—');
  });

  it('新建默认值 = 周一至周五；编辑回显既有 7 日模式（旧数据缺省回落）', () => {
    expect(EMPTY_CALENDAR_FORM.defaultWorkingDays).toEqual([true, true, true, true, true, false, false]);
    const row: CalendarRow = { calendarId: 'CAL-1', code: 'CAL-1', name: '旧日历' };
    expect(calendarToFormValues(row).defaultWorkingDays).toEqual([true, true, true, true, true, false, false]);
    const six: CalendarRow = { ...row, defaultWorkingDays: [...SIX_DAY] };
    expect(calendarToFormValues(six).defaultWorkingDays).toEqual([...SIX_DAY]);
    // 返回副本，不与行对象共享数组
    const form = calendarToFormValues(six);
    expect(form.defaultWorkingDays).not.toBe(six.defaultWorkingDays);
  });

  it('前端校验与后端同口径：至少一天工作日 / 7 天长度 / 布尔元素；其余字段不动', () => {
    expect(validateCalendarForm(values())).toEqual({});
    expect(validateCalendarForm(values({ defaultWorkingDays: [...ALL_OFF] })).defaultWorkingDays).toBe(
      '默认工作日至少需要一天为工作日，否则提前期倒排无解。',
    );
    expect(
      validateCalendarForm(values({ defaultWorkingDays: [true, true, true] })).defaultWorkingDays,
    ).toContain('7 天');
    expect(
      validateCalendarForm(values({ defaultWorkingDays: ['true' as unknown as boolean, ...ALL_OFF.slice(1)] }))
        .defaultWorkingDays,
    ).toContain('布尔值');
    // 既有编码/名称校验保持
    expect(validateCalendarForm(values({ code: '', name: '' }))).toMatchObject({
      code: '日历编码必填。',
      name: '日历名称必填。',
    });
  });

  it('buildCalendarPayload 提交 7 布尔（trim code/name）', () => {
    expect(buildCalendarPayload(values({ code: ' CAL-6 ', name: ' 六天 ', defaultWorkingDays: [...SIX_DAY] }))).toEqual({
      code: 'CAL-6',
      name: '六天',
      defaultWorkingDays: [true, true, true, true, true, true, false],
    });
  });

  it('submitCalendar：新建 POST / 编辑 PUT 都带 defaultWorkingDays 7 布尔并在成功时刷新', async () => {
    const created = createRequester();
    const reload = vi.fn();
    const okCreate = await submitCalendar({
      request: created.requester,
      reload,
      values: values(),
      editingId: null,
    });
    expect(okCreate.ok).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(created.calls).toEqual([
      {
        path: '/api/v1/master/calendar',
        options: {
          method: 'POST',
          body: { code: 'CAL-6D', name: '六天工作制', defaultWorkingDays: [...SIX_DAY] },
        },
      },
    ]);

    const edited = createRequester();
    const reloadEdit = vi.fn();
    const okEdit = await submitCalendar({
      request: edited.requester,
      reload: reloadEdit,
      values: values({ name: '改名后' }),
      editingId: 'CAL-6D',
    });
    expect(okEdit.ok).toBe(true);
    expect(reloadEdit).toHaveBeenCalledTimes(1);
    expect(edited.calls[0]).toEqual({
      path: '/api/v1/master/calendar/CAL-6D',
      options: {
        method: 'PUT',
        body: { code: 'CAL-6D', name: '改名后', defaultWorkingDays: [...SIX_DAY] },
      },
    });
  });

  it('前端全 false：校验拦截零请求、不刷新', async () => {
    const { requester, calls } = createRequester();
    const reload = vi.fn();
    const outcome = await submitCalendar({
      request: requester,
      reload,
      values: values({ defaultWorkingDays: [...ALL_OFF] }),
      editingId: null,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.fieldErrors.defaultWorkingDays).toContain('至少需要一天为工作日');
    expect(outcome.error).toBeNull();
    expect(calls).toEqual([]);
    expect(reload).not.toHaveBeenCalled();
  });

  it('服务端 400 details.field=defaultWorkingDays → 字段红字（不刷新、不落全局错误）', async () => {
    const error = new ApiError(
      '/api/v1/master/calendar/CAL-6D',
      400,
      'VALIDATION_FAILED',
      '默认工作日至少需要一天为工作日，否则提前期倒排无解。',
      { field: 'defaultWorkingDays', code: 'NO_WORKING_DAY' },
    );
    const { requester } = createRequester(error);
    const reload = vi.fn();
    const outcome = await submitCalendar({
      request: requester,
      reload,
      values: values(),
      editingId: 'CAL-6D',
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.fieldErrors).toEqual({
      defaultWorkingDays: '默认工作日至少需要一天为工作日，否则提前期倒排无解。',
    });
    expect(outcome.error).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('② 弹窗（元素树 + SSR）：7 天逐日勾选回显、切换回调、字段红字', () => {
  const baseProps = {
    open: true,
    mode: 'edit' as const,
    fieldErrors: {},
    error: null,
    submitting: false,
    onChange: () => undefined,
    onCancel: () => undefined,
    onSubmit: () => undefined,
  };

  it('渲染「周一…周日」7 个 Checkbox，勾选态回显 values.defaultWorkingDays', () => {
    const onToggleWorkingDay = vi.fn();
    const tree = createElement(CalendarFormDialog as never, {
      ...baseProps,
      values: values({ defaultWorkingDays: [...SIX_DAY] }),
      onToggleWorkingDay,
    } as never);
    const checkboxes = collectCheckboxes(tree);
    expect(checkboxes).toHaveLength(7);
    expect(checkboxes.map((c) => c.props.label)).toEqual(['周一', '周二', '周三', '周四', '周五', '周六', '周日']);
    expect(checkboxes.map((c) => c.props.checked)).toEqual([true, true, true, true, true, true, false]);
    // 切换周六为 false（事件形态同元件 Checkbox）
    (checkboxes[5]!.props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: false } });
    expect(onToggleWorkingDay).toHaveBeenCalledWith(5, false);

    const html = renderToStaticMarkup(tree);
    expect(html).toContain('默认周工作模式（周一至周日逐日配置，至少一天工作日）');
    for (const label of ['周一', '周二', '周三', '周四', '周五', '周六', '周日']) {
      expect(html).toContain(label);
    }
  });

  it('字段红字 role=alert 显示 defaultWorkingDays 服务端消息', () => {
    const html = renderToStaticMarkup(
      createElement(CalendarFormDialog as never, {
        ...baseProps,
        values: values({ defaultWorkingDays: [...ALL_OFF] }),
        fieldErrors: { defaultWorkingDays: '默认工作日至少需要一天为工作日，否则提前期倒排无解。' },
        onToggleWorkingDay: () => undefined,
      } as never),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('默认工作日至少需要一天为工作日，否则提前期倒排无解。');
    expect(html).toContain('data-field="defaultWorkingDays"');
  });
});

describe('③ 日历列表视图与源码机检', () => {
  it('列表新增「默认工作日」列：旧数据缺省回显周一至周五、自定义六天回显周一至周六', () => {
    const calendars: CalendarRow[] = [
      { calendarId: 'CAL-OLD', code: 'CAL-OLD', name: '旧日历' },
      { calendarId: 'CAL-6D', code: 'CAL-6D', name: '六天', defaultWorkingDays: [...SIX_DAY] },
    ];
    const tree = createElement(MRP09CalendarView as never, {
      state: ready({
        calendars: { items: calendars, total: 2 },
        exceptions: { items: [], total: 0 },
      }),
      canWrite: true,
      notice: null,
      onOpenCalendarCreate: () => undefined,
      onOpenCalendarEdit: () => undefined,
      onOpenCalendarStop: () => undefined,
      onOpenExceptionCreate: () => undefined,
      onOpenExceptionEdit: () => undefined,
      onOpenExceptionStop: () => undefined,
    } as never);
    const html = renderToStaticMarkup(tree);
    const table = collectTables(tree)[0]!;
    expect((table.props.columns as readonly { label: string }[]).map((c) => c.label)).toContain('默认工作日');
    const rows = table.props.rows as readonly { id: string; defaultWorkingDays: string }[];
    expect(rows.find((r) => r.id === 'CAL-OLD')?.defaultWorkingDays).toBe('周一至周五');
    expect(rows.find((r) => r.id === 'CAL-6D')?.defaultWorkingDays).toBe('周一至周六');
    expect(html).toContain('默认工作日按周一至周日逐日配置');
  });

  it('源码机检：MRP09 使用 7 天标签、提交/字段错误回路、保留既有 CRUD/权限/例外；反向探针判红', () => {
    const src = stripComments(readSource('MRP09Calendar.tsx'));
    const model = stripComments(readSource('masterDataModel.ts'));
    const wired = (s: string): boolean =>
      s.includes('CALENDAR_WEEKDAY_LABELS.map') &&
      s.includes('onToggleWorkingDay') &&
      s.includes('fieldErrors.defaultWorkingDays') &&
      s.includes('defaultWorkingDays: formatCalendarWorkingDays');
    expect(wired(src)).toBe(true);
    expect(src).toContain('PERM_WRITE_MASTERDATA');
    expect(src).toContain('CalendarExceptionFormDialog');
    expect(src).toContain('CalendarStopDialog');
    expect(model).toContain('defaultWorkingDays: values.defaultWorkingDays.map');
    expect(model).toContain('默认工作日至少需要一天为工作日，否则提前期倒排无解。');
    // 反向探针：把 7 天标签渲染换成单文本（失去逐日勾选）→ 机检判红
    const corrupted = src.replace('CALENDAR_WEEKDAY_LABELS.map', '["周一"].map');
    expect(corrupted).not.toBe(src);
    expect(wired(corrupted)).toBe(false);
  });

  it('反向探针：从前端校验去掉「至少一天工作日」→ 本测试判红（复原后恢复）', () => {
    const model = readSource('masterDataModel.ts');
    const check = (source: string): boolean =>
      source.includes("!workingDays.some((day) => day === true)") &&
      source.includes('默认工作日至少需要一天为工作日，否则提前期倒排无解。');
    expect(check(model)).toBe(true);
    const corrupted = model.replace('!workingDays.some((day) => day === true)', 'false');
    expect(corrupted).not.toBe(model);
    expect(check(corrupted)).toBe(false);
  });
});

/* 本地极简元素树收集（用于直取 DataTable props） */
function collectTables(node: ReactNode, out: ReactElement<Record<string, unknown>>[] = []): ReactElement<Record<string, unknown>>[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectTables(child, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === DataTable) {
    out.push(el);
    return out;
  }
  if (el.type === Fragment) {
    collectTables(el.props.children as ReactNode, out);
    return out;
  }
  if (typeof el.type === 'function' && !HOOK_BOUNDARY.has(el.type)) {
    collectTables((el.type as (p: unknown) => ReactNode)(el.props), out);
    return out;
  }
  collectTables(el.props.children as ReactNode, out);
  collectTables(el.props.footer as ReactNode, out);
  return out;
}
