/**
 * ERP 凭据加密（docs/78 · 功能位清单 I-1 前半）—— 沿用滚动线已踩过坑后定稿的口径：
 *
 * - **AES-256-GCM**，密钥来自**外部环境变量**（`MRP_ERP_CREDENTIAL_KEY`，32 字节 hex/base64）；
 * - **缺主钥直接 `RangeError` fail-fast 拒装配**——**严禁自动生成密钥**：自动生成会让每次重启
 *   换钥、存量密文全部作废（`CREDENTIAL_UNDECRYPTABLE`，滚动线实测踩过并记档）；
 * - **支持轮换**：`MRP_ERP_CREDENTIAL_KEY_PREVIOUS`（可选）为旧钥；解密按「新钥 → 旧钥」顺序
 *   兜底（换钥后存量旧密文仍可读），写入始终用主钥（读改写保存时自然以新钥重加密）；
 * - 密文格式：`v1:<iv>:<authTag>:<ciphertext>`（hex）。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export interface ErpCredentialVault {
  /** 加密明文凭据（写入 `credential_ciphertext`） */
  encrypt(plaintext: string): string;
  /** 解密密文（新钥 → 旧钥兜底；全部失败抛 `CREDENTIAL_UNDECRYPTABLE`） */
  decrypt(ciphertext: string): string;
  /** 掩码尾号：密文摘要尾 4 位 hex（供界面/日志展示，不含明文与密文原文） */
  hint(ciphertext: string): string;
}

const CIPHER_PREFIX = 'v1:';

function decodeKey(raw: string, label: string): Buffer {
  const trimmed = raw.trim();
  const candidate = /^[0-9a-fA-F]{64}$/.test(trimmed)
    ? Buffer.from(trimmed, 'hex')
    : Buffer.from(trimmed, 'base64');
  if (candidate.length !== 32) {
    throw new RangeError(
      `${label} 必须是 32 字节（64 位 hex 或对应 base64），收到 ${String(candidate.length)} 字节。` +
        '生成示例：node -e "console.log(require(\'node:crypto\').randomBytes(32).toString(\'hex\'))"',
    );
  }
  return candidate;
}

/** 从环境变量装配凭据保险库；**缺 `MRP_ERP_CREDENTIAL_KEY` 直接抛 `RangeError`（fail-fast）** */
export function createErpCredentialVault(env: {
  readonly MRP_ERP_CREDENTIAL_KEY?: string | undefined;
  readonly MRP_ERP_CREDENTIAL_KEY_PREVIOUS?: string | undefined;
}): ErpCredentialVault {
  const primaryKeyRaw = env.MRP_ERP_CREDENTIAL_KEY;
  if (typeof primaryKeyRaw !== 'string' || primaryKeyRaw.trim() === '') {
    throw new RangeError(
      '缺少环境变量 MRP_ERP_CREDENTIAL_KEY（ERP 凭据加密主钥，32 字节 hex）。' +
        '为避免「重启自动换钥导致存量密文全部作废」，系统**不会自动生成密钥**，' +
        '必须显式提供后才能装配 ERP 适配器配置路由。',
    );
  }
  const primaryKey = decodeKey(primaryKeyRaw, 'MRP_ERP_CREDENTIAL_KEY');
  const previousKey =
    typeof env.MRP_ERP_CREDENTIAL_KEY_PREVIOUS === 'string' && env.MRP_ERP_CREDENTIAL_KEY_PREVIOUS.trim() !== ''
      ? decodeKey(env.MRP_ERP_CREDENTIAL_KEY_PREVIOUS, 'MRP_ERP_CREDENTIAL_KEY_PREVIOUS')
      : null;

  return {
    encrypt(plaintext: string): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', primaryKey, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `${CIPHER_PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${ciphertext.toString('hex')}`;
    },

    decrypt(ciphertext: string): string {
      const parts = ciphertext.split(':');
      // 注意：split 已吃掉冒号，前缀段是 'v1'（不含冒号）
      if (parts.length !== 4 || parts[0] !== 'v1') {
        throw new RangeError('credential_ciphertext 格式不正确（应为 v1:<iv>:<tag>:<data>）。');
      }
      const iv = Buffer.from(parts[1]!, 'hex');
      const tag = Buffer.from(parts[2]!, 'hex');
      const data = Buffer.from(parts[3]!, 'hex');
      const keys = previousKey ? [primaryKey, previousKey] : [primaryKey];
      let lastError: unknown = null;
      for (const key of keys) {
        try {
          const decipher = createDecipheriv('aes-256-gcm', key, iv);
          decipher.setAuthTag(tag);
          return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
        } catch (error) {
          lastError = error;
        }
      }
      const wrapped = new Error(
        'ERP 凭据解密失败（CREDENTIAL_UNDECRYPTABLE）：主钥与轮换旧钥均无法解开该密文。' +
          '请检查 MRP_ERP_CREDENTIAL_KEY / MRP_ERP_CREDENTIAL_KEY_PREVIOUS。',
      );
      (wrapped as { cause?: unknown }).cause = lastError;
      (wrapped as { code?: string }).code = 'CREDENTIAL_UNDECRYPTABLE';
      throw wrapped;
    },

    hint(ciphertext: string): string {
      const dataPart = ciphertext.split(':')[3] ?? ciphertext;
      return `••••${dataPart.slice(-4)}`;
    },
  };
}

/** 供装配层读取环境变量并 fail-fast（缺钥在进程启动阶段即抛出） */
export function requireErpCredentialVaultFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ErpCredentialVault {
  return createErpCredentialVault({
    MRP_ERP_CREDENTIAL_KEY: env.MRP_ERP_CREDENTIAL_KEY,
    MRP_ERP_CREDENTIAL_KEY_PREVIOUS: env.MRP_ERP_CREDENTIAL_KEY_PREVIOUS,
  });
}
