import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tools.dev_server import list_panoramas, save_spots_atomic, validate_spots_payload


class TestDevServer(unittest.TestCase):
    def test_valid_payload_passes(self) -> None:
        payload = {
            "version": 1,
            "mapId": "hethereau_v1",
            "spots": [
                {
                    "id": "spot_01",
                    "title": "高架桥夕阳弯道",
                    "district": "米格尔区",
                    "mediaType": "pano360",
                    "image": "assets/panoramas/test_overpass.webp",
                    "x": 0.45,
                    "y": 0.52,
                    "northOffsetDeg": 120.0,
                    "minPitchDeg": -20.0,
                    "maxPitchDeg": 20.0,
                    "hint": "远处有雪山",
                    "difficulty": "troll",
                    "tags": ["高架桥", "夕阳"],
                }
            ],
        }
        self.assertEqual(validate_spots_payload(payload), [])

    def test_rejects_out_of_bounds_coords_and_path_traversal(self) -> None:
        bad = {
            "version": 1,
            "mapId": "hethereau_v1",
            "spots": [
                {
                    "id": "bad",
                    "title": "",
                    "district": "x",
                    "mediaType": "pano360",
                    "image": "../secret.webp",
                    "x": 1.2,
                    "y": -0.1,
                    "northOffsetDeg": 0,
                }
            ],
        }
        errs = validate_spots_payload(bad)
        self.assertTrue(any("image" in e for e in errs), errs)
        self.assertTrue(any("x" in e for e in errs), errs)
        self.assertTrue(any("y" in e for e in errs), errs)
        self.assertTrue(any("title" in e for e in errs), errs)

    def test_rejects_leading_slash_and_duplicate_ids(self) -> None:
        bad = {
            "version": 1,
            "mapId": "hethereau_v1",
            "spots": [
                {
                    "id": "dup",
                    "title": "t1",
                    "district": "d",
                    "mediaType": "pano360",
                    "image": "/assets/panoramas/a.webp",
                    "x": 0.5,
                    "y": 0.5,
                    "northOffsetDeg": 0,
                },
                {
                    "id": "dup",
                    "title": "t2",
                    "district": "d",
                    "mediaType": "pano360",
                    "image": "assets/panoramas/b.webp",
                    "x": 0.4,
                    "y": 0.4,
                    "northOffsetDeg": 0,
                },
            ],
        }
        errs = validate_spots_payload(bad)
        self.assertTrue(any("image" in e for e in errs), errs)
        self.assertTrue(any("重复" in e or "duplicate" in e.lower() for e in errs), errs)

    def test_atomic_save_preserves_file_on_invalid_payload(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "spots.json"
            p.write_text('{"version":1,"mapId":"hethereau_v1","spots":[]}', encoding="utf-8")
            with self.assertRaises(ValueError):
                save_spots_atomic(p, {"spots": "not-a-list"})
            self.assertEqual(json.loads(p.read_text(encoding="utf-8"))["spots"], [])

    def test_list_panoramas_finds_webp_and_sidecar_meta(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            pano_dir = root / "assets" / "panoramas"
            pano_dir.mkdir(parents=True)
            (pano_dir / "demo_spot.webp").write_bytes(b"RIFF")
            (pano_dir / "demo_spot.json").write_text(
                json.dumps({"minPitchDeg": -21.5, "maxPitchDeg": 20.5}), encoding="utf-8"
            )
            items = list_panoramas(root)
            self.assertEqual(len(items), 1)
            self.assertEqual(items[0]["id"], "demo_spot")
            self.assertEqual(items[0]["image"], "assets/panoramas/demo_spot.webp")
            self.assertEqual(items[0]["meta"]["minPitchDeg"], -21.5)

    def test_rejects_nan_infinity_bad_types_and_inverted_pitch(self) -> None:
        bad = {
            "version": "oops",
            "mapId": "",
            "spots": [
                {
                    "id": "s1",
                    "title": "ok",
                    "district": 123,
                    "mediaType": "pano360",
                    "image": "assets\\panoramas\\x.webp?v=1",
                    "x": 0.5,
                    "y": 0.5,
                    "northOffsetDeg": float("nan"),
                    "minPitchDeg": 15.0,
                    "maxPitchDeg": -15.0,
                    "tags": 123,
                    "hint": 456,
                }
            ],
        }
        errs = validate_spots_payload(bad)
        joined = " | ".join(errs)
        self.assertIn("version", joined)
        self.assertIn("mapId", joined)
        self.assertIn("northOffsetDeg", joined)
        self.assertIn("minPitchDeg", joined)
        self.assertIn("tags", joined)
        self.assertIn("hint", joined)
        self.assertIn("image", joined)

    def test_csrf_check_rejects_foreign_origin_and_non_json(self) -> None:
        from tools.dev_server import is_allowed_post_request

        self.assertTrue(
            is_allowed_post_request(
                host="127.0.0.1:8765",
                origin="http://127.0.0.1:8765",
                content_type="application/json; charset=utf-8",
            )
        )
        self.assertFalse(
            is_allowed_post_request(
                host="127.0.0.1:8765",
                origin="https://evil.example.com",
                content_type="application/json",
            )
        )
        self.assertFalse(
            is_allowed_post_request(
                host="127.0.0.1:8765",
                origin=None,
                content_type="text/plain",
            )
        )

    def test_validates_future_slot_metadata_and_rejects_unsafe_author_url(self) -> None:
        good = {
            "version": 1,
            "mapId": "hethereau_v1",
            "spots": [
                {
                    "id": "spot_future",
                    "title": "4K 重拍示范",
                    "city": "hethereau",
                    "mediaType": "photo",
                    "image": "assets/panoramas/test_overpass.webp",
                    "x": 0.5,
                    "y": 0.5,
                    "northOffsetDeg": 0,
                    "discoveredBy": "发现者",
                    "capturedBy": "摄影大佬",
                    "authorUrl": "https://space.bilibili.com/12345",
                    "qualityTier": "4k",
                    "hints": ["第一条提示", "第二条提示"],
                }
            ],
        }
        self.assertEqual(validate_spots_payload(good), [])

        bad = {
            "version": 1,
            "mapId": "hethereau_v1",
            "spots": [
                {
                    "id": "spot_bad_meta",
                    "title": "bad",
                    "city": "",
                    "mediaType": "pano360",
                    "image": "assets/panoramas/test_overpass.webp",
                    "x": 0.5,
                    "y": 0.5,
                    "authorUrl": "javascript:alert(1)",
                    "qualityTier": "8k_invalid",
                    "hints": "not-a-list",
                }
            ],
        }
        errs = " | ".join(validate_spots_payload(bad))
        self.assertIn("city", errs)
        self.assertIn("authorUrl", errs)
        self.assertIn("qualityTier", errs)
        self.assertIn("hints", errs)

    def test_validate_and_save_submission_persists_frames_and_map_shot(self) -> None:
        import base64
        from tools.dev_server import list_pending_submissions, validate_and_save_submission

        fake_jpeg = b"\xff\xd8\xff\xe0" + b"\x00" * 120 + b"\xff\xd9"
        jpeg_url = "data:image/jpeg;base64," + base64.b64encode(fake_jpeg).decode("ascii")
        fake_png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 120
        png_url = "data:image/png;base64," + base64.b64encode(fake_png).decode("ascii")

        with tempfile.TemporaryDirectory() as td:
            sub_root = Path(td) / "pending"
            payload = {
                "mode": "new",
                "author": "测试街溜子",
                "authorUrl": "https://space.bilibili.com/123456",
                "difficulty": "hard",
                "qualityTier": "4k",
                "sourceType": "video",
                "uidMasked": True,
                "blindReview": True,
                "note": "在游乐场西边找到的角落",
                "frames": [jpeg_url] * 6,
                "mapShot": png_url,
            }
            meta, errors = validate_and_save_submission(payload, sub_root)
            self.assertEqual(errors, [])
            self.assertIsNotNone(meta)
            assert meta is not None
            self.assertEqual(meta["frameCount"], 6)
            self.assertEqual(meta["mapShot"], "map_shot.png")
            self.assertTrue((sub_root / meta["id"] / "frames" / "frame_01.jpg").exists())
            self.assertTrue((sub_root / meta["id"] / "frames" / "frame_06.jpg").exists())
            self.assertTrue((sub_root / meta["id"] / "map_shot.png").exists())

            listed = list_pending_submissions(sub_root)
            self.assertEqual(len(listed), 1)
            self.assertEqual(listed[0]["id"], meta["id"])

            # Reject missing mapShot for new mode, spoofed magic header, and unsafe URL
            bad_payload = {
                "mode": "new",
                "author": "",
                "authorUrl": "javascript:alert(1)",
                "frames": ["data:image/jpeg;base64," + base64.b64encode(b"NOT_A_JPEG" * 20).decode("ascii")] * 4,
            }
            bad_meta, bad_errs = validate_and_save_submission(bad_payload, sub_root)
            self.assertIsNone(bad_meta)
            joined = " | ".join(bad_errs)
            self.assertIn("昵称", joined)
            self.assertIn("https://", joined)
            self.assertIn("文件头", joined)
            self.assertIn("位置截图", joined)

    def test_validate_and_summarize_local_feedback(self) -> None:
        from tools.dev_server import summarize_local_feedback, validate_and_save_feedback

        with tempfile.TemporaryDirectory() as td:
            fb_file = Path(td) / "feedback.jsonl"
            r1, e1 = validate_and_save_feedback(
                {"spotId": "spot_a", "category": "coord_wrong", "comment": "偏了两条街"},
                fb_file,
            )
            self.assertEqual(e1, [])
            self.assertIsNotNone(r1)
            validate_and_save_feedback({"spotId": "spot_a", "category": "pano_glitch", "comment": "有黑缝"}, fb_file)
            validate_and_save_feedback({"spotId": "spot_b", "category": "diff_wrong", "comment": ""}, fb_file)

            _, bad_errs = validate_and_save_feedback({"spotId": "../bad", "category": "invalid"}, fb_file)
            self.assertEqual(len(bad_errs), 2)

            summary = summarize_local_feedback(fb_file)
            self.assertEqual(summary["totalFeedback"], 3)
            self.assertEqual(summary["summary"][0]["spotId"], "spot_a")
            self.assertEqual(summary["summary"][0]["totalCount"], 2)
            self.assertEqual(summary["summary"][1]["spotId"], "spot_b")


if __name__ == "__main__":
    unittest.main()
