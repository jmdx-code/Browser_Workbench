import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

export interface SecretProtector {
  isAvailable(): boolean;
  encryptBatch(values: readonly string[]): string[];
  decryptBatch(values: readonly string[]): string[];
}

export type SheetSecretProtector = SecretProtector;

const ENC_SAFE_PREFIX = 'enc:safe:v1:';
const ENC_DPAPI_PREFIX = 'enc:dpapi:v1:';
const ENC_CUSTOM_PREFIX = 'enc:custom:v1:';

export const isEncryptedSecret = (v: unknown): v is string =>
  typeof v === 'string' &&
  (v.startsWith(ENC_SAFE_PREFIX) ||
    v.startsWith(ENC_DPAPI_PREFIX) ||
    v.startsWith(ENC_CUSTOM_PREFIX));

interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

function resolveElectronSafeStorage(): SafeStorageLike | null {
  if (!process.versions?.electron) return null;
  try {
    const mod = createRequire(import.meta.url)('electron') as {
      safeStorage?: Partial<SafeStorageLike>;
    };
    const ss = mod?.safeStorage;
    return ss?.isEncryptionAvailable?.() && ss.encryptString && ss.decryptString
      ? (ss as SafeStorageLike)
      : null;
  } catch {
    return null;
  }
}

const makeDpapiScript = (op: 'Protect' | 'Unprotect') =>
  '[Console]::InputEncoding=[Text.Encoding]::UTF8;[Console]::OutputEncoding=[Text.Encoding]::UTF8;Add-Type -AssemblyName System.Security;' +
  '$items=[Console]::In.ReadToEnd()|ConvertFrom-Json;$out=@();foreach($s in @($items)){' +
  (op === 'Protect'
    ? '$b=[Text.Encoding]::UTF8.GetBytes([string]$s);$out+=[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$null,"CurrentUser"))'
    : '$b=[Convert]::FromBase64String([string]$s);$out+=[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$null,"CurrentUser"))') +
  '};ConvertTo-Json -InputObject @($out) -Compress';

function runPsDpapiBatch(op: 'Protect' | 'Unprotect', items: readonly string[]): string[] {
  const stdout = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', makeDpapiScript(op)],
    { input: JSON.stringify(items), encoding: 'utf8', timeout: 15_000, windowsHide: true },
  );
  const parsed = JSON.parse(stdout.trim()) as unknown;
  if (!Array.isArray(parsed) || parsed.length !== items.length)
    throw new Error('DPAPI batch length mismatch');
  return parsed.map(String);
}

export function createDefaultSecretProtector(): SecretProtector {
  const encCache = new Map<string, string>();
  const decCache = new Map<string, string>();
  const remember = (map: Map<string, string>, k: string, v: string) => {
    if (map.size >= 512) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(k, v);
  };
  let dpapiChecked = false;
  let dpapiAvailable = false;
  const checkDpapi = (): boolean => {
    if (process.env.WORKBENCH_DISABLE_DPAPI === '1' || process.platform !== 'win32') return false;
    if (!dpapiChecked) {
      dpapiChecked = true;
      try {
        dpapiAvailable = Boolean(runPsDpapiBatch('Protect', ['__probe__'])[0]);
      } catch {
        dpapiAvailable = false;
      }
    }
    return dpapiAvailable;
  };
  return {
    isAvailable: () =>
      process.env.WORKBENCH_DISABLE_DPAPI !== '1' &&
      (resolveElectronSafeStorage() !== null || checkDpapi()),
    encryptBatch(values: readonly string[]): string[] {
      const out = [...values];
      const safe = resolveElectronSafeStorage();
      const pending: Array<{ idx: number; val: string }> = [];
      values.forEach((v, i) => {
        if (!v || isEncryptedSecret(v)) return;
        const cached = encCache.get(v);
        if (cached) out[i] = cached;
        else if (safe) {
          const enc = `${ENC_SAFE_PREFIX}${safe.encryptString(v).toString('base64')}`;
          remember(encCache, v, enc);
          remember(decCache, enc, v);
          out[i] = enc;
        } else pending.push({ idx: i, val: v });
      });
      if (pending.length && checkDpapi()) {
        const encList = runPsDpapiBatch(
          'Protect',
          pending.map((p) => p.val),
        );
        pending.forEach((p, j) => {
          const enc = `${ENC_DPAPI_PREFIX}${encList[j] ?? ''}`;
          remember(encCache, p.val, enc);
          remember(decCache, enc, p.val);
          out[p.idx] = enc;
        });
      }
      return out;
    },
    decryptBatch(values: readonly string[]): string[] {
      const out = [...values];
      const safe = resolveElectronSafeStorage();
      const pending: Array<{ idx: number; b64: string; raw: string }> = [];
      values.forEach((v, i) => {
        if (!isEncryptedSecret(v)) return;
        const cached = decCache.get(v);
        if (cached !== undefined) out[i] = cached;
        else if (v.startsWith(ENC_SAFE_PREFIX) && safe) {
          try {
            const plain = safe.decryptString(
              Buffer.from(v.slice(ENC_SAFE_PREFIX.length), 'base64'),
            );
            remember(decCache, v, plain);
            out[i] = plain;
          } catch {
            out[i] = '';
          }
        } else if (v.startsWith(ENC_DPAPI_PREFIX)) {
          pending.push({ idx: i, b64: v.slice(ENC_DPAPI_PREFIX.length), raw: v });
        }
      });
      if (pending.length && process.platform === 'win32') {
        try {
          const decList = runPsDpapiBatch(
            'Unprotect',
            pending.map((p) => p.b64),
          );
          pending.forEach((p, j) => {
            const plain = decList[j] ?? '';
            remember(decCache, p.raw, plain);
            out[p.idx] = plain;
          });
        } catch {
          pending.forEach((p) => {
            out[p.idx] = '';
          });
        }
      }
      return out;
    },
  };
}
