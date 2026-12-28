"""Read-only check before and after a manually requested APK repair."""
import hashlib
import json
import os
import subprocess
import sys
import unittest


def identify(release, version, head, tagged, repair):
    tag = "v" + version
    asset = f"Paperling_{version}_aarch64.apk"
    if not release["databaseId"] or release["tagName"] != tag or release["isImmutable"] is not False:
        raise ValueError("Wrong, missing or immutable release")
    draft = release["isDraft"]
    if type(draft) is not bool or not (draft or repair):
        raise ValueError("A published release requires explicit repair permission")
    # A fresh draft may not have a tag. Only accept a pinned commit then.
    if (not tagged and not draft) or (tagged or release["targetCommitish"]) != head:
        raise ValueError("Release target differs from the checked-out commit")
    previous = [item for item in release["assets"] if item["name"] == asset]
    if len(previous) > 1 or (previous and not repair):
        raise ValueError("Replacing an existing APK requires explicit repair permission")
    # Downloads during the build are harmless. Pin the asset itself.
    apk = [(item["id"], item.get("size"), item.get("digest"), item.get("updatedAt")) for item in previous]
    target = [release["databaseId"], tag, draft, head, tagged, release["targetCommitish"], apk]
    return hashlib.sha256(json.dumps(target, sort_keys=True).encode()).hexdigest(), bool(previous)


def command(*args):
    return subprocess.check_output(args, text=True).strip()


def run():
    version = os.environ["VERSION"]
    tag = "v" + version
    head = command("git", "rev-parse", "HEAD")
    release = json.loads(command("gh", "release", "view", tag, "--json",
                                 "databaseId,tagName,isDraft,isImmutable,targetCommitish,assets"))
    ref = "refs/tags/" + tag
    lines = command("git", "ls-remote", "--tags", "origin", ref, ref + "^{}").splitlines()
    refs = {name: oid for oid, name in (line.split() for line in lines)}
    tagged = refs.get(ref + "^{}", refs.get(ref, ""))
    identity, replace = identify(release, version, head, tagged, os.environ["REPAIR"] == "true")
    if sys.argv[1:] == ["before"]:
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as stream:
            print(f"identity={identity}", file=stream)
    elif sys.argv[1:] == ["after"] and identity == os.environ.get("EXPECTED_TARGET"):
        print("replace" if replace else "attach")
    else:
        raise ValueError("Release or existing APK changed during build. Check again before uploading.")


class TargetTest(unittest.TestCase):
    def test_release(self):
        draft = dict(databaseId=1, tagName="v1", isDraft=True, isImmutable=False,
                     targetCommitish="head", assets=[])
        published = dict(draft, isDraft=False)
        apk = {"name": "Paperling_1_aarch64.apk", "id": 1}
        initial, replace = identify(draft, "1", "head", "", False)
        self.assertFalse(replace)
        for release, tagged, repair in [
            (dict(draft, tagName="v2"), "", True),
            (dict(draft, isImmutable=True), "head", True),
            (dict(draft, targetCommitish="main"), "", True),
            (dict(draft, assets=[apk]), "", False),
            (published, "head", False),
            (published, "", True),
            (published, "other", True),
        ]:
            with self.assertRaises(ValueError):
                identify(release, "1", "head", tagged, repair)
        for changed in [dict(draft, databaseId=2), published, dict(draft, assets=[apk])]:
            self.assertNotEqual(identify(draft, "1", "head", "head", True)[0],
                                identify(changed, "1", "head", "head", True)[0])
        self.assertNotEqual(initial, identify(draft, "1", "head", "head", True)[0])
        old, replace = identify(dict(published, assets=[apk]), "1", "head", "head", True)
        self.assertTrue(replace)
        downloaded = dict(published, assets=[dict(apk, downloadCount=7)])
        self.assertEqual(old, identify(downloaded, "1", "head", "head", True)[0])
        other = dict(published, assets=[dict(apk, id=2)])
        self.assertNotEqual(old, identify(other, "1", "head", "head", True)[0])


if __name__ == "__main__":
    if sys.argv[1:] == ["test"]:
        unittest.main(argv=[sys.argv[0]])
    elif sys.argv[1:] in (["before"], ["after"]):
        try:
            run()
        except ValueError as error:
            sys.exit(f"::error::{error}")
    else:
        sys.exit("Usage: upload_target.py test|before|after")
