export const COLAB_FRAMES_WORKER_PY = `def _norm_rgb_hist(img, bins: int = 16) -> list[float]:
    raw_hist = img.histogram()
    w, h = img.size
    total_px = float(max(1, w * h))
    step = 256 // bins
    out = []
    for ch in range(3):
        base = ch * 256
        for b in range(bins):
            out.append(sum(raw_hist[base + b * step: base + (b + 1) * step]) / total_px)
    return out


def _compute_sharpness(gray_img) -> float:
    from PIL import ImageStat
    try:
        import cv2  # type: ignore
        import numpy as np  # type: ignore
        arr = np.asarray(gray_img, dtype=np.float32)
        return float(cv2.Laplacian(arr, cv2.CV_32F).var())
    except Exception:
        try:
            import numpy as np  # type: ignore
            arr = np.asarray(gray_img, dtype=np.float32)
            lap = (
                arr[:-2, 1:-1] + arr[2:, 1:-1] + arr[1:-1, :-2] + arr[1:-1, 2:]
                - 4.0 * arr[1:-1, 1:-1]
            )
            return float(lap.var())
        except Exception:
            return float(ImageStat.Stat(gray_img).stddev[0] ** 2)


def _compute_frame_metrics(img_path: str) -> dict:
    from PIL import Image, ImageFilter, ImageStat
    with Image.open(img_path) as im:
        rgb = im.convert("RGB")
        w, h = rgb.size
        # Upper content band (8%..54%) stays completely above Burmese/Reels subtitle overlays (55%..85%)
        u_top = int(h * 0.08)
        u_bot = max(u_top + 12, int(h * 0.54))
        upper = rgb.crop((0, u_top, w, u_bot))

        # Wider band (8%..86%) for global color tone checks
        f_bot = max(u_bot + 4, int(h * 0.86))
        full = rgb.crop((0, u_top, w, f_bot))

        # Slightly smoothed upper crop suppresses camera sway, facial talking, and hand micro-motion
        upper_smooth = upper.filter(ImageFilter.BoxBlur(2))
        upper_rgb_small = upper_smooth.resize((20, 12))
        gray_dhash = upper_smooth.convert("L").resize((9, 8))
        # Sharpness strictly on upper crop so crisp subtitle edges never bias toward blurry subjects
        gray_sharp = upper.convert("L").resize((160, 120))

        stat = ImageStat.Stat(rgb)
        lum = sum(stat.mean) / 3.0
        std = sum(stat.stddev) / 3.0

        # 64-bit dHash on smoothed upper band
        px = list(gray_dhash.getdata())
        dhash = 0
        for r in range(8):
            row_off = r * 9
            for c in range(8):
                if px[row_off + c] > px[row_off + c + 1]:
                    dhash |= 1 << (r * 8 + c)

        upper_hist = _norm_rgb_hist(upper.resize((48, 36)), bins=16)
        full_hist = _norm_rgb_hist(full.resize((48, 48)), bins=16)

        # 2x2 spatial quadrant histograms (8%..60%) to detect layout shifts with similar color palette
        q_bot = max(u_bot + 2, int(h * 0.60))
        q_crop = rgb.crop((0, u_top, w, q_bot)).resize((48, 36))
        grid_hist: list[float] = []
        for gy in (0, 18):
            for gx in (0, 24):
                grid_hist.extend(_norm_rgb_hist(q_crop.crop((gx, gy, gx + 24, gy + 18)), bins=8))

        return {
            "lum": lum,
            "std": std,
            "sharpness": _compute_sharpness(gray_sharp),
            "dhash": dhash,
            "upper_hist": upper_hist,
            "full_hist": full_hist,
            "grid_hist": grid_hist,
            "upper_rgb": list(upper_rgb_small.getdata()),
        }


def _dhash_dist(a: int, b: int) -> int:
    return bin(a ^ b).count("1")


def _rgb_diff(a_rgb: list, b_rgb: list) -> float:
    n = min(len(a_rgb), len(b_rgb))
    if n == 0:
        return 0.0
    total = 0.0
    for i in range(n):
        pa = a_rgb[i]
        pb = b_rgb[i]
        total += abs(pa[0] - pb[0]) + abs(pa[1] - pb[1]) + abs(pa[2] - pb[2])
    return total / float(n * 3)


def _hist_l1_dist(ha: list, hb: list) -> float:
    # Each RGB channel histogram sums to 1.0, so per-channel L1 max is 2.0
    n_ch = max(1, len(ha) // 16)
    return sum(abs(x - y) for x, y in zip(ha, hb)) / float(n_ch)


def _grid_hist_dist(ga: list, gb: list) -> float:
    # 4 quadrants x 3 channels x 8 bins = 96 floats (12 channel-hists)
    return sum(abs(x - y) for x, y in zip(ga, gb)) / 12.0


def _scene_metrics(fa: dict, fb: dict) -> tuple[float, float, float, float, int]:
    uh = _hist_l1_dist(fa["upper_hist"], fb["upper_hist"])
    fh = _hist_l1_dist(fa["full_hist"], fb["full_hist"])
    gh = _grid_hist_dist(fa["grid_hist"], fb["grid_hist"])
    rd = _rgb_diff(fa["upper_rgb"], fb["upper_rgb"])
    hd = _dhash_dist(fa["dhash"], fb["dhash"])
    return uh, fh, gh, rd, hd


def _scene_score(fa: dict, fb: dict) -> float:
    uh, fh, gh, rd, _hd = _scene_metrics(fa, fb)
    return 0.42 * uh + 0.18 * fh + 0.28 * gh + 0.12 * min(1.0, rd / 64.0)


def _frames_similar(fa: dict, fb: dict) -> bool:
    uh, fh, gh, rd, hd = _scene_metrics(fa, fb)
    score = 0.42 * uh + 0.18 * fh + 0.28 * gh + 0.12 * min(1.0, rd / 64.0)
    if score < 0.34:
        return True
    if uh < 0.28 and gh < 0.36:
        return True
    if hd <= 8 and rd <= 18.0 and uh < 0.40:
        return True
    return False


def _is_scene_cut(fa: dict, fb: dict) -> bool:
    uh, fh, gh, rd, _hd = _scene_metrics(fa, fb)
    score = 0.42 * uh + 0.18 * fh + 0.28 * gh + 0.12 * min(1.0, rd / 64.0)
    if score >= 0.44:
        return True
    if uh >= 0.50 and gh >= 0.48:
        return True
    if rd >= 34.0 and fh >= 0.34:
        return True
    return False


def _format_ms_short(ms: int) -> str:
    total_sec = max(0, int(round(ms / 1000.0)))
    hours = total_sec // 3600
    mins = (total_sec % 3600) // 60
    secs = total_sec % 60
    if hours > 0:
        return f"{hours}:{mins:02d}:{secs:02d}"
    return f"{mins:02d}:{secs:02d}"


def _format_ms_badge(idx_one_based: int, ms: int) -> str:
    return f"#{idx_one_based} {_format_ms_short(ms)}"


def _format_dur_compact(ms: int) -> str:
    total_sec = max(1, int(round(ms / 1000.0)))
    if total_sec < 60:
        return f"{total_sec}s"
    mins = total_sec // 60
    secs = total_sec % 60
    if mins < 60:
        return f"{mins}m{secs:02d}s" if secs > 0 else f"{mins}m"
    hours = mins // 60
    rem_m = mins % 60
    return f"{hours}h{rem_m:02d}m"


def _attach_frame_time_stats(
    chosen: list[dict],
    samples: list[dict],
    rate: float,
    duration_ms: int,
) -> list[dict]:
    if not chosen:
        return chosen
    safe_dur = max(0, int(duration_ms))
    if len(chosen) == 1:
        item = dict(chosen[0])
        item["start_ms"] = 0
        item["end_ms"] = safe_dur
        item["dur_ms"] = safe_dur
        item["share_pct"] = 100
        item["is_intercut"] = False
        return [item]

    k = len(chosen)
    buckets: list[list[int]] = [[] for _ in range(k)]
    for s in samples:
        s_idx = int(s["idx"])
        best_j = min(
            range(k),
            key=lambda j: (_scene_score(s, chosen[j]), abs(s_idx - int(chosen[j]["idx"]))),
        )
        buckets[best_j].append(s_idx)

    for j in range(k):
        if not buckets[j]:
            buckets[j].append(int(chosen[j]["idx"]))
        buckets[j].sort()

    total_n = max(1, sum(len(b) for b in buckets))
    pcts = [max(1, int(round(len(b) * 100.0 / float(total_n)))) for b in buckets]
    diff = 100 - sum(pcts)
    if diff != 0:
        max_j = max(range(k), key=lambda j: (len(buckets[j]), pcts[j]))
        pcts[max_j] = max(1, pcts[max_j] + diff)

    out: list[dict] = []
    for j, c in enumerate(chosen):
        idxs = buckets[j]
        runs: list[list[int]] = [[idxs[0]]]
        for idx_val in idxs[1:]:
            if idx_val - runs[-1][-1] <= 2:
                runs[-1].append(idx_val)
            else:
                runs.append([idx_val])
        dominant_run = max(runs, key=len)
        non_trivial_runs = [r for r in runs if len(r) >= 2]
        is_intercut = len(non_trivial_runs) >= 2 and (len(dominant_run) / float(max(1, len(idxs)))) < 0.80
        dur_ms = int(round(safe_dur * len(idxs) / float(total_n))) if safe_dur > 0 else 0
        start_ms = max(0, min(safe_dur, int(round(dominant_run[0] * 1000.0 / max(1e-6, rate)))))
        end_ms = max(start_ms, min(safe_dur, int(round((dominant_run[-1] + 1) * 1000.0 / max(1e-6, rate)))))
        if end_ms == start_ms and safe_dur > 0:
            end_ms = min(safe_dur, start_ms + 1000)
        item = dict(c)
        item["start_ms"] = start_ms
        item["end_ms"] = end_ms
        item["dur_ms"] = dur_ms
        item["share_pct"] = pcts[j]
        item["is_intercut"] = is_intercut
        out.append(item)
    return out


def _load_badge_font(size: int = 16):
    from PIL import ImageFont
    try:
        return ImageFont.load_default(size=size)
    except Exception:
        return ImageFont.load_default()


def _build_collage_data_url(
    chosen: list[dict],
    tile_side: int = 384,
    jpeg_quality: int = 82,
    duration_ms: int = 0,
) -> tuple[str, int, int, int]:
    import base64
    import io
    import math
    from PIL import Image, ImageDraw, ImageOps

    # Orientation-aware tile box avoids wasting area on huge dark sidebars for 9:16 portrait Reels
    ar = 1.0
    try:
        with Image.open(chosen[0]["path"]) as probe_im:
            pw, ph = probe_im.size
            if pw > 0 and ph > 0:
                ar = pw / float(ph)
    except Exception:
        ar = 1.0

    # For 10..12 portrait frames, 4x3 keeps aspect ratio balanced (960x1278) with <=2 blank tiles
    max_cols = 4 if (ar < 0.8 and len(chosen) >= 10) else 3
    cols = min(max_cols, max(1, len(chosen)))
    rows = int(math.ceil(len(chosen) / float(cols)))
    max_bytes = 2_500_000
    base_side = max(200, min(512, int(tile_side)))
    side_candidates = [s for s in (base_side, 360, 320, 256, 200) if s <= base_side] or [320, 256, 200]
    seen_sides: list[int] = []
    for s in side_candidates:
        if s not in seen_sides:
            seen_sides.append(s)

    q_candidates = [max(50, min(92, int(jpeg_quality))), 74, 62]
    seen_qs: list[int] = []
    for q in q_candidates:
        if q not in seen_qs:
            seen_qs.append(q)

    header_h = 26 if duration_ms > 0 else 0
    header_text = (
        f"{len(chosen)} {'frame' if len(chosen) == 1 else 'frames'}  |  Total {_format_ms_short(duration_ms)}"
        if duration_ms > 0
        else ""
    )

    for side in seen_sides:
        if ar < 0.8:
            tw_tile = max(160, int(round(side * 0.625)))
            th_tile = max(240, int(round(side * 1.11)))
        elif ar > 1.25:
            tw_tile = max(240, int(round(side * 1.25)))
            th_tile = max(140, int(round(side * 0.703)))
        else:
            tw_tile = side
            th_tile = side

        multi_tile = len(chosen) > 1
        gap = 6 if multi_tile else 0
        outer_pad = 4 if multi_tile else 0
        tile_bar_h = 20
        cell_h = tile_bar_h + th_tile
        sheet_w = outer_pad * 2 + cols * tw_tile + max(0, cols - 1) * gap
        sheet_h = header_h + outer_pad * 2 + rows * cell_h + max(0, rows - 1) * gap
        sheet = Image.new("RGB", (sheet_w, sheet_h), "#0b0d11" if multi_tile else "#181c22")
        draw = ImageDraw.Draw(sheet)
        bar_font = _load_badge_font(12 if tw_tile >= 190 else 11)
        max_pct = max((int(it.get("share_pct") or 0) for it in chosen), default=0)
        if header_h > 0:
            header_font = _load_badge_font(14)
            draw.rectangle([0, 0, sheet_w, header_h - 1], fill="#111113")
            draw.line([0, header_h - 1, sheet_w, header_h - 1], fill="#2c313a", width=1)
            hb = draw.textbbox((0, 0), header_text, font=header_font)
            ht = max(12, hb[3] - hb[1])
            hy = max(2, (header_h - ht) // 2 - hb[1])
            draw.text((10, hy), header_text, fill="#E4E4E7", font=header_font)
        for i, item in enumerate(chosen):
            x0 = outer_pad + (i % cols) * (tw_tile + gap)
            y_bar = header_h + outer_pad + (i // cols) * (cell_h + gap)
            y_img = y_bar + tile_bar_h
            draw.rectangle([x0, y_bar, x0 + tw_tile - 1, y_img - 1], fill="#111318")
            draw.line([x0, y_img - 1, x0 + tw_tile - 1, y_img - 1], fill="#272b34", width=1)
            with Image.open(item["path"]) as im:
                tile = ImageOps.pad(im.convert("RGB"), (tw_tile, th_tile), color="#181c22")
                sheet.paste(tile, (x0, y_img))
            if multi_tile:
                draw.rectangle(
                    [x0 - 1, y_bar - 1, x0 + tw_tile, y_img + th_tile],
                    outline="#3f4552",
                    width=1,
                )
            pct = int(item.get("share_pct") or 0)
            is_dominant = multi_tile and pct > 0 and (pct >= 50 or (pct == max_pct and pct >= 35))
            is_minor = multi_tile and 0 < pct < 15
            if item.get("is_intercut") and int(item.get("dur_ms") or 0) > 0:
                left_label = f"#{i + 1} ~{_format_dur_compact(int(item['dur_ms']))}"
            elif "start_ms" in item and "end_ms" in item:
                left_label = f"#{i + 1} {_format_ms_short(int(item['start_ms']))}-{_format_ms_short(int(item['end_ms']))}"
            else:
                left_label = _format_ms_badge(i + 1, int(item["ms"]))
            pct_label = f"({pct}%)" if pct > 0 else ""
            left_color = "#F4F4F5" if is_dominant else ("#A1A1AA" if is_minor else "#E4E4E7")
            pct_color = "#FDE047" if is_dominant else ("#94A3B8" if is_minor else "#CBD5E1")
            lb = draw.textbbox((0, 0), left_label, font=bar_font)
            lh = max(10, lb[3] - lb[1])
            ly = y_bar + max(1, (tile_bar_h - 1 - lh) // 2 - lb[1])
            draw.text((x0 + 6, ly), left_label, fill=left_color, font=bar_font)
            if pct_label:
                pb = draw.textbbox((0, 0), pct_label, font=bar_font)
                pw_txt = max(24, pb[2] - pb[0])
                ph_txt = max(10, pb[3] - pb[1])
                py = y_bar + max(1, (tile_bar_h - 1 - ph_txt) // 2 - pb[1])
                draw.text((x0 + tw_tile - 6 - pw_txt, py), pct_label, fill=pct_color, font=bar_font)
        for q in seen_qs:
            buf = io.BytesIO()
            sheet.save(buf, "JPEG", quality=q, optimize=True)
            raw = buf.getvalue()
            if len(raw) <= max_bytes or (side == seen_sides[-1] and q == seen_qs[-1]):
                b64 = base64.b64encode(raw).decode("ascii")
                return f"data:image/jpeg;base64,{b64}", cols, sheet.width, sheet.height
    raise RuntimeError("COLLAGE_ENCODE_FAILED")


def _pick_shot_representative(sh: list[dict]) -> dict:
    import math
    n = len(sh)
    if n >= 5:
        lo = max(1, int(n * 0.15))
        hi = max(lo + 1, min(n - 1, int(math.ceil(n * 0.85))))
        pool = sh[lo:hi]
    elif n >= 3:
        pool = sh[1:-1]
    else:
        pool = sh
    # Slight preference for non-opening frames when sharpness is similar (avoids t=0 blink)
    return max(pool, key=lambda x: (x["sharpness"] * (0.85 if x["idx"] == 0 else 1.0), x["std"]))


def _backfill_to_min_frames(selected: list[dict], pool: list[dict], floor: int) -> list[dict]:
    if len(selected) >= floor:
        return sorted(selected, key=lambda x: x["ms"])
    chosen = list(selected)
    chosen_idxs = {int(c["idx"]) for c in chosen}
    rem = [g for g in pool if int(g["idx"]) not in chosen_idxs]
    while len(chosen) < floor and rem:
        def _fill_key(cand: dict) -> tuple[int, float, float]:
            min_gap_ms = min(abs(int(cand["ms"]) - int(s["ms"])) for s in chosen) if chosen else 0
            min_visual = min(_scene_score(cand, s) for s in chosen) if chosen else 1.0
            # Bucket time gap by 250ms so visually distinct & sharper frames win near equal spacing
            return (min_gap_ms // 250, round(min_visual, 3), float(cand["sharpness"]))
        best = max(rem, key=_fill_key)
        chosen.append(best)
        rem.remove(best)
    return sorted(chosen, key=lambda x: x["ms"])


def _select_representative_frames(
    frame_paths: list[str],
    rate: float,
    duration_ms: int,
    max_frames: int,
    min_frames: int = 1,
) -> list[dict]:
    samples = []
    for idx, fpath in enumerate(frame_paths):
        ms = min(max(0, round(idx * 1000.0 / rate)), max(0, duration_ms))
        metrics = _compute_frame_metrics(fpath)
        samples.append({"idx": idx, "ms": ms, "path": fpath, **metrics})
    if not samples:
        raise RuntimeError("NO_READABLE_FRAMES: 视频无可读画面")

    # 1. Filter black & flash-white frames
    non_extreme = [
        s for s in samples
        if not (s["lum"] < 14.0 or (s["lum"] < 22.0 and s["std"] < 10.0))
        and not (s["lum"] > 242.0 or (s["lum"] > 232.0 and s["std"] < 10.0))
    ]
    candidates = non_extreme if non_extreme else samples

    # 2. Filter severely blurry frames (cap relative floor so clean flat graphics aren't wiped by textured scenes)
    sharp_vals = sorted(s["sharpness"] for s in candidates)
    median_sharp = sharp_vals[len(sharp_vals) // 2]
    sharp_floor = max(15.0, min(60.0, median_sharp * 0.15))
    sharp_ok = [s for s in candidates if s["sharpness"] >= sharp_floor]
    good = sharp_ok if sharp_ok else candidates

    # 3. Shot segmentation using subtitle-immune, sway-tolerant scene distance
    shots: list[list[dict]] = [[good[0]]]
    for s in good[1:]:
        prev = shots[-1][-1]
        if _is_scene_cut(s, prev) and not _frames_similar(s, prev):
            shots.append([s])
        else:
            shots[-1].append(s)

    # 4. Drop transient mid-transition wipe bursts (consecutive 1-frame shots between stable shots)
    #    Keep an opening/closing 1-frame shot ONLY if strongly distinct from adjacent stable shot.
    filtered_shots: list[list[dict]] = []
    has_stable = any(len(sh) >= 2 for sh in shots)
    if has_stable and len(shots) >= 2:
        for i, sh in enumerate(shots):
            if len(sh) >= 2:
                filtered_shots.append(sh)
                continue
            # Single-frame shot: find nearest stable shots on left/right
            left_stable = next((shots[j] for j in range(i - 1, -1, -1) if len(shots[j]) >= 2), None)
            right_stable = next((shots[j] for j in range(i + 1, len(shots)) if len(shots[j]) >= 2), None)
            if left_stable is not None and right_stable is not None:
                # Sandwiched between stable shots -> drop as wipe/transition frame
                continue
            adj = left_stable if left_stable is not None else right_stable
            if adj is not None and _scene_score(sh[0], _pick_shot_representative(adj)) >= 0.62:
                filtered_shots.append(sh)
    else:
        filtered_shots = shots

    if not filtered_shots:
        filtered_shots = shots

    # 5. Pick sharpest interior frame from each surviving shot
    shot_reps = [_pick_shot_representative(sh) for sh in filtered_shots]

    # 6. Cross-shot deduplication (eliminates alternating/repeating scenes & camera-sway duplicates)
    unique_reps: list[dict] = []
    for rep in shot_reps:
        dup_idx = next((i for i, u in enumerate(unique_reps) if _frames_similar(rep, u)), None)
        if dup_idx is None:
            unique_reps.append(rep)
        elif rep["sharpness"] * (0.85 if rep["idx"] == 0 else 1.0) > unique_reps[dup_idx]["sharpness"] * (0.85 if unique_reps[dup_idx]["idx"] == 0 else 1.0):
            unique_reps[dup_idx] = rep

    # 7. Respect [min_frames, max_frames] bounds (when min_frames == 1, single-scene keeps 1 clean frame!)
    limit = max(1, min(12, int(max_frames)))
    floor = max(1, min(limit, int(min_frames)))
    if len(unique_reps) <= 1:
        if len(good) >= 5:
            best_single = _pick_shot_representative(good)
        else:
            best_single = max(good, key=lambda x: (x["sharpness"] * (0.85 if x["idx"] == 0 else 1.0), x["std"]))
        return _attach_frame_time_stats(_backfill_to_min_frames([best_single], good, floor), samples, rate, duration_ms)

    if len(unique_reps) <= limit:
        return _attach_frame_time_stats(_backfill_to_min_frames(sorted(unique_reps, key=lambda x: x["ms"]), good, floor), samples, rate, duration_ms)

    # 8. Greedy max-min diversity selection capped at max_frames
    first = max(unique_reps, key=lambda x: (x["sharpness"], x["std"]))
    selected = [first]
    pool_rem = [x for x in unique_reps if x is not first]
    while len(selected) < limit and pool_rem:
        def _min_dist(cand: dict) -> float:
            return min(_scene_score(cand, g) for g in selected)
        best_next = max(pool_rem, key=lambda c: (_min_dist(c), c["sharpness"]))
        if _min_dist(best_next) < 0.34 and len(selected) >= floor:
            break
        selected.append(best_next)
        pool_rem.remove(best_next)
    return _attach_frame_time_stats(_backfill_to_min_frames(selected, good, floor), samples, rate, duration_ms)


def _probe_video_stream_and_duration(file_path: str) -> tuple[bool, float]:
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
            try:
                parsed = json.loads(res.stdout or "{}")
                streams = parsed.get("streams") or []
                has_video = (
                    any(item.get("codec_type") == "video" for item in streams)
                    if streams
                    else os.path.splitext(file_path)[1].lower() not in (".m4a", ".aac", ".mp3", ".wav", ".ogg", ".opus", ".flac")
                )
                dur_raw = (parsed.get("format") or {}).get("duration")
                dur_val = float(dur_raw) if dur_raw is not None else 0.0
                if dur_val > 0.0:
                    return has_video, dur_val
                if not has_video:
                    return False, 0.0
            except Exception:
                pass
    return _has_video_stream(file_path), _probe_media_duration(file_path)


def extract_video_frames_local(
    video_path: str,
    max_frames: int = 12,
    max_duration_sec: int = 1800,
    tile_side: int = 384,
    jpeg_quality: int = 82,
    work_dir: str = "/content/nlm_tmp",
    min_frames: int = 1,
    known_duration: float = 0.0,
) -> dict:
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        raise RuntimeError("FFMPEG_MISSING: 运行环境缺少 ffmpeg")
    if known_duration > 0.0:
        dur = float(known_duration)
    else:
        has_vid, dur = _probe_video_stream_and_duration(video_path)
        if not has_vid:
            return {"ok": True, "media_kind": "non_video", "reason": "NO_VIDEO_STREAM"}
    if dur <= 0.0:
        raise RuntimeError("DURATION_UNKNOWN: 无法读取视频时长")
    if max_duration_sec > 0 and dur > float(max_duration_sec):
        raise RuntimeError(f"VIDEO_TOO_LONG: 视频时长 ({int(dur)}s) 超过上限 ({int(max_duration_sec)}s)")
    duration_ms = max(1, int(round(dur * 1000.0)))
    if dur < 2.0:
        rate = min(4.0, max(2.0, 6.0 / max(0.3, dur)))
    else:
        # Lower floor to 0.05 fps so videos up to ~60 min span full duration within 240 frames
        rate = min(2.0, max(0.05, 180.0 / dur))
    os.makedirs(work_dir, exist_ok=True)
    frames_dir = tempfile.mkdtemp(prefix="vfr_img_", dir=work_dir)
    try:
        out_pattern = os.path.join(frames_dir, "f_%04d.jpg")
        proc = subprocess.run(
            [
                ffmpeg_bin, "-nostdin", "-hide_banner", "-loglevel", "error",
                "-i", video_path, "-an",
                "-vf", f"fps={rate:.6f},scale=640:640:force_original_aspect_ratio=decrease",
                "-frames:v", "240", "-q:v", "3", out_pattern,
            ],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=240,
        )
        if proc.returncode != 0:
            err = (proc.stderr or b"").decode("utf-8", errors="replace")[-300:]
            raise RuntimeError(f"FFMPEG_EXTRACT_FAILED: {err}")
        frame_paths = sorted(
            os.path.join(frames_dir, name)
            for name in os.listdir(frames_dir)
            if name.endswith(".jpg") and os.path.isfile(os.path.join(frames_dir, name))
        )
        chosen = _select_representative_frames(frame_paths, rate, duration_ms, max_frames, min_frames=min_frames)
        data_url, cols, width, height = _build_collage_data_url(
            chosen, tile_side, jpeg_quality, duration_ms=duration_ms
        )
        return {
            "ok": True,
            "media_kind": "video",
            "cols": cols,
            "ms": [int(c["ms"]) for c in chosen],
            "frame_count": len(chosen),
            "duration_ms": duration_ms,
            "width": width,
            "height": height,
            "collage_data_url": data_url,
        }
    finally:
        shutil.rmtree(frames_dir, ignore_errors=True)


def extract_video_frames_job(payload: dict) -> dict:
    raw_url = normalize_media_url(str(payload.get("mediaUrl") or ""))
    max_frames = max(1, min(12, int(payload.get("maxFrames") or 12)))
    min_frames = max(1, min(max_frames, int(payload.get("minFrames") or 1)))
    max_duration_sec = max(10, min(7200, int(payload.get("maxDurationSec") or 1800)))
    tile_side = max(200, min(512, int(payload.get("tileSide") or 384)))
    jpeg_quality = max(50, min(92, int(payload.get("jpegQuality") or 82)))
    direct_video = _is_direct_video_url(raw_url)
    if not direct_video and not is_allowed_media_url(raw_url):
        raise ValueError(f"UNSUPPORTED_MEDIA_HOST: {raw_url}")
    work_dir = "/content/nlm_tmp"
    os.makedirs(work_dir, exist_ok=True)
    job_dir = tempfile.mkdtemp(prefix="vframes_", dir=work_dir)
    try:
        if direct_video:
            parsed = urllib.parse.urlparse(raw_url)
            ext = os.path.splitext(parsed.path)[1].lower() or ".mp4"
            target_path = os.path.join(job_dir, f"source{ext}")
            req = urllib.request.Request(raw_url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=120) as resp:
                ctype = str(resp.headers.get("Content-Type", "")).lower()
                if "text/html" in ctype:
                    raise RuntimeError("VIDEO_ACCESS_FAILED: 链接返回 HTML 页面，无法直接获取视频")
                if "image/" in ctype:
                    return {"ok": True, "media_kind": "non_video", "reason": "链接为图片而非视频"}
                written = 0
                with open(target_path, "wb") as fp:
                    while True:
                        chunk = resp.read(256 * 1024)
                        if not chunk:
                            break
                        written += len(chunk)
                        if written > MAX_MEDIA_BYTES:
                            raise RuntimeError("MEDIA_SIZE_INVALID: 视频超过 200 MB 上限")
                        fp.write(chunk)
            if written <= 0:
                raise RuntimeError("MEDIA_SIZE_INVALID: 下载视频为空")
            return extract_video_frames_local(target_path, max_frames, max_duration_sec, tile_side, jpeg_quality, work_dir=job_dir, min_frames=min_frames)

        drive_id = extract_drive_file_id(raw_url)
        if drive_id and ("drive.google.com" in raw_url or "docs.google.com" in raw_url):
            dl_url = f"https://drive.usercontent.google.com/download?id={drive_id}&export=download&confirm=t"
            req = urllib.request.Request(dl_url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=120) as resp:
                ctype = str(resp.headers.get("Content-Type", "")).lower()
                if "text/html" in ctype:
                    raise RuntimeError("DRIVE_AUTH_OR_CONFIRM: Google Drive 返回 HTML 页面，文件可能未公开")
                if "image/" in ctype:
                    return {"ok": True, "media_kind": "non_video", "reason": "Google Drive 文件为图片"}
                fallback_ext = _ext_from_content_type(ctype)
                target_path = os.path.join(job_dir, f"drive_{drive_id}{fallback_ext}")
                written = 0
                with open(target_path, "wb") as fp:
                    while True:
                        chunk = resp.read(256 * 1024)
                        if not chunk:
                            break
                        written += len(chunk)
                        if written > MAX_MEDIA_BYTES:
                            raise RuntimeError("MEDIA_SIZE_INVALID: 视频超过 200 MB 上限")
                        fp.write(chunk)
            return extract_video_frames_local(target_path, max_frames, max_duration_sec, tile_side, jpeg_quality, work_dir=job_dir, min_frames=min_frames)

        _start_ytdlp_init_once()
        _ytdlp_ready_event.wait(timeout=90)
        if _ytdlp_error:
            raise RuntimeError(f"YTDLP_INSTALL_FAILED: {_ytdlp_error}")
        ytdlp_bin = shutil.which("yt-dlp")
        ytdlp_base = [ytdlp_bin] if ytdlp_bin else [sys.executable, "-m", "yt_dlp"]
        js_args: list[str] = []
        deno_bin = shutil.which("deno")
        node_bin = shutil.which("node")
        if deno_bin:
            js_args = ["--js-runtimes", f"deno:{deno_bin}"]
        elif node_bin:
            js_args = ["--js-runtimes", f"node:{node_bin}"]

        out_tmpl = os.path.join(job_dir, "source.%(ext)s")
        # Portrait-aware compact video selector: avoids falling back to 1080p for 9:16 Reels (e.g. 540x960)
        # and prefers video-only streams (bv) to skip audio download and container remuxing.
        compact_fmt = (
            "bv[width<=480][height<=960]/bv[height<=480][width<=960]/"
            "bv[width<=540]/bv[height<=540]/"
            "b[width<=480][height<=960]/b[height<=480][width<=960]/"
            "b[width<=540]/b[height<=540]/"
            "bv[width<=720]/bv[height<=720]/b[width<=720]/b[height<=720]/best"
        )
        known_dur = 0.0
        if importlib.util.find_spec("yt_dlp") is not None:
            sp_opts = {
                "outtmpl": out_tmpl,
                "format": compact_fmt,
                "noplaylist": True,
                "nopart": True,
                "quiet": True,
                "no_warnings": True,
                "retries": 2,
                "fragment_retries": 2,
                "extractor_retries": 2,
                "socket_timeout": 25,
                "concurrent_fragment_downloads": 4,
                "max_filesize": MAX_MEDIA_BYTES,
            }
            sp_res = _run_ytdlp_single_pass(
                raw_url,
                sp_opts,
                mode="video_frames",
                max_duration_sec=max_duration_sec,
                max_bytes=MAX_MEDIA_BYTES,
            )
            if not sp_res.get("ok"):
                combined = ((sp_res.get("error") or "") + "\\n" + (sp_res.get("stderr") or "")).strip()
                if str(sp_res.get("error") or "").startswith(("VIDEO_TOO_LONG:", "MEDIA_SIZE_INVALID:", "YT_DLP_TIMEOUT:", "YT_DLP_RESOLVE_TIMEOUT:", "YT_DLP_IDLE_TIMEOUT:")):
                    raise RuntimeError(str(sp_res.get("error")))
                kind, detail = _classify_ytdlp_error(raw_url, combined)
                if kind == "rate_limited":
                    raise RuntimeError(f"FB_RATE_LIMITED: {detail}")
                if kind == "non_video":
                    return {"ok": True, "media_kind": "non_video", "reason": detail}
                if kind == "access_failed":
                    raise RuntimeError(f"VIDEO_ACCESS_FAILED: 链接需要登录或验证 ({detail})")
                raise RuntimeError(f"YT_DLP_FAILED: {detail or combined[-320:]}")
            sp_data = sp_res.get("data") or {}
            if sp_data.get("media_kind") == "non_video":
                return {"ok": True, "media_kind": "non_video", "reason": str(sp_data.get("reason") or "非视频贴文")}
            known_dur = float(sp_data.get("duration") or 0.0)
            files = [
                os.path.join(job_dir, f)
                for f in os.listdir(job_dir)
                if os.path.isfile(os.path.join(job_dir, f)) and not f.endswith((".part", ".ytdl", ".tmp", ".temp"))
            ]
            if not files:
                raise RuntimeError("YT_DLP_EMPTY_OUTPUT: yt-dlp 未产出视频文件")
        else:
            probe = _probe_video_info(ytdlp_base, raw_url, js_args)
            if probe.get("media_kind") == "non_video":
                return {"ok": True, "media_kind": "non_video", "reason": str(probe.get("reason") or "非视频贴文")}
            known_dur = float(probe.get("duration") or 0.0)
            if known_dur > float(max_duration_sec):
                raise RuntimeError(f"VIDEO_TOO_LONG: 视频时长 ({int(known_dur)}s) 超过上限 ({int(max_duration_sec)}s)")

            cmd = [
                *ytdlp_base, "--no-update", "--no-playlist", "--no-part",
                "--socket-timeout", "25", "--concurrent-fragments", "4",
                "--max-filesize", f"{MAX_MEDIA_BYTES // (1024 * 1024)}M",
                "--match-filter", "!is_live",
                *js_args,
                "-f", compact_fmt,
                "-o", out_tmpl, "--", raw_url,
            ]
            proc = subprocess.run(cmd, check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=240)
            files = [
                os.path.join(job_dir, f)
                for f in os.listdir(job_dir)
                if os.path.isfile(os.path.join(job_dir, f)) and not f.endswith((".part", ".ytdl", ".tmp", ".temp"))
            ]
            if proc.returncode != 0 or not files:
                combined = ((proc.stdout or "") + "\\n" + (proc.stderr or "")).strip()
                kind, detail = _classify_ytdlp_error(raw_url, combined)
                if kind == "rate_limited":
                    raise RuntimeError(f"FB_RATE_LIMITED: {detail}")
                if kind == "non_video":
                    return {"ok": True, "media_kind": "non_video", "reason": detail}
                if kind == "access_failed":
                    raise RuntimeError(f"VIDEO_ACCESS_FAILED: 链接需要登录或验证 ({detail})")
                raise RuntimeError(f"YT_DLP_FAILED: {detail or combined[-320:]}")
        best_file = max(files, key=lambda p: os.path.getsize(p))
        return extract_video_frames_local(
            best_file,
            max_frames,
            max_duration_sec,
            tile_side,
            jpeg_quality,
            work_dir=job_dir,
            min_frames=min_frames,
            known_duration=known_dur,
        )
    finally:
        shutil.rmtree(job_dir, ignore_errors=True)`;
