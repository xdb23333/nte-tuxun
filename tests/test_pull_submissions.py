import base64
import json
import tempfile
import unittest
from pathlib import Path

from tools.pull_submissions import (
    decode_data_url,
    format_listing_line,
    format_process_summary,
    import_offline_pack,
    resolve_api_base,
    save_remote_submission_to_disk,
)


def _make_fake_jpeg_data_url(size: int = 96) -> str:
    raw = bytearray(b"\x42" * size)
    raw[0:4] = b"\xff\xd8\xff\xe0"
    return "data:image/jpeg;base64," + base64.b64encode(bytes(raw)).decode("ascii")


def _make_fake_png_data_url(size: int = 96) -> str:
    raw = bytearray(b"\x24" * size)
    raw[0:8] = b"\x89PNG\r\n\x1a\n"
    return "data:image/png;base64," + base64.b64encode(bytes(raw)).decode("ascii")


class PullSubmissionsTests(unittest.TestCase):
    def test_decode_data_url_validates_magic_bytes(self):
        ext, raw = decode_data_url(_make_fake_jpeg_data_url(80))
        self.assertEqual(ext, "jpg")
        self.assertEqual(len(raw), 80)

        ext2, raw2 = decode_data_url(_make_fake_png_data_url(88))
        self.assertEqual(ext2, "png")
        self.assertEqual(len(raw2), 88)

        spoofed = "data:image/jpeg;base64," + base64.b64encode(b"NOT_A_JPEG" * 12).decode("ascii")
        with self.assertRaises(ValueError):
            decode_data_url(spoofed)

    def test_save_remote_submission_to_disk_writes_frames_map_and_meta(self):
        detail = {
            "submission": {
                "id": "sub_20261229_120000_abc123",
                "status": "pending",
                "createdAt": "2026-12-29T04:00:00Z",
                "mode": "new",
                "author": "海特洛摄影师",
                "authorUrl": "https://space.bilibili.com/123",
                "difficulty": "hard",
                "qualityTier": "4k",
                "sourceType": "video",
                "uidMasked": True,
                "blindReview": True,
                "note": "绝密机位备注",
            },
            "files": [
                {"kind": "frame", "seq": 1, "dataUrl": _make_fake_jpeg_data_url(120)},
                {"kind": "frame", "seq": 2, "dataUrl": _make_fake_jpeg_data_url(124)},
                {"kind": "frame", "seq": 3, "dataUrl": _make_fake_jpeg_data_url(128)},
                {"kind": "frame", "seq": 4, "dataUrl": _make_fake_jpeg_data_url(132)},
                {"kind": "map", "seq": 0, "dataUrl": _make_fake_png_data_url(160)},
            ],
        }
        with tempfile.TemporaryDirectory() as tmp:
            pending = Path(tmp)
            sub_dir, meta, written = save_remote_submission_to_disk(detail, pending_dir=pending)
            self.assertTrue(written)
            self.assertEqual(meta["frameCount"], 4)
            self.assertEqual(meta["mapShot"], "map_shot.png")
            self.assertTrue((sub_dir / "meta.json").exists())
            self.assertTrue((sub_dir / "map_shot.png").exists())
            self.assertEqual(len(list((sub_dir / "frames").glob("frame_*.jpg"))), 4)

            # Second pull without force skips cleanly
            _, _, written_again = save_remote_submission_to_disk(detail, pending_dir=pending, force=False)
            self.assertFalse(written_again)

    def test_import_offline_pack_unpacks_into_pending(self):
        pack = {
            "version": 1,
            "mode": "new",
            "author": "离线投稿人",
            "difficulty": "normal",
            "qualityTier": "hd",
            "sourceType": "video",
            "uidMasked": True,
            "blindReview": True,
            "note": "离线测试",
            "frames": [_make_fake_jpeg_data_url(100) for _ in range(4)],
            "mapShot": _make_fake_png_data_url(110),
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pack_file = root / "pack.json"
            pack_file.write_text(json.dumps(pack), encoding="utf-8")
            sub_dir, meta = import_offline_pack(pack_file, pending_dir=root / "pending")
            self.assertTrue(sub_dir.exists())
            self.assertEqual(meta["author"], "离线投稿人")
            self.assertEqual(meta["frameCount"], 4)
            self.assertEqual(meta["mapShot"], "map_shot.png")

    def test_blind_mode_redacts_coordinates_notes_and_remake_id(self):
        meta = {
            "id": "sub_20261229_120000_xyz789",
            "author": "神秘人",
            "difficulty": "troll",
            "qualityTier": "4k",
            "frameCount": 14,
            "totalKB": 1820.5,
            "mode": "remake",
            "remakeSpotId": "spot_secret_corner_99",
            "note": "就在海角广场后面的垃圾桶旁边",
            "mapShot": "map_shot.png",
        }
        stitch_meta = {"width": 4096, "height": 2048, "usedFrames": 14}
        loc = {"x": 0.5432, "y": 0.6789, "arrowHeadingDeg": 123.4, "inliers": 38}

        blind_line = format_listing_line(meta, blind=True)
        self.assertNotIn("垃圾桶", blind_line)
        self.assertNotIn("spot_secret_corner_99", blind_line)

        blind_summary = format_process_summary(meta, stitch_meta, loc, blind=True)
        self.assertIn("匹配内点 38", blind_summary)
        self.assertNotIn("0.5432", blind_summary)
        self.assertNotIn("0.6789", blind_summary)
        self.assertNotIn("123.4", blind_summary)
        self.assertNotIn("垃圾桶", blind_summary)
        self.assertNotIn("spot_secret_corner_99", blind_summary)

        open_summary = format_process_summary(meta, stitch_meta, loc, blind=False)
        self.assertIn("0.5432", open_summary)
        self.assertIn("垃圾桶", open_summary)
        self.assertIn("spot_secret_corner_99", open_summary)

    def test_resolve_api_base_reads_config_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "config.json"
            cfg.write_text(json.dumps({"submitApiBase": "https://tuxun-api.example.com/"}), encoding="utf-8")
            self.assertEqual(resolve_api_base("", config_path=cfg), "https://tuxun-api.example.com")
            self.assertEqual(resolve_api_base("https://override.test/", config_path=cfg), "https://override.test")


if __name__ == "__main__":
    unittest.main()
