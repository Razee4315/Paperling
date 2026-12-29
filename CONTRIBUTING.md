# Contributing to Paperling

Thank you for your interest in contributing to Paperling. This document provides guidelines for contributing to the project.

## Getting Started

1. Fork the repository
2. Clone your fork locally
3. Create a new branch for your feature or bugfix
4. Make your changes
5. Test your changes thoroughly
6. Submit a pull request

## Development Setup

Use [Bun](https://bun.sh/) for dependency installs. CI uses Bun 1.4.0 and
Node.js 24. The root package has overrides that conflict with npm. For native
development, also install [Rust](https://www.rust-lang.org/tools/install) and
the [Tauri system packages](https://v2.tauri.app/start/prerequisites/) for your OS.

Run these checks from the repository root.

```bash
bun install --frozen-lockfile
node node_modules/typescript/bin/tsc --noEmit
bun run test
```

Choose one development server at a time. Both use port 1420.

- **Browser** — `bun run dev` serves the interface. Open
  `http://localhost:1420/?fakefs=1` for a simulated filesystem. Add
  `&mobile=1` and narrow the window for the phone layout. Add `&fixtures=1`
  for simulated file dialogs and AI responses. Use sample data only. The
  browser can retain sample files, preferences, drafts and history even after a refresh.
- **Native app** — `bun run tauri dev` starts the server and desktop app.
  Use disposable files to check native dialogs, permissions and conflicts.
  With the native prerequisites installed, run `cargo test --locked` and
  `cargo clippy --locked --all-targets -- -D warnings` in `src-tauri/`.

### Website and browser checks

The Astro site in `docs/` has its own lockfile. The site tests and sitemap
need a full Git history to compute page dates. In that directory run
`bun install --frozen-lockfile`, `bun run check` and `bun run test`. Use
`bun run dev` to work on the site. [Test Website](.github/workflows/test-website.yml)
also builds the site and runs `bun run verify` against the generated pages.

The optional browser checks use an installed stable Chrome and a separate
test package. The app check also needs Python 3.6 or newer on your path for the Word
export test (`python` on Windows and `python3` elsewhere). It uses only the
standard library. Run `bun install --frozen-lockfile --ignore-scripts` in
`scripts/browser/`. Start the matching server, then run the check from the
repository root in a second terminal.

| Target | Server | Check |
| --- | --- | --- |
| App | In the root, `node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 1420` | `node scripts/browser/smoke.mjs app` |
| Website | In `docs/` with a built site in `dist/`, `bun run preview --host 127.0.0.1 --port 4321` | `node scripts/browser/smoke.mjs site` |

The checks write screenshots and accessibility results under `browser-results/`
in the working directory. Keep those artifacts out of commits. Also check
keyboard navigation, visible focus and narrow layouts by hand. Android file
providers and OS credential storage require native verification.

### Testing packaged apps on GitHub

In Actions, select the workflow and choose your branch under **Run workflow**.
These checks produce test artifacts without publishing a release. The flags
below also work with `gh workflow run <workflow-file> --ref <branch>`.

| Workflow | What it checks |
| --- | --- |
| [Test Build](.github/workflows/test-build.yml) | Windows x64 by default. Add `-f arm64=true` for Windows on ARM, `-f macos=true` for the universal DMG or `-f linux=true` for x86_64 DEB, RPM and AppImage packages. |
| [Store Package](.github/workflows/store-msix.yml) | Builds both MSIX architectures and tests installation, use, update and removal on Windows x64. |
| [Android Test Build](.github/workflows/android-build.yml) | Checks the debug-signed ARM64 APK. Add `-f emulator=true` to exercise Settings, typing and system Back on Android 15. |
| [Nix build](.github/workflows/nix-build.yml) | Builds the flake package. Add `-f smoke=true` to open a Markdown file and capture the packaged window on Linux. |

Use an emulator or a spare device for the Android test APK. It shares the
release app’s ID but uses a different signing key. Do not uninstall a
release copy to try it. Uninstalling deletes private notes.

Use the commit shown on each run to confirm you tested the same revision.
Keep screenshots and fixture files free of personal data.

## Code Style

- **TypeScript/React**: Follow the existing code style. Use TypeScript strict mode.
- **Rust**: Follow standard Rust conventions. Run `cargo fmt` before committing.
- **CSS**: Use Tailwind CSS utilities and CSS variables for theming.

## File access and untrusted content

The Tauri capabilities grant the webview no direct `fs` plugin permissions.
Keep it that way. Native commands still have the user's access. A path passed
over IPC is input, even when the UI normally obtains it from a dialog.

- Distinguish an explicit document or export destination from a path embedded
  in an untrusted note. Desktop file dialogs can supply absolute paths.
  Validate the operation, file type, size and destination in Rust. Preserve
  revision checks on saves and exclusive creation for a new file.
- For relative assets, reject traversal, absolute paths and drive prefixes.
  Resolve symlinks and check containment under the allowed base. For a new
  target, validate its name and check the existing parent. See
  `validate_rel_path`, `read_image_file_inner` and `read_stylesheet` in
  [commands.rs](src-tauri/src/commands.rs).
- Android's picker supplies a provider URI. Keep it separate from the private
  cache path and handle expired grants, changed originals and failed writes.
  See [the Android bridge](scripts/patch-android-open-with.mjs).
- Keep raw Markdown HTML parsing before sanitization and standalone HTML in
  its sandbox. Test the remote image setting in preview and export. Never
  include real keys, private file paths or user notes in logs or test fixtures.
  See the [security policy](SECURITY.md) for private reporting.

## Commit Messages

Use [conventional commits](https://www.conventionalcommits.org/). The subject
says what changed and the body says why it matters to someone using the app.

```
feat(settings): add a font size selector

Small text was hard to read on high-resolution screens. The choice is kept
between launches.
```

## Pull Request Process

1. Branch from `main` and keep the pull request to one topic
2. Add a test for what you changed when it can be tested
3. Run the relevant checks above and describe what you verified, including any native steps still outstanding
4. Update the README for feature changes. For dependency changes, update the appropriate lockfile and run `node scripts/make-notices.mjs` for app dependencies
5. Open the pull request. [CI](.github/workflows/ci.yml) checks eligible changes on Windows, macOS and Linux. Website-only and Markdown-only changes can skip that matrix. Use GitHub Actions for build artifacts, including [Test Build](.github/workflows/test-build.yml) for desktop packages

## Reporting Bugs

Use the [private reporting process](SECURITY.md) for vulnerabilities. For
ordinary bugs, remove personal details from screenshots and include the following.

- Operating system and version
- Steps to reproduce the issue
- Expected behavior
- Actual behavior
- Screenshots if applicable

## Feature Requests

A useful feature request includes the following.

- Clear description of the feature
- Use case and benefits
- Any implementation ideas you have

## License

By contributing, you agree that your contributions will be licensed under the
project's [Apache License 2.0](LICENSE), per Section 5 of that license. No
separate CLA is required.

## Questions

For questions, please open an issue or contact the maintainer at saqlainrazee@gmail.com.
