import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSafeRemoteHttpUrl } from '../../../src/shared/plugin-sdk.js';

export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
export const IMAGE_FETCH_TIMEOUT_MS = 15_000;

export interface ImageFormatInfo {
  readonly ext: '.png' | '.jpg' | '.webp' | '.gif';
  readonly mime: string;
}

export interface FetchedImage {
  readonly source: string;
  readonly sourcePreview: string;
  readonly bytes: Uint8Array;
  readonly contentHash: string;
  readonly format: ImageFormatInfo;
}

export function detectImageFormat(bytes: Uint8Array): ImageFormatInfo | null {
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return { ext: '.png', mime: 'image/png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { ext: '.webp', mime: 'image/webp' };
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return { ext: '.gif', mime: 'image/gif' };
  }
  return null;
}

function parseDataUrlBytes(source: string): Uint8Array {
  const commaIdx = source.indexOf(',');
  if (commaIdx <= 5) {
    throw Error('INVALID_DATA_URL');
  }
  const meta = source.slice(5, commaIdx);
  const payload = source.slice(commaIdx + 1);
  if (/;base64/i.test(meta)) {
    return new Uint8Array(Buffer.from(payload, 'base64'));
  }
  return new Uint8Array(Buffer.from(decodeURIComponent(payload), 'utf8'));
}

async function fetchHttpImageBytes(
  url: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array> {
  const safeInitial = parseSafeRemoteHttpUrl(url);
  if (!safeInitial) {
    throw Error('IMAGE_URL_BLOCKED: 图片链接无效或目标地址受限');
  }
  const timeoutSignal = AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS);
  const combined = AbortSignal.any([signal, timeoutSignal]);
  const res = await fetchImpl(safeInitial.href, {
    method: 'GET',
    redirect: 'follow',
    signal: combined,
    headers: {
      accept: 'image/jpeg,image/png,image/webp,image/gif,*/*;q=0.5',
    },
  });
  if (res.url && !parseSafeRemoteHttpUrl(res.url)) {
    await res.body?.cancel().catch(() => {});
    throw Error('IMAGE_REDIRECT_BLOCKED: 图片重定向至受限地址');
  }
  if (!res.ok) {
    throw Error(`IMAGE_HTTP_STATUS_${res.status}`);
  }
  const contentLenHeader = res.headers.get('content-length');
  if (contentLenHeader) {
    const declaredLen = Number(contentLenHeader);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_IMAGE_BYTES) {
      throw Error(`IMAGE_TOO_LARGE:${declaredLen}`);
    }
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > MAX_IMAGE_BYTES) {
      throw Error(`IMAGE_TOO_LARGE:${buf.byteLength}`);
    }
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_IMAGE_BYTES) {
          await reader.cancel('IMAGE_TOO_LARGE').catch(() => {});
          throw Error(`IMAGE_TOO_LARGE:${total}`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function readLocalImageBytes(rawPath: string): Promise<Uint8Array> {
  const resolved = rawPath.startsWith('file://') ? fileURLToPath(rawPath) : path.resolve(rawPath);
  const info = await stat(resolved);
  if (!info.isFile()) {
    throw Error('IMAGE_LOCAL_NOT_A_FILE');
  }
  if (info.size > MAX_IMAGE_BYTES) {
    throw Error(`IMAGE_TOO_LARGE:${info.size}`);
  }
  const buf = await readFile(resolved);
  return new Uint8Array(buf);
}

export async function fetchAndValidateImage(
  rawSource: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<FetchedImage> {
  const source = rawSource.trim();
  if (!source) {
    throw Error('IMAGE_SOURCE_EMPTY');
  }

  let bytes: Uint8Array;
  let sourcePreview: string;
  if (/^https?:\/\//i.test(source)) {
    bytes = await fetchHttpImageBytes(source, signal, fetchImpl);
    sourcePreview = source;
  } else if (/^data:/i.test(source)) {
    bytes = parseDataUrlBytes(source);
    if (bytes.byteLength > MAX_IMAGE_BYTES) {
      throw Error(`IMAGE_TOO_LARGE:${bytes.byteLength}`);
    }
    sourcePreview = `data-image (${bytes.byteLength} bytes)`;
  } else {
    bytes = await readLocalImageBytes(source);
    sourcePreview = path.basename(source);
  }

  if (bytes.byteLength === 0) {
    throw Error('IMAGE_EMPTY_BYTES');
  }
  const format = detectImageFormat(bytes);
  if (!format) {
    throw Error('INVALID_IMAGE_MAGIC_BYTES: 仅支持 PNG / JPEG / WebP / GIF 图片');
  }
  const contentHash = createHash('sha256').update(bytes).digest('hex');
  return {
    source,
    sourcePreview,
    bytes,
    contentHash,
    format,
  };
}

export async function cleanupTempFiles(paths: readonly string[]): Promise<void> {
  for (const filePath of paths) {
    if (!filePath) continue;
    await unlink(filePath).catch(() => {});
  }
}

export interface MaterializedImageFile {
  readonly source: string;
  readonly contentHash: string;
  readonly tempFilePath: string;
}

export async function withMaterializedTempImages<R>(
  dataDir: string,
  images: readonly FetchedImage[],
  work: (
    materialized: readonly MaterializedImageFile[],
    tempPaths: readonly string[],
  ) => Promise<R>,
): Promise<R> {
  const tmpDir = path.join(dataDir, 'tmp');
  await mkdir(tmpDir, { recursive: true });
  const tempPaths: string[] = [];
  const materialized: MaterializedImageFile[] = [];

  try {
    for (const img of images) {
      const tempFilePath = path.join(tmpDir, `ocr-${randomUUID()}${img.format.ext}`);
      await writeFile(tempFilePath, img.bytes);
      tempPaths.push(tempFilePath);
      materialized.push({
        source: img.source,
        contentHash: img.contentHash,
        tempFilePath,
      });
    }
    return await work(materialized, tempPaths);
  } finally {
    await cleanupTempFiles(tempPaths);
  }
}
