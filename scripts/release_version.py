"""REL-05. Release the version already reviewed on a branch. Never bump main."""

import json
import os
from pathlib import Path
import re
import subprocess
import tomllib


def prepared_version(root: Path, *, checkout: str, requested: str, tags: set[str]) -> str:
    if not requested or checkout != requested:
        raise ValueError("Release checkout differs from the requested commit")
    tauri = root / "src-tauri"
    version = json.loads((root / "package.json").read_text("utf-8"))["version"]
    config = json.loads((tauri / "tauri.conf.json").read_text("utf-8"))
    manifest = tomllib.loads((tauri / "Cargo.toml").read_text("utf-8"))["package"]
    packages = tomllib.loads((tauri / "Cargo.lock").read_text("utf-8"))["package"]
    locked = [p["version"] for p in packages if p["name"] == manifest["name"] and "source" not in p]
    if not isinstance(version, str) or not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version):
        raise ValueError("Prepare a three-part release version in package.json")
    if config["version"] != version or manifest["version"] != version or locked != [version]:
        raise ValueError("Align the app, Tauri, Cargo and locked package versions before releasing")
    if "v" + version in tags:
        raise ValueError("This version is already tagged. Merge a new version and changelog through a reviewed branch.")
    return version


if __name__ == "__main__":
    def git(*args):
        return subprocess.check_output(["git", *args], text=True).strip()

    try:
        print(prepared_version(Path.cwd(), checkout=git("rev-parse", "HEAD"),
                               requested=os.environ["GITHUB_SHA"], tags=set(git("tag", "--list").splitlines())))
    except ValueError as error:
        raise SystemExit(str(error)) from error
