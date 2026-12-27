"""
异环（NTE）带中文路名与地标图标的海特洛生产级大地图构建工具。

原理：
1. 以无漂移的 8800x8800 基准路网图 (map-base.webp) 作为全局几何坐标基准。
2. 对实机大地图录屏抽帧，使用精准贴合 HUD 按钮的掩码屏蔽界面元素。
3. 第一阶段：SIFT + 相似变换 RANSAC 锁定全局缩放比 med_scale 与高置信度主城区帧。
4. 第二阶段：锁定全局缩放比 med_scale，执行纯平移 RANSAC 补齐孤岛帧（如南侧「异象管理局」）。
5. 统一未覆盖海域暗色调 + 内部距离加权融合（自动淡化/抹除移动鼠标指针），裁剪可玩区域并导出
   assets/map/hethereau_map.webp 与 assets/map/map_meta.json。
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import cv2
import numpy as np
from PIL import Image


def _extract_cursor_template(cap: cv2.VideoCapture, total_frames: int, ui_mask: np.ndarray) -> np.ndarray | None:
    """从地图静止、仅鼠标移动的相邻帧中自动提取游戏鼠标指针像素模板。"""
    h, w = ui_mask.shape[:2]
    safe = ui_mask.copy()
    safe[:140, :] = 0
    safe[h - 160 :, :] = 0
    safe[:, :250] = 0
    safe[:, w - 250 :] = 0

    best_tpl = None
    best_score = -1.0
    for fidx in range(20, min(total_frames - 2, 920), 15):
        cap.set(cv2.CAP_PROP_POS_FRAMES, fidx)
        ok1, f1 = cap.read()
        ok2, f2 = cap.read()
        if not (ok1 and ok2):
            break
        diff = cv2.absdiff(f1, f2).max(axis=2)
        diff[safe == 0] = 0
        changed = int((diff > 40).sum())
        if not (40 <= changed <= 1400):
            continue
        # Isolate bright cursor pixels present in f1 but not f2
        delta1 = f1.max(axis=2).astype(np.int16) - f2.max(axis=2).astype(np.int16)
        c_mask = (delta1 > 45) & (diff > 45)
        ys, xs = np.where(c_mask)
        if len(xs) < 25:
            continue
        bw, bh = int(xs.max() - xs.min() + 1), int(ys.max() - ys.min() + 1)
        if not (12 <= bw <= 42 and 14 <= bh <= 48):
            continue
        y1, y2 = max(0, int(ys.min()) - 3), min(h, int(ys.max()) + 4)
        x1, x2 = max(0, int(xs.min()) - 3), min(w, int(xs.max()) + 4)
        bg_dark = float(f2[y1:y2, x1:x2].mean())
        # Prefer cursor extracted on a clean dark background
        score = float(len(xs)) - bg_dark * 4.0
        if score > best_score:
            best_score = score
            best_tpl = f1[y1:y2, x1:x2].copy()
    return best_tpl


def _mask_cursor_weight(frame_bgr: np.ndarray, cursor_tpl: np.ndarray | None, base_weight: np.ndarray) -> np.ndarray:
    """定位当前帧里的鼠标指针，并在对应融合权重图上打出柔边空洞，防止鼠标印进底图。"""
    if cursor_tpl is None:
        return base_weight
    res = cv2.matchTemplate(frame_bgr, cursor_tpl, cv2.TM_CCOEFF_NORMED)
    _, max_val, _, max_loc = cv2.minMaxLoc(res)
    if max_val < 0.55:
        return base_weight
    th, tw = cursor_tpl.shape[:2]
    vh, vw = base_weight.shape[:2]
    cx = max_loc[0] + tw // 2
    cy = max_loc[1] + th // 2
    # Punch a generous soft circular hole around the cursor
    w_out = base_weight.copy()
    r_inner = max(tw, th) * 0.72
    r_outer = r_inner + 10.0
    x1, y1 = max(0, int(cx - r_outer - 2)), max(0, int(cy - r_outer - 2))
    x2, y2 = min(vw, int(cx + r_outer + 3)), min(vh, int(cy + r_outer + 3))
    yy, xx = np.mgrid[y1:y2, x1:x2]
    dist = np.hypot(xx - cx, yy - cy)
    hole = np.clip((dist - r_inner) / (r_outer - r_inner), 0.0, 1.0).astype(np.float32)
    w_out[y1:y2, x1:x2] *= hole
    return w_out


def make_tight_ui_mask(h: int, w: int) -> np.ndarray:
    """仅屏蔽游戏大地图界面的真实固定 HUD 按钮区域，尽量保留有效地图画幅。"""
    m = np.full((h, w), 255, dtype=np.uint8)
    # 顶部与边缘极细边距
    m[0:16, :] = 0
    m[h - 16 : h, :] = 0
    m[:, 0:16] = 0
    m[:, w - 16 : w] = 0
    # 左上角区域标题栏（米格尔区 / 探索度）
    m[0 : int(h * 0.125), 0 : int(w * 0.165)] = 0
    # 左侧设置与缩放滑条
    m[int(h * 0.19) : int(h * 0.74), 0 : int(w * 0.062)] = 0
    # 左下角都市巡游 + 按钮 + UID
    m[int(h * 0.835) : h, 0 : int(w * 0.18)] = 0
    # 右上角资源计数 + 关闭 X
    m[0 : int(h * 0.10), int(w * 0.61) : w] = 0
    # 右下角异象委托 + 图标
    m[int(h * 0.825) : h, int(w * 0.825) : w] = 0
    return m


def estimate_translation_fixed_scale(
    kp_f, des_f, kp_b, des_b, flann, expected_scale_work: float, min_inliers: int = 8
) -> tuple[float, float, int] | None:
    """在已知全局缩放比的前提下，只求解 2D 平移 (tx_work, ty_work)，对孤岛小图更稳健。"""
    if des_f is None or len(kp_f) < min_inliers:
        return None
    matches = flann.knnMatch(des_f, des_b, k=2)
    good = [m for m, n in matches if m.distance < 0.76 * n.distance]
    if len(good) < min_inliers:
        return None

    pts_f = np.float32([kp_f[m.queryIdx].pt for m in good])
    pts_b = np.float32([kp_b[m.trainIdx].pt for m in good])
    txs = pts_b[:, 0] - pts_f[:, 0] * expected_scale_work
    tys = pts_b[:, 1] - pts_f[:, 1] * expected_scale_work

    best_cnt = 0
    best_mask = None
    for i in range(len(good)):
        dist = np.hypot(txs - txs[i], tys - tys[i])
        inl = dist < 5.0
        cnt = int(inl.sum())
        if cnt > best_cnt:
            best_cnt = cnt
            best_mask = inl

    if best_cnt < min_inliers or best_mask is None:
        return None
    return float(np.median(txs[best_mask])), float(np.median(tys[best_mask])), best_cnt


def build_labeled_map(
    video_path: Path,
    base_map_path: Path,
    out_image: Path,
    out_meta: Path,
    meters_per_width: float = 3500.0,
    max_dim: int = 4600,
    quality: int = 88,
    save_debug_preview: bool = True,
) -> dict:
    if not video_path.exists():
        raise FileNotFoundError(f"找不到地图录屏文件: {video_path}")
    if not base_map_path.exists():
        raise FileNotFoundError(f"找不到基准底图文件: {base_map_path}")

    print(f"[1/6] 加载基准底图: {base_map_path}", flush=True)
    base_rgb = np.array(Image.open(base_map_path).convert("RGB"))
    base_bgr = cv2.cvtColor(base_rgb, cv2.COLOR_RGB2BGR)
    bh, bw = base_bgr.shape[:2]

    work_scale = 0.5
    base_small = cv2.resize(base_bgr, (int(bw * work_scale), int(bh * work_scale)), interpolation=cv2.INTER_AREA)
    base_gray = cv2.cvtColor(base_small, cv2.COLOR_BGR2GRAY)

    print("[2/6] 提取基准底图高密道路与岛屿特征点...", flush=True)
    sift_base = cv2.SIFT_create(nfeatures=35000, contrastThreshold=0.012)
    base_mask = (base_gray > 10).astype(np.uint8) * 255
    kp_base, des_base = sift_base.detectAndCompute(base_gray, base_mask)
    print(f"      底图特征点数: {len(kp_base)}", flush=True)

    flann = cv2.FlannBasedMatcher(dict(algorithm=1, trees=5), dict(checks=64))

    cap = cv2.VideoCapture(str(video_path))
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    vh = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    vw = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    ui_mask = make_tight_ui_mask(vh, vw)
    feat_mask = cv2.erode(ui_mask, np.ones((11, 11), np.uint8))

    sift_frame = cv2.SIFT_create(nfeatures=5000, contrastThreshold=0.015)

    print(f"[3/6] 第一阶段抽帧与全局缩放估计 ({vw}x{vh}, {fps:.1f}fps, 共 {total_frames} 帧)...", flush=True)
    step = 4
    pass1_records: list[tuple[int, float, float, float, int]] = []
    candidate_island_frames: list[int] = []
    video_dark_samples: list[np.ndarray] = []

    # Sequential read is much faster than repeated random seeks on H.264 MP4
    for fidx in range(0, total_frames):
        ok, frame = cap.read()
        if not ok:
            break
        if fidx % step != 0:
            continue
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        # Skip non-map gameplay frames (map screen is predominantly dark)
        if gray[ui_mask > 0].mean() > 62.0:
            continue
        active_ratio = float((gray[ui_mask > 0] > 22).mean())
        if active_ratio < 0.006:
            continue

        # Sample dark ocean pixels from a few frames for seamless tone harmonization
        if len(video_dark_samples) < 12:
            dark_px = frame[(ui_mask > 0) & (gray < 18)]
            if len(dark_px) > 500:
                video_dark_samples.append(np.median(dark_px, axis=0))

        kp_f, des_f = sift_frame.detectAndCompute(gray, feat_mask)
        if des_f is None or len(kp_f) < 12:
            continue

        matches = flann.knnMatch(des_f, des_base, k=2)
        good = [m for m, n in matches if m.distance < 0.72 * n.distance]
        if len(good) < 12:
            candidate_island_frames.append(fidx)
            continue

        pts_f = np.float32([kp_f[m.queryIdx].pt for m in good]).reshape(-1, 1, 2)
        pts_b = np.float32([kp_base[m.trainIdx].pt for m in good]).reshape(-1, 1, 2)
        M, inliers = cv2.estimateAffinePartial2D(pts_f, pts_b, method=cv2.RANSAC, ransacReprojThreshold=4.0)
        if M is None or inliers is None:
            candidate_island_frames.append(fidx)
            continue
        ninl = int(inliers.sum())
        sc = math.hypot(M[0, 0], M[0, 1])
        rot_deg = abs(math.degrees(math.atan2(M[1, 0], M[0, 0])))
        if ninl < 14 or rot_deg > 1.8 or sc < 0.2 or sc > 4.0:
            candidate_island_frames.append(fidx)
            continue

        full_scale = sc / work_scale
        tx = M[0, 2] / work_scale
        ty = M[1, 2] / work_scale
        pass1_records.append((fidx, full_scale, tx, ty, ninl))

    if not pass1_records:
        cap.release()
        raise RuntimeError("未能从视频中对齐任何地图帧，请检查录屏内容。")

    med_scale = float(np.median([r[1] for r in pass1_records]))
    clean_records = [r for r in pass1_records if abs(r[1] - med_scale) / med_scale < 0.02]
    print(f"      第一阶段锁定 {len(clean_records)} 帧，全局缩放比 med_scale = {med_scale:.4f}", flush=True)

    # Pass 2: fixed-scale pure-translation recovery for isolated islands (e.g. 异象管理局)
    expected_scale_work = med_scale * work_scale
    recovered = 0
    for fidx in candidate_island_frames:
        cap.set(cv2.CAP_PROP_POS_FRAMES, fidx)
        ok, frame = cap.read()
        if not ok:
            continue
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        kp_f, des_f = sift_frame.detectAndCompute(gray, feat_mask)
        res = estimate_translation_fixed_scale(kp_f, des_f, kp_base, des_base, flann, expected_scale_work, min_inliers=8)
        if res is None:
            continue
        tx_w, ty_w, ninl = res
        tx, ty = tx_w / work_scale, ty_w / work_scale
        if -500 <= tx <= bw and -500 <= ty <= bh:
            clean_records.append((fidx, med_scale, tx, ty, ninl))
            recovered += 1

    clean_records.sort(key=lambda r: r[0])
    print(f"      第二阶段孤岛补齐 {recovered} 帧，合计可用帧 {len(clean_records)} 帧", flush=True)

    # Select spatial keyframes (~55px movement spacing on 8800 canvas for stronger median coverage)
    keyframes: list[tuple[int, float, float, float, int]] = []
    last_xy = None
    for rec in clean_records:
        fidx, sc, tx, ty, ninl = rec
        if last_xy is None or math.hypot(tx - last_xy[0], ty - last_xy[1]) >= 55:
            keyframes.append(rec)
            last_xy = (tx, ty)

    cursor_tpl = _extract_cursor_template(cap, total_frames, ui_mask)
    if cursor_tpl is not None:
        print(
            f"[4/6] 自动提取鼠标指针模板 ({cursor_tpl.shape[1]}x{cursor_tpl.shape[0]})，精选 {len(keyframes)} 帧关键帧进行逐帧去鼠标 + 中值融合...",
            flush=True,
        )
    else:
        print(f"[4/6] 精选 {len(keyframes)} 帧关键帧进行像素级中值融合...", flush=True)

    # Harmonize dark ocean pixels of base_bgr to match video dark background
    if video_dark_samples:
        vid_ocean = np.median(np.stack(video_dark_samples, axis=0), axis=0)
        base_gray_full = cv2.cvtColor(base_bgr, cv2.COLOR_BGR2GRAY)
        base_dark = base_bgr[base_gray_full < 22]
        if len(base_dark) > 1000:
            base_ocean = np.median(base_dark, axis=0)
            delta = vid_ocean - base_ocean
            # Smoothly shift only dark background pixels (luminance < 26)
            weight_dark = np.clip((26.0 - base_gray_full.astype(np.float32)) / 14.0, 0.0, 1.0)
            base_bgr = np.clip(
                base_bgr.astype(np.float32) + delta[None, None, :] * weight_dark[:, :, None], 0, 255
            ).astype(np.uint8)

    # Native video resolution on 8800 coordinate space
    out_scale = min(1.0, 1.0 / med_scale)
    out_w = int(round(bw * out_scale))
    out_h = int(round(bh * out_scale))
    canvas = cv2.resize(base_bgr, (out_w, out_h), interpolation=cv2.INTER_AREA)

    dist = cv2.distanceTransform(ui_mask, cv2.DIST_L2, 5)
    weight_f = np.clip(dist / 28.0, 0.0, 1.0).astype(np.float32)

    # First pass: compute stable coverage bbox and cache resized cursor-masked keyframes
    cov_mask = np.zeros((out_h, out_w), dtype=np.uint8)
    placed_frames: list[tuple[int, int, int, int, np.ndarray, np.ndarray]] = []
    cursor_masked_count = 0

    for fidx, sc, tx, ty, ninl in keyframes:
        cap.set(cv2.CAP_PROP_POS_FRAMES, fidx)
        ok, frame = cap.read()
        if not ok:
            continue
        s_out = sc * out_scale
        ix = int(round(tx * out_scale))
        iy = int(round(ty * out_scale))
        fw = int(round(vw * s_out))
        fh = int(round(vh * s_out))

        x1, y1 = max(0, ix), max(0, iy)
        x2, y2 = min(out_w, ix + fw), min(out_h, iy + fh)
        if x2 <= x1 or y2 <= y1:
            continue

        w_frame = _mask_cursor_weight(frame, cursor_tpl, weight_f)
        if w_frame is not weight_f:
            cursor_masked_count += 1

        f_rs = cv2.resize(frame, (fw, fh), interpolation=cv2.INTER_LINEAR)
        w_rs = cv2.resize(w_frame, (fw, fh), interpolation=cv2.INTER_LINEAR)
        w_cov_rs = cv2.resize(weight_f, (fw, fh), interpolation=cv2.INTER_LINEAR)
        sx1, sy1 = x1 - ix, y1 - iy
        sx2, sy2 = x2 - ix, y2 - iy

        sub_f = f_rs[sy1:sy2, sx1:sx2]
        sub_w = w_rs[sy1:sy2, sx1:sx2]
        sub_cov = w_cov_rs[sy1:sy2, sx1:sx2]
        cov_mask[y1:y2, x1:x2] = np.maximum(cov_mask[y1:y2, x1:x2], (sub_cov > 0.15).astype(np.uint8) * 255)
        placed_frames.append((x1, y1, x2, y2, sub_f, sub_w))

    cap.release()
    print(f"      已自动屏蔽 {cursor_masked_count}/{len(placed_frames)} 帧内的鼠标指针，开始分条带中值合成...", flush=True)

    # Determine tight crop around covered city + islands (including south island)
    nz_cov = np.where(cov_mask > 0)
    pad = 140
    vx1 = max(0, int(nz_cov[1].min()) - pad)
    vy1 = max(0, int(nz_cov[0].min()) - pad)
    vx2 = min(out_w, int(nz_cov[1].max()) + pad)
    vy2 = min(out_h, int(nz_cov[0].max()) + pad)
    ch, cw = vy2 - vy1, vx2 - vx1

    # Strip-based per-pixel temporal median blending to eliminate moving cursors & edge HUD indicators
    cropped = canvas[vy1:vy2, vx1:vx2].copy()
    strip_h = 512
    for sy_local in range(0, ch, strip_h):
        ey_local = min(ch, sy_local + strip_h)
        gy1, gy2 = vy1 + sy_local, vy1 + ey_local
        sh = ey_local - sy_local

        # Gather overlapping frames for this horizontal strip
        strip_items: list[tuple[int, int, int, int, np.ndarray, np.ndarray]] = []
        for fx1, fy1, fx2, fy2, sub_f, sub_w in placed_frames:
            oy1, oy2 = max(gy1, fy1), min(gy2, fy2)
            ox1, ox2 = max(vx1, fx1), min(vx2, fx2)
            if oy2 <= oy1 or ox2 <= ox1:
                continue
            strip_items.append(
                (
                    ox1 - vx1,
                    oy1 - gy1,
                    ox2 - vx1,
                    oy2 - gy1,
                    sub_f[oy1 - fy1 : oy2 - fy1, ox1 - fx1 : ox2 - fx1],
                    sub_w[oy1 - fy1 : oy2 - fy1, ox1 - fx1 : ox2 - fx1],
                )
            )
        if not strip_items:
            continue

        # Count valid samples per pixel (where weight > 0.20)
        count_map = np.zeros((sh, cw), dtype=np.int16)
        max_w_map = np.zeros((sh, cw), dtype=np.float32)
        for lx1, ly1, lx2, ly2, _, sw in strip_items:
            valid = sw > 0.20
            count_map[ly1:ly2, lx1:lx2] += valid.astype(np.int16)
            max_w_map[ly1:ly2, lx1:lx2] = np.maximum(max_w_map[ly1:ly2, lx1:lx2], sw)

        max_k = int(count_map.max())
        if max_k == 0:
            continue

        # Cap depth per pixel to 15 samples (spread evenly if more) for bounded RAM & fast median
        cap_k = min(max_k, 15)
        stack = np.full((cap_k, sh, cw, 3), np.nan, dtype=np.float32)
        fill_idx = np.zeros((sh, cw), dtype=np.int16)
        for lx1, ly1, lx2, ly2, sf, sw in strip_items:
            valid = (sw > 0.20) & (fill_idx[ly1:ly2, lx1:lx2] < cap_k)
            if not np.any(valid):
                continue
            ys_v, xs_v = np.where(valid)
            slots = fill_idx[ly1:ly2, lx1:lx2][ys_v, xs_v]
            stack[slots, ly1 + ys_v, lx1 + xs_v, :] = sf[ys_v, xs_v, :].astype(np.float32)
            fill_idx[ly1:ly2, lx1:lx2][ys_v, xs_v] = slots + 1

        # Compute per-pixel clean color:
        # - >=3 valid frames: exact nanmedian (eliminates any outlier cursor / edge player arrow!)
        # - ==2 valid frames: if large brightness jump (>22), pick darker pixel to reject bright transient HUD; else average
        # - ==1 valid frame: take the single frame pixel directly
        video_strip = cropped[sy_local:ey_local, :].astype(np.float32)
        m1 = fill_idx == 1
        if np.any(m1):
            video_strip[m1] = stack[0][m1]

        m2 = fill_idx == 2
        if np.any(m2):
            p0 = stack[0][m2]
            p1 = stack[1][m2]
            l0 = p0[:, 0] * 0.114 + p0[:, 1] * 0.587 + p0[:, 2] * 0.299
            l1 = p1[:, 0] * 0.114 + p1[:, 1] * 0.587 + p1[:, 2] * 0.299
            diff_l = np.abs(l0 - l1)
            avg2 = 0.5 * (p0 + p1)
            darker = np.where((l0 <= l1)[:, None], p0, p1)
            video_strip[m2] = np.where((diff_l > 22.0)[:, None], darker, avg2)

        # Fast exact median grouped by sample count k (avoids slow Python-loop nanmedian)
        for k in range(3, cap_k + 1):
            mk = fill_idx == k
            if not np.any(mk):
                continue
            vals = stack[:k, mk, :]
            mid = k // 2
            if k % 2 == 1:
                video_strip[mk] = np.partition(vals, mid, axis=0)[mid]
            else:
                part = np.partition(vals, (mid - 1, mid), axis=0)
                video_strip[mk] = 0.5 * (part[mid - 1] + part[mid])

        alpha = np.clip(max_w_map / 0.55, 0.0, 1.0)
        base_strip = cropped[sy_local:ey_local, :].astype(np.float32)
        blended_strip = video_strip * alpha[:, :, None] + base_strip * (1.0 - alpha[:, :, None])
        cropped[sy_local:ey_local, :] = np.clip(blended_strip, 0, 255).astype(np.uint8)

    # Cap max dimension to keep static WebP crisp & fast (<2.5 MB)
    final_scale = min(1.0, float(max_dim) / float(max(cw, ch)))
    if final_scale < 1.0:
        final_w = int(round(cw * final_scale))
        final_h = int(round(ch * final_scale))
        final_img = cv2.resize(cropped, (final_w, final_h), interpolation=cv2.INTER_AREA)
    else:
        final_img = cropped
        final_w, final_h = cw, ch

    print(f"[5/6] 导出生产级海特洛大地图 ({final_w}x{final_h}): {out_image}", flush=True)
    out_image.parent.mkdir(parents=True, exist_ok=True)
    rgb_out = cv2.cvtColor(final_img, cv2.COLOR_BGR2RGB)
    Image.fromarray(rgb_out).save(out_image, format="WEBP", quality=quality, method=4)
    size_kb = round(out_image.stat().st_size / 1024.0, 1)

    # Compute default focus box centered on dense main Hethereau city (top 80% active roads)
    gray_final = cv2.cvtColor(final_img, cv2.COLOR_BGR2GRAY)
    road_pts = np.where(gray_final > 36)
    if len(road_pts[0]) > 100:
        fx1 = max(0.0, float(np.percentile(road_pts[1], 3)) / final_w - 0.04)
        fx2 = min(1.0, float(np.percentile(road_pts[1], 97)) / final_w + 0.04)
        fy1 = max(0.0, float(np.percentile(road_pts[0], 3)) / final_h - 0.04)
        fy2 = min(1.0, float(np.percentile(road_pts[0], 95)) / final_h + 0.04)
    else:
        fx1, fy1, fx2, fy2 = 0.05, 0.05, 0.95, 0.95

    rel_image = out_image.as_posix()
    for marker in ("assets/",):
        idx_m = rel_image.find(marker)
        if idx_m != -1:
            rel_image = rel_image[idx_m:]
            break

    meta = {
        "mapId": "hethereau_v1",
        "image": rel_image,
        "width": final_w,
        "height": final_h,
        "fileSizeKB": size_kb,
        "metersPerMapWidth": meters_per_width,
        "defaultFocusBox": {
            "x1": round(fx1, 4),
            "y1": round(fy1, 4),
            "x2": round(fx2, 4),
            "y2": round(fy2, 4),
        },
        "alignedFrames": len(clean_records),
        "recoveredIslandFrames": recovered,
    }
    out_meta.parent.mkdir(parents=True, exist_ok=True)
    out_meta.write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")

    if save_debug_preview:
        prev_scale = min(1.0, 1800.0 / max(final_w, final_h))
        prev = cv2.resize(
            final_img, (int(final_w * prev_scale), int(final_h * prev_scale)), interpolation=cv2.INTER_AREA
        )
        prev_path = out_image.with_name(out_image.stem + "_preview.jpg")
        cv2.imencode(".jpg", prev, [cv2.IMWRITE_JPEG_QUALITY, 90])[1].tofile(str(prev_path))

    print("[6/6] 完成！元数据摘要:", flush=True)
    print(json.dumps(meta, indent=2, ensure_ascii=False), flush=True)
    return meta


def main() -> None:
    parser = argparse.ArgumentParser(description="构建海特洛带路名与图标的生产级静态大地图")
    parser.add_argument("--video", type=Path, required=True, help="游戏大地图平推录屏 MP4 路径")
    parser.add_argument("--base-map", type=Path, required=True, help="无漂移基准底图 map-base.webp 路径")
    parser.add_argument(
        "--out", type=Path, default=Path("assets/map/hethereau_map.webp"), help="输出生产级 WebP 地图路径"
    )
    parser.add_argument(
        "--meta", type=Path, default=Path("assets/map/map_meta.json"), help="输出地图元数据 JSON 路径"
    )
    parser.add_argument("--max-dim", type=int, default=4600, help="最大边像素上限（默认 4600）")
    parser.add_argument("--quality", type=int, default=88, help="WebP 压缩质量（默认 88）")
    args = parser.parse_args()

    build_labeled_map(
        video_path=args.video,
        base_map_path=args.base_map,
        out_image=args.out,
        out_meta=args.meta,
        max_dim=args.max_dim,
        quality=args.quality,
    )


if __name__ == "__main__":
    main()
