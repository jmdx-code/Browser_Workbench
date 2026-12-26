import { COLAB_FRAMES_WORKER_PY } from './colab-frames-script.js';

const COLAB_DOWNLOAD_CORE_PY = `import concurrent.futures
import importlib.util
import json
import os
import queue
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

SESSION_ID = str(globals().get("NLM_SESSION_ID") or os.environ.get("NLM_SESSION_ID") or "").strip()
BRIDGE_TOKEN = str(globals().get("NLM_BRIDGE_TOKEN") or os.environ.get("NLM_BRIDGE_TOKEN") or "").strip()
MAX_WORKERS = int(os.environ.get("NLM_MAX_WORKERS", "6"))
MAX_MEDIA_BYTES = 200 * 1024 * 1024
MAX_RAW_DRIVE_BYTES = 500 * 1024 * 1024
DOWNLOAD_IDLE_TIMEOUT = 90.0
RESOLVE_PHASE_TIMEOUT = 90.0
DOWNLOAD_TOTAL_TIMEOUT = 240.0
COLAB_SCRIPT_VERSION = "2.0.2"

_SINGLE_PASS_YTDLP_CODE = """import json, os, shutil, sys, time
from yt_dlp import YoutubeDL

def main():
    payload = json.loads(sys.stdin.readline())
    url = payload["url"]
    mode = payload.get("mode", "video_frames")
    limit = int(payload.get("limit") or 0)
    max_dur = float(payload.get("max_duration_sec") or 0.0)
    options = dict(payload.get("options") or {})
    last_emit = [0.0]

    def _progress(p):
        downloaded = int(p.get("downloaded_bytes") or 0)
        total = int(p.get("total_bytes") or p.get("total_bytes_estimate") or 0)
        if limit > 0 and max(downloaded, total) > limit:
            raise RuntimeError("MEDIA_SIZE_INVALID: 媒体超过体积上限")
        now = time.monotonic()
        finished = p.get("status") == "finished"
        if finished or (now - last_emit[0] >= 1.0):
            last_emit[0] = now
            print("NLM_PROGRESS:" + json.dumps({
                "bytes": downloaded,
                "total": total,
                "file": p.get("filename") or "",
                "finished": finished,
            }, ensure_ascii=False), flush=True)

    options["progress_hooks"] = [_progress]
    if "js_runtimes" not in options:
        deno_bin = shutil.which("deno")
        node_bin = shutil.which("node")
        if deno_bin:
            options["js_runtimes"] = {"deno": {"path": deno_bin}}
        elif node_bin:
            options["js_runtimes"] = {"node": {"path": node_bin}}

    with YoutubeDL(options) as ydl:
        info = ydl.extract_info(url, download=False)
        if not info:
            raise RuntimeError("YT_DLP_EMPTY_OUTPUT: 未能解析媒体元数据")
        if bool(info.get("is_live")):
            if mode == "video_frames":
                print("NLM_RESULT:" + json.dumps({"media_kind": "non_video", "reason": "LIVE_STREAM_SKIPPED"}, ensure_ascii=False), flush=True)
                return
            raise RuntimeError("AUDIO_TOO_LONG: 当前为正在进行的直播流，已跳过转录")

        duration = float(info.get("duration") or 0.0)
        if mode == "video_frames":
            formats = info.get("formats") or []
            has_video_fmt = any(
                isinstance(f, dict) and str(f.get("vcodec") or "").lower() not in ("", "none")
                for f in formats
            ) or str(info.get("vcodec") or "").lower() not in ("", "none")
            if formats and not has_video_fmt:
                print("NLM_RESULT:" + json.dumps({"media_kind": "non_video", "reason": "未检测到视频流"}, ensure_ascii=False), flush=True)
                return
            if max_dur > 0.0 and duration > max_dur:
                raise RuntimeError(f"VIDEO_TOO_LONG: 视频时长 ({int(duration)}s) 超过上限 ({int(max_dur)}s)")
        elif mode == "audio":
            if max_dur > 0.0 and duration > max_dur:
                # Signal caller to use section truncation / long-audio trim path cleanly
                print("NLM_RESULT:" + json.dumps({"media_kind": "needs_truncate", "duration": duration, "id": str(info.get("id") or "")}, ensure_ascii=False), flush=True)
                return

        print("NLM_PHASE:downloading", flush=True)
        info = ydl.process_ie_result(info, download=True)
        final_dur = float((info or {}).get("duration") or duration or 0.0)
        print("NLM_RESULT:" + json.dumps({
            "media_kind": "video" if mode == "video_frames" else "audio",
            "duration": final_dur,
            "id": str((info or {}).get("id") or ""),
        }, ensure_ascii=False), flush=True)

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("NLM_ERROR:" + json.dumps(str(exc), ensure_ascii=False), flush=True)
        sys.exit(1)
"""


def _run_ytdlp_single_pass(
    url: str,
    options: dict,
    mode: str,
    max_duration_sec: int = 0,
    max_bytes: int = MAX_MEDIA_BYTES,
    total_timeout: float = DOWNLOAD_TOTAL_TIMEOUT,
    idle_timeout: float = DOWNLOAD_IDLE_TIMEOUT,
    resolve_timeout: float = RESOLVE_PHASE_TIMEOUT,
) -> dict:
    proc = subprocess.Popen(
        [sys.executable, "-u", "-c", _SINGLE_PASS_YTDLP_CODE],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    out_q: "queue.Queue[str | None]" = queue.Queue(maxsize=128)
    stderr_lines: list[str] = []

    def _read_stdout() -> None:
        assert proc.stdout is not None
        try:
            for ln in proc.stdout:
                if ln.startswith(("NLM_PROGRESS:", "NLM_RESULT:", "NLM_ERROR:", "NLM_PHASE:")):
                    try:
                        out_q.put(ln, timeout=2.0)
                    except queue.Full:
                        pass
        finally:
            try:
                out_q.put(None, timeout=2.0)
            except queue.Full:
                pass

    def _read_stderr() -> None:
        assert proc.stderr is not None
        try:
            for ln in proc.stderr:
                if len(stderr_lines) < 40:
                    stderr_lines.append(ln.rstrip())
        except Exception:
            pass

    t_out = threading.Thread(target=_read_stdout, daemon=True)
    t_err = threading.Thread(target=_read_stderr, daemon=True)
    t_out.start()
    t_err.start()

    started = time.monotonic()
    last_activity = started
    last_progress = None
    phase = "resolving"
    result_data: dict | None = None
    error_text = ""

    try:
        assert proc.stdin is not None
        proc.stdin.write(
            json.dumps(
                {
                    "url": url,
                    "mode": mode,
                    "limit": int(max_bytes),
                    "max_duration_sec": int(max_duration_sec),
                    "options": options,
                },
                ensure_ascii=False,
            )
            + "\\n"
        )
        proc.stdin.close()

        while True:
            now = time.monotonic()
            if now - started >= total_timeout:
                raise RuntimeError(f"YT_DLP_TIMEOUT: 下载总耗时超过 {int(total_timeout)}s，已强杀回收")
            if phase == "resolving" and (now - started) >= resolve_timeout:
                raise RuntimeError(f"YT_DLP_RESOLVE_TIMEOUT: 解析视频地址超过 {int(resolve_timeout)}s，已强杀回收")
            if phase == "downloading" and (now - last_activity) >= idle_timeout:
                raise RuntimeError(f"YT_DLP_IDLE_TIMEOUT: 下载连续 {int(idle_timeout)}s 无字节进展，已强杀回收")
            try:
                line = out_q.get(timeout=0.5)
            except queue.Empty:
                if proc.poll() is not None and not t_out.is_alive():
                    break
                continue
            if line is None:
                break
            prefix, raw = line.split(":", 1)
            raw = raw.strip()
            if prefix == "NLM_PHASE":
                phase = raw or "downloading"
                last_activity = now
            elif prefix == "NLM_PROGRESS":
                try:
                    pdata = json.loads(raw)
                except Exception:
                    pdata = {}
                finished = bool(pdata.get("finished"))
                phase = "postprocessing" if finished else "downloading"
                prog_key = (pdata.get("file"), int(pdata.get("bytes") or 0))
                if prog_key != last_progress or finished:
                    last_activity = now
                    last_progress = prog_key
            elif prefix == "NLM_RESULT":
                try:
                    result_data = json.loads(raw)
                except Exception:
                    result_data = {}
            elif prefix == "NLM_ERROR":
                try:
                    error_text = str(json.loads(raw))
                except Exception:
                    error_text = raw

        t_err.join(timeout=1.5)
        rc = proc.wait(timeout=5)
        if error_text:
            return {"ok": False, "error": error_text, "stderr": "\\n".join(stderr_lines)}
        if rc != 0 or result_data is None:
            return {
                "ok": False,
                "error": "\\n".join(stderr_lines)[-400:] or f"yt-dlp worker exited with code {rc}",
                "stderr": "\\n".join(stderr_lines),
            }
        return {"ok": True, "data": result_data}
    finally:
        try:
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        try:
            proc.wait(timeout=3)
        except Exception:
            pass


ALLOWED_MEDIA_HOSTS = (
    "facebook.com",
    "fb.watch",
    "instagram.com",
    "youtube.com",
    "youtu.be",
    "tiktok.com",
    "drive.google.com",
    "docs.google.com",
)

ALLOWED_FB_CDN_HOSTS = (
    "fbcdn.net",
    "facebook.com",
    "fbsbx.com",
)

ALLOWED_UPLOAD_HOSTS = (
    "notebooklm.google.com",
    "notebook.google.com",
    "googleusercontent.com",
    "googleapis.com",
)

_boot_started_monotonic = time.monotonic()
_ytdlp_ready_event = threading.Event()
_ytdlp_error = ""
_ytdlp_init_started = False
_ytdlp_init_lock = threading.Lock()


def _ensure_ytdlp_bg() -> None:
    global _ytdlp_error
    try:
        if importlib.util.find_spec("yt_dlp") is None and shutil.which("yt-dlp") is None:
            subprocess.check_call(
                [sys.executable, "-m", "pip", "install", "-q", "yt-dlp"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.STDOUT,
            )
    except Exception as exc:
        _ytdlp_error = str(exc)
    finally:
        _ytdlp_ready_event.set()


def _start_ytdlp_init_once() -> None:
    global _ytdlp_init_started
    with _ytdlp_init_lock:
        if _ytdlp_init_started:
            return
        _ytdlp_init_started = True
        threading.Thread(target=_ensure_ytdlp_bg, daemon=True, name="nlm_ytdlp_init").start()


def normalize_media_url(url: str) -> str:
    raw = (url or "").strip()
    if not raw:
        return ""
    if raw.lower().startswith(("http://", "https://")):
        return raw
    if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", raw):
        return raw
    if re.match(r"^([a-z0-9-]+\\.)+[a-z]{2,}(/|$|\\?|#)", raw, flags=re.I):
        return "https://" + raw
    return raw


def is_allowed_media_url(url: str) -> bool:
    try:
        parsed = urllib.parse.urlparse(normalize_media_url(url))
        if parsed.scheme not in ("http", "https"):
            return False
        host = (parsed.hostname or "").lower()
        return any(host == dom or host.endswith("." + dom) for dom in ALLOWED_MEDIA_HOSTS)
    except Exception:
        return False


def _is_private_host_str(host: str) -> bool:
    h = (host or "").strip().lower().strip("[]").rstrip(".")
    if not h or h in ("localhost", "::1", "::") or h.endswith((".localhost", ".local", ".internal")):
        return True
    if re.match(r"^(?:10\\.|192\\.168\\.|172\\.(?:1[6-9]|2\\d|3[01])\\.|127\\.|169\\.254\\.|0\\.|100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.)", h):
        return True
    if ":" in h and (h.startswith(("fc", "fd", "fe80:")) or "::ffff:" in h):
        return True
    return False


def _is_safe_fb_cdn_hint_url(url: str) -> bool:
    raw = (url or "").strip()
    if not raw or len(raw) > 2048:
        return False
    try:
        parsed = urllib.parse.urlparse(raw)
        if parsed.scheme != "https" or parsed.username or parsed.password or "@" in (parsed.netloc or ""):
            return False
        host = (parsed.hostname or "").lower().rstrip(".")
        if _is_private_host_str(host):
            return False
        return any(host == dom or host.endswith("." + dom) for dom in ALLOWED_FB_CDN_HOSTS)
    except Exception:
        return False


def _is_direct_fb_cdn_stream_url(url: str) -> bool:
    if not _is_safe_fb_cdn_hint_url(url):
        return False
    try:
        host = (urllib.parse.urlparse(url.strip()).hostname or "").lower().rstrip(".")
        return (
            host == "fbcdn.net"
            or host.endswith(".fbcdn.net")
            or host == "fbsbx.com"
            or host.endswith(".fbsbx.com")
        )
    except Exception:
        return False


def is_allowed_upload_url(upload_url: str, allow_bench_hosts: bool = False) -> bool:
    try:
        parsed = urllib.parse.urlparse(upload_url.strip())
        if parsed.scheme != "https":
            return False
        host = (parsed.hostname or "").lower()
        if any(host == dom or host.endswith("." + dom) for dom in ALLOWED_UPLOAD_HOSTS):
            return True
        if allow_bench_hosts and host in ("httpbin.org", "postman-echo.com"):
            return True
        return False
    except Exception:
        return False


def extract_drive_file_id(url: str) -> str:
    patterns = (
        r"/file/d/([a-zA-Z0-9_-]{10,})",
        r"[?&]id=([a-zA-Z0-9_-]{10,})",
    )
    for pat in patterns:
        m = re.search(pat, url)
        if m:
            return m.group(1)
    return ""


def _extract_video_id(url: str) -> str:
    drive_id = extract_drive_file_id(url)
    if drive_id:
        return drive_id
    for pat in (
        r"/reel/(\\d+)",
        r"/videos/(\\d+)",
        r"[?&]v=(\\d+)",
        r"/video/(\\d+)",
        r"youtu\\.be/([a-zA-Z0-9_-]{6,})",
        r"[?&]v=([a-zA-Z0-9_-]{6,})",
        r"/shorts/([a-zA-Z0-9_-]{6,})",
        r"/(?:reel|p|tv)/([a-zA-Z0-9_-]+)",
    ):
        m = re.search(pat, url)
        if m:
            return m.group(1)
    return ""


def _sanitize_basename(raw_name: str) -> str:
    name = os.path.basename((raw_name or "").replace("\\\\", "/")).strip().strip("\\"'")
    name = re.sub(r'[<>:"/\\\\|?*\\x00-\\x1f]+', "_", name).strip(". ")
    return name[:160] if name else ""


def _extract_filename_from_cd(cd: str) -> str:
    if not cd:
        return ""
    m_star = re.search(r"filename\\*\\s*=\\s*([^;]+)", cd, flags=re.I)
    if m_star:
        val = m_star.group(1).strip().strip("\\"'")
        if "''" in val:
            val = val.split("''", 1)[1]
        decoded = _sanitize_basename(urllib.parse.unquote(val))
        if decoded:
            return decoded
    m_plain = re.search(r'filename\\s*=\\s*"([^"]+)"', cd, flags=re.I)
    if not m_plain:
        m_plain = re.search(r"filename\\s*=\\s*([^;\\s]+)", cd, flags=re.I)
    if m_plain:
        decoded = _sanitize_basename(urllib.parse.unquote(m_plain.group(1)))
        if decoded:
            return decoded
    return ""


def _ext_from_content_type(ctype: str) -> str:
    c = (ctype or "").lower()
    if "webm" in c:
        return ".webm"
    if "mpeg" in c or "mp3" in c:
        return ".mp3"
    if "mp4" in c and "audio" in c:
        return ".m4a"
    if "quicktime" in c:
        return ".mov"
    if "ogg" in c:
        return ".ogg"
    return ".mp4"


def _has_video_stream(file_path: str) -> bool:
    ffprobe_bin = shutil.which("ffprobe")
    if ffprobe_bin:
        res = subprocess.run(
            [ffprobe_bin, "-v", "error", "-show_entries", "stream=codec_type", "-of", "json", file_path],
            check=False,
            capture_output=True,
            text=True,
            timeout=30,
        )
        if res.returncode == 0:
            streams = json.loads(res.stdout or "{}").get("streams") or []
            if streams:
                return any(item.get("codec_type") == "video" for item in streams)
    ext = os.path.splitext(file_path)[1].lower()
    return ext not in (".m4a", ".aac", ".mp3", ".wav", ".ogg", ".opus", ".flac")


def _strip_video_stream(input_path: str, job_dir: str, stem: str) -> str:
    if not _has_video_stream(input_path) and input_path.lower().endswith(".mp3"):
        return input_path
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        return input_path
    safe_stem = _sanitize_basename(stem) or "audio"
    out_mp3 = os.path.join(job_dir, f"{safe_stem}.mp3")
    if os.path.abspath(out_mp3) == os.path.abspath(input_path):
        out_mp3 = os.path.join(job_dir, f"{safe_stem}_audio.mp3")
    proc_mp3 = subprocess.run(
        [
            ffmpeg_bin,
            "-y",
            "-i",
            input_path,
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "64k",
            out_mp3,
        ],
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=180,
    )
    if proc_mp3.returncode == 0 and os.path.isfile(out_mp3) and os.path.getsize(out_mp3) > 0:
        try:
            os.remove(input_path)
        except OSError:
            pass
        return out_mp3
    return input_path


def _probe_media_duration(file_path: str) -> float:
    ffprobe_bin = shutil.which("ffprobe")
    if ffprobe_bin:
        res = subprocess.run(
            [ffprobe_bin, "-v", "error", "-show_entries", "format=duration", "-of", "json", file_path],
            check=False,
            capture_output=True,
            text=True,
            timeout=30,
        )
        if res.returncode == 0:
            try:
                parsed = json.loads(res.stdout or "{}")
                dur_raw = (parsed.get("format") or {}).get("duration")
                val = float(dur_raw) if dur_raw is not None else 0.0
                if val > 0.0:
                    return val
            except Exception:
                pass
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        return 0.0
    try:
        res = subprocess.run(
            [ffmpeg_bin, "-nostdin", "-hide_banner", "-i", file_path],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=30,
        )
        err_text = (res.stderr or b"").decode("utf-8", errors="replace")
        m = re.search(r"Duration:\\s*(\\d+):(\\d+):(\\d+(?:\\.\\d+)?)", err_text)
        if m:
            return int(m.group(1)) * 3600.0 + int(m.group(2)) * 60.0 + float(m.group(3))
    except Exception:
        return 0.0
    return 0.0


def _trim_audio_to_max_duration(file_path: str, job_dir: str, max_duration_sec: int) -> str:
    if not max_duration_sec or max_duration_sec <= 0:
        return file_path
    dur_val = _probe_media_duration(file_path)
    if dur_val <= float(max_duration_sec) + 2.0:
        return file_path
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        return file_path
    trimmed_path = os.path.join(job_dir, "media_trimmed.mp3")
    if os.path.abspath(trimmed_path) == os.path.abspath(file_path):
        trimmed_path = os.path.join(job_dir, "media_trimmed_out.mp3")
    proc_trim = subprocess.run(
        [
            ffmpeg_bin,
            "-y",
            "-i",
            file_path,
            "-t",
            str(int(max_duration_sec)),
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "64k",
            trimmed_path,
        ],
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=180,
    )
    if proc_trim.returncode == 0 and os.path.isfile(trimmed_path) and os.path.getsize(trimmed_path) > 0:
        try:
            os.remove(file_path)
        except OSError:
            pass
        return trimmed_path
    return file_path


def _probe_ytdlp_metadata(ytdlp_base_cmd: list[str], url: str, extra_args: list[str]) -> tuple[float, bool]:
    probe_cmd = [*ytdlp_base_cmd, "--no-update", "--no-playlist", "--dump-single-json", "--no-download", "--socket-timeout", "20", *extra_args, url]
    try:
        proc = subprocess.run(probe_cmd, check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=45)
        if proc.returncode != 0 or not (proc.stdout or "").strip():
            return 0.0, False
        info = json.loads(proc.stdout.strip().splitlines()[-1])
        is_live = bool(info.get("is_live"))
        dur_raw = info.get("duration")
        dur_val = float(dur_raw) if dur_raw is not None else 0.0
        return dur_val, is_live
    except Exception:
        return 0.0, False


def _probe_audio_stream(file_path: str, max_duration_sec: int = 0) -> str:
    ffprobe_bin = shutil.which("ffprobe")
    if ffprobe_bin:
        res = subprocess.run(
            [ffprobe_bin, "-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", file_path],
            check=False,
            capture_output=True,
            text=True,
            timeout=30,
        )
        if res.returncode == 0:
            parsed = json.loads(res.stdout or "{}")
            streams = parsed.get("streams") or []
            kinds = {item.get("codec_type") for item in streams}
            if streams and "audio" not in kinds:
                raise RuntimeError("NO_AUDIO_STREAM: 下载结果没有音轨，无法进行语音转录")
    ext = os.path.splitext(file_path)[1].lower()
    if ext in (".m4a", ".aac"):
        return "audio/mp4"
    if ext == ".mp3":
        return "audio/mpeg"
    if ext == ".ogg":
        return "audio/ogg"
    if ext == ".webm":
        return "video/webm"
    return "video/mp4"


def _download_direct_media_hint(
    hint_url: str,
    job_dir: str,
    transcode_mode: str,
    effective_max_dur: int,
    effective_max_bytes: int,
) -> tuple[str, str, int]:
    if not _is_safe_fb_cdn_hint_url(hint_url):
        raise ValueError("DIRECT_HINT_INVALID: 不安全的媒体直链")
    max_size_mb = max(1, effective_max_bytes // (1024 * 1024))
    ffmpeg_bin = shutil.which("ffmpeg")
    if transcode_mode == "audio-only" and ffmpeg_bin:
        out_mp3 = os.path.join(job_dir, "direct_audio.mp3")
        cmd = [ffmpeg_bin, "-y", "-headers", "User-Agent: Mozilla/5.0\\r\\n", "-i", hint_url]
        if effective_max_dur > 0:
            cmd.extend(["-t", str(int(effective_max_dur))])
        cmd.extend(["-vn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "64k", out_mp3])
        proc = subprocess.run(cmd, check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=180)
        if proc.returncode == 0 and os.path.isfile(out_mp3) and os.path.getsize(out_mp3) > 0:
            if effective_max_dur > 0:
                out_mp3 = _trim_audio_to_max_duration(out_mp3, job_dir, effective_max_dur)
            size = os.path.getsize(out_mp3)
            if transcode_mode == "audio-only" and size > effective_max_bytes:
                compact_path = os.path.join(job_dir, "direct_compact.mp3")
                proc_cmp = subprocess.run(
                    [ffmpeg_bin, "-y", "-i", out_mp3, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "48k", compact_path],
                    check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=180,
                )
                if proc_cmp.returncode == 0 and os.path.isfile(compact_path) and os.path.getsize(compact_path) > 0:
                    try:
                        os.remove(out_mp3)
                    except OSError:
                        pass
                    out_mp3 = compact_path
                    size = os.path.getsize(out_mp3)
            if size <= 0 or size > effective_max_bytes:
                raise RuntimeError(f"AUDIO_TOO_LONG: 直链音频体积超过 {max_size_mb} MB 上限")
            mime = _probe_audio_stream(out_mp3, effective_max_dur)
            return out_mp3, mime, size
        err_tail = (proc.stderr or b"").decode("utf-8", errors="replace")[-300:]
        if any(code in err_tail for code in ("401", "403", "404", "410")):
            raise RuntimeError(f"DIRECT_HINT_HTTP_ERROR: {err_tail}")

    req = urllib.request.Request(hint_url, headers={"User-Agent": "Mozilla/5.0"})
    try:
        with urllib.request.urlopen(req, timeout=45) as resp:
            ctype = str(resp.headers.get("Content-Type", "")).lower()
            if "text/html" in ctype:
                raise RuntimeError("DIRECT_HINT_HTML_RESPONSE: 直链返回 HTML 页面")
            clen_raw = str(resp.headers.get("Content-Length", "")).strip()
            if clen_raw.isdigit() and int(clen_raw) > MAX_MEDIA_BYTES:
                raise RuntimeError("DIRECT_HINT_TOO_LARGE: 直链原始媒体体积超过上限")
            ext = _ext_from_content_type(ctype)
            raw_path = os.path.join(job_dir, f"direct_raw{ext}")
            written = 0
            with open(raw_path, "wb") as fp:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    written += len(chunk)
                    if written > MAX_MEDIA_BYTES:
                        raise RuntimeError("DIRECT_HINT_TOO_LARGE: 直链流式下载超过体积上限")
                    fp.write(chunk)
            if written <= 0:
                raise RuntimeError("DIRECT_HINT_EMPTY: 直链返回空响应")
    except urllib.error.HTTPError as http_err:
        raise RuntimeError(f"DIRECT_HINT_HTTP_{http_err.code}: {http_err.reason}") from http_err

    _probe_audio_stream(raw_path, 0)
    target_path = raw_path
    if transcode_mode == "audio-only":
        target_path = _strip_video_stream(target_path, job_dir, "direct_media")
    if effective_max_dur > 0:
        target_path = _trim_audio_to_max_duration(target_path, job_dir, effective_max_dur)
    size = os.path.getsize(target_path)
    if size <= 0:
        raise RuntimeError("DIRECT_HINT_EMPTY: 直链转码输出为空")
    if size > effective_max_bytes:
        raise RuntimeError(f"AUDIO_TOO_LONG: 直链音频体积超过 {max_size_mb} MB 上限")
    mime = _probe_audio_stream(target_path, effective_max_dur)
    return target_path, mime, size


def download_media_file(
    url: str,
    transcode_mode: str = "audio-only",
    work_dir: str = "/content/nlm_tmp",
    max_duration_sec: int = 0,
    max_bytes: int = 0,
    media_hint_url: str = "",
) -> tuple[str, str, int]:
    url = normalize_media_url(url)
    effective_max_bytes = min(MAX_MEDIA_BYTES, int(max_bytes)) if max_bytes and int(max_bytes) > 0 else MAX_MEDIA_BYTES
    effective_max_dur = int(max_duration_sec) if max_duration_sec and int(max_duration_sec) > 0 else 0
    max_size_mb = max(1, effective_max_bytes // (1024 * 1024))
    os.makedirs(work_dir, exist_ok=True)
    job_dir = tempfile.mkdtemp(prefix="dl_", dir=work_dir)

    if _is_direct_fb_cdn_stream_url(url):
        try:
            return _download_direct_media_hint(url, job_dir, transcode_mode, effective_max_dur, effective_max_bytes)
        except Exception as hint_exc:
            raise RuntimeError(f"DIRECT_HINT_FAILED: {hint_exc}") from hint_exc

    if not is_allowed_media_url(url):
        raise ValueError(f"UNSUPPORTED_MEDIA_HOST: {url}")

    hint_clean = (media_hint_url or "").strip()
    if hint_clean and _is_safe_fb_cdn_hint_url(hint_clean):
        try:
            return _download_direct_media_hint(hint_clean, job_dir, transcode_mode, effective_max_dur, effective_max_bytes)
        except Exception:
            for stale_name in os.listdir(job_dir):
                try:
                    os.remove(os.path.join(job_dir, stale_name))
                except OSError:
                    pass
    drive_id = extract_drive_file_id(url)
    if drive_id and ("drive.google.com" in url or "docs.google.com" in url):
        dl_url = f"https://drive.usercontent.google.com/download?id={drive_id}&export=download&confirm=t"
        req = urllib.request.Request(dl_url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=120) as resp:
            ctype = str(resp.headers.get("Content-Type", "")).lower()
            if "text/html" in ctype:
                raise RuntimeError("DRIVE_AUTH_OR_CONFIRM: Google Drive 返回 HTML 页面，文件可能未公开或需要确认")
            cd_name = _extract_filename_from_cd(str(resp.headers.get("Content-Disposition", "")))
            fallback_ext = _ext_from_content_type(ctype)
            if cd_name:
                if not os.path.splitext(cd_name)[1]:
                    cd_name = cd_name + fallback_ext
                raw_name = cd_name
            else:
                raw_name = f"drive_{drive_id}{fallback_ext}"
            target_path = os.path.join(job_dir, raw_name)
            with open(target_path, "wb") as fp:
                shutil.copyfileobj(resp, fp)
        raw_size = os.path.getsize(target_path)
        if raw_size <= 0 or raw_size > MAX_RAW_DRIVE_BYTES:
            raise RuntimeError("MEDIA_SIZE_INVALID: 媒体超过上限或文件为空")
        _probe_audio_stream(target_path, 0)
        if transcode_mode == "audio-only":
            stem = os.path.splitext(os.path.basename(target_path))[0]
            target_path = _strip_video_stream(target_path, job_dir, stem)
        if effective_max_dur > 0:
            target_path = _trim_audio_to_max_duration(target_path, job_dir, effective_max_dur)
        size = os.path.getsize(target_path)
        if size <= 0:
            raise RuntimeError("MEDIA_SIZE_INVALID: 媒体文件为空")
        if size > effective_max_bytes:
            if effective_max_bytes < MAX_MEDIA_BYTES:
                raise RuntimeError(f"AUDIO_TOO_LONG: 音频体积 ({size // (1024 * 1024)} MB) 超过 {max_size_mb} MB 上限，已跳过转录")
            raise RuntimeError("MEDIA_SIZE_INVALID: 媒体超过 200 MB 上限或文件为空")
        mime = _probe_audio_stream(target_path, effective_max_dur)
        return target_path, mime, size

    _start_ytdlp_init_once()
    _ytdlp_ready_event.wait(timeout=90)
    if _ytdlp_error:
        raise RuntimeError(f"YTDLP_INSTALL_FAILED: {_ytdlp_error}")

    out_tmpl = os.path.join(job_dir, "media.%(ext)s")
    ytdlp_bin = shutil.which("yt-dlp")
    ytdlp_base = [ytdlp_bin] if ytdlp_bin else [sys.executable, "-m", "yt_dlp"]
    js_args: list[str] = []
    deno_bin = shutil.which("deno")
    node_bin = shutil.which("node")
    if deno_bin:
        js_args = ["--js-runtimes", f"deno:{deno_bin}"]
    elif node_bin:
        js_args = ["--js-runtimes", f"node:{node_bin}"]

    def _list_outputs() -> list[str]:
        return [
            os.path.join(job_dir, f)
            for f in os.listdir(job_dir)
            if os.path.isfile(os.path.join(job_dir, f)) and not f.endswith((".part", ".ytdl", ".tmp", ".temp"))
        ]

    ytdlp_max_mb = MAX_MEDIA_BYTES // (1024 * 1024) if transcode_mode == "audio-only" else max_size_mb
    sp_done = False
    sp_needs_truncate = False
    sp_probed_dur = 0.0
    if importlib.util.find_spec("yt_dlp") is not None:
        sp_opts: dict = {
            "outtmpl": out_tmpl,
            "noplaylist": True,
            "nopart": True,
            "quiet": True,
            "no_warnings": True,
            "retries": 2,
            "fragment_retries": 2,
            "extractor_retries": 2,
            "socket_timeout": 25,
            "concurrent_fragment_downloads": 4,
            "max_filesize": ytdlp_max_mb * 1024 * 1024,
        }
        if transcode_mode == "audio-only":
            sp_opts["format"] = "bestaudio/best"
            sp_opts["postprocessors"] = [{"key": "FFmpegExtractAudio", "preferredcodec": "mp3"}]
            sp_opts["postprocessor_args"] = {"extractaudio": ["-ac", "1", "-ar", "16000", "-b:a", "64k"]}
        else:
            sp_opts["format"] = "bestvideo[height<=480]+bestaudio/best[height<=480]/best"
            sp_opts["merge_output_format"] = "mp4"
        sp_res = _run_ytdlp_single_pass(
            url,
            sp_opts,
            mode="audio",
            max_duration_sec=effective_max_dur,
            max_bytes=ytdlp_max_mb * 1024 * 1024,
        )
        if sp_res.get("ok"):
            sp_data = sp_res.get("data") or {}
            if sp_data.get("media_kind") == "needs_truncate":
                sp_needs_truncate = True
                sp_probed_dur = float(sp_data.get("duration") or 0.0)
            else:
                files = _list_outputs()
                if files:
                    sp_done = True
        else:
            sp_err = str(sp_res.get("error") or "")
            if sp_err.startswith(("AUDIO_TOO_LONG:", "MEDIA_SIZE_INVALID:")):
                raise RuntimeError(sp_err)
            if sp_err.startswith(("YT_DLP_TIMEOUT:", "YT_DLP_RESOLVE_TIMEOUT:", "YT_DLP_IDLE_TIMEOUT:")):
                raise RuntimeError(sp_err)
            kind, detail = _classify_ytdlp_error(url, sp_err + "\\n" + str(sp_res.get("stderr") or ""))
            if kind == "rate_limited":
                raise RuntimeError(f"FB_RATE_LIMITED: {detail}")
            if kind == "dead_link":
                raise RuntimeError(f"DEAD_LINK: {detail}")
            if kind == "non_video":
                raise RuntimeError(f"NO_AUDIO_TRACK: {detail}")
            raise RuntimeError(f"YT_DLP_FAILED: {sp_err[-600:]}")

    if not sp_done:
        if sp_needs_truncate:
            probed_dur, is_live = sp_probed_dur, False
        else:
            probed_dur, is_live = _probe_ytdlp_metadata(ytdlp_base, url, js_args)
        if is_live:
            raise RuntimeError("AUDIO_TOO_LONG: 当前为正在进行的直播流，已跳过转录")
        needs_truncate = effective_max_dur > 0 and probed_dur > float(effective_max_dur)

        def _build_ytdlp_cmd(use_sections: bool) -> list[str]:
            cmd = [*ytdlp_base, "--no-update", "--no-playlist", "--no-part", "--socket-timeout", "25", "--concurrent-fragments", "4", "--match-filter", "!is_live", *js_args]
            if use_sections and needs_truncate:
                cmd.extend(["--download-sections", f"*0-{effective_max_dur}"])
            else:
                limit_mb = max(ytdlp_max_mb, 500) if needs_truncate else ytdlp_max_mb
                cmd.extend(["--max-filesize", f"{limit_mb}M"])
            if transcode_mode == "audio-only":
                ff_args = f"ExtractAudio+ffmpeg_o:-t {effective_max_dur} -ac 1 -ar 16000 -b:a 64k" if needs_truncate else "ExtractAudio+ffmpeg_o:-ac 1 -ar 16000 -b:a 64k"
                cmd.extend(["-f", "bestaudio/best", "-x", "--audio-format", "mp3", "--postprocessor-args", ff_args])
            else:
                cmd.extend(["-f", "bestvideo[height<=480]+bestaudio/best[height<=480]/best", "--merge-output-format", "mp4"])
            cmd.extend(["-o", out_tmpl, url])
            return cmd

        proc = subprocess.run(_build_ytdlp_cmd(use_sections=needs_truncate), check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=240)
        combined_out = ((proc.stdout or "") + "\\n" + (proc.stderr or "")).strip()
        files = _list_outputs()
        if needs_truncate and (proc.returncode != 0 or not files):
            for stale in files:
                try:
                    os.remove(stale)
                except OSError:
                    pass
            proc = subprocess.run(_build_ytdlp_cmd(use_sections=False), check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=240)
            combined_out = ((proc.stdout or "") + "\\n" + (proc.stderr or "")).strip()
            files = _list_outputs()
        if proc.returncode != 0:
            kind, detail = _classify_ytdlp_error(url, combined_out)
            if kind == "rate_limited":
                raise RuntimeError(f"FB_RATE_LIMITED: {detail}")
            if kind == "dead_link":
                raise RuntimeError(f"DEAD_LINK: {detail}")
            if kind == "non_video":
                raise RuntimeError(f"NO_AUDIO_TRACK: {detail}")
            err_tail = combined_out[-600:]
            raise RuntimeError(f"YT_DLP_FAILED (code={proc.returncode}): {err_tail}")
        if not files:
            lower_out = combined_out.lower()
            if "does not pass filter" in lower_out or "max-filesize" in lower_out:
                limit_mb = max(ytdlp_max_mb, 500) if needs_truncate else ytdlp_max_mb
                raise RuntimeError(f"AUDIO_TOO_LONG: 音视频为直播流或体积超过 {limit_mb} MB 上限，已跳过转录")
            raise RuntimeError("YT_DLP_EMPTY_OUTPUT: yt-dlp finished cleanly without output file")
    else:
        files = _list_outputs()
        if not files:
            raise RuntimeError("YT_DLP_EMPTY_OUTPUT: yt-dlp finished cleanly without output file")
    best_file = max(files, key=lambda p: os.path.getsize(p))
    if effective_max_dur > 0:
        best_file = _trim_audio_to_max_duration(best_file, job_dir, effective_max_dur)
    size = os.path.getsize(best_file)
    if size <= 0:
        raise RuntimeError("MEDIA_SIZE_INVALID: 媒体文件为空")
    if transcode_mode == "audio-only" and size > effective_max_bytes:
        ffmpeg_bin = shutil.which("ffmpeg")
        if ffmpeg_bin:
            compact_path = os.path.join(job_dir, "media_compact.mp3")
            proc_cmp = subprocess.run(
                [ffmpeg_bin, "-y", "-i", best_file, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "48k", compact_path],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=180,
            )
            if proc_cmp.returncode == 0 and os.path.isfile(compact_path) and os.path.getsize(compact_path) > 0:
                if os.path.abspath(best_file) != os.path.abspath(compact_path):
                    try:
                        os.remove(best_file)
                    except OSError:
                        pass
                best_file = compact_path
                size = os.path.getsize(best_file)
    if size > effective_max_bytes:
        if effective_max_bytes < MAX_MEDIA_BYTES:
            raise RuntimeError(f"AUDIO_TOO_LONG: 音频体积 ({size // (1024 * 1024)} MB) 超过 {max_size_mb} MB 上限，已跳过转录")
        raise RuntimeError(f"MEDIA_SIZE_INVALID: 媒体大小异常或超过 {MAX_MEDIA_BYTES // (1024 * 1024)} MB 上限")
    mime = _probe_audio_stream(best_file, effective_max_dur)
    return best_file, mime, size


def _is_direct_video_url(url: str) -> bool:
    try:
        parsed = urllib.parse.urlparse(normalize_media_url(url))
        if parsed.scheme != "https":
            return False
        host = (parsed.hostname or "").lower()
        if not host or host in ("localhost", "127.0.0.1", "::1") or host.endswith(".local"):
            return False
        if re.match(r"^(?:10\\.|192\\.168\\.|172\\.(?:1[6-9]|2\\d|3[01])\\.|127\\.|169\\.254\\.|0\\.)", host):
            return False
        return bool(re.search(r"\\.(mp4|webm|mov|m4v|mkv)(\\?|#|$)", parsed.path, flags=re.I))
    except Exception:
        return False


def _is_explicit_fb_video_url(url: str) -> bool:
    low = (url or "").lower()
    return bool(
        re.search(r"(?:fb\\.watch/|facebook\\.com/(?:reel|reels|videos?|watch)(?:[/?#]|$)|/videos?/|/reel/|/reels/)", low)
    )


def _is_fb_url(url: str) -> bool:
    try:
        host = (urllib.parse.urlparse(normalize_media_url(url)).hostname or "").lower()
        return host == "facebook.com" or host.endswith(".facebook.com") or host == "fb.watch"
    except Exception:
        return False


def _strip_ytdlp_boilerplate(text: str) -> str:
    cleaned = re.sub(
        r"\\(?\\s*(?:if\\s+(?:the|this)\\s+video\\s+is\\s+)?accessible\\s+in\\s+browser\\s+without\\s+being\\s+logged-?in[\\s\\S]*$",
        "",
        text or "",
        flags=re.I,
    )
    cleaned = re.sub(
        r"please\\s+report\\s+this\\s+issue\\s+on\\s+https?://github\\.com/yt-dlp/yt-dlp/issues[\\s\\S]*$",
        "",
        cleaned,
        flags=re.I,
    )
    return cleaned.strip()


def _classify_ytdlp_error(url: str, combined: str) -> tuple[str, str]:
    core = _strip_ytdlp_boilerplate(combined)
    low = core.lower()
    # 0. Temporary Facebook / CDN rate-limit or throttle (must be distinguished from private video)
    if any(
        k in low
        for k in (
            "http error 429",
            "429 too many requests",
            "too many requests",
            "rate limit",
            "rate-limit",
            "temporarily blocked",
            "going too fast",
            "try again later",
        )
    ):
        return "rate_limited", (core or combined)[-220:]
    # 0.5. Permanent dead link / 404 / 410 / deleted signals
    if any(
        k in low
        for k in (
            "http error 404",
            "404 not found",
            "http error 410",
            "410 gone",
            "video unavailable",
            "this video isn't available",
            "this video is unavailable",
            "has been removed",
            "this content isn't available",
            "post does not exist",
            "page isn't available",
        )
    ):
        return "dead_link", (core or combined)[-220:]
    # 1. Explicit non-video / photo post signals
    if any(
        k in low
        for k in (
            "no video in this post",
            "no video formats found",
            "there is no video",
            "photo post",
            "unsupported url",
            "doesn't contain a video",
            "does not contain a video",
            "doesn't have a video",
            "unable to extract video",
        )
    ):
        return "non_video", "非视频或图文贴"
    # 2. Generic Facebook post URLs (/posts/, /permalink.php, /story.php) failing with Cannot parse data
    #    are typically photo/text posts without video_data JSON — skip cleanly instead of failing!
    if (
        _is_fb_url(url)
        and not _is_explicit_fb_video_url(url)
        and ("cannot parse data" in low or "unable to extract" in low)
    ):
        return "non_video", "非视频或图文贴（未检测到视频流）"
    # 3. Genuine login / private / checkpoint / captcha gates (never triggered by boilerplate)
    if any(
        k in low
        for k in (
            "registered users",
            "must log in",
            "login required",
            "login_required",
            "log in to continue",
            "sign in to confirm",
            "sign in to view",
            "checkpoint",
            "captcha",
            "private video",
            "this video is private",
            "members-only",
            "requires authentication",
            "cookies-from-browser",
            "use --cookies",
            "403 forbidden",
        )
    ):
        return "access_failed", (core or combined)[-220:]
    return "unknown", (core or combined)[-260:]


def _probe_video_info(ytdlp_base_cmd: list[str], url: str, extra_args: list[str]) -> dict:
    probe_cmd = [*ytdlp_base_cmd, "--no-update", "--no-playlist", "--dump-single-json", "--no-download", "--socket-timeout", "20", *extra_args, url]
    proc = subprocess.run(probe_cmd, check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=45)
    combined = ((proc.stdout or "") + "\\n" + (proc.stderr or "")).strip()
    if proc.returncode != 0:
        kind, detail = _classify_ytdlp_error(url, combined)
        if kind == "non_video":
            return {"media_kind": "non_video", "reason": detail}
        if kind == "access_failed":
            raise RuntimeError(f"VIDEO_ACCESS_FAILED: 链接需要登录或验证 ({detail})")
        return {"media_kind": "unknown", "reason": detail}
    lines = [ln for ln in (proc.stdout or "").strip().splitlines() if ln.strip()]
    if not lines:
        return {"media_kind": "unknown", "reason": ""}
    try:
        info = json.loads(lines[-1])
    except Exception:
        return {"media_kind": "unknown", "reason": ""}
    if bool(info.get("is_live")):
        return {"media_kind": "non_video", "reason": "LIVE_STREAM_SKIPPED"}
    formats = info.get("formats") or []
    has_video_fmt = any(
        isinstance(f, dict) and str(f.get("vcodec") or "").lower() not in ("", "none")
        for f in formats
    ) or str(info.get("vcodec") or "").lower() not in ("", "none")
    if formats and not has_video_fmt:
        return {"media_kind": "non_video", "reason": "未检测到视频流"}
    return {
        "media_kind": "video",
        "duration": float(info.get("duration") or 0.0),
    }
`;

const COLAB_UPLOAD_HELPER_PY = `def upload_file_resumable(file_path: str, mime_type: str, upload_url: str, allow_bench_hosts: bool = False) -> dict:
    if not is_allowed_upload_url(upload_url, allow_bench_hosts=allow_bench_hosts):
        raise ValueError("UPLOAD_BLOCKED_HOST: Blocked non-Google upload_url")
    size = os.path.getsize(file_path)
    with open(file_path, "rb") as fp:
        data = fp.read()
    req = urllib.request.Request(
        upload_url,
        data=data,
        method="POST",
        headers={
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Content-Type": mime_type,
            "X-Goog-Upload-Command": "upload, finalize",
            "X-Goog-Upload-Offset": "0",
            "Content-Length": str(len(data)),
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=180) as resp:
            return {"http_status": resp.status, "bytes": size}
    except urllib.error.HTTPError as http_err:
        detail = ""
        try:
            detail = http_err.read().decode("utf-8", errors="replace")[:300]
        except Exception:
            pass
        raise RuntimeError(f"UPLOAD_HTTP_{http_err.code}: {detail or http_err.reason}")`;

export const COLAB_MEDIA_DOWNLOAD_WORKER_PY = `${COLAB_DOWNLOAD_CORE_PY}\n\n${COLAB_FRAMES_WORKER_PY}\n\n\n${COLAB_UPLOAD_HELPER_PY}`;
