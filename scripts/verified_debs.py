"""CI-14. Reuse only the exact Ubuntu archives in the current APT plan."""

from hashlib import sha256
from pathlib import Path
import re
import sys


def stage(source: Path, dest: Path, plan: list[str]) -> int:
    # APT may accept an existing file in archives/ by size alone. Treat the
    # cache as untrusted and stage fresh copies as the unprivileged runner.
    if source.is_symlink():
        return 0
    count = 0
    for line in plan:
        match = re.fullmatch(r"([A-Za-z0-9][A-Za-z0-9_.+~:%-]*\.deb) (\d+) SHA256:([0-9a-f]{64})", line)
        if not match:
            continue
        name, size, digest = match.groups()
        archive = source / name
        if archive.is_symlink() or not archive.is_file() or archive.stat().st_size != int(size):
            continue
        data = archive.read_bytes()
        if sha256(data).hexdigest() != digest:
            continue
        with (dest / name).open("xb") as output:
            output.write(data)
        count += 1
    return count


if __name__ == "__main__":
    verified = stage(Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3]).read_text("utf8").splitlines())
    print(f"Verified {verified} cached archives against the updated APT index")
