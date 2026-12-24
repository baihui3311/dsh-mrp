/**
 * key 本地格式与校验位判错 —— `05` §1.1。
 *
 * 用途：让用户把明显输错的 key 在**本地**就被拦下，**不消耗服务端配额**（AUTH-01 关键交互 ①）。
 * 校验位是公开算法，**不用于防伪造**；防伪造靠服务端状态 + 100 bit 熵。
 *
 * 重要：key 是不透明凭证。界面**不得显示或暗示** key 内含有效期 / 产品线语义 ——
 * `<LINE>` 段仅供客服人工分拣，权威口径以 key-portal 记录表与激活响应的 entitlements 为准。
 */

/**
 * Base32 字符表 —— **32 个字符**。
 *
 * 决策（上一阶段遗留第 2 条）：36 个大写字母数字排除 **4 个**易混淆字符
 * `0` / `O` / `1` / `I`，**保留 `L`**，凑满 32。
 *
 * 原方案 `05` §1.1 写的 `23456789ABCDEFGHJKMNPQRSTUVWXYZ` 只有 **31** 个字符
 * （排除 0/O/1/I/L 五个，36−5=31），2 位 CRC 按 5 bit 映射时索引 31 越界。
 */
export const BASE32_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

/** CRC-32（IEEE 802.3，多项式 0xEDB88320） */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 取 crc % 1024，映射为 2 个 Base32 字符（高位在前）。
 *
 * ⚠️ 方案缺陷（需决策）：`05` §1.1 声称字符表为「32 个字符」，但
 * `23456789ABCDEFGHJKMNPQRSTUVWXYZ` 实际只有 **31** 个字符
 * （36 个大写字母数字排除 0/O/1/I/L 恰好得 31，不可能得 32）。
 * 2 位校验位按 5 bit 一组映射，索引 31 会越界。
 * 本函数在字符表不足 32 时**显式抛错**，绝不产出 `undefined` 之类的坏 key。
 */
export function checksumPair(input: string): string {
  if (BASE32_ALPHABET.length !== 32) {
    throw new Error(
      `Base32 字符表长度必须为 32，当前为 ${BASE32_ALPHABET.length}：` +
        '05 §1.1 的字符表只有 31 个字符，2 位 CRC 校验位无法完整映射，需修订方案后再生成 key。',
    );
  }
  const crc = crc32(new TextEncoder().encode(input));
  const value = crc % 1024;
  return BASE32_ALPHABET[(value >>> 5) & 31]! + BASE32_ALPHABET[value & 31]!;
}

export type KeyFormatError =
  | 'EMPTY'
  | 'SEGMENT_COUNT'
  | 'PREFIX'
  | 'LINE'
  | 'YEAR'
  | 'BODY'
  | 'CHECKSUM_CHARS'
  | 'CHECKSUM_MISMATCH'
  /** 字符表长度不足 32，校验位算法当前不可用（方案缺陷，见 checksumPair 注释） */
  | 'CHECKSUM_UNAVAILABLE'
  /** 通用兜底（docs/70）：校验器未给出具体原因时不得伪装成「空输入」等具体错误 */
  | 'UNKNOWN';

export interface KeyValidationResult {
  readonly ok: boolean;
  readonly error: KeyFormatError | null;
  /** 归一化后的 key（去分隔符 + 转大写），用于摘要与提交 */
  readonly normalized: string;
}

/**
 * 结构校验按 `05` §1.1 字段表：BH(2) / LINE(2) / YYYY(4) / BODY(20) / CHK(2)。
 *
 * 注意：方案正文与示例都写「52 个字符」，但按字段表与示例实际为
 * BH+LINE+YYYY+BODY+CHK = 30 位 + 4 个分隔符 = **34 字符**（示例 `BH-MR-2026-…-4D` 即 34 位）。
 * 本实现按**字段表的分段结构**校验，不做总长度断言，因此两种口径都不会误判。
 */
export function validateKeyFormat(raw: string): KeyValidationResult {
  const normalized = raw.replace(/[\s-]/g, '').toUpperCase();
  if (normalized === '') {
    return { ok: false, error: 'EMPTY', normalized };
  }

  const segments = raw.trim().toUpperCase().split('-');
  if (segments.length !== 5) {
    return { ok: false, error: 'SEGMENT_COUNT', normalized };
  }

  const [prefix, line, year, body, chk] = segments as [string, string, string, string, string];

  if (prefix !== 'BH') return { ok: false, error: 'PREFIX', normalized };
  if (line.length !== 2 || !/^[A-Z]{2}$/.test(line)) return { ok: false, error: 'LINE', normalized };
  if (year.length !== 4 || !/^\d{4}$/.test(year)) return { ok: false, error: 'YEAR', normalized };

  const inAlphabet = (s: string) => [...s].every((ch) => BASE32_ALPHABET.includes(ch));
  if (body.length !== 20 || !inAlphabet(body)) return { ok: false, error: 'BODY', normalized };
  if (chk.length !== 2 || !inAlphabet(chk)) return { ok: false, error: 'CHECKSUM_CHARS', normalized };

  // 校验位 = CRC-32(BH + LINE + YYYY + BODY) % 1024 → 2 个 Base32 字符
  let expected: string;
  try {
    expected = checksumPair(`${prefix}${line}${year}${body}`);
  } catch {
    // 字符表长度不足 32 时校验位算法不可用；如实返回，不抛错、不放行
    return { ok: false, error: 'CHECKSUM_UNAVAILABLE', normalized };
  }
  if (expected !== chk) return { ok: false, error: 'CHECKSUM_MISMATCH', normalized };

  return { ok: true, error: null, normalized };
}

/** 错误文案 —— 只说「格式不对」，不解释各段语义（不暗示产品线 / 有效期） */
export const KEY_FORMAT_ERROR_TEXT: Readonly<Record<KeyFormatError, string>> = {
  EMPTY: '请输入激活 key。',
  SEGMENT_COUNT: '激活 key 格式不正确，请核对后重新输入。',
  PREFIX: '激活 key 格式不正确，请核对后重新输入。',
  LINE: '激活 key 格式不正确，请核对后重新输入。',
  YEAR: '激活 key 格式不正确，请核对后重新输入。',
  BODY: '激活 key 格式不正确，请核对后重新输入。',
  CHECKSUM_CHARS: '激活 key 格式不正确，请核对后重新输入。',
  CHECKSUM_MISMATCH: '激活 key 校验位不匹配，请核对后重新输入（本次未消耗激活配额）。',
  CHECKSUM_UNAVAILABLE: '本地校验位算法当前不可用（Base32 字符表长度不足 32），请稍后再试或联系发放方。',
  UNKNOWN: '激活 key 校验失败（原因未知），请核对后重试或联系发放方。',
};
