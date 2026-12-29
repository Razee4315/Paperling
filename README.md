<p align="center">
  <img src="docs/public/readme-banner.png" alt="The Paperling paper mascot walking with its pencil, book, flask, diagram, magnifier, and rocket" width="100%">
</p>

<p align="center">
  <img src="public/icon.svg" width="80" alt="Paperling Logo">
  <h1 align="center">Paperling</h1>
</p>

<p align="center">
  <strong>A no-setup Markdown reader and editor.</strong> Open any <code>.md</code> file and read it beautifully, edit with live preview (math, chemistry, and diagrams as you type), and use an optional AI (bring your own model) that proposes edits you accept or reject inline. No vaults, no plugins, no heavy app. Built with Tauri, React, and TypeScript.
</p>

<p align="center">
  <a href="https://github.com/Razee4315/Paperling/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/Razee4315/Paperling?color=2ea043&label=download"></a>
  <a href="https://github.com/Razee4315/Paperling/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/Razee4315/Paperling/total?color=2ea043"></a>
  <a href="https://github.com/Razee4315/Paperling/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/Razee4315/Paperling?style=flat"></a>
  <img alt="Platforms" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Android-555">
  <a href="LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache%202.0-blue"></a>
  <img alt="Built with Tauri" src="https://img.shields.io/badge/built%20with-Tauri%20%2B%20Rust-FFC131">
</p>

<p align="center">
  <a href="https://github.com/Razee4315/Paperling/releases/latest"><b>⬇ Download</b></a> ·
  <a href="https://razee4315.github.io/Paperling/"><b>Website</b></a> ·
  <a href="#first-steps"><b>First steps</b></a> ·
  <a href="#features"><b>Features</b></a> ·
  <a href="CONTRIBUTING.md"><b>Contribute</b></a>
</p>

<p align="center">
  <img src="images/split-view.png" width="860" alt="Paperling in split view — Markdown source on the left, live preview with a task list and table on the right">
</p>

<p align="center">
  <img src="images/mobile-reader.png" width="280" alt="Paperling on Android — Reader mode showing Field Notes with a task list and inline math">
  <br>
  <sub><strong>📱 Now on Android</strong> — get the APK from the <a href="https://github.com/Razee4315/Paperling/releases/latest">releases page</a>.</sub>
</p>

## First steps

1. If the file is unfamiliar, turn off **Load remote images** in **Settings → Editor** first. On desktop, choose **Open file** on the welcome screen. On Android, use **Menu → Open from device** for a file outside Paperling or tap **Open** on the welcome screen to browse private notes.
2. Switch between **Reader** and **Edit** to view the formatted page or change the source. On desktop, **Split** shows both. Use **Save As** first if you want to keep the original untouched. New profiles have autosave enabled.
3. On desktop, open the command palette with **Ctrl+P** (**⌘P** on Mac) to find an action. On Android, choose **Menu → All commands**.

## Why Paperling?

<img src="images/art/scene-writing-desk.png" width="320" align="right" alt="The Paperling mascot typing at a cozy desk with a split-view monitor, coffee, and a plant">

As a developer, I frequently work with markdown files for documentation, notes, and project READMEs. The frustration of opening `.md` files in Notepad or basic text editors, only to see raw, unformatted text with all the symbols and syntax cluttering the content, inspired me to build Paperling.

I wanted something you just open and write in: it renders Markdown beautifully while keeping the raw text one keystroke away. Tools like Obsidian are powerful, but vaults, graphs, and plugins are overkill if you only want to open a file and edit it. Paperling stays out of that complexity and adds the things I actually reach for: math and chemistry that render live, and an optional AI (bring your own model) that proposes edits you accept or reject right in the text.

<br clear="right">

> The little paper fellow above lives inside the app too: it greets you on the welcome screen, gives you a 30-second tour on first launch, and naps in the corners of empty panels.

## Screenshots

**Math, chemistry, diagrams, and code — all rendered live as you type.**

<p align="center">
  <img src="images/showcase.png" width="860" alt="Paperling preview rendering an integral equation, a balanced chemical reaction, a Mermaid flowchart, and a syntax-highlighted code block">
</p>

### Seven themes

Dark, Graphite, Nord, Midnight, Light, Paper, and Dracula. You can adjust the accent color in Settings.

|                                   Dark                                   |                                   Light                                    |                                   Paper                                    |
| :----------------------------------------------------------------------: | :------------------------------------------------------------------------: | :------------------------------------------------------------------------: |
| <img src="images/theme-dark.png" width="280" alt="Paperling Dark theme"> | <img src="images/theme-light.png" width="280" alt="Paperling Light theme"> | <img src="images/theme-paper.png" width="280" alt="Paperling Paper theme"> |

### File explorer &amp; command palette

|                                          File explorer                                          |                                  Command palette                                   |
| :---------------------------------------------------------------------------------------------: | :--------------------------------------------------------------------------------: |
| <img src="images/file-explorer.png" width="420" alt="Paperling file explorer with reader mode"> | <img src="images/command-palette.png" width="420" alt="Paperling command palette"> |

## Features

The features below describe the current source. Older releases can differ. Shortcuts are desktop defaults. On macOS use ⌘ in place of Ctrl unless a separate shortcut is shown.

### <img src="images/art/icon-pencil.png" width="26" alt=""> Writing

- **Clean Interface** — minimal UI that stays out of your way
- **Reader / Split / Edit views** — Ctrl+E to toggle, Ctrl+\\ for split with bidirectional scroll sync
- **Typewriter mode** — caret stays vertically centered
- **Formatting toolbar** (toggleable) and shortcuts: Ctrl+B / Ctrl+I / Ctrl+K / Ctrl+/
- **Slash commands** — type `/` at line start for headings, lists, tables, math, mermaid, callouts, and more
- **Auto-pair** brackets, quotes, and code marks (toggleable in Settings); **list/quote continuation** on Enter
- **Tab in tables** moves between cells; auto-creates new rows
- **Visual table editing**: a toolbar appears when the caret is in a table, with buttons to add or delete rows and columns, set column alignment, and tidy the layout
- **Find & Replace** (Ctrl+F / Ctrl+H, ⌘F / ⌥⌘F on Mac) with regex and a match counter. Use Ctrl+Shift+F for literal folder search and replacement
- **Multiple cursors** — Ctrl+D selects the next occurrence. Ctrl/Cmd+click in ordinary text adds a cursor. On a recognized Markdown link, it follows the link
- **Lists and tasks from the keyboard** — Tab / Shift+Tab nest items, numbered lists renumber, Ctrl+Enter ticks a task
- **Right-to-left languages** — Arabic, Hebrew, Persian and Urdu lines read right-to-left automatically. On Windows and Linux, Ctrl+Right Shift sets RTL and Ctrl+Left Shift returns to Auto. Change the keyboard settings if these clash with your input method
- **Smart paste** — URL → link, rich HTML → markdown, TSV → GFM table
- **Folding** — collapse headings, lists and code blocks from the gutter or Ctrl+Shift+[ / ]
- **Text commands** — sort lines or change case from the command palette. Insert the date from the palette or the slash menu
- **Table of contents** — run **Insert or update table of contents** to create or refresh a linked list. Put `[TOC]` on its own line for a live list in the preview
- **Emoji** — `:rocket:` renders, and typing `:roc` offers matches

### <img src="images/art/icon-flask.png" width="26" alt=""> Preview

- **GitHub Flavored Markdown** with task lists, tables, strikethrough
- **Code blocks** with syntax highlighting and one-click copy; wide ones grow past the reading column
- **Math** via KaTeX (`$inline$`, `$$block$$`) — loaded only when needed
- **Chemistry** via mhchem — `$\ce{2 H2 + O2 -> 2 H2O}$`, ions, isotopes, Kröger-Vink defects
- **Mermaid diagrams** (` ```mermaid `) — flowcharts, sequence, class, state, gantt, ER, mindmaps; zoom, pan, fullscreen, copy as PNG, save as SVG
- **Callouts, #tags and %%comments%%** — use `> [!NOTE]` for an Obsidian-style callout, `> [!NOTE]-` to start collapsed or `> [!NOTE]+` to start expanded. Tag pills search your folder. Comments stay hidden in Reader
- **Image lightbox & drag-drop** — images load as needed. Click to zoom. On desktop, save your Markdown file first, then drop images to copy them into `./images/`. Resize embeds with `![[image|WxH]]`
- **Interactive task checkboxes** — toggling writes back to source
- **Heading anchors** with click-to-jump
- **Wikilinks** `[[other-file]]`, `[[folder/note]]`, and `[[other-file#Heading]]` resolve across workspace subfolders and open tabs. Use Ctrl+Alt+← / → to go back and forward
- **Frontmatter** rendered as an editable Properties card

### <img src="images/art/icon-sparkles.png" width="26" alt=""> AI assistant

<p align="center">
  <img src="images/art/scene-ai-magic.png" width="720" alt="The Paperling mascot in a wizard hat waving a wand over a page, turning messy scribbles into clean text">
</p>

AI is off by default and available on Windows, macOS and Linux. In **Settings → AI**, choose an OpenAI-compatible chat endpoint and model, then enable AI. Use a trusted HTTPS address for remote services. Put a key only in the API key field. Paperling allows a key over HTTP only for loopback addresses such as `localhost`. Without a key, HTTP can send your text unencrypted across a network. URLs can include a single public version parameter such as `?api-version=2025-01-01-preview`. Other query parameters, URL credentials and fragments are rejected.

- **Ask** — use the AI button with a note open to chat about it. Replies stream into the side panel. Check incomplete answers before using them.
- **Agent** — describe a change, then review the proposed edits in the editor. Accept or reject each change or the whole proposal. Autosave can write accepted changes.
- **Selection assist** — select text in Edit and press `Alt+J` on Windows, `⌘J` on macOS or `Ctrl+J` on Linux to rewrite, explain, shorten, expand or translate it. Leave embedded images out of the selection. Paperling stops the request if it detects a base64 image URL there.

**Before sending**, check the destination. The panel includes the open note (up to 100,000 characters), even with a selection. It can also send the selection separately and recent completed chat turns. For just a passage, use selection assist. **Test connection** sends a short test prompt without your note.

Paperling keeps one API key in the desktop credential store when available. It matches the full endpoint URL, including the path and API version. After upgrading, check the full address in **Settings → AI** before choosing **Use previous key here**. If Paperling cannot match an older key, enter it again.

New chats are associated with the full endpoint and the note path or temporary tab. Switching models or accounts at the same address can reuse context. Start a new chat when switching accounts or projects. Disabling AI keeps your configuration and local chats. Use the separate controls in **Settings → AI** to remove the saved key and delete chats.

### <img src="images/art/icon-folder.png" width="26" alt=""> Files & workflow

- **Command palette & Quick Switcher** (Ctrl+P) — search commands, workspace notes across subfolders, headings, toggles
- **Cheatsheet** (`?` outside the editor and text fields) — search keyboard shortcuts by command
- **Settings** (Ctrl+,) — search appearance, editor, shortcut, AI and app settings
- **New File** (Ctrl+N) and **Save As** (Ctrl+Shift+S)
- **Autosave** — enabled for new profiles. Once a file has a destination, changes can be written shortly after typing. Turn it off in **Settings → Editor** before editing if you want to save manually
- **External changes** — checks for conflicting versions and asks how to proceed. Keep a separate copy when comparing work from two devices
- **Crash recovery** — periodically copies unsaved text, including untitled notes, to local storage. Recent edits, very large drafts and tabs beyond the storage limit may be missing after a crash
- **File history** — compare and restore up to 40 versions per file from the past 30 days. Large notes can be skipped and older copies can remain until cleanup succeeds. Keep separate backups of important notes
- **HTML files** — open `.html` and `.htm` pages in a sandboxed reader with scripts disabled. Interactive pages and linked resources may look different
- **File encodings** — supports UTF-8, UTF-16 and Windows-1252. Saving a character outside the current encoding can require a switch to UTF-8
- **Copy as rich text** preserves formatting when pasting into Word, Gmail or Google Docs. **Copy as HTML** copies the markup as plain text
- **Recent files** on the welcome screen — missing files marked
- **Reopen last session** — restore saved tabs and cursor lines on launch. Turning this off leaves draft recovery active
- **File Explorer** with inline expandable folder trees, a filter, recent folders, new note / new folder, rename (F2), duplicate, copy path, reveal in the system file manager (desktop), and move to trash
- **Custom keyboard shortcuts** — rebind or disable listed commands in Settings → Shortcuts
- **Outline pane** that follows the cursor
- **Backlinks panel** showing which notes in the current folder link to the open file

**Large folders.** The native folder search checks up to 5,000 candidate files, skips documents over 5 MiB and returns up to 300 matching files. Dot-prefixed entries, symlinks and folders named `node_modules` or `target` are skipped. Narrow the folder and review the matches before replacing text across many files.

### <img src="images/art/icon-theme-swatches.png" width="26" alt=""> Customization

- **Seven themes** — Dark, Graphite, Nord, Midnight, Light, Paper, Dracula — with an adjustable accent color
- **Nine languages** — English, 简体中文, 繁體中文, Español, Français, Deutsch, 日本語, 한국어, and Português — following your OS language automatically or switchable live in Settings
- **Five bundled fonts plus custom system fonts** — Inter, Merriweather, Lora, Source Serif, Fira Sans, or a locally installed family
- **Four font sizes** and **adjustable reading width** — Default (800 px), Full width, or a custom width (480–1600 px)
- **Custom CSS** — add trusted styles in Settings. They apply across the app and can load external images
- **Accessibility** — keyboard navigation, visible focus indicators and support for reduced motion

### <img src="images/art/icon-bolt.png" width="26" alt=""> Platform

- **Native performance** — built with Tauri
- **Cross-platform** — Windows, macOS, Linux, and Android (arm64). The phone layout has Reader and Edit views, private Notes and a device picker. Saving to Downloads and exporting HTML require Android 10 or later. Split view, AI, PDF and Word export are desktop features

## Privacy and backups

- HTTPS images in Markdown and HTML can tell a host when you open a document. **Settings → Editor → Load remote images** is on by default. Turn it off before opening untrusted notes. Allowed images can also load during export or when a recipient opens an exported page.
- **File history** can store a full local copy just by opening a note. To prevent this, turn off **Settings → Editor → Keep file history** before opening it. Reusing a path can show the previous file's history. Reopening a saved version can refresh its date. To delete earlier versions, choose **Clear file history** and wait for **Cleared**. If deletion fails, copies may remain.
- **Draft recovery** separately copies unsaved text even with history and session reopening off. Save changes or explicitly discard them when closing each tab. On the welcome screen, **Clear recent files** removes file entries including pins. Recent folders, history and drafts are separate. Moving a file to trash keeps it in a nearby `.trash` folder.
- **Upgrading from Android 1.0.50?** Save to Downloads can fail in that version. Follow the [backup guide](release-notes/v1.6.0.md#before-you-update) before reopening any originals. Verify your private notes and edits to device files outside Paperling before uninstalling.
- **On newer Android versions**, Paperling uses a working copy for device files. If saving back fails, use **Save As** with a new name and check the copy before closing. Before clearing app data or uninstalling, save each important note to **Downloads** when available (Android 10+) or copy its source text into a trusted app and save it there. Back up linked images separately. Verify the backups outside Paperling.

Read the [privacy policy](https://razee4315.github.io/Paperling/privacy/) for retention limits, key migration, network requests and removal. The [Android guide](https://razee4315.github.io/Paperling/markdown-viewer-android/) explains device files and recovery.

## <img src="images/art/icon-rocket.png" width="30" alt=""> Installation

Download the latest release from the [Releases](https://github.com/Razee4315/Paperling/releases/latest) page and pick the file for your device.

| Your device | File to pick (its name ends in) |
| --- | --- |
| **Windows**, almost every PC (Intel or AMD) | `x64-setup.exe` |
| **Windows on ARM** only, such as Snapdragon laptops | `arm64-setup.exe` |
| **Windows**, no installer | `x64-portable.zip` |
| **macOS**, Apple Silicon or Intel | `universal.dmg` |
| **Linux**, x86_64 Debian or Ubuntu | `amd64.deb` |
| **Linux**, x86_64 Fedora or openSUSE | `x86_64.rpm` |
| **Linux**, x86_64 with AppImage support | `amd64.AppImage` |
| **Android 7.0+**, arm64 | `aarch64.apk` (Android 10+ for Downloads and HTML export) |

Not sure about your Windows PC? Open _Settings → System → About_. "x64-based
processor" means x64, and "ARM-based processor" means arm64.

There are also `.msi` files for managed PCs. Use either the `.msi` or the
`setup.exe`, not both, or Windows can list Paperling twice.

### Scoop (Windows)

```powershell
scoop bucket add paperling https://github.com/Razee4315/scoop-bucket
scoop install paperling
```

Use `scoop update paperling` to update this installation.

### Nix (x86_64 Linux)

With flakes enabled, run the source pinned to the 1.6.0 release.

```sh
nix run github:Razee4315/Paperling/v1.6.0
```

Omit `/v1.6.0` to try development code from the default branch. For a prebuilt
installer, choose one of the [published Linux packages](https://github.com/Razee4315/Paperling/releases/latest).

The flake build skips in-app update checks. If you installed Paperling in a Nix
profile, upgrade it through that profile. If you pinned the flake, update the
pin and rebuild your configuration.

### If your system shows a warning

Check that the file came from this project's [official releases](https://github.com/Razee4315/Paperling/releases) and matches your device. Stop if you cannot verify the source or your system reports a malicious or modified file.

- **Windows** — the downloadable desktop installer is unsigned, so SmartScreen may show a warning. If Windows says the app cannot run on your PC, check the architecture first. Use the x64 installer on x64-based PCs.
- **macOS** — the app is not Apple-notarized. If Gatekeeper blocks it, review the notice in System Settings → Privacy & Security. Follow your device's security policy.

The built-in updater verifies signatures on update packages separately.

## Development

### Prerequisites

- [Bun](https://bun.sh/) and Node.js (CI uses Bun 1.4.0 and Node.js 24)
- [Rust](https://www.rust-lang.org/tools/install) and the
  [Tauri system packages](https://v2.tauri.app/start/prerequisites/) for your OS

### Setup

```bash
# Clone the repository
git clone https://github.com/Razee4315/Paperling.git
cd Paperling

# Install the locked frontend dependencies
bun install --frozen-lockfile

# Check the frontend
node node_modules/typescript/bin/tsc --noEmit
bun run test

# Start the native development app
bun run tauri dev
```

For the interface alone, use `bun run dev` and visit `http://localhost:1420/?fakefs=1`. Add `&mobile=1` for the phone layout. See [Contributing](CONTRIBUTING.md) for browser checks, Rust tests, website setup and GitHub build workflows.

## <img src="images/art/icon-keyboard.png" width="30" alt=""> Keyboard Shortcuts

These are desktop defaults. Use ⌘ for Ctrl on macOS, with the exceptions shown below. Press `?` outside a text field or the editor to search the list.

| Action                  | Shortcut                           |
| ----------------------- | ---------------------------------- |
| Command palette         | Ctrl+P                             |
| Cheatsheet              | ?                                  |
| Settings                | Ctrl+,                             |
| New file                | Ctrl+N                             |
| Open file               | Ctrl+O                             |
| Save                    | Ctrl+S                             |
| Save As                 | Ctrl+Shift+S                       |
| Toggle Reader / Edit    | Ctrl+E                             |
| Toggle Split view       | Ctrl+\\                            |
| File explorer / Outline | Ctrl+Shift+E / Ctrl+Shift+O        |
| Find / Replace          | Ctrl+F / Ctrl+H · ⌘F / ⌥⌘F on macOS |
| Bold / Italic / Link    | Ctrl+B / Ctrl+I / Ctrl+K           |
| Toggle blockquote       | Ctrl+/                             |
| AI panel / assist       | Alt+J on Windows · ⌘J on macOS · Ctrl+J on Linux |

## Tech Stack

- **Frontend**: React, TypeScript, Tailwind CSS
- **Backend**: Rust, Tauri v2
- **Build**: Vite

## Contributing

<img src="images/art/mascot-hug.png" width="130" align="right" alt="The Paperling mascot hugging a small page with a heart above its head">

Contributions are very welcome — code, docs, bug reports, or ideas.

- 🌱 **New here?** Browse [`good first issue`](https://github.com/Razee4315/Paperling/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) — small, scoped tasks to get started.
- 🗺️ See the [Roadmap](ROADMAP.md) for where Paperling is headed and where help is wanted.
- 📦 Want to help with distribution? See [`packaging/`](packaging/) (Scoop, winget, Homebrew, and Nix).
- 📋 Please read the [Contributing Guidelines](CONTRIBUTING.md) and [Code of Conduct](CODE_OF_CONDUCT.md) before opening a pull request.

Even a ⭐ helps others discover the project.

## Author

**Saqlain Abbas**  
Email: saqlainrazee@gmail.com  
GitHub: [@Razee4315](https://github.com/Razee4315)
Linkedin: [@saqlain.razee](https://www.linkedin.com/in/saqlainrazee/)

## License

Paperling is licensed under the **[Apache License 2.0](LICENSE)**: free to use, modify, and distribute for both personal and commercial purposes, with an explicit patent grant. Just keep the license and [NOTICE](NOTICE) with copies you redistribute.

<p align="center">
  <img src="images/art/mascot-sleep.png" width="110" alt="The Paperling mascot asleep, zzz">
  <br>
  <sub><code>~ end of file ~</code></sub>
</p>
