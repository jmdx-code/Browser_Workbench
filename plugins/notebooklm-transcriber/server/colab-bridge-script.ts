export const COLAB_BRIDGE_PY = `_executor = concurrent.futures.ThreadPoolExecutor(max_workers=MAX_WORKERS, thread_name_prefix="nlm_a")
_jobs_lock = threading.RLock()
_jobs: dict[str, dict] = {}
_prepared_lock = threading.RLock()
_prepared_tasks: dict[str, dict] = {}
_shutdown_requested = False
_unassign_error = ""


def _json_reply(obj: dict):
    try:
        from IPython.display import JSON
        return JSON(obj)
    except Exception:
        return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def _assert_token(token: str) -> None:
    if BRIDGE_TOKEN and not secrets.compare_digest(str(token or "").strip(), BRIDGE_TOKEN):
        raise PermissionError("UNAUTHORIZED_BRIDGE_TOKEN")


def _classify_error(exc: Exception) -> str:
    msg = str(exc)
    for prefix in (
        "UNAUTHORIZED_BRIDGE_TOKEN",
        "UNSUPPORTED_MEDIA_HOST",
        "DRIVE_AUTH_OR_CONFIRM",
        "AUDIO_TOO_LONG",
        "NO_AUDIO_STREAM",
        "YT_DLP_FAILED",
        "YT_DLP_EMPTY_OUTPUT",
        "YT_DLP_TIMEOUT",
        "YT_DLP_RESOLVE_TIMEOUT",
        "YT_DLP_IDLE_TIMEOUT",
        "FB_RATE_LIMITED",
        "DEAD_LINK",
        "NO_AUDIO_TRACK",
        "DIRECT_HINT_FAILED",
        "YTDLP_INSTALL_FAILED",
        "MEDIA_SIZE_INVALID",
        "UPLOAD_BLOCKED_HOST",
        "UPLOAD_HTTP_",
        "VIDEO_ACCESS_FAILED",
        "VIDEO_TOO_LONG",
        "FFMPEG_MISSING",
        "FFMPEG_EXTRACT_FAILED",
        "NO_READABLE_FRAMES",
        "DURATION_UNKNOWN",
        "PREPARED_TASK_NOT_FOUND",
        "JOB_NOT_FOUND",
        "UNKNOWN_OP",
        "UNKNOWN_ACTION",
    ):
        if prefix in msg:
            return prefix.rstrip("_")
    return "COLAB_ACTION_ERROR"


def _prune_prepared_tasks(max_age_seconds: float = 600.0) -> None:
    now = time.time()
    stale = []
    with _prepared_lock:
        for tid, entry in list(_prepared_tasks.items()):
            created_at = float(entry.get("created_at") or 0.0)
            if now - created_at > max_age_seconds:
                stale.append(_prepared_tasks.pop(tid))
    for entry in stale:
        fpath = entry.get("file_path")
        if fpath:
            shutil.rmtree(os.path.dirname(fpath), ignore_errors=True)


def _prune_finished_jobs(max_age_seconds: float = 1800.0) -> None:
    now = time.time()
    with _jobs_lock:
        for jid, job in list(_jobs.items()):
            if job.get("status") in ("done", "error"):
                created_at = float(job.get("created_at") or 0.0)
                if now - created_at > max_age_seconds:
                    _jobs.pop(jid, None)


def _run_job(job_id: str, action: str, payload: dict) -> None:
    t0 = time.monotonic()
    with _jobs_lock:
        _jobs[job_id]["status"] = "running"
        _jobs[job_id]["started_at"] = time.time()
    file_path = ""
    cleanup_dir = False
    try:
        if action == "echo_sleep":
            ms = int(payload.get("sleepMs") or 0)
            if ms > 0:
                time.sleep(min(ms / 1000.0, 30.0))
            res = {"ok": True, "tag": payload.get("tag", ""), "thread": threading.current_thread().name}
        elif action == "prepare_download":
            _prune_prepared_tasks()
            media_url = str(payload.get("mediaUrl") or "")
            file_path, mime, size = download_media_file(
                media_url,
                str(payload.get("transcodeMode") or "audio-only"),
                max_duration_sec=int(payload.get("maxDurationSec") or 0),
                max_bytes=int(payload.get("maxBytes") or 0),
                media_hint_url=str(payload.get("mediaHintUrl") or ""),
            )
            video_id = _extract_video_id(media_url)
            task_id = secrets.token_urlsafe(12)
            with _prepared_lock:
                _prepared_tasks[task_id] = {
                    "file_path": file_path,
                    "mime": mime,
                    "size": size,
                    "file_name": os.path.basename(file_path),
                    "created_at": time.time(),
                }
            res = {
                "ok": True,
                "task_id": task_id,
                "file_name": os.path.basename(file_path),
                "mime_type": mime,
                "size": size,
                **({"video_id": video_id} if video_id else {}),
            }
        elif action == "upload_prepared":
            task_id = str(payload.get("taskId") or "").strip()
            with _prepared_lock:
                entry = _prepared_tasks.pop(task_id, None)
            if not entry:
                raise RuntimeError("PREPARED_TASK_NOT_FOUND")
            file_path = entry["file_path"]
            cleanup_dir = True
            up = upload_file_resumable(
                file_path,
                entry["mime"],
                str(payload.get("uploadUrl") or ""),
                allow_bench_hosts=bool(payload.get("allowBenchHosts")),
            )
            res = {"ok": True, "mime": entry["mime"], **up}
        elif action == "fetch_and_upload":
            cleanup_dir = True
            file_path, mime, _size = download_media_file(
                str(payload.get("mediaUrl") or ""),
                str(payload.get("transcodeMode") or "audio-only"),
                max_duration_sec=int(payload.get("maxDurationSec") or 0),
                max_bytes=int(payload.get("maxBytes") or 0),
                media_hint_url=str(payload.get("mediaHintUrl") or ""),
            )
            up = upload_file_resumable(
                file_path,
                mime,
                str(payload.get("uploadUrl") or ""),
                allow_bench_hosts=bool(payload.get("allowBenchHosts")),
            )
            res = {"ok": True, "mime": mime, **up}
        elif action == "extract_video_frames":
            res = extract_video_frames_job(payload)
        else:
            raise ValueError(f"UNKNOWN_ACTION: {action}")

        with _jobs_lock:
            _jobs[job_id]["status"] = "done"
            _jobs[job_id]["result"] = res
            _jobs[job_id]["duration_ms"] = round((time.monotonic() - t0) * 1000.0, 2)
    except Exception as exc:
        with _jobs_lock:
            _jobs[job_id]["status"] = "error"
            _jobs[job_id]["code"] = _classify_error(exc)
            _jobs[job_id]["error"] = str(exc)
            _jobs[job_id]["duration_ms"] = round((time.monotonic() - t0) * 1000.0, 2)
    finally:
        if cleanup_dir and file_path:
            shutil.rmtree(os.path.dirname(file_path), ignore_errors=True)


def _unassign_runtime() -> None:
    global _unassign_error
    try:
        _executor.shutdown(wait=False, cancel_futures=True)
    except Exception:
        pass
    try:
        addr = os.environ.get("TBE_RUNTIME_ADDR")
        if addr:
            req = urllib.request.Request(f"http://{addr}/unassign", data=b"", method="POST")
            with urllib.request.urlopen(req, timeout=5):
                pass
    except Exception as exc:
        _unassign_error = f"{type(exc).__name__}: {exc}"
    try:
        from google.colab import runtime
        runtime.unassign()
    except Exception as exc:
        if not _unassign_error:
            _unassign_error = f"{type(exc).__name__}: {exc}"


def nlm_rpc(token: str = "", op: str = "", payload_json: str = "{}"):
    global _shutdown_requested
    try:
        _assert_token(token)
        payload = json.loads(payload_json or "{}")
        if not isinstance(payload, dict):
            payload = {}
        op_name = str(op or "").strip()

        if op_name == "health":
            with _jobs_lock:
                active_jobs = sum(1 for j in _jobs.values() if j.get("status") in ("pending", "running"))
            return _json_reply({
                "ok": True,
                "protocol": "colab-callback-v1",
                "script_version": COLAB_SCRIPT_VERSION,
                "session_id": SESSION_ID,
                "ytdlp_ready": bool(_ytdlp_ready_event.is_set() and not _ytdlp_error),
                "ytdlp_error": _ytdlp_error,
                "ffmpeg": bool(shutil.which("ffmpeg")),
                "active_jobs": active_jobs,
                "supported_actions": [
                    "prepare_download",
                    "upload_prepared",
                    "fetch_and_upload",
                    "extract_video_frames",
                ],
                "supported_features": [
                    "single_pass_ytdlp",
                    "compact_portrait_frames",
                    "idle_stall_guard",
                ],
                "uptime_s": round(time.monotonic() - _boot_started_monotonic, 3),
                "ts": time.time(),
            })

        if op_name == "submit":
            _prune_finished_jobs()
            action = str(payload.get("action") or "").strip()
            job_payload = payload.get("payload")
            if not isinstance(job_payload, dict):
                job_payload = {}
            job_id = secrets.token_urlsafe(10)
            with _jobs_lock:
                _jobs[job_id] = {
                    "job_id": job_id,
                    "action": action,
                    "status": "pending",
                    "created_at": time.time(),
                }
            _executor.submit(_run_job, job_id, action, job_payload)
            return _json_reply({"ok": True, "job_id": job_id, "status": "pending"})

        if op_name == "poll":
            job_id = str(payload.get("jobId") or payload.get("job_id") or "").strip()
            with _jobs_lock:
                job = _jobs.get(job_id)
                if not job:
                    return _json_reply({"ok": False, "code": "JOB_NOT_FOUND", "error": "job_id not found"})
                snap = dict(job)
            return _json_reply({"ok": True, **snap})

        if op_name == "discard_prepared":
            task_id = str(payload.get("taskId") or payload.get("task_id") or "").strip()
            with _prepared_lock:
                entry = _prepared_tasks.pop(task_id, None)
            if entry and entry.get("file_path"):
                shutil.rmtree(os.path.dirname(entry["file_path"]), ignore_errors=True)
            return _json_reply({"ok": True, "discarded": bool(entry)})

        if op_name == "shutdown":
            if not _shutdown_requested:
                _shutdown_requested = True
                timer = threading.Timer(0.15, _unassign_runtime)
                timer.daemon = True
                timer.start()
            return _json_reply({"ok": True, "accepted": True})

        raise ValueError(f"UNKNOWN_OP: {op_name}")
    except Exception as exc:
        return _json_reply({"ok": False, "code": _classify_error(exc), "error": str(exc)})


def _emit_fatal(error_text: str) -> None:
    err_str = str(error_text or "COLAB_UNKNOWN_ERROR")[:500]
    payload = {
        "sessionId": SESSION_ID,
        "error": err_str,
        "status": "fatal",
    }
    print("NLM_BRIDGE:fatal " + json.dumps(payload, ensure_ascii=False, separators=(",", ":")), flush=True)
    try:
        from IPython.display import Javascript, display
        msg = json.dumps({
            "channel": "nlm-colab-rpc",
            "type": "fatal",
            "sessionId": SESSION_ID,
            "bridgeToken": BRIDGE_TOKEN,
            "error": err_str,
        }, ensure_ascii=True, separators=(",", ":"))
        display(Javascript(
            f"try{{var _t=(window.location.ancestorOrigins&&window.location.ancestorOrigins[0])||'https://colab.research.google.com';"
            f"window.parent&&window.parent.postMessage({msg},_t);"
            f"if(window.top&&window.top!==window.parent)window.top.postMessage({msg},_t);}}catch(e){{}}"
        ))
    except Exception:
        pass


def main() -> None:
    from google.colab import output
    from IPython.display import HTML, display

    _start_ytdlp_init_once()
    output.register_callback("nlm_rpc", nlm_rpc)

    bridge_html = f"""
<div id="nlm-colab-rpc-status" style="font:12px monospace;padding:6px;border:1px solid #444;border-radius:4px;">
  NotebookLM Colab Callback Bridge Ready (session={SESSION_ID})
</div>
<script>
(() => {{
  const SESSION_ID = {json.dumps(SESSION_ID)};
  const BRIDGE_TOKEN = {json.dumps(BRIDGE_TOKEN)};
  const CHANNEL = "nlm-colab-rpc";

  function postToHost(msg) {{
    const targetOrigin = (window.location.ancestorOrigins && window.location.ancestorOrigins[0]) || "https://colab.research.google.com";
    try {{
      if (window.parent) window.parent.postMessage(msg, targetOrigin);
    }} catch (e) {{
      try {{ if (window.parent) window.parent.postMessage(msg, "*"); }} catch (_) {{}}
    }}
    try {{
      if (window.top && window.top !== window.parent) window.top.postMessage(msg, targetOrigin);
    }} catch (_) {{}}
  }}

  function parseInvokeResponse(res) {{
    if (!res || !res.data) return {{ ok: false, error: "EMPTY_INVOKE_RESULT" }};
    if (res.data["application/json"] !== undefined) {{
      return res.data["application/json"];
    }}
    const txt = res.data["text/plain"];
    if (typeof txt === "string") {{
      const trimmed = txt.trim().replace(/^'+|'+$/g, "");
      try {{ return JSON.parse(trimmed); }} catch (_) {{ return {{ ok: true, raw: txt }}; }}
    }}
    return {{ ok: true, data: res.data }};
  }}

  window.addEventListener("message", async (ev) => {{
    const d = ev.data;
    if (!d || d.channel !== CHANNEL || d.type !== "rpc") return;
    if (d.sessionId !== SESSION_ID || d.bridgeToken !== BRIDGE_TOKEN) return;
    const replyTarget = (ev.origin && ev.origin !== "null") ? ev.origin : "*";
    const t0 = performance.now();
    try {{
      const invokeFn = window.google && window.google.colab && window.google.colab.kernel && window.google.colab.kernel.invokeFunction;
      if (typeof invokeFn !== "function") {{
        throw new Error("COLAB_KERNEL_INVOKE_MISSING");
      }}
      const res = await invokeFn(d.fnName, Array.isArray(d.args) ? d.args : [], {{}});
      const parsed = parseInvokeResponse(res);
      ev.source && ev.source.postMessage({{
        channel: CHANNEL,
        type: "rpc_result",
        requestId: d.requestId,
        sessionId: SESSION_ID,
        bridgeToken: BRIDGE_TOKEN,
        ok: true,
        result: parsed,
        iframeElapsedMs: Math.round((performance.now() - t0) * 100) / 100
      }}, replyTarget);
    }} catch (err) {{
      ev.source && ev.source.postMessage({{
        channel: CHANNEL,
        type: "rpc_result",
        requestId: d.requestId,
        sessionId: SESSION_ID,
        bridgeToken: BRIDGE_TOKEN,
        ok: false,
        error: err && err.message ? err.message : String(err),
        iframeElapsedMs: Math.round((performance.now() - t0) * 100) / 100
      }}, replyTarget);
    }}
  }});

  const hasInvoke = !!(window.google && window.google.colab && window.google.colab.kernel && window.google.colab.kernel.invokeFunction);
  const readyPayload = {{
    channel: CHANNEL,
    type: "ready",
    sessionId: SESSION_ID,
    bridgeToken: BRIDGE_TOKEN,
    frameOrigin: window.location.origin,
    hasKernelInvoke: hasInvoke,
    readyAtMs: Date.now()
  }};
  postToHost(readyPayload);
}})();
</script>
"""
    display(HTML(bridge_html))
    print("NLM_BRIDGE:ready " + json.dumps({
        "sessionId": SESSION_ID,
        "tunnelType": "native-callback",
        "bootMs": round((time.monotonic() - _boot_started_monotonic) * 1000.0, 2),
    }, separators=(",", ":")), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        _emit_fatal(str(exc))
        raise
`;
