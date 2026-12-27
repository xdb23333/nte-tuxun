"""
异环（NTE）360° 原地环拍录屏 -> 自动抽帧 + 无缝 360° 全景图工具。

用法：
  # 批量处理整个录屏目录（已生成过对应 .webp 的会自动跳过）
  python tools/video_to_pano.py "D:\\录屏文件\\异环图寻题目"

  # 单独处理某一条视频并指定输出文件名
  python tools/video_to_pano.py "D:\\录屏文件\\异环图寻题目\\2026-12-27 17-22-01.mp4" --out assets/panoramas/spot_05.webp
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
from pathlib import Path

import cv2
import numpy as np

from locate_from_map_shot import locate_player_on_map, register_spot_to_json
from stitch_pano import imwrite_unicode, stitch_360

VIDEO_EXTS = {".mp4", ".mkv", ".mov", ".avi", ".webm"}
IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp")


def make_safe_stem(video_path: Path) -> str:
    """将任意中英文/带空格的视频文件名转为符合 dev_server 安全校验的 ASCII 文件名前缀。"""
    stem = video_path.stem.strip()
    # Pattern like "2026-12-27 17-22-01" -> "vid_20261227_172201"
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})[\s_](\d{2})-(\d{2})-(\d{2})$", stem)
    if m:
        return f"vid_{m.group(1)}{m.group(2)}{m.group(3)}_{m.group(4)}{m.group(5)}{m.group(6)}"
    ascii_slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", stem).strip("_")
    if ascii_slug and len(ascii_slug) >= 3:
        return f"vid_{ascii_slug[:40]}"
    digest = hashlib.sha1(stem.encode("utf-8")).hexdigest()[:8]
    return f"vid_{digest}"


def _sharpness_score(gray_small: np.ndarray) -> float:
    return float(cv2.Laplacian(gray_small, cv2.CV_64F).var())


def extract_pan_keyframes(
    video_path: Path,
    out_dir: Path,
    num_frames: int = 10,
    sample_fps: float = 10.0,
) -> list[Path]:
    """
    通过相位相关累积水平旋转位移，自动跳过片头/片尾静止段、自动截断超过 360° 的重复尾段，
    并在 1 整圈内按等距水平角度抽取最清晰的 num_frames 张关键帧。
    """
    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        raise RuntimeError(f"无法打开视频: {video_path}")

    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    stride = max(1, int(round(fps / sample_fps)))

    # Work resolution for fast phase correlation (middle vertical band avoids sky/ground blur)
    pw, ph = 320, 180
    hanning = cv2.createHanningWindow((pw, int(ph * 0.56)), cv2.CV_32F)
    by1, by2 = int(ph * 0.22), int(ph * 0.22) + int(ph * 0.56)

    sampled_indices: list[int] = []
    sampled_bands: list[np.ndarray] = []
    sharpness: list[float] = []
    cum_dx: list[float] = []

    prev_band = None
    acc_x = 0.0
    fidx = 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        if fidx % stride == 0:
            small = cv2.resize(frame, (pw, ph), interpolation=cv2.INTER_AREA)
            gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
            band = gray[by1:by2, :].astype(np.float32)
            if prev_band is not None:
                (shift_x, _shift_y), resp = cv2.phaseCorrelate(prev_band, band, window=hanning)
                # Reject unreliable spikes; typical 10fps pan is < 45% of frame width per step
                if resp > 0.08 and abs(shift_x) < pw * 0.45:
                    # Clockwise camera turn moves scene pixels to the LEFT (shift_x < 0), so pan_dx = -shift_x
                    acc_x += -float(shift_x)
            sampled_indices.append(fidx)
            sampled_bands.append(band)
            sharpness.append(_sharpness_score(gray[by1:by2, :]))
            cum_dx.append(acc_x)
            prev_band = band
        fidx += 1

    if len(sampled_indices) < max(4, num_frames):
        cap.release()
        raise RuntimeError(f"视频有效采样帧不足 ({len(sampled_indices)} 帧): {video_path.name}")

    cum_arr = np.array(cum_dx, dtype=np.float64)
    total_net = float(cum_arr[-1] - cum_arr[0])
    # Determine dominant rotation direction (+1 = clockwise, -1 = counter-clockwise)
    if abs(total_net) < pw * 1.2:
        # Fallback if camera oscillated slightly: use farthest excursion
        far_idx = int(np.argmax(np.abs(cum_arr - cum_arr[0])))
        direction = 1.0 if (cum_arr[far_idx] - cum_arr[0]) >= 0 else -1.0
    else:
        direction = 1.0 if total_net >= 0 else -1.0

    prog = (cum_arr - cum_arr[0]) * direction  # monotonically increasing during active spin
    max_prog = float(prog.max())
    print(
        f"[抽帧] {video_path.name}: {total_frames} 帧 ({total_frames / fps:.1f}s @ {fps:.0f}fps), "
        f"方向={'顺时针' if direction > 0 else '逆时针'}, 累计位移={max_prog / pw:.2f} 倍画幅宽",
        flush=True,
    )

    # Trim leading static pause (start when motion reaches 1% of max_prog)
    active_start = int(np.searchsorted(prog, max(2.0, max_prog * 0.01)))
    active_start = max(0, active_start - 1)
    # Trim trailing static pause (first point reaching 99% of max_prog)
    active_end = int(np.argmax(prog >= max_prog * 0.992))
    if active_end <= active_start + 3:
        active_start, active_end = 0, len(prog) - 1

    # Detect loop closure if user completed/overshot 360° using shift-tolerant template matching
    start_band = sampled_bands[active_start]
    bh_b, bw_b = start_band.shape[:2]
    tx1, tx2 = int(bw_b * 0.18), int(bw_b * 0.82)
    ty1, ty2 = int(bh_b * 0.12), int(bh_b * 0.88)
    start_tpl = start_band[ty1:ty2, tx1:tx2]
    best_loop_idx = active_end
    best_loop_corr = -1.0
    for i in range(active_start + 1, active_end + 1):
        span_w = (prog[i] - prog[active_start]) / pw
        if span_w < 2.6:
            continue
        res_m = cv2.matchTemplate(sampled_bands[i], start_tpl, cv2.TM_CCOEFF_NORMED)
        corr = float(res_m.max())
        if corr > best_loop_corr:
            best_loop_corr = corr
            best_loop_idx = i

    if best_loop_corr >= 0.70:
        loop_end = best_loop_idx
        loop_span = float(prog[loop_end] - prog[active_start])
        print(
            f"      检测到 360° 精准回归起点: f={sampled_indices[active_start]} -> f={sampled_indices[loop_end]} "
            f"(相似度 {best_loop_corr:.2f}, 跨度 {loop_span / pw:.2f} 倍画幅)",
            flush=True,
        )
        # Sample evenly at 0/N, 1/N, ..., (N-1)/N so frame #(N-1) -> #0 has the exact same step (no duplicate start/end!)
        target_fracs = [k / num_frames for k in range(num_frames)]
    else:
        loop_end = active_end
        loop_span = float(prog[loop_end] - prog[active_start])
        print(
            f"      使用完整有效旋转段: f={sampled_indices[active_start]} -> f={sampled_indices[loop_end]} "
            f"(跨度 {loop_span / pw:.2f} 倍画幅)",
            flush=True,
        )
        target_fracs = [k / max(1, num_frames - 1) for k in range(num_frames)]

    # Pick sharpest frame in a small window around each target pan position (enforce minimum pan spacing)
    chosen_sample_idxs: list[int] = []
    base_prog = float(prog[active_start])
    window_half = max(1, (loop_end - active_start) // (num_frames * 5))
    min_step_prog = loop_span / (num_frames * 2.5)
    for frac in target_fracs:
        target_p = base_prog + loop_span * frac
        center = active_start + int(np.argmin(np.abs(prog[active_start : loop_end + 1] - target_p)))
        lo = max(active_start, center - window_half)
        hi = min(loop_end, center + window_half)
        best_i = max(range(lo, hi + 1), key=lambda k: sharpness[k])
        if chosen_sample_idxs and abs(prog[best_i] - prog[chosen_sample_idxs[-1]]) < min_step_prog:
            # Prefer the exact target center if sharpness window drifted too close to previous keyframe
            if abs(prog[center] - prog[chosen_sample_idxs[-1]]) >= min_step_prog:
                best_i = center
            else:
                continue
        chosen_sample_idxs.append(best_i)

    # Ensure clockwise order for stitch_pano ring fallback
    if direction < 0:
        chosen_sample_idxs.reverse()

    target_frame_nums = [sampled_indices[i] for i in chosen_sample_idxs]
    print(f"      精选 {len(target_frame_nums)} 帧高锐度关键帧: {target_frame_nums}", flush=True)

    # Load built-in Windows/game cursor templates (if present) for fast, zero-false-positive cursor removal
    tpl_dir = Path(__file__).resolve().parent / "cursor_templates"
    cursor_templates: list[np.ndarray] = []
    if tpl_dir.is_dir():
        for tp in sorted(tpl_dir.glob("*.png")):
            t_img = cv2.imdecode(np.fromfile(str(tp), dtype=np.uint8), cv2.IMREAD_COLOR)
            if t_img is not None:
                cursor_templates.append(t_img)

    # Re-read video sequentially once to dump exact selected frames cleanly
    out_dir.mkdir(parents=True, exist_ok=True)
    for old in out_dir.glob("*.png"):
        old.unlink()

    want_map = {fn: order for order, fn in enumerate(target_frame_nums, 1)}
    max_want = max(target_frame_nums)
    cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
    saved_map: dict[int, Path] = {}
    erased_frames = 0
    cur = 0
    while cur <= max_want:
        ok, frame = cap.read()
        if not ok:
            break
        if cur in want_map:
            order = want_map[cur]
            # Erase recorded OS/game mouse cursor via high-confidence template match + local Telea inpaint
            best_score = 0.0
            best_box = None
            for tpl in cursor_templates:
                th, tw = tpl.shape[:2]
                if frame.shape[0] <= th or frame.shape[1] <= tw:
                    continue
                res_c = cv2.matchTemplate(frame, tpl, cv2.TM_CCOEFF_NORMED)
                _, mv, _, ml = cv2.minMaxLoc(res_c)
                if mv > best_score:
                    best_score = float(mv)
                    best_box = (ml[0], ml[1], tw, th)
            if best_score >= 0.72 and best_box is not None:
                cx, cy, tw, th = best_box
                pad_in = 14
                x1, y1 = max(0, cx - pad_in), max(0, cy - pad_in)
                x2, y2 = min(frame.shape[1], cx + tw + pad_in), min(frame.shape[0], cy + th + pad_in)
                roi = frame[y1:y2, x1:x2]
                in_mask = np.zeros(roi.shape[:2], dtype=np.uint8)
                cv2.rectangle(in_mask, (cx - x1 - 1, cy - y1 - 1), (cx - x1 + tw + 1, cy - y1 + th + 1), 255, -1)
                frame[y1:y2, x1:x2] = cv2.inpaint(roi, in_mask, 4, cv2.INPAINT_TELEA)
                erased_frames += 1

            out_p = out_dir / f"frame_{order:02d}_f{cur:04d}.png"
            imwrite_unicode(out_p, frame)
            saved_map[order] = out_p
        cur += 1
    cap.release()
    if erased_frames > 0:
        print(f"      已精准定位并无痕修补 {erased_frames}/{len(saved_map)} 帧内的系统鼠标指针", flush=True)

    return [saved_map[o] for o in sorted(saved_map)]


def _find_matching_map_shot(video_path: Path) -> Path | None:
    """查找同目录下与视频同名的地图答案截图（如 01_驾校.mp4 -> 01_驾校.jpg/.png）。"""
    for ext in IMAGE_EXTS:
        cand = video_path.with_suffix(ext)
        if cand.exists():
            return cand
    return None


def process_video(
    video_path: Path,
    out_webp: Path,
    raw_root: Path,
    num_frames: int = 10,
    width: int = 4096,
    quality: int = 88,
    mode: str = "auto",
    spots_path: Path | None = Path("data/spots.json"),
) -> dict:
    stem = out_webp.stem
    raw_dir = raw_root / f"video_{stem}"
    extract_pan_keyframes(video_path, raw_dir, num_frames=num_frames)
    meta = stitch_360(raw_dir, out_webp, eq_width=width, quality=quality, mode=mode)
    # Record original video filename inside sidecar JSON for author traceability
    meta["sourceVideo"] = video_path.name
    out_webp.with_suffix(".json").write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")

    # Auto-register spot if a matching map screenshot sits alongside the video!
    map_shot = _find_matching_map_shot(video_path)
    if map_shot is not None and spots_path is not None and spots_path.exists():
        print(f"[自动定位] 发现同名地图答案截图 {map_shot.name}，正在提取坐标与朝向...", flush=True)
        try:
            loc = locate_player_on_map(map_shot)
            title = video_path.stem
            if re.match(r"^\d{4}-\d{2}-\d{2}[\s_]\d{2}-\d{2}-\d{2}$", title):
                title = f"海特洛点位 · {stem}"
            entry = register_spot_to_json(spots_path, out_webp, loc, title=title)
            print(
                f"      已自动入库 {spots_path}: {entry['id']} @ ({entry['x']}, {entry['y']}), N={entry['northOffsetDeg']}°",
                flush=True,
            )
        except Exception as exc:
            print(f"      [提示] 自动识别地图答案失败（全景图已保留，可去 editor.html 手动标点）: {exc}", flush=True)

    return meta


def main() -> None:
    parser = argparse.ArgumentParser(description="异环 360° 环拍视频 -> 全自动全景图批量转换工具")
    parser.add_argument("input_path", type=Path, help="单条视频文件路径，或包含多条录屏的文件夹路径")
    parser.add_argument("--out", type=Path, default=None, help="单视频模式输出 .webp 路径；目录模式为输出目录（默认 assets/panoramas）")
    parser.add_argument("--raw-root", type=Path, default=Path("assets/raw"), help="抽帧临时目录根路径（默认 assets/raw）")
    parser.add_argument("--frames", type=int, default=10, help="每圈抽取的关键帧数量（默认 10，窄巷建议 10-12）")
    parser.add_argument("--width", type=int, default=4096, help="输出等距柱状图宽度（默认 4096）")
    parser.add_argument("--quality", type=int, default=88, help="WebP 质量（默认 88）")
    parser.add_argument("--mode", choices=("auto", "3d", "ring"), default="auto", help="拼接模式（默认 auto）")
    parser.add_argument("--overwrite", action="store_true", help="覆盖已生成的同名全景图")
    args = parser.parse_args()

    if args.input_path.is_file():
        out_webp = args.out or (Path("assets/panoramas") / f"{make_safe_stem(args.input_path)}.webp")
        if out_webp.exists() and not args.overwrite:
            print(f"[跳过] 已存在成品: {out_webp}（如需重算请加 --overwrite）")
            return
        process_video(args.input_path, out_webp, args.raw_root, args.frames, args.width, args.quality, args.mode)
        return

    if not args.input_path.is_dir():
        raise FileNotFoundError(f"找不到输入路径: {args.input_path}")

    out_dir = args.out or Path("assets/panoramas")
    videos = sorted([p for p in args.input_path.iterdir() if p.is_file() and p.suffix.lower() in VIDEO_EXTS])
    if not videos:
        print(f"目录中没有找到视频文件: {args.input_path}")
        return

    print(f"扫描到 {len(videos)} 条视频，准备批量转换到 {out_dir} ...", flush=True)
    ok_count = 0
    for idx, vid in enumerate(videos, 1):
        out_webp = out_dir / f"{make_safe_stem(vid)}.webp"
        if out_webp.exists() and not args.overwrite:
            print(f"[{idx}/{len(videos)}] 跳过已存在: {vid.name} -> {out_webp.name}", flush=True)
            continue
        print(f"\n=== [{idx}/{len(videos)}] 处理视频: {vid.name} -> {out_webp.name} ===", flush=True)
        try:
            process_video(vid, out_webp, args.raw_root, args.frames, args.width, args.quality, args.mode)
            ok_count += 1
        except Exception as exc:
            print(f"[失败] {vid.name}: {exc}", flush=True)

    print(f"\n全部处理结束：本次新生成 {ok_count} 张 360° 全景图。", flush=True)


if __name__ == "__main__":
    main()
