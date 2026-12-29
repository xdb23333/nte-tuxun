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
"""

from __future__ import annotations

import argparse
import base64
import datetime
import json
import os
import re
import secrets
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
PENDING_DIR = ROOT / "submissions" / "pending"
STAGED_DIR = ROOT / "submissions" / "staged"
CONFIG_PATH = ROOT / "data" / "config.json"
DEFAULT_MAP_PATH = ROOT / "assets" / "map" / "hethereau_map.webp"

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


def _http_json(method: str, url: str, token: str, timeout: int = 30) -> dict[str, Any]:
    req = urllib.request.Request(
        url,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/json",
            "User-Agent": "nte-tuxun-pull-cli/1.0",
        },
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
        used = stitch_meta.get("usedFrames", stitch_meta.get("frameCount", "?"))
        lines.append(f"  全景拼接：✅ 成功 ({w}x{h}, 有效帧 {used})")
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
        if meta.get("remakeSpotId"):
            lines.append(f"  重拍原题：{meta['remakeSpotId']}")
        if meta.get("note"):
            lines.append(f"  投稿备注：{meta['note']}")
    else:
        lines.append("  盲审保护：🙈 已屏蔽坐标、备注与调试标注图，结果已安全写入 staged/result.json")

    return "\n".join(lines)


def process_pending_submission(
    sub_dir: Path,
    staged_root: Path = STAGED_DIR,
    map_path: Path = DEFAULT_MAP_PATH,
    blind: bool = False,
    stitch_mode: str = "auto",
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

    stitch_meta = stitch_360(
        input_dir=frames_dir,
        output_path=out_webp,
        save_debug=not blind,
        mode=stitch_mode,
    )

    loc: dict[str, Any] | None = None
    map_shot_name = meta.get("mapShot")
    if map_shot_name:
        map_shot_path = sub_dir / str(map_shot_name)
        if map_shot_path.exists():
            debug_out = None if blind else (stage_dir / "map_locate_debug.jpg")
            loc = locate_player_on_map(map_shot_path, map_path=map_path, debug_out=debug_out)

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
    return result


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="拉取云端投稿并自动拼图/定位（支持防剧透 --blind 盲审）")
    p.add_argument("--api", default="", help="云端 Worker 域名，默认读 NTE_SUBMIT_API 或 data/config.json")
    p.add_argument("--token", default="", help="管理员 ADMIN_TOKEN，默认读环境变量 NTE_ADMIN_TOKEN")
    p.add_argument("--list", action="store_true", help="查看云端待审投稿列表")
    p.add_argument("--pull", action="store_true", help="拉取云端待审投稿到 submissions/pending/")
    p.add_argument("--delete-remote", action="store_true", help="拉取落盘成功后删除云端记录回收 D1 空间")
    p.add_argument("--force", action="store_true", help="覆盖本地已存在的同 ID 投稿目录")
    p.add_argument("--id", default="", help="仅操作指定的投稿 ID（如 sub_20261229_...）")
    p.add_argument("--import-offline", default="", help="解包玩家下载的离线投稿 .json 文件")
    p.add_argument("--process", action="store_true", help="对 submissions/pending/ 执行自动拼图与定位")
    p.add_argument("--mode", default="auto", choices=("auto", "ring"), help="全景拼接模式（默认 auto）")
    p.add_argument("--blind", action="store_true", help="防剧透盲审模式：隐藏坐标、朝向、备注与调试标注图")
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_arg_parser().parse_args(argv)

    if not any((args.list, args.pull, args.import_offline, args.process)):
        build_arg_parser().print_help()
        return 0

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
            )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
