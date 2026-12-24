/**
 * kevinui-login i18n 包装层 —— MRP-01 规定登录页必须用 `kevinui-login`，不许手搓。
 *
 * 遗留项 19 的 6 类固定文案处置：
 *  ① 「演示环境：请联系系统管理员重置密码」→ LITERAL_REPLACE 改为「请联系系统管理员重置密码。」
 *  ② `Digital Manufacturing` → 品牌副标题改由 props 覆盖 + LocaleScope 兜底
 *  ③ 「企业级安全防护」→ LITERAL_REPLACE 改为「本地部署 · 单机运行」
 *  ④ `WELCOME BACK` → LocaleScope 译为「本地账号登录」（item 37：vendor 卡片 h2 已是
 *     「欢迎回来」，kicker 不再重复译为「欢迎回来」；不隐藏 kicker，保留中文本地账号口径）
 *  ⑤ 账号 placeholder「请输入工号或手机号」→ LITERAL_REPLACE 改为「请输入账号」
 *  ⑥ 密码最少 6 位 vs 原 10 位 → 库内已是 6 位，无需包装层介入
 */
import {
  KevinuiLogin as VendorKevinuiLogin,
  type KevinuiLoginProps,
  type KevinuiLoginValues,
} from '../../vendor/kevinui/kevinui-login';
import { LocaleScope } from '../LocaleScope';

export type { KevinuiLoginProps, KevinuiLoginValues };

export function KevinuiLogin(props: KevinuiLoginProps) {
  return (
    <LocaleScope className="mrp-login">
      <VendorKevinuiLogin
        brandName="BHMRP"
        productName="BHMRP"
        headline="物料需求计划"
        description="本地部署的 MRP 运算与计划结果管理。数据保存在本机，可随时导出与备份。"
        {...props}
      />
    </LocaleScope>
  );
}
