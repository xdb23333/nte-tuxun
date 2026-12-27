"""
海特洛市生产级大地图后处理精修工具：
1. 去除西南城区（青之林路下方）未完成任务的绿色大圆圈提醒，并用无图标基准路网图还原真实街区道路，
   同时从地图其余无遮挡位置提取同款白塔/黄房子常驻地标精准回贴。
2. 去除西侧外围薄暮区道路（雕羽岭盘山公路、洋葱头路及附属海岸线），以深海背景色柔和过渡融合。
3. 重新计算主城区默认聚焦框 defaultFocusBox，更新 assets/map/hethereau_map.webp 与 map_meta.json。
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import cv2
import numpy as np
from PIL import Image


def _align_base_to_map(base_bgr: np.ndarray, map_bgr: np.ndarray) -> np.ndarray:
    h, w = map_bgr.shape[:2]
    s_m, s_b = 0.5, 0.25
    m_gray = cv2.cvtColor(cv2.resize(map_bgr, (int(w * s_m), int(h * s_m)), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
    b_gray = cv2.cvtColor(
        cv2.resize(base_bgr, (int(base_bgr.shape[1] * s_b), int(base_bgr.shape[0] * s_b)), interpolation=cv2.INTER_AREA),
        cv2.COLOR_BGR2GRAY,
    )
    sift = cv2.SIFT_create(nfeatures=12000)
    kp1, des1 = sift.detectAndCompute(b_gray, (b_gray > 12).astype(np.uint8) * 255)
    kp2, des2 = sift.detectAndCompute(m_gray, (m_gray > 12).astype(np.uint8) * 255)
    flann = cv2.FlannBasedMatcher(dict(algorithm=1, trees=5), dict(checks=64))
    matches = flann.knnMatch(des1, des2, k=2)
    good = [m for m, n in matches if m.distance < 0.7 * n.distance]
    pts1 = np.float32([kp1[m.queryIdx].pt for m in good]).reshape(-1, 1, 2) / s_b
    pts2 = np.float32([kp2[m.trainIdx].pt for m in good]).reshape(-1, 1, 2) / s_m
    M, inl = cv2.estimateAffinePartial2D(pts1, pts2, method=cv2.RANSAC, ransacReprojThreshold=2.5)
    if M is None or inl is None or int(inl.sum()) < 50:
        raise RuntimeError("基准路网图与海特洛大地图对齐失败")
    return M


def _find_twin(map_bgr: np.ndarray, tpl: np.ndarray, self_x: int, self_y: int) -> tuple[float, tuple[int, int]]:
    res = cv2.matchTemplate(map_bgr, tpl, cv2.TM_CCOEFF_NORMED)
    res[max(0, self_y - 80) : min(res.shape[0], self_y + 80), max(0, self_x - 80) : min(res.shape[1], self_x + 80)] = -1.0
    _, max_val, _, max_loc = cv2.minMaxLoc(res)
    return float(max_val), (int(max_loc[0]), int(max_loc[1]))


def clean_hethereau_map(
    map_path: Path,
    meta_path: Path,
    base_map_path: Path,
    quality: int = 88,
    preview_path: Path | None = None,
) -> dict:
    map_rgb = np.array(Image.open(map_path).convert("RGB"))
    map_bgr = cv2.cvtColor(map_rgb, cv2.COLOR_RGB2BGR)
    h, w = map_bgr.shape[:2]
    if w != 4600 or not (3600 <= h <= 3750):
        raise ValueError(f"当前精修坐标针对宽 4600 生产底图标定，实际尺寸为 {w}x{h}")

    base_rgb = np.array(Image.open(base_map_path).convert("RGB"))
    base_bgr = cv2.cvtColor(base_rgb, cv2.COLOR_RGB2BGR)
    M = _align_base_to_map(base_bgr, map_bgr)

    # Auto-detect exact pixel offset relative to reference 4600x3679 layout via G0 green quest ring
    hsv_full = cv2.cvtColor(map_bgr, cv2.COLOR_BGR2HSV)
    gmask = ((hsv_full[:, :, 0] >= 38) & (hsv_full[:, :, 0] <= 85) & (hsv_full[:, :, 1] >= 80) & (hsv_full[:, :, 2] >= 70)).astype(np.uint8) * 255
    n_g, _, stats_g, _ = cv2.connectedComponentsWithStats(gmask)
    dx, dy = 0, h - 3679
    best_g_area = 0
    for i in range(1, n_g):
        gx, gy, gbw, gbh, area = stats_g[i]
        if area > best_g_area and area >= 800 and 50 <= gbw <= 90 and 50 <= gbh <= 90:
            best_g_area = int(area)
            dx = int(gx) - 1236
            dy = int(gy) - 1331

    cleaned = map_bgr.copy()

    # 1. Remove green quest reminder marker (idempotent: skip if already cleaned)
    if best_g_area > 0:
        tpl_tower = map_bgr[1330 + dy : 1352 + dy, 1239 + dx : 1264 + dx]
        tpl_house = map_bgr[1331 + dy : 1351 + dy, 1280 + dx : 1303 + dx]
        score_t, loc_t = _find_twin(map_bgr, tpl_tower, 1239 + dx, 1330 + dy)
        score_h, loc_h = _find_twin(map_bgr, tpl_house, 1280 + dx, 1331 + dy)

        px1, py1, px2, py2 = 1150 + dx, 1240 + dy, 1400 + dx, 1490 + dy
        M_local = M.copy()
        M_local[0, 2] -= px1
        M_local[1, 2] -= py1
        base_patch = cv2.warpAffine(base_bgr, M_local, (px2 - px1, py2 - py1), flags=cv2.INTER_AREA)
        map_patch = map_bgr[py1:py2, px1:px2].copy()

        yy, xx = np.mgrid[0 : (py2 - py1), 0 : (px2 - px1)]
        cx_l, cy_l = 1272.5 + dx - px1, 1368.0 + dy - py1
        dist_g0 = np.hypot(xx - cx_l, yy - cy_l)
        patch_hsv = cv2.cvtColor(map_patch, cv2.COLOR_BGR2HSV)
        ref_ring = (dist_g0 > 46) & (dist_g0 < 95) & (patch_hsv[:, :, 1] < 35)

        base_toned = base_patch.astype(np.float32)
        for c in range(3):
            a, b = np.polyfit(base_toned[:, :, c][ref_ring], map_patch[:, :, c].astype(np.float32)[ref_ring], 1)
            base_toned[:, :, c] = np.clip(base_toned[:, :, c] * a + b, 0, 255)
        base_toned = base_toned.astype(np.uint8)

        in_g0_soft = np.clip((41.5 - dist_g0) / 3.0, 0.0, 1.0)
        fixed_patch = np.clip(
            base_toned.astype(np.float32) * in_g0_soft[:, :, None] + map_patch.astype(np.float32) * (1.0 - in_g0_soft[:, :, None]),
            0,
            255,
        ).astype(np.uint8)

        def stamp_twin(src_x: int, src_y: int, dst_x: int, dst_y: int, bw: int, bh: int, radius_clip: float) -> None:
            src = map_bgr[src_y : src_y + bh, src_x : src_x + bw]
            hsv_s = cv2.cvtColor(src, cv2.COLOR_BGR2HSV)
            fg = ((hsv_s[:, :, 2] > 68) | ((hsv_s[:, :, 1] > 42) & (hsv_s[:, :, 2] > 38))).astype(np.float32)
            sy, sx = np.mgrid[0:bh, 0:bw]
            fg *= (np.hypot(sx - bw / 2.0, sy - bh / 2.0) <= radius_clip).astype(np.float32)
            fg = cv2.dilate(fg, np.ones((3, 3), np.uint8), iterations=1)
            fg = cv2.GaussianBlur(fg, (3, 3), 0.7)
            lx, ly = dst_x - px1, dst_y - py1
            dst_roi = fixed_patch[ly : ly + bh, lx : lx + bw].astype(np.float32)
            blended = src.astype(np.float32) * fg[:, :, None] + dst_roi * (1.0 - fg[:, :, None])
            fixed_patch[ly : ly + bh, lx : lx + bw] = np.clip(blended, 0, 255).astype(np.uint8)

        if score_t > 0.65:
            stamp_twin(loc_t[0] - 5, loc_t[1] - 4, 1239 + dx - 5, 1330 + dy - 4, 35, 35, 16.5)
        if score_h > 0.65:
            stamp_twin(loc_h[0] - 8, loc_h[1] - 2, 1280 + dx - 8, 1331 + dy - 2, 33, 25, 16.0)

        cleaned[py1:py2, px1:px2] = fixed_patch

    # 2. Remove user custom pins, key icon, and live player position arrow via tone-matched base_map restoration
    # Each entry: (ref_cx_4600x3679, ref_cy_4600x3679, rx, ry)
    point_patches = [
        (1600, 652, 18.0, 23.0),  # custom white thumbtack #1 (west of 摇曳镇)
        (2170, 404, 18.0, 23.0),  # custom white thumbtack #2 (north of 水菱湖)
        (2770, 842, 22.0, 22.0),  # white key icon (小钥匙)
        (2491, 732, 17.5, 14.5),  # live yellow player arrow (safely above blue garage icon)
    ]
    for ref_cx, ref_cy, rx, ry in point_patches:
        pin_cx, pin_cy = ref_cx + dx, ref_cy + dy
        pad = 60
        bx1, by1 = max(0, pin_cx - pad), max(0, pin_cy - pad)
        bx2, by2 = min(w, pin_cx + pad), min(h, pin_cy + pad)
        M_pin = M.copy()
        M_pin[0, 2] -= bx1
        M_pin[1, 2] -= by1
        b_patch = cv2.warpAffine(base_bgr, M_pin, (bx2 - bx1, by2 - by1), flags=cv2.INTER_AREA)
        m_patch = cleaned[by1:by2, bx1:bx2].copy()
        py_g, px_g = np.mgrid[0 : (by2 - by1), 0 : (bx2 - bx1)]
        dist_p = np.hypot((px_g - (pin_cx - bx1)) / rx, (py_g - (pin_cy - by1)) / ry)
        p_hsv = cv2.cvtColor(m_patch, cv2.COLOR_BGR2HSV)
        p_ref = (dist_p > 1.35) & (dist_p < 2.8) & (p_hsv[:, :, 1] < 35)
        b_toned = b_patch.astype(np.float32)
        if p_ref.sum() > 30:
            for c in range(3):
                src_v = b_toned[:, :, c][p_ref]
                dst_v = m_patch[:, :, c].astype(np.float32)[p_ref]
                if src_v.std() > 1.5:
                    a, b_off = np.polyfit(src_v, dst_v, 1)
                    b_toned[:, :, c] = np.clip(b_toned[:, :, c] * a + b_off, 0, 255)
                else:
                    b_toned[:, :, c] = np.clip(b_toned[:, :, c] + (dst_v.mean() - src_v.mean()), 0, 255)
        alpha_p = np.clip((1.12 - dist_p) / 0.22, 0.0, 1.0)
        # Protect adjacent saturated permanent icons (e.g. blue garage below player arrow)
        if ref_cx == 2491 and ref_cy == 732:
            is_blue_garage = (p_hsv[:, :, 0] >= 90) & (p_hsv[:, :, 0] <= 130) & (p_hsv[:, :, 1] >= 60)
            alpha_p[is_blue_garage] = 0.0
        cleaned[by1:by2, bx1:bx2] = np.clip(
            b_toned * alpha_p[:, :, None] + m_patch.astype(np.float32) * (1.0 - alpha_p[:, :, None]),
            0,
            255,
        ).astype(np.uint8)

    # 3. Clean vertical HUD edge clips & staircase seam left of 异象管理局 (x ~ 2180..2365, y ~ 1880..2800)
    # 3a) Restore the one white HUD arc touching the island's southwest coastline (~2295, 2536) from base_bgr
    arc_x1, arc_y1, arc_x2, arc_y2 = 2255 + dx, 2515 + dy, 2345 + dx, 2575 + dy
    M_arc = M.copy()
    M_arc[0, 2] -= arc_x1
    M_arc[1, 2] -= arc_y1
    b_arc = cv2.warpAffine(base_bgr, M_arc, (arc_x2 - arc_x1, arc_y2 - arc_y1), flags=cv2.INTER_AREA).astype(np.float32)
    # Match dark tone of island coastline (shift base dark sea ~12 down toward ~1 while preserving coastline edge)
    b_arc = np.clip(b_arc - 10.0, 1.0, 255.0)
    m_arc = cleaned[arc_y1:arc_y2, arc_x1:arc_x2].astype(np.float32)
    # Mask specifically the bright HUD arc pixels (brightness > 26 inside that box) dilated slightly
    arc_bright = (m_arc.max(axis=2) > 26.0).astype(np.uint8) * 255
    arc_bright = cv2.dilate(arc_bright, np.ones((9, 9), np.uint8), iterations=1)
    arc_alpha = cv2.GaussianBlur(arc_bright.astype(np.float32) / 255.0, (9, 9), 2.5)
    cleaned[arc_y1:arc_y2, arc_x1:arc_x2] = np.clip(
        b_arc * arc_alpha[:, :, None] + m_arc * (1.0 - arc_alpha[:, :, None]), 0, 255
    ).astype(np.uint8)

    # 3b) Remove the remaining 4 white HUD arcs in empty sea left of 异象管理局
    sea_bgr = np.median(cleaned[2200 + dy : 2600 + dy, 450 + dx : 750 + dx].reshape(-1, 3), axis=0)
    hud_sea_mask = np.zeros((h, w), dtype=np.uint8)
    for rx1, ry1, rx2, ry2 in [
        (2240, 1915, 2350, 2080),  # top 2 white HUD arcs above 异象管理局
        (2240, 2605, 2375, 2780),  # bottom 2 white HUD arcs below 异象管理局
    ]:
        cv2.rectangle(hud_sea_mask, (rx1 + dx, ry1 + dy), (rx2 + dx, ry2 + dy), 255, -1)
    hud_sea_alpha = cv2.GaussianBlur(hud_sea_mask.astype(np.float32) / 255.0, (17, 17), 4.0)
    sea_layer = np.empty_like(cleaned, dtype=np.float32)
    sea_layer[:, :] = sea_bgr
    cleaned = np.clip(
        sea_layer * hud_sea_alpha[:, :, None] + cleaned.astype(np.float32) * (1.0 - hud_sea_alpha[:, :, None]),
        0,
        255,
    ).astype(np.uint8)

    # 3c) Smoothly harmonize any faint dark-gray sea-floor tile seams (BGR <= 15) across southern ocean
    seam_y1 = 1850 + dy
    seam_roi = cleaned[seam_y1:h, :].astype(np.float32)
    seam_max = seam_roi.max(axis=2)
    fog_w = np.clip((16.0 - seam_max) / 5.0, 0.0, 1.0)
    fog_w = cv2.GaussianBlur(fog_w, (9, 9), 2.0)
    bh_s = seam_roi.shape[0]
    wy_top = np.clip(np.arange(bh_s, dtype=np.float32) / 40.0, 0.0, 1.0)
    fog_w *= wy_top[:, None]
    cleaned[seam_y1:h, :] = np.clip(
        sea_bgr[None, None, :] * fog_w[:, :, None] + seam_roi * (1.0 - fog_w[:, :, None]), 0, 255
    ).astype(np.uint8)

    # 4. Remove western dusk-zone roads (雕羽岭盘山公路 + 洋葱头路) cleanly with deep sea color
    dusk_poly = np.array(
        [
            [0, 0],
            [1750 + dx, 0],
            [1680 + dx, 120 + dy],
            [1465 + dx, 180 + dy],
            [1445 + dx, 320 + dy],
            [1390 + dx, 620 + dy],
            [1290 + dx, 950 + dy],
            [1110 + dx, 1145 + dy],
            [945 + dx, 1285 + dy],
            [934 + dx, 1344 + dy],
            [982 + dx, 1445 + dy],
            [1035 + dx, 1550 + dy],
            [1086 + dx, 1636 + dy],
            [1146 + dx, 1656 + dy],
            [1160 + dx, 1672 + dy],
            [1112 + dx, 1706 + dy],
            [1030 + dx, 1738 + dy],
            [970 + dx, 1770 + dy],
            [915 + dx, 1835 + dy],
            [650 + dx, 1885 + dy],
            [0, 1885 + dy],
        ],
        dtype=np.int32,
    )
    dusk_mask = np.zeros((h, w), dtype=np.uint8)
    cv2.fillPoly(dusk_mask, [dusk_poly], 255)
    # Also remove lone single-frame off-screen player direction indicator in empty southeast sea (~3958, 2659)
    cv2.circle(dusk_mask, (3958 + dx, 2664 + dy), 58, 255, -1)
    dusk_alpha = cv2.GaussianBlur(dusk_mask.astype(np.float32) / 255.0, (21, 21), 5.0)
    sea_layer = np.empty_like(cleaned, dtype=np.float32)
    sea_layer[:, :] = sea_bgr
    cleaned = np.clip(
        sea_layer * dusk_alpha[:, :, None] + cleaned.astype(np.float32) * (1.0 - dusk_alpha[:, :, None]),
        0,
        255,
    ).astype(np.uint8)

    # 3. Save updated production WebP & update defaultFocusBox in map_meta.json
    rgb_out = cv2.cvtColor(cleaned, cv2.COLOR_BGR2RGB)
    Image.fromarray(rgb_out).save(map_path, format="WEBP", quality=quality, method=4)
    size_kb = round(map_path.stat().st_size / 1024.0, 1)

    gray_final = cv2.cvtColor(cleaned, cv2.COLOR_BGR2GRAY)
    road_pts = np.where(gray_final > 36)
    fx1 = max(0.0, float(np.percentile(road_pts[1], 2)) / w - 0.03)
    fx2 = min(1.0, float(np.percentile(road_pts[1], 97)) / w + 0.04)
    fy1 = max(0.0, float(np.percentile(road_pts[0], 2)) / h - 0.03)
    fy2 = min(1.0, float(np.percentile(road_pts[0], 95)) / h + 0.04)

    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    meta["fileSizeKB"] = size_kb
    meta["defaultFocusBox"] = {
        "x1": round(fx1, 4),
        "y1": round(fy1, 4),
        "x2": round(fx2, 4),
        "y2": round(fy2, 4),
    }
    meta_path.write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")

    if preview_path is not None:
        prev = cv2.resize(cleaned, (w // 2, h // 2), interpolation=cv2.INTER_AREA)
        cv2.imencode(".jpg", prev, [cv2.IMWRITE_JPEG_QUALITY, 90])[1].tofile(str(preview_path))

    return meta


def main() -> None:
    parser = argparse.ArgumentParser(description="精修海特洛市大地图（去除薄暮区外围道路与绿色任务提醒）")
    parser.add_argument("--map", type=Path, default=Path("assets/map/hethereau_map.webp"))
    parser.add_argument("--meta", type=Path, default=Path("assets/map/map_meta.json"))
    parser.add_argument("--base-map", type=Path, required=True, help="无漂移基准路网图路径")
    parser.add_argument("--preview", type=Path, default=None, help="可选预览图输出路径")
    args = parser.parse_args()

    meta = clean_hethereau_map(args.map, args.meta, args.base_map, preview_path=args.preview)
    print(json.dumps(meta, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
