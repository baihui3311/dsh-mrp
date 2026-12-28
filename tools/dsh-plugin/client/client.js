/**
 * BHMRP · DSH 浏览器半（doc 84b · O-D2b）——宿主左栏侧边栏「BHMRP」项。
 *
 * ## 形状（照官方 client 构建产物的 closure-factory 工件手写，零构建工具）
 * `window.__ModuleLoader__.load({ id, factory: (require) => moduleExports })`——
 * loader 注入 `require`（cordis 模块表：`react` / `react/jsx-runtime` 等由宿主提供，
 * 本文件零 npm 依赖、零 import map 依赖）。宿主装配 ClientContext（`dsh.client.inject`
 * 声明 `@deepseek-ai/dsh-client-locale`）⇒ `ctx.slots` / `ctx.locale` / `ctx.effect` 直接可用
 * （slots 为核心常驻服务；ui-schedule 先例同形状）。
 *
 * ## 注册两件套（ui-schedule / ui-plugin-manager 先例）
 *  1. `slots.inject('main', … slots.register({ name:'main', key:'bhmrp', … }, BhmrpPage))`
 *     —— 面板内容 = 满幅 iframe `/bhmrp/`（O-D2 的投影：同源、宿主认证 cookie 已带、零跨域；
 *     MRP 登录页/全功能在此 iframe 内完成）；
 *  2. `slots.inject('sidebar.panellist', … slots.register({ …, id:'bhmrp', label }, BhmrpIcon))`
 *     —— 左栏侧边栏「BHMRP」项（icon + 中文名）。
 */
window.__ModuleLoader__.load({
  // 注册 id 必须与插件包名（package.json name）逐字一致——宿主按插件名校验注册，
  // 不一致即「loaded without registering "dsh-plugin-bhmrp-personal"」拒载。
  id: 'dsh-plugin-bhmrp-personal',
  factory: (require) => {
    const jsx = require('react/jsx-runtime').jsx
    const iframeStyle = {
      width: '100%',
      height: '100%',
      border: '0',
      display: 'block',
      background: '#0f1115',
    }

    /** BHMRP 主面板：满幅内嵌 MRP 界面（/bhmrp/ 投影） */
    function BhmrpPage() {
      return jsx('iframe', {
        src: '/bhmrp/',
        style: iframeStyle,
        title: 'BHMRP \u00b7 MRP \u7ebf\u754c\u9762',
        allow: 'clipboard-write',
      })
    }

    /** 侧边栏图标（物料箱形：方块 + 提手线，几何 SVG，零字体依赖） */
    function BhmrpIcon(props) {
      return jsx(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: (props && props.size) || '1em',
          height: (props && props.size) || '1em',
          'aria-hidden': true,
          children: jsx('path', {
            d: 'M12 2 3 6.5v11L12 22l9-4.5v-11L12 2Zm0 2.2 6.2 3.1L12 10.4 5.8 7.3 12 4.2ZM5 8.9l6 3v7.4l-6-3V8.9Zm8 10.4v-7.4l6-3v7.4l-6 3Z',
            fill: 'currentColor',
          }),
        },
      )
    }

    // doc 84c · O-D2c：先例（dsh-client-ui-entry-customization/lib/client.js 尾部）逐字对齐——
    // 模块**必须同时导出 `apply` 与运行时 `inject`（服务短键）**：cordis 的属性访问按服务键授权，
    // 缺声明即抛 `cannot get property "locale" without inject`（dsh.client.inject 的**包名**声明
    // 只负责宿主装配，两层并存、缺一不可）。
    const inject = ['slots', 'locale']
    return {
      inject,
      apply(ctx) {
        // doc 85b · PANEL_ID 四处同值铁律：patch id / main key / sidebar id = 'bhmrp.main'
        const PANEL_ID = 'bhmrp.main'
        ctx.effect(() => {
          const disposers = []
          ctx.locale && ctx.locale.register('bhmrp', { zh: { panel: 'BHMRP / AI MRP' }, en: { panel: 'BHMRP / AI MRP' } })
          disposers.push(
            ctx.slots.inject('main', () =>
              ctx.slots.register({
                name: 'main',
                key: PANEL_ID,
                locale: 'bhmrp',
                inject: () => ({}),
              }, BhmrpPage),
            ),
          )
          disposers.push(
            ctx.slots.inject('sidebar.panellist', () =>
              ctx.slots.register({
                name: 'sidebar.panellist',
                id: PANEL_ID,
                order: 90,
                locale: 'bhmrp',
                label: () => 'BHMRP',
              }, BhmrpIcon),
            ),
          )
          return () => {
            for (const dispose of disposers) {
              try {
                const out = dispose()
                if (out && typeof out.dispose === 'function') out.dispose()
              } catch {
                /* 卸载竞态：宿主已在拆同一注册 */
              }
            }
          }
        })
      },
    }
  },
})
