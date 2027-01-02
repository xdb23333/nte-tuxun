"""
云端投稿拉取、离线投稿包解包与本地自动拼图/定位 CLI（支持 --blind 防剧透盲审模式）。

用法示例：
  # 1. 查看云端待审投稿列表（--blind 隐藏备注防剧透）
  python tools/pull_submissions.py --list --blind

  # 2. 拉取全部待审投稿到 submissions/pending/，拉完后清理云端 D1 省空间
  python tools/pull_submissions.py --pull --delete-remote --blind

  # 3. 解包玩家离线导出的 .json 投稿包到 submissions/pending/
  python tools/pull_submissions.py --import-offline path/to/nte_tuxun_submission_xxx.json

  # 4. 对 submissions/pending/ 批量试拼 360° 全景 + 自动定坐标（--blind 不泄露坐标和备注）
  python tools/pull_submissions.py --process --blind

  # 5. 方案 B 绿灯自动入库（达标的直接写入 assets/panoramas/ + data/spots.json 并归档）
  python tools/pull_submissions.py --process --auto-import --blind

  # 6. 查看玩家单题吐槽排行榜（按吐槽数降序）或修复后清榜
  python tools/pull_submissions.py --feedback
  python tools/pull_submissions.py --clear-feedback spot_xxx
"""

from __future__ import annotations

import argparse
import base64
import datetime
import json
import os
import re
import secrets
import shutil
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
PENDING_DIR = ROOT / "submissions" / "pending"
STAGED_DIR = ROOT / "submissions" / "staged"
PROCESSED_DIR = ROOT / "submissions" / "processed"
REJECTED_DIR = ROOT / "submissions" / "rejected"
FEEDBACK_FILE = ROOT / "submissions" / "feedback.jsonl"
CONFIG_PATH = ROOT / "data" / "config.json"
SPOTS_FILE = ROOT / "data" / "spots.json"
PANORAMAS_DIR = ROOT / "assets" / "panoramas"
DEFAULT_MAP_PATH = ROOT / "assets" / "map" / "hethereau_map.webp"
TROLL_HINT_TEXT = "我在整你还想要提示？"

_FEEDBACK_CATEGORY_LABELS = {
    "coord_wrong": "📍位置/罗盘歪了",
    "pano_glitch": "🖼️全景穿帮/糊",
    "diff_wrong": "🎯难度标错",
    "hint_issue": "💡提示问题",
    "other": "💬其他吐槽",
}

_SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{2,80}$")
_DATA_URL_RE = re.compile(r"^data:image/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$", re.IGNORECASE)


def decode_data_url(data_url: str) -> tuple[str, bytes]:
    """解码图片 Data URL 并校验 JPEG/PNG/WebP 二进制魔法头。"""
    if not isinstance(data_url, str) or not data_url.strip():
        raise ValueError("图片 Data URL 为空")
    m = _DATA_URL_RE.match(data_url.strip())
    if not m:
        raise ValueError("不是合法的 JPEG/PNG/WebP Data URL")
    raw = base64.b64decode(m.group(2), validate=True)
    if len(raw) < 32:
        raise ValueError("图片字节过小")
    if raw[:3] == b"\xff\xd8\xff":
        return "jpg", raw
    if raw[:8] == b"\x89PNG\r\n\x1a\n":
        return "png", raw
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "webp", raw
    raise ValueError("图片二进制文件头校验失败")


def resolve_api_base(cli_api: str = "", config_path: Path = CONFIG_PATH) -> str:
    if cli_api and cli_api.strip():
        return cli_api.strip().rstrip("/")
    env_api = os.environ.get("NTE_SUBMIT_API", "").strip()
    if env_api:
        return env_api.rstrip("/")
    if config_path.exists():
        try:
            cfg = json.loads(config_path.read_text(encoding="utf-8"))
            base = str(cfg.get("submitApiBase", "") or "").strip()
            if base:
                return base.rstrip("/")
        except Exception:
            pass
    return ""


def _http_json(method: str, url: str, token: str, timeout: int = 30, body: dict[str, Any] | None = None) -> dict[str, Any]:
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
        "User-Agent": "nte-tuxun-pull-cli/1.0",
    }
    data_bytes = None
    if body is not None:
        data_bytes = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(
        url,
        data=data_bytes,
        method=method,
        headers=headers,
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw)
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {exc.code} {url}: {body[:300]}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"网络请求失败 {url}: {exc.reason}") from exc


def save_remote_submission_to_disk(
    detail_payload: dict[str, Any],
    pending_dir: Path = PENDING_DIR,
    force: bool = False,
) -> tuple[Path, dict[str, Any], bool]:
    """将 Worker /v1/admin/submissions/:id 返回的数据原子写入 submissions/pending/<sub_id>/。"""
    sub = detail_payload.get("submission")
    files = detail_payload.get("files")
    if not isinstance(sub, dict) or not isinstance(files, list):
        raise ValueError("云端投稿数据结构异常：缺少 submission 或 files")

    sub_id = str(sub.get("id", "")).strip()
    if not _SAFE_ID_RE.match(sub_id):
        raise ValueError(f"非法的投稿 ID: {sub_id!r}")

    sub_dir = pending_dir / sub_id
    meta_file = sub_dir / "meta.json"
    if meta_file.exists() and not force:
        existing = json.loads(meta_file.read_text(encoding="utf-8"))
        return sub_dir, existing, False

    frames_dir = sub_dir / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)

    frame_items = sorted(
        [f for f in files if isinstance(f, dict) and f.get("kind") == "frame"],
        key=lambda f: int(f.get("seq", 0)),
    )
    map_items = [f for f in files if isinstance(f, dict) and f.get("kind") == "map"]

    if len(frame_items) < 2:
        raise ValueError(f"投稿 {sub_id} 有效全景帧不足（{len(frame_items)} 帧）")

    frame_names: list[str] = []
    total_bytes = 0
    for idx, f in enumerate(frame_items, 1):
        ext, raw = decode_data_url(str(f.get("dataUrl", "")))
        fname = f"frame_{idx:02d}.{ext}"
        (frames_dir / fname).write_bytes(raw)
        frame_names.append(fname)
        total_bytes += len(raw)

    map_shot_name: str | None = None
    if map_items:
        m_ext, m_raw = decode_data_url(str(map_items[0].get("dataUrl", "")))
        map_shot_name = f"map_shot.{m_ext}"
        (sub_dir / map_shot_name).write_bytes(m_raw)
        total_bytes += len(m_raw)

    meta = {
        "id": sub_id,
        "status": sub.get("status", "pending"),
        "createdAt": sub.get("createdAt") or datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "mode": sub.get("mode", "new"),
        "remakeSpotId": sub.get("remakeSpotId") or None,
        "author": sub.get("author", "匿名摄影师"),
        "authorUrl": sub.get("authorUrl") or None,
        "difficulty": sub.get("difficulty", "normal"),
        "qualityTier": sub.get("qualityTier", "standard"),
        "sourceType": sub.get("sourceType", "video"),
        "uidMasked": bool(sub.get("uidMasked", True)),
        "blindReview": bool(sub.get("blindReview", True)),
        "spotTitle": str(sub.get("spotTitle", "") or ""),
        "note": str(sub.get("note", "") or ""),
        "frameCount": len(frame_names),
        "frames": frame_names,
        "mapShot": map_shot_name,
        "totalKB": round(total_bytes / 1024.0, 1),
        "pulledFromCloud": True,
    }
    meta_file.write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return sub_dir, meta, True


def import_offline_pack(pack_path: Path, pending_dir: Path = PENDING_DIR) -> tuple[Path, dict[str, Any]]:
    """将纯静态模式下玩家下载的离线 JSON 投稿包解包到 submissions/pending/<sub_id>/。"""
    raw = json.loads(pack_path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("离线投稿包必须是 JSON 对象")

    now = datetime.datetime.now(datetime.timezone.utc)
    sub_id = f"sub_{now.strftime('%Y%m%d_%H%M%S')}_{secrets.token_hex(3)}"
    frames_raw = raw.get("frames")
    if not isinstance(frames_raw, list) or len(frames_raw) < 4:
        raise ValueError("离线投稿包缺少足够的全景帧（至少 4 帧）")

    files: list[dict[str, Any]] = []
    for idx, data_url in enumerate(frames_raw, 1):
        files.append({"kind": "frame", "seq": idx, "dataUrl": data_url})
    if raw.get("mapShot"):
        files.append({"kind": "map", "seq": 0, "dataUrl": raw["mapShot"]})

    detail_like = {
        "submission": {
            "id": sub_id,
            "status": "pending",
            "createdAt": now.isoformat(),
            "mode": raw.get("mode", "new"),
            "remakeSpotId": raw.get("remakeSpotId") or None,
            "author": raw.get("author", "匿名摄影师"),
            "authorUrl": raw.get("authorUrl") or None,
            "difficulty": raw.get("difficulty", "normal"),
            "qualityTier": raw.get("qualityTier", "standard"),
            "sourceType": raw.get("sourceType", "video"),
            "uidMasked": bool(raw.get("uidMasked", True)),
            "blindReview": bool(raw.get("blindReview", True)),
            "spotTitle": str(raw.get("spotTitle", "") or ""),
            "note": str(raw.get("note", "") or ""),
        },
        "files": files,
    }
    sub_dir, meta, _ = save_remote_submission_to_disk(detail_like, pending_dir=pending_dir, force=True)
    return sub_dir, meta


def format_listing_line(meta: dict[str, Any], blind: bool = False) -> str:
    sub_id = meta.get("id", "unknown")
    author = meta.get("author", "匿名")
    diff = meta.get("difficulty", "normal")
    tier = meta.get("qualityTier", "standard")
    frames = meta.get("frameCount", 0)
    kb = meta.get("totalKB", 0)
    mode = meta.get("mode", "new")
    base = f"- {sub_id} | {author} | {mode}/{diff}/{tier} | {frames}帧 {kb}KB"
    if blind:
        return f"{base} | [盲审防剧透模式]"
    extra: list[str] = []
    if meta.get("remakeSpotId"):
        extra.append(f"重拍={meta['remakeSpotId']}")
    if meta.get("note"):
        extra.append(f"备注={meta['note']}")
    return f"{base} | {' · '.join(extra)}" if extra else base


def format_process_summary(
    meta: dict[str, Any],
    stitch_meta: dict[str, Any] | None,
    loc: dict[str, Any] | None,
    blind: bool = False,
) -> str:
    """生成处理结果摘要；blind=True 时严格隐藏坐标、朝向、原题 ID 与备注，防止剧透作者本人。"""
    sub_id = meta.get("id", "unknown")
    author = meta.get("author", "匿名")
    diff = meta.get("difficulty", "normal")
    lines = [f"[{sub_id}] 投稿人：{author} | 建议难度：{diff}"]

    if stitch_meta:
        w = stitch_meta.get("width", "?")
        h = stitch_meta.get("height", "?")
        used = (
            stitch_meta.get("usedFrames")
            or stitch_meta.get("sourceCount")
            or stitch_meta.get("frameCount")
            or "?"
        )
        cov = stitch_meta.get("horizontalCoverage")
        cov_str = f", 覆盖 {cov}%" if cov is not None else ""
        lines.append(f"  全景拼接：✅ 成功 ({w}x{h}, 有效帧 {used}{cov_str})")
    else:
        lines.append("  全景拼接：⚠️ 未执行或失败")

    if loc:
        inliers = loc.get("inliers", "?")
        if blind:
            lines.append(f"  地图定位：✅ 成功（匹配内点 {inliers}；坐标与朝向已防剧透隐藏）")
        else:
            x = loc.get("x")
            y = loc.get("y")
            arrow = loc.get("arrowHeadingDeg", loc.get("northOffsetDeg"))
            lines.append(f"  地图定位：✅ 成功 (x={x:.4f}, y={y:.4f}, 朝向={arrow}, 内点={inliers})")
    elif meta.get("mapShot"):
        lines.append("  地图定位：❌ 定位失败（建议人工核对位置截图）")
    else:
        lines.append("  地图定位：⏭ 无位置截图（重拍模式）")

    if not blind:
        if meta.get("spotTitle"):
            lines.append(f"  推荐标题：{meta['spotTitle']}")
        if meta.get("remakeSpotId"):
            lines.append(f"  重拍原题：{meta['remakeSpotId']}")
        if meta.get("note"):
            lines.append(f"  投稿备注：{meta['note']}")
    else:
        lines.append("  盲审保护：🙈 已屏蔽标题、坐标、备注与调试标注图，结果已安全写入 staged/result.json")

    return "\n".join(lines)


def evaluate_submission_gate(
    meta: dict[str, Any],
    stitch_meta: dict[str, Any] | None,
    loc: dict[str, Any] | None,
    existing_spot_ids: set[str] | None = None,
    min_inliers: int = 15,
    max_black_ratio: float = 0.04,
) -> tuple[str, str]:
    """
    方案 B 红绿灯自动质检门禁：
      - 'green' : 拼图与定位全部达标，可直接写入 data/spots.json 上线
      - 'yellow': 勉强可用但定位内点偏低或黑边略大，留 staged/ 人工看一眼
      - 'red'   : 拼图失败 / 定位失败 / 重拍原题不存在，自动归入 rejected/
    """
    if not stitch_meta:
        return "red", "全景拼接失败"

    used_frames = int(
        stitch_meta.get("usedFrames")
        or stitch_meta.get("sourceCount")
        or stitch_meta.get("frameCount")
        or 0
    )
    black_ratio = float(stitch_meta.get("blackRatio", 0.0) or 0.0)
    horiz_cov = stitch_meta.get("horizontalCoverage")
    hfov = stitch_meta.get("estimatedHFOVDeg")
    min_p = stitch_meta.get("minPitchDeg")
    max_p = stitch_meta.get("maxPitchDeg")
    ba_diverged = (
        (hfov is not None and (float(hfov) > 105.0 or float(hfov) < 55.0))
        or (min_p is not None and float(min_p) < -45.0)
        or (max_p is not None and float(max_p) > 45.0)
    )
    mode = str(meta.get("mode", "new"))

    if mode == "remake":
        target_id = str(meta.get("remakeSpotId") or "").strip()
        if existing_spot_ids is not None and target_id not in existing_spot_ids:
            return "red", f"找不到要重拍的原题 ID ({target_id})"
        if ba_diverged:
            return "yellow", f"3D 拼图视场/俯仰异常 (HFOV={hfov}, pitch=[{min_p},{max_p}])，建议改用 --mode ring 重拼"
        if used_frames < 6:
            return "yellow", f"重拍有效帧偏少 ({used_frames} 帧)，建议人工复核"
        if horiz_cov is not None and float(horiz_cov) < 92.0:
            return "yellow", f"重拍水平覆盖不足 ({horiz_cov}%)，建议人工复核"
        if black_ratio > max_black_ratio:
            return "yellow", f"重拍黑边比例偏高 ({black_ratio * 100:.1f}%)，建议人工复核"
        return "green", f"重拍画质达标（有效帧 {used_frames}）"

    # mode == 'new'
    if not loc:
        return "red", "大地图自动定位失败（未识别到玩家箭头或道路特征）"

    inliers = int(loc.get("inliers", 0) or 0)
    if inliers < 6:
        return "red", f"地图匹配内点数过低 ({inliers} < 6)"
    if ba_diverged:
        return "yellow", f"3D 拼图视场/俯仰异常 (HFOV={hfov}, pitch=[{min_p},{max_p}])，建议改用 --mode ring 重拼"
    if inliers < min_inliers:
        return "yellow", f"地图匹配内点数偏低 ({inliers} < {min_inliers})，建议在 editor.html 核对坐标"
    if used_frames < 6:
        return "yellow", f"全景有效帧偏少 ({used_frames} 帧)，建议人工看一眼接缝"
    if horiz_cov is not None and float(horiz_cov) < 92.0:
        return "yellow", f"全景水平覆盖不足 ({horiz_cov}%)，建议人工复核"
    if black_ratio > max_black_ratio:
        return "yellow", f"全景黑边偏高 ({black_ratio * 100:.1f}%)，建议人工复核"
    return "green", f"拼图与定位全绿（有效帧 {used_frames}，地图内点 {inliers}）"


def _build_auto_hints(meta: dict[str, Any]) -> tuple[list[str], str]:
    diff = str(meta.get("difficulty", "normal"))
    if diff == "troll":
        return [TROLL_HINT_TEXT, TROLL_HINT_TEXT], "玩家投稿整人点位，祝你好运～"

    note = str(meta.get("note", "") or "").strip()
    if note:
        h1 = note[:140]
        h2 = "结合四周建筑轮廓、招牌细节与顶部校准罗盘方向，在海特洛大地图上寻找对应街区吧～"
        return [h1, h2], note[:180]
    return [
        "转一圈观察四周的建筑风格、商店招牌、高架轨道或植被细节～",
        "结合顶部校准罗盘的正北朝向，在大地图里找对应的道路走向与传送锚点吧！",
    ], "玩家社区投稿点位，点击右上角结算反馈可随时提交修正建议。"


def auto_import_staged_submission(
    sub_dir: Path,
    staged_webp: Path,
    meta: dict[str, Any],
    stitch_meta: dict[str, Any] | None,
    loc: dict[str, Any] | None,
    *,
    spots_file: Path = SPOTS_FILE,
    panoramas_dir: Path = PANORAMAS_DIR,
    processed_dir: Path = PROCESSED_DIR,
    rejected_dir: Path = REJECTED_DIR,
    min_inliers: int = 15,
    blind: bool = False,
) -> tuple[str, str, str | None]:
    """
    按红绿灯门禁决定是否自动将投稿写入 data/spots.json：
      返回 (gate, reason, imported_spot_id)
    """
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    from tools.dev_server import save_spots_atomic

    if spots_file.exists():
        spots_payload = json.loads(spots_file.read_text(encoding="utf-8"))
    else:
        spots_payload = {"version": 1, "mapId": "hethereau_v1", "spots": []}
    spots_list: list[dict[str, Any]] = list(spots_payload.get("spots", []))
    existing_ids = {str(s.get("id", "")) for s in spots_list}

    gate, reason = evaluate_submission_gate(
        meta,
        stitch_meta,
        loc,
        existing_spot_ids=existing_ids,
        min_inliers=min_inliers,
    )

    sub_id = str(meta.get("id") or sub_dir.name)
    if gate == "red":
        rejected_dir.mkdir(parents=True, exist_ok=True)
        dest = rejected_dir / sub_id
        if dest.exists():
            shutil.rmtree(dest)
        if sub_dir.exists():
            shutil.move(str(sub_dir), str(dest))
        else:
            dest.mkdir(parents=True, exist_ok=True)
        (dest / "reject_reason.txt").write_text(f"{reason}\n", encoding="utf-8")
        return "red", reason, None

    if gate == "yellow":
        return "yellow", reason, None

    # gate == 'green' -> atomic import!
    if not staged_webp.exists():
        return "red", f"缺少已拼接的全景图文件: {staged_webp}", None

    panoramas_dir.mkdir(parents=True, exist_ok=True)
    mode = str(meta.get("mode", "new"))
    author = str(meta.get("author", "社区玩家")).strip()[:40] or "社区玩家"
    author_url = str(meta.get("authorUrl") or "").strip()
    quality_tier = str(meta.get("qualityTier", "standard"))
    if quality_tier not in ("standard", "hd", "4k"):
        quality_tier = "standard"

    min_p = float(stitch_meta.get("minPitchDeg", -22.0)) if stitch_meta else -22.0
    max_p = float(stitch_meta.get("maxPitchDeg", 22.0)) if stitch_meta else 22.0

    if mode == "remake":
        target_id = str(meta.get("remakeSpotId") or "").strip()
        target_spot = next((s for s in spots_list if s.get("id") == target_id), None)
        if target_spot is None:
            return "red", f"原题 {target_id} 不存在", None
        target_rel = str(target_spot.get("image") or f"assets/panoramas/{target_id}.webp")
        target_path = panoramas_dir / Path(target_rel).name
        shutil.copy2(staged_webp, target_path)
        target_spot["capturedBy"] = author
        target_spot["qualityTier"] = quality_tier
        if author_url.startswith("https://"):
            target_spot["authorUrl"] = author_url
        target_spot["minPitchDeg"] = round(min_p, 1)
        target_spot["maxPitchDeg"] = round(max_p, 1)
        spots_payload["spots"] = spots_list
        save_spots_atomic(spots_file, spots_payload)
        imported_id = target_id
    else:
        suffix = re.sub(r"[^a-zA-Z0-9_]", "", sub_id.replace("sub_", ""))[-14:].lstrip("_") or secrets.token_hex(4)
        spot_id = f"spot_comm_{suffix}"
        while spot_id in existing_ids:
            spot_id = f"spot_comm_{suffix}_{secrets.token_hex(2)}"

        dest_webp = panoramas_dir / f"{spot_id}.webp"
        shutil.copy2(staged_webp, dest_webp)

        custom_title = str(meta.get("spotTitle") or "").strip()[:48]
        title = custom_title if custom_title else f"海特洛街景 · {author}投稿"
        hints, hint_text = _build_auto_hints(meta)
        diff = str(meta.get("difficulty", "normal"))
        if diff not in ("easy", "normal", "hard", "troll"):
            diff = "normal"

        assert loc is not None
        north_deg = float(
            loc.get("suggestedNorthOffsetDeg", loc.get("northOffsetDeg", loc.get("arrowHeadingDeg", 0.0))) or 0.0
        )
        new_spot: dict[str, Any] = {
            "id": spot_id,
            "city": "hethereau",
            "title": title,
            "district": "",
            "difficulty": diff,
            "mediaType": "pano360",
            "image": f"assets/panoramas/{dest_webp.name}",
            "x": round(float(loc["x"]), 5),
            "y": round(float(loc["y"]), 5),
            "northOffsetDeg": round(north_deg, 1),
            "minPitchDeg": round(min_p, 1),
            "maxPitchDeg": round(max_p, 1),
            "discoveredBy": author,
            "capturedBy": author,
            "qualityTier": quality_tier,
            "hints": hints,
            "hint": hint_text,
            "tags": ["玩家投稿"],
        }
        if author_url.startswith("https://"):
            new_spot["authorUrl"] = author_url

        spots_list.append(new_spot)
        spots_payload["spots"] = spots_list
        save_spots_atomic(spots_file, spots_payload)
        imported_id = spot_id

    # Archive processed submission
    processed_dir.mkdir(parents=True, exist_ok=True)
    proc_dest = processed_dir / sub_id
    if proc_dest.exists():
        shutil.rmtree(proc_dest)
    if sub_dir.exists():
        shutil.move(str(sub_dir), str(proc_dest))

    if blind:
        return "green", f"{reason} → 已自动静默入库并归档（盲审隐藏 ID 与位置）", imported_id
    return "green", f"{reason} → 已自动入库 {imported_id} 并归档至 processed/", imported_id


def format_feedback_ranking(
    summary: list[dict[str, Any]],
    spots_by_id: dict[str, dict[str, Any]] | None = None,
) -> str:
    """将按吐槽数降序的反馈榜单格式化为终端易读表格。"""
    if not summary:
        return "✅ 当前暂无玩家反馈/吐槽记录，所有题目口碑良好！"

    spots_map = spots_by_id or {}
    lines = [f"📊 题目吐槽/反馈排行榜（共涉及 {len(summary)} 道题，按吐槽数降序）："]
    for idx, item in enumerate(summary, 1):
        sid = str(item.get("spotId", ""))
        cnt = int(item.get("totalCount", 0))
        sp = spots_map.get(sid, {})
        title = sp.get("title", "未在当前题库中找到")
        diff = sp.get("difficulty", "?")
        by_cat = item.get("byCategory") or {}
        cat_parts = [
            f"{_FEEDBACK_CATEGORY_LABELS.get(k, k)}×{v}"
            for k, v in sorted(by_cat.items(), key=lambda kv: -kv[1])
        ]
        lines.append(f"{idx:>2}. [{cnt} 次] {sid} ({diff}) - {title}")
        if cat_parts:
            lines.append(f"    分类：{' | '.join(cat_parts)}")
        for c in (item.get("recentComments") or [])[:3]:
            comment = str(c.get("comment", "")).strip()
            if comment:
                lines.append(f"    💬 「{comment}」")
    return "\n".join(lines)


def process_pending_submission(
    sub_dir: Path,
    staged_root: Path = STAGED_DIR,
    map_path: Path = DEFAULT_MAP_PATH,
    blind: bool = False,
    stitch_mode: str = "auto",
    auto_import: bool = False,
    min_inliers: int = 15,
) -> dict[str, Any]:
    """调用本地 stitch_pano 与 locate_from_map_shot 自动化处理单条投稿。"""
    meta_path = sub_dir / "meta.json"
    if not meta_path.exists():
        raise FileNotFoundError(f"缺少 meta.json: {sub_dir}")
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    sub_id = str(meta.get("id") or sub_dir.name)

    frames_dir = sub_dir / "frames"
    stage_dir = staged_root / sub_id
    stage_dir.mkdir(parents=True, exist_ok=True)
    out_webp = stage_dir / f"{sub_id}.webp"

    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    from tools.stitch_pano import stitch_360
    from tools.locate_from_map_shot import locate_player_on_map

    stitch_meta: dict[str, Any] | None = None
    loc: dict[str, Any] | None = None
    try:
        stitch_meta = stitch_360(
            input_dir=frames_dir,
            output_path=out_webp,
            save_debug=not blind,
            mode=stitch_mode,
        )
        # If 3D BA diverged (unrealistic HFOV or extreme pitch tilt), auto-fallback to ring mode
        if stitch_mode == "auto" and stitch_meta:
            hfov = stitch_meta.get("estimatedHFOVDeg")
            min_p = stitch_meta.get("minPitchDeg")
            max_p = stitch_meta.get("maxPitchDeg")
            if (
                (hfov is not None and (float(hfov) > 105.0 or float(hfov) < 55.0))
                or (min_p is not None and float(min_p) < -45.0)
                or (max_p is not None and float(max_p) > 45.0)
            ):
                print("  ⚠️ 检测到 3D BA 视场/俯仰发散，自动切换柱面 Ring 模式重拼...")
                stitch_meta = stitch_360(
                    input_dir=frames_dir,
                    output_path=out_webp,
                    save_debug=not blind,
                    mode="ring",
                )
    except Exception as exc:
        print(f"  ⚠️ 全景拼接异常: {exc}")

    map_shot_name = meta.get("mapShot")
    if stitch_meta and map_shot_name:
        map_shot_path = sub_dir / str(map_shot_name)
        if map_shot_path.exists():
            debug_out = None if blind else (stage_dir / "map_locate_debug.jpg")
            try:
                loc = locate_player_on_map(map_shot_path, map_path=map_path, debug_out=debug_out)
            except Exception as exc:
                print(f"  ⚠️ 地图定位异常: {exc}")

    result = {
        "id": sub_id,
        "processedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "blindMode": blind,
        "meta": meta,
        "stagedPanorama": str(out_webp),
        "stitchMeta": stitch_meta,
        "location": loc,
    }
    (stage_dir / "result.json").write_text(
        json.dumps(result, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    print(format_process_summary(meta, stitch_meta, loc, blind=blind))

    if auto_import:
        gate, reason, imported_id = auto_import_staged_submission(
            sub_dir,
            out_webp,
            meta,
            stitch_meta,
            loc,
            min_inliers=min_inliers,
            blind=blind,
        )
        icon = {"green": "🟢", "yellow": "🟡", "red": "🔴"}.get(gate, "•")
        print(f"  自动入库判定：{icon} [{gate.upper()}] {reason}")
        result["gate"] = gate
        result["gateReason"] = reason
        result["importedSpotId"] = imported_id

    return result


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="拉取云端投稿、自动红绿灯入库并查看玩家单题吐槽榜")
    p.add_argument("--api", default="", help="云端 Worker 域名，默认读 NTE_SUBMIT_API 或 data/config.json")
    p.add_argument("--token", default="", help="管理员 ADMIN_TOKEN，默认读环境变量 NTE_ADMIN_TOKEN")
    p.add_argument("--list", action="store_true", help="查看云端待审投稿列表")
    p.add_argument("--pull", action="store_true", help="拉取云端待审投稿到 submissions/pending/")
    p.add_argument("--delete-remote", action="store_true", help="拉取落盘成功后删除云端记录回收 D1 空间")
    p.add_argument("--force", action="store_true", help="覆盖本地已存在的同 ID 投稿目录")
    p.add_argument("--id", default="", help="仅操作指定的投稿 ID（如 sub_20261229_...）")
    p.add_argument("--import-offline", default="", help="解包玩家下载的离线投稿 .json 文件")
    p.add_argument("--process", action="store_true", help="对 submissions/pending/ 执行自动拼图与定位")
    p.add_argument("--auto-import", action="store_true", help="方案 B：配合 --process，绿灯达标自动写入 data/spots.json 并归档")
    p.add_argument("--min-inliers", type=int, default=15, help="绿灯自动入库所需的最低地图定位内点数（默认 15）")
    p.add_argument("--mode", default="auto", choices=("auto", "ring"), help="全景拼接模式（默认 auto）")
    p.add_argument("--blind", action="store_true", help="防剧透盲审模式：隐藏标题、坐标、朝向、备注与调试标注图")
    p.add_argument("--feedback", action="store_true", help="查看按吐槽数量降序排列的单题反馈排行榜")
    p.add_argument("--clear-feedback", default="", help="修复某道题后清空该 spot_id 的历史吐槽记录")
    p.add_argument("--reset-beta", action="store_true", help="公测前清空云端 D1 内测数据（必须同时传 --confirm）")
    p.add_argument("--reset-scope", default="all", choices=("all", "daily", "feedback", "submissions"), help="配合 --reset-beta 指定清理范围（默认 all）")
    p.add_argument("--confirm", action="store_true", help="危险操作二次确认开关（配合 --reset-beta 使用）")
    return p


def _load_spots_index(spots_file: Path = SPOTS_FILE) -> dict[str, dict[str, Any]]:
    if not spots_file.exists():
        return {}
    try:
        data = json.loads(spots_file.read_text(encoding="utf-8"))
        return {str(s["id"]): s for s in data.get("spots", []) if isinstance(s, dict) and s.get("id")}
    except Exception:
        return {}


def main(argv: list[str] | None = None) -> int:
    args = build_arg_parser().parse_args(argv)

    if not any((args.list, args.pull, args.import_offline, args.process, args.feedback, args.clear_feedback, args.reset_beta)):
        build_arg_parser().print_help()
        return 0

    if args.reset_beta:
        if not args.confirm:
            print("⚠️ 安全拦截：--reset-beta 会清空云端内测记录，请确认无误后额外追加 --confirm 参数执行。", file=sys.stderr)
            return 2
        api_base = resolve_api_base(args.api)
        token = (args.token or os.environ.get("NTE_ADMIN_TOKEN", "")).strip()
        if not api_base or not token:
            print("❌ 缺少云端接口地址或管理员令牌 NTE_ADMIN_TOKEN", file=sys.stderr)
            return 2
        scope_map = {
            "all": ["daily_scores", "spot_feedback", "submissions", "rate_limits"],
            "daily": ["daily_scores"],
            "feedback": ["spot_feedback"],
            "submissions": ["submissions", "rate_limits"],
        }
        res = _http_json(
            "POST",
            f"{api_base}/v1/admin/reset-beta",
            token,
            body={"confirm": "RESET_ALL_BETA_DATA", "scopes": scope_map[args.reset_scope]},
        )
        print(f"🧹 已清空云端内测数据：{', '.join(res.get('cleared', []))}")
        return 0

    if args.feedback:
        api_base = resolve_api_base(args.api)
        token = (args.token or os.environ.get("NTE_ADMIN_TOKEN", "")).strip()
        spots_map = _load_spots_index()
        if api_base and token:
            fb_data = _http_json("GET", f"{api_base}/v1/admin/feedback", token)
            print(format_feedback_ranking(fb_data.get("summary", []), spots_map))
        else:
            if str(ROOT) not in sys.path:
                sys.path.insert(0, str(ROOT))
            from tools.dev_server import summarize_local_feedback
            fb_data = summarize_local_feedback(FEEDBACK_FILE)
            print("（未配置云端 API/TOKEN，以下为本地 submissions/feedback.jsonl 统计）")
            print(format_feedback_ranking(fb_data.get("summary", []), spots_map))

    if args.clear_feedback:
        target_sid = args.clear_feedback.strip()
        api_base = resolve_api_base(args.api)
        token = (args.token or os.environ.get("NTE_ADMIN_TOKEN", "")).strip()
        if api_base and token:
            _http_json("DELETE", f"{api_base}/v1/admin/feedback/{urllib.parse.quote(target_sid)}", token)
            print(f"✅ 已清空云端题目 {target_sid} 的吐槽记录。")
        elif FEEDBACK_FILE.exists():
            kept = []
            for line in FEEDBACK_FILE.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                try:
                    if json.loads(line).get("spotId") != target_sid:
                        kept.append(line)
                except Exception:
                    kept.append(line)
            FEEDBACK_FILE.write_text("\n".join(kept) + ("\n" if kept else ""), encoding="utf-8")
            print(f"✅ 已清空本地题目 {target_sid} 的吐槽记录。")
        else:
            print("未找到需要清理的吐槽记录。")

    if args.import_offline:
        pack_path = Path(args.import_offline)
        sub_dir, meta = import_offline_pack(pack_path, pending_dir=PENDING_DIR)
        print(f"✅ 已解包离线投稿：{format_listing_line(meta, blind=args.blind)}")
        print(f"   本地目录：{sub_dir}")

    if args.list or args.pull:
        api_base = resolve_api_base(args.api)
        token = (args.token or os.environ.get("NTE_ADMIN_TOKEN", "")).strip()
        if not api_base:
            print("❌ 未配置云端接口地址，请传 --api、设置 NTE_SUBMIT_API 或填写 data/config.json 的 submitApiBase", file=sys.stderr)
            return 2
        if not token:
            print("❌ 缺少管理员令牌，请传 --token 或设置环境变量 NTE_ADMIN_TOKEN", file=sys.stderr)
            return 2

        qs = "?blind=1" if args.blind else ""
        list_data = _http_json("GET", f"{api_base}/v1/admin/submissions{qs}", token)
        items = list_data.get("submissions", [])
        if args.id:
            items = [it for it in items if it.get("id") == args.id]

        print(f"云端待审投稿：共 {len(items)} 条")
        for it in items:
            print(format_listing_line(it, blind=args.blind))

        if args.pull and items:
            pulled_count = 0
            for it in items:
                sub_id = str(it["id"])
                detail = _http_json(
                    "GET",
                    f"{api_base}/v1/admin/submissions/{urllib.parse.quote(sub_id)}",
                    token,
                )
                sub_dir, meta, written = save_remote_submission_to_disk(
                    detail,
                    pending_dir=PENDING_DIR,
                    force=args.force,
                )
                tag = "已拉取" if written else "本地已存在(跳过)"
                print(f"  [{tag}] {sub_dir.name} ({meta.get('frameCount')} 帧, {meta.get('totalKB')} KB)")
                pulled_count += 1
                if args.delete_remote:
                    _http_json(
                        "DELETE",
                        f"{api_base}/v1/admin/submissions/{urllib.parse.quote(sub_id)}",
                        token,
                    )
                    print(f"    🗑️ 已清理云端 D1 记录：{sub_id}")
            print(f"✅ 拉取完成，共处理 {pulled_count} 条投稿。")

    if args.process:
        if not PENDING_DIR.exists():
            print("submissions/pending/ 为空，无需处理。")
            return 0
        targets = sorted([d for d in PENDING_DIR.iterdir() if d.is_dir() and (d / "meta.json").exists()])
        if args.id:
            targets = [d for d in targets if d.name == args.id]
        if not targets:
            print("未找到待处理的本地投稿目录。")
            return 0
        for sub_dir in targets:
            process_pending_submission(
                sub_dir,
                staged_root=STAGED_DIR,
                map_path=DEFAULT_MAP_PATH,
                blind=args.blind,
                stitch_mode=args.mode,
                auto_import=args.auto_import,
                min_inliers=args.min_inliers,
            )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
