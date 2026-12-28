"""Use a throwaway tree so no test can tag a repository or edit real versions."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from release_version import prepared_version


class ReleaseVersionTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "src-tauri").mkdir()
        self.files = {
            "package.json": json.dumps({"version": "1.6.0"}),
            "src-tauri/tauri.conf.json": json.dumps({"version": "1.6.0"}),
            "src-tauri/Cargo.toml": '[package]\nname="paperling"\nversion="1.6.0"\n',
            "src-tauri/Cargo.lock": '[[package]]\nname="paperling"\nversion="1.6.0"\n',
        }
        for path, contents in self.files.items():
            (self.root / path).write_text(contents, "utf-8")

    def check_version(self, tags=(), checkout="reviewed"):
        return prepared_version(self.root, checkout=checkout, requested="reviewed", tags=set(tags))

    def test_can_retry_an_untagged_draft(self):
        self.assertEqual(self.check_version(["v1.5.0", "v1.6.0-rc1"]), "1.6.0")
        self.assertEqual(self.check_version(), "1.6.0")

    def test_never_bumps_a_tagged_version_or_uses_a_later_commit(self):
        with self.assertRaisesRegex(ValueError, "already tagged"):
            self.check_version(["v1.6.0"])
        with self.assertRaisesRegex(ValueError, "checkout"):
            self.check_version(checkout="other")
        for path, contents in self.files.items():
            self.assertEqual((self.root / path).read_text("utf-8"), contents)

    def test_refuses_version_drift_in_each_file(self):
        for path, contents in self.files.items():
            with self.subTest(path=path):
                target = self.root / path
                target.write_text(contents.replace("1.6.0", "1.5.0"), "utf-8")
                with self.assertRaisesRegex(ValueError, "Align"):
                    self.check_version()
                target.write_text(contents, "utf-8")

    def test_rejects_invalid_versions(self):
        for version in ["v1.6.0", "1.6", "1.06.0", "1.6.0\nother=true", "1.6.0-rc"]:
            with self.subTest(version=version):
                (self.root / "package.json").write_text(json.dumps({"version": version}), "utf-8")
                with self.assertRaisesRegex(ValueError, "three-part"):
                    self.check_version()
