"""Regression tests for NAS & RRC labels and security-header decoding."""
import runpy
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "rootfs-overlay/usr"
sys.path.insert(0, str(ROOT / "lib/u60-signaling/pycrate.zip"))
DECODER = runpy.run_path(str(ROOT / "libexec/u60-signaling-decode.py"))


class SignalingDecodeTest(unittest.TestCase):
    def test_n1_sm_transport(self):
        for direction, payload, inner in [
            ("uplink", "7e00670100062e0101c10000", "request"),
            ("downlink", "7e00680100172e0101c211000901000631310101ff0906060001060001", "accept"),
        ]:
            with self.subTest(direction=direction):
                record = dict(rat="NR", layer="NAS", direction=direction, payload_hex=payload)
                detail, _ = DECODER["decode_record_cached"](record)
                self.assertTrue(detail["decoded"])
                self.assertEqual(detail["inner_name"].lower(), "pdu session establishment " + inner)
                self.assertIn("nas transport", detail["outer_name"].lower())

    def test_inference_requires_valid_5gsm_epd(self):
        record = dict(rat="NR", channel="5GSM", direction="unknown", payload_hex="2e0101c1")
        self.assertEqual(DECODER["inferred_nas_direction"](record), "uplink")
        record["payload_hex"] = "7e0101c1"
        self.assertIsNone(DECODER["inferred_nas_direction"](record))

    def test_lte_emm_status(self):
        detail = DECODER["decode_nas"](dict(rat="LTE", direction="uplink", payload_hex="076011"))
        self.assertTrue(detail["decoded"])
        self.assertIn("status", detail["name"].lower())

    def test_lte_emm_service_request_fallback_name(self):
        detail = DECODER["decode_nas"](dict(rat="LTE", direction="uplink", payload_hex="c7000102"))
        self.assertTrue(detail["decoded"])
        self.assertEqual(detail["name"], "Service request")

    def test_ciphered_5gmm_exposes_outer_security_header(self):
        detail = DECODER["decode_nas"](dict(rat="NR", direction="uplink", payload_hex="7e02aabbccdd05998877"))
        self.assertTrue(detail["nas_encrypted"])
        self.assertTrue(detail["decoded"])
        self.assertEqual(detail["name"], "NAS（已加密）")
        self.assertIn("aabbccdd", detail["text"])

    def test_ciphered_nas_security_header_parsing_masks_upper_nibble(self):
        # Upper nibble in byte 1 (e.g. 0x12 -> SHT=2, 0x34 -> SHT=4) must still be detected & parsed
        self.assertTrue(DECODER["ciphered_nas"](bytes.fromhex("7e12aabbccdd071122")))
        self.assertTrue(DECODER["ciphered_nas"](bytes.fromhex("7e34aabbccdd081122")))
        self.assertFalse(DECODER["ciphered_nas"](bytes.fromhex("7e11aabbccdd071122")))
        tree, text = DECODER["parse_ciphered_nas_header"](bytes.fromhex("7e12aabbccdd071122"), "NR")
        self.assertIsNotNone(tree)
        self.assertIn("2 (Integrity protected and ciphered)", text)
        lte_tree, lte_text = DECODER["parse_ciphered_nas_header"](bytes.fromhex("271122334409aabb"), "LTE")
        self.assertIsNotNone(lte_tree)
        self.assertIn("0x11223344", lte_text)

    def test_lte_dedicated_info_nas_ciphered_detection(self):
        ciphered_eps = bytes.fromhex("27deadbeef01aa55")
        lte_dl_info = {
            "message": (
                "c1",
                (
                    "dlInformationTransfer",
                    {
                        "rrc-TransactionIdentifier": 0,
                        "criticalExtensions": (
                            "c1",
                            (
                                "dlInformationTransfer-r8",
                                {"dedicatedInfoType": ("dedicatedInfoNAS", ciphered_eps)},
                            ),
                        ),
                    },
                ),
            )
        }
        self.assertTrue(DECODER["carries_ciphered_nas"](lte_dl_info))
        self.assertTrue(DECODER["carries_ciphered_nas"]({"nas-Container-r15": ciphered_eps}))
        self.assertFalse(DECODER["carries_ciphered_nas"]({"otherOctets": ciphered_eps}))

    def test_json_value_bool_and_bitstring_tuples(self):
        json_value = DECODER["json_value"]
        self.assertEqual(json_value((True, 5)), [True, 5])
        self.assertEqual(json_value((1, False)), [1, False])
        self.assertEqual(json_value((-1, 8)), [-1, 8])
        self.assertEqual(json_value((0, 0)), {"value": 0, "bits": 0, "hex": ""})
        self.assertEqual(json_value((1000, 2)), [1000, 2])
        self.assertEqual(json_value((0xAB, 8)), {"value": 0xAB, "bits": 8, "hex": "ab"})

    def test_rrc_message_name_extensions_and_mib(self):
        rrc_name = DECODER["rrc_message_name"]
        self.assertEqual(
            rrc_name({"message": ("messageClassExtension", ("c2", ("ueAssistanceInformation-r11", {})))}),
            "ueAssistanceInformation-r11",
        )
        self.assertEqual(
            rrc_name({"rrc-TransactionIdentifier": 1, "criticalExtensions": ("rrcReconfiguration", {})}),
            "rrcReconfiguration",
        )
        self.assertEqual(
            rrc_name({"message": {"dl-Bandwidth": "n50", "systemFrameNumber": (0, 8)}}),
            "MasterInformationBlock",
        )

    def test_load_record_ignores_partial_trailing_line_and_missing_file(self):
        load_record = DECODER["load_record"]
        self.assertIsNone(load_record("/tmp/u60-nonexistent-test-file-99999.jsonl", 1))
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".jsonl") as tmp:
            tmp.write('{"seq": 1, "rat": "NR"}\n')
            tmp.write("{corrupt json line\n")
            tmp.write('{"seq": 2, "rat": "LTE"}')  # incomplete trailing line without \n
            tmp.flush()
            self.assertEqual(load_record(tmp.name, 1), {"seq": 1, "rat": "NR"})
            self.assertIsNone(load_record(tmp.name, 2))


if __name__ == "__main__":
    unittest.main()
