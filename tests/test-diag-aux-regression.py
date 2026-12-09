"""Exercise DIAG auxiliary framing and writing without the device's vendor library."""
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import unittest


class DiagAuxTest(unittest.TestCase):
    def test_callback_to_record_and_status(self):
        src = Path(__file__).with_name('diag-aux-regression.c').resolve()
        with tempfile.TemporaryDirectory() as path:
            folder = Path(path)
            binary = folder / 'test-diag-aux'
            subprocess.run([os.environ.get('CC', 'cc'), '-std=c11', '-Wall',
                            *shlex.split(os.environ.get('CFLAGS', '')), str(src),
                            '-o', str(binary), '-ldl', '-lm', '-pthread'], check=True)
            status = folder / 'status'
            run = subprocess.run([binary, status], capture_output=True, check=True, text=True, timeout=5)
            row = json.loads(run.stdout)
            self.assertEqual((row['seq'], row['diag_seq'], row['log_id'], row['direction']), (2, 42, 'B80B', 'uplink'))
            self.assertEqual(row['source'], 'diag_secure')
            self.assertTrue(row['opaque'])
            self.assertTrue(row['diag_observed'])
            self.assertEqual(row['diag_item_len'], 8)
            self.assertEqual(row['payload_hex'], '')
            state = json.loads(status.read_text())
            self.assertFalse(state['running'])
            self.assertEqual(state['reason'], 'record_limit')
            self.assertEqual((state['count'], state['diag_observed'], state['diag_callbacks'], state['diag_valid_frames']), (2, 1, 6, 4))
            self.assertEqual((state['diag_mask_acks'], state['diag_mask_rejected']), (1, 1))
            self.assertNotIn('diag_mask_raw_rc', state)
            self.assertNotIn('diag_mask_hdlc_rc', state)


if __name__ == '__main__':
    unittest.main()
