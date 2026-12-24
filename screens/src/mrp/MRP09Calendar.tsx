/**
 * MRP-09 · 工作日历（`04` §MRP-09-calendar，PRD 5.3.4 / 7.6；item 26 主数据维护面）。
 * 路由 `/master/calendar`。例外优先于默认工作日；倒排只数工作日且必须应用例外。
 *
 * 写入口：日历 `POST/PUT/DELETE /api/v1/master/calendar[/{calendarId}]`；
 * 例外 `POST/PUT/DELETE /api/v1/master/calendar/exceptions[/{exceptionId}]`
 * （DELETE = voided=1，从列表消失不可恢复）。权限位 `write-masterdata`。
 * e123 修正：例外补「所属日历」列。
 * item 9 联调：默认周工作模式 `defaultWorkingDays` 逐日 7 天可勾选（旧数据/缺省回显周一至周五；
 * 新建/编辑提交 7 布尔；前端与后端同口径「至少一天工作日」；服务端 400 `details.field='defaultWorkingDays'`
 * 映射到字段红字）。
 * Q4：同一日历同日例外前端拦截 + 后端 409 `details.field='date'` 映射字段级红字。
 */
import { useState } from 'react';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  Checkbox,
  DataState,
  DataTable,
  PageHeader,
  Select,
  TextField,
  useResource,
  type DataColumn,
  type DataRow,
  type ResourceState,
} from '@mrp/ui';
import { ApiError, createApiClient } from '@mrp/api-client';
import {
  EMPTY_CALENDAR_EXCEPTION_FORM,
  EMPTY_CALENDAR_FORM,
  CALENDAR_WEEKDAY_LABELS,
  MASTER_CALENDAR_PATH,
  PERM_WRITE_MASTERDATA,
  calendarExceptionPath,
  calendarExceptionToFormValues,
  calendarPath,
  calendarToFormValues,
  canWrite,
  formatCalendarWorkingDays,
  outcomeToError,
  stopCalendar,
  stopCalendarException,
  submitCalendar,
  submitCalendarException,
  type ApiRequester,
  type CalendarExceptionFormValues,
  type CalendarExceptionRow,
  type CalendarFormValues,
  type CalendarRow,
} from './masterDataModel';
import { FieldError, FormDialog, PermissionHint, RowActions, StopConfirmDialog } from './masterDataUi';
import { useLicenseReadOnly } from './excelImportUi';

const client = createApiClient();

export const CALENDAR_READ_PATH = `${MASTER_CALENDAR_PATH}?page=1&pageSize=200`;

interface CalendarData {
  calendars: { items: CalendarRow[]; total: number };
  exceptions: { items: CalendarExceptionRow[]; total: number };
}

export interface MRP09CalendarProps {
  readonly permissions?: readonly string[];
  readonly readOnly?: boolean;
  readonly request?: ApiRequester;
}

function calendarLabel(calendarId: string, calendars: readonly CalendarRow[]): string {
  const calendar = calendars.find((c) => c.calendarId === calendarId);
  return calendar ? `${calendar.code} · ${calendar.name}` : '—';
}

interface CalendarViewProps {
  readonly state: ResourceState<CalendarData>;
  readonly canWrite: boolean;
  readonly readOnly?: boolean;
  readonly notice: string | null;
  readonly onOpenCalendarCreate: () => void;
  readonly onOpenCalendarEdit: (row: CalendarRow) => void;
  readonly onOpenCalendarStop: (row: CalendarRow) => void;
  readonly onOpenExceptionCreate: () => void;
  readonly onOpenExceptionEdit: (row: CalendarExceptionRow) => void;
  readonly onOpenExceptionStop: (row: CalendarExceptionRow) => void;
}

export function MRP09CalendarView({
  state,
  canWrite: writable,
  readOnly = false,
  notice,
  onOpenCalendarCreate,
  onOpenCalendarEdit,
  onOpenCalendarStop,
  onOpenExceptionCreate,
  onOpenExceptionEdit,
  onOpenExceptionStop,
}: CalendarViewProps) {
  const calendarColumns: DataColumn[] = [
    { key: 'code', label: '日历编码', type: 'title' },
    { key: 'name', label: '日历名称', type: 'text' },
    { key: 'defaultWorkingDays', label: '默认工作日', type: 'text' },
    ...(writable ? [{ key: 'actions', label: '操作', type: 'text' as const }] : []),
  ];
  const exceptionColumns: DataColumn[] = [
    { key: 'calendar', label: '所属日历', type: 'text' },
    { key: 'date', label: '日期', type: 'title' },
    { key: 'isWorkingDay', label: '是否工作日', type: 'tag' },
    { key: 'name', label: '例外名称', type: 'text' },
    ...(writable ? [{ key: 'actions', label: '操作', type: 'text' as const }] : []),
  ];
  return (
    <div className="mrp-page">
      <PageHeader title="工作日历" subtitle="例外优先于默认工作日；同一组织同一天只能有一条例外。" />
      {notice ? (
        <Badge tone="success" role="status">
          {notice}
        </Badge>
      ) : null}
      {!writable ? <PermissionHint permission={PERM_WRITE_MASTERDATA} readOnly={readOnly} /> : null}
      <Card>
        <CardHeader
          title="日历"
          description="默认工作日按周一至周日逐日配置，至少保留一天；未配置时默认周一至周五。例外优先于默认工作日。"
          action={
            writable ? (
              <Button variant="primary" onClick={onOpenCalendarCreate}>
                新增日历
              </Button>
            ) : null
          }
        />
        <CardContent>
          <DataState state={state} hasData={(d) => d.calendars.items.length > 0} emptyTitle="暂无日历" emptyText="当前组织没有工作日历。">
            {(data) => (
              <DataTable
                title="日历"
                editable={false}
                columns={calendarColumns}
                rows={data.calendars.items.map((c): DataRow => ({
                  id: c.calendarId,
                  code: c.code,
                  name: c.name,
                  defaultWorkingDays: formatCalendarWorkingDays(c.defaultWorkingDays),
                  actions: writable ? (
                    <RowActions
                      actions={[
                        { key: 'edit', label: '编辑', onClick: () => onOpenCalendarEdit(c) },
                        { key: 'stop', label: '停用', onClick: () => onOpenCalendarStop(c) },
                      ]}
                    />
                  ) : null,
                }))}
              />
            )}
          </DataState>
        </CardContent>
      </Card>
      <Card>
        <CardHeader
          title="日历例外"
          description="法定节假日为非工作日，调休上班为工作日；同一日历同一天只能一条活动例外。"
          action={
            writable ? (
              <Button variant="secondary" onClick={onOpenExceptionCreate}>
                新增例外
              </Button>
            ) : null
          }
        />
        <CardContent>
          <DataState state={state} hasData={(d) => d.exceptions.items.length > 0} emptyTitle="暂无例外" emptyText="当前没有日历例外。">
            {(data) => (
              <DataTable
                title="日历例外"
                editable={false}
                tagTones={{ 工作日: 'green', 非工作日: 'gray' }}
                columns={exceptionColumns}
                rows={data.exceptions.items.map((e): DataRow => ({
                  id: e.exceptionId,
                  calendar: calendarLabel(e.calendarId, data.calendars.items),
                  date: e.date,
                  isWorkingDay: e.isWorkingDay ? '工作日' : '非工作日',
                  name: e.name,
                  actions: writable ? (
                    <RowActions
                      actions={[
                        { key: 'edit', label: '编辑', onClick: () => onOpenExceptionEdit(e) },
                        { key: 'stop', label: '停用', onClick: () => onOpenExceptionStop(e) },
                      ]}
                    />
                  ) : null,
                }))}
              />
            )}
          </DataState>
        </CardContent>
      </Card>
    </div>
  );
}

export interface CalendarFormDialogProps {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly values: CalendarFormValues;
  readonly fieldErrors: Record<string, string>;
  readonly error: ApiError | null;
  readonly submitting: boolean;
  readonly onChange: (field: 'code' | 'name', value: string) => void;
  readonly onToggleWorkingDay: (index: number, checked: boolean) => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}

export function CalendarFormDialog({
  open,
  mode,
  values,
  fieldErrors,
  error,
  submitting,
  onChange,
  onToggleWorkingDay,
  onCancel,
  onSubmit,
}: CalendarFormDialogProps) {
  return (
    <FormDialog
      open={open}
      title={mode === 'create' ? '新增工作日历' : '编辑工作日历'}
      description="日历编码组织内唯一且不超过 64 个字符；默认周工作模式按周一至周日逐日勾选，至少保留一天工作日。"
      submitLabel={mode === 'create' ? '创建日历' : '保存修改'}
      submitting={submitting}
      error={error}
      onCancel={onCancel}
      onSubmit={onSubmit}
    >
      <TextField
        label="日历编码（必填，组织内唯一，≤64）"
        value={values.code}
        maxLength={64}
        error={fieldErrors.code}
        aria-invalid={fieldErrors.code ? true : undefined}
        onChange={(event) => onChange('code', event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      <TextField
        label="日历名称（必填）"
        value={values.name}
        error={fieldErrors.name}
        aria-invalid={fieldErrors.name ? true : undefined}
        onChange={(event) => onChange('name', event.target.value)}
      />
      <fieldset
        className="mrp-calendar-working-days"
        data-field="defaultWorkingDays"
        aria-invalid={fieldErrors.defaultWorkingDays ? true : undefined}
        style={{ border: 0, padding: 0, margin: 0, display: 'grid', gap: 6 }}
      >
        <legend className="mrp-calendar-working-days__legend" style={{ fontSize: 12, fontWeight: 500, marginBottom: 4 }}>
          默认周工作模式（周一至周日逐日配置，至少一天工作日）
        </legend>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
          {CALENDAR_WEEKDAY_LABELS.map((label, index) => (
            <Checkbox
              key={label}
              label={label}
              checked={values.defaultWorkingDays[index] === true}
              onChange={(event) => onToggleWorkingDay(index, event.target.checked)}
            />
          ))}
        </div>
        <FieldError message={fieldErrors.defaultWorkingDays} />
      </fieldset>
    </FormDialog>
  );
}

export interface CalendarExceptionFormDialogProps {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly values: CalendarExceptionFormValues;
  readonly fieldErrors: Record<string, string>;
  readonly error: ApiError | null;
  readonly submitting: boolean;
  readonly calendars: readonly CalendarRow[];
  readonly onChange: (field: keyof CalendarExceptionFormValues, value: string | boolean) => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}

export function CalendarExceptionFormDialog({
  open,
  mode,
  values,
  fieldErrors,
  error,
  submitting,
  calendars,
  onChange,
  onCancel,
  onSubmit,
}: CalendarExceptionFormDialogProps) {
  return (
    <FormDialog
      open={open}
      title={mode === 'create' ? '新增日历例外' : '编辑日历例外'}
      description="同一日历同一天只能有一条活动例外；重复时系统会拦截并提示修改日期。"
      submitLabel={mode === 'create' ? '创建例外' : '保存修改'}
      submitting={submitting}
      error={error}
      onCancel={onCancel}
      onSubmit={onSubmit}
    >
      <Select
        label="所属日历（必填）"
        options={calendars.map((c) => ({ value: c.calendarId, label: `${c.code} · ${c.name}` }))}
        value={values.calendarId}
        placeholder="选择工作日历"
        error={fieldErrors.calendarId}
        onChange={(value) => onChange('calendarId', value)}
      />
      <TextField
        label="日期（YYYY-MM-DD，必填；同一日历同一天只能一条）"
        placeholder="2027-02-05"
        value={values.date}
        error={fieldErrors.date}
        aria-invalid={fieldErrors.date ? true : undefined}
        onChange={(event) => onChange('date', event.target.value)}
        autoComplete="off"
      />
      <Checkbox
        label="是否工作日"
        description="法定节假日为非工作日（不勾选）；调休上班为工作日（勾选）。"
        checked={values.isWorkingDay}
        error={fieldErrors.isWorkingDay}
        onChange={(event) => onChange('isWorkingDay', event.target.checked)}
      />
      <TextField
        label="例外名称（必填）"
        placeholder="例如 春节假期 / 国庆调休上班"
        value={values.name}
        error={fieldErrors.name}
        aria-invalid={fieldErrors.name ? true : undefined}
        onChange={(event) => onChange('name', event.target.value)}
      />
    </FormDialog>
  );
}

export interface CalendarStopDialogProps {
  readonly open: boolean;
  readonly kind: 'calendar' | 'exception';
  readonly calendar?: CalendarRow | null;
  readonly exception?: CalendarExceptionRow | null;
  readonly calendars?: readonly CalendarRow[];
  readonly error: ApiError | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void | Promise<unknown>;
}

export function CalendarStopDialog({
  open,
  kind,
  calendar = null,
  exception = null,
  calendars = [],
  error,
  onCancel,
  onConfirm,
}: CalendarStopDialogProps) {
  const description =
    kind === 'calendar'
      ? `确认停用日历「${calendar ? `${calendar.code} · ${calendar.name}` : ''}」？停用后该日历及其例外日将从列表消失且不可恢复；引用该日历的运算参数需另行调整。`
      : `确认停用例外「${exception ? `${calendarLabel(exception.calendarId, calendars)} / ${exception.date} ${exception.name}` : ''}」？停用后该例外从列表消失且不可恢复。`;
  return (
    <StopConfirmDialog
      open={open}
      title={kind === 'calendar' ? '停用工作日历' : '停用日历例外'}
      description={description}
      confirmLabel="确认停用"
      danger
      error={error}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}

export function MRP09Calendar({ permissions, readOnly: readOnlyProp, request }: MRP09CalendarProps = {}) {
  const readOnlyFromContext = useLicenseReadOnly();
  const readOnly = readOnlyProp ?? readOnlyFromContext;
  const requester: ApiRequester = request ?? client;
  const res = useResource<CalendarData>(() => requester.request(CALENDAR_READ_PATH), []);
  const writable = canWrite(permissions, PERM_WRITE_MASTERDATA) && !readOnly;
  const calendars = res.data?.calendars.items ?? [];
  const exceptions = res.data?.exceptions.items ?? [];

  const [calendarEditor, setCalendarEditor] = useState<{ mode: 'create' | 'edit'; row: CalendarRow | null } | null>(null);
  const [calendarValues, setCalendarValues] = useState<CalendarFormValues>(EMPTY_CALENDAR_FORM);
  const [calendarFieldErrors, setCalendarFieldErrors] = useState<Record<string, string>>({});
  const [calendarError, setCalendarError] = useState<ApiError | null>(null);
  const [calendarSubmitting, setCalendarSubmitting] = useState(false);

  const [exceptionEditor, setExceptionEditor] = useState<{
    mode: 'create' | 'edit';
    row: CalendarExceptionRow | null;
  } | null>(null);
  const [exceptionValues, setExceptionValues] = useState<CalendarExceptionFormValues>(EMPTY_CALENDAR_EXCEPTION_FORM);
  const [exceptionFieldErrors, setExceptionFieldErrors] = useState<Record<string, string>>({});
  const [exceptionError, setExceptionError] = useState<ApiError | null>(null);
  const [exceptionSubmitting, setExceptionSubmitting] = useState(false);

  const [stopTarget, setStopTarget] = useState<
    | { kind: 'calendar'; row: CalendarRow }
    | { kind: 'exception'; row: CalendarExceptionRow }
    | null
  >(null);
  const [stopError, setStopError] = useState<ApiError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  function openCalendarCreate() {
    setCalendarValues({
      ...EMPTY_CALENDAR_FORM,
      defaultWorkingDays: [...EMPTY_CALENDAR_FORM.defaultWorkingDays],
    });
    setCalendarFieldErrors({});
    setCalendarError(null);
    setCalendarEditor({ mode: 'create', row: null });
  }
  function openCalendarEdit(row: CalendarRow) {
    setCalendarValues(calendarToFormValues(row));
    setCalendarFieldErrors({});
    setCalendarError(null);
    setCalendarEditor({ mode: 'edit', row });
  }
  function closeCalendarEditor() {
    if (calendarSubmitting) return;
    setCalendarEditor(null);
    setCalendarFieldErrors({});
    setCalendarError(null);
  }
  function changeCalendarField(field: 'code' | 'name', value: string) {
    setCalendarValues((v) => ({ ...v, [field]: value }));
    setCalendarFieldErrors((e) => ({ ...e, [field]: '' }));
  }
  function toggleCalendarWorkingDay(index: number, checked: boolean) {
    setCalendarValues((v) => {
      const next = [...v.defaultWorkingDays];
      next[index] = checked;
      return { ...v, defaultWorkingDays: next };
    });
    setCalendarFieldErrors((e) => ({ ...e, defaultWorkingDays: '' }));
  }
  async function submitCalendarForm() {
    if (!calendarEditor) return;
    setCalendarError(null);
    setCalendarSubmitting(true);
    const editingId = calendarEditor.mode === 'edit' && calendarEditor.row ? calendarEditor.row.calendarId : null;
    const outcome = await submitCalendar({
      request: requester,
      reload: res.reload,
      values: calendarValues,
      editingId,
      editingRow: calendarEditor.row,
      calendars,
    });
    setCalendarSubmitting(false);
    if (!outcome.ok) {
      setCalendarFieldErrors(outcome.fieldErrors);
      setCalendarError(outcome.error);
      return;
    }
    setCalendarFieldErrors({});
    setCalendarEditor(null);
    setNotice(editingId === null ? '工作日历已创建，列表已刷新。' : '工作日历已保存，列表已刷新。');
  }

  function openExceptionCreate() {
    setExceptionValues({ ...EMPTY_CALENDAR_EXCEPTION_FORM, calendarId: calendars[0]?.calendarId ?? '' });
    setExceptionFieldErrors({});
    setExceptionError(null);
    setExceptionEditor({ mode: 'create', row: null });
  }
  function openExceptionEdit(row: CalendarExceptionRow) {
    setExceptionValues(calendarExceptionToFormValues(row));
    setExceptionFieldErrors({});
    setExceptionError(null);
    setExceptionEditor({ mode: 'edit', row });
  }
  function closeExceptionEditor() {
    if (exceptionSubmitting) return;
    setExceptionEditor(null);
    setExceptionFieldErrors({});
    setExceptionError(null);
  }
  function changeExceptionField(field: keyof CalendarExceptionFormValues, value: string | boolean) {
    setExceptionValues((v) => ({ ...v, [field]: value }));
    setExceptionFieldErrors((e) => ({ ...e, [field]: '' }));
  }
  async function submitExceptionForm() {
    if (!exceptionEditor) return;
    setExceptionError(null);
    setExceptionSubmitting(true);
    const editingId = exceptionEditor.mode === 'edit' && exceptionEditor.row ? exceptionEditor.row.exceptionId : null;
    const outcome = await submitCalendarException({
      request: requester,
      reload: res.reload,
      values: exceptionValues,
      editingId,
      editingRow: exceptionEditor.row,
      calendars,
      exceptions,
    });
    setExceptionSubmitting(false);
    if (!outcome.ok) {
      setExceptionFieldErrors(outcome.fieldErrors);
      setExceptionError(outcome.error);
      return;
    }
    setExceptionFieldErrors({});
    setExceptionEditor(null);
    setNotice(editingId === null ? '日历例外已创建，列表已刷新。' : '日历例外已保存，列表已刷新。');
  }

  async function confirmStop() {
    if (!stopTarget) return;
    setStopError(null);
    const outcome =
      stopTarget.kind === 'calendar'
        ? await stopCalendar(requester, stopTarget.row.calendarId, res.reload)
        : await stopCalendarException(requester, stopTarget.row.exceptionId, res.reload);
    if (!outcome.ok) {
      const error = outcomeToError(
        outcome,
        stopTarget.kind === 'calendar'
          ? calendarPath(stopTarget.row.calendarId)
          : calendarExceptionPath(stopTarget.row.exceptionId),
      );
      setStopError(error);
      throw error;
    }
    setNotice(stopTarget.kind === 'calendar' ? '工作日历已停用。' : '日历例外已停用。');
    setStopTarget(null);
  }

  return (
    <>
      <MRP09CalendarView
        state={res}
        canWrite={writable}
        readOnly={readOnly}
        notice={notice}
        onOpenCalendarCreate={openCalendarCreate}
        onOpenCalendarEdit={openCalendarEdit}
        onOpenCalendarStop={(row) => {
          setStopError(null);
          setStopTarget({ kind: 'calendar', row });
        }}
        onOpenExceptionCreate={openExceptionCreate}
        onOpenExceptionEdit={openExceptionEdit}
        onOpenExceptionStop={(row) => {
          setStopError(null);
          setStopTarget({ kind: 'exception', row });
        }}
      />
      <CalendarFormDialog
        open={calendarEditor !== null}
        mode={calendarEditor?.mode ?? 'create'}
        values={calendarValues}
        fieldErrors={calendarFieldErrors}
        error={calendarError}
        submitting={calendarSubmitting}
        onChange={changeCalendarField}
        onToggleWorkingDay={toggleCalendarWorkingDay}
        onCancel={closeCalendarEditor}
        onSubmit={() => {
          void submitCalendarForm();
        }}
      />
      <CalendarExceptionFormDialog
        open={exceptionEditor !== null}
        mode={exceptionEditor?.mode ?? 'create'}
        values={exceptionValues}
        fieldErrors={exceptionFieldErrors}
        error={exceptionError}
        submitting={exceptionSubmitting}
        calendars={calendars}
        onChange={changeExceptionField}
        onCancel={closeExceptionEditor}
        onSubmit={() => {
          void submitExceptionForm();
        }}
      />
      <CalendarStopDialog
        open={stopTarget !== null}
        kind={stopTarget?.kind ?? 'calendar'}
        calendar={stopTarget?.kind === 'calendar' ? stopTarget.row : null}
        exception={stopTarget?.kind === 'exception' ? stopTarget.row : null}
        calendars={calendars}
        error={stopError}
        onCancel={() => {
          setStopTarget(null);
          setStopError(null);
        }}
        onConfirm={confirmStop}
      />
    </>
  );
}
