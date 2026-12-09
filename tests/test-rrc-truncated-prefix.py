"""Regression for identifying a truncated NR UL-DCCH outer choice."""
import runpy
import unittest
from pathlib import Path

DECODE = runpy.run_path(str(Path(__file__).resolve().parents[1] /
    'rootfs-overlay/usr/libexec/u60-signaling-decode.py'))['decode_rrc']


class TruncatedPrefixTest(unittest.TestCase):
    def setUp(self):
        self.record = dict(rat='NR', version=26, pdu_id=9, channel='UL_DCCH',
                           segment_id=0, truncated=True, payload_hex='48')

    def test_capability_prefix_is_partial(self):
        result = DECODE(self.record)
        self.assertEqual(result['rrc_prefix_type'], 'ueCapabilityInformation')
        self.assertEqual(result['reason'], 'truncated_rrc')
        self.assertFalse(result['decoded'])
        self.assertNotIn('value', result)

    def test_ambiguous_prefix_stays_unclassified(self):
        for field, value in [('payload_hex', 'c8'), ('payload_hex', ''),
                             ('payload_hex', 'zz'), ('segment_id', 7),
                             ('version', 28), ('channel', 'DL_DCCH')]:
            with self.subTest(field=field, value=value):
                result = DECODE(dict(self.record, **{field: value}))
                self.assertEqual(result['name'], 'RRC OTA (truncated)')
                self.assertNotIn('rrc_prefix_type', result)


if __name__ == '__main__':
    unittest.main()
