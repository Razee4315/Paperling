# Packaging

Package manager files for Paperling, and how to publish them.

| Channel | Files | Status (2026-12-23) |
| --- | --- | --- |
| Scoop (Windows) | [`scoop/`](scoop/) | Live in [`Razee4315/scoop-bucket`](https://github.com/Razee4315/scoop-bucket) |
| winget (Windows) | [`winget/`](winget/) | 1.5.0 [submitted](https://github.com/microsoft/winget-pkgs/pull/515050), waiting for review |
| Homebrew (macOS) | [`homebrew/paperling.rb`](homebrew/paperling.rb) | Ready. Needs the public `Razee4315/homebrew-tap` repository |
| Nix (x86_64 Linux) | [`flake.nix`](../flake.nix) | Works from this repository, built in CI |

## After each release

Run this once the release is **published** (a draft is not enough):

```sh
node scripts/update-packaging.mjs 1.5.0
winget validate --manifest packaging/winget
```

The script sets the version, links, release date and SHA-256 values in all three
sets of manifests. The hashes are the ones GitHub recorded for the release
files, so nothing is downloaded or typed by hand. Commit the result, then update
each channel as described below.

## Scoop

[`scoop/`](scoop/) is the complete content of the bucket repository: a README and
`bucket/paperling.json`. It installs the portable zip that `release.yml` builds
with `scripts/make-portable-zip.ps1`.

The public repository is [`Razee4315/scoop-bucket`](https://github.com/Razee4315/scoop-bucket).
After a release, copy the updated `bucket/paperling.json` over. People install with:

```powershell
scoop bucket add paperling https://github.com/Razee4315/scoop-bucket
scoop install paperling
```

The manifest has no `persist` entry on purpose. Paperling keeps its settings in
the Windows user profile, not next to the exe, so an update cannot lose them.

## winget

The manifests install the per-user `setup.exe` for x64 and arm64.

First time: copy the three files to `manifests/r/Razee4315/Paperling/<version>/`
in a fork of [`microsoft/winget-pkgs`](https://github.com/microsoft/winget-pkgs)
and open a pull request there. Paperwren was accepted the same way
(`manifests/r/Razee4315/Paperwren`).

After that, copy the updated files to a new version folder for each release, or
let `wingetcreate` do it:

```powershell
wingetcreate update Razee4315.Paperling -v <version> -u <x64-setup.exe url> <arm64-setup.exe url> --submit
```

## Homebrew

The official `homebrew/cask` repository does not accept apps that fail
Gatekeeper, and the macOS build is not signed and notarized yet. Until it is,
the cask belongs in a personal tap.

First time: create the public repository `Razee4315/homebrew-tap` and add the
file as `Casks/paperling.rb`. After a release, copy the updated file over. People
then install with:

```sh
brew install --cask razee4315/tap/paperling
```

Check it on a Mac before publishing: `brew audit --cask --online razee4315/tap/paperling`.

## Nix

[`flake.nix`](../flake.nix) builds the full app on x86_64 Linux (#117).
`nix-build.yml` checks it whenever the flake, `bun.lock`, the package version or
`Cargo.lock` changes.

```sh
nix run github:Razee4315/Paperling
```

A change to `bun.lock` also needs a new `bunDepsHashes` value in the flake. The
failing CI run prints the right one.

## Not done yet

- **apt repository:** each release has a `.deb`, but `apt install` needs a signed
  repository, hosting and a GPG key.
- **Flathub:** needs a Flatpak manifest and a review.
- **AUR:** a `paperling-bin` package could use the `.deb` or `.AppImage`.
- **F-Droid:** builds every app from source on its own servers, so the Rust, Bun
  and Gradle build needs its own recipe. The release page has the `.apk`.
