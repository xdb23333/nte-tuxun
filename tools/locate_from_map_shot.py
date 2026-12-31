"""
从游戏内大地图截图自动识别角色黄箭头坐标 (x, y) 与朝向角，并可选直接写入 data/spots.json。

原理：
1. 将任意缩放/裁剪的游戏大地图截图通过 SIFT + 相似变换 RANSAC 精准对齐到 assets/map/hethereau_map.webp。
2. 利用「纯净版底图无角色黄箭头」的优势，结合对齐后图像差分 + 亮黄色 HSV 筛选，
   100% 精准定位角色三角形黄箭头的质心 (cx, cy) 及归一化坐标 (x, y) ∈ [0, 1]。
3. 通过箭头轮廓主轴与尖端远点估算角色在地图上的朝向角 headingDeg（0°=正北, 90°=正东, 180°=正南, 270°=正西）。
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import cv2
import numpy as np
from PIL import Image


def _imread_bgr(path: Path) -> np.ndarray:
    rgb = np.array(Image.open(path).convert("RGB"))
    return cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)


def _build_neutral_road_image(bgr: np.ndarray) -> np.ndarray:
    """保留中性灰白路网与建筑轮廓，抑制高饱和度彩色 UI 图标，用于郊区/海边稀疏截图兜底匹配。"""
    hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY).astype(np.float32)
    neutral = (hsv[:, :, 1] < 45) & (hsv[:, :, 2] > 35)
    out = np.zeros_like(gray)
    out[neutral] = gray[neutral]
    return cv2.GaussianBlur(out, (3, 3), 0)


def _match_by_road_template(
    shot_bgr: np.ndarray,
    map_bgr: np.ndarray,
    left_crop_frac: float = 0.08,
) -> tuple[np.ndarray, int] | None:
    """多尺度灰白道路模板匹配兜底，返回 (affine_2x3, pseudo_inliers) 或 None。"""
    sh, sw = shot_bgr.shape[:2]
    mh, mw = map_bgr.shape[:2]
    x_start = int(sw * left_crop_frac)
    shot_use = shot_bgr[:, x_start:]
    if shot_use.shape[1] < 64 or shot_use.shape[0] < 64:
        return None

    rm_map_full = _build_neutral_road_image(map_bgr)
    rm_shot_full = _build_neutral_road_image(shot_use)

    # Coarse search at 0.25x map resolution for speed
    coarse_s = 0.25
    map_c = cv2.resize(rm_map_full, (int(mw * coarse_s), int(mh * coarse_s)), interpolation=cv2.INTER_AREA)
    best = (-1.0, 1.0, 0, 0)
    uh, uw = rm_shot_full.shape[:2]
    # Reject flat black ocean patches where TM_CCOEFF_NORMED divides by near-zero variance
    map_c_f = map_c.astype(np.float32)
    map_c_sq = map_c_f * map_c_f
    for shot_to_map in np.linspace(0.45, 1.55, 23):
        rel = shot_to_map * coarse_s
        tw = int(round(uw * rel))
        th = int(round(uh * rel))
        if tw < 24 or th < 24 or tw >= map_c.shape[1] or th >= map_c.shape[0]:
            continue
        tpl = cv2.resize(rm_shot_full, (tw, th), interpolation=cv2.INTER_AREA).astype(np.float32)
        tpl_std = float(tpl.std())
        if tpl_std < 3.0:
            continue
        res = cv2.matchTemplate(map_c_f, tpl, cv2.TM_CCOEFF_NORMED)
        res[~np.isfinite(res)] = -1.0
        # Compute local mean intensity of map patch matching tpl size; skip pure-black ocean regions
        patch_mean = cv2.blur(map_c_f, (tw, th))[th // 2 : th // 2 + res.shape[0], tw // 2 : tw // 2 + res.shape[1]]
        patch_sq = cv2.blur(map_c_sq, (tw, th))[th // 2 : th // 2 + res.shape[0], tw // 2 : tw // 2 + res.shape[1]]
        patch_var = np.maximum(0.0, patch_sq - patch_mean * patch_mean)
        res[patch_var < 25.0] = -1.0
        _, mv, _, ml = cv2.minMaxLoc(res)
        if mv > best[0]:
            best = (float(mv), float(shot_to_map), int(ml[0]), int(ml[1]))

    if best[0] < 0.30:
        return None

    # Fine search around coarse peak at 0.5x map resolution
    _, rough_s, cx, cy = best
    fine_s = 0.5
    map_f = cv2.resize(rm_map_full, (int(mw * fine_s), int(mh * fine_s)), interpolation=cv2.INTER_AREA)
    px0 = int(cx / coarse_s * fine_s)
    py0 = int(cy / coarse_s * fine_s)
    best_f = (-1.0, rough_s, 0, 0)
    for s_val in np.linspace(max(0.35, rough_s - 0.16), min(1.75, rough_s + 0.16), 13):
        rel = s_val * fine_s
        tw = int(round(uw * rel))
        th = int(round(uh * rel))
        if tw < 32 or th < 32 or tw >= map_f.shape[1] or th >= map_f.shape[0]:
            continue
        pad = 80
        rx1 = max(0, px0 - pad)
        ry1 = max(0, py0 - pad)
        rx2 = min(map_f.shape[1], px0 + tw + pad)
        ry2 = min(map_f.shape[0], py0 + th + pad)
        roi_f = map_f[ry1:ry2, rx1:rx2]
        if roi_f.shape[0] <= th or roi_f.shape[1] <= tw:
            continue
        tpl = cv2.resize(rm_shot_full, (tw, th), interpolation=cv2.INTER_AREA)
        res = cv2.matchTemplate(roi_f, tpl, cv2.TM_CCOEFF_NORMED)
        res[~np.isfinite(res)] = -1.0
        _, mv, _, ml = cv2.minMaxLoc(res)
        if mv > best_f[0]:
            best_f = (float(mv), float(s_val), rx1 + int(ml[0]), ry1 + int(ml[1]))

    score_f, final_s, ox_f, oy_f = best_f
    if score_f < 0.34:
        return None

    tx = ox_f / fine_s - x_start * final_s
    ty = oy_f / fine_s
    M = np.array([[final_s, 0.0, tx], [0.0, final_s, ty]], dtype=np.float64)
    # Encode pseudo-inlier count as rounded correlation * 100 for diagnostics
    return M, int(round(score_f * 100))


def locate_player_on_map(
    shot_path: Path,
    map_path: Path = Path("assets/map/hethereau_map.webp"),
    debug_out: Path | None = None,
) -> dict:
    if not shot_path.exists():
        raise FileNotFoundError(f"找不到地图截图: {shot_path}")
    if not map_path.exists():
        raise FileNotFoundError(f"找不到生产大地图: {map_path}")

    shot_bgr = _imread_bgr(shot_path)
    map_bgr = _imread_bgr(map_path)
    sh, sw = shot_bgr.shape[:2]
    mh, mw = map_bgr.shape[:2]

    # Downscale map to 0.5x for fast SIFT matching
    map_scale = 0.5
    map_small = cv2.resize(map_bgr, (int(mw * map_scale), int(mh * map_scale)), interpolation=cv2.INTER_AREA)
    map_gray = cv2.cvtColor(map_small, cv2.COLOR_BGR2GRAY)

    # Downscale shot if huge so SIFT feature scale is close to map_small
    shot_scale = min(1.0, 1400.0 / float(max(sw, sh)))
    shot_small = cv2.resize(shot_bgr, (int(sw * shot_scale), int(sh * shot_scale)), interpolation=cv2.INTER_AREA)
    shot_gray = cv2.cvtColor(shot_small, cv2.COLOR_BGR2GRAY)

    # Mask out far-left zoom slider UI if present (left 9% of screenshot)
    shot_feat_mask = np.full(shot_gray.shape, 255, dtype=np.uint8)
    shot_feat_mask[:, : int(shot_gray.shape[1] * 0.08)] = 0

    sift_map = cv2.SIFT_create(nfeatures=25000, contrastThreshold=0.015)
    sift_shot = cv2.SIFT_create(nfeatures=6000, contrastThreshold=0.015)
    kp_m, des_m = sift_map.detectAndCompute(map_gray, (map_gray > 10).astype(np.uint8) * 255)
    kp_s, des_s = sift_shot.detectAndCompute(shot_gray, shot_feat_mask)
    if des_m is None or des_s is None or len(kp_s) < 12:
        raise RuntimeError("地图截图有效特征点不足，请确认截图包含足够清晰的海特洛道路或地标。")

    flann = cv2.FlannBasedMatcher(dict(algorithm=1, trees=5), dict(checks=64))
    matches = flann.knnMatch(des_s, des_m, k=2)
    good = [m for m, n in matches if m.distance < 0.72 * n.distance]

    M = None
    ninl = 0
    match_method = "sift"
    if len(good) >= 12:
        pts_s = np.float32([kp_s[m.queryIdx].pt for m in good]).reshape(-1, 1, 2) / shot_scale
        pts_m = np.float32([kp_m[m.trainIdx].pt for m in good]).reshape(-1, 1, 2) / map_scale
        M_cand, inliers = cv2.estimateAffinePartial2D(pts_s, pts_m, method=cv2.RANSAC, ransacReprojThreshold=4.5)
        if M_cand is not None and inliers is not None and int(inliers.sum()) >= 12:
            M = M_cand
            ninl = int(inliers.sum())

    # Fallback 1: mask out high-saturation UI icons on screenshot and retry SIFT
    if M is None:
        hsv_s = cv2.cvtColor(shot_small, cv2.COLOR_BGR2HSV)
        icon_mask = (hsv_s[:, :, 1] >= 45).astype(np.uint8) * 255
        icon_mask = cv2.dilate(icon_mask, np.ones((9, 9), np.uint8))
        road_feat_mask = shot_feat_mask.copy()
        road_feat_mask[icon_mask > 0] = 0
        sift_sparse = cv2.SIFT_create(nfeatures=6000, contrastThreshold=0.010)
        kp_s2, des_s2 = sift_sparse.detectAndCompute(shot_gray, road_feat_mask)
        if des_s2 is not None and len(kp_s2) >= 8:
            matches2 = flann.knnMatch(des_s2, des_m, k=2)
            good2 = [m for m, n in matches2 if m.distance < 0.78 * n.distance]
            if len(good2) >= 8:
                pts_s2 = np.float32([kp_s2[m.queryIdx].pt for m in good2]).reshape(-1, 1, 2) / shot_scale
                pts_m2 = np.float32([kp_m[m.trainIdx].pt for m in good2]).reshape(-1, 1, 2) / map_scale
                M_cand2, inl2 = cv2.estimateAffinePartial2D(pts_s2, pts_m2, method=cv2.RANSAC, ransacReprojThreshold=5.0)
                if M_cand2 is not None and inl2 is not None and int(inl2.sum()) >= 8:
                    scale_est = math.hypot(float(M_cand2[0, 0]), float(M_cand2[1, 0]))
                    rot_deg = abs(math.degrees(math.atan2(float(M_cand2[1, 0]), float(M_cand2[0, 0]))))
                    if 0.25 <= scale_est <= 2.5 and rot_deg <= 12.0:
                        M = M_cand2
                        ninl = int(inl2.sum())
                        match_method = "sift_no_icons"

    # Fallback 2: multi-scale neutral-gray road template match (coastal/suburban sparse maps)
    if M is None:
        tpl_res = _match_by_road_template(shot_bgr, map_bgr, left_crop_frac=0.08)
        if tpl_res is not None:
            M, ninl = tpl_res
            match_method = "road_template"

    if M is None:
        raise RuntimeError("无法将地图截图对齐到海特洛生产大地图。")

    # Warp screenshot into map coordinate space (only inside projected bbox for speed!)
    corners_s = np.float32([[0, 0], [sw, 0], [sw, sh], [0, sh]]).reshape(-1, 1, 2)
    corners_m = cv2.transform(corners_s, M).reshape(-1, 2)
    bx1 = max(0, int(math.floor(float(corners_m[:, 0].min()))))
    by1 = max(0, int(math.floor(float(corners_m[:, 1].min()))))
    bx2 = min(mw, int(math.ceil(float(corners_m[:, 0].max()))))
    by2 = min(mh, int(math.ceil(float(corners_m[:, 1].max()))))
    if bx2 - bx1 < 64 or by2 - by1 < 64:
        raise RuntimeError("截图投影区域超出海特洛地图范围。")

    M_roi = M.copy()
    M_roi[0, 2] -= bx1
    M_roi[1, 2] -= by1
    roi_w, roi_h = bx2 - bx1, by2 - by1
    warped_shot = cv2.warpAffine(shot_bgr, M_roi, (roi_w, roi_h), flags=cv2.INTER_AREA)
    # Build valid mask of warped screenshot (excluding left 9% zoom slider UI)
    valid_s = np.full((sh, sw), 255, dtype=np.uint8)
    valid_s[:, : int(sw * 0.08)] = 0
    valid_w = cv2.warpAffine(valid_s, M_roi, (roi_w, roi_h), flags=cv2.INTER_NEAREST) > 128

    ref_roi = map_bgr[by1:by2, bx1:bx2]
    diff = cv2.absdiff(warped_shot, ref_roi).max(axis=2)

    # Detect player's bright pale-cream/gold triangular arrow that does NOT exist on clean map.
    # Player arrow has a bright near-white/cream left wing (low S, very high V) and pale gold right wing,
    # whereas orange store/building/truck icons are heavily saturated orange (high S, lower H) and boxy.
    hsv_w = cv2.cvtColor(warped_shot, cv2.COLOR_BGR2HSV)
    pale_gold_px = (
        valid_w
        & (diff > 50)
        & (hsv_w[:, :, 2] >= 185)
        & (
            ((hsv_w[:, :, 0] >= 14) & (hsv_w[:, :, 0] <= 40) & (hsv_w[:, :, 1] >= 25))
            | ((hsv_w[:, :, 1] < 25) & (hsv_w[:, :, 2] >= 235))
        )
    )
    # Close tiny internal gap between arrow body and tail notch
    blob = cv2.morphologyEx(pale_gold_px.astype(np.uint8) * 255, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    n_c, lbl, stats, cents = cv2.connectedComponentsWithStats(blob)

    best_idx = -1
    best_score = -1.0
    for i in range(1, n_c):
        x, y, bw, bh, area = stats[i]
        # Player arrow on 4600px map is roughly 20..55px across, area ~ 140..3000px
        if not (140 <= area <= 3200 and 12 <= bw <= 90 and 12 <= bh <= 90):
            continue
        aspect = max(bw, bh) / max(min(bw, bh), 1)
        if aspect > 2.2:
            continue
        mask_i = lbl == i
        h_vals = hsv_w[:, :, 0][mask_i]
        s_vals = hsv_w[:, :, 1][mask_i]
        v_vals = hsv_w[:, :, 2][mask_i]
        mean_v = float(v_vals.mean())
        mean_s = float(s_vals.mean())
        mean_diff = float(diff[mask_i].mean())

        # Reject strongly saturated orange/amber store, truck & building icons
        orange_ratio = float(((s_vals >= 185) & (h_vals <= 24)).mean())
        cream_ratio = float(((v_vals >= 215) & (s_vals <= 155)).mean())
        white_core_ratio = float(((v_vals >= 235) & (s_vals <= 90)).mean())
        if orange_ratio > 0.45 and white_core_ratio < 0.08:
            continue
        # Must contain at least a modest share of warm-gold pixels (skip pure-white text/icons)
        warm_gold_ratio = float(((h_vals >= 14) & (h_vals <= 40) & (s_vals >= 45) & (s_vals <= 215) & (v_vals >= 195)).mean())
        if warm_gold_ratio < 0.12:
            continue

        # Check triangularity (player arrow fits tightly inside its minimum enclosing triangle)
        cnts_i, _ = cv2.findContours(mask_i.astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        tri_fit = 0.5
        if cnts_i:
            cnt_i = max(cnts_i, key=cv2.contourArea)
            t_area, _ = cv2.minEnclosingTriangle(cnt_i.astype(np.float32))
            if t_area > 1.0:
                tri_fit = min(1.0, float(area) / float(t_area))

        # Favor cream/white-gold player arrow over saturated orange/yellow map icons
        cream_factor = 0.25 + 1.5 * cream_ratio + 1.2 * white_core_ratio
        sat_penalty = max(0.15, 1.0 - max(0.0, (mean_s - 135.0) / 140.0))
        area_factor = (float(area) ** 0.35)
        score = area_factor * (mean_v / 255.0) * (mean_diff / 255.0) * cream_factor * sat_penalty * (0.6 + 0.8 * tri_fit)
        if score > best_score:
            best_score = score
            best_idx = i

    if best_idx == -1:
        raise RuntimeError("未能在截图中检测到角色黄色定位箭头，请确认角色箭头完整显示在地图画面内。")

    arrow_mask = (lbl == best_idx).astype(np.uint8)
    cx_roi, cy_roi = float(cents[best_idx][0]), float(cents[best_idx][1])
    cx_map = bx1 + cx_roi
    cy_map = by1 + cy_roi

    # Estimate arrow tip direction via convex hull + minimum interior angle over coarse polygon vertices.
    # Incorporating the cream-white left wing makes the silhouette much closer to a clean kite/triangle.
    contours, _ = cv2.findContours(arrow_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    cnt = max(contours, key=cv2.contourArea)
    hull = cv2.convexHull(cnt).reshape(-1, 2).astype(np.float64)
    # Also compute weighted center from the bright yellow-white core so tail notch doesn't bias centroid
    ys_a, xs_a = np.where(arrow_mask > 0)
    cx_tip, cy_tip = float(xs_a.mean()), float(ys_a.mean())
    heading_deg = 0.0
    if len(hull) >= 3:
        # Compute farthest hull vertex from centroid? Better: pick vertex that maximizes
        # distance_from_centroid * sharpness (smallest turning angle against neighbors ~0.35*bbox apart)
        pts_h = hull
        dists_h = np.hypot(pts_h[:, 0] - cx_tip, pts_h[:, 1] - cy_tip)
        # Approximate hull as a triangle using minEnclosingTriangle on hull (smoother than raw contour)
        # If the sharpest vertex is far from centroid (>= 0.80 * max_dist), trust it; else use farthest vertex.
        tri_area, tri = cv2.minEnclosingTriangle(pts_h.astype(np.float32))
        tip_vec = pts_h[int(np.argmax(dists_h))] - np.array([cx_tip, cy_tip], dtype=np.float64)
        if tri is not None and tri_area > 0:
            verts = tri.reshape(3, 2).astype(np.float64)
            best_angle = 999.0
            best_tip = verts[0]
            for k in range(3):
                v0 = verts[k]
                e1 = verts[(k + 1) % 3] - v0
                e2 = verts[(k + 2) % 3] - v0
                cos_a = float(np.dot(e1, e2) / max(np.linalg.norm(e1) * np.linalg.norm(e2), 1e-6))
                ang = math.degrees(math.acos(max(-1.0, min(1.0, cos_a))))
                if ang < best_angle:
                    best_angle = ang
                    best_tip = v0
            cand_dist = float(np.hypot(best_tip[0] - cx_tip, best_tip[1] - cy_tip))
            # Check how close the triangle vertex is to the actual hull points
            hull_gap = float(np.min(np.hypot(pts_h[:, 0] - best_tip[0], pts_h[:, 1] - best_tip[1])))
            if hull_gap < 10.0 and cand_dist >= 0.72 * float(dists_h.max()):
                tip_vec = best_tip - np.array([cx_tip, cy_tip], dtype=np.float64)
        # If tip_vec points opposite a larger lobe (tail dot included), verify with main upper-body distance
        heading_deg = (math.degrees(math.atan2(tip_vec[0], -tip_vec[1])) + 360.0) % 360.0
    else:
        pts = np.stack([xs_a - cx_roi, ys_a - cy_roi], axis=1).astype(np.float64)
        dists = np.hypot(pts[:, 0], pts[:, 1])
        tip_vec = pts[int(np.argmax(dists))]
        heading_deg = (math.degrees(math.atan2(tip_vec[0], -tip_vec[1])) + 360.0) % 360.0

    norm_x = round(cx_map / float(mw), 4)
    norm_y = round(cy_map / float(mh), 4)

    result = {
        "x": norm_x,
        "y": norm_y,
        "pixelX": round(cx_map, 1),
        "pixelY": round(cy_map, 1),
        "arrowHeadingDeg": round(heading_deg, 1),
        "suggestedNorthOffsetDeg": round((-heading_deg) % 360.0, 1),
        "inliers": ninl,
        "matchMethod": match_method,
        "mapWidth": mw,
        "mapHeight": mh,
    }

    if debug_out is not None:
        # Save visual verification crop on clean hethereau_map.webp with crosshair & heading arrow
        pad = 220
        vx1, vy1 = max(0, int(cx_map) - pad), max(0, int(cy_map) - pad)
        vx2, vy2 = min(mw, int(cx_map) + pad), min(mh, int(cy_map) + pad)
        vis = map_bgr[vy1:vy2, vx1:vx2].copy()
        lx, ly = int(round(cx_map - vx1)), int(round(cy_map - vy1))
        cv2.circle(vis, (lx, ly), 14, (0, 255, 255), 2)
        cv2.drawMarker(vis, (lx, ly), (0, 80, 255), cv2.MARKER_CROSS, 24, 2)
        # Draw detected heading ray
        rad = math.radians(heading_deg)
        tx = int(round(lx + math.sin(rad) * 55))
        ty = int(round(ly - math.cos(rad) * 55))
        cv2.arrowedLine(vis, (lx, ly), (tx, ty), (0, 255, 120), 2, tipLength=0.3)
        cv2.putText(
            vis,
            f"({norm_x:.4f}, {norm_y:.4f}) hdg={heading_deg:.1f}deg",
            (10, 26),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.65,
            (0, 255, 255),
            2,
        )
        debug_out.parent.mkdir(parents=True, exist_ok=True)
        cv2.imencode(".jpg", vis, [cv2.IMWRITE_JPEG_QUALITY, 92])[1].tofile(str(debug_out))

    return result


def register_spot_to_json(
    spots_path: Path,
    pano_webp: Path,
    loc: dict,
    spot_id: str | None = None,
    title: str | None = None,
    district: str = "海特洛主城区",
    difficulty: str = "normal",
    hint: str = "",
    tags: list[str] | None = None,
) -> dict:
    """将定位结果与全景图元数据自动合并写入 data/spots.json（若同 image 已存在则原地更新）。"""
    rel_image = pano_webp.as_posix()
    if "assets/" in rel_image:
        rel_image = rel_image[rel_image.index("assets/") :]

    min_pitch, max_pitch = -22.0, 22.0
    sidecar = pano_webp.with_suffix(".json")
    if sidecar.exists():
        meta = json.loads(sidecar.read_text(encoding="utf-8"))
        min_pitch = float(meta.get("minPitchDeg", min_pitch))
        max_pitch = float(meta.get("maxPitchDeg", max_pitch))

    data = json.loads(spots_path.read_text(encoding="utf-8"))
    spots = data.setdefault("spots", [])

    existing = next((s for s in spots if s.get("image") == rel_image or (spot_id and s.get("id") == spot_id)), None)
    if existing is not None:
        existing["x"] = loc["x"]
        existing["y"] = loc["y"]
        existing["northOffsetDeg"] = loc["suggestedNorthOffsetDeg"]
        existing["minPitchDeg"] = min_pitch
        existing["maxPitchDeg"] = max_pitch
        if title:
            existing["title"] = title
        if district:
            existing["district"] = district
        if difficulty:
            existing["difficulty"] = difficulty
        if hint:
            existing["hint"] = hint
        if tags is not None:
            existing["tags"] = tags
        spot_entry = existing
    else:
        sid = spot_id or f"spot_{pano_webp.stem}"
        spot_entry = {
            "id": sid,
            "title": title or f"海特洛点位 · {pano_webp.stem}",
            "district": district,
            "mediaType": "pano360",
            "image": rel_image,
            "x": loc["x"],
            "y": loc["y"],
            "northOffsetDeg": loc["suggestedNorthOffsetDeg"],
            "minPitchDeg": min_pitch,
            "maxPitchDeg": max_pitch,
            "hint": hint,
            "difficulty": difficulty,
            "tags": tags or [],
        }
        spots.append(spot_entry)

    spots_path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    return spot_entry


def main() -> None:
    parser = argparse.ArgumentParser(description="从游戏大地图截图自动提取角色坐标 (x, y) 与朝向，并可选写入题库")
    parser.add_argument("screenshot", type=Path, help="包含角色黄色定位箭头的游戏大地图截图")
    parser.add_argument("--map", type=Path, default=Path("assets/map/hethereau_map.webp"), help="纯净版生产大地图路径")
    parser.add_argument("--debug", type=Path, default=None, help="可选：输出核对可视化图路径")
    parser.add_argument("--register-pano", type=Path, default=None, help="可选：关联的全景图 .webp 路径，自动写入 spots.json")
    parser.add_argument("--spots", type=Path, default=Path("data/spots.json"), help="题库 JSON 路径（默认 data/spots.json）")
    parser.add_argument("--spot-id", type=str, default=None, help="可选：自定义点位 ID")
    parser.add_argument("--title", type=str, default=None, help="可选：地点标题")
    parser.add_argument("--district", type=str, default="海特洛主城区", help="所属街区")
    parser.add_argument("--difficulty", choices=("easy", "normal", "hard", "troll"), default="normal", help="难度等级")
    parser.add_argument("--hint", type=str, default="", help="可选：线索提示")
    args = parser.parse_args()

    res = locate_player_on_map(args.screenshot, map_path=args.map, debug_out=args.debug)
    print(json.dumps(res, indent=2, ensure_ascii=False))
    if args.register_pano is not None:
        entry = register_spot_to_json(
            args.spots,
            args.register_pano,
            res,
            spot_id=args.spot_id,
            title=args.title,
            district=args.district,
            difficulty=args.difficulty,
            hint=args.hint,
        )
        print("\n=== 已自动写入题库 data/spots.json ===")
        print(json.dumps(entry, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
