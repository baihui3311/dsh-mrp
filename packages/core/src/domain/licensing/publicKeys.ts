/**
 * 内置公钥表 —— `05` §4.2。
 *
 * 公钥**随客户端程序分发**，硬编码在本文件；形式为 `kid → 公钥` 映射，支持多版本共存。
 * 私钥**只存在于 key-portal（厂商侧）**，不入库、不随产品分发、不写入日志。
 *
 * 密钥轮换：每年一次；泄露时立即轮换。**旧 `kid` 的公钥保留至少 2 个大版本周期**
 * （`KEY_RETENTION_MAJOR_VERSIONS = 2`），保证已签发的旧 license / 旧响应仍可验签。
 * 轮换流程（`05` §4.2；`apps/key-portal/server/rotation.ts` 双人确认 + `tools/rotate-key.ts`）：
 *  ① 管理员生成新密钥对（操作人 + 复核人必须不同，写入 `portal_audit_log`）；
 *  ② 新 `kid` 成为签发 `activeKid`；密钥环保留旧密钥条目，旧 kid 签发物仍可验签；
 *  ③ 新、旧 `kid` 的公钥**同时**写入本表（双 kid 并存一个版本周期）；
 *  ④ 至少 2 个大版本周期后才可移除旧 `kid` 公钥；
 *  ⑤ 私钥泄露时把旧 `kid` 记入 `REVOKED_KIDS` —— 已吊销 kid 一律拒绝（先查吊销再取公钥）。
 *
 * ⚠️ 当前表里的是 **开发期密钥**（由 `apps/key-portal/tools/gen-dev-keys.ts` 生成，
 * 私钥在 gitignore 的 `apps/key-portal/.secrets/portal-keys.json`）。
 * **正式密钥随版本发布**：发布前必须用正式 `kid` / 公钥替换本表，
 * 且开发密钥的 `kid` 不得出现在任何交付给客户的版本里。
 * 发布硬门禁：`npm run gate:release`（`tools/release-gate.ts`）校验：
 *  - `PUBLIC_KEYS` 至少 1 个正式（非开发）公钥；
 *  - 不含开发 `kid`（开发 kid 清单由发布工具持有，不写进本交付文件）；
 *  - 不含 `REVOKED_KIDS` 里的 `kid`；
 *  - 只含 32 字节 Ed25519 公钥（私钥 / 密钥环 / `.secrets` 不进交付包）。
 * 当前仓库仍为开发密钥，故 `gate:release` 诚实判红；正式公钥替换与发布时点待定（主人另议）。
 */
import type { Ed25519PublicKeyB64 } from './jws';

/** `kid` → Ed25519 公钥（32 字节原始字节的 base64url） */
export const PUBLIC_KEYS: ReadonlyMap<string, Ed25519PublicKeyB64> = new Map<string, Ed25519PublicKeyB64>([
  // 开发期密钥（key-portal 本机自建，端口 8790）；正式密钥随版本发布时替换
  ['bh-lic-2026-01', 'enp8k7KuDVAVjxoh38ZvqW8fI93uNOOlhOA1fNC8Nyw'],
]);

/** 旧 `kid` 公钥至少保留的大版本周期数（`05` §4.2 轮换流程 ④） */
export const KEY_RETENTION_MAJOR_VERSIONS = 2;

/**
 * 已吊销的 `kid` 列表，随客户端版本下发（§4.2 私钥泄露处置）。
 * 该 `kid` 签发的所有 license 在本版本客户端上验签失败 → 拒绝启动。
 */
export const REVOKED_KIDS: readonly string[] = [];

/** 解析 `kid` 对应的公钥；未知或已吊销一律返回 null */
export function resolvePublicKey(
  kid: string,
  overrides?: {
    readonly publicKeys?: ReadonlyMap<string, Ed25519PublicKeyB64>;
    readonly revokedKids?: readonly string[];
  },
): Ed25519PublicKeyB64 | null {
  const revoked = overrides?.revokedKids ?? REVOKED_KIDS;
  if (revoked.includes(kid)) return null;
  const keys = overrides?.publicKeys ?? PUBLIC_KEYS;
  return keys.get(kid) ?? null;
}

/** 本轮是否已内置任何公钥（用于界面如实告警「验签尚未接入」） */
export function hasBuiltinPublicKeys(): boolean {
  return PUBLIC_KEYS.size > 0;
}
