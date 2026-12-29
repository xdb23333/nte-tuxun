"""
异环街溜子之战·海特洛市 本地开发与录题服务器。
- 仅监听 127.0.0.1:8765（不对外网暴露）
- 直接以项目根目录为静态站点根，支持 / (index.html) 与 /editor.html
- 提供 /api/panoramas、/api/spots (GET/POST) 供本地录题工作台读写 data/spots.json
"""

from __future__ import annotations

import base64
import datetime
import functools
import http.server
import json
import math
import mimetypes
import os
import re
import secrets
import tempfile
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
SPOTS_FILE = ROOT / "data" / "spots.json"
SUBMISSIONS_DIR = ROOT / "submissions" / "pending"
FEEDBACK_FILE = ROOT / "submissions" / "feedback.jsonl"
HOST = "127.0.0.1"
PORT = 8765

mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("application/json", ".json")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/javascript", ".mjs")


def _is_safe_rel_path(path_str: Any) -> bool:
    if not isinstance(path_str, str) or not path_str.strip():
        return False
    if (
        path_str.startswith("/")
        or "\\" in path_str
        or ":" in path_str
        or "?" in path_str
        or "#" in path_str
        or any(ord(ch) < 32 for ch in path_str)
    ):
        return False
    parts = path_str.split("/")
    if any(p in (".", "..", "") for p in parts):
        return False
    return parts[0] == "assets"


def _is_finite_number(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(float(val))


def _is_safe_https_url(val: Any) -> bool:
    if not isinstance(val, str):
        return False
    s = val.strip()
    if not s:
        return True
    if len(s) > 300 or not s.startswith("https://"):
        return False
    return not any(ch.isspace() or ord(ch) < 32 for ch in s)


def is_allowed_post_request(host: str | None, origin: str | None, content_type: str | None) -> bool:
    """本地写盘接口 CSRF 防护：要求 localhost Host、合法 Origin（如有）及 JSON Content-Type。"""
    allowed_hosts = {f"{HOST}:{PORT}", f"localhost:{PORT}"}
    if not host or host.strip().lower() not in allowed_hosts:
        return False
    if origin is not None:
        allowed_origins = {f"http://{HOST}:{PORT}", f"http://localhost:{PORT}"}
        if origin.strip().lower() not in allowed_origins:
            return False
    if not content_type or not content_type.split(";", 1)[0].strip().lower() == "application/json":
        return False
    return True


def validate_spots_payload(payload: Any) -> list[str]:
    """校验 spots.json 结构与安全边界；返回错误消息列表（空列表表示通过）。"""
    errors: list[str] = []
    if not isinstance(payload, dict):
        return ["顶层必须是 JSON 对象"]

    version = payload.get("version", 1)
    if not isinstance(version, int) or isinstance(version, bool) or version < 1:
        errors.append("version: 必须是正整数")

    map_id = payload.get("mapId", "hethereau_v1")
    if not isinstance(map_id, str) or not map_id.strip():
        errors.append("mapId: 必须是非空字符串")

    spots = payload.get("spots")
    if not isinstance(spots, list):
        errors.append("spots 字段必须是数组")
        return errors

    seen_ids: set[str] = set()
    for idx, spot in enumerate(spots):
        prefix = f"spots[{idx}]"
        if not isinstance(spot, dict):
            errors.append(f"{prefix}: 必须是对象")
            continue

        sid = spot.get("id")
        if not isinstance(sid, str) or not sid.strip():
            errors.append(f"{prefix}.id: 不能为空")
        elif sid in seen_ids:
            errors.append(f"{prefix}.id: 存在重复 ID '{sid}'")
        else:
            seen_ids.add(sid)

        title = spot.get("title")
        if not isinstance(title, str) or not title.strip():
            errors.append(f"{prefix}.title: 不能为空")

        if "district" in spot and not isinstance(spot["district"], str):
            errors.append(f"{prefix}.district: 必须是字符串")
        if "city" in spot and (not isinstance(spot["city"], str) or not spot["city"].strip()):
            errors.append(f"{prefix}.city: 必须是非空字符串")
        if "hint" in spot and not isinstance(spot["hint"], str):
            errors.append(f"{prefix}.hint: 必须是字符串")
        if "hints" in spot:
            hints = spot["hints"]
            if (
                not isinstance(hints, list)
                or len(hints) > 5
                or not all(isinstance(h, str) and len(h) <= 300 for h in hints)
            ):
                errors.append(f"{prefix}.hints: 必须是最多 5 条、每条不超过 300 字的字符串数组")
        if "difficulty" in spot and spot["difficulty"] not in ("easy", "normal", "hard", "troll"):
            errors.append(f"{prefix}.difficulty: 仅支持 easy / normal / hard / troll")
        if "discoveredBy" in spot and (not isinstance(spot["discoveredBy"], str) or len(spot["discoveredBy"]) > 64):
            errors.append(f"{prefix}.discoveredBy: 必须是长度不超过 64 的字符串")
        if "capturedBy" in spot and (not isinstance(spot["capturedBy"], str) or len(spot["capturedBy"]) > 64):
            errors.append(f"{prefix}.capturedBy: 必须是长度不超过 64 的字符串")
        if "authorUrl" in spot and not _is_safe_https_url(spot["authorUrl"]):
            errors.append(f"{prefix}.authorUrl: 必须是安全的 https:// 链接或空字符串")
        if "qualityTier" in spot and spot["qualityTier"] not in ("standard", "hd", "4k"):
            errors.append(f"{prefix}.qualityTier: 仅支持 standard / hd / 4k")
        if "tags" in spot:
            tags = spot["tags"]
            if not isinstance(tags, list) or not all(isinstance(t, str) for t in tags):
                errors.append(f"{prefix}.tags: 必须是字符串数组")

        media_type = spot.get("mediaType", "pano360")
        if media_type not in ("pano360", "image", "photo"):
            errors.append(f"{prefix}.mediaType: 仅支持 pano360 / photo / image")

        image = spot.get("image")
        if not _is_safe_rel_path(image):
            errors.append(f"{prefix}.image: 必须是 assets/ 开头的安全相对路径（不能带前导 /、\\、? 或 ..）")

        for axis in ("x", "y"):
            val = spot.get(axis)
            if not _is_finite_number(val) or not (0.0 <= float(val) <= 1.0):
                errors.append(f"{prefix}.{axis}: 必须是 [0, 1] 之间的有限数字")

        north = spot.get("northOffsetDeg", 0.0)
        if not _is_finite_number(north):
            errors.append(f"{prefix}.northOffsetDeg: 必须是有限数字")

        min_p = spot.get("minPitchDeg")
        max_p = spot.get("maxPitchDeg")
        for pitch_key, pv in (("minPitchDeg", min_p), ("maxPitchDeg", max_p)):
            if pv is not None and (not _is_finite_number(pv) or not (-90.0 <= float(pv) <= 90.0)):
                errors.append(f"{prefix}.{pitch_key}: 必须是 [-90, 90] 之间的有限数字")
        if (
            min_p is not None
            and max_p is not None
            and _is_finite_number(min_p)
            and _is_finite_number(max_p)
            and float(min_p) >= float(max_p)
        ):
            errors.append(f"{prefix}.minPitchDeg: 必须小于 maxPitchDeg")

    return errors


def save_spots_atomic(target: Path, payload: dict[str, Any]) -> None:
    """校验后通过临时文件原子替换写入 spots.json，保证失败时不破坏原文件。"""
    errors = validate_spots_payload(payload)
    if errors:
        raise ValueError("; ".join(errors))

    normalized = {
        "version": int(payload.get("version", 1)),
        "mapId": str(payload.get("mapId", "hethereau_v1")),
        "spots": payload["spots"],
    }
    target.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(normalized, indent=2, ensure_ascii=False, allow_nan=False) + "\n"

    fd, tmp_path = tempfile.mkstemp(prefix="spots_", suffix=".tmp", dir=str(target.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp_path, target)
    except Exception:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)
        raise


def list_panoramas(root: Path) -> list[dict[str, Any]]:
    """扫描 assets/panoramas/*.webp 及同名 .json 拼接元数据。"""
    pano_dir = root / "assets" / "panoramas"
    if not pano_dir.exists():
        return []

    items: list[dict[str, Any]] = []
    for p in sorted(pano_dir.glob("*.webp")):
        meta: dict[str, Any] = {}
        meta_file = p.with_suffix(".json")
        if meta_file.exists():
            try:
                meta = json.loads(meta_file.read_text(encoding="utf-8"))
            except Exception:
                meta = {}
        items.append(
            {
                "id": p.stem,
                "image": f"assets/panoramas/{p.name}",
                "meta": meta,
            }
        )
    return items


_DATA_URL_RE = re.compile(r"^data:image/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$", re.IGNORECASE)
_SAFE_SPOT_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{2,64}$")


def _decode_image_data_url(data_url: Any, max_bytes: int) -> tuple[str | None, bytes | None, str | None]:
    if not isinstance(data_url, str) or not data_url:
        return None, None, "图片数据为空"
    m = _DATA_URL_RE.match(data_url.strip())
    if not m:
        return None, None, "仅支持 JPEG / PNG / WebP 格式的 Base64 图片"
    fmt = m.group(1).lower()
    b64_part = m.group(2)
    # Quick upper-bound check before decoding
    if len(b64_part) > int(max_bytes * 1.45) + 64:
        return None, None, f"单张图片超过体积限制（最大 {max_bytes // 1024} KB）"
    try:
        raw = base64.b64decode(b64_part, validate=True)
    except Exception:
        return None, None, "Base64 图片解码失败"
    if len(raw) < 64 or len(raw) > max_bytes:
        return None, None, f"图片体积异常（{len(raw)} 字节）"

    # Verify binary magic bytes to prevent spoofed payloads
    if raw[:3] == b"\xff\xd8\xff":
        ext = "jpg"
    elif raw[:8] == b"\x89PNG\r\n\x1a\n":
        ext = "png"
    elif len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        ext = "webp"
    else:
        return None, None, f"图片文件头与 {fmt} 格式不匹配"
    return ext, raw, None


def validate_and_save_submission(
    payload: Any,
    submissions_dir: Path = SUBMISSIONS_DIR,
) -> tuple[dict[str, Any] | None, list[str]]:
    """校验并原子落盘一条玩家投稿（视频抽帧/多图 + 大地图位置截图）到 submissions/pending/<sub_id>/。"""
    errors: list[str] = []
    if not isinstance(payload, dict):
        return None, ["投稿请求体必须是 JSON 对象"]

    mode = str(payload.get("mode", "new")).strip()
    if mode not in ("new", "remake"):
        errors.append("mode 必须是 new 或 remake")

    remake_spot_id = str(payload.get("remakeSpotId", "") or "").strip()
    if mode == "remake":
        if not _SAFE_SPOT_ID_RE.match(remake_spot_id):
            errors.append("4K 重拍模式必须提供合法的原题 ID (remakeSpotId)")
    elif remake_spot_id and not _SAFE_SPOT_ID_RE.match(remake_spot_id):
        errors.append("remakeSpotId 格式不合法")

    author = str(payload.get("author", "") or "").strip()
    if not author or len(author) > 40:
        errors.append("请填写 1～40 字以内的 B站昵称或署名")

    author_url = str(payload.get("authorUrl", "") or "").strip()
    if author_url and not _is_safe_https_url(author_url):
        errors.append("主页链接必须以 https:// 开头且不含空白或控制字符")

    difficulty = str(payload.get("difficulty", "normal")).strip()
    if difficulty not in ("easy", "normal", "hard", "troll"):
        errors.append("difficulty 必须是 easy / normal / hard / troll")

    quality_tier = str(payload.get("qualityTier", "standard")).strip()
    if quality_tier not in ("standard", "hd", "4k"):
        errors.append("qualityTier 必须是 standard / hd / 4k")

    source_type = str(payload.get("sourceType", "video")).strip()
    if source_type not in ("video", "images"):
        errors.append("sourceType 必须是 video 或 images")

    spot_title = str(payload.get("spotTitle", "") or "").strip()
    if len(spot_title) > 60:
        errors.append("点位标题不能超过 60 字")

    note = str(payload.get("note", "") or "").strip()
    if len(note) > 240:
        errors.append("备注说明不能超过 240 字")

    uid_masked = bool(payload.get("uidMasked", True))
    blind_review = bool(payload.get("blindReview", True))

    frames_raw = payload.get("frames")
    if not isinstance(frames_raw, list) or not (4 <= len(frames_raw) <= 24):
        errors.append("全景素材至少需要 4 帧、最多 24 帧（建议 10～16 帧）")
        frames_raw = []

    decoded_frames: list[tuple[str, bytes]] = []
    total_bytes = 0
    for idx, f_url in enumerate(frames_raw, 1):
        ext, raw, err = _decode_image_data_url(f_url, max_bytes=1536 * 1024)
        if err or ext is None or raw is None:
            errors.append(f"frames[{idx}]: {err}")
            if len(errors) >= 6:
                break
            continue
        decoded_frames.append((ext, raw))
        total_bytes += len(raw)

    map_shot_raw = payload.get("mapShot")
    decoded_map: tuple[str, bytes] | None = None
    if map_shot_raw:
        m_ext, m_raw, m_err = _decode_image_data_url(map_shot_raw, max_bytes=3 * 1024 * 1024)
        if m_err or m_ext is None or m_raw is None:
            errors.append(f"位置截图 mapShot: {m_err}")
        else:
            decoded_map = (m_ext, m_raw)
            total_bytes += len(m_raw)
    elif mode == "new":
        errors.append("投稿新点位必须上传 1 张包含黄色箭头的大地图位置截图")

    if total_bytes > 16 * 1024 * 1024:
        errors.append("单次投稿图片总大小不能超过 16 MB")

    if errors:
        return None, errors

    now_utc = datetime.datetime.now(datetime.timezone.utc)
    sub_id = f"sub_{now_utc.strftime('%Y%m%d_%H%M%S')}_{secrets.token_hex(3)}"
    submissions_dir.mkdir(parents=True, exist_ok=True)
    sub_dir = submissions_dir / sub_id
    frames_dir = sub_dir / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)

    frame_names: list[str] = []
    for idx, (ext, raw) in enumerate(decoded_frames, 1):
        fname = f"frame_{idx:02d}.{ext}"
        (frames_dir / fname).write_bytes(raw)
        frame_names.append(fname)

    map_shot_name = ""
    if decoded_map is not None:
        m_ext, m_raw = decoded_map
        map_shot_name = f"map_shot.{m_ext}"
        (sub_dir / map_shot_name).write_bytes(m_raw)

    meta = {
        "id": sub_id,
        "status": "pending",
        "createdAt": now_utc.isoformat(),
        "mode": mode,
        "remakeSpotId": remake_spot_id or None,
        "author": author,
        "authorUrl": author_url or None,
        "difficulty": difficulty,
        "qualityTier": quality_tier,
        "sourceType": source_type,
        "uidMasked": uid_masked,
        "blindReview": blind_review,
        "spotTitle": spot_title,
        "note": note,
        "frameCount": len(frame_names),
        "frames": frame_names,
        "mapShot": map_shot_name or None,
        "totalKB": round(total_bytes / 1024.0, 1),
    }
    (sub_dir / "meta.json").write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return meta, []


def list_pending_submissions(submissions_dir: Path = SUBMISSIONS_DIR) -> list[dict[str, Any]]:
    if not submissions_dir.exists():
        return []
    out: list[dict[str, Any]] = []
    for meta_file in sorted(submissions_dir.glob("*/meta.json"), reverse=True):
        try:
            out.append(json.loads(meta_file.read_text(encoding="utf-8")))
        except Exception:
            continue
    return out


_ALLOWED_FEEDBACK_CATEGORIES = {
    "coord_wrong",
    "pano_glitch",
    "diff_wrong",
    "hint_issue",
    "other",
}


def validate_and_save_feedback(
    payload: Any,
    feedback_file: Path = FEEDBACK_FILE,
) -> tuple[dict[str, Any] | None, list[str]]:
    """校验并追加一条本地单题反馈/吐槽记录到 submissions/feedback.jsonl。"""
    errors: list[str] = []
    if not isinstance(payload, dict):
        return None, ["反馈请求体必须是 JSON 对象"]

    spot_id = str(payload.get("spotId", "") or "").strip()
    if not _SAFE_SPOT_ID_RE.match(spot_id):
        errors.append("spotId 格式不合法")

    category = str(payload.get("category", "other") or "other").strip()
    if category not in _ALLOWED_FEEDBACK_CATEGORIES:
        errors.append("反馈分类不合法")

    comment = str(payload.get("comment", "") or "").strip()
    if len(comment) > 160:
        errors.append("吐槽说明不能超过 160 字")

    if errors:
        return None, errors

    record = {
        "spotId": spot_id,
        "category": category,
        "comment": comment,
        "createdAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    }
    feedback_file.parent.mkdir(parents=True, exist_ok=True)
    with feedback_file.open("a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")
    return record, []


def summarize_local_feedback(feedback_file: Path = FEEDBACK_FILE) -> dict[str, Any]:
    """按 spotId 聚合本地 feedback.jsonl，按吐槽数量降序返回。"""
    if not feedback_file.exists():
        return {"ok": True, "totalFeedback": 0, "spotCount": 0, "summary": []}

    rows: list[dict[str, Any]] = []
    for line in feedback_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rows.append(json.loads(line))
        except Exception:
            continue

    by_spot: dict[str, dict[str, Any]] = {}
    for r in reversed(rows):
        sid = str(r.get("spotId", ""))
        if not sid:
            continue
        entry = by_spot.get(sid)
        if entry is None:
            entry = {
                "spotId": sid,
                "totalCount": 0,
                "byCategory": {},
                "latestAt": r.get("createdAt", ""),
                "recentComments": [],
            }
            by_spot[sid] = entry
        entry["totalCount"] += 1
        cat = str(r.get("category", "other"))
        entry["byCategory"][cat] = entry["byCategory"].get(cat, 0) + 1
        if r.get("comment") and len(entry["recentComments"]) < 5:
            entry["recentComments"].append(
                {
                    "category": cat,
                    "comment": str(r["comment"]),
                    "createdAt": str(r.get("createdAt", "")),
                }
            )

    summary = sorted(
        by_spot.values(),
        key=lambda x: (-int(x["totalCount"]), str(x["latestAt"])),
    )
    return {
        "ok": True,
        "totalFeedback": len(rows),
        "spotCount": len(summary),
        "summary": summary,
    }


class DevServerHandler(http.server.SimpleHTTPRequestHandler):
    def _send_json(self, status: int, data: Any) -> None:
        raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self) -> None:
        clean_path = self.path.split("?", 1)[0]
        if clean_path.startswith(("/.git", "/assets/raw", "/.venv", "/submissions")):
            self.send_error(403, "Forbidden")
            return
        if clean_path == "/api/panoramas":
            self._send_json(200, {"panoramas": list_panoramas(ROOT)})
            return
        if clean_path == "/api/submissions":
            self._send_json(200, {"submissions": list_pending_submissions(SUBMISSIONS_DIR)})
            return
        if clean_path == "/api/feedback":
            self._send_json(200, summarize_local_feedback(FEEDBACK_FILE))
            return
        if clean_path == "/api/spots":
            if SPOTS_FILE.exists():
                try:
                    data = json.loads(SPOTS_FILE.read_text(encoding="utf-8"))
                except Exception as exc:
                    self._send_json(500, {"ok": False, "errors": [f"读取 spots.json 失败: {exc}"]})
                    return
            else:
                data = {"version": 1, "mapId": "hethereau_v1", "spots": []}
            self._send_json(200, data)
            return
        super().do_GET()

    def do_POST(self) -> None:
        clean_path = self.path.split("?", 1)[0]
        if clean_path not in ("/api/spots", "/api/submissions", "/api/feedback"):
            self._send_json(404, {"ok": False, "errors": ["未知接口"]})
            return

        if not is_allowed_post_request(
            host=self.headers.get("Host"),
            origin=self.headers.get("Origin"),
            content_type=self.headers.get("Content-Type"),
        ):
            self._send_json(403, {"ok": False, "errors": ["拒绝非本机或非 JSON 来源的写入请求"]})
            return

        max_len = 22 * 1024 * 1024 if clean_path == "/api/submissions" else 5 * 1024 * 1024
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(400, {"ok": False, "errors": ["无效 Content-Length"]})
            return
        if length <= 0 or length > max_len:
            self._send_json(400, {"ok": False, "errors": ["请求体大小不合法"]})
            return

        body = self.rfile.read(length)

        def _reject_non_finite(token: str) -> None:
            raise ValueError(f"不允许非有限数字常量: {token}")

        try:
            payload = json.loads(body.decode("utf-8"), parse_constant=_reject_non_finite)
        except Exception as exc:
            self._send_json(400, {"ok": False, "errors": [f"JSON 解析失败: {exc}"]})
            return

        if clean_path == "/api/feedback":
            rec, errors = validate_and_save_feedback(payload, FEEDBACK_FILE)
            if errors or rec is None:
                self._send_json(400, {"ok": False, "errors": errors})
                return
            self._send_json(201, {"ok": True, **rec})
            return

        if clean_path == "/api/submissions":
            meta, errors = validate_and_save_submission(payload, SUBMISSIONS_DIR)
            if errors or meta is None:
                self._send_json(400, {"ok": False, "errors": errors})
                return
            self._send_json(
                200,
                {
                    "ok": True,
                    "id": meta["id"],
                    "frameCount": meta["frameCount"],
                    "totalKB": meta["totalKB"],
                    "savedDir": f"submissions/pending/{meta['id']}",
                    "blindReview": meta["blindReview"],
                },
            )
            return

        errors = validate_spots_payload(payload)
        if errors:
            self._send_json(400, {"ok": False, "errors": errors})
            return

        try:
            save_spots_atomic(SPOTS_FILE, payload)
        except Exception as exc:
            self._send_json(500, {"ok": False, "errors": [f"写入失败: {exc}"]})
            return

        self._send_json(200, {"ok": True, "count": len(payload["spots"])})


class LocalThreadingServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True
    request_queue_size = 64


def main() -> None:
    handler = functools.partial(DevServerHandler, directory=str(ROOT))
    with LocalThreadingServer((HOST, PORT), handler) as httpd:
        print(f"异环街溜子之战·海特洛市 本地服务已启动: http://{HOST}:{PORT}/", flush=True)
        print(f"本地录题工作台: http://{HOST}:{PORT}/editor.html", flush=True)
        httpd.serve_forever()


if __name__ == "__main__":
    main()
