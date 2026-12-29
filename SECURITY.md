# Security Policy

## Supported versions

Only the latest release of Paperling receives security fixes. Please update to the newest version before reporting an issue.

## Reporting a vulnerability

Please do not report security vulnerabilities through public GitHub issues.

Open the [Security tab](https://github.com/Razee4315/Paperling/security) and choose **Report a vulnerability**. Please use a minimal example with invented notes and paths. Remove credentials, identifying details and private content from logs and screenshots.

Include the following in your report.

- A description of the issue and its impact
- Steps to reproduce it
- The Paperling version and operating system you tested on

You can expect an initial response within a few days. Once a fix is released, we will credit you in the release notes unless you prefer to stay anonymous.

## What to include in scope

Paperling handles local files on desktop and Android. The developer runs no service for note storage or AI requests. Please report issues that cross any of these boundaries.

- **Documents and native access.** Treat notes, linked assets and AI output as untrusted. Markdown allows sanitized HTML. Standalone HTML uses a sandboxed frame with scripts, forms and popups disabled. The main webview has no direct filesystem plugin grants. Desktop Rust commands can access paths permitted by the user's account. Android uses private storage and provider grants for external documents.
- **Network requests.** HTTPS images can load automatically in Markdown and HTML and during export. Disable **Settings → Editor → Load remote images** before reading untrusted files. Custom CSS can request images independently. External links can open another app. Desktop copies check GitHub for updates unless installed through the Microsoft Store, the Paperling Nix flake, Flatpak or Snap.
- **Local copies.** File history can store complete text on open and associates versions with a path. Turn off **Settings → Editor → Keep file history** before opening sensitive files. Draft recovery stays active. Recent paths, Android working copies and AI transcripts can also contain sensitive information. The app does not encrypt these records separately. Before clearing Android app data or uninstalling, verify that you have copies of private Notes, linked images and recent edits to device files outside Paperling. See [Android backups](https://razee4315.github.io/Paperling/markdown-viewer-android/#backup) and the [separate steps for 1.0.50](https://razee4315.github.io/Paperling/download/#android).
- **Desktop AI.** AI is off by default. A panel request can include the open note even with a selection. Use a trusted HTTPS endpoint and put secrets only in the API key field. For HTTP with a key, Paperling accepts only `localhost`, `*.localhost`, IPv4 loopback addresses (`127.0.0.0/8`) and `[::1]`. Keyless HTTP can send documents unencrypted over a network. The native AI client does not follow redirects.
- **Credentials and chats.** The app matches the saved key and new chats to a normalized endpoint URL, including the path and an optional public `api-version` parameter. No other query parameters are accepted. Each new chat also records the file path or a temporary tab ID. Changing the model or account at the same endpoint can reuse context. The app reads the key into memory and uses the OS credential store when available. Migrated keys require confirmation of the full address before use. Older profiles may contain a plaintext key until migration or removal succeeds.
- **Website and distribution.** The static [website](docs/) is hosted on GitHub Pages and built separately from the app. Report problems with the website, published packages and update verification privately as well.

See the [privacy policy](https://razee4315.github.io/Paperling/privacy/) for retention, removal and migration details. If a key may have been exposed, revoke it with the provider. Removing a local copy leaves the provider's credential and records unchanged.
