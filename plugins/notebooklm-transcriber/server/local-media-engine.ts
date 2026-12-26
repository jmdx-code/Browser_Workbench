import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { type PluginHostSdk, parseSafeRemoteHttpUrl } from '../../../src/shared/plugin-sdk.js';
import { type LocalMediaToolchainState, type TranscodeMode, normalizeMediaUrl } from './types.js';

const execFileAsync = promisify(execFile);

const KNOWN_YTDLP_PATHS = ['C:\\Program Files\\yt-dlp\\yt-dlp.exe', 'yt-dlp.exe', 'yt-dlp'];

const KNOWN_FFMPEG_PATHS = ['C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe', 'ffmpeg.exe', 'ffmpeg'];

const MAX_LOCAL_MEDIA_BYTES = 200 * 1024 * 1024;

const KNOWN_NODE_PATHS = ['C:\\Program Files\\nodejs\\node.exe', 'node.exe', 'node'];

const KNOWN_DENO_PATHS = ['deno.exe', 'deno'];

export function resolveJsRuntimeFlag(): string | null {
  const denoPath = resolveExecutable(KNOWN_DENO_PATHS);
  if (denoPath) {
    return `deno:${denoPath}`;
  }
  const nodePath = resolveExecutable(KNOWN_NODE_PATHS);
  if (nodePath) {
    return `node:${nodePath}`;
  }
  return null;
}

function extractDriveFileId(rawUrl: string): string | null {
  const m1 = rawUrl.match(/\/file\/d\/([a-zA-Z0-9_-]{10,})/);
  if (m1 && m1[1]) {
    return m1[1];
  }
  const m2 = rawUrl.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (m2 && m2[1]) {
    return m2[1];
  }
  return null;
}

function extractVideoIdFromUrl(rawUrl: string): string | undefined {
  const driveId = extractDriveFileId(rawUrl);
  if (driveId) return driveId;
  const patterns = [
    /\/reel\/(\d+)/,
    /\/videos\/(\d+)/,
    /[?&]v=(\d+)/,
    /\/video\/(\d+)/,
    /youtu\.be\/([a-zA-Z0-9_-]{6,})/,
    /[?&]v=([a-zA-Z0-9_-]{6,})/,
    /\/shorts\/([a-zA-Z0-9_-]{6,})/,
    /\/(?:reel|p|tv)\/([a-zA-Z0-9_-]+)/,
  ];
  for (const pat of patterns) {
    const m = rawUrl.match(pat);
    if (m?.[1]) return m[1];
  }
  return undefined;
}

function sanitizeBaseFileName(rawName: string): string {
  const base = basename(rawName.replace(/\\/g, '/'))
    .trim()
    .replace(/^['"]+|['"]+$/g, '');
  const cleaned = base.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  return cleaned.slice(0, 160);
}

function extractFileNameFromContentDisposition(header: string | null): string {
  if (!header) return '';
  const starMatch = header.match(/filename\*\s*=\s*([^;]+)/i);
  if (starMatch?.[1]) {
    let val = starMatch[1].trim().replace(/^['"]+|['"]+$/g, '');
    const tickIdx = val.indexOf("''");
    if (tickIdx >= 0) val = val.slice(tickIdx + 2);
    try {
      const cleaned = sanitizeBaseFileName(decodeURIComponent(val));
      if (cleaned) return cleaned;
    } catch {
      const cleaned = sanitizeBaseFileName(val);
      if (cleaned) return cleaned;
    }
  }
  const quotedMatch = header.match(/filename\s*=\s*"([^"]+)"/i);
  const plainMatch = quotedMatch ?? header.match(/filename\s*=\s*([^;\s]+)/i);
  if (plainMatch?.[1]) {
    try {
      const cleaned = sanitizeBaseFileName(decodeURIComponent(plainMatch[1]));
      if (cleaned) return cleaned;
    } catch {
      const cleaned = sanitizeBaseFileName(plainMatch[1]);
      if (cleaned) return cleaned;
    }
  }
  return '';
}

function extFromContentType(contentType: string): string {
  const lower = contentType.toLowerCase();
  if (lower.includes('webm')) return '.webm';
  if (lower.includes('mpeg') || lower.includes('mp3')) return '.mp3';
  if (lower.includes('mp4') && lower.includes('audio')) return '.m4a';
  if (lower.includes('quicktime')) return '.mov';
  if (lower.includes('ogg')) return '.ogg';
  return '.mp4';
}

function mimeTypeFromExt(filePath: string, fallback = 'video/mp4'): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.m4a' || ext === '.aac') return 'audio/mp4';
  if (ext === '.mp3') return 'audio/mpeg';
  if (ext === '.ogg') return 'audio/ogg';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mp4' || ext === '.mov') return 'video/mp4';
  return fallback;
}

function resolveExecutable(candidates: readonly string[]): string {
  for (const cand of candidates) {
    if (cand.includes('\\') || cand.includes('/')) {
      if (existsSync(cand)) {
        return cand;
      }
    }
  }
  const pathEnv = process.env['PATH'] ?? '';
  const dirs = pathEnv.split(';').filter(Boolean);
  for (const cand of candidates) {
    if (cand.includes('\\') || cand.includes('/')) {
      continue;
    }
    for (const dir of dirs) {
      const full = join(dir, cand);
      if (existsSync(full)) {
        return full;
      }
    }
  }
  return '';
}

export interface DownloadedMediaFile {
  filePath: string;
  fileSizeBytes: number;
  mimeType: string;
  fileName?: string;
  videoId?: string;
  cleanup: () => void;
}

export class LocalMediaEngine {
  private readonly cacheDir: string;

  constructor(private readonly host: PluginHostSdk) {
    this.cacheDir = join(tmpdir(), 'bw-notebooklm-media');
    mkdirSync(this.cacheDir, { recursive: true });
  }

  inspectToolchain(): LocalMediaToolchainState {
    const rawDataDir = typeof this.host?.dataDir === 'string' ? this.host.dataDir.trim() : '';
    const managedFfmpeg = rawDataDir
      ? join(
          resolve(dirname(rawDataDir), '..'),
          'media-components',
          `${process.platform}-${process.arch}`,
          'bin',
          process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg',
        )
      : '';
    const envYtDlp = process.env['WB_YTDLP_PATH']?.trim() || process.env['YTDLP_PATH']?.trim();
    const envFfmpeg = process.env['WB_FFMPEG_PATH']?.trim() || process.env['FFMPEG_PATH']?.trim();
    const ytDlpPath = resolveExecutable([...(envYtDlp ? [envYtDlp] : []), ...KNOWN_YTDLP_PATHS]);
    const ffmpegPath = resolveExecutable([
      ...(envFfmpeg ? [envFfmpeg] : []),
      ...(managedFfmpeg ? [managedFfmpeg] : []),
      ...KNOWN_FFMPEG_PATHS,
    ]);
    const ffprobePath = ffmpegPath ? ffmpegPath.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1') : '';
    return {
      ytDlpPath,
      ytDlpAvailable: Boolean(ytDlpPath),
      ffmpegPath,
      ffmpegAvailable: Boolean(ffmpegPath),
      ffprobePath: ffprobePath && existsSync(ffprobePath) ? ffprobePath : '',
      tempDir: this.cacheDir,
    };
  }

  async downloadMediaToTemp(params: {
    mediaUrl: string;
    transcodeMode: TranscodeMode;
    signal?: AbortSignal;
    maxDurationSec?: number;
    maxBytes?: number;
  }): Promise<DownloadedMediaFile> {
    const effectiveMaxBytes =
      typeof params.maxBytes === 'number' && params.maxBytes > 0
        ? Math.min(MAX_LOCAL_MEDIA_BYTES, params.maxBytes)
        : MAX_LOCAL_MEDIA_BYTES;
    const effectiveMaxDurationSec =
      typeof params.maxDurationSec === 'number' && params.maxDurationSec > 0
        ? params.maxDurationSec
        : 0;
    const jobDir = join(
      this.cacheDir,
      `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(jobDir, { recursive: true });
    const cleanup = (): void => {
      try {
        rmSync(jobDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure
      }
    };

    try {
      const normalizedUrl = normalizeMediaUrl(params.mediaUrl);
      const safeMediaUrl = parseSafeRemoteHttpUrl(normalizedUrl);
      if (!safeMediaUrl) {
        throw new Error('INVALID_MEDIA_URL: 仅支持公开的 http/https 媒体链接');
      }
      const url = safeMediaUrl.href;
      const videoId = extractVideoIdFromUrl(url);
      const driveId = extractDriveFileId(url);
      const mediaHost = safeMediaUrl.hostname.toLowerCase();
      if (driveId && (mediaHost === 'drive.google.com' || mediaHost === 'docs.google.com')) {
        const directUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(driveId)}&export=download&confirm=t`;
        const resp = await fetch(directUrl, {
          redirect: 'follow',
          signal: params.signal ?? AbortSignal.timeout(120_000),
        });
        if (!resp.ok) {
          throw new Error(`DRIVE_DOWNLOAD_HTTP_${resp.status}`);
        }
        if (resp.url && !parseSafeRemoteHttpUrl(resp.url)) {
          await resp.body?.cancel().catch(() => {});
          throw new Error('DRIVE_REDIRECT_REJECTED');
        }
        const contentType = resp.headers.get('content-type') || 'video/mp4';
        if (contentType.includes('text/html')) {
          await resp.body?.cancel().catch(() => {});
          throw new Error(
            'DRIVE_AUTH_OR_VIRUS_CONFIRM: 该 Drive 文件非公开直链，建议切用 Colab 或先授权下载',
          );
        }
        const driveMaxBytes = Math.max(effectiveMaxBytes, MAX_LOCAL_MEDIA_BYTES);
        const contentLength = Number(resp.headers.get('content-length') ?? 0);
        if (Number.isFinite(contentLength) && contentLength > driveMaxBytes) {
          await resp.body?.cancel().catch(() => {});
          throw new Error(
            `MEDIA_SIZE_OUT_OF_RANGE: Google Drive 文件体积超过上限 (${contentLength} bytes)`,
          );
        }
        const chunks: Buffer[] = [];
        let downloadedBytes = 0;
        if (resp.body) {
          const reader = resp.body.getReader();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              const chunk = Buffer.from(value);
              downloadedBytes += chunk.byteLength;
              if (downloadedBytes > driveMaxBytes) {
                await reader.cancel().catch(() => {});
                throw new Error(
                  `MEDIA_SIZE_OUT_OF_RANGE: Google Drive 文件体积超过上限 (${driveMaxBytes} bytes)`,
                );
              }
              chunks.push(chunk);
            }
          } finally {
            reader.releaseLock();
          }
        } else {
          const rawArr = Buffer.from(await resp.arrayBuffer());
          downloadedBytes = rawArr.byteLength;
          if (downloadedBytes > driveMaxBytes) {
            throw new Error(
              `MEDIA_SIZE_OUT_OF_RANGE: Google Drive 文件体积超过上限 (${driveMaxBytes} bytes)`,
            );
          }
          chunks.push(rawArr);
        }
        const buf = Buffer.concat(chunks, downloadedBytes);
        if (buf.byteLength <= 0) {
          throw new Error('MEDIA_SIZE_OUT_OF_RANGE: Google Drive 返回空文件');
        }
        const cdName = extractFileNameFromContentDisposition(
          resp.headers.get('content-disposition'),
        );
        const fallbackExt = extFromContentType(contentType);
        const rawBaseName = cdName
          ? extname(cdName)
            ? cdName
            : `${cdName}${fallbackExt}`
          : `drive_${driveId}${fallbackExt}`;
        const rawPath = join(jobDir, rawBaseName);
        writeFileSync(rawPath, buf);

        const toolchain = this.inspectToolchain();
        let hasVideoStream = !['.m4a', '.aac', '.mp3', '.wav', '.ogg', '.opus', '.flac'].includes(
          extname(rawPath).toLowerCase(),
        );
        if (toolchain.ffprobePath) {
          const probeRes = await execFileAsync(
            toolchain.ffprobePath,
            [
              '-v',
              'error',
              '-show_entries',
              'format=duration:stream=codec_type',
              '-of',
              'json',
              rawPath,
            ],
            { timeout: 30_000, windowsHide: true, signal: params.signal },
          ).catch(() => null);
          if (probeRes?.stdout) {
            const parsedProbe = JSON.parse(probeRes.stdout) as {
              format?: { duration?: string | number };
              streams?: Array<{ codec_type?: string }>;
            };
            const durSec = Number(parsedProbe.format?.duration ?? 0);
            const streams = Array.isArray(parsedProbe.streams) ? parsedProbe.streams : [];
            if (streams.length > 0) {
              if (!streams.some((s) => s.codec_type === 'audio')) {
                throw new Error('NO_AUDIO_STREAM: 下载结果没有音轨，无法进行语音转录');
              }
              hasVideoStream = streams.some((s) => s.codec_type === 'video');
            }
            if (
              effectiveMaxDurationSec > 0 &&
              Number.isFinite(durSec) &&
              durSec > effectiveMaxDurationSec + 2
            ) {
              hasVideoStream = true;
            }
          }
        }

        let finalPath = rawPath;
        if (
          params.transcodeMode === 'audio-only' &&
          (hasVideoStream || !rawPath.toLowerCase().endsWith('.mp3')) &&
          toolchain.ffmpegAvailable
        ) {
          const stem =
            sanitizeBaseFileName(
              rawBaseName.slice(0, rawBaseName.length - extname(rawBaseName).length),
            ) || `drive_${driveId}`;
          let needsTrimDrive = false;
          if (effectiveMaxDurationSec > 0 && toolchain.ffprobePath) {
            const pDur = await execFileAsync(
              toolchain.ffprobePath,
              ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', rawPath],
              { timeout: 30_000, windowsHide: true, signal: params.signal },
            ).catch(() => null);
            if (pDur?.stdout) {
              const parsedD = JSON.parse(pDur.stdout) as {
                format?: { duration?: string | number };
              };
              const dVal = Number(parsedD.format?.duration ?? 0);
              if (Number.isFinite(dVal) && dVal > effectiveMaxDurationSec + 2) {
                needsTrimDrive = true;
              }
            }
          }
          const mp3Out = join(
            jobDir,
            rawBaseName.toLowerCase().endsWith('.mp3') ? `${stem}_audio.mp3` : `${stem}.mp3`,
          );
          const mp3Args = [
            '-y',
            '-i',
            rawPath,
            ...(needsTrimDrive ? ['-t', String(Math.trunc(effectiveMaxDurationSec))] : []),
            '-vn',
            '-ac',
            '1',
            '-ar',
            '16000',
            '-c:a',
            'libmp3lame',
            '-b:a',
            '64k',
            mp3Out,
          ];
          const mp3Ok = await execFileAsync(toolchain.ffmpegPath, mp3Args, {
            timeout: 180_000,
            windowsHide: true,
            signal: params.signal,
          })
            .then(() => existsSync(mp3Out) && statSync(mp3Out).size > 0)
            .catch(() => false);
          if (mp3Ok) {
            finalPath = mp3Out;
          }
          if (finalPath !== rawPath) {
            try {
              unlinkSync(rawPath);
            } catch {
              // Ignore temp file unlink error
            }
          }
        }

        const finalSize = statSync(finalPath).size;
        if (finalSize <= 0) {
          throw new Error(`MEDIA_SIZE_OUT_OF_RANGE: 下载文件大小异常 (${finalSize} bytes)`);
        }
        if (finalSize > effectiveMaxBytes) {
          throw new Error(
            effectiveMaxBytes < MAX_LOCAL_MEDIA_BYTES
              ? `AUDIO_TOO_LONG: 音频文件大小 (${Math.round(finalSize / (1024 * 1024))} MB) 超过 ${Math.round(effectiveMaxBytes / (1024 * 1024))} MB 上限，已跳过转录`
              : `MEDIA_SIZE_OUT_OF_RANGE: 下载文件大小异常 (${finalSize} bytes)`,
          );
        }
        const finalMime = mimeTypeFromExt(finalPath, 'video/mp4');
        const resolvedFileName = cdName ? basename(finalPath) : undefined;
        return {
          filePath: finalPath,
          fileSizeBytes: finalSize,
          mimeType: finalMime,
          ...(resolvedFileName ? { fileName: resolvedFileName } : {}),
          videoId: driveId,
          cleanup,
        };
      }

      const toolchain = this.inspectToolchain();
      if (!toolchain.ytDlpAvailable) {
        throw new Error('LOCAL_YTDLP_MISSING: 本机未找到 yt-dlp.exe，请安装或切用 Colab 模式');
      }

      const outTmpl = join(jobDir, 'media.%(ext)s');
      const maxSizeMb = Math.max(1, Math.floor(effectiveMaxBytes / (1024 * 1024)));
      const ytdlpMaxMb =
        params.transcodeMode === 'audio-only'
          ? Math.max(1, Math.floor(MAX_LOCAL_MEDIA_BYTES / (1024 * 1024)))
          : maxSizeMb;
      const jsRuntime = resolveJsRuntimeFlag();
      let probedDur = 0;
      let probedIsLive = false;
      const metaProbe = await execFileAsync(
        toolchain.ytDlpPath,
        [
          '--no-update',
          '--no-playlist',
          '--dump-single-json',
          '--no-download',
          '--socket-timeout',
          '20',
          ...(jsRuntime ? ['--js-runtimes', jsRuntime] : []),
          '--',
          url,
        ],
        { timeout: 45_000, windowsHide: true, signal: params.signal },
      ).catch(() => null);
      if (metaProbe?.stdout) {
        try {
          const lines = metaProbe.stdout.trim().split('\n');
          const lastLine = lines[lines.length - 1] ?? '';
          const parsedMeta = JSON.parse(lastLine) as { duration?: unknown; is_live?: unknown };
          probedIsLive = Boolean(parsedMeta.is_live);
          const d = Number(parsedMeta.duration ?? 0);
          if (Number.isFinite(d) && d > 0) probedDur = d;
        } catch {
          // Proceed without pre-probe metadata
        }
      }
      if (probedIsLive) {
        throw new Error('AUDIO_TOO_LONG: 当前为正在进行的直播流，已跳过转录');
      }
      const maxDurInt = Math.trunc(effectiveMaxDurationSec);
      const needsTruncate = maxDurInt > 0 && probedDur > maxDurInt;

      const buildYtDlpArgs = (useSections: boolean): string[] => {
        const out: string[] = [
          '--no-update',
          '--no-playlist',
          '--no-part',
          '--socket-timeout',
          '25',
          '-N',
          '4',
          '--match-filter',
          '!is_live',
        ];
        if (useSections && needsTruncate) {
          out.push('--download-sections', `*0-${maxDurInt}`);
        } else {
          const limitMb = needsTruncate ? Math.max(ytdlpMaxMb, 500) : ytdlpMaxMb;
          out.push('--max-filesize', `${limitMb}M`);
        }
        if (jsRuntime) {
          out.push('--js-runtimes', jsRuntime);
        }
        if (toolchain.ffmpegAvailable) {
          out.push('--ffmpeg-location', toolchain.ffmpegPath);
        }
        if (params.transcodeMode === 'audio-only') {
          if (toolchain.ffmpegAvailable) {
            out.push(
              '-f',
              'bestaudio/best',
              '-x',
              '--audio-format',
              'mp3',
              '--postprocessor-args',
              needsTruncate
                ? `ExtractAudio+ffmpeg_o:-t ${maxDurInt} -ac 1 -ar 16000 -b:a 64k`
                : 'ExtractAudio+ffmpeg_o:-ac 1 -ar 16000 -b:a 64k',
            );
          } else {
            out.push('-f', 'bestaudio[ext=mp3]/bestaudio[ext=m4a]/bestaudio/best');
          }
        } else {
          out.push('-f', 'bestvideo[height<=480]+bestaudio/best[height<=480]/best');
          if (toolchain.ffmpegAvailable) {
            out.push('--merge-output-format', 'mp4');
          }
        }
        out.push('-o', outTmpl, '--', url);
        return out;
      };

      const runYtDlp = async (useSections: boolean): Promise<{ ok: boolean; output: string }> => {
        try {
          const execRes = await execFileAsync(toolchain.ytDlpPath, buildYtDlpArgs(useSections), {
            timeout: 240_000,
            windowsHide: true,
            signal: params.signal,
          });
          return { ok: true, output: `${execRes.stdout ?? ''}\n${execRes.stderr ?? ''}`.trim() };
        } catch (ytErr) {
          const errObj = ytErr as { stderr?: unknown; stdout?: unknown; message?: string };
          const stderrText =
            typeof errObj.stderr === 'string'
              ? errObj.stderr
              : Buffer.isBuffer(errObj.stderr)
                ? errObj.stderr.toString('utf8')
                : '';
          const stdoutText =
            typeof errObj.stdout === 'string'
              ? errObj.stdout
              : Buffer.isBuffer(errObj.stdout)
                ? errObj.stdout.toString('utf8')
                : '';
          const tail = `${stderrText}\n${stdoutText}`.trim().slice(-600);
          return { ok: false, output: tail || (errObj.message ?? String(ytErr)) };
        }
      };

      let ytRes = await runYtDlp(needsTruncate);
      let files = readdirSync(jobDir)
        .map((name) => join(jobDir, name))
        .filter((full) => statSync(full).isFile());
      if (needsTruncate && (!ytRes.ok || files.length === 0)) {
        for (const f of files) {
          try {
            unlinkSync(f);
          } catch {
            // Ignore cleanup
          }
        }
        ytRes = await runYtDlp(false);
        files = readdirSync(jobDir)
          .map((name) => join(jobDir, name))
          .filter((full) => statSync(full).isFile());
      }
      if (!ytRes.ok) {
        throw new Error(`LOCAL_YTDLP_FAILED: ${ytRes.output}`);
      }
      const ytDlpOutputTail = ytRes.output;
      if (files.length === 0) {
        if (
          /does not pass filter|is larger than max-filesize|max-filesize/i.test(ytDlpOutputTail)
        ) {
          const limitMb = needsTruncate ? Math.max(ytdlpMaxMb, 500) : ytdlpMaxMb;
          throw new Error(
            `AUDIO_TOO_LONG: 音视频为直播流或体积超过 ${limitMb} MB 上限，已跳过转录`,
          );
        }
        throw new Error('LOCAL_YTDLP_EMPTY: yt-dlp 下载结束但未产生媒体文件');
      }
      files.sort((a, b) => statSync(b).size - statSync(a).size);
      let picked = files[0];
      if (!picked) {
        throw new Error('LOCAL_YTDLP_EMPTY: 未找到输出媒体文件');
      }
      if (maxDurInt > 0 && toolchain.ffprobePath && toolchain.ffmpegAvailable) {
        const durProbe = await execFileAsync(
          toolchain.ffprobePath,
          ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', picked],
          { timeout: 30_000, windowsHide: true, signal: params.signal },
        ).catch(() => null);
        if (durProbe?.stdout) {
          const parsedD = JSON.parse(durProbe.stdout) as {
            format?: { duration?: string | number };
          };
          const dVal = Number(parsedD.format?.duration ?? 0);
          if (Number.isFinite(dVal) && dVal > maxDurInt + 2) {
            const trimmedPath = join(jobDir, 'media_trimmed.mp3');
            const trimOk = await execFileAsync(
              toolchain.ffmpegPath,
              [
                '-y',
                '-i',
                picked,
                '-t',
                String(maxDurInt),
                '-vn',
                '-ac',
                '1',
                '-ar',
                '16000',
                '-c:a',
                'libmp3lame',
                '-b:a',
                '64k',
                trimmedPath,
              ],
              { timeout: 180_000, windowsHide: true, signal: params.signal },
            )
              .then(() => existsSync(trimmedPath) && statSync(trimmedPath).size > 0)
              .catch(() => false);
            if (trimOk) {
              try {
                unlinkSync(picked);
              } catch {
                // Ignore temp cleanup
              }
              picked = trimmedPath;
            }
          }
        }
      }
      let size = statSync(picked).size;
      if (size <= 0) {
        throw new Error(`MEDIA_SIZE_OUT_OF_RANGE: 下载文件大小异常 (${size} bytes)`);
      }
      if (
        params.transcodeMode === 'audio-only' &&
        size > effectiveMaxBytes &&
        toolchain.ffmpegAvailable
      ) {
        const compactPath = join(jobDir, 'media_compact.mp3');
        const cmpOk = await execFileAsync(
          toolchain.ffmpegPath,
          [
            '-y',
            '-i',
            picked,
            '-vn',
            '-ac',
            '1',
            '-ar',
            '16000',
            '-c:a',
            'libmp3lame',
            '-b:a',
            '48k',
            compactPath,
          ],
          { timeout: 180_000, windowsHide: true, signal: params.signal },
        )
          .then(() => existsSync(compactPath) && statSync(compactPath).size > 0)
          .catch(() => false);
        if (cmpOk) {
          if (picked !== compactPath) {
            try {
              unlinkSync(picked);
            } catch {
              // Ignore temp cleanup error
            }
          }
          picked = compactPath;
          size = statSync(picked).size;
        }
      }
      if (size > effectiveMaxBytes) {
        throw new Error(
          effectiveMaxBytes < MAX_LOCAL_MEDIA_BYTES
            ? `AUDIO_TOO_LONG: 音频文件大小 (${Math.round(size / (1024 * 1024))} MB) 超过 ${maxSizeMb} MB 上限，已跳过转录`
            : `MEDIA_SIZE_OUT_OF_RANGE: 下载文件大小异常 (${size} bytes)`,
        );
      }

      if (toolchain.ffprobePath) {
        const probeRes = await execFileAsync(
          toolchain.ffprobePath,
          [
            '-v',
            'error',
            '-show_entries',
            'format=duration:stream=codec_type',
            '-of',
            'json',
            picked,
          ],
          { timeout: 30_000, windowsHide: true, signal: params.signal },
        ).catch(() => null);
        if (probeRes?.stdout) {
          const parsedProbe = JSON.parse(probeRes.stdout) as {
            format?: { duration?: string | number };
            streams?: Array<{ codec_type?: string }>;
          };
          const streams = Array.isArray(parsedProbe.streams) ? parsedProbe.streams : [];
          if (streams.length > 0 && !streams.some((s) => s.codec_type === 'audio')) {
            throw new Error('NO_AUDIO_STREAM: 下载结果没有音轨，无法进行语音转录');
          }
        }
      }
      const mimeType = mimeTypeFromExt(picked, 'video/mp4');

      this.host.log('INFO', 'NOTEBOOKLM_LOCAL_DOWNLOAD_OK', {
        data: { filePath: picked, size, mimeType, ...(videoId ? { videoId } : {}) },
      });
      return {
        filePath: picked,
        fileSizeBytes: size,
        mimeType,
        ...(videoId ? { videoId } : {}),
        cleanup,
      };
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  async uploadTempFileToNotebook(params: {
    filePath: string;
    mimeType: string;
    uploadUrl: string;
    signal?: AbortSignal;
  }): Promise<number> {
    const safeUpload = parseSafeRemoteHttpUrl(params.uploadUrl);
    if (
      !safeUpload ||
      safeUpload.protocol !== 'https:' ||
      !/\.(?:google|googleapis|googleusercontent)\.com$/i.test(safeUpload.hostname)
    ) {
      throw new Error('NOTEBOOK_UPLOAD_URL_REJECTED');
    }
    const { readFileSync } = await import('node:fs');
    const bytes = readFileSync(params.filePath);
    const resp = await fetch(safeUpload.href, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': params.mimeType,
        'X-Goog-Upload-Command': 'upload, finalize',
        'X-Goog-Upload-Offset': '0',
      },
      body: bytes,
      signal: params.signal ?? AbortSignal.timeout(180_000),
    });
    if (!resp.ok) {
      throw new Error(`NOTEBOOK_UPLOAD_HTTP_${resp.status}`);
    }
    return bytes.byteLength;
  }
}
