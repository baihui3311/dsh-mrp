import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { App } from './App';
import { LocaleProvider } from '@mrp/ui';

// 样式顺序：令牌 → 库组件样式 → MRP 覆盖层 → 外壳布局
import '../../../packages/ui/src/styles/tokens.css';
import '../../../packages/ui/src/styles/kevinui.css';
import '../../../packages/ui/src/styles/overrides.css';
import '../../../packages/ui/src/styles/layout.css';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <LocaleProvider>
      <BrowserRouter basename={import.meta.env.BASE_URL}>
        {/* doc 84 追批：basename 取 Vite 注入 BASE_URL（默认 '/' = standalone 行为不变；
            DSH 投影构建 --base=/bhmrp/ ⇒ /bhmrp/ 挂载下路由才能匹配，否则空渲染黑屏） */}
        <App />
      </BrowserRouter>
    </LocaleProvider>
  </StrictMode>,
);
