"""CI-13. Refresh only named crates and let Cargo report resolution failures."""

import os
from pathlib import Path
import subprocess
import tomllib


TARGETS = ("cookie", "url", "async-executor", "tokio", "rustls-webpki", "webpki-root-certs", "webpki-roots")


def refresh(directory: Path, ref: str) -> None:
    if not ref.startswith("refs/heads/") or ref in ("refs/heads/", "refs/heads/main"):
        raise ValueError("Choose a working branch other than main")

    packages = tomllib.loads((directory / "Cargo.lock").read_text("utf-8")).get("package")
    if not isinstance(packages, list) or not packages:
        raise ValueError("Cargo.lock is missing its package entries")
    args = []
    for name in TARGETS:
        versions = [pkg["version"] for pkg in packages if pkg["name"] == name]
        if not versions:
            print(f"Skipping {name} because it is absent from Cargo.lock", flush=True)
            continue
        if len(versions) > 1:
            raise ValueError(f"Ambiguous locked crate {name} ({', '.join(versions)})")
        args.extend(["-p", name])

    # A bare cargo update would refresh the entire dependency tree. Resolve
    # all present targets together so a later error cannot leave a partial run.
    if args:
        subprocess.run(["cargo", "update", *args], cwd=directory, check=True)


if __name__ == "__main__":
    try:
        refresh(Path("src-tauri"), os.environ["GITHUB_REF"])
    except (ValueError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error)) from error
