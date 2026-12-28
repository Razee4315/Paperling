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

    def test_emulator_failure_does_not_export_crash_details(self):
        self.install.side_effect = RuntimeError("launch failed")
        self.adb.side_effect = [b"paperling\nOK\n", b"private crash details"]
        with patch.object(smoke, "screenshot"), self.assertRaisesRegex(RuntimeError, "launch failed"):
            smoke.main(self.directory)
        self.assertEqual((smoke.RESULTS / "crash.txt").read_text(encoding="utf-8"),
                         "Crash buffer populated=True\n")


class DownloadGuards(unittest.TestCase):
    full = (0, 136, 1080, 2274)
    save = ("900", "200")
    editor = ("567", "1316")
    path = "/sdcard/Download/paperling731.md"

    def setUp(self):
        root = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(patch.object(smoke, "RESULTS", root))
        self.adb = self.enterContext(patch.object(smoke, "adb"))
        self.screen = self.enterContext(patch.object(smoke, "screen"))
        self.shot = self.enterContext(patch.object(smoke, "screenshot"))
        self.sleep = self.enterContext(patch.object(smoke.time, "sleep"))
        self.timer = self.enterContext(patch.object(smoke, "Timer"))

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
        self.screen.assert_called_once()
        self.assertEqual(self.screen.call_args.args, ("save-note", "paperling731.md"))
        self.assertIn(smoke.DRAFT, self.screen.call_args.kwargs["absent"])
        self.adb.assert_called_with("shell", "input", "tap", *self.save)

    def test_refreshes_destination_after_keyboard_dismissal(self):
        self.screen.side_effect = [
            ({"Save to Downloads": ("700", "900")}, (0, 136, 1080, 1507)),
            ({"Save to Downloads": ("700", "1600")}, self.full),
            ({"paperling731": self.editor}, self.full),
        ]
        self.adb.side_effect = [b"35", b"", b"", b"", b"", b"paperling731"]
        with patch("builtins.print"), patch.object(smoke, "write_back_download") as write_back:
            smoke.save_to_downloads(self.save, self.full)
        write_back.assert_called_once_with(self.editor, self.full, self.path)
        for check in self.screen.call_args_list[:2]:
            self.assertIn(smoke.DRAFT, check.kwargs["absent"])
            self.assertIn("Menu", check.kwargs["absent"])
            self.assertIn("Files", check.kwargs["absent"])
        self.assertEqual(self.adb.call_args_list[2:], [
            call("shell", "input", "tap", *self.save),
            call("shell", "input", "keyevent", "KEYCODE_BACK"),
            call("shell", "input", "tap", "700", "1600"),
            call("exec-out", "cat", self.path),
        ])
        self.assertIn("Saved", self.screen.call_args.args)
        self.assertIn("Unsaved changes", self.screen.call_args.kwargs["absent"])
        self.assertTrue(self.screen.call_args.kwargs["keep_first"])
        self.sleep.assert_called_once_with(0.6)
        self.shot.assert_called_once_with("download-tapped")
        self.timer.return_value.cancel.assert_called_once()
        self.timer.return_value.join.assert_called_once()

    def test_renamed_and_exact_downloads_cannot_excuse_a_dirty_tab(self):
        def screens(name, *args, **kwargs):
            if name == "save-note":
                return {"Save to Downloads": ("540", "1572")}, self.full
            self.timer.assert_called_once_with(16, smoke.download_snapshot, args=("download-timeout",))
            self.timer.return_value.start.assert_called_once()
            self.timer.call_args.args[1](*self.timer.call_args.kwargs["args"])
            raise RuntimeError("still dirty")

        self.screen.side_effect = screens
        self.adb.side_effect = [b"35", b"", b"", b"", b"exact 12 yes\nsuffix 13 no\nrenamed 12 yes\n"]
        with patch("builtins.print"), self.assertRaisesRegex(RuntimeError, "still dirty"):
            smoke.save_to_downloads(self.save, self.full)
        self.assertEqual(self.shot.call_args_list, [call("download-tapped"), call("download-timeout")])
        self.timer.return_value.join.assert_called_once()
        self.assertEqual((smoke.RESULTS / "download-state.txt").read_text(encoding="utf-8"),
                         "name=exact bytes=12 matches=yes\nname=suffix bytes=13 matches=no\n"
                         "name=renamed bytes=12 matches=yes\n")

    def test_missing_or_failed_diagnostics_preserve_the_original_failure_and_redact_output(self):
        self.shot.side_effect = RuntimeError("private details")
        for response in (b"", b"unexpected private details", CalledProcessError(1, "private details")):
            self.screen.side_effect = [({"Save to Downloads": ("540", "1572")}, self.full),
                                       RuntimeError("still dirty")]
            self.adb.side_effect = [b"35", b"", b"", b"", response]
            with self.subTest(response=response), patch("builtins.print") as output:
                with self.assertRaisesRegex(RuntimeError, "still dirty"):
                    smoke.save_to_downloads(self.save, self.full)
                summary = (smoke.RESULTS / "download-state.txt").read_text(encoding="utf-8")
                self.assertIn("Could not inspect" if response else "No visible fixture", summary)
                self.assertNotIn("private details", str(output.call_args_list) + summary)

    def test_rejects_missing_or_extra_bytes_without_keyboard(self):
        self.screen.return_value = ({"Save to Downloads": ("700", "1600")}, self.full)
        for data in (b"paperling73", b"paperling731\n"):
            self.adb.side_effect = [b"35", b"", b"", b"", data]
            with self.subTest(data=data), self.assertRaisesRegex(RuntimeError, "differs"):
                smoke.save_to_downloads(self.save, self.full)
            self.adb.assert_called_with("exec-out", "cat", self.path)

    def test_write_back_waits_for_clean_tab_and_original_file_with_or_without_autosave(self):
        for manual in (False, True):
            with self.subTest(manual=manual), patch("builtins.print"):
                self.adb.reset_mock()
                actions = [
                    call("shell", "input", "tap", *self.editor),
                    call("shell", "input", "keyevent", "KEYCODE_MOVE_END"),
                    call("shell", "input", "text", "abc"),
                ]
                edited = {"Saved": self.save}
                if manual:
                    edited = {"File has unsaved changes. Save now": self.save}
                    actions.append(call("shell", "input", "tap", *self.save))
                self.adb.side_effect = [b""] * len(actions) + [b"paperling731", b"paperling731abc"]

                def screens(name, *required, **opts):
                    if name == "download-edited":
                        self.assertIn("paperling731abc", required)
                        return edited, self.full
                    if name == "download-updated":
                        self.assertEqual(required, ("More actions for paperling731.md", "Saved", "paperling731abc"))
                        self.assertIn("Unsaved changes", opts["absent"])
                        self.assertIn("differs", opts["validate"](None))
                        self.assertIsNone(opts["validate"](None))

                self.screen.side_effect = screens
                smoke.write_back_download(self.editor, self.full, self.path)
                self.assertEqual(self.adb.call_args_list, actions + [call("exec-out", "cat", self.path)] * 2)

    def test_failed_write_back_reports_the_edited_target_length(self):
        self.screen.side_effect = [None, ({"Saved": self.save}, self.full), RuntimeError("still stale")]
        self.adb.side_effect = [b"", b"", b"", b"exact 12 no\n"]
        with patch("builtins.print"), self.assertRaisesRegex(RuntimeError, "still stale"):
            smoke.write_back_download(self.editor, self.full, self.path)
        self.assertIn('[ "$count" = 15 ]', self.adb.call_args.args[1])


class DownloadScreens(unittest.TestCase):
    def test_first_dump_is_preserved_while_the_final_dump_settles(self):
        def xml(label):
            return (f'<hierarchy><node package="{smoke.PACKAGE}" enabled="true" '
                    f'class="android.webkit.WebView" text="{label}" bounds="[0,1][10,10]"/></hierarchy>').encode()

        first, last = xml("Saving"), xml("Saved")
        with TemporaryDirectory() as temp, patch.object(smoke, "RESULTS", Path(temp)):
            with patch.object(smoke, "adb", side_effect=[b"", first, b"", last, b"", last]), \
                    patch.object(smoke.time, "sleep"), patch.object(smoke, "screenshot"), patch("builtins.print"):
                smoke.screen("download-saved", "Saved", keep_first=True)
            self.assertEqual((Path(temp) / "download-saved-first.xml").read_bytes(), first)
            self.assertEqual((Path(temp) / "download-saved.xml").read_bytes(), last)
