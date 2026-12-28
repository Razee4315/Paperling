"""Check the refresh command without touching a real lockfile or running Cargo."""

from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

from refresh_cargo import refresh


LOCK = """version = 4

[[package]]
name = "paperling"
version = "1.6.0"
"""


def package(name, version):
    return f"""
[[package]]
name = "{name}"
version = "{version}"
source = "registry+https://github.com/rust-lang/crates.io-index"
"""


class RefreshTests(unittest.TestCase):
    directory = Path("src-tauri")
    branch = "refs/heads/fix/refresh"

    def setUp(self):
        self.cargo = self.enterContext(patch("refresh_cargo.subprocess.run"))
        self.read = self.enterContext(patch.object(Path, "read_text", return_value=LOCK))
        self.output = self.enterContext(patch("builtins.print"))

    def test_only_named_locked_packages_are_updated_together(self):
        self.read.return_value += package("tokio", "1.54.2") + package("cookie", "0.18.3")
        self.read.return_value += package("zbus", "4.4.0") + package("zbus", "5.19.1")
        refresh(self.directory, self.branch)
        self.cargo.assert_called_once_with(["cargo", "update", "-p", "cookie", "-p", "tokio"],
                                           cwd=self.directory, check=True)
        self.output.assert_any_call("Skipping webpki-roots because it is absent from Cargo.lock", flush=True)

    def test_no_targets_never_runs_an_unrestricted_update(self):
        self.read.return_value += package("cookie_store", "0.22.1")
        refresh(self.directory, self.branch)
        self.cargo.assert_not_called()

    def test_ambiguous_target_stops_before_any_update(self):
        self.read.return_value += package("cookie", "0.18.3") + package("tokio", "1.0.0") + package("tokio", "1.54.2")
        with self.assertRaisesRegex(ValueError, "Ambiguous locked crate tokio"):
            refresh(self.directory, self.branch)
        self.cargo.assert_not_called()

    def test_resolution_failure_is_fatal(self):
        self.read.return_value += package("cookie", "0.18.3")
        self.cargo.side_effect = subprocess.CalledProcessError(101, "cargo update")
        with self.assertRaises(subprocess.CalledProcessError):
            refresh(self.directory, self.branch)
        self.cargo.assert_called_once()

    def test_invalid_lockfile_is_not_an_absent_package(self):
        for text in ("[[package]", "version = 4", "package = []"):
            self.read.return_value = text
            with self.subTest(text=text), self.assertRaises(ValueError):
                refresh(self.directory, self.branch)
        self.cargo.assert_not_called()

    def test_rejects_main_tags_and_missing_branches(self):
        for ref in ("refs/heads/main", "refs/tags/v1.6.0", "refs/heads/", ""):
            with self.subTest(ref=ref), self.assertRaisesRegex(ValueError, "working branch"):
                refresh(self.directory, ref)
        self.read.assert_not_called()
        self.cargo.assert_not_called()
