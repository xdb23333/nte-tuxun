"""
异环（NTE）360° 全景自动裁边与无缝拼接脚本
支持：
1. 自动识别游戏拍照模式自带的拍立得相框与底部 UID 水印并精确裁切
2. 屏蔽右下角半透明「异环」水印，减少拼缝伪影
3. 基于 OpenCV detail 管线执行全局 360° 闭环平差（Bundle Adjustment）与地平线水平校正
4. 使用 420° 扩展经度画布做曝光补偿 + 图割找缝 + 多频段融合，裁取中心 360° 实现零接缝闭环
5. 导出 WebP 全景图 + 垂直视野范围元数据 meta.json（供 Web 查看器限制俯仰角）
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image


def imread_unicode(path: Path) -> np.ndarray:
    data = np.fromfile(str(path), dtype=np.uint8)
    img = cv2.imdecode(data, cv2.IMREAD_COLOR)
    if img is None:
        raise RuntimeError(f"无法读取图像: {path}")
    return img


def imwrite_unicode(path: Path, img_bgr: np.ndarray, quality: int = 88) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    ext = path.suffix.lower()
    if ext == ".webp":
        rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)
        Image.fromarray(rgb).save(path, format="WEBP", quality=quality, method=4)
    elif ext in (".jpg", ".jpeg"):
        ok, buf = cv2.imencode(".jpg", img_bgr, [cv2.IMWRITE_JPEG_QUALITY, quality])
        if not ok:
            raise RuntimeError(f"编码失败: {path}")
        buf.tofile(str(path))
    else:
        ok, buf = cv2.imencode(ext or ".png", img_bgr)
        if not ok:
            raise RuntimeError(f"编码失败: {path}")
        buf.tofile(str(path))


def detect_inner_viewport(images: list[np.ndarray], inset: int = 4) -> tuple[int, int, int, int]:
    """
    利用多张旋转截图的跨帧像素标准差，自动识别固定不动的拍立得相框和底部 UID 栏，
    返回 (x1, y1, x2, y2) 有效游戏画幅坐标。
    """
    h, w = images[0].shape[:2]
    same_size = [im for im in images if im.shape[:2] == (h, w)]
    if len(same_size) < 2:
        return 0, 0, w, h

    stack = np.stack([im.astype(np.float32) for im in same_size], axis=0)
    # Per-pixel cross-frame variation
    std_map = np.std(stack, axis=0).mean(axis=2)  # (H, W)

    # Row/col is inside the live game viewport if a significant fraction of pixels vary across frames
    row_active = (std_map > 8.0).mean(axis=1) > 0.25
    col_active = (std_map > 8.0).mean(axis=0) > 0.25

    ys = np.where(row_active)[0]
    xs = np.where(col_active)[0]
    if len(ys) < h * 0.4 or len(xs) < w * 0.4:
        return 0, 0, w, h

    y1 = min(int(ys[0]) + inset, h - 2)
    y2 = max(int(ys[-1]) + 1 - inset, y1 + 1)
    x1 = min(int(xs[0]) + inset, w - 2)
    x2 = max(int(xs[-1]) + 1 - inset, x1 + 1)
    return x1, y1, x2, y2


def make_watermark_mask(h: int, w: int, mask_br_logo: bool = True) -> np.ndarray:
    """生成有效区域掩码：默认屏蔽右下角极小一块「异环」半透明水印。"""
    mask = np.full((h, w), 255, dtype=np.uint8)
    if mask_br_logo:
        # Logo sits near bottom-right (~8% width, ~8% height)
        lw = int(w * 0.085)
        lh = int(h * 0.085)
        mask[h - lh : h, w - lw : w] = 0
    return mask


def project_image_to_equirect_patch(
    img: np.ndarray,
    mask: np.ndarray,
    K: np.ndarray,
    R_cam_to_world: np.ndarray,
    W_eq: int,
    H_eq: int,
    pad_x: int,
    lon_shift_rad: float = 0.0,
) -> tuple[tuple[int, int], np.ndarray, np.ndarray] | None:
    """
    将单张图像按已知相机内参 K 和旋转矩阵 R (camera -> world) 投影到扩展等距柱状画布。
    扩展画布 x ∈ [0, W_eq + 2*pad_x)，对应经度 lon ∈ [-pi - pad_rad, +pi + pad_rad)。
    """
    h_in, w_in = img.shape[:2]
    R_world_to_cam = R_cam_to_world.T

    # Sample image perimeter + interior grid to find projected bounding box
    us = np.linspace(0, w_in - 1, 25)
    vs = np.linspace(0, h_in - 1, 17)
    uu, vv = np.meshgrid(us, vs)
    pts_pix = np.stack([uu.ravel(), vv.ravel(), np.ones(uu.size)], axis=0)  # (3, N)
    K_inv = np.linalg.inv(K)
    rays_cam = K_inv @ pts_pix  # (3, N)
    rays_world = R_cam_to_world @ rays_cam  # (3, N)
    norms = np.linalg.norm(rays_world, axis=0, keepdims=True)
    rays_world = rays_world / np.maximum(norms, 1e-8)

    # World convention (OpenCV): x right, y down, z forward
    lon = np.arctan2(rays_world[0], rays_world[2])  # [-pi, pi]
    lat = np.arcsin(np.clip(rays_world[1], -1.0, 1.0))  # [-pi/2, pi/2], +down

    # Shift longitude by lon_shift_rad (0, +2pi, or -2pi) for wrap-around handling
    # Unwrap angles continuously around their circular mean first
    mean_lon = math.atan2(float(np.sin(lon).mean()), float(np.cos(lon).mean()))
    lon_unwrapped = mean_lon + np.arctan2(np.sin(lon - mean_lon), np.cos(lon - mean_lon))
    lon_shifted = lon_unwrapped + lon_shift_rad

    W_ext = W_eq + 2 * pad_x
    x_coords = (lon_shifted + math.pi) / (2.0 * math.pi) * W_eq + pad_x
    y_coords = (lat + math.pi / 2.0) / math.pi * H_eq

    x_min = max(0, int(math.floor(float(x_coords.min()))) - 4)
    x_max = min(W_ext, int(math.ceil(float(x_coords.max()))) + 4)
    y_min = max(0, int(math.floor(float(y_coords.min()))) - 4)
    y_max = min(H_eq, int(math.ceil(float(y_coords.max()))) + 4)

    if x_max - x_min < 8 or y_max - y_min < 8:
        return None

    # Build inverse remap grid on [x_min:x_max, y_min:y_max]
    gx = np.arange(x_min, x_max, dtype=np.float32)
    gy = np.arange(y_min, y_max, dtype=np.float32)
    xx, yy = np.meshgrid(gx, gy)

    grid_lon = ((xx - pad_x) / float(W_eq)) * (2.0 * math.pi) - math.pi
    grid_lat = (yy / float(H_eq)) * math.pi - (math.pi / 2.0)

    cos_lat = np.cos(grid_lat)
    wx = cos_lat * np.sin(grid_lon)
    wy = np.sin(grid_lat)
    wz = cos_lat * np.cos(grid_lon)

    # Camera coords = R_world_to_cam @ world_ray
    cx = R_world_to_cam[0, 0] * wx + R_world_to_cam[0, 1] * wy + R_world_to_cam[0, 2] * wz
    cy = R_world_to_cam[1, 0] * wx + R_world_to_cam[1, 1] * wy + R_world_to_cam[1, 2] * wz
    cz = R_world_to_cam[2, 0] * wx + R_world_to_cam[2, 1] * wy + R_world_to_cam[2, 2] * wz

    front = cz > 1e-4
    inv_cz = np.where(front, 1.0 / np.maximum(cz, 1e-4), 0.0)
    map_x = (K[0, 0] * (cx * inv_cz) + K[0, 2]).astype(np.float32)
    map_y = (K[1, 1] * (cy * inv_cz) + K[1, 2]).astype(np.float32)

    # Mark pixels behind camera out-of-bounds
    map_x = np.where(front, map_x, -10.0).astype(np.float32)
    map_y = np.where(front, map_y, -10.0).astype(np.float32)

    warped_img = cv2.remap(
        img, map_x, map_y, interpolation=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0)
    )
    warped_mask = cv2.remap(
        mask, map_x, map_y, interpolation=cv2.INTER_NEAREST, borderMode=cv2.BORDER_CONSTANT, borderValue=0
    )

    # Tighten to non-empty mask region
    nz = cv2.findNonZero(warped_mask)
    if nz is None:
        return None
    bx, by, bw, bh = cv2.boundingRect(nz)
    if bw < 8 or bh < 8:
        return None

    return (
        (x_min + bx, y_min + by),
        warped_img[by : by + bh, bx : bx + bw],
        warped_mask[by : by + bh, bx : bx + bw],
    )


def fill_unmapped_zenith_nadir(pano_360: np.ndarray, mask_360: np.ndarray) -> np.ndarray:
    """用每列实拍边界的柔化延展颜色填补上下未拍区域与波浪缺口，彻底消除纯黑边。"""
    H_eq, W_eq = mask_360.shape
    valid = mask_360 > 0
    col_any = valid.any(axis=0)
    if not col_any.any():
        return pano_360.copy()

    top_y = valid.argmax(axis=0)
    bot_y = H_eq - 1 - valid[::-1, :].argmax(axis=0)
    if not col_any.all():
        xs_all = np.arange(W_eq)
        good_x = xs_all[col_any]
        top_y = np.interp(xs_all, good_x, top_y[col_any]).astype(np.int32)
        bot_y = np.interp(xs_all, good_x, bot_y[col_any]).astype(np.int32)

    xs = np.arange(W_eq)
    offsets = np.arange(4, 16, dtype=np.int32)
    top_ys = np.clip(top_y[None, :] + offsets[:, None], 0, H_eq - 1)
    bot_ys = np.clip(bot_y[None, :] - offsets[:, None], 0, H_eq - 1)
    top_edge = pano_360[top_ys, xs[None, :]].mean(axis=0).astype(np.float32)
    bot_edge = pano_360[bot_ys, xs[None, :]].mean(axis=0).astype(np.float32)

    pad = 96
    top_pad = np.concatenate([top_edge[-pad:], top_edge, top_edge[:pad]], axis=0)[None, :, :]
    bot_pad = np.concatenate([bot_edge[-pad:], bot_edge, bot_edge[:pad]], axis=0)[None, :, :]
    top_col = cv2.GaussianBlur(top_pad, (0, 0), 32)[0, pad : pad + W_eq]
    bot_col = cv2.GaussianBlur(bot_pad, (0, 0), 32)[0, pad : pad + W_eq]

    ys = np.arange(H_eq, dtype=np.float32)[:, None]
    mid_y = (top_y.astype(np.float32) + bot_y.astype(np.float32)) * 0.5
    is_top = ys < mid_y[None, :]
    invalid = ~valid

    pano_filled = pano_360.copy()
    top_denom = np.maximum(top_y.astype(np.float32), 1.0)[None, :]
    top_t = np.clip(ys / top_denom, 0.0, 1.0)
    top_fade = 0.42 + 0.58 * (top_t ** 1.35)
    top_img = np.clip(top_col[None, :, :] * top_fade[:, :, None], 0, 255).astype(np.uint8)

    bot_denom = np.maximum((H_eq - 1) - bot_y.astype(np.float32), 1.0)[None, :]
    bot_t = np.clip(((H_eq - 1) - ys) / bot_denom, 0.0, 1.0)
    bot_fade = 0.30 + 0.70 * (bot_t ** 1.35)
    bot_img = np.clip(bot_col[None, :, :] * bot_fade[:, :, None], 0, 255).astype(np.uint8)

    top_mask = invalid & is_top
    bot_mask = invalid & (~is_top)
    pano_filled[top_mask] = top_img[top_mask]
    pano_filled[bot_mask] = bot_img[bot_mask]

    near_valid = (cv2.dilate(valid.astype(np.uint8) * 255, np.ones((15, 15), np.uint8), iterations=1) > 0) & invalid
    if near_valid.any():
        blur_filled = cv2.GaussianBlur(pano_filled, (0, 0), 9)
        pano_filled[near_valid] = blur_filled[near_valid]
    return pano_filled


def stitch_cylindrical_ring(
    files: list[Path],
    cropped: list[np.ndarray],
    crop_box: tuple[int, int, int, int],
    output_path: Path,
    eq_width: int = 4096,
    quality: int = 88,
    save_debug: bool = True,
    f_init: float = 1020.0,
) -> dict:
    """
    柱面水平环专用兜底拼接模式：针对近景窄巷等存在轻度轨道视差的场景，
    锁定翻滚角与已知游戏相机焦距，只求解顺时针相邻帧的水平/垂直位移并强制 360° 闭合。
    """
    ch, cw = cropped[0].shape[:2]
    mask_in = make_watermark_mask(ch, cw, mask_br_logo=True)

    def warp_cyl(img: np.ndarray, mask: np.ndarray, f: float) -> tuple[np.ndarray, np.ndarray]:
        h, w = img.shape[:2]
        half_theta = math.atan(w / (2.0 * f))
        out_w = int(round(2.0 * f * half_theta))
        u = np.arange(out_w, dtype=np.float32) - out_w / 2.0
        v = np.arange(h, dtype=np.float32) - h / 2.0
        uu, vv = np.meshgrid(u, v)
        theta = uu / f
        map_x = (f * np.tan(theta) + w / 2.0).astype(np.float32)
        map_y = (vv / np.cos(theta) + h / 2.0).astype(np.float32)
        w_img = cv2.remap(img, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0))
        w_msk = cv2.remap(mask, map_x, map_y, cv2.INTER_NEAREST, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
        return w_img, w_msk

    print("[Ring模式] 正在将单帧投影至柱面并执行顺序平移闭环匹配...", flush=True)
    cyls = [warp_cyl(im, mask_in, f_init) for im in cropped]
    cy_h, cy_w = cyls[0][0].shape[:2]

    sift = cv2.SIFT_create(nfeatures=4000, contrastThreshold=0.018)
    clahe = cv2.createCLAHE(clipLimit=3.0, tileGridSize=(8, 8))
    kps_des = []
    for im, msk in cyls:
        small = cv2.resize(im, (cy_w // 2, cy_h // 2), interpolation=cv2.INTER_AREA)
        smask = cv2.resize(msk, (cy_w // 2, cy_h // 2), interpolation=cv2.INTER_NEAREST)
        gray = clahe.apply(cv2.cvtColor(small, cv2.COLOR_BGR2GRAY))
        kps_des.append(sift.detectAndCompute(gray, smask))

    bf = cv2.BFMatcher()
    # Precompute cylindrical middle-band grays for template-matching fallback on foliage/water scenes
    tm_y1, tm_y2 = int(cy_h * 0.16), int(cy_h * 0.84)
    tm_grays = [
        cv2.resize(
            cv2.cvtColor(im[tm_y1:tm_y2, :], cv2.COLOR_BGR2GRAY),
            (cy_w // 2, (tm_y2 - tm_y1) // 2),
            interpolation=cv2.INTER_AREA,
        )
        for im, _ in cyls
    ]

    shifts: list[tuple[float, float, int]] = []
    weak_pairs: list[str] = []
    for i in range(len(cyls)):
        j = (i + 1) % len(cyls)
        kp1, des1 = kps_des[i]
        kp2, des2 = kps_des[j]
        matches = bf.knnMatch(des1, des2, k=2)
        good = [m for m, n in matches if m.distance < 0.78 * n.distance]
        dxs = np.array([(kp1[m.queryIdx].pt[0] - kp2[m.trainIdx].pt[0]) * 2.0 for m in good], dtype=np.float32)
        dys = np.array([(kp1[m.queryIdx].pt[1] - kp2[m.trainIdx].pt[1]) * 2.0 for m in good], dtype=np.float32)
        best_inl, best_dx, best_dy = 0, 0.0, 0.0
        for k in range(len(good)):
            cx, cy = float(dxs[k]), float(dys[k])
            if abs(cy) > 120:
                continue
            if i < len(cyls) - 1 and cx < 100:
                continue
            inl = np.hypot(dxs - cx, dys - cy) < 24.0
            cnt = int(inl.sum())
            if cnt > best_inl:
                best_inl = cnt
                best_dx = float(np.median(dxs[inl]))
                best_dy = float(np.median(dys[inl]))

        used_tm = False
        if best_inl < 10 or abs(best_dy) > 45.0:
            # Take right-half strip of frame i (width 38%, vertical margin ±20px) and locate inside frame j
            g1, g2 = tm_grays[i], tm_grays[j]
            gh, gw = g1.shape
            vy = max(8, int(gh * 0.10))
            tx1, tx2 = int(gw * 0.48), int(gw * 0.88)
            tpl = g1[vy : gh - vy, tx1:tx2]
            if tpl.shape[0] >= 16 and tpl.shape[1] >= 32 and g2.shape[0] > tpl.shape[0] and g2.shape[1] > tpl.shape[1]:
                res_tm = cv2.matchTemplate(g2, tpl, cv2.TM_CCOEFF_NORMED)
                _, max_v, _, max_loc = cv2.minMaxLoc(res_tm)
                tm_dx = float(tx1 - max_loc[0]) * 2.0
                tm_dy = float(vy - max_loc[1]) * 2.0
                if max_v >= 0.35 and abs(tm_dy) <= 45.0 and (i == len(cyls) - 1 or 80.0 <= tm_dx <= cy_w * 0.82):
                    best_dx, best_dy = tm_dx, tm_dy
                    used_tm = True
        if best_inl < 10 and not used_tm and abs(best_dy) > 30.0:
            best_dy = 0.0
        tag = " [TM兜底]" if used_tm else ""
        print(f"      #{i+1} -> #{j+1}: inliers={best_inl}, dx={best_dx:+.1f}px, dy={best_dy:+.1f}px{tag}", flush=True)
        if best_inl < 10 and not used_tm:
            weak_pairs.append(f"#{i+1}->#{j+1} (inliers={best_inl})")
        shifts.append((best_dx, best_dy, best_inl))

    if weak_pairs:
        print(f"[警告] 以下相邻帧重叠不足或可能存在漏拍盲区: {', '.join(weak_pairs)}", flush=True)

    total_dx = max(sum(s[0] for s in shifts), float(cy_w))
    total_dy = sum(s[1] for s in shifts)
    cum_x, cum_y = [0.0], [0.0]
    for i in range(len(shifts) - 1):
        dx, dy, _ = shifts[i]
        dy_corr = dy - total_dy * (dx / total_dx)
        cum_x.append(cum_x[-1] + dx)
        cum_y.append(cum_y[-1] + dy_corr)

    W_cyl = int(round(total_dx))
    pad_x = int(round(cy_w * 0.5))
    W_ext = W_cyl + 2 * pad_x
    min_y = int(math.floor(min(cum_y)))
    max_y = int(math.ceil(max(cum_y))) + cy_h
    H_ext = max_y - min_y + 4

    use_count = len(cyls) - 1 if shifts[-1][2] >= 30 and abs(shifts[-1][0]) < cy_w * 0.4 else len(cyls)
    corners, wimgs, wmasks = [], [], []
    for idx in range(use_count):
        im, msk = cyls[idx]
        base_x, base_y = cum_x[idx], cum_y[idx] - min_y + 2
        for shift_x in (-W_cyl, 0, W_cyl):
            ix, iy = int(round(base_x + shift_x + pad_x)), int(round(base_y))
            if ix + cy_w <= 0 or ix >= W_ext:
                continue
            cx1, cx2 = max(0, -ix), min(cy_w, W_ext - ix)
            if cx2 - cx1 < 24:
                continue
            corners.append((ix + cx1, iy))
            wimgs.append(im[:, cx1:cx2])
            wmasks.append(msk[:, cx1:cx2])

    comp = cv2.detail.ExposureCompensator_createDefault(cv2.detail.ExposureCompensator_GAIN)
    comp.feed(corners, wimgs, wmasks)
    seam_scale = 0.2
    s_corners = [(int(round(x * seam_scale)), int(round(y * seam_scale))) for x, y in corners]
    s_imgs = [
        cv2.resize(im, (max(4, int(round(im.shape[1] * seam_scale))), max(4, int(round(im.shape[0] * seam_scale))))).astype(np.float32)
        for im in wimgs
    ]
    s_masks = [cv2.resize(m, (si.shape[1], si.shape[0]), interpolation=cv2.INTER_NEAREST) for m, si in zip(wmasks, s_imgs)]
    sf = cv2.detail_GraphCutSeamFinder("COST_COLOR")
    smasks = sf.find(s_imgs, s_corners, s_masks)

    blender = cv2.detail_MultiBandBlender(0, 5)
    blender.prepare((0, 0, W_ext, H_ext))
    for i in range(len(wimgs)):
        ic = wimgs[i].copy()
        comp.apply(i, corners[i], ic, wmasks[i])
        sm = cv2.resize(smasks[i], (ic.shape[1], ic.shape[0]), interpolation=cv2.INTER_LINEAR)
        blender.feed(ic.astype(np.int16), cv2.bitwise_and(wmasks[i], sm), corners[i])

    res, res_m = blender.blend(None, None)
    res = np.clip(res, 0, 255).astype(np.uint8)
    strip = res[:, pad_x : pad_x + W_cyl]
    strip_m = res_m[:, pad_x : pad_x + W_cyl]
    # Center frame #1 at horizontal midpoint (u = 0.5 -> yaw = 0°) to match 3D mode & auto-North convention
    roll_px = (W_cyl // 2) - (cy_w // 2)
    strip = np.roll(strip, roll_px, axis=1)
    strip_m = np.roll(strip_m, roll_px, axis=1)

    # Exact cylindrical -> 2:1 equirectangular remap using closed-ring focal length f_eff = W_cyl / (2*pi)
    H_eq = eq_width // 2
    f_eff = max(float(W_cyl) / (2.0 * math.pi), 200.0)
    y_horizon = (float(np.mean(cum_y[:use_count])) - float(min_y) + 2.0) + (cy_h / 2.0)

    pad_w = 2
    strip_wrap = np.concatenate([strip[:, -pad_w:], strip, strip[:, :pad_w]], axis=1)
    mask_wrap = np.concatenate([strip_m[:, -pad_w:], strip_m, strip_m[:, :pad_w]], axis=1)

    x_eq = (np.arange(eq_width, dtype=np.float32) + 0.5) * (float(W_cyl) / float(eq_width)) + float(pad_w) - 0.5
    lat = (0.5 - (np.arange(H_eq, dtype=np.float32) + 0.5) / float(H_eq)) * math.pi
    tan_lat = np.tan(np.clip(lat, -1.48, 1.48))
    y_cyl = y_horizon - f_eff * tan_lat
    y_cyl = np.where((y_cyl >= 0.0) & (y_cyl <= float(H_ext - 1)), y_cyl, -10.0).astype(np.float32)

    map_x = np.broadcast_to(x_eq[None, :], (H_eq, eq_width)).copy()
    map_y = np.broadcast_to(y_cyl[:, None], (H_eq, eq_width)).copy()
    pano_360 = cv2.remap(strip_wrap, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0))
    mask_360 = cv2.remap(mask_wrap, map_x, map_y, cv2.INTER_NEAREST, borderMode=cv2.BORDER_CONSTANT, borderValue=0)

    # Compute exact inner non-black pitch band (excluding wavy vertical drift margins)
    row_cov = (mask_360 > 0).mean(axis=1)
    full_rows = np.where(row_cov >= 0.998)[0]
    any_rows = np.where(row_cov > 0.01)[0]
    if len(full_rows) > 20:
        valid_top_px = int(full_rows[0]) + 4
        valid_bot_px = int(full_rows[-1]) - 4
    elif len(any_rows) > 20:
        valid_top_px = int(any_rows[0]) + 16
        valid_bot_px = int(any_rows[-1]) - 16
    else:
        valid_top_px = int(H_eq * 0.35)
        valid_bot_px = int(H_eq * 0.65)

    max_pitch_deg = 90.0 - (valid_top_px / float(H_eq)) * 180.0
    min_pitch_deg = 90.0 - (valid_bot_px / float(H_eq)) * 180.0
    vfov_rad = 2.0 * math.atan(ch / (2.0 * f_eff))

    pano_filled = fill_unmapped_zenith_nadir(pano_360, mask_360)
    imwrite_unicode(output_path, pano_filled, quality=quality)

    if save_debug:
        debug_path = output_path.with_name(output_path.stem + "_preview.jpg")
        s = min(1.0, 2400.0 / strip.shape[1])
        prev = cv2.resize(strip, (int(strip.shape[1] * s), int(strip.shape[0] * s)), interpolation=cv2.INTER_AREA)
        imwrite_unicode(debug_path, prev, quality=88)

    meta = {
        "image": output_path.name,
        "mode": "ring",
        "width": eq_width,
        "height": H_eq,
        "fileSizeKB": round(output_path.stat().st_size / 1024.0, 1),
        "sourceCount": len(files),
        "cropBox": list(crop_box),
        "estimatedHFOVDeg": round(math.degrees(2.0 * math.atan(cw / (2.0 * f_eff))), 1),
        "estimatedVFOVDeg": round(math.degrees(vfov_rad), 1),
        "horizontalCoverage": round(float(((mask_360 > 0).any(axis=0)).mean()) * 100.0, 2),
        "validTopPx": valid_top_px,
        "validBottomPx": valid_bot_px,
        "maxPitchDeg": round(max_pitch_deg, 1),
        "minPitchDeg": round(min_pitch_deg, 1),
        "weakPairs": weak_pairs,
    }
    output_path.with_suffix(".json").write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")
    print("\n=== 拼接完成报告 (Ring 兜底模式) ===")
    print(json.dumps(meta, indent=2, ensure_ascii=False))
    return meta


def stitch_360(
    input_dir: Path,
    output_path: Path,
    eq_width: int = 4096,
    work_width: int = 1440,
    quality: int = 88,
    save_debug: bool = True,
    mode: str = "auto",
) -> dict:
    files = sorted(
        [p for p in input_dir.iterdir() if p.suffix.lower() in (".png", ".jpg", ".jpeg", ".webp")]
    )
    if len(files) < 2:
        raise RuntimeError(f"至少需要 2 张截图，当前目录只有 {len(files)} 张: {input_dir}")

    print(f"[1/6] 读取 {len(files)} 张原始截图...")
    raw_imgs = [imread_unicode(p) for p in files]
    orig_h, orig_w = raw_imgs[0].shape[:2]

    x1, y1, x2, y2 = detect_inner_viewport(raw_imgs, inset=4)
    print(f"[2/6] 自动识别拍立得画幅: ({x1}, {y1}) -> ({x2}, {y2})，有效分辨率 {x2-x1}x{y2-y1}（原图 {orig_w}x{orig_h}）")

    cropped = [im[y1:y2, x1:x2] for im in raw_imgs]
    if mode == "ring":
        return stitch_cylindrical_ring(files, cropped, (x1, y1, x2, y2), output_path, eq_width, quality, save_debug)
    ch, cw = cropped[0].shape[:2]
    work_scale = min(1.0, work_width / float(cw))
    work_imgs = [
        cv2.resize(im, (int(round(cw * work_scale)), int(round(ch * work_scale))), interpolation=cv2.INTER_AREA)
        for im in cropped
    ]
    wh, ww = work_imgs[0].shape[:2]
    work_mask = make_watermark_mask(wh, ww, mask_br_logo=True)
    full_mask = make_watermark_mask(ch, cw, mask_br_logo=True)

    print(f"[3/6] 提取 SIFT 特征点并执行全局匹配 (工作尺寸 {ww}x{wh}, 启用 CLAHE 逆光增强)...")
    finder = cv2.SIFT_create(nfeatures=6000, contrastThreshold=0.02, edgeThreshold=12)
    clahe = cv2.createCLAHE(clipLimit=3.0, tileGridSize=(8, 8))
    features = []
    for i, im in enumerate(work_imgs):
        gray = cv2.cvtColor(im, cv2.COLOR_BGR2GRAY)
        enhanced = clahe.apply(gray)
        feat = cv2.detail.computeImageFeatures2(finder, enhanced, work_mask)
        features.append(feat)
        print(f"      #{i+1} {files[i].name}: {len(feat.getKeypoints())} 个特征点")

    matcher = cv2.detail_BestOf2NearestMatcher(False, 0.35)
    pairwise = matcher.apply2(features)
    matcher.collectGarbage()

    n = len(files)
    print("      关键配对置信度:")
    for i in range(n):
        j = (i + 1) % n
        m = pairwise[i * n + j]
        print(f"      #{i+1} <-> #{j+1}: inliers={m.num_inliers}, conf={m.confidence:.2f}")
    if n >= 3:
        for a, b in [(0, n - 2), (n - 1, 1)]:
            m = pairwise[a * n + b]
            print(f"      #{a+1} <-> #{b+1}: inliers={m.num_inliers}, conf={m.confidence:.2f}")

    indices = cv2.detail.leaveBiggestComponent(features, pairwise, 0.8)
    kept = [int(idx) for idx in indices.ravel()]
    print(f"      连通分量保留 {len(kept)}/{n} 张: {[k+1 for k in kept]}")
    if mode == "auto" and len(kept) < n:
        print(f"[自动兜底] 3D 全局匹配仅保留 {len(kept)}/{n} 张，自动切换柱面水平环模式 (ring)...", flush=True)
        return stitch_cylindrical_ring(files, cropped, (x1, y1, x2, y2), output_path, eq_width, quality, save_debug)
    if len(kept) < 2:
        raise RuntimeError("有效匹配的图片不足 2 张，请检查重叠度或降低阈值。")

    # Re-index kept subset
    if len(kept) < n:
        files = [files[k] for k in kept]
        cropped = [cropped[k] for k in kept]
        work_imgs = [work_imgs[k] for k in kept]
        features = [features[k] for k in kept]
        pairwise = matcher.apply2(features)
        matcher.collectGarbage()
        n = len(files)

    print("[4/6] 估计相机内参与 360° 闭环光束法平差 (Bundle Adjustment)...")
    estimator = cv2.detail_HomographyBasedEstimator()
    ok, cameras = estimator.apply(features, pairwise, None)
    if not ok:
        raise RuntimeError("相机初始姿态估计失败！")

    for cam in cameras:
        cam.R = cam.R.astype(np.float32)

    adjuster = cv2.detail_BundleAdjusterRay()
    adjuster.setConfThresh(0.8)
    refine_mask = np.zeros((3, 3), np.uint8)
    refine_mask[0, 0] = 1  # focal
    refine_mask[0, 1] = 0  # skew
    refine_mask[0, 2] = 0  # ppx
    refine_mask[1, 1] = 0  # aspect (keep 1.0!)
    refine_mask[1, 2] = 0  # ppy
    adjuster.setRefinementMask(refine_mask)
    ok, cameras = adjuster.apply(features, pairwise, cameras)
    if not ok:
        raise RuntimeError("光束法平差失败！")

    rmats = [np.copy(cam.R) for cam in cameras]
    cv2.detail.waveCorrect(rmats, cv2.detail.WAVE_CORRECT_HORIZ)
    for cam, R in zip(cameras, rmats):
        cam.R = R

    # Check estimated FOV and yaw angles
    focal_work = float(np.median([cam.focal for cam in cameras]))
    focal_full = focal_work / work_scale
    hfov_deg = math.degrees(2.0 * math.atan(cw / (2.0 * focal_full)))
    vfov_deg = math.degrees(2.0 * math.atan(ch / (2.0 * focal_full)))

    # In OpenCV detail, cam.R maps camera -> world directly (verify visually: clockwise pan => +yaw)
    yaws = []
    pitches = []
    for i, cam in enumerate(cameras):
        R_c2w = cam.R.astype(np.float64)
        fwd = R_c2w @ np.array([0.0, 0.0, 1.0], dtype=np.float64)
        yaw_deg = math.degrees(math.atan2(fwd[0], fwd[2]))
        pitch_deg = math.degrees(math.asin(np.clip(-fwd[1], -1.0, 1.0)))  # +up
        yaws.append(yaw_deg)
        pitches.append(pitch_deg)
        print(f"      #{i+1} {files[i].name}: focal={cam.focal/work_scale:.1f}px | yaw={yaw_deg:+.1f}° | pitch={pitch_deg:+.1f}°")

    print(f"      估算单帧视场角: HFOV ≈ {hfov_deg:.1f}°, VFOV ≈ {vfov_deg:.1f}°")

    # Sanity check Bundle Adjustment outputs: diverged focal or extreme pitch => clean fallback to ring mode
    focals_full = [cam.focal / work_scale for cam in cameras]
    min_f, max_f = min(focals_full), max(focals_full)
    max_abs_pitch = max(abs(p) for p in pitches) if pitches else 0.0
    ba_diverged = (
        min_f < 350.0
        or (max_f / max(min_f, 1.0)) > 1.85
        or max_abs_pitch > 26.0
        or not (45.0 <= hfov_deg <= 115.0)
    )
    if ba_diverged and mode == "auto":
        print(
            f"[自动兜底] 3D 平差结果异常 (focal={min_f:.0f}..{max_f:.0f}px, maxPitch={max_abs_pitch:.1f}°, HFOV={hfov_deg:.1f}°)，"
            f"自动切换柱面水平环模式 (ring)...",
            flush=True,
        )
        return stitch_cylindrical_ring(
            files,
            cropped,
            (x1, y1, x2, y2),
            output_path,
            eq_width,
            quality,
            save_debug,
        )

    # Re-center panorama so frame #1 faces yaw = 0° cleanly (keep horizon level)
    fwd0 = cameras[0].R.astype(np.float64) @ np.array([0.0, 0.0, 1.0], dtype=np.float64)
    yaw0 = math.atan2(fwd0[0], fwd0[2])
    cy0, sy0 = math.cos(-yaw0), math.sin(-yaw0)
    R_yaw_zero = np.array([[cy0, 0.0, sy0], [0.0, 1.0, 0.0], [-sy0, 0.0, cy0]], dtype=np.float64)

    H_eq = eq_width // 2
    pad_deg = 40.0
    pad_x = int(round(eq_width * (pad_deg / 360.0)))
    W_ext = eq_width + 2 * pad_x

    print(f"[5/6] 投影至 360° 扩展等距柱状画布 ({eq_width}x{H_eq}, 跨缝缓冲 ±{pad_deg:.0f}°)...")
    corners: list[tuple[int, int]] = []
    warped_imgs: list[np.ndarray] = []
    warped_masks: list[np.ndarray] = []
    warped_imgs_f: list[np.ndarray] = []

    for i, (im, cam) in enumerate(zip(cropped, cameras)):
        K = np.array(
            [
                [cam.focal / work_scale, 0.0, cw / 2.0],
                [0.0, cam.focal / work_scale, ch / 2.0],
                [0.0, 0.0, 1.0],
            ],
            dtype=np.float64,
        )
        R_world = R_yaw_zero @ cam.R.astype(np.float64)
        # Project across shifts -2pi, 0, +2pi so frames near ±180° appear seamlessly on BOTH sides
        for shift in (-2.0 * math.pi, 0.0, 2.0 * math.pi):
            patch = project_image_to_equirect_patch(
                im, full_mask, K, R_world, eq_width, H_eq, pad_x, lon_shift_rad=shift
            )
            if patch is None:
                continue
            corner, w_im, w_m = patch
            # Ignore tiny slivers far outside the main [0, W_ext) region
            if w_im.shape[1] < 24 or w_im.shape[0] < 24:
                continue
            corners.append(corner)
            warped_imgs.append(w_im)
            warped_masks.append(w_m)
            warped_imgs_f.append(w_im.astype(np.float32))

    print(f"      共生成 {len(warped_imgs)} 个投影图块（含 360° 跨缝镜像块），执行曝光补偿 + 图割找缝 + 多频段融合...")

    # Exposure compensation (global gain is fast O(N^3) vs GAIN_BLOCKS which can hang for minutes on 14+ large patches)
    compensator = cv2.detail.ExposureCompensator_createDefault(cv2.detail.ExposureCompensator_GAIN)
    compensator.feed(corners, warped_imgs, warped_masks)

    # Seam finding on downscaled masks/images (DpSeamFinder is 100x faster than GraphCut and never hangs on high-overlap frames)
    seam_scale = 0.25
    s_corners = [(int(round(x * seam_scale)), int(round(y * seam_scale))) for (x, y) in corners]
    s_imgs = [
        cv2.resize(im, (max(4, int(round(im.shape[1] * seam_scale))), max(4, int(round(im.shape[0] * seam_scale)))), interpolation=cv2.INTER_AREA).astype(np.float32)
        for im in warped_imgs
    ]
    s_masks = [
        cv2.resize(m, (s_im.shape[1], s_im.shape[0]), interpolation=cv2.INTER_NEAREST)
        for m, s_im in zip(warped_masks, s_imgs)
    ]
    seam_finder = cv2.detail_DpSeamFinder("COLOR")
    seam_masks_small = seam_finder.find(s_imgs, s_corners, s_masks)

    # Multi-band blending across full extended canvas
    blender = cv2.detail_MultiBandBlender(0, 5)
    blender.prepare((0, 0, W_ext, H_eq))

    for i in range(len(warped_imgs)):
        im_comp = warped_imgs[i].copy()
        compensator.apply(i, corners[i], im_comp, warped_masks[i])
        sm = cv2.resize(seam_masks_small[i], (im_comp.shape[1], im_comp.shape[0]), interpolation=cv2.INTER_LINEAR)
        blend_mask = cv2.bitwise_and(warped_masks[i], sm)
        blender.feed(im_comp.astype(np.int16), blend_mask, corners[i])

    result_ext, result_mask_ext = blender.blend(None, None)
    result_ext = np.clip(result_ext, 0, 255).astype(np.uint8)

    # Crop exact central 360° slice: [pad_x : pad_x + eq_width]
    pano_360 = result_ext[:, pad_x : pad_x + eq_width]
    mask_360 = result_mask_ext[:, pad_x : pad_x + eq_width]

    # Compute exact valid vertical band (where 100% of columns have valid pixels!)
    row_coverage = (mask_360 > 0).mean(axis=1)
    full_rows = np.where(row_coverage > 0.995)[0]
    any_rows = np.where(row_coverage > 0.05)[0]

    # Check horizontal 360° coverage across the middle band
    if len(any_rows) > 0:
        mid_y1 = int(any_rows[0] + (any_rows[-1] - any_rows[0]) * 0.25)
        mid_y2 = int(any_rows[0] + (any_rows[-1] - any_rows[0]) * 0.75)
        horiz_cov = float(((mask_360[mid_y1:mid_y2, :] > 0).any(axis=0)).mean())
    else:
        horiz_cov = 0.0

    if len(full_rows) > 20:
        valid_top_px = int(full_rows[0]) + 4
        valid_bot_px = int(full_rows[-1]) - 4
    else:
        valid_top_px = int(any_rows[0]) if len(any_rows) else int(H_eq * 0.3)
        valid_bot_px = int(any_rows[-1]) if len(any_rows) else int(H_eq * 0.7)

    # Convert pixel rows to pitch angles (+up, -down)
    # y=0 -> +90°, y=H_eq/2 -> 0°, y=H_eq -> -90°
    max_pitch_deg = 90.0 - (valid_top_px / float(H_eq)) * 180.0
    min_pitch_deg = 90.0 - (valid_bot_px / float(H_eq)) * 180.0

    # Fill uncaptured zenith/nadir and any wavy margins with soft blurred edge extension
    pano_filled = fill_unmapped_zenith_nadir(pano_360, mask_360)

    # Check seam continuity between column 0 and column W-1 inside valid band
    seam_diff = float(
        np.abs(
            pano_360[valid_top_px:valid_bot_px, 0].astype(np.float32)
            - pano_360[valid_top_px:valid_bot_px, -1].astype(np.float32)
        ).mean()
    )

    print(f"[6/6] 导出成品全景图: {output_path}")
    imwrite_unicode(output_path, pano_filled, quality=quality)

    # Save raw un-filled debug strip for inspection
    if save_debug:
        debug_path = output_path.with_name(output_path.stem + "_preview.jpg")
        # Crop strictly to active band for quick visual inspection
        y_a = max(0, int(any_rows[0]) - 20) if len(any_rows) else 0
        y_b = min(H_eq, int(any_rows[-1]) + 20) if len(any_rows) else H_eq
        preview = pano_360[y_a:y_b, :]
        # Resize to <=2400px wide for fast visual review
        if preview.shape[1] > 2400:
            s = 2400.0 / preview.shape[1]
            preview = cv2.resize(preview, (2400, int(round(preview.shape[0] * s))), interpolation=cv2.INTER_AREA)
        imwrite_unicode(debug_path, preview, quality=88)

    size_kb = round(output_path.stat().st_size / 1024.0, 1)
    meta = {
        "image": output_path.name,
        "width": eq_width,
        "height": H_eq,
        "fileSizeKB": size_kb,
        "sourceCount": len(files),
        "cropBox": [x1, y1, x2, y2],
        "estimatedHFOVDeg": round(hfov_deg, 1),
        "estimatedVFOVDeg": round(vfov_deg, 1),
        "horizontalCoverage": round(horiz_cov * 100.0, 2),
        "validTopPx": valid_top_px,
        "validBottomPx": valid_bot_px,
        "maxPitchDeg": round(max_pitch_deg, 1),
        "minPitchDeg": round(min_pitch_deg, 1),
        "wrapSeamMeanDiff": round(seam_diff, 2),
    }
    meta_path = output_path.with_suffix(".json")
    meta_path.write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")

    print("\n=== 拼接完成报告 ===")
    print(json.dumps(meta, indent=2, ensure_ascii=False))
    return meta


def main() -> None:
    parser = argparse.ArgumentParser(description="异环 360° 全景自动裁边与无缝拼接工具")
    parser.add_argument("input_dir", type=Path, help="包含一圈原始截图的目录")
    parser.add_argument("output", type=Path, help="输出全景图路径（建议 .webp）")
    parser.add_argument("--width", type=int, default=4096, help="输出等距柱状图宽度（默认 4096 -> 4096x2048）")
    parser.add_argument("--quality", type=int, default=88, help="WebP/JPEG 压缩质量（默认 88）")
    parser.add_argument(
        "--mode", choices=("auto", "3d", "ring"), default="auto", help="拼接模式：auto(默认优先3D失败转柱面环)、3d、ring"
    )
    args = parser.parse_args()

    stitch_360(args.input_dir, args.output, eq_width=args.width, quality=args.quality, mode=args.mode)


if __name__ == "__main__":
    main()
