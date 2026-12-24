/**
 * docs/95 · item 25（含增量口径）：AUTH 四屏版本门禁与下钻对称过滤。
 *
 *  ① AUTH-04 `/license/import`：`edition === 'personal'` → 复用 `EditionGateView`（`role="note"` +
 *     `data-gated="auth-04"`），**不渲染上传区**；企业版 / 未知版本不误关；
 *  ② AUTH-02 `/license/status`：`authDrillDownForEdition` 对称过滤 ——
 *     标准版只显示「key 激活与续期」「换机申请」；企业版只显示「license 导入与校验」；未知版本保留全部；
 *  ③ AUTH-01 `/activate` 与 AUTH-03 `/license/transfer`（PRD：属标准版许可流程）：
 *     企业版直访时渲染版本适用说明（`data-applies-to="personal"` + 「标准版」标签），
 *     **不挂载可提交的死表单、不发许可状态请求**；标准版 / 未知版本表单正常渲染；
 *  ④ 机检 + 反向探针：三个分发器均无 hook（门禁分支不挂表单组件），删掉门禁或过滤即判红。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AUTH02LicenseStatus, authDrillDownForEdition } from '@mrp/screens/auth/AUTH02LicenseStatus';
import { AUTH04LicenseImport } from '@mrp/screens/auth/AUTH04LicenseImport';
import { AUTH01Activate } from '@mrp/screens/auth/AUTH01Activate';
import { AUTH03Transfer } from '@mrp/screens/auth/AUTH03Transfer';

const AUTH04_SRC = readFileSync(resolve(import.meta.dirname, '../src/auth/AUTH04LicenseImport.tsx'), 'utf8');
const AUTH02_SRC = readFileSync(resolve(import.meta.dirname, '../src/auth/AUTH02LicenseStatus.tsx'), 'utf8');
const AUTH01_SRC = readFileSync(resolve(import.meta.dirname, '../src/auth/AUTH01Activate.tsx'), 'utf8');
const AUTH03_SRC = readFileSync(resolve(import.meta.dirname, '../src/auth/AUTH03Transfer.tsx'), 'utf8');

const DRILL_DOWN = [
  { label: 'key 激活与续期', to: '/activate' },
  { label: '换机申请', to: '/license/transfer' },
  { label: 'license 导入与校验', to: '/license/import' },
] as const;

function stripComments(source: string): string {
  const blockRemoved = source.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, ' ');
  return blockRemoved
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*')) return '';
      const at = line.indexOf('//');
      if (at > 0 && line[at - 1] !== ':') return line.slice(0, at);
      return line;
    })
    .join('\n');
}

function spyLicenseFileApi() {
  return { importFile: vi.fn(async () => ({})) };
}

function spyLicenseApi() {
  return {
    getStatus: vi.fn(async () => ({ verify: null, license: null, licenseFile: null, serverTime: null })),
    listEvents: vi.fn(async () => []),
  };
}

function spyActivationApi() {
  return {
    activate: vi.fn(async () => ({})),
    transfer: vi.fn(async () => ({})),
  };
}

describe('① AUTH-04 `/license/import`：标准版直访只渲染门禁说明，不渲染上传区', () => {
  it('edition=personal → EditionGateView 在场，上传区 / Dropzone 不渲染，零导入请求', () => {
    const api = spyLicenseFileApi();
    const html = renderToStaticMarkup(
      createElement(AUTH04LicenseImport, { licenseFileApi: api as never, loadedByAccountId: 'tester', edition: 'personal' }),
    );
    expect(html).toContain('mrp-edition-gate');
    expect(html).toContain('role="note"');
    expect(html).toContain('data-gated="auth-04"');
    expect(html).toContain('is-locked');
    expect(html).toContain('企业版');
    expect(html).toContain('当前许可是标准版');
    expect(html).toContain('不包含许可文件导入');
    expect(html).toContain('许可与版本');
    expect(html).not.toContain('个人版');
    expect(html).not.toContain('上传许可文件');
    expect(html).not.toContain('拖拽许可文件到此处');
    expect(html).not.toContain('ui-dz');
    expect(html).not.toContain('导入并立即生效');
    expect(api.importFile).not.toHaveBeenCalled();
  });

  it('edition=enterprise / null / undefined → 上传区正常渲染，不误关', () => {
    for (const edition of ['enterprise', null, undefined]) {
      const api = spyLicenseFileApi();
      const html = renderToStaticMarkup(
        createElement(AUTH04LicenseImport, { licenseFileApi: api as never, loadedByAccountId: 'tester', edition }),
      );
      expect(html, `edition=${String(edition)}`).toContain('上传许可文件');
      expect(html).toContain('拖拽许可文件到此处');
      expect(html).not.toContain('mrp-edition-gate');
    }
  });
});

describe('② AUTH-02 `/license/status`：下钻按版本对称过滤 + 显示层改名', () => {
  it('authDrillDownForEdition：personal 留激活/换机；enterprise 仅留 license 导入；未知版本保留全部', () => {
    expect(authDrillDownForEdition(DRILL_DOWN, 'personal').map((l) => l.to)).toEqual([
      '/activate',
      '/license/transfer',
    ]);
    expect(authDrillDownForEdition(DRILL_DOWN, 'enterprise').map((l) => l.to)).toEqual(['/license/import']);
    for (const edition of [null, undefined]) {
      expect(authDrillDownForEdition(DRILL_DOWN, edition)).toHaveLength(3);
    }
  });

  it('标准版静态渲染：只显示「key 激活与续期」「换机申请」，不显示「license 导入与校验」，副标题为标准版', () => {
    const html = renderToStaticMarkup(
      createElement(AUTH02LicenseStatus, {
        licenseApi: spyLicenseApi() as never,
        drillDown: DRILL_DOWN,
        edition: 'personal',
      }),
    );
    expect(html).toContain('鉴权操作入口');
    expect(html).toContain('key 激活与续期');
    expect(html).toContain('换机申请');
    expect(html).not.toContain('license 导入与校验');
    expect(html).toContain('查看当前许可状态、配额与事件记录');
    expect(html).not.toContain('个人版');
  });

  it('企业版静态渲染：只显示「license 导入与校验」，滤除激活与换机；未知版本三条全部保留', () => {
    const ent = renderToStaticMarkup(
      createElement(AUTH02LicenseStatus, {
        licenseApi: spyLicenseApi() as never,
        drillDown: DRILL_DOWN,
        edition: 'enterprise',
      }),
    );
    expect(ent).toContain('鉴权操作入口');
    expect(ent).toContain('license 导入与校验');
    expect(ent).not.toContain('key 激活与续期');
    expect(ent).not.toContain('换机申请');

    const unknown = renderToStaticMarkup(
      createElement(AUTH02LicenseStatus, {
        licenseApi: spyLicenseApi() as never,
        drillDown: DRILL_DOWN,
        edition: null,
      }),
    );
    expect(unknown).toContain('key 激活与续期');
    expect(unknown).toContain('换机申请');
    expect(unknown).toContain('license 导入与校验');
  });
});

describe('③ AUTH-01 `/activate` 与 AUTH-03 `/license/transfer`：企业版直访给适用说明，不留死表单', () => {
  const CASES = [
    {
      name: 'AUTH-01',
      gateKey: 'auth-01',
      Component: AUTH01Activate,
      formMarkers: ['placeholder="请输入激活 key"', '续期状态'],
      submitMarker: '激活',
    },
    {
      name: 'AUTH-03',
      gateKey: 'auth-03',
      Component: AUTH03Transfer,
      formMarkers: ['换机原因', '原因说明', '提交换机申请'],
      submitMarker: '提交换机申请',
    },
  ] as const;

  for (const { name, gateKey, Component, formMarkers } of CASES) {
    it(`${name}：edition=enterprise → 单一适用说明（标准版流程 + data-applies-to="personal"），表单与请求均不挂载`, () => {
      const activationApi = spyActivationApi();
      const licenseApi = spyLicenseApi();
      const html = renderToStaticMarkup(
        createElement(Component, { activationApi: activationApi as never, licenseApi: licenseApi as never, edition: 'enterprise' }),
      );
      expect(html).toContain('mrp-edition-gate');
      expect(html).toContain('role="note"');
      expect(html).toContain(`data-gated="${gateKey}"`);
      expect(html).toContain('data-applies-to="personal"');
      expect(html).toContain('本页属标准版许可流程，当前企业版许可不适用。');
      expect(html).toContain('当前许可是企业版');
      expect(html).toContain('因此本页表单不显示');
      expect(html).toContain('许可状态');
      expect(html).toContain('许可文件导入与校验');
      expect(html).not.toContain('个人版');
      expect(html.split('mrp-page__title').length - 1).toBe(1);
      expect(html.split('mrp-edition-gate').length - 1).toBe(1);
      expect(html).not.toContain('<form');
      expect(html).not.toContain('<button');
      for (const marker of formMarkers) expect(html).not.toContain(marker);
      expect(licenseApi.getStatus).not.toHaveBeenCalled();
      expect(activationApi.activate).not.toHaveBeenCalled();
      expect(activationApi.transfer).not.toHaveBeenCalled();
    });

    it(`${name}：edition=personal / null / undefined → 表单正常渲染，不误关`, () => {
      for (const edition of ['personal', null, undefined]) {
        const activationApi = spyActivationApi();
        const licenseApi = spyLicenseApi();
        const html = renderToStaticMarkup(
          createElement(Component, { activationApi: activationApi as never, licenseApi: licenseApi as never, edition }),
        );
        expect(html, `${name} edition=${String(edition)}`).not.toContain('mrp-edition-gate');
        for (const marker of formMarkers) expect(html).toContain(marker);
        expect(html).toContain('标准版。');
      }
    });
  }
});

describe('④ 机检 + 反向探针', () => {
  function dispatcherGateWired(src: string, component: string, dataComponent: string, editionValue: string, gateExpr: string): boolean {
    const code = stripComments(src);
    const at = code.indexOf(`export function ${component}(props: ${component}Props)`);
    const end = code.indexOf(`function ${dataComponent}(`, at);
    if (at < 0 || end < 0) return false;
    const dispatcher = code.slice(at, end);
    return (
      dispatcher.includes(`if (props.edition === '${editionValue}')`) &&
      dispatcher.includes(gateExpr) &&
      !/useState|useResource|useEffect/.test(dispatcher)
    );
  }

  it('正向：AUTH-01 / AUTH-03 / AUTH-04 分发器均无 hook 且门禁接线在场；AUTH-02 经 authDrillDownForEdition 过滤', () => {
    expect(
      dispatcherGateWired(AUTH04_SRC, 'AUTH04LicenseImport', 'AUTH04LicenseImportData', 'personal', '<EditionGateView {...AUTH04_LICENSE_IMPORT_GATE} />'),
    ).toBe(true);
    expect(
      dispatcherGateWired(AUTH01_SRC, 'AUTH01Activate', 'AUTH01ActivateData', 'enterprise', '<EditionGateView {...AUTH01_ACTIVATE_SCOPE_NOTICE} />'),
    ).toBe(true);
    expect(
      dispatcherGateWired(AUTH03_SRC, 'AUTH03Transfer', 'AUTH03TransferData', 'enterprise', '<EditionGateView {...AUTH03_TRANSFER_SCOPE_NOTICE} />'),
    ).toBe(true);
    expect(stripComments(AUTH02_SRC)).toContain('authDrillDownForEdition(drillDown, edition)');
    expect(stripComments(AUTH02_SRC)).toContain('editionDisplayName(data.verify.edition)');
  });

  it('反向探针①：删掉 AUTH-01 / AUTH-03 的企业版适用门禁分支 → 判红', () => {
    for (const [src, comp, dataComp] of [
      [AUTH01_SRC, 'AUTH01Activate', 'AUTH01ActivateData'],
      [AUTH03_SRC, 'AUTH03Transfer', 'AUTH03TransferData'],
    ] as const) {
      const corrupted = src.replace("if (props.edition === 'enterprise') {", 'if (false) {');
      expect(corrupted).not.toBe(src);
      expect(dispatcherGateWired(corrupted, comp, dataComp, 'enterprise', '<EditionGateView')).toBe(false);
    }
  });

  it('反向探针②：把 AUTH-02 的企业版对称过滤删掉（企业版又显示激活/换机入口）→ 判红', () => {
    const corrupted = AUTH02_SRC.replace(
      /if \(edition === 'enterprise'\) \{[\s\S]*?\n  \}/,
      '',
    );
    expect(corrupted).not.toBe(AUTH02_SRC);
    expect(stripComments(corrupted)).not.toContain('link.to !== AUTH01_ACTIVATE_ROUTE');
  });
});
