import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { Socket } from 'node:net';
import {
  bluestacksDisplayTitle,
  hasUnsupportedOcrScript,
  nameSimilarity,
  type BluestacksInstance,
} from '../../shared/bluestacks.js';
import type { BluestacksDeviceManager } from '../bluestacks-device-manager.js';
import {
  detectHomeTabBar,
  extractActionBars,
  extractPostCards,
  findGroupSortButtonNode,
  findJoinGroupButtonNode,
  findTextInputNode,
  flattenLiteNodes,
  isDarkScreenOrReelMode,
  isGalleryCameraTile,
  isReactionButtonActive,
  isSolidBlueButton,
  makeCanonicalRect,
  type LiteXmlNode,
  type OcrRecognizer,
  type RectBounds,
} from '../bluestacks-vision.js';
export function abortableWait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('TASK_STOPPED'));
  return new Promise<void>((resolveWait, rejectWait) => {
    const onAbort = () => {
      clearTimeout(timer);
      rejectWait(new Error('TASK_STOPPED'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveWait();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
export function runProcess(
  executable: string,
  args: string[],
  options: {
    input?: Buffer | string;
    timeoutMs?: number;
    maxBytes?: number;
    signal?: AbortSignal;
  } = {},
): Promise<Buffer> {
  if (options.signal?.aborted) return Promise.reject(new Error('TASK_STOPPED'));
  return new Promise((resolveResult, reject) => {
    const child = spawn(executable, args, {
        windowsHide: true,
        stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      }),
      out: Buffer[] = [],
      err: Buffer[] = [];
    let bytes = 0,
      reason: string | undefined,
      settled = false,
      exitGraceTimer: ReturnType<typeof setTimeout> | null = null;
    const cleanupStreams = () => {
      for (const s of [child.stdin, child.stdout, child.stderr]) {
        try {
          s?.destroy();
        } catch {}
      }
    };
    const settle = (errObj: Error | null, code?: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitGraceTimer) {
        clearTimeout(exitGraceTimer);
        exitGraceTimer = null;
      }
      options.signal?.removeEventListener('abort', onAbort);
      if (errObj || reason) {
        cleanupStreams();
        reject(errObj ?? new Error(reason));
      } else if (code !== 0)
        reject(new Error(`EXIT_${code}: ${Buffer.concat(err).toString('utf8').trim()}`));
      else resolveResult(Buffer.concat(out));
    };
    const killAndSettle = (r: string) => {
      reason ??= r;
      try {
        child.kill();
      } catch {}
      settle(new Error(reason));
    };
    const onAbort = () => killAndSettle('TASK_STOPPED');
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => killAndSettle('TIMEOUT'), options.timeoutMs ?? 15000);
    const collect = (chunks: Buffer[], buffer: Buffer) => {
      if (settled) return;
      bytes += buffer.length;
      if (bytes > (options.maxBytes ?? 32 * 1024 * 1024)) killAndSettle('OUTPUT_LIMIT');
      else chunks.push(buffer);
    };
    child.stdout?.on('data', (b: Buffer) => collect(out, b));
    child.stderr?.on('data', (b: Buffer) => collect(err, b));
    child.stdin?.on('error', () => {});
    if (options.input !== undefined && child.stdin) {
      child.stdin.write(options.input);
      child.stdin.end();
    }
    child.once('error', (error) => settle(error));
    // `adb start-server` / `connect` may leave inherited pipe handles open after exit.
    child.once('exit', (code) => {
      if (settled) return;
      exitGraceTimer = setTimeout(() => {
        cleanupStreams();
        settle(null, code);
      }, 250);
    });
    child.once('close', (code) => settle(null, code));
  });
}
export function isTcpPortOpen(port: number, timeoutMs = 160): Promise<boolean> {
  return new Promise((resolveOpen) => {
    const socket = new Socket();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveOpen(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, '127.0.0.1');
  });
}
export async function checkTcpPortsBatched(
  ports: ReadonlyArray<number>,
  probeFn: (port: number, timeoutMs?: number) => Promise<boolean> = isTcpPortOpen,
  options: { batchSize?: number; timeoutMs?: number } = {},
): Promise<Set<number>> {
  const uniquePorts = [...new Set(ports.filter((p) => Number.isInteger(p) && p > 0 && p <= 65535))];
  const rawBatch = Number(options.batchSize);
  const rawTimeout = Number(options.timeoutMs);
  const batchSize = Math.max(
    1,
    Math.min(32, Math.round(Number.isFinite(rawBatch) ? rawBatch : 16)),
  );
  const timeoutMs = Math.max(
    80,
    Math.min(5000, Math.round(Number.isFinite(rawTimeout) ? rawTimeout : 300)),
  );
  const open = new Set<number>();
  for (let i = 0; i < uniquePorts.length; i += batchSize) {
    const batch = uniquePorts.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map(async (port) => ({ port, ok: await probeFn(port, timeoutMs).catch(() => false) })),
    );
    for (const r of results) if (r.ok) open.add(r.port);
  }
  return open;
}
export interface ParsedBluestacksConfEntry {
  instanceKey: string;
  displayName: string;
  configuredPort: number;
  statusPort: number | null;
  fbWidth: number;
  fbHeight: number;
}
export function parseBluestacksConfContent(content: string): ParsedBluestacksConfEntry[] {
  const map = new Map<
    string,
    {
      displayName?: string;
      adbPort?: number;
      statusPort?: number;
      fbWidth?: number;
      fbHeight?: number;
    }
  >();
  const normalized = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  for (const line of normalized.split(/\r?\n/)) {
    const m =
      /^bst\.instance\.([^.]+)\.(display_name|adb_port|status\.adb_port|fb_width|fb_height)="([^"]*)"/.exec(
        line.trim(),
      );
    if (!m?.[1] || !m[2]) continue;
    const [, key, field, val = ''] = m,
      entry = map.get(key) ?? {};
    if (field === 'display_name') entry.displayName = val;
    else if (field === 'adb_port') entry.adbPort = Number(val);
    else if (field === 'status.adb_port') entry.statusPort = Number(val);
    else if (field === 'fb_width') entry.fbWidth = Number(val);
    else if (field === 'fb_height') entry.fbHeight = Number(val);
    map.set(key, entry);
  }
  return [...map].map(([instanceKey, v]) => ({
    instanceKey,
    displayName: v.displayName?.trim() || instanceKey,
    configuredPort:
      Number.isInteger(v.adbPort) && (v.adbPort ?? 0) >= 1 && (v.adbPort ?? 0) <= 65535
        ? Number(v.adbPort)
        : 5555,
    statusPort:
      Number.isInteger(v.statusPort) && (v.statusPort ?? 0) >= 1 && (v.statusPort ?? 0) <= 65535
        ? Number(v.statusPort)
        : null,
    fbWidth:
      Number.isInteger(v.fbWidth) && (v.fbWidth ?? 0) >= 100 && (v.fbWidth ?? 0) <= 8000
        ? Number(v.fbWidth)
        : 900,
    fbHeight:
      Number.isInteger(v.fbHeight) && (v.fbHeight ?? 0) >= 100 && (v.fbHeight ?? 0) <= 8000
        ? Number(v.fbHeight)
        : 1600,
  }));
}
let clipboardQueue: Promise<unknown> = Promise.resolve();
export function withClipboardLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = clipboardQueue.then(fn, fn);
  clipboardQueue = next.catch(() => {});
  return next;
}
export async function withPreservedClipboard<T>(
  onBefore: (() => Promise<void>) | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return withClipboardLock(async () => {
    const prev = await getHostClipboard().catch(() => null);
    try {
      if (onBefore) await onBefore();
      return await fn();
    } finally {
      if (prev !== null) await setHostClipboard(prev).catch(() => null);
    }
  });
}
interface ParentPortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data?: unknown }) => void): void;
  start?(): void;
}
const pendingIpcClipboard = new Map<
  string,
  { resolve: (value: string | null) => void; timer: ReturnType<typeof setTimeout> }
>();
let ipcClipboardBoundPort: ParentPortLike | null = null;
function ensureIpcClipboardPort(): ParentPortLike | null {
  const port = (process as unknown as { parentPort?: ParentPortLike }).parentPort ?? null;
  if (!port) return null;
  if (ipcClipboardBoundPort !== port) {
    ipcClipboardBoundPort = port;
    port.on('message', (event: { data?: unknown }) => {
      const msg = event && typeof event === 'object' && 'data' in event ? event.data : event;
      if (
        msg &&
        typeof msg === 'object' &&
        'type' in msg &&
        msg.type === 'CLIPBOARD_RESULT' &&
        'reqId' in msg &&
        typeof msg.reqId === 'string'
      ) {
        const pending = pendingIpcClipboard.get(msg.reqId);
        if (!pending) return;
        pendingIpcClipboard.delete(msg.reqId);
        clearTimeout(pending.timer);
        const ok = !('ok' in msg) || msg.ok !== false,
          text = 'text' in msg && typeof msg.text === 'string' ? msg.text : '';
        pending.resolve(ok ? text : null);
      }
    });
    port.start?.();
  }
  return port;
}
async function ipcClipboardRequest(
  payload:
    | { type: 'CLIPBOARD_GET'; reqId: string }
    | { type: 'CLIPBOARD_SET'; reqId: string; text: string },
): Promise<string | null> {
  const port = ensureIpcClipboardPort();
  if (!port) return null;
  return new Promise<string | null>((resolveReq) => {
    const timer = setTimeout(() => {
      pendingIpcClipboard.delete(payload.reqId);
      resolveReq(null);
    }, 1500);
    pendingIpcClipboard.set(payload.reqId, { resolve: resolveReq, timer });
    try {
      port.postMessage(payload);
    } catch {
      clearTimeout(timer);
      pendingIpcClipboard.delete(payload.reqId);
      resolveReq(null);
    }
  });
}
export async function getHostClipboard(): Promise<string> {
  const ipcRes = await ipcClipboardRequest({ type: 'CLIPBOARD_GET', reqId: randomUUID() });
  if (ipcRes !== null) return ipcRes.trim();
  const script =
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' +
    'for ($i = 0; $i -lt 10; $i++) { try { Get-Clipboard -Raw -ErrorAction Stop; exit 0 } catch { if ($i -eq 9) { throw }; Start-Sleep -Milliseconds 60 } }';
  return (
    await runProcess('powershell.exe', ['-NoProfile', '-Sta', '-Command', script], {
      timeoutMs: 8000,
    })
  )
    .toString('utf8')
    .trim();
}
export async function setHostClipboard(text: string): Promise<void> {
  const ipcRes = await ipcClipboardRequest({ type: 'CLIPBOARD_SET', reqId: randomUUID(), text });
  if (ipcRes !== null) return;
  if (!text) {
    await runProcess(
      'powershell.exe',
      ['-NoProfile', '-Sta', '-Command', 'Set-Clipboard -Value $null'],
      { timeoutMs: 8000 },
    ).catch(() => null);
    return;
  }
  const script =
    '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $val = [Console]::In.ReadToEnd(); ' +
    'for ($i = 0; $i -lt 10; $i++) { try { Set-Clipboard -Value $val -ErrorAction Stop; exit 0 } catch { if ($i -eq 9) { throw }; Start-Sleep -Milliseconds 60 } }';
  await runProcess('powershell.exe', ['-NoProfile', '-Sta', '-Command', script], {
    input: Buffer.from(text, 'utf8'),
    timeoutMs: 8000,
  });
}
export const COMMON_INSTALL_DIRS = [
  'C:\\Program Files\\BlueStacks_nxt',
  'D:\\Program Files\\BlueStacks_nxt',
  'E:\\Program Files\\BlueStacks_nxt',
  'F:\\Program Files\\BlueStacks_nxt',
  'C:\\Program Files\\BlueStacks_nxt_cn',
  'D:\\Program Files\\BlueStacks_nxt_cn',
  'C:\\Program Files\\BlueStacks_msi5',
  'D:\\Program Files\\BlueStacks_msi5',
  'D:\\BlueStacks_nxt',
  'E:\\BlueStacks_nxt',
  'F:\\BlueStacks_nxt',
  'C:\\Program Files\\BlueStacks_bgp64',
];
export const COMMON_CONF_PATHS = [
  ...(process.env.PROGRAMDATA
    ? [
        `${process.env.PROGRAMDATA}\\BlueStacks_nxt\\bluestacks.conf`,
        `${process.env.PROGRAMDATA}\\BlueStacks_nxt_cn\\bluestacks.conf`,
        `${process.env.PROGRAMDATA}\\BlueStacks_msi5\\bluestacks.conf`,
      ]
    : []),
  'C:\\ProgramData\\BlueStacks_nxt\\bluestacks.conf',
  'D:\\BlueStacks_nxt\\bluestacks.conf',
  'C:\\ProgramData\\BlueStacks_nxt_cn\\bluestacks.conf',
  'D:\\BlueStacks_nxt_cn\\bluestacks.conf',
  'C:\\ProgramData\\BlueStacks_msi5\\bluestacks.conf',
  'D:\\BlueStacks_msi5\\bluestacks.conf',
  'E:\\BlueStacks_nxt\\bluestacks.conf',
  'F:\\BlueStacks_nxt\\bluestacks.conf',
  'G:\\BlueStacks_nxt\\bluestacks.conf',
  'H:\\BlueStacks_nxt\\bluestacks.conf',
];
export type RunnerDevicePort = Pick<
  BluestacksDeviceManager,
  'dumpXml' | 'screencap' | 'tap900' | 'swipe900' | 'keyevent' | 'openDeepLink'
> &
  Partial<
    Pick<
      BluestacksDeviceManager,
      | 'pasteIntoFocused'
      | 'detectAbnormalScreen'
      | 'detectAbnormalScreenDetail'
      | 'reportAbnormalAccountState'
      | 'isLoginOrLoggedOutXml'
      | 'getEvidenceRecorder'
      | 'openOwnProfileTimeline'
    >
  >;
export function isTaskStoppedError(err: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted || (err instanceof Error && err.message === 'TASK_STOPPED'));
}
export function sha256NumericId(seed: string): string {
  return BigInt('0x' + createHash('sha256').update(seed).digest('hex').slice(0, 14)).toString(10);
}
const captureScreenAndXml = async (
  devices: Pick<RunnerDevicePort, 'dumpXml' | 'screencap'>,
  serial: string,
  sw: number,
  sh: number,
  signal?: AbortSignal,
) => {
  const [xml, png] = await Promise.all([
    devices.dumpXml(serial, sw, sh, signal),
    devices.screencap(serial, signal),
  ]);
  return { xml, png };
};
const detectAbnormalScreenCompat = async (
  devices: Pick<RunnerDevicePort, 'detectAbnormalScreen' | 'isLoginOrLoggedOutXml'>,
  serial: string,
  xml: LiteXmlNode | null,
  png: Buffer | undefined,
  signal: AbortSignal,
) =>
  typeof devices.detectAbnormalScreen === 'function'
    ? await devices.detectAbnormalScreen(serial, xml, png, signal)
    : typeof devices.isLoginOrLoggedOutXml === 'function' && devices.isLoginOrLoggedOutXml(xml)
      ? 'logged-out'
      : null;
type AbnormalScreenDetailResult = {
  state: 'logged-out' | 'verification' | 'restricted';
  reason: string;
  ocrText: string;
  png: Buffer | null;
};
const defaultAbnormalErrorMessage = (
  state: 'logged-out' | 'verification' | 'restricted',
  detailReason?: string,
): string => {
  const clean = detailReason?.trim();
  if (clean) return clean;
  return state === 'logged-out'
    ? 'FB Lite 账号已退出登录'
    : state === 'verification'
      ? 'FB Lite 账号触发安全验证 (Checkpoint)'
      : 'FB Lite 账号已被封禁或停用';
};
const detectAbnormalScreenDetailCompat = async (
  devices: Pick<
    RunnerDevicePort,
    'detectAbnormalScreenDetail' | 'detectAbnormalScreen' | 'isLoginOrLoggedOutXml'
  >,
  serial: string,
  xml: LiteXmlNode | null,
  png: Buffer | undefined,
  signal: AbortSignal,
): Promise<AbnormalScreenDetailResult | null> => {
  if (typeof devices.detectAbnormalScreenDetail === 'function') {
    return await devices.detectAbnormalScreenDetail(serial, xml, png, signal);
  }
  const abn = await detectAbnormalScreenCompat(devices, serial, xml, png, signal);
  if (!abn) return null;
  return {
    state: abn,
    reason: defaultAbnormalErrorMessage(abn),
    ocrText: '',
    png: png ?? null,
  };
};
const assertHealthyScreen = async (
  devices: Pick<
    RunnerDevicePort,
    | 'detectAbnormalScreenDetail'
    | 'detectAbnormalScreen'
    | 'reportAbnormalAccountState'
    | 'isLoginOrLoggedOutXml'
  >,
  instId: string | undefined,
  serial: string,
  xml: LiteXmlNode | null,
  png: Buffer,
  signal: AbortSignal,
) => {
  const detail = await detectAbnormalScreenDetailCompat(devices, serial, xml, png, signal);
  if (!detail) return;
  if (instId && typeof devices.reportAbnormalAccountState === 'function') {
    await devices
      .reportAbnormalAccountState(instId, detail.state, detail.reason, {
        xml,
        png: detail.png ?? png,
        ocrText: detail.ocrText,
        stage: 'screen-abnormal',
      })
      .catch(() => null);
  }
  throw new Error(defaultAbnormalErrorMessage(detail.state, detail.reason));
};
const ocrCompact = async (ocr: OcrRecognizer, png: Buffer, rect: RectBounds) =>
  (await ocr.recognizeBounds(png, rect)).replace(/\s+/g, '');
export function filterClickableNodes(
  root: LiteXmlNode | null,
  pred: (n: LiteXmlNode) => boolean,
  sortBy: (a: LiteXmlNode, b: LiteXmlNode) => number = (a, b) => a.bounds.y1 - b.bounds.y1,
): LiteXmlNode[] {
  return flattenLiteNodes(root)
    .filter((n) => n.clickable && pred(n))
    .sort(sortBy);
}
const waitAfter = (op: Promise<unknown>, waitMs: number, signal: AbortSignal) =>
  op.then(() => (waitMs > 0 ? abortableWait(waitMs, signal) : undefined));
export async function findOcrNode(
  ocr: OcrRecognizer,
  png: Buffer,
  nodes: readonly LiteXmlNode[],
  pattern: RegExp,
  requireBlue = false,
): Promise<{ node: LiteXmlNode; text: string } | null> {
  for (const node of nodes) {
    if (requireBlue && !(await isSolidBlueButton(png, node.bounds))) continue;
    const text = await ocrCompact(ocr, png, node.bounds);
    if (pattern.test(text)) return { node, text };
  }
  return null;
}
export async function dismissComposerWithDiscard(
  devices: Pick<RunnerDevicePort, 'keyevent' | 'screencap' | 'dumpXml' | 'tap900'>,
  ocr: OcrRecognizer,
  serial: string,
  sw: number,
  sh: number,
  signal: AbortSignal,
): Promise<void> {
  await devices.keyevent(serial, 4, signal).catch(() => null);
  await abortableWait(700, signal).catch(() => null);
  const [dlgPng, dlgXml] = await Promise.all([
    devices.screencap(serial, signal).catch(() => null),
    devices.dumpXml(serial, sw, sh, signal).catch(() => null),
  ]);
  if (!dlgPng || !dlgXml) return;
  const btns = flattenLiteNodes(dlgXml).filter(
    (n) =>
      n.clickable &&
      n.bounds.w >= 120 &&
      n.bounds.y1 >= 400 &&
      n.bounds.h >= 36 &&
      n.bounds.h <= 120,
  );
  const match = await findOcrNode(ocr, dlgPng, btns, /放弃|放棄|舍弃|捨棄|不保存|不儲存|discard/i);
  if (match) {
    await devices
      .tap900(serial, match.node.bounds.cx, match.node.bounds.cy, sw, sh, signal)
      .catch(() => null);
    await abortableWait(500, signal).catch(() => null);
  }
}
export const GALLERY_NEXT_RE =
  /继续|繼續|continue|下一步|完成|确定|確定|next|done|ရှေ့ဆက်|tiếp|ถัดไป/i;
const GALLERY_CAMERA_RE = /相机|相機|camera|拍照|录像|錄影|ကင်မရာ|máyảnh|กล้อง/i;
const MEDIA_PERM_SCREEN_RE =
  /allowfacebookliteto|allowaccess|accessyourcamera|accessyourphotos|accessphotos|takepictures|permissioncontroller|允许.*访问|允許.*存取|使用.*相机|使用.*相機|访问.*照片|存取.*相片|访问.*媒体|存取.*媒體|权限|權限/i;
const MEDIA_PERM_ALLOW_RE =
  /allowaccess|whileusingtheapp|onlythistime|allowall|^allow$|允许访问|允許存取|使用该应用时允许|使用應用程式時允許|仅在使用该应用时允许|僅在使用應用程式時允許|始终允许|一律允許|^允许$|^允許$|继续|繼續|continue/i;
const MEDIA_PERM_DENY_RE =
  /notnow|deny|don'?tallow|以后再说|稍後再說|暂不|拒絕|拒绝|不允许|不允許|禁止/i;
export async function dismissMediaPermissionPrompts(
  devices: Pick<RunnerDevicePort, 'screencap' | 'dumpXml' | 'tap900'>,
  ocr: OcrRecognizer,
  serial: string,
  sw: number,
  sh: number,
  signal: AbortSignal,
): Promise<boolean> {
  let dismissedAny = false;
  for (let round = 0; round < 4; round++) {
    const { xml, png } = await captureScreenAndXml(devices, serial, sw, sh, signal);
    const fullText = await ocrCompact(ocr, png, makeCanonicalRect(0, 120, 900, 1560)).catch(
      () => '',
    );
    if (!MEDIA_PERM_SCREEN_RE.test(fullText)) break;
    const cands = flattenLiteNodes(xml)
      .filter(
        (n) =>
          n.clickable &&
          n.bounds.w >= 110 &&
          n.bounds.w <= 760 &&
          n.bounds.h >= 38 &&
          n.bounds.h <= 150 &&
          n.bounds.y1 >= 420 &&
          n.bounds.y2 <= 1540,
      )
      .sort((a, b) => b.bounds.y1 - a.bounds.y1 || b.bounds.x2 - a.bounds.x2);
    let allowBtn: LiteXmlNode | null = null;
    for (const c of cands) {
      const txt = await ocrCompact(ocr, png, c.bounds).catch(() => '');
      const combined = `${c.text}${c.contentDesc}${txt}`.replace(/\s+/g, '');
      if (MEDIA_PERM_DENY_RE.test(combined)) continue;
      if (MEDIA_PERM_ALLOW_RE.test(combined) || (await isSolidBlueButton(png, c.bounds))) {
        allowBtn = c;
        break;
      }
    }
    if (!allowBtn) break;
    dismissedAny = true;
    await devices.tap900(serial, allowBtn.bounds.cx, allowBtn.bounds.cy, sw, sh, signal);
    await abortableWait(1700, signal);
  }
  return dismissedAny;
}
function hasVideoTileDescendant(node: LiteXmlNode): boolean {
  if (/gallery_item_video_overlay/i.test(node.resourceId)) return true;
  return node.children.some((ch) => hasVideoTileDescendant(ch));
}
export function extractGalleryGridTiles(root: LiteXmlNode | null): LiteXmlNode[] {
  const all = flattenLiteNodes(root);
  const explicit = all.filter(
    (n) =>
      (/gallery_item_image/i.test(n.resourceId) ||
        /GalleryImageView/i.test(n.className) ||
        hasVideoTileDescendant(n)) &&
      n.bounds.y1 >= 95 &&
      n.bounds.y2 <= 1495 &&
      n.bounds.w >= 100 &&
      n.bounds.w <= 450 &&
      n.bounds.h >= 100 &&
      n.bounds.h <= 480,
  );
  const raw =
    explicit.length > 0
      ? explicit
      : all.filter(
          (n) =>
            n.clickable &&
            n.bounds.y1 >= 100 &&
            n.bounds.y2 <= 1460 &&
            n.bounds.w >= 100 &&
            n.bounds.w <= 450 &&
            n.bounds.h >= 100 &&
            n.bounds.h <= 480,
        );
  const dedup: LiteXmlNode[] = [];
  for (const n of raw) {
    if (
      !dedup.some(
        (k) => Math.abs(k.bounds.x1 - n.bounds.x1) <= 8 && Math.abs(k.bounds.y1 - n.bounds.y1) <= 8,
      )
    ) {
      dedup.push(n);
    }
  }
  return dedup.sort(
    (a, b) =>
      Math.round(a.bounds.y1 / 80) - Math.round(b.bounds.y1 / 80) || a.bounds.x1 - b.bounds.x1,
  );
}
export async function attachGalleryMedia(
  devices: Pick<RunnerDevicePort, 'screencap' | 'dumpXml' | 'tap900'>,
  ocr: OcrRecognizer,
  serial: string,
  sw: number,
  sh: number,
  signal: AbortSignal,
  scanGrid: boolean,
  mediaKind: 'image' | 'video' | 'unknown' = 'image',
): Promise<boolean> {
  await dismissMediaPermissionPrompts(devices, ocr, serial, sw, sh, signal);
  let pickedTile: LiteXmlNode | null = null;
  if (scanGrid) {
    let gridTiles: LiteXmlNode[] = [];
    let pickerPng: Buffer | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await abortableWait(900, signal);
      const { xml: pickerXml, png } = await captureScreenAndXml(devices, serial, sw, sh, signal);
      pickerPng = png;
      gridTiles = extractGalleryGridTiles(pickerXml);
      if (gridTiles.length > 0) break;
    }
    if (gridTiles.length === 0 || !pickerPng) return false;
    let firstNonCamera: LiteXmlNode | null = null;
    let videoTile: LiteXmlNode | null = null;
    for (let i = 0; i < Math.min(8, gridTiles.length); i++) {
      const tile = gridTiles[i];
      if (!tile) continue;
      const nodeText = `${tile.text} ${tile.contentDesc}`.replace(/\s+/g, '');
      const tileTxt = (await ocr.recognizeBounds(pickerPng, tile.bounds).catch(() => '')).replace(
        /\s+/g,
        '',
      );
      if (GALLERY_CAMERA_RE.test(nodeText) || GALLERY_CAMERA_RE.test(tileTxt)) continue;
      if (i === 0 && (await isGalleryCameraTile(pickerPng, tile.bounds))) continue;
      firstNonCamera ??= tile;
      if (
        mediaKind === 'video' &&
        (hasVideoTileDescendant(tile) || /\d+:\d{2}/.test(tileTxt + nodeText))
      ) {
        videoTile = tile;
        break;
      }
      if (mediaKind !== 'video') break;
    }
    pickedTile = videoTile ?? firstNonCamera;
    if (!pickedTile) return false;
    await devices.tap900(serial, pickedTile.bounds.cx, pickedTile.bounds.cy, sw, sh, signal);
  } else {
    await devices.tap900(serial, 150, 340, sw, sh, signal);
  }
  await abortableWait(1800, signal);
  for (let step = 0; step < 3; step++) {
    const { xml: galXml, png: galPng } = await captureScreenAndXml(devices, serial, sw, sh, signal);
    const hasPrompt = MEDIA_PERM_SCREEN_RE.test(
      await ocrCompact(ocr, galPng, makeCanonicalRect(0, 120, 900, 1560)).catch(() => ''),
    );
    if (hasPrompt) {
      await dismissMediaPermissionPrompts(devices, ocr, serial, sw, sh, signal);
      continue;
    }
    if (
      scanGrid &&
      findTextInputNode(galXml) !== null &&
      extractGalleryGridTiles(galXml).length === 0
    )
      return true;
    const nextBtns = flattenLiteNodes(galXml)
      .filter(
        (n) =>
          n.clickable &&
          ((n.bounds.x1 >= 560 && n.bounds.y1 <= 200 && n.bounds.h >= 34 && n.bounds.h <= 125) ||
            (n.bounds.y1 >= 1340 &&
              n.bounds.y2 <= 1600 &&
              (n.bounds.x1 >= 540 || n.bounds.w >= 260) &&
              n.bounds.h >= 38 &&
              n.bounds.h <= 135)),
      )
      .sort((a, b) => b.bounds.y1 - a.bounds.y1 || b.bounds.x2 - a.bounds.x2);
    let nextBtn =
      nextBtns.find(
        (n) =>
          /multipicker_next/i.test(n.resourceId) ||
          GALLERY_NEXT_RE.test(`${n.text} ${n.contentDesc}`.replace(/\s+/g, '')),
      ) ??
      (await findOcrNode(ocr, galPng, nextBtns, GALLERY_NEXT_RE))?.node ??
      null;
    if (!nextBtn) {
      for (const cand of nextBtns) {
        if (await isSolidBlueButton(galPng, cand.bounds)) {
          nextBtn = cand;
          break;
        }
      }
    }
    if (nextBtn) {
      await devices.tap900(serial, nextBtn.bounds.cx, nextBtn.bounds.cy, sw, sh, signal);
      await abortableWait(scanGrid ? 2400 : 2200, signal);
      continue;
    }
    break;
  }
  if (!scanGrid) return true;
  return findTextInputNode(await devices.dumpXml(serial, sw, sh, signal)) !== null;
}
export async function tapHomeTab0(
  devices: Pick<RunnerDevicePort, 'dumpXml' | 'tap900'>,
  serial: string,
  sw: number,
  sh: number,
  waitMs: number,
  signal: AbortSignal,
): Promise<LiteXmlNode | null> {
  const xml = await devices.dumpXml(serial, sw, sh, signal);
  const tabBar = detectHomeTabBar(xml);
  if (tabBar?.tabs[0]) {
    await devices.tap900(serial, tabBar.tabs[0].cx, tabBar.tabs[0].cy, sw, sh, signal);
    await abortableWait(waitMs, signal);
  }
  return xml;
}
const COMPOSER_INTERSTITIAL_RE =
  /检查分享对象|檢查分享對象|谁能看到|誰能看到|分享对象|分享對象|所有视频帖现在都是|所有影片貼文現在都是|沿用这一设置|沿用這一設置|今后的帖子|今後的貼文|小组规则|社團規則|reviewaudience|whocansee|videosarenowreels|allvideosarenow|defaultaudience|futureposts|postaudience|grouprules|chooseaudience|selectdefaultaudience/i;
const COMPOSER_INTERSTITIAL_CTA_RE =
  /继续|繼續|下一步|完成|保存|儲存|确定|確定|我同意|知道了|continue|next|done|save|ok|gotit|agree/i;
export async function dismissComposerInterstitial(
  devices: Pick<RunnerDevicePort, 'screencap' | 'dumpXml' | 'tap900'>,
  ocr: OcrRecognizer,
  serial: string,
  sw: number,
  sh: number,
  signal: AbortSignal,
): Promise<boolean> {
  for (let step = 0; step < 4; step++) {
    const { xml, png } = await captureScreenAndXml(devices, serial, sw, sh, signal);
    if (findTextInputNode(xml) !== null) return true;
    const compact = await ocrCompact(ocr, png, makeCanonicalRect(0, 40, 900, 1590));
    if (!COMPOSER_INTERSTITIAL_RE.test(compact)) return false;
    const bottomCtas = flattenLiteNodes(xml)
      .filter(
        (n) =>
          n.clickable &&
          n.bounds.y1 >= 1050 &&
          n.bounds.w >= 280 &&
          n.bounds.h >= 40 &&
          n.bounds.h <= 145,
      )
      .sort((a, b) => b.bounds.y1 - a.bounds.y1);
    let cta = (await findOcrNode(ocr, png, bottomCtas, COMPOSER_INTERSTITIAL_CTA_RE))?.node ?? null;
    if (!cta) {
      for (const cand of bottomCtas) {
        if (await isSolidBlueButton(png, cand.bounds)) {
          cta = cand;
          break;
        }
      }
    }
    if (cta) {
      await devices.tap900(serial, cta.bounds.cx, cta.bounds.cy, sw, sh, signal);
    } else if (await isSolidBlueButton(png, makeCanonicalRect(40, 1515, 860, 1590))) {
      await devices.tap900(serial, 450, 1555, sw, sh, signal);
    } else {
      return false;
    }
    await abortableWait(1500, signal);
    for (let tick = 0; tick < 3; tick++) {
      const { xml: postXml, png: postPng } = await captureScreenAndXml(
        devices,
        serial,
        sw,
        sh,
        signal,
      );
      if (findTextInputNode(postXml) !== null) return true;
      const postCompact = await ocrCompact(ocr, postPng, makeCanonicalRect(0, 40, 900, 1590));
      if (COMPOSER_INTERSTITIAL_RE.test(postCompact) || detectHomeTabBar(postXml) !== null) break;
      await abortableWait(1200, signal);
    }
  }
  return findTextInputNode(await devices.dumpXml(serial, sw, sh, signal)) !== null;
}
export async function waitForComposerReady(
  devices: Pick<RunnerDevicePort, 'screencap' | 'dumpXml' | 'tap900'>,
  ocr: OcrRecognizer,
  serial: string,
  sw: number,
  sh: number,
  signal: AbortSignal,
  maxWaitMs = 14000,
): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const xml = await devices.dumpXml(serial, sw, sh, signal);
    if (findTextInputNode(xml) !== null) return true;
    if (await dismissComposerInterstitial(devices, ocr, serial, sw, sh, signal)) return true;
    if (detectHomeTabBar(xml) !== null) return false;
    await abortableWait(1200, signal);
  }
  return findTextInputNode(await devices.dumpXml(serial, sw, sh, signal)) !== null;
}
export function createScreenOps(
  devices: RunnerDevicePort,
  ocr: OcrRecognizer,
  inst: Pick<BluestacksInstance, 'serial' | 'fbWidth' | 'fbHeight'> &
    Partial<
      Pick<
        BluestacksInstance,
        | 'id'
        | 'alias'
        | 'displayName'
        | 'instanceKey'
        | 'fbLiteVersion'
        | 'accountId'
        | 'numericAccountId'
      >
    >,
  signal: AbortSignal,
) {
  const { serial, fbWidth: sw, fbHeight: sh } = inst;
  const captureFailureEvidence = async (
    stage: string,
    reason: string,
    cached?: { xml?: LiteXmlNode | null; png?: Buffer; ocrText?: string; sensitive?: boolean },
  ) => {
    const recorder = devices.getEvidenceRecorder?.();
    if (!recorder || cached?.sensitive) return null;
    try {
      const png = cached?.png ?? (await devices.screencap(serial, signal).catch(() => null));
      if (!png) return null;
      const xml =
        cached && 'xml' in cached
          ? (cached.xml ?? null)
          : await devices.dumpXml(serial, sw, sh, signal).catch(() => null);
      const ocrSummary =
        cached?.ocrText ??
        (await ocrCompact(ocr, png, makeCanonicalRect(0, 60, 900, 1520)).catch(() => ''));
      return await recorder.capture({
        instanceId: inst.id || inst.instanceKey || serial,
        instanceName: bluestacksDisplayTitle({
          alias: inst.alias ?? '',
          displayName: inst.displayName ?? '',
          instanceKey: inst.instanceKey ?? serial,
        }),
        fbLiteVersion: inst.fbLiteVersion ?? null,
        stage,
        reason,
        png,
        xml,
        ocrSummary,
        sensitive: cached?.sensitive,
      });
    } catch {
      return null;
    }
  };
  return {
    serial,
    sw,
    sh,
    guard: () => {
      if (signal.aborted) throw new Error('TASK_STOPPED');
    },
    wait: (ms: number) => abortableWait(ms, signal),
    xml: () => devices.dumpXml(serial, sw, sh, signal),
    png: () => devices.screencap(serial, signal),
    capture: () => captureScreenAndXml(devices, serial, sw, sh, signal),
    captureFailureEvidence,
    reportAbnormalAndThrow: async (
      state: 'logged-out' | 'verification' | 'restricted',
      detailOrStage?: string,
      cached?: {
        xml?: LiteXmlNode | null;
        png?: Buffer;
        ocrText?: string;
        stage?: string;
        reason?: string;
      },
    ): Promise<never> => {
      const isStageSlug = Boolean(detailOrStage && /^[a-z0-9-]+$/i.test(detailOrStage));
      const stage =
        cached?.stage ?? (isStageSlug && detailOrStage ? detailOrStage : 'screen-abnormal');
      const reason =
        cached?.reason ??
        (!isStageSlug && detailOrStage ? detailOrStage : defaultAbnormalErrorMessage(state));
      const png = cached?.png ?? (await devices.screencap(serial, signal).catch(() => null));
      const xml = cached && 'xml' in cached ? (cached.xml ?? null) : null;
      if (inst.id && typeof devices.reportAbnormalAccountState === 'function') {
        await devices
          .reportAbnormalAccountState(inst.id, state, reason, {
            xml,
            png,
            ...(cached?.ocrText !== undefined ? { ocrText: cached.ocrText } : {}),
            stage,
          })
          .catch(() => null);
      } else {
        await captureFailureEvidence(stage, reason, {
          xml,
          ...(png ? { png } : {}),
          ...(cached?.ocrText !== undefined ? { ocrText: cached.ocrText } : {}),
          sensitive: state === 'logged-out',
        });
      }
      throw new Error(reason);
    },
    tap: (x: number, y: number, waitMs = 0) =>
      waitAfter(devices.tap900(serial, x, y, sw, sh, signal), waitMs, signal),
    swipe: (x1: number, y1: number, x2: number, y2: number, durationMs = 500, waitMs = 0) =>
      waitAfter(
        devices.swipe900(serial, x1, y1, x2, y2, durationMs, sw, sh, signal),
        waitMs,
        signal,
      ),
    back: (waitMs = 0) =>
      waitAfter(
        devices.keyevent?.(serial, 4, signal).catch(() => null) ?? Promise.resolve(),
        waitMs,
        signal,
      ),
    keyevent: (code: number, waitMs = 0) =>
      waitAfter(
        devices.keyevent?.(serial, code, signal).catch(() => null) ?? Promise.resolve(),
        waitMs,
        signal,
      ),
    open: (url: string, waitMs = 0) =>
      waitAfter(devices.openDeepLink(serial, url, sw, sh, signal), waitMs, signal),
    openInspect: async (url: string, waitMs: number) => {
      await devices.openDeepLink(serial, url, sw, sh, signal);
      await abortableWait(waitMs, signal);
      const res = await captureScreenAndXml(devices, serial, sw, sh, signal);
      await assertHealthyScreen(devices, inst.id, serial, res.xml, res.png, signal);
      return res;
    },
    healthy: (xml: LiteXmlNode | null, png: Buffer) =>
      assertHealthyScreen(devices, inst.id, serial, xml, png, signal),
    abnormal: (xml: LiteXmlNode | null, png?: Buffer) =>
      detectAbnormalScreenCompat(devices, serial, xml, png, signal),
    abnormalDetail: (xml: LiteXmlNode | null, png?: Buffer) =>
      detectAbnormalScreenDetailCompat(devices, serial, xml, png, signal),
    paste: (x: number, y: number, text: string) =>
      devices.pasteIntoFocused?.(serial, x, y, text, sw, sh, signal) ?? Promise.resolve(),
    tapLike: async (bounds: RectBounds, waitMs: number) => {
      await devices.tap900(serial, bounds.cx, bounds.cy, sw, sh, signal);
      await abortableWait(waitMs, signal);
      const afterPng = await devices.screencap(serial, signal);
      return { ok: await isReactionButtonActive(afterPng, bounds), afterPng };
    },
    ocr: (png: Buffer, rect: RectBounds) => ocrCompact(ocr, png, rect),
    findOcr: (png: Buffer, nodes: readonly LiteXmlNode[], pat: RegExp, requireBlue = false) =>
      findOcrNode(ocr, png, nodes, pat, requireBlue),
    attachMedia: (scanGrid: boolean, mediaKind?: 'image' | 'video' | 'unknown') =>
      attachGalleryMedia(devices, ocr, serial, sw, sh, signal, scanGrid, mediaKind),
    dismissMediaPermissions: () =>
      dismissMediaPermissionPrompts(devices, ocr, serial, sw, sh, signal),
    dismissDiscard: () => dismissComposerWithDiscard(devices, ocr, serial, sw, sh, signal),
    dismissComposerInterstitial: () =>
      dismissComposerInterstitial(devices, ocr, serial, sw, sh, signal),
    waitForComposerReady: (maxWaitMs = 14000) =>
      waitForComposerReady(devices, ocr, serial, sw, sh, signal, maxWaitMs),
    tapHomeTab0: (waitMs: number) => tapHomeTab0(devices, serial, sw, sh, waitMs, signal),
    openOwnProfileTimeline: async () => {
      if (typeof devices.openOwnProfileTimeline !== 'function') return null;
      return await devices.openOwnProfileTimeline(
        {
          id: inst.id ?? inst.instanceKey ?? serial,
          serial,
          fbWidth: sw,
          fbHeight: sh,
          accountId: inst.accountId ?? '',
          numericAccountId: inst.numericAccountId ?? '',
          displayName: inst.displayName ?? inst.instanceKey ?? serial,
          instanceKey: inst.instanceKey ?? '',
        },
        signal,
      );
    },
  };
}
export type ScreenOps = ReturnType<typeof createScreenOps>;
export type FbLiteNavTarget =
  | 'home'
  | 'friends'
  | 'reels'
  | 'groups'
  | 'menu'
  | { kind: 'group'; groupId: string; groupName?: string }
  | { kind: 'page'; pageId: string; pageName?: string };
export interface FbLiteNavOptions {
  fallbackUrl?: string;
  waitMs?: number;
  inspectHealthy?: boolean;
}
export interface FbLiteNavResult {
  via: 'tab' | 'in-app-list' | 'in-app-search' | 'deep-link';
  xml: LiteXmlNode | null;
  png: Buffer;
}
const findTopLeftBackButton = (root: LiteXmlNode | null): LiteXmlNode | null =>
  flattenLiteNodes(root).find(
    (n) =>
      n.clickable &&
      n.bounds.x1 <= 16 &&
      n.bounds.x2 <= 96 &&
      n.bounds.y1 >= 24 &&
      n.bounds.y1 <= 68 &&
      n.bounds.y2 <= 142,
  ) ?? null;
const findTabNodeForRect = (root: LiteXmlNode | null, rect: RectBounds): LiteXmlNode | null =>
  flattenLiteNodes(root).find(
    (n) =>
      n.clickable &&
      Math.abs(n.bounds.x1 - rect.x1) <= 8 &&
      Math.abs(n.bounds.y1 - rect.y1) <= 8 &&
      Math.abs(n.bounds.w - rect.w) <= 12,
  ) ?? null;
const isUsableNavName = (raw: string | undefined): string => {
  const t = raw?.trim() ?? '';
  if (t.length < 2 || t === '-' || /^\d+$/.test(t) || /^(?:unknown|未知|小组|专页)$/i.test(t))
    return '';
  return hasUnsupportedOcrScript(t) ? '' : t;
};
export const buildFbLitePageUrl = (pageId: string): string => {
  const clean = pageId.trim();
  return /^\d+$/.test(clean)
    ? `https://www.facebook.com/profile.php?id=${encodeURIComponent(clean)}`
    : `https://www.facebook.com/${encodeURIComponent(clean)}`;
};
const navFallbackUrl = (target: FbLiteNavTarget, explicit?: string): string => {
  if (explicit) return explicit;
  if (typeof target !== 'string') {
    return target.kind === 'group'
      ? `https://www.facebook.com/groups/${encodeURIComponent(target.groupId)}/`
      : buildFbLitePageUrl(target.pageId);
  }
  if (target === 'home') return 'https://www.facebook.com/';
  if (target === 'friends') return 'https://www.facebook.com/friends/requests/';
  if (target === 'reels') return 'https://www.facebook.com/reel/';
  if (target === 'groups') return 'https://www.facebook.com/groups/feed/';
  return 'https://www.facebook.com/bookmarks/';
};
const verifyTargetEntered = async (
  ops: ScreenOps,
  target: FbLiteNavTarget,
  xml: LiteXmlNode | null,
  png: Buffer,
): Promise<boolean> => {
  if (!xml || xml.packageName !== 'com.facebook.lite') return false;
  if (target === 'home') {
    if (detectHomeTabBar(xml) === null) return false;
    if (extractPostCards(xml).length > 0 || extractActionBars(xml).length > 0) return true;
    const txt = await ops.ocr(png, makeCanonicalRect(0, 80, 900, 900)).catch(() => '');
    return /分享新鲜事|分享新鮮事|what'?sonyourmind|创建快拍|createstory|你的快拍|yourstory/i.test(
      txt,
    );
  }
  if (target === 'menu') {
    const txt = await ops.ocr(png, makeCanonicalRect(0, 60, 900, 820)).catch(() => '');
    return /菜单|菜單|menu|设置|settings|专业面板|professionaldashboard|好友|小组|groups/i.test(
      txt,
    );
  }
  if (target === 'friends') {
    const txt = await ops.ocr(png, makeCanonicalRect(0, 60, 900, 700)).catch(() => '');
    return /好友|朋友|friends|请求|requests|可能认识|peopleyoumayknow|加为好友|addfriend/i.test(
      txt,
    );
  }
  if (target === 'reels') {
    if (await isDarkScreenOrReelMode(png).catch(() => false)) return true;
    const txt = await ops.ocr(png, makeCanonicalRect(0, 40, 900, 1450)).catch(() => '');
    return /reels?|短视频|關注|关注|follow/i.test(txt);
  }
  if (target === 'groups') {
    const txt = await ops.ocr(png, makeCanonicalRect(0, 40, 900, 640)).catch(() => '');
    return /小组|社团|社團|groups|为你推荐|发现|發現|discover|你的小组|yourgroups|动态/i.test(txt);
  }
  if (findTextInputNode(xml) !== null && detectHomeTabBar(xml) === null) return false;
  if (
    target.kind === 'group' &&
    (findJoinGroupButtonNode(xml) ||
      findGroupSortButtonNode(xml) ||
      (detectHomeTabBar(xml) === null && extractPostCards(xml).length > 0))
  ) {
    const cleanName = target.groupName?.trim() ?? '';
    if (!cleanName || hasUnsupportedOcrScript(cleanName)) return true;
    const headerTxt = await ops.ocr(png, makeCanonicalRect(0, 40, 900, 560)).catch(() => '');
    if (nameSimilarity(headerTxt, cleanName) >= 0.48) return true;
  }
  const headerTxt = await ops.ocr(png, makeCanonicalRect(0, 40, 900, 560)).catch(() => '');
  const needle = (target.kind === 'group' ? target.groupName : target.pageName)?.trim() ?? '';
  if (needle && nameSimilarity(headerTxt, needle) >= 0.52) return true;
  return (
    target.kind === 'group' &&
    /写点什么|寫點什麼|分享新鲜事|writesomething|createapublicpost/i.test(headerTxt)
  );
};
async function openMenuGridShortcut(
  ops: ScreenOps,
  tabBar: NonNullable<ReturnType<typeof detectHomeTabBar>>,
  pattern: RegExp,
  excludeRe: RegExp | null,
  target: 'groups' | 'reels',
  waitMs: number,
): Promise<FbLiteNavResult | null> {
  const menuTab = tabBar.tabs.at(-1);
  if (!menuTab) return null;
  await ops.tap(menuTab.cx, menuTab.cy, 1500);
  const { xml: menuXml, png: menuPng } = await ops.capture();
  const tiles = filterClickableNodes(
    menuXml,
    (n) =>
      n.bounds.y1 >= 180 &&
      n.bounds.y2 <= 1360 &&
      n.bounds.w >= 140 &&
      n.bounds.w <= 460 &&
      n.bounds.h >= 56 &&
      n.bounds.h <= 190,
  ).slice(0, 14);
  for (const tile of tiles) {
    const xmlTxt = `${tile.text} ${tile.contentDesc}`.replace(/\s+/g, '');
    const txt = xmlTxt || (await ops.ocr(menuPng, tile.bounds).catch(() => ''));
    if (!txt || (excludeRe && excludeRe.test(txt)) || !pattern.test(txt)) continue;
    await ops.tap(tile.bounds.cx, tile.bounds.cy, waitMs);
    const { xml, png } = await ops.capture();
    if (await verifyTargetEntered(ops, target, xml, png)) return { via: 'tab', xml, png };
    break;
  }
  return null;
}
async function tryEnterNamedTargetInApp(
  ops: ScreenOps,
  target:
    | { kind: 'group'; groupId: string; groupName?: string }
    | { kind: 'page'; pageId: string; pageName?: string },
  curXml: LiteXmlNode,
  curPng: Buffer,
  waitMs: number,
): Promise<FbLiteNavResult | null> {
  const targetName = isUsableNavName(target.kind === 'group' ? target.groupName : target.pageName);
  if (!targetName) return null;
  const tabBar = detectHomeTabBar(curXml);
  const topText = !tabBar
    ? await ops.ocr(curPng, makeCanonicalRect(0, 30, 900, 260)).catch(() => '')
    : '';
  const onGroupsListScreen =
    target.kind === 'group' &&
    !tabBar &&
    /小组|社团|社團|groups|你的小组|yourgroups/i.test(topText);
  if (onGroupsListScreen) {
    const rows = filterClickableNodes(
      curXml,
      (n) =>
        n.bounds.y1 >= 210 &&
        n.bounds.y2 <= 1460 &&
        n.bounds.w >= 260 &&
        n.bounds.h >= 54 &&
        n.bounds.h <= 185,
    ).slice(0, 10);
    for (const row of rows) {
      const txt =
        `${row.text} ${row.contentDesc}`.trim() ||
        (await ops.ocr(curPng, row.bounds).catch(() => ''));
      if (txt && nameSimilarity(txt, targetName) >= 0.72) {
        await ops.tap(row.bounds.cx, row.bounds.cy, waitMs);
        const { xml, png } = await ops.capture();
        if (await verifyTargetEntered(ops, target, xml, png))
          return { via: 'in-app-list', xml, png };
        break;
      }
    }
  }
  if (!tabBar) return null;
  const topBtns = filterClickableNodes(
    curXml,
    (n) =>
      n.bounds.y1 >= 20 &&
      n.bounds.y2 <= Math.max(125, (tabBar.tabs[0]?.y1 ?? 130) - 6) &&
      n.bounds.w >= 34 &&
      n.bounds.w <= 130 &&
      n.bounds.h >= 34 &&
      n.bounds.h <= 110,
  );
  const searchBtn =
    topBtns.find((n) => /search|搜索|搜尋/i.test(`${n.text} ${n.contentDesc} ${n.resourceId}`)) ??
    topBtns.find((n) => n.bounds.x1 >= 675 && n.bounds.x2 <= 835);
  if (!searchBtn) return null;
  await ops.tap(searchBtn.bounds.cx, searchBtn.bounds.cy, 1100);
  const searchXml = await ops.xml();
  const searchInput = findTextInputNode(searchXml);
  if (!searchInput) {
    if (detectHomeTabBar(searchXml) === null) await ops.back(600);
    return null;
  }
  await ops.paste(searchInput.bounds.cx, searchInput.bounds.cy, targetName);
  await ops.wait(350);
  await ops.keyevent(66, 2000);
  const { xml: resXml, png: resPng } = await ops.capture();
  const resultRows = filterClickableNodes(
    resXml,
    (n) =>
      n.bounds.y1 >= 180 &&
      n.bounds.y2 <= 1380 &&
      n.bounds.w >= 280 &&
      n.bounds.h >= 54 &&
      n.bounds.h <= 210,
  ).slice(0, 7);
  for (const row of resultRows) {
    const txt =
      `${row.text} ${row.contentDesc}`.trim() ||
      (await ops.ocr(resPng, row.bounds).catch(() => ''));
    if (!txt || nameSimilarity(txt, targetName) < 0.68) continue;
    await ops.tap(row.bounds.cx, row.bounds.cy, waitMs);
    const { xml, png } = await ops.capture();
    if (await verifyTargetEntered(ops, target, xml, png)) return { via: 'in-app-search', xml, png };
    break;
  }
  await ops.back(600);
  return null;
}
export async function navigateInFbLite(
  ops: ScreenOps,
  target: FbLiteNavTarget,
  options?: FbLiteNavOptions,
): Promise<FbLiteNavResult> {
  const waitMs = options?.waitMs ?? 2200;
  const fallbackUrl = navFallbackUrl(target, options?.fallbackUrl);
  const finishFallback = async (): Promise<FbLiteNavResult> => {
    if (options?.inspectHealthy) {
      const { xml, png } = await ops.openInspect(fallbackUrl, waitMs);
      return { via: 'deep-link', xml, png };
    }
    await ops.open(fallbackUrl, waitMs);
    const { xml, png } = await ops.capture();
    return { via: 'deep-link', xml, png };
  };
  let { xml: curXml, png: curPng } = await ops.capture();
  if (!curXml || curXml.packageName !== 'com.facebook.lite') return finishFallback();
  let tabBar = detectHomeTabBar(curXml);
  if (typeof target === 'string') {
    if (
      target === 'groups' &&
      !tabBar &&
      (await verifyTargetEntered(ops, 'groups', curXml, curPng))
    ) {
      return { via: 'in-app-list', xml: curXml, png: curPng };
    }
    if (!tabBar) {
      const backBtn = findTopLeftBackButton(curXml);
      if (backBtn) {
        await ops.tap(backBtn.bounds.cx, backBtn.bounds.cy, 1000);
        ({ xml: curXml, png: curPng } = await ops.capture());
        tabBar = detectHomeTabBar(curXml);
      }
    }
    if (!tabBar) return finishFallback();
    const tabPattern =
      target === 'home'
        ? /home|首页|首頁/i
        : target === 'friends'
          ? /friends?|好友|朋友/i
          : target === 'reels'
            ? /reels?|video|watch|短视频|视频|影片/i
            : target === 'groups'
              ? /groups?|小组|社团|社團/i
              : /menu|菜单|菜單/i;
    const labeledRect = tabBar.tabs.find((rect) => {
      const n = findTabNodeForRect(curXml, rect);
      return n ? tabPattern.test(`${n.text} ${n.contentDesc} ${n.resourceId}`) : false;
    });
    const directRect =
      labeledRect ??
      (target === 'home'
        ? tabBar.tabs[0]
        : target === 'menu'
          ? tabBar.tabs.at(-1)
          : target === 'friends' && tabBar.identityHint === 'personal'
            ? tabBar.tabs[1]
            : undefined);
    if (directRect) {
      await ops.tap(directRect.cx, directRect.cy, Math.min(waitMs, 1800));
      const { xml, png } = await ops.capture();
      if (await verifyTargetEntered(ops, target, xml, png)) {
        if (options?.inspectHealthy) await ops.healthy(xml, png);
        return { via: 'tab', xml, png };
      }
    }
    if (target === 'groups' || target === 'reels') {
      const res = await openMenuGridShortcut(
        ops,
        tabBar,
        target === 'groups' ? /小组|社团|社團|groups?/i : /reels?|短视频|视频|video/i,
        target === 'groups' ? /专页|公共主页|pages?/i : null,
        target,
        waitMs,
      );
      if (res) {
        if (options?.inspectHealthy) await ops.healthy(res.xml, res.png);
        return res;
      }
    }
    return finishFallback();
  }
  const entered = await tryEnterNamedTargetInApp(ops, target, curXml, curPng, waitMs);
  if (entered) {
    if (options?.inspectHealthy) await ops.healthy(entered.xml, entered.png);
    return entered;
  }
  return finishFallback();
}
export async function returnToFbLiteHome(ops: ScreenOps, waitMs = 1300): Promise<boolean> {
  try {
    let xml = await ops.xml().catch(() => null);
    if (!xml || xml.packageName !== 'com.facebook.lite') return false;
    for (let step = 0; step < 2 && detectHomeTabBar(xml) === null; step++) {
      const backBtn = findTopLeftBackButton(xml);
      if (!backBtn) break;
      await ops.tap(backBtn.bounds.cx, backBtn.bounds.cy, 950);
      xml = await ops.xml().catch(() => null);
    }
    const tabBar = detectHomeTabBar(xml);
    if (!tabBar?.tabs[0]) return false;
    await ops.tap(tabBar.tabs[0].cx, tabBar.tabs[0].cy, waitMs);
    return true;
  } catch (err) {
    if (isTaskStoppedError(err)) throw err;
    return false;
  }
}
