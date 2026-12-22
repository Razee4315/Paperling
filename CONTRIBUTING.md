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

You need [Bun](https://bun.sh/), [Rust](https://www.rust-lang.org/tools/install)
and the [Tauri system packages](https://v2.tauri.app/start/prerequisites/) for
your OS. Use Bun, not npm: npm refuses the `overrides` in `package.json`.

```bash
# Install dependencies
bun install

# Run the app in development mode
bun run tauri dev

# Work on the interface in a browser, without Rust
bun run dev

# Run the tests and the type check
bun run test
bun run tsc --noEmit

# Build for production
bun run tauri build
```

## Code Style

- **TypeScript/React**: Follow the existing code style. Use TypeScript strict mode.
- **Rust**: Follow standard Rust conventions. Run `cargo fmt` before committing.
- **CSS**: Use Tailwind CSS utilities and CSS variables for theming.

## Security: file-system access

The Tauri `fs` plugin is granted **no permissions at all**. Every read and write
goes through a Rust command, so the boundary is enforced in Rust, not in the
(untrusted) front-end:

- `read_file` / `get_file_info`: files the user explicitly opens.
- `read_image_file`: preview images, restricted to the open document's folder.
- `write_export_file`: exports, to a path the user chose in a save dialog.

**When adding a new Tauri command that takes a path from the front-end or from
document content, you MUST validate it**: reject `..` segments, absolute paths,
and drive-letter prefixes, then `canonicalize()` and confirm the result is still
inside the expected base directory before touching the file. Never grant the
webview `fs` permissions in `src-tauri/capabilities/`. See `validate_rel_path` / `read_image_file`
in `src-tauri/src/commands.rs` for the pattern.

## Commit Messages

Use [conventional commits](https://www.conventionalcommits.org/). The subject
says what changed and the body says why it matters to someone using the app:

```
feat(settings): add a font size selector

Small text was hard to read on high-resolution screens. The choice is kept
between launches.
```

## Pull Request Process

1. Branch from `main` and keep the pull request to one topic
2. Add a test for what you changed when it can be tested
3. Make sure `bun run test` and `bun run tsc --noEmit` pass
4. Update the README if you add or change a feature
5. Open the pull request. CI builds it on Windows, macOS and Linux

## Reporting Bugs

When reporting bugs, please include:

- Operating system and version
- Steps to reproduce the issue
- Expected behavior
- Actual behavior
- Screenshots if applicable

## Feature Requests

Feature requests are welcome. Please provide:

- Clear description of the feature
- Use case and benefits
- Any implementation ideas you have

## License

By contributing, you agree that your contributions will be licensed under the
project's [Apache License 2.0](LICENSE), per Section 5 of that license. No
separate CLA is required.

## Questions

For questions, please open an issue or contact the maintainer at saqlainrazee@gmail.com.
