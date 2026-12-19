"""End-to-end regression suite for signaling capture reliability & decoder updates."""
import importlib.util
import io
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import unittest


DECODER_PATH = (
    Path(__file__).resolve().parent.parent
    / "rootfs-overlay"
    / "usr"
    / "libexec"
    / "u60-signaling-decode.py"
)
C_SRC = Path(__file__).with_name("signaling-improvements-regression.c").resolve()


def _load_decoder():
    spec = importlib.util.spec_from_file_location("u60_signaling_decode", DECODER_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class SignalingImprovementsTest(unittest.TestCase):
    def _run_c_suite(self, extra_flags=()):
        with tempfile.TemporaryDirectory() as td:
            folder = Path(td)
            binary = folder / "test-sig-improvements"
            cmd = [
                os.environ.get("CC", "cc"),
                "-std=c11",
                "-Wall",
                "-Wextra",
                *shlex.split(os.environ.get("CFLAGS", "")),
                *extra_flags,
                str(C_SRC),
                "-o",
                str(binary),
                "-ldl",
                "-lm",
                "-pthread",
            ]
            subprocess.run(cmd, check=True)
            jsonl = folder / "out.jsonl"
            status = folder / "status.json"
            subprocess.run([str(binary), str(jsonl), str(status)], check=True, timeout=15)
            rows = [json.loads(line) for line in jsonl.read_text(encoding="utf-8").splitlines() if line.strip()]
            st = json.loads(status.read_text(encoding="utf-8"))
            return rows, st

    def test_c_improvements_and_correlation(self):
        rows, st = self._run_c_suite()
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["log_id"], "B821")
        self.assertFalse(rows[0].get("dropped_in_zlog", False))
        self.assertEqual(rows[1]["log_id"], "B80A")
        self.assertTrue(rows[1]["dropped_in_zlog"])
        self.assertEqual(rows[1]["diag_seq"], 102)
        self.assertTrue(rows[0]['qxdm_valid'])
        self.assertFalse(rows[1]['qxdm_valid'])
        self.assertEqual(rows[0]['recv_mono_us'] % 1000, 347)
        self.assertEqual(rows[0]['ts_us'], 1000891)
        for row in rows:
            self.assertEqual(row['recv_mono_us'] // 1000, row['recv_mono_ms'])
            self.assertEqual(row['ts_us'] // 1000, row['ts_ms'])
        self.assertEqual((st["zlog_matched"], st["zlog_missed"], st["diag_observed"]), (1, 1, 2))
        self.assertTrue({"dci_enabled", "dci_records", "ring_dropped", "poll_p99_us", "poll_max_us"}.issubset(st.keys()))

    def test_asan_ubsan_clean(self):
        if os.environ.get("SKIP_SANITIZER") == "1":
            self.skipTest("sanitizer skipped by env")
        try:
            self._run_c_suite(extra_flags=("-O1", "-g", "-fsanitize=address,undefined", "-fno-omit-frame-pointer"))
        except subprocess.CalledProcessError as exc:
            self.fail(f"ASan/UBSan run failed: {exc}")

    def test_decoder_incomplete_segments_and_dropped_in_zlog(self):
        dec = _load_decoder()
        incomplete_rec = {
            "seq": 7,
            "rat": "NR",
            "layer": "RRC",
            "channel": "DL_DCCH",
            "version": 26,
            "pdu_id": 4,
            "segment_id": 7,
            "incomplete_segments": True,
            "seg_mask": 0x05,
            "missing_mask": 0x02,
            "payload_hex": "0000",
            "ts_ms": 1700000000000,
        }
        detail, _ = dec.decode_record_cached(incomplete_rec)
        self.assertFalse(detail["decoded"])
        self.assertEqual(detail["reason"], "incomplete_segments")
        self.assertEqual(detail["missing_mask"], 2)
        comment = dec._format_pcapng_comment(incomplete_rec, detail)
        self.assertIn("缺片 mask=0x2", comment)

        dropped_rec = {
            "seq": 8,
            "rat": "NR",
            "layer": "NAS",
            "channel": "5GMM",
            "direction": "downlink",
            "name": "DIAG 观测（内容未知）",
            "diag_observed": True,
            "dropped_in_zlog": True,
            "diag_seq": 102,
            "ts_ms": 1700000000100,
        }
        ddet, _ = dec.decode_record_cached(dropped_rec)
        self.assertFalse(ddet["decoded"])
        self.assertEqual(ddet["reason"], "diag_metadata_only")
        self.assertTrue(ddet["dropped_in_zlog"])
        dcomment = dec._format_pcapng_comment(dropped_rec, ddet)
        self.assertIn("diag_seq=102", dcomment)

        # Ensure PCAPNG export succeeds cleanly on incomplete_segments records
        with tempfile.TemporaryDirectory() as td:
            jpath = Path(td) / "rec.jsonl"
            jpath.write_text(json.dumps(incomplete_rec) + "\n", encoding="utf-8")
            buf = io.BytesIO()
            count = dec.export_pcapng(str(jpath), buf)
            self.assertEqual(count, 1)
            self.assertGreater(len(buf.getvalue()), 0)


if __name__ == "__main__":
    unittest.main()
