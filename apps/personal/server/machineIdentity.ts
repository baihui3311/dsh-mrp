/**
 * 机器身份采集 —— `05` §1.2 / A-07。
 *
 * 身份锚点：`machineId`（macOS `IOPlatformUUID` / Windows `MachineGuid` / Linux `/etc/machine-id`），
 * 指纹 = `SHA-256(machineId)` 前 32 位十六进制（复用 `@mrp/core` 的 `machineFingerprint`）。
 *
 * **明确不采集 MAC 地址**（§1.2）：换网卡 / 虚拟网卡 / 关 WiFi 都会变，且 MAC 可伪造。
 *
 * `machineId` 取不到时**抛错**，绝不回退到随机值或常量 —— 回退会让所有机器拿到同一身份，
 * 直接破坏「同一 key 并发激活 1 台」的判定。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { machineFingerprint, type MachineComponents } from '@mrp/core';

export interface MachineIdentity {
  readonly machineId: string;
  readonly fingerprint: string;
  readonly components: MachineComponents;
}

export class MachineIdentityError extends Error {
  override readonly name = 'MachineIdentityError';
}

const UNKNOWN = 'unknown';

function run(command: string, args: readonly string[]): string {
  try {
    return execFileSync(command, [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return '';
  }
}

function firstMatch(text: string, pattern: RegExp): string {
  const match = pattern.exec(text);
  return match?.[1]?.trim() ?? '';
}

function readMachineId(): string {
  if (process.platform === 'darwin') {
    const text = run('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']);
    const uuid = firstMatch(text, /"IOPlatformUUID"\s*=\s*"([^"]+)"/);
    if (uuid) return uuid;
    throw new MachineIdentityError(
      '无法从 ioreg 读取 IOPlatformUUID，机器身份不可确定；拒绝使用随机值或常量兜底。',
    );
  }

  if (process.platform === 'win32') {
    const text = run('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid']);
    const guid = firstMatch(text, /MachineGuid\s+REG_SZ\s+(\S+)/i);
    if (guid) return guid;
    throw new MachineIdentityError(
      '无法从注册表 HKLM\\SOFTWARE\\Microsoft\\Cryptography 读取 MachineGuid，机器身份不可确定；拒绝使用随机值或常量兜底。',
    );
  }

  // Linux / 其他 POSIX
  for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try {
      const value = readFileSync(file, 'utf8').trim();
      if (value) return value;
    } catch {
      /* 尝试下一个来源 */
    }
  }
  throw new MachineIdentityError(
    '无法读取 /etc/machine-id 或 /var/lib/dbus/machine-id，机器身份不可确定；拒绝使用随机值或常量兜底。',
  );
}

/**
 * 磁盘序列号（只做漂移检测，不参与身份判定）。
 * 取不到时记 `unknown` —— 如实表示「本平台拿不到」，不编造值。
 */
function readDiskSerial(): string {
  if (process.platform === 'darwin') {
    const nvme = run('ioreg', ['-rd1', '-c', 'IONVMeController']);
    const serial = firstMatch(nvme, /"Serial Number"\s*=\s*"([^"]+)"/);
    if (serial) return serial;
    const ahci = run('ioreg', ['-rd1', '-c', 'IOAHCIBlockStorageDevice']);
    const ahciSerial = firstMatch(ahci, /"Serial Number"\s*=\s*"([^"]+)"/);
    if (ahciSerial) return ahciSerial;
    return UNKNOWN;
  }

  if (process.platform === 'win32') {
    const text = run('powershell', [
      '-NoProfile',
      '-Command',
      '(Get-CimInstance Win32_DiskDrive | Select-Object -First 1).SerialNumber',
    ]);
    const serial = text.trim();
    return serial || UNKNOWN;
  }

  const lsblk = run('lsblk', ['-dno', 'SERIAL']);
  const first = lsblk.split('\n').map((line) => line.trim()).find((line) => line !== '');
  return first ?? UNKNOWN;
}

export function collectMachineIdentity(): MachineIdentity {
  const machineId = readMachineId();
  const cpus = os.cpus();

  const components: MachineComponents = {
    platform: process.platform,
    arch: process.arch,
    cpuModel: cpus[0]?.model ?? UNKNOWN,
    cpuCores: cpus.length,
    diskSerial: readDiskSerial(),
    hostname: os.hostname(),
  };

  return {
    machineId,
    fingerprint: machineFingerprint(machineId),
    components,
  };
}
