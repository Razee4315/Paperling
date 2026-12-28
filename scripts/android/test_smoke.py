"""Exercise upgrade and Downloads guards without making real adb calls."""

from pathlib import Path
from subprocess import CalledProcessError
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import call, patch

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


class DownloadGuards(unittest.TestCase):
    full = (0, 136, 1080, 2274)
    save = ("900", "200")
    path = "/sdcard/Download/paperling731.md"

    def setUp(self):
        self.adb = self.enterContext(patch.object(smoke, "adb"))
        self.screen = self.enterContext(patch.object(smoke, "screen"))

    def test_wrong_android_version_never_touches_downloads(self):
        self.adb.return_value = b"34\n"
        with self.assertRaisesRegex(RuntimeError, "Android 15"):
            smoke.save_to_downloads(self.save, self.full)
        self.adb.assert_called_once_with("shell", "getprop", "ro.build.version.sdk")
        self.screen.assert_not_called()

    def test_existing_file_stops_before_first_tap(self):
        self.adb.side_effect = [b"35\n", CalledProcessError(1, "test")]
        with self.assertRaises(CalledProcessError):
            smoke.save_to_downloads(self.save, self.full)
        self.assertEqual(self.adb.call_args_list, [
            call("shell", "getprop", "ro.build.version.sdk"),
            call("shell", "test", "!", "-e", self.path),
        ])
        self.screen.assert_not_called()

    def test_missing_destination_never_falls_back_to_notes(self):
        self.adb.side_effect = [b"35", b"", b""]
        self.screen.return_value = ({"Save to Notes": ("700", "1600")}, self.full)
        with self.assertRaisesRegex(RuntimeError, "Save to Downloads"):
            smoke.save_to_downloads(self.save, self.full)
        self.screen.assert_called_once_with("save-note", "paperling731.md")
        self.adb.assert_called_with("shell", "input", "tap", *self.save)

    def test_refreshes_destination_after_keyboard_dismissal(self):
        self.screen.side_effect = [
            ({"Save to Downloads": ("700", "900")}, (0, 136, 1080, 1507)),
            ({"Save to Downloads": ("700", "1600")}, self.full),
            ({}, self.full),
        ]
        self.adb.side_effect = [b"35", b"", b"", b"", b"", b"paperling731"]
        with patch("builtins.print"):
            smoke.save_to_downloads(self.save, self.full)
        self.assertEqual(self.adb.call_args_list[2:], [
            call("shell", "input", "tap", *self.save),
            call("shell", "input", "keyevent", "KEYCODE_BACK"),
            call("shell", "input", "tap", "700", "1600"),
            call("exec-out", "cat", self.path),
        ])
        self.assertIn("Saved", self.screen.call_args.args)
        self.assertIn("Unsaved changes", self.screen.call_args.kwargs["absent"])

    def test_rejects_missing_or_extra_bytes_without_keyboard(self):
        self.screen.return_value = ({"Save to Downloads": ("700", "1600")}, self.full)
        for data in (b"paperling73", b"paperling731\n"):
            self.adb.side_effect = [b"35", b"", b"", b"", data]
            with self.subTest(data=data), self.assertRaisesRegex(RuntimeError, "differs"):
                smoke.save_to_downloads(self.save, self.full)
            self.adb.assert_called_with("exec-out", "cat", self.path)
