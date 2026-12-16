"""Offline sweep interlock checks. No modem commands are executed."""
import fcntl
from pathlib import Path
import subprocess
import tempfile
import unittest


class SweepGuardTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        source = (Path(__file__).resolve().parents[1] /
                  'rootfs-overlay/usr/libexec/u60-nbr-sweep.sh').read_text()
        guard, sep, _ = source.partition('# 1. Snapshot exact live QMI NAS mode')
        self.assertTrue(sep)
        guard = guard.replace('/tmp/', str(self.root) + '/')
        guard = guard.replace('sleep 1', ':')
        mocks = '''
pgrep() { echo 321; }
jsonfilter() {
    case "$*" in
        *pid*) echo "$test_pid" ;;
        *streaming*) echo "$test_active" ;;
    esac
}
'''
        self.script = mocks + guard + '\necho ready\n'

    def run_guard(self, pid='321', active='true'):
        return subprocess.run(['sh', '-c', 'test_pid=$1; test_active=$2\n' + self.script,
                               'fixture', pid, active], cwd=self.root, timeout=5,
                              capture_output=True, text=True)

    def test_capture_blocks_sweep_before_any_side_effect(self):
        with (self.root / 'u60-signaling.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            result = self.run_guard()
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse((self.root / 'u60-nbr-active').exists())
        self.assertEqual(self.run_guard().stdout.strip(), 'ready')

    def test_stale_or_unready_worker_never_reaches_radio_setup(self):
        for pid, active in [('320', 'true'), ('321', 'false'), ('', 'true')]:
            result = self.run_guard(pid, active)
            self.assertNotEqual(result.returncode, 0)
            self.assertNotIn('ready', result.stdout)
            self.assertFalse((self.root / 'u60-nbr-sweep.pid').exists())
            self.assertFalse((self.root / 'u60-nbr-sweep').exists())


if __name__ == '__main__':
    unittest.main()
