import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { type UnifiedPostRecord, parseSafeRemoteHttpUrl } from '../../../src/shared/plugin-sdk.js';

const STANDARD_WINDOWS_FFMPEG = 'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe';
const STANDARD_WINDOWS_YTDLP = 'C:\\Program Files\\yt-dlp\\yt-dlp.exe';
const MAX_FRAME_BUFFER_BYTES = 10 * 1024 * 1024;

export type VideoFrameCaptureResult =
  | { readonly ok: true; readonly dataUrl: string; readonly timestampSec: number }
  | { readonly ok: false; readonly error: string };

export function isVideoPost(post: UnifiedPostRecord): boolean {
  if (post.postType === '短视频' || post.postType === '视频') return true;
  if (post.platform === 'youtube' || post.platform === 'tiktok') return true;
  return /\/(reel|reels|shorts|video|videos|watch)\b/i.test(post.postUrl);
}

export function resolveMediaBinary(kind: 'ffmpeg' | 'yt-dlp', override?: string): string {
  const trimmedOverride = override?.trim();
  if (trimmedOverride) return trimmedOverride;

  const envValue =
    kind === 'ffmpeg'
      ? process.env.WB_FFMPEG_PATH?.trim() || process.env.FFMPEG_PATH?.trim()
      : process.env.WB_YTDLP_PATH?.trim() || process.env.YTDLP_PATH?.trim();
  if (envValue) return envValue;

  const standardWinPath = kind === 'ffmpeg' ? STANDARD_WINDOWS_FFMPEG : STANDARD_WINDOWS_YTDLP;
  if (existsSync(standardWinPath)) return standardWinPath;

  return kind;
}

const DIRECT_MEDIA_EXT_RE = /\.(mp4|webm|mov|m4v|mkv|avi|m3u8|mpd)(\?|#|$)/i;
const LOCAL_VIDEO_FILE_RE = /^[A-Za-z]:[\\/][^<>:"|?*\u0000-\u001f]+\.(mp4|webm|mov|m4v|mkv|avi)$/i;

function isDirectLocalMediaFile(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('-')) return false;
  return LOCAL_VIDEO_FILE_RE.test(trimmed);
}

function isDirectRemoteMediaUrl(rawUrl: string): boolean {
  const parsed = parseSafeRemoteHttpUrl(rawUrl);
  return parsed !== null && DIRECT_MEDIA_EXT_RE.test(parsed.pathname);
}

function execFileBuffer(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ readonly stdout: Buffer; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('ABORTED'));
      return;
    }
    execFile(
      command,
      [...args],
      {
        encoding: 'buffer',
        maxBuffer: MAX_FRAME_BUFFER_BYTES,
        windowsHide: true,
        timeout: timeoutMs,
        ...(signal ? { signal } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          const stderrText = Buffer.isBuffer(stderr) ? stderr.toString('utf8').trim() : '';
          reject(new Error(stderrText || error.message));
          return;
        }
        resolve({
          stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ''),
          stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8').trim() : '',
        });
      },
    );
  });
}

function hasJpegMagicBytes(buf: Buffer): boolean {
  return buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8;
}

async function resolveVideoStreamUrl(
  videoUrl: string,
  ytDlpBin: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const trimmed = videoUrl.trim();
  if (isDirectLocalMediaFile(trimmed)) return trimmed;
  if (isDirectRemoteMediaUrl(trimmed)) return trimmed;
  const safeRemote = parseSafeRemoteHttpUrl(trimmed);
  if (!safeRemote) {
    throw new Error('视频链接格式无效或目标地址受限');
  }
  const { stdout } = await execFileBuffer(
    ytDlpBin,
    [
      '--no-playlist',
      '--no-warnings',
      '-f',
      'best[height<=720][ext=mp4]/best[ext=mp4]/best',
      '-g',
      '--',
      safeRemote.href,
    ],
    timeoutMs,
    signal,
  );
  const lines = stdout
    .toString('utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const streamUrl = lines[0];
  if (!streamUrl) {
    throw new Error('yt-dlp 未解析到可用视频流地址');
  }
  const safeStream = parseSafeRemoteHttpUrl(streamUrl);
  if (!safeStream) {
    throw new Error('yt-dlp 返回的媒体流地址受限');
  }
  return safeStream.href;
}

async function extractFrameWithFfmpeg(
  ffmpegBin: string,
  mediaSource: string,
  seekTime: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const { stdout } = await execFileBuffer(
    ffmpegBin,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-ss',
      seekTime,
      '-i',
      mediaSource,
      '-frames:v',
      '1',
      '-q:v',
      '3',
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      'pipe:1',
    ],
    timeoutMs,
    signal,
  );
  return stdout;
}

export async function captureVideoFrameAtOneSecond(input: {
  readonly videoUrl: string;
  readonly signal?: AbortSignal;
  readonly ffmpegPath?: string;
  readonly ytDlpPath?: string;
  readonly timeoutMs?: number;
}): Promise<VideoFrameCaptureResult> {
  const trimmedUrl = input.videoUrl.trim();
  if (!trimmedUrl) {
    return { ok: false, error: '视频链接为空，无法截帧' };
  }

  const ffmpegBin = resolveMediaBinary('ffmpeg', input.ffmpegPath);
  const ytDlpBin = resolveMediaBinary('yt-dlp', input.ytDlpPath);
  const streamTimeoutMs = Math.min(input.timeoutMs ?? 20_000, 18_000);
  const frameTimeoutMs = input.timeoutMs ?? 20_000;

  try {
    const mediaSource = await resolveVideoStreamUrl(
      trimmedUrl,
      ytDlpBin,
      streamTimeoutMs,
      input.signal,
    );

    let frameBuffer: Buffer = Buffer.alloc(0);
    let capturedSec = 1;
    try {
      frameBuffer = await extractFrameWithFfmpeg(
        ffmpegBin,
        mediaSource,
        '00:00:01',
        frameTimeoutMs,
        input.signal,
      );
    } catch {
      frameBuffer = Buffer.alloc(0);
    }

    if (!hasJpegMagicBytes(frameBuffer)) {
      if (input.signal?.aborted) {
        return { ok: false, error: '视频截帧已取消' };
      }
      capturedSec = 0;
      frameBuffer = await extractFrameWithFfmpeg(
        ffmpegBin,
        mediaSource,
        '00:00:00',
        frameTimeoutMs,
        input.signal,
      );
    }

    if (!hasJpegMagicBytes(frameBuffer)) {
      return { ok: false, error: 'ffmpeg 未产出有效 JPEG 视频帧' };
    }

    return {
      ok: true,
      dataUrl: `data:image/jpeg;base64,${frameBuffer.toString('base64')}`,
      timestampSec: capturedSec,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err ?? 'VIDEO_FRAME_CAPTURE_FAILED'),
    };
  }
}
