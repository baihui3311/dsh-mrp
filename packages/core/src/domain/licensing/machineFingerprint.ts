/**
 * 机器指纹 —— `05` §1.2。
 *
 * 指纹 = `SHA-256(machineId)` 前 32 位十六进制小写（唯一身份锚点）；
 * 其余分量只做漂移检测，不参与身份判定。
 *
 * **明确不采集 MAC 地址**：笔记本换网卡、虚拟网卡（Docker / VM / VPN）、关闭 WiFi 都会变，
 * 是最不稳定的分量；且 MAC 可伪造，采集它只增加误伤不增加安全。
 */
import { createHash } from 'node:crypto';

export interface MachineComponents {
  readonly platform: string;
  readonly arch: string;
  readonly cpuModel: string;
  readonly cpuCores: number;
  readonly diskSerial: string;
  readonly hostname: string;
}

/** 指纹 = SHA-256(machineId) 前 32 位十六进制小写 */
export function machineFingerprint(machineId: string): string {
  return createHash('sha256').update(machineId, 'utf8').digest('hex').slice(0, 32);
}

/**
 * 参与重装豁免比对的 5 个硬件量。
 *
 * 口径（§1.4.4 / §1.8）：`platform + arch + cpuModel + cpuCores + diskSerial`；
 * **排除 hostname**（§1.2 标注「用户可改」，不可靠）。
 *
 * ⚠️ 方案内部不一致：§1.4.4 写「全部一致」，§1.8 与 §1.4.1 写「5 个分量中 4 个一致」。
 * 本实现按**已定口径取阈值 4**（与 §1.8 一致），阈值由常量表达，便于按决策调整。
 */
export const TRANSFER_COMPONENT_KEYS = [
  'platform',
  'arch',
  'cpuModel',
  'cpuCores',
  'diskSerial',
] as const;

export type TransferComponentKey = (typeof TRANSFER_COMPONENT_KEYS)[number];

/** 重装豁免阈值：5 个硬件量中 4 个一致即视为「仅 machineId 变」 */
export const REINSTALL_EXEMPT_MATCH_THRESHOLD = 4;

export function countComponentMatches(from: MachineComponents, to: MachineComponents): number {
  return TRANSFER_COMPONENT_KEYS.reduce(
    (acc, key) => (from[key] === to[key] ? acc + 1 : acc),
    0,
  );
}

/** 重装豁免判定：原因码 REINSTALL 且硬件量一致数 ≥ 阈值 → 不消耗换机次数 */
export function isReinstallExempt(
  reasonCode: 'REINSTALL' | 'NEW_HARDWARE' | 'DEVICE_LOST' | 'OTHER',
  from: MachineComponents,
  to: MachineComponents,
): boolean {
  if (reasonCode !== 'REINSTALL') return false;
  return countComponentMatches(from, to) >= REINSTALL_EXEMPT_MATCH_THRESHOLD;
}

/** 指纹漂移不是吊销：只进入「已换机」待确认态（只读），不判定盗版、不锁数据（§1.2） */
export function hasFingerprintDrift(recorded: string, current: string): boolean {
  return recorded !== '' && current !== '' && recorded !== current;
}
