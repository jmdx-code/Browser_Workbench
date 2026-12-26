import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { ProductError } from '../../domain/workspace.js';
import {
  BluestacksEvidenceItem,
  BluestacksEvidenceListResponse,
  type BluestacksEvidenceItem as BluestacksEvidenceItemType,
} from '../../shared/bluestacks.js';
import { flattenLiteNodes, type LiteXmlNode } from '../bluestacks-vision.js';

export const BS_EVIDENCE_IMAGE_RE = /^[a-zA-Z0-9._-]{4,120}\.jpg$/;
export const MAX_BS_EVIDENCE_ENTRIES = 48;
const BS_EVIDENCE_COOLDOWN_WINDOW_MS = 600_000;
const BS_EVIDENCE_COOLDOWN_MAX_PER_KEY = 2;
const BS_EVIDENCE_PRUNE_INSTANCE_SOFT_CAP = 8;
const SENSITIVE_STAGE_RE = /login|password|2fa|totp/i;
const EVIDENCE_STAMP_PREFIX_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-/;

export function sanitizeEvidenceText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[redacted-email]')
    .replace(/\b(?:EAA[A-Za-z0-9]{12,}|ya29\.[A-Za-z0-9_-]{12,})\b/g, '[redacted-token]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(/\b(c_user|xs|fr|datr)=([^;\s]+)/gi, '$1=[redacted]')
    .replace(/\b(password|passwd|pwd|secret|totp)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(
      /(?<!\d)\+?\d{1,3}[\s-]\d{2,4}[\s-]\d{3,6}(?:[\s-]\d{2,4})?(?!\d)/g,
      '[redacted-phone]',
    )
    .replace(/(?<!\d)\d{6}(?!\d)/g, '[redacted-otp]');
}

const sanitizePathSegment = (raw: string, fallback: string, maxLen = 32): string => {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
  return cleaned || fallback;
};

async function encodeThumbnailJpeg(png: Buffer): Promise<Buffer> {
  try {
    const img = await loadImage(png);
    const w = Number(img.width) || 450;
    const h = Number(img.height) || 800;
    const scale = Math.min(1, 450 / w, 800 / h);
    const targetW = Math.max(1, Math.round(w * scale));
    const targetH = Math.max(1, Math.round(h * scale));
    const canvas = createCanvas(targetW, targetH);
    canvas.getContext('2d').drawImage(img, 0, 0, targetW, targetH);
    const out = canvas.toBuffer('image/jpeg', 68);
    if (out.length > 0) return out;
  } catch {}
  return png.subarray(0, 65536);
}

export interface CaptureBluestacksEvidenceInput {
  instanceId: string;
  instanceName: string;
  fbLiteVersion?: string | null;
  stage: string;
  reason: string;
  png: Buffer;
  xml: LiteXmlNode | null;
  ocrSummary?: string;
  sensitive?: boolean;
}

export class BluestacksEvidenceRecorder {
  readonly dir: string;
  private readonly recentCapturesByKey = new Map<string, number[]>();
  constructor(
    dataDir: string,
    private readonly maxEntries = MAX_BS_EVIDENCE_ENTRIES,
    private readonly nowFn: () => number = () => Date.now(),
  ) {
    this.dir = path.join(dataDir, 'logs', 'bs-evidence');
  }

  private resolveSafePath(fileName: string): string {
    if (!BS_EVIDENCE_IMAGE_RE.test(fileName))
      throw new ProductError('INVALID_EVIDENCE_FILENAME', '无效的取证图片文件名', 400);
    const resolved = path.resolve(this.dir, fileName);
    const rootResolved = path.resolve(this.dir);
    if (!resolved.startsWith(rootResolved + path.sep))
      throw new ProductError('INVALID_EVIDENCE_FILENAME', '取证文件路径越界', 400);
    return resolved;
  }

  private checkAndRecordCooldown(instanceId: string, stageSlug: string, now: number): boolean {
    const key = `${instanceId}::${stageSlug}`;
    const cutoff = now - BS_EVIDENCE_COOLDOWN_WINDOW_MS;
    const prev = this.recentCapturesByKey.get(key) ?? [];
    const active = prev.filter((ts) => ts > cutoff);
    if (active.length >= BS_EVIDENCE_COOLDOWN_MAX_PER_KEY) {
      this.recentCapturesByKey.set(key, active);
      return false;
    }
    active.push(now);
    this.recentCapturesByKey.set(key, active);
    return true;
  }

  private async resolveEvidenceInstanceKey(jsonFileName: string): Promise<string> {
    try {
      const raw = JSON.parse(await readFile(path.join(this.dir, jsonFileName), 'utf8')) as {
        instanceId?: unknown;
      };
      if (typeof raw.instanceId === 'string' && raw.instanceId.trim()) {
        return raw.instanceId.trim();
      }
    } catch {}
    const base = jsonFileName.slice(0, -'.json'.length);
    const rest = base.replace(EVIDENCE_STAMP_PREFIX_RE, '');
    const firstPart = rest.split('-')[0];
    return firstPart || rest || base;
  }

  async capture(input: CaptureBluestacksEvidenceInput): Promise<BluestacksEvidenceItemType | null> {
    if (input.sensitive || SENSITIVE_STAGE_RE.test(input.stage)) return null;
    try {
      const now = this.nowFn();
      const instSlug = sanitizePathSegment(input.instanceId, 'inst', 24);
      const stageSlug = sanitizePathSegment(input.stage, 'stage', 32);
      if (!this.checkAndRecordCooldown(input.instanceId, stageSlug, now)) return null;
      await mkdir(this.dir, { recursive: true });
      const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
      const id = `${stamp}-${instSlug}-${stageSlug}`;
      const fileName = `${id}.jpg`;
      const jsonFileName = `${id}.json`;
      const jpegBuf = await encodeThumbnailJpeg(input.png);
      const reason = sanitizeEvidenceText(input.reason).slice(0, 240);
      const ocrSummary = sanitizeEvidenceText(input.ocrSummary ?? '').slice(0, 600);
      const clickableNodes = flattenLiteNodes(input.xml)
        .filter((n) => n.clickable)
        .slice(0, 40)
        .map((n) => ({
          bounds: n.bounds,
          resourceId: n.resourceId.slice(0, 80),
          className: n.className.slice(0, 80),
          text: sanitizeEvidenceText(`${n.text} ${n.contentDesc}`.trim()).slice(0, 120),
        }));
      const item: BluestacksEvidenceItemType = BluestacksEvidenceItem.parse({
        id,
        fileName,
        jsonFileName,
        capturedAt: now,
        instanceId: input.instanceId,
        instanceName: sanitizeEvidenceText(input.instanceName || input.instanceId).slice(0, 80),
        fbLiteVersion: input.fbLiteVersion ?? null,
        stage: stageSlug,
        reason,
        sizeBytes: jpegBuf.length,
      });
      await writeFile(path.join(this.dir, fileName), jpegBuf);
      await writeFile(
        path.join(this.dir, jsonFileName),
        JSON.stringify({ ...item, ocrSummary, clickableNodes }, null, 2),
        'utf8',
      );
      await this.prune();
      return item;
    } catch {
      return null;
    }
  }

  private async prune(): Promise<void> {
    const files = await readdir(this.dir).catch(() => []);
    const jsons = files.filter((f) => f.endsWith('.json')).sort();
    let totalCount = jsons.length;
    if (totalCount <= this.maxEntries) return;
    const byInstance = new Map<string, string[]>();
    for (const jf of jsons) {
      const key = await this.resolveEvidenceInstanceKey(jf);
      const bucket = byInstance.get(key);
      if (bucket) bucket.push(jf);
      else byInstance.set(key, [jf]);
    }
    const staleJsons: string[] = [];
    while (totalCount > this.maxEntries) {
      let victimKey: string | null = null;
      let victimBucket: string[] | null = null;
      for (const [key, bucket] of byInstance) {
        if (bucket.length <= BS_EVIDENCE_PRUNE_INSTANCE_SOFT_CAP) continue;
        if (
          !victimBucket ||
          bucket.length > victimBucket.length ||
          (bucket.length === victimBucket.length && (bucket[0] ?? '') < (victimBucket[0] ?? ''))
        ) {
          victimKey = key;
          victimBucket = bucket;
        }
      }
      if (!victimBucket) {
        for (const [key, bucket] of byInstance) {
          if (bucket.length === 0) continue;
          if (
            !victimBucket ||
            bucket.length > victimBucket.length ||
            (bucket.length === victimBucket.length && (bucket[0] ?? '') < (victimBucket[0] ?? ''))
          ) {
            victimKey = key;
            victimBucket = bucket;
          }
        }
      }
      if (!victimBucket || victimKey === null) break;
      const oldest = victimBucket.shift();
      if (!oldest) break;
      staleJsons.push(oldest);
      totalCount--;
      if (victimBucket.length === 0) byInstance.delete(victimKey);
    }
    for (const staleJson of staleJsons) {
      const base = staleJson.slice(0, -'.json'.length);
      await unlink(path.join(this.dir, staleJson)).catch(() => {});
      await unlink(path.join(this.dir, `${base}.jpg`)).catch(() => {});
    }
  }

  async list(): Promise<zListResult> {
    const files = await readdir(this.dir).catch(() => []);
    const jsons = files
      .filter((f) => f.endsWith('.json'))
      .sort()
      .reverse();
    const items: BluestacksEvidenceItemType[] = [];
    for (const jf of jsons) {
      try {
        const rawObj = JSON.parse(await readFile(path.join(this.dir, jf), 'utf8')) as Record<
          string,
          unknown
        >;
        const parsed = BluestacksEvidenceItem.safeParse({
          id: rawObj.id,
          fileName: rawObj.fileName,
          jsonFileName: rawObj.jsonFileName,
          capturedAt: rawObj.capturedAt,
          instanceId: rawObj.instanceId,
          instanceName: rawObj.instanceName,
          fbLiteVersion: rawObj.fbLiteVersion ?? null,
          stage: rawObj.stage,
          reason: rawObj.reason,
          sizeBytes: rawObj.sizeBytes,
        });
        if (!parsed.success) continue;
        if (!BS_EVIDENCE_IMAGE_RE.test(parsed.data.fileName)) continue;
        const imgStat = await stat(path.join(this.dir, parsed.data.fileName)).catch(() => null);
        if (!imgStat) continue;
        items.push({ ...parsed.data, sizeBytes: imgStat.size });
      } catch {}
    }
    return BluestacksEvidenceListResponse.parse({ items, total: items.length });
  }

  async readImage(fileName: string): Promise<Buffer | null> {
    const target = this.resolveSafePath(fileName);
    return await readFile(target).catch(() => null);
  }

  async clear(): Promise<number> {
    this.recentCapturesByKey.clear();
    const files = await readdir(this.dir).catch(() => []);
    let removed = 0;
    for (const f of files) {
      if (!f.endsWith('.jpg') && !f.endsWith('.json')) continue;
      await unlink(path.join(this.dir, f)).catch(() => {});
      if (f.endsWith('.json')) removed++;
    }
    return removed;
  }
}

type zListResult = ReturnType<typeof BluestacksEvidenceListResponse.parse>;

export async function collectRecentBluestacksEvidenceForZip(
  dataDir: string,
  maxItems = 10,
  maxTotalBytes = 800 * 1024,
): Promise<Array<{ name: string; data: Buffer }>> {
  const recorder = new BluestacksEvidenceRecorder(dataDir);
  const { items } = await recorder.list().catch(() => ({ items: [], total: 0 }));
  const entries: Array<{ name: string; data: Buffer }> = [];
  let totalBytes = 0;
  for (const item of items.slice(0, maxItems)) {
    const [imgBuf, jsonBuf] = await Promise.all([
      readFile(path.join(recorder.dir, item.fileName)).catch(() => null),
      readFile(path.join(recorder.dir, item.jsonFileName)).catch(() => null),
    ]);
    if (!imgBuf && !jsonBuf) continue;
    const pairSize = (imgBuf?.length ?? 0) + (jsonBuf?.length ?? 0);
    if (entries.length > 0 && totalBytes + pairSize > maxTotalBytes) break;
    if (jsonBuf) entries.push({ name: `5-bs-evidence/${item.jsonFileName}`, data: jsonBuf });
    if (imgBuf) entries.push({ name: `5-bs-evidence/${item.fileName}`, data: imgBuf });
    totalBytes += pairSize;
  }
  return entries;
}
