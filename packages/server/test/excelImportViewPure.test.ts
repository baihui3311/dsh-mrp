/**
 * item 10 · M4 —— Excel 模板 / 解析器 / BOM 环检测 / A-8 区域格式纯函数单测。
 * 真实 HTTP 行为见 apps/personal/test/item10ExcelImportHttp.test.ts 与 item10ViewExportHttp.test.ts。
 */
import * as XLSX from 'xlsx';
import { describe, expect, it } from 'vitest';
import { DomainError } from '@mrp/core';
import {
  BOM_COLUMNS,
  BOM_TEMPLATE_LEGACY_VERSION,
  IMPORT_TEMPLATE_PROFILES,
  IMPORT_TEMPLATE_VERSION,
  FORECAST_COLUMNS,
  MATERIAL_COLUMNS,
  buildImportTemplate,
  findAnyBomCycle,
  findBomCyclePath,
  parseImportUpload,
  type ImportKind,
} from '../src/routes/excelImport';
import {
  VIEW_EXPORT_COLUMNS,
  VIEW_EXPORT_LOCALES,
  VIEW_EXPORT_VIEWS,
  formatLocaleDate,
  formatLocaleNumber,
  parseViewExportQuery,
  viewExportHeaders,
} from '../src/routes/viewExport';

function xlsxBase64(aoa: readonly (readonly unknown[])[], sheetName = 'Sheet1'): string {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(aoa as unknown[][]), sheetName);
  return (XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer).toString('base64');
}

function expectValidationError(fn: () => unknown, field: string, messagePart: string): void {
  try {
    fn();
    throw new Error('期望抛出 VALIDATION_FAILED，但没有抛出');
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    const domain = error as DomainError;
    expect(domain.code).toBe('VALIDATION_FAILED');
    expect((domain.details as { field?: string } | undefined)?.field).toBe(field);
    expect(domain.message).toContain(messagePart);
  }
}

const EXPECTED_HEADERS: Readonly<Record<ImportKind, readonly string[]>> = {
  // doc 57 · item 10：库存快照模板只有四列（快照号系统生成、日期取服务端当日 ⇒ 都不进表）
  inventory: ['物料编码', '即时库存', '在途数量', '已分配数量'],
  // doc 79 · SO-4：11 必填 + 选填非商务列（商务三件套不进模板）
  'sales-order': ['订单号', '行号', '物料编码', '客户编码', '订单数量', '请求交付日期', '订单日期', '销售单位', '基本单位', '换算率', '订单状态', '收货方', '收货地址', '联系人', '电话', '源单类型', '源单编号', '合同号', '项目号', '销售部门', '销售员', '优先级', '备注'],
  forecast: ['物料编码', '物料名称', '期间开始', '期间结束', '数量', '单位', '版本'],
  material: [
    '物料编码',
    '物料名称',
    '物料类型',
    '取得方式',
    '基本单位',
    '采购提前期',
    '制造提前期',
    '安全库存',
    '最小起订量',
    '包装倍数',
    '默认供应商编码',
  ],
  bom: ['BOM版本号', '父件编码', '生效日期', '失效日期', '子件编码', '用量', '损耗率', '偏置期(天)', '替代料编码'],
};

describe('三张模板：表头与列顺序一致、可被本实现解析、含填写说明', () => {
  it.each(['forecast', 'material', 'bom'] as const)('%s 模板：表头 = 约定列顺序', (kind) => {
    const template = buildImportTemplate(kind);
    expect(template.kind).toBe(kind);
    expect(template.fileName).toBe(
      kind === 'forecast' ? '预测导入模板.xlsx' : kind === 'material' ? '物料导入模板.xlsx' : 'BOM导入模板.xlsx',
    );
    expect(template.contentType).toContain('spreadsheetml');
    const expected = EXPECTED_HEADERS[kind];
    expect(template.headers).toEqual(expected);
    const columns = kind === 'forecast' ? FORECAST_COLUMNS : kind === 'material' ? MATERIAL_COLUMNS : BOM_COLUMNS;
    expect(columns.map((column) => column.header)).toEqual(expected);

    const buffer = Buffer.from(template.contentBase64, 'base64');
    expect(buffer.length).toBe(template.sizeBytes);
    const book = XLSX.read(buffer, { type: 'buffer' });
    expect(book.SheetNames[0]).toBe(
      kind === 'forecast' ? '预测数据' : kind === 'material' ? '物料数据' : 'BOM数据',
    );
    expect(book.SheetNames).toContain('填写说明');
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(book.Sheets[book.SheetNames[0]!]!, { header: 1, defval: '' });
    expect((aoa[0] ?? []).map((value) => String(value).trim())).toEqual(expected);
    expect(aoa.length).toBeGreaterThanOrEqual(2);
  });

  it.each(['forecast', 'material', 'bom'] as const)('%s 模板可被 parseImportUpload 解析（示例行 row=2）', (kind) => {
    const template = buildImportTemplate(kind);
    const parsed = parseImportUpload(kind, template.contentBase64, template.fileName);
    expect(parsed.rows.length).toBe(1);
    expect(parsed.rows[0]!.row).toBe(2);
  });
});

describe('文件级 400 校验：损坏 / 非法扩展名 / 缺表头 / 空表 / 缺数据行 / 多余列', () => {
  it('缺少 fileBase64 的解析 → field=file', () => {
    expectValidationError(() => parseImportUpload('material', ''), 'file', '文件内容为空');
  });

  it('非 .xlsx 扩展名 → field=file', () => {
    const base64 = xlsxBase64([EXPECTED_HEADERS.material]);
    expectValidationError(
      () => parseImportUpload('material', base64, 'materials.csv'),
      'file',
      '仅支持 .xlsx',
    );
  });

  it('损坏 / 非 xlsx 内容 → field=file', () => {
    const base64 = Buffer.from('this is not an xlsx file').toString('base64');
    expectValidationError(() => parseImportUpload('bom', base64, 'bom.xlsx'), 'file', '.xlsx');
  });

  it('表头不一致 / 缺表头 → field=file', () => {
    const base64 = xlsxBase64([
      ['物料编码', '物料名称'],
      ['M-1', '物料一'],
    ]);
    expectValidationError(() => parseImportUpload('material', base64), 'file', '表头与模板不一致');
  });

  it('空表 / 只有表头没有数据行 → field=file', () => {
    const headerOnly = xlsxBase64([EXPECTED_HEADERS.forecast]);
    expectValidationError(() => parseImportUpload('forecast', headerOnly), 'file', '表格为空');
    const entirelyEmpty = xlsxBase64([[]]);
    expectValidationError(() => parseImportUpload('forecast', entirelyEmpty), 'file', '缺少表头');
  });

  it('数据行列数超出表头 → 行级错误（extraCells）；多余空列不误报', () => {
    const base64 = xlsxBase64([
      EXPECTED_HEADERS.bom,
      // 九个表头列 + 第十列多余 → 才算「列数超出表头」（doc 38 §1 加了偏置列，这里同步补一格）
      ['V1', 'P', '2026-01-01', '', 'C', 1, 0, 0, '', 'EXTRA'],
    ]);
    const parsed = parseImportUpload('bom', base64, 'bom.xlsx');
    expect(parsed.rows[0]!.row).toBe(2);
    expect(parsed.rows[0]!.extraCells).toEqual(['EXTRA']);
  });

  it('doc 38 §1 · 旧 BOM 模板（无「偏置期(天)」列）仍按旧档位解析，偏置期缺省为 0', () => {
    const legacyHeader = EXPECTED_HEADERS.bom.filter((header) => header !== '偏置期(天)');
    const base64 = xlsxBase64([legacyHeader, ['V1', 'P', '2026-01-01', '', 'C', 1, 0, '']]);
    const parsed = parseImportUpload('bom', base64, 'bom-legacy.xlsx');
    expect(parsed.templateVersion).toBe(BOM_TEMPLATE_LEGACY_VERSION);
    expect(Object.keys(parsed.rows[0]!.values)).not.toContain('offsetDays');
  });

  it('doc 38 §1 · 当前模板带偏置期（含负值）可解析；表头缺列或多列仍判「表头与模板不一致」', () => {
    const base64 = xlsxBase64([
      EXPECTED_HEADERS.bom,
      ['V1', 'P', '2026-01-01', '', 'C', 1, 0, -3, ''],
      ['V1', 'P', '2026-01-01', '', 'D', 2, 0, 7, ''],
    ]);
    const parsed = parseImportUpload('bom', base64, 'bom.xlsx');
    expect(parsed.templateVersion).toBe(IMPORT_TEMPLATE_VERSION);
    expect(parsed.rows[0]!.values.offsetDays).toBe(-3);
    expect(parsed.rows[1]!.values.offsetDays).toBe(7);
    // 反向：把列序调换（等价于用户自己插列）必须判红，不得静默按名字对上
    const shuffled = xlsxBase64([[...EXPECTED_HEADERS.bom].reverse(), ['V1', 'P', '2026-01-01', '', 'C', 1, 0, 0, '']]);
    expectValidationError(() => parseImportUpload('bom', shuffled), 'file', '表头与模板不一致');
    // 旧模板又多出一列：既不属当前档也不属旧档 → 判红
    const legacyPlus = xlsxBase64([
      [...EXPECTED_HEADERS.bom.filter((header) => header !== '偏置期(天)'), '备注'],
      ['V1', 'P', '2026-01-01', '', 'C', 1, 0, '', 'x'],
    ]);
    expectValidationError(() => parseImportUpload('bom', legacyPlus), 'file', '表头与模板不一致');
  });

  it('机检：下发的模板里表头、模板版本行与旧档位兼容说明同批到位', () => {
    expect(IMPORT_TEMPLATE_PROFILES.bom?.map((profile) => profile.version)).toEqual([
      IMPORT_TEMPLATE_VERSION,
      BOM_TEMPLATE_LEGACY_VERSION,
    ]);
    const template = buildImportTemplate('bom');
    expect(template.templateVersion).toBe(IMPORT_TEMPLATE_VERSION);
    expect(template.headers).toEqual(EXPECTED_HEADERS.bom);
    const book = XLSX.read(Buffer.from(template.contentBase64, 'base64'), { type: 'buffer' });
    const text = book.SheetNames.flatMap((name) =>
      (XLSX.utils.sheet_to_json<unknown[]>(book.Sheets[name]!, { header: 1, defval: '' }) as unknown[][])
        .flat()
        .map((cell) => String(cell)),
    ).join('\n');
    expect(text).toContain('模板版本');
    expect(text).toContain(IMPORT_TEMPLATE_VERSION);
    expect(text).toContain('偏置期(天)');
    expect(text).toContain('旧模板兼容');
    // 示例行必须与表头等宽（少一格会让用户照着示例填出错位数据）
    const dataSheet = XLSX.utils.sheet_to_json<unknown[]>(book.Sheets['BOM数据']!, { header: 1, defval: '' }) as unknown[][];
    expect(dataSheet[1]!.length).toBe(EXPECTED_HEADERS.bom.length);
  });

  it('Excel 日期序列号会归一为 YYYY-MM-DD 文本（由行校验判真实日期 / 周一）', () => {
    const serial = XLSX.SSF.parse_date_code(46363); // 2026-12-07（周一）
    const base64 = xlsxBase64([
      EXPECTED_HEADERS.forecast,
      ['M-1', '物料一', serial.y + '-' + String(serial.m).padStart(2, '0') + '-' + String(serial.d).padStart(2, '0'), '', 10, '', ''],
    ]);
    const parsed = parseImportUpload('forecast', base64, 'f.xlsx');
    expect(parsed.rows[0]!.values.weekBucketStart).toBe('2026-12-07');
  });
});

describe('BOM 环检测纯函数', () => {
  it('findBomCyclePath 找到最短回边路径；无环返回 null', () => {
    const adjacency = new Map<string, string[]>([
      ['A', ['B']],
      ['B', ['C']],
      ['C', ['A', 'D']],
      ['D', []],
    ]);
    const path = findBomCyclePath(adjacency, 'B', 'A');
    expect(path).toEqual(['B', 'C', 'A']);
    expect(findBomCyclePath(adjacency, 'D', 'A')).toBeNull();
    expect(findAnyBomCycle(adjacency)).toEqual(['A', 'B', 'C', 'A']);
    expect(findAnyBomCycle(new Map([['A', ['B']], ['B', []]]))).toBeNull();
  });
});

describe('A-8 导出参数校验与区域格式', () => {
  it('view / runId / from-to / granularity / locale / format 参数口径', () => {
    const parsed = parseViewExportQuery(
      new URLSearchParams('view=grid&runId=RUN-1&from=2026-12-01&to=2026-12-31&granularity=month&locale=zh-TW&format=xlsx'),
    );
    expect(parsed).toMatchObject({
      view: 'grid',
      runId: 'RUN-1',
      from: '2026-12-01',
      to: '2026-12-31',
      granularity: 'month',
      locale: 'zh-TW',
      format: 'xlsx',
    });
    expect(parseViewExportQuery(new URLSearchParams('view=plans&runId=RUN-1'))).toMatchObject({
      granularity: null,
      locale: 'zh-CN',
      format: 'xlsx',
    });
    expect(parseViewExportQuery(new URLSearchParams('view=grid&runId=RUN-1'))).toMatchObject({
      granularity: 'week',
    });
    // 其它视图忽略 granularity（非法值也不报错）
    expect(parseViewExportQuery(new URLSearchParams('view=issues&runId=RUN-1&granularity=bogus'))).toMatchObject({
      view: 'issues',
      granularity: null,
    });
  });

  it.each([
    ['', 'view'],
    ['view=bogus&runId=RUN-1', 'view'],
    ['view=plans', 'runId'],
    ['view=plans&runId=RUN-1&from=2026-02-30', 'from'],
    ['view=plans&runId=RUN-1&to=2026-13-01', 'to'],
    ['view=plans&runId=RUN-1&from=2026-12-31&to=2026-12-01', 'from'],
    ['view=grid&runId=RUN-1&granularity=quarter', 'granularity'],
    ['view=plans&runId=RUN-1&locale=fr-FR', 'locale'],
    ['view=plans&runId=RUN-1&format=csv', 'format'],
  ])('非法参数 %s → 400 field=%s', (queryString, field) => {
    expectValidationError(
      () => parseViewExportQuery(new URLSearchParams(queryString)),
      field,
      '',
    );
  });

  it('from > to 的 400 details 同时指向 from / to', () => {
    try {
      parseViewExportQuery(new URLSearchParams('view=plans&runId=R&from=2026-12-31&to=2026-12-01'));
      throw new Error('未抛错');
    } catch (error) {
      const details = (error as DomainError).details as { field?: string; fields?: string[] };
      expect(details.field).toBe('from');
      expect(details.fields).toEqual(['from', 'to']);
    }
  });

  it('三语表头逐列映射完整（五视图全部列三种语言都有非空标签且彼此可区分）', () => {
    for (const view of VIEW_EXPORT_VIEWS) {
      const columns = VIEW_EXPORT_COLUMNS[view];
      expect(columns.length).toBeGreaterThan(0);
      for (const locale of VIEW_EXPORT_LOCALES) {
        const headers = viewExportHeaders(view, locale);
        expect(headers).toHaveLength(columns.length);
        for (const header of headers) expect(header.trim()).not.toBe('');
      }
      expect(viewExportHeaders(view, 'zh-TW')).not.toEqual(viewExportHeaders(view, 'en-US'));
      expect(viewExportHeaders(view, 'zh-CN')).not.toEqual(viewExportHeaders(view, 'en-US'));
    }
    expect(viewExportHeaders('plans', 'zh-CN')[0]).toBe('计划标识');
    expect(viewExportHeaders('plans', 'zh-TW')[0]).toBe('計畫標識');
    expect(viewExportHeaders('plans', 'en-US')[0]).toBe('Plan ID');
  });

  it('日期区域格式：zh-CN YYYY-MM-DD / zh-TW YYYY/MM/DD / en-US MM/DD/YYYY；空值如实空', () => {
    expect(formatLocaleDate('2026-12-07', 'zh-CN')).toBe('2026-12-07');
    expect(formatLocaleDate('2026-12-07', 'zh-TW')).toBe('2026/12/07');
    expect(formatLocaleDate('2026-12-07', 'en-US')).toBe('12/07/2026');
    expect(formatLocaleDate('2026-12-07T08:09:00.000Z', 'zh-CN')).toBe('2026-12-07 08:09');
    expect(formatLocaleDate('2026-12-07T08:09:00.000Z', 'zh-TW')).toBe('2026/12/07 08:09');
    expect(formatLocaleDate('2026-12-07T08:09:00.000Z', 'en-US')).toBe('12/07/2026 08:09');
    expect(formatLocaleDate(null, 'en-US')).toBe('');
    expect(formatLocaleDate('', 'zh-CN')).toBe('');
  });

  it('数字区域格式：千分位与小数（1,234.56），空值不造 0', () => {
    expect(formatLocaleNumber(1234.56, 'zh-CN')).toBe('1,234.56');
    expect(formatLocaleNumber(1234.56, 'zh-TW')).toBe('1,234.56');
    expect(formatLocaleNumber(1234.56, 'en-US')).toBe('1,234.56');
    expect(formatLocaleNumber(0, 'zh-CN')).toBe('0');
    expect(formatLocaleNumber(10800, 'en-US')).toBe('10,800');
    expect(formatLocaleNumber(null, 'zh-CN')).toBe('');
    expect(formatLocaleNumber(undefined, 'zh-TW')).toBe('');
    expect(formatLocaleNumber('', 'en-US')).toBe('');
  });
});
