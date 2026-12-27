"""
异环图寻（NTE Tuxun）本地开发与录题服务器。
- 仅监听 127.0.0.1:8765（不对外网暴露）
- 直接以项目根目录为静态站点根，支持 / (index.html) 与 /editor.html
- 提供 /api/panoramas、/api/spots (GET/POST) 供本地录题工作台读写 data/spots.json
"""

from __future__ import annotations

import functools
import http.server
import json
import mimetypes
import os
import socketserver
import tempfile
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
SPOTS_FILE = ROOT / "data" / "spots.json"
HOST = "127.0.0.1"
PORT = 8765

mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("application/json", ".json")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/javascript", ".mjs")


def _is_safe_rel_path(path_str: str) -> bool:
    if not isinstance(path_str, str) or not path_str.strip():
        return False
    if path_str.startswith("/") or path_str.startswith("\\") or ":" in path_str:
        return False
    parts = path_str.replace("\\", "/").split("/")
    if any(p in ("..", "") for p in parts):
        return False
    return parts[0] == "assets"


def validate_spots_payload(payload: Any) -> list[str]:
    """校验 spots.json 结构与安全边界；返回错误消息列表（空列表表示通过）。"""
    errors: list[str] = []
    if not isinstance(payload, dict):
        return ["顶层必须是 JSON 对象"]

    spots = payload.get("spots")
    if not isinstance(spots, list):
        return ["spots 字段必须是数组"]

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

        media_type = spot.get("mediaType", "pano360")
        if media_type not in ("pano360", "image"):
            errors.append(f"{prefix}.mediaType: 仅支持 pano360 或 image")

        image = spot.get("image")
        if not _is_safe_rel_path(image):
            errors.append(f"{prefix}.image: 必须是 assets/ 开头的安全相对路径（不能带前导 / 或 ..）")

        for axis in ("x", "y"):
            val = spot.get(axis)
            if not isinstance(val, (int, float)) or isinstance(val, bool) or not (0.0 <= float(val) <= 1.0):
                errors.append(f"{prefix}.{axis}: 必须是 [0, 1] 之间的数字")

        north = spot.get("northOffsetDeg", 0.0)
        if not isinstance(north, (int, float)) or isinstance(north, bool):
            errors.append(f"{prefix}.northOffsetDeg: 必须是数字")

        for pitch_key in ("minPitchDeg", "maxPitchDeg"):
            if pitch_key in spot and (
                not isinstance(spot[pitch_key], (int, float))
                or isinstance(spot[pitch_key], bool)
                or not (-90.0 <= float(spot[pitch_key]) <= 90.0)
            ):
                errors.append(f"{prefix}.{pitch_key}: 必须是 [-90, 90] 之间的数字")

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
    text = json.dumps(normalized, indent=2, ensure_ascii=False) + "\n"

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
        if clean_path == "/api/panoramas":
            self._send_json(200, {"panoramas": list_panoramas(ROOT)})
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
        if clean_path != "/api/spots":
            self._send_json(404, {"ok": False, "errors": ["未知接口"]})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(400, {"ok": False, "errors": ["无效 Content-Length"]})
            return
        if length <= 0 or length > 5 * 1024 * 1024:
            self._send_json(400, {"ok": False, "errors": ["请求体大小不合法"]})
            return

        body = self.rfile.read(length)
        try:
            payload = json.loads(body.decode("utf-8"))
        except Exception as exc:
            self._send_json(400, {"ok": False, "errors": [f"JSON 解析失败: {exc}"]})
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


def main() -> None:
    handler = functools.partial(DevServerHandler, directory=str(ROOT))
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer((HOST, PORT), handler) as httpd:
        print(f"NTE Tuxun 本地服务已启动: http://{HOST}:{PORT}/", flush=True)
        print(f"本地录题工作台: http://{HOST}:{PORT}/editor.html", flush=True)
        httpd.serve_forever()


if __name__ == "__main__":
    main()
