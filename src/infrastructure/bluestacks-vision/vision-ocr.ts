import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { isLocalAvatar } from '../../shared/group-bumper.js';
import { parseSafeRemoteHttpUrl } from '../../shared/url-safety.js';
import { attachChildJsonlReader } from '../bluestacks-win32.js';
import { clampCrop, getCanonicalFrame, type RectBounds } from './vision-xml.js';
const WINRT_OCR_POWERSHELL_SCRIPT = `
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.DataWriter, Windows.Foundation, ContentType = WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and $_.IsGenericMethod })[0]
function Await-WinRT($op, [Type]$resultType) {
  return $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op)).GetAwaiter().GetResult()
}
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line -eq "__EXIT__") { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $reqId = 0
  try {
    $req = $line | ConvertFrom-Json
    $reqId = [int]$req.id
    if ($null -eq $engine) {
      [Console]::Out.WriteLine((@{ id = $reqId; text = "" } | ConvertTo-Json -Compress))
      [Console]::Out.Flush()
      continue
    }
    $bytes = [Convert]::FromBase64String([string]$req.b64)
    $stream = $null; $writer = $null; $bmp = $null
    try {
      $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
      $writer = New-Object Windows.Storage.Streams.DataWriter($stream.GetOutputStreamAt(0))
      $writer.WriteBytes($bytes)
      $null = Await-WinRT ($writer.StoreAsync()) ([uint32])
      $writer.DetachStream() | Out-Null; $writer.Dispose(); $writer = $null
      $stream.Seek(0)
      $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $bmp = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      $res = Await-WinRT ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
      [Console]::Out.WriteLine((@{ id = $reqId; text = [string]$res.Text } | ConvertTo-Json -Compress))
      [Console]::Out.Flush()
    } finally {
      if ($null -ne $bmp) { try { $bmp.Dispose() } catch {} }
      if ($null -ne $writer) { try { $writer.Dispose() } catch {} }
      if ($null -ne $stream) { try { $stream.Dispose() } catch {} }
    }
  } catch {
    [Console]::Out.WriteLine((@{ id = $reqId; text = "" } | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
  }
}
`;
export interface OcrRecognizer {
  recognizeBounds(pngBuffer: Buffer, bounds: RectBounds): Promise<string>;
  /** Recognizes ultra-short single-line ASCII tokens (e.g. "1h") using an anchored high-contrast crop. */
  recognizeShortLine?(pngBuffer: Buffer, bounds: RectBounds): Promise<string>;
  close(): void;
}
export type SpawnOcrProcessFn = () => ChildProcessWithoutNullStreams;
export class WindowsOcrClient implements OcrRecognizer {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private closed = false;
  private readonly timeoutMs: number;
  private readonly spawnChild: SpawnOcrProcessFn;
  private readonly pending = new Map<
    number,
    {
      child: ChildProcessWithoutNullStreams;
      resolve: (text: string) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private queue: Promise<unknown> = Promise.resolve();
  constructor(options: { timeoutMs?: number; spawnChild?: SpawnOcrProcessFn } = {}) {
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.spawnChild =
      options.spawnChild ??
      (() =>
        spawn(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle',
            'Hidden',
            '-Command',
            WINRT_OCR_POWERSHELL_SCRIPT,
          ],
          { windowsHide: true },
        ));
  }
  private ensureProcess(): ChildProcessWithoutNullStreams | null {
    if (this.closed || process.platform !== 'win32') return null;
    if (this.proc && !this.proc.killed && this.proc.exitCode === null && this.proc.stdin.writable)
      return this.proc;
    const child = this.spawnChild();
    attachChildJsonlReader<{ id?: number; text?: string }>(
      child,
      () => this.proc === child,
      (parsed) => {
        if (typeof parsed.id !== 'number') return;
        const waiter = this.pending.get(parsed.id);
        if (waiter && waiter.child === child) {
          clearTimeout(waiter.timer);
          this.pending.delete(parsed.id);
          waiter.resolve(String(parsed.text ?? ''));
        }
      },
    );
    const flushForChild = () => {
      this.clearPendingForChild(child);
      if (this.proc === child) this.proc = null;
    };
    child.stderr.resume();
    child.stdin.on('error', flushForChild);
    child.on('exit', flushForChild);
    child.on('error', flushForChild);
    this.proc = child;
    return child;
  }
  private buildUpscaledContrastPngBase64(
    pngBuffer: Buffer,
    bounds: RectBounds,
    options?: { scale?: number; binarizeThreshold?: number; anchorText?: string },
  ): Promise<string | null> {
    return withCroppedCanvas(pngBuffer, bounds, 10, (canvas, crop, createCanvas) => {
      const scale = options?.scale ?? (crop.height <= 46 ? 3 : 2),
        pad = 18,
        prefixW = options?.anchorText ? 240 : 0,
        innerW = crop.width * scale,
        innerH = crop.height * scale,
        outW = prefixW + innerW + pad * 2,
        outH = innerH + pad * 2,
        out = createCanvas(outW, outH),
        ctx = out.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, outW, outH);
      ctx.drawImage(
        canvas,
        crop.left,
        crop.top,
        crop.width,
        crop.height,
        pad + prefixW,
        pad,
        innerW,
        innerH,
      );
      const imgData = ctx.getImageData(0, 0, outW, outH),
        d = imgData.data;
      let minL = 255,
        maxL = 0;
      for (let y = pad; y < pad + innerH; y++)
        for (let x = pad + prefixW; x < pad + prefixW + innerW; x++) {
          const i = (y * outW + x) * 4,
            lum = Math.round(
              0.299 * (d[i] ?? 0) + 0.587 * (d[i + 1] ?? 0) + 0.114 * (d[i + 2] ?? 0),
            );
          d[i] = lum;
          if (lum < minL) minL = lum;
          if (lum > maxL) maxL = lum;
        }
      const span = Math.max(1, maxL - minL);
      const threshold = options?.binarizeThreshold;
      for (let y = pad; y < pad + innerH; y++)
        for (let x = pad + prefixW; x < pad + prefixW + innerW; x++) {
          const i = (y * outW + x) * 4;
          let stretched =
            span >= 20 ? Math.round((((d[i] ?? 0) - minL) * 255) / span) : (d[i] ?? 0);
          if (threshold !== undefined) stretched = stretched < threshold ? 0 : 255;
          d[i] = d[i + 1] = d[i + 2] = stretched;
          d[i + 3] = 255;
        }
      ctx.putImageData(imgData, 0, 0);
      if (options?.anchorText) {
        ctx.fillStyle = '#000000';
        ctx.font = `bold ${Math.max(16, Math.round(innerH * 0.52))}px Arial`;
        ctx.textBaseline = 'middle';
        ctx.fillText(options.anchorText, pad + 6, Math.round(outH / 2));
      }
      return Buffer.from(out.toBuffer('image/png')).toString('base64');
    });
  }
  private submitOcrTask(prepareBase64: () => Promise<string | null>): Promise<string> {
    const task = this.queue.then(async () => {
      if (this.closed) return '';
      try {
        const b64 = await prepareBase64();
        if (!b64) return '';
        const child = this.ensureProcess();
        if (!child || !child.stdin.writable) return '';
        const id = this.nextId++;
        const rawText = await new Promise<string>((resolve) => {
          const timer = setTimeout(() => {
            this.pending.delete(id);
            if (this.proc === child) this.proc = null;
            try {
              child.kill();
            } catch {}
            resolve('');
          }, this.timeoutMs);
          this.pending.set(id, { child, resolve, timer });
          try {
            child.stdin.write(JSON.stringify({ id, b64 }) + '\n');
          } catch {
            clearTimeout(timer);
            this.pending.delete(id);
            if (this.proc === child) this.proc = null;
            try {
              child.kill();
            } catch {}
            resolve('');
          }
        });
        return rawText.replace(/\s+/g, ' ').trim();
      } catch {
        return '';
      }
    });
    this.queue = task.catch(() => '');
    return task;
  }
  async recognizeBounds(pngBuffer: Buffer, bounds: RectBounds): Promise<string> {
    return this.submitOcrTask(() => this.buildUpscaledContrastPngBase64(pngBuffer, bounds));
  }
  async recognizeShortLine(pngBuffer: Buffer, bounds: RectBounds): Promise<string> {
    const text = await this.submitOcrTask(() =>
      this.buildUpscaledContrastPngBase64(pngBuffer, bounds, {
        scale: 4,
        binarizeThreshold: 190,
        anchorText: 'Time ',
      }),
    );
    return text.replace(/^time\b\s*/i, '').trim();
  }
  private clearPendingForChild(child: ChildProcessWithoutNullStreams): void {
    for (const [id, waiter] of this.pending) {
      if (waiter.child !== child) continue;
      clearTimeout(waiter.timer);
      this.pending.delete(id);
      waiter.resolve('');
    }
  }
  private clearPending(): void {
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      this.pending.delete(id);
      waiter.resolve('');
    }
  }
  close(): void {
    this.closed = true;
    this.clearPending();
    if (this.proc) {
      try {
        if (this.proc.stdin.writable) this.proc.stdin.write('__EXIT__\n');
        this.proc.kill();
      } catch {}
      this.proc = null;
    }
  }
}
const MAX_LOCAL_AVATAR_LEN = 128 * 1024;
const MAX_SIGNATURE_CACHE = 512;
async function withCroppedCanvas<T>(
  pngBuffer: Buffer,
  bounds: RectBounds,
  pad: number,
  draw: (
    canvas: NonNullable<Awaited<ReturnType<typeof getCanonicalFrame>>>['canvas'],
    crop: NonNullable<ReturnType<typeof clampCrop>>,
    createCanvas: typeof import('@napi-rs/canvas').createCanvas,
  ) => T,
): Promise<T | null> {
  const frame = await getCanonicalFrame(pngBuffer),
    crop = frame ? clampCrop(bounds.x1, bounds.y1, bounds.w, bounds.h, pad) : null;
  if (!frame || !crop) return null;
  try {
    const { createCanvas } = await import('@napi-rs/canvas');
    return draw(frame.canvas, crop, createCanvas);
  } catch {
    return null;
  }
}
export async function cropToDataUrl(
  pngBuffer: Buffer,
  bounds: RectBounds,
  size = 96,
): Promise<string | null> {
  return withCroppedCanvas(pngBuffer, bounds, 8, (canvas, crop, createCanvas) => {
    const out = createCanvas(size, size),
      side = Math.min(crop.width, crop.height);
    out
      .getContext('2d')
      .drawImage(
        canvas,
        crop.left + (crop.width - side) / 2,
        crop.top + (crop.height - side) / 2,
        side,
        side,
        0,
        0,
        size,
        size,
      );
    for (const mime of ['image/webp', 'image/jpeg'] as const) {
      for (const quality of [82, 65]) {
        const encoded =
          mime === 'image/webp'
            ? out.toBuffer('image/webp', quality)
            : out.toBuffer('image/jpeg', quality);
        const dataUrl = `data:${mime};base64,${Buffer.from(encoded).toString('base64')}`;
        if (isLocalAvatar(dataUrl) && dataUrl.length <= MAX_LOCAL_AVATAR_LEN) return dataUrl;
      }
    }
    return null;
  });
}
function rgbaToNormalizedSignature(rgba: Uint8ClampedArray): Float32Array | null {
  const rgbLen = (rgba.length / 4) * 3;
  if (rgbLen <= 0) return null;
  const vec = new Float32Array(rgbLen);
  let sum = 0,
    p = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i] ?? 0,
      g = rgba[i + 1] ?? 0,
      b = rgba[i + 2] ?? 0;
    vec[p++] = r;
    vec[p++] = g;
    vec[p++] = b;
    sum += r + g + b;
  }
  const mean = sum / rgbLen;
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = (vec[i] ?? 0) - mean;
    vec[i] = v;
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  if (norm < 160) return null;
  for (let i = 0; i < vec.length; i++) vec[i] = (vec[i] ?? 0) / norm;
  return vec;
}
export function getRegionSignature(
  pngBuffer: Buffer,
  bounds: RectBounds,
): Promise<Float32Array | null> {
  return withCroppedCanvas(pngBuffer, bounds, 8, (canvas, crop, createCanvas) => {
    const c = createCanvas(32, 24),
      ctx = c.getContext('2d');
    ctx.drawImage(canvas, crop.left, crop.top, crop.width, crop.height, 0, 0, 32, 24);
    return rgbaToNormalizedSignature(ctx.getImageData(0, 0, 32, 24).data);
  });
}
export function signatureSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += (a[i] ?? 0) * (b[i] ?? 0);
  return Math.max(0, Math.min(1, (dot + 1) / 2));
}
const avatarFeatureCache = new Map<string, Float32Array[]>();
function extractAvatarMaskedVector(rgba: Uint8ClampedArray): Float32Array | null {
  if (rgba.length < 24 * 24 * 4) return null;
  const out: number[] = [];
  for (let y = 0; y < 24; y++) {
    for (let x = 0; x < 24; x++) {
      const dx = x - 11.5,
        dy = y - 11.5;
      if (dx * dx + dy * dy > 8.8 * 8.8) continue;
      const bdx = x - 20.5,
        bdy = y - 20.0;
      if (bdx * bdx + bdy * bdy <= 6.8 * 6.8) continue;
      const idx = (y * 24 + x) * 4;
      out.push((rgba[idx] ?? 0) / 255, (rgba[idx + 1] ?? 0) / 255, (rgba[idx + 2] ?? 0) / 255);
    }
  }
  return out.length > 0 ? new Float32Array(out) : null;
}
function hybridAvatarVectorSimilarity(a: Float32Array, b: Float32Array): number {
  const n = a.length;
  if (n === 0 || n !== b.length) return 0;
  let dotRaw = 0,
    na = 0,
    nb = 0,
    mad = 0,
    sumA = 0,
    sumB = 0;
  for (let i = 0; i < n; i++) {
    const ai = a[i] ?? 0,
      bi = b[i] ?? 0;
    dotRaw += ai * bi;
    na += ai * ai;
    nb += bi * bi;
    mad += Math.abs(ai - bi);
    sumA += ai;
    sumB += bi;
  }
  const cosRaw = na > 1e-6 && nb > 1e-6 ? dotRaw / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
  const rawScore = cosRaw * Math.max(0, 1 - (mad / n) * 0.65);
  const meanA = sumA / n,
    meanB = sumB / n;
  let dotZ = 0,
    va = 0,
    vb = 0;
  for (let i = 0; i < n; i++) {
    const da = (a[i] ?? 0) - meanA,
      db = (b[i] ?? 0) - meanB;
    dotZ += da * db;
    va += da * da;
    vb += db * db;
  }
  const znccScore =
    va > 1e-5 && vb > 1e-5
      ? Math.max(0, Math.min(1, (dotZ / (Math.sqrt(va) * Math.sqrt(vb)) + 1) / 2))
      : rawScore;
  return 0.55 * rawScore + 0.45 * znccScore;
}
async function getReferenceAvatarVariants(referenceUrl: string): Promise<Float32Array[] | null> {
  const cached = avatarFeatureCache.get(referenceUrl);
  if (cached) return cached;
  try {
    let inputBuffer: Buffer;
    if (referenceUrl.startsWith('data:image/')) {
      const b64 = referenceUrl.split(',')[1];
      if (!b64) return null;
      inputBuffer = Buffer.from(b64, 'base64');
    } else if (referenceUrl.startsWith('https://') || referenceUrl.startsWith('http://')) {
      const safeRef = parseSafeRemoteHttpUrl(referenceUrl);
      if (!safeRef) return null;
      const res = await fetch(safeRef.href, { signal: AbortSignal.timeout(5000) });
      if (res.url && !parseSafeRemoteHttpUrl(res.url)) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      if (!res.ok) return null;
      const declaredLen = Number(res.headers.get('content-length') ?? 0);
      if (Number.isFinite(declaredLen) && declaredLen > 5 * 1024 * 1024) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const rawBuf = Buffer.from(await res.arrayBuffer());
      if (rawBuf.byteLength === 0 || rawBuf.byteLength > 5 * 1024 * 1024) return null;
      inputBuffer = rawBuf;
    } else return null;
    const { createCanvas, loadImage } = await import('@napi-rs/canvas');
    const img = await loadImage(inputBuffer);
    if (!img.width || !img.height) return null;
    const c = createCanvas(24, 24),
      ctx = c.getContext('2d'),
      baseSide = Math.min(img.width, img.height);
    const variants: Float32Array[] = [];
    for (const cropFrac of [1.0, 0.86, 0.78]) {
      for (const offsetY of [-0.05, 0, 0.05]) {
        const sw = baseSide * cropFrac,
          sh = baseSide * cropFrac,
          sx = (img.width - sw) / 2;
        const sy = Math.max(
          0,
          Math.min(img.height - sh, (img.height - sh) / 2 + baseSide * offsetY),
        );
        ctx.clearRect(0, 0, 24, 24);
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, 24, 24);
        const vec = extractAvatarMaskedVector(ctx.getImageData(0, 0, 24, 24).data);
        if (vec) variants.push(vec);
      }
    }
    if (variants.length > 0) {
      if (avatarFeatureCache.size >= MAX_SIGNATURE_CACHE) {
        const oldestKey = avatarFeatureCache.keys().next().value;
        if (oldestKey !== undefined) avatarFeatureCache.delete(oldestKey);
      }
      avatarFeatureCache.set(referenceUrl, variants);
      return variants;
    }
    return null;
  } catch {
    return null;
  }
}
function getRegionAvatarVector(
  pngBuffer: Buffer,
  bounds: RectBounds,
): Promise<Float32Array | null> {
  return withCroppedCanvas(pngBuffer, bounds, 8, (canvas, crop, createCanvas) => {
    const c = createCanvas(24, 24),
      ctx = c.getContext('2d'),
      side = Math.min(crop.width, crop.height);
    ctx.drawImage(
      canvas,
      crop.left + (crop.width - side) / 2,
      crop.top + (crop.height - side) / 2,
      side,
      side,
      0,
      0,
      24,
      24,
    );
    return extractAvatarMaskedVector(ctx.getImageData(0, 0, 24, 24).data);
  });
}
export async function compareAvatarToRegion(
  pngBuffer: Buffer,
  bounds: RectBounds,
  referenceAvatarUrl: string | null,
): Promise<number> {
  if (!referenceAvatarUrl) return 0;
  const [regionVec, refVariants] = await Promise.all([
    getRegionAvatarVector(pngBuffer, bounds),
    getReferenceAvatarVariants(referenceAvatarUrl),
  ]);
  if (!regionVec || !refVariants || refVariants.length === 0) return 0;
  let best = 0;
  for (const refVec of refVariants) {
    const sim = hybridAvatarVectorSimilarity(regionVec, refVec);
    if (sim > best) best = sim;
  }
  return best;
}
function extractMediaGridVector(rgba: Uint8ClampedArray): Float32Array | null {
  if (rgba.length < 24 * 24 * 4) return null;
  const out = new Float32Array(24 * 24 * 3);
  let p = 0;
  for (let i = 0; i < 24 * 24 * 4; i += 4) {
    out[p++] = (rgba[i] ?? 0) / 255;
    out[p++] = (rgba[i + 1] ?? 0) / 255;
    out[p++] = (rgba[i + 2] ?? 0) / 255;
  }
  return out;
}
/** Extracts multi-crop 24x24 RGB visual variants from an image buffer or cropped screen region. */
export async function extractMediaVisualVariants(
  input: Buffer | { png: Buffer; bounds: RectBounds },
): Promise<Float32Array[] | null> {
  try {
    const { createCanvas, loadImage } = await import('@napi-rs/canvas');
    const c = createCanvas(24, 24);
    const ctx = c.getContext('2d');
    const variants: Float32Array[] = [];
    if (Buffer.isBuffer(input)) {
      const img = await loadImage(input);
      if (!img.width || !img.height) return null;
      for (const cropFrac of [1.0, 0.88, 0.78]) {
        const sw = img.width * cropFrac,
          sh = img.height * cropFrac;
        ctx.clearRect(0, 0, 24, 24);
        ctx.drawImage(img, (img.width - sw) / 2, (img.height - sh) / 2, sw, sh, 0, 0, 24, 24);
        const vec = extractMediaGridVector(ctx.getImageData(0, 0, 24, 24).data);
        if (vec) variants.push(vec);
      }
      const aspect = Math.max(img.width / img.height, img.height / img.width);
      if (aspect > 1.15) {
        const baseSide = Math.min(img.width, img.height);
        for (const cropFrac of [1.0, 0.88, 0.78]) {
          const side = baseSide * cropFrac;
          ctx.clearRect(0, 0, 24, 24);
          ctx.drawImage(
            img,
            (img.width - side) / 2,
            (img.height - side) / 2,
            side,
            side,
            0,
            0,
            24,
            24,
          );
          const vec = extractMediaGridVector(ctx.getImageData(0, 0, 24, 24).data);
          if (vec) variants.push(vec);
        }
      }
      return variants.length > 0 ? variants : null;
    }
    const frame = await getCanonicalFrame(input.png);
    const crop = frame
      ? clampCrop(input.bounds.x1, input.bounds.y1, input.bounds.w, input.bounds.h, 16)
      : null;
    if (!frame || !crop) return null;
    for (const cropFrac of [1.0, 0.88, 0.78]) {
      const sw = crop.width * cropFrac,
        sh = crop.height * cropFrac;
      ctx.clearRect(0, 0, 24, 24);
      ctx.drawImage(
        frame.canvas,
        crop.left + (crop.width - sw) / 2,
        crop.top + (crop.height - sh) / 2,
        sw,
        sh,
        0,
        0,
        24,
        24,
      );
      const vec = extractMediaGridVector(ctx.getImageData(0, 0, 24, 24).data);
      if (vec) variants.push(vec);
    }
    return variants.length > 0 ? variants : null;
  } catch {
    return null;
  }
}
/** Compares precomputed reference media variants against a target screenshot region (0..1). */
export async function comparePostMediaSimilarity(
  refVariants: ReadonlyArray<Float32Array> | null,
  targetPng: Buffer,
  targetBounds: RectBounds,
): Promise<number> {
  if (!refVariants || refVariants.length === 0) return 0;
  const targetVariants = await extractMediaVisualVariants({ png: targetPng, bounds: targetBounds });
  if (!targetVariants || targetVariants.length === 0) return 0;
  let best = 0;
  for (const refVec of refVariants) {
    for (const tgtVec of targetVariants) {
      const sim = hybridAvatarVectorSimilarity(tgtVec, refVec);
      if (sim > best) best = sim;
    }
  }
  return best;
}
const normalizePostCompareText = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
/** Computes normalized 0..1 similarity between an expected post caption and observed text. */
export function computePostTextSimilarity(expectedCaption: string, observedText: string): number {
  const exp = normalizePostCompareText(expectedCaption);
  const obs = normalizePostCompareText(observedText);
  if (!exp || !obs) return 0;
  if (exp === obs) return 1;
  if (exp.length >= 4 && obs.includes(exp)) {
    return Math.max(0.92, Math.min(1, exp.length / obs.length));
  }
  if (obs.length >= 4 && exp.includes(obs) && (obs.length >= 6 || obs.length / exp.length >= 0.4)) {
    return Math.max(0.9, Math.min(1, obs.length / exp.length));
  }
  if (exp.length < 2 || obs.length < 2) return 0;
  const bigrams = (str: string) => {
    const map = new Map<string, number>();
    for (let i = 0; i < str.length - 1; i++) {
      const bg = str.slice(i, i + 2);
      map.set(bg, (map.get(bg) ?? 0) + 1);
    }
    return map;
  };
  const ba = bigrams(exp),
    bb = bigrams(obs);
  let overlap = 0;
  for (const [k, count] of ba) overlap += Math.min(count, bb.get(k) ?? 0);
  return (2 * overlap) / (exp.length + obs.length - 2);
}
