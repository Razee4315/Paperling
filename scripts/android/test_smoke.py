"""ANDR-REL-04. Fail closed before changing an installation. No real adb calls."""

from pathlib import Path
from subprocess import CalledProcessError
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import smoke


class UpgradeGuards(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(TemporaryDirectory()))
        self.previous = root / "previous.apk"
        self.previous.write_bytes(b"previous")
        self.directory = root / "candidate"
        self.directory.mkdir()
        self.apk = self.directory / "candidate.apk"
        self.apk.write_bytes(b"candidate")
        self.enterContext(patch.dict(smoke.os.environ, GITHUB_ACTIONS="true", ANDROID_SERIAL=smoke.SERIAL))
        self.enterContext(patch.object(smoke, "RESULTS", root / "results"))
        self.verify = self.enterContext(patch.object(smoke.subprocess, "run"))
        self.adb = self.enterContext(patch.object(smoke, "adb", return_value=b"paperling\nOK\n"))
        self.install = self.enterContext(patch.object(smoke, "install", wraps=smoke.install))

    def test_same_file(self):
        with self.assertRaisesRegex(SystemExit, "separate previous"):
            smoke.main(self.directory, self.apk)
        self.verify.assert_not_called()
        self.install.assert_not_called()

    def test_rejected_pair(self):
        self.verify.side_effect = CalledProcessError(1, "verify.py upgrade")
        with self.assertRaises(CalledProcessError):
            smoke.main(self.directory, self.previous)
        self.assertEqual(self.verify.call_args.args[0][-3:], ["upgrade", self.previous, self.apk])
        self.assertTrue(self.verify.call_args.kwargs["check"])
        self.install.assert_not_called()

    def test_existing_installation(self):
        self.adb.side_effect = [b"paperling\nOK\n", f"package:{smoke.PACKAGE}\n".encode()]
        with self.assertRaisesRegex(SystemExit, "fresh emulator"):
            smoke.main(self.directory, self.previous)
        self.install.assert_not_called()

    def test_failed_replacement_never_launches_or_reinstalls(self):
        self.adb.return_value = b"Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]\n"
        # Keep fixture hashes out of the real release verification log.
        with patch("builtins.print"), self.assertRaisesRegex(RuntimeError, "installation failed"):
            smoke.install(self.apk, upgrade=True)
        self.adb.assert_called_once_with("install", "--no-incremental", "-r", str(self.apk), timeout=90)
