/**
 * 个人版服务配置 —— D-AUTH-01：`license.db` 与 `business.db` **分文件**。
 * 备份工具只处理 `business.db`，不含许可态。
 */
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
/**
 * 数据目录与端口可用环境变量覆盖（docs/69）：
 *  - `MRP_PERSONAL_DATA_DIR`：dev 种子实例指向隔离目录（如 `apps/personal/.dev-data`），
 *    **不触碰**默认的 `apps/personal/data`（用户现场数据）；
 *  - `MRP_PERSONAL_PORT`：dev 实例用未占用端口（如 5092），不与在跑的 5089 抢；
 * 两个变量**都不设时默认值与历史完全一致** → 生产现场行为分毫不差。
 */
const dataDir = process.env.MRP_PERSONAL_DATA_DIR
  ? resolve(process.env.MRP_PERSONAL_DATA_DIR)
  : resolve(here, '../data');
mkdirSync(dataDir, { recursive: true });

const envPort = process.env.MRP_PERSONAL_PORT === undefined ? 5089 : Number(process.env.MRP_PERSONAL_PORT);
if (!Number.isInteger(envPort) || envPort <= 0) {
  throw new Error(`MRP_PERSONAL_PORT 必须是正整数，当前为：${String(process.env.MRP_PERSONAL_PORT)}`);
}

export interface PersonalConfig {
  /** 业务库：MRP 线的 30 张表 + 示例数据。可备份、可迁移 */
  readonly businessDbPath: string;
  /** 许可库：4 张许可表。不备份、不迁移 */
  readonly licenseDbPath: string;
  /** 服务端口 5089（5088 已被 bhmrp-web 的 mock BFF 占用）；dev 实例用 MRP_PERSONAL_PORT 覆盖（docs/69） */
  readonly port: number;
  /** 组织时区：决定业务日期解释与快照日 */
  readonly orgTimeZone: string;
  /**
   * key-portal 基址。开发期本机自建为 8790（`05` §2.1）；
   * 门户侧**已实现**（`apps/key-portal/server/activation.ts` 的 activate / renew / transfer / status），
   * 因此激活 / 续期能否成功取决于**门户进程有没有起**；没起就是真实的连接错误（不做降级）。
   * （docs/92 · 决策 20 订正：原文写「本轮 key-portal 尚未实现（下一任务）」，与实盘不符。）
   */
  readonly portalBaseUrl: string;
  /** 上报给 key-portal 的客户端版本（§1.4.1 `CLIENT_VERSION_TOO_OLD` 判定用） */
  readonly clientVersion: string;
}

export const config: PersonalConfig = {
  businessDbPath: resolve(dataDir, 'business.db'),
  licenseDbPath: resolve(dataDir, 'license.db'),
  port: envPort,
  orgTimeZone: 'Asia/Shanghai',
  portalBaseUrl: process.env.MRP_PORTAL_BASE_URL ?? 'http://127.0.0.1:8790',
  clientVersion: process.env.MRP_CLIENT_VERSION ?? '0.1.0',
};
