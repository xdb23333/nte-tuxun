import base64
import json
import tempfile
import unittest
from pathlib import Path

from tools.pull_submissions import (
    auto_import_staged_submission,
    decode_data_url,
    evaluate_submission_gate,
    format_feedback_ranking,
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

    def test_traffic_light_gate_and_auto_import_new_and_remake(self):
        # Gate checks (verify stitch_pano's real `sourceCount` + `horizontalCoverage` keys)
        g_green, _ = evaluate_submission_gate(
            {"mode": "new"}, {"sourceCount": 14, "horizontalCoverage": 100.0}, {"inliers": 28}, set()
        )
        self.assertEqual(g_green, "green")

        g_cov_low, _ = evaluate_submission_gate(
            {"mode": "new"}, {"sourceCount": 14, "horizontalCoverage": 80.0}, {"inliers": 28}, set()
        )
        self.assertEqual(g_cov_low, "yellow")

        g_ba_bad, _ = evaluate_submission_gate(
            {"mode": "new"},
            {"sourceCount": 14, "horizontalCoverage": 95.0, "estimatedHFOVDeg": 114.7, "minPitchDeg": -69.2, "maxPitchDeg": 47.5},
            {"inliers": 66},
            set(),
        )
        self.assertEqual(g_ba_bad, "yellow")

        g_yellow, _ = evaluate_submission_gate(
            {"mode": "new"}, {"usedFrames": 12, "blackRatio": 0.0}, {"inliers": 9}, set()
        )
        self.assertEqual(g_yellow, "yellow")

        g_red, _ = evaluate_submission_gate(
            {"mode": "new"}, {"usedFrames": 12, "blackRatio": 0.0}, None, set()
        )
        self.assertEqual(g_red, "red")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            spots_file = root / "spots.json"
            panoramas_dir = root / "panoramas"
            processed_dir = root / "processed"
            rejected_dir = root / "rejected"
            sub_dir = root / "pending" / "sub_20261229_120000_aa11bb"
            sub_dir.mkdir(parents=True)
            staged_webp = root / "staged.webp"
            staged_webp.write_bytes(b"RIFF\x24\x00\x00\x00WEBP" + b"\x00" * 40)

            meta_new = {
                "id": "sub_20261229_120000_aa11bb",
                "mode": "new",
                "author": "社区摄影师",
                "authorUrl": "https://space.bilibili.com/999",
                "difficulty": "troll",
                "qualityTier": "4k",
                "spotTitle": "隐秘红砖死角",
                "note": "绝对猜不到",
            }
            gate, _, spot_id = auto_import_staged_submission(
                sub_dir,
                staged_webp,
                meta_new,
                {"usedFrames": 14, "blackRatio": 0.0, "minPitchDeg": -24.0, "maxPitchDeg": 24.0},
                {"x": 0.42, "y": 0.51, "northOffsetDeg": 35.0, "inliers": 25},
                spots_file=spots_file,
                panoramas_dir=panoramas_dir,
                processed_dir=processed_dir,
                rejected_dir=rejected_dir,
                blind=True,
            )
            self.assertEqual(gate, "green")
            self.assertIsNotNone(spot_id)
            saved = json.loads(spots_file.read_text(encoding="utf-8"))
            self.assertEqual(len(saved["spots"]), 1)
            sp = saved["spots"][0]
            self.assertEqual(sp["title"], "隐秘红砖死角")
            self.assertEqual(sp["discoveredBy"], "社区摄影师")
            # Troll spot must preserve canonical sass hints
            self.assertEqual(sp["hints"], ["我在整你还想要提示？", "我在整你还想要提示？"])
            self.assertTrue((processed_dir / "sub_20261229_120000_aa11bb").exists())

            # Remake mode upgrades capturedBy while keeping original discoveredBy
            sub_remake = root / "pending" / "sub_20261229_130000_cc22dd"
            sub_remake.mkdir(parents=True)
            gate2, _, spot_id2 = auto_import_staged_submission(
                sub_remake,
                staged_webp,
                {
                    "id": "sub_20261229_130000_cc22dd",
                    "mode": "remake",
                    "remakeSpotId": spot_id,
                    "author": "5090大佬",
                    "qualityTier": "4k",
                },
                {"usedFrames": 14, "blackRatio": 0.0, "minPitchDeg": -28.0, "maxPitchDeg": 28.0},
                None,
                spots_file=spots_file,
                panoramas_dir=panoramas_dir,
                processed_dir=processed_dir,
                rejected_dir=rejected_dir,
            )
            self.assertEqual(gate2, "green")
            self.assertEqual(spot_id2, spot_id)
            saved2 = json.loads(spots_file.read_text(encoding="utf-8"))
            self.assertEqual(saved2["spots"][0]["discoveredBy"], "社区摄影师")
            self.assertEqual(saved2["spots"][0]["capturedBy"], "5090大佬")

    def test_format_feedback_ranking_shows_counts_categories_and_comments(self):
        text = format_feedback_ranking(
            [
                {
                    "spotId": "spot_01",
                    "totalCount": 5,
                    "byCategory": {"coord_wrong": 3, "pano_glitch": 2},
                    "recentComments": [{"comment": "标点偏了一条街"}],
                }
            ],
            {"spot_01": {"title": "海角广场", "difficulty": "easy"}},
        )
        self.assertIn("[5 次]", text)
        self.assertIn("海角广场", text)
        self.assertIn("标点偏了一条街", text)


if __name__ == "__main__":
    unittest.main()
