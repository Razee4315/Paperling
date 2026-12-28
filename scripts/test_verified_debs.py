"""Exercise CI package reuse with disposable files, without sudo or APT."""

from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from verified_debs import stage


class VerifiedDebsTests(unittest.TestCase):
    def setUp(self):
        base = Path(self.enterContext(TemporaryDirectory()))
        self.source, self.dest = base / "cached", base / "verified"
        self.source.mkdir()
        self.dest.mkdir()
        self.data = b"verified binary"
        self.name = "example_1%3a2.3-1_amd64.deb"
        self.record = f"{self.name} {len(self.data)} SHA256:{sha256(self.data).hexdigest()}"

    def test_only_current_candidate_bytes_are_staged(self):
        for name in (self.name, "other_1%3a2.3-1_amd64.deb", "example_2.2_amd64.deb",
                     "example_1%3a2.3-1_all.deb", "example_1%3a2.3-1_arm64.deb", "unknown.deb"):
            (self.source / name).write_bytes(self.data)
        self.assertEqual(stage(self.source, self.dest, [self.record]), 1)
        self.assertEqual(list(self.dest.iterdir()), [self.dest / self.name])
        self.assertEqual((self.dest / self.name).read_bytes(), self.data)

    def test_wrong_hash_or_size_and_unusable_records_are_cache_misses(self):
        for data in (self.data[::-1], b""):
            (self.source / self.name).write_bytes(data)
            self.assertEqual(stage(self.source, self.dest, [self.record]), 0)
        (self.source / self.name).write_bytes(self.data)
        invalid = [self.record.replace("SHA256", "other"), "../" + self.record, self.record[:-1]]
        self.assertEqual(stage(self.source, self.dest, invalid), 0)
        self.assertEqual(list(self.dest.iterdir()), [])

    def test_cache_symlink_is_not_followed(self):
        target = self.source / "outside"
        target.write_bytes(self.data)
        try:
            (self.source / self.name).symlink_to(target)
        except OSError as exc:
            if getattr(exc, "winerror", None) == 1314:
                self.skipTest("This Windows user cannot create symlinks")
            raise
        self.assertEqual(stage(self.source, self.dest, [self.record]), 0)
