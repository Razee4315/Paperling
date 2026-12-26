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

Dark, Graphite, Nord, Midnight, Light, Paper, and Dracula — all tuned for WCAG AA contrast.

|                                   Dark                                   |                                   Light                                    |                                   Paper                                    |
| :----------------------------------------------------------------------: | :------------------------------------------------------------------------: | :------------------------------------------------------------------------: |
| <img src="images/theme-dark.png" width="280" alt="Paperling Dark theme"> | <img src="images/theme-light.png" width="280" alt="Paperling Light theme"> | <img src="images/theme-paper.png" width="280" alt="Paperling Paper theme"> |

### File explorer &amp; command palette

|                                          File explorer                                          |                                  Command palette                                   |
| :---------------------------------------------------------------------------------------------: | :--------------------------------------------------------------------------------: |
| <img src="images/file-explorer.png" width="420" alt="Paperling file explorer with reader mode"> | <img src="images/command-palette.png" width="420" alt="Paperling command palette"> |

## Features

### <img src="images/art/icon-pencil.png" width="26" alt=""> Writing

- **Clean Interface** — minimal UI that stays out of your way
- **Reader / Split / Edit views** — Ctrl+E to toggle, Ctrl+\\ for split with bidirectional scroll sync
- **Typewriter mode** — caret stays vertically centered
- **Formatting toolbar** (toggleable) and shortcuts: Ctrl+B / Ctrl+I / Ctrl+K / Ctrl+/
- **Slash commands** — type `/` at line start for headings, lists, tables, math, mermaid, callouts, and more
- **Auto-pair** brackets, quotes, and code marks (toggleable in Settings); **list/quote continuation** on Enter
- **Tab in tables** moves between cells; auto-creates new rows
- **Visual table editing**: a toolbar appears when the caret is in a table, with buttons to add or delete rows and columns, set column alignment, and tidy the layout
- **Find & Replace** (Ctrl+F / Ctrl+H) with regex and match counter; **replace across a whole folder** from folder search (Ctrl+Shift+F)
- **Multiple cursors** — Ctrl+D selects the next occurrence; Ctrl/Cmd+click adds a cursor
- **Lists and tasks from the keyboard** — Tab / Shift+Tab nest items, numbered lists renumber, Ctrl+Enter ticks a task
- **Right-to-left languages** — Arabic, Hebrew, Persian and Urdu lines read right-to-left automatically; text-direction hotkey (Ctrl+Right Shift / Ctrl+Left Shift) can be rebound or disabled in Settings
- **Smart paste** — URL → link, rich HTML → markdown, TSV → GFM table
- **Folding** — collapse headings, lists and code blocks from the gutter or Ctrl+Shift+[ / ]
- **Text commands** — sort lines, change case, and insert the date, from the palette or the slash menu
- **Table of contents** — insert one that stays linked and refreshes, or write `[TOC]`
- **Emoji** — `:rocket:` renders, and typing `:roc` offers matches

### <img src="images/art/icon-flask.png" width="26" alt=""> Preview

- **GitHub Flavored Markdown** with task lists, tables, strikethrough
- **Code blocks** with syntax highlighting and one-click copy; wide ones grow past the reading column
- **Math** via KaTeX with `$...$` or `\(...\)` inline and `$$...$$` or `\[...\]` for display equations — loaded only when needed
- **Chemistry** via mhchem — `$\ce{2 H2 + O2 -> 2 H2O}$`, ions, isotopes, Kröger-Vink defects
- **Mermaid diagrams** (` ```mermaid `) — flowcharts, sequence, class, state, gantt, ER, mindmaps; zoom, pan, fullscreen, copy as PNG, save as SVG
- **Callouts, #tags and %%comments%%** — Obsidian-style `> [!NOTE]` boxes (foldable), tag pills that search your folder, hidden comments
- **Image lightbox & drag-drop** — click to zoom, lazy loading, drop images to copy into `./images/`, and resize embeds with `![[image|WxH]]`
- **Interactive task checkboxes** — toggling writes back to source
- **Heading anchors** with click-to-jump
- **Wikilinks** `[[other-file]]`, `[[folder/note]]`, and `[[other-file#Heading]]` resolve across workspace subfolders and open tabs; Ctrl/Cmd+click follows links in the editor too, and Ctrl+Alt+← / → go back and forward
- **Frontmatter** rendered as an editable Properties card

### <img src="images/art/icon-sparkles.png" width="26" alt=""> AI assistant

<p align="center">
  <img src="images/art/scene-ai-magic.png" width="720" alt="The Paperling mascot in a wizard hat waving a wand over a page, turning messy scribbles into clean text">
</p>

- **AI side panel** — open it from the **AI** button next to Export (or `Alt+J` / `⌘J`). A VS Code-style chat docked on the right; content reflows beside it.
- **Ask mode** — chat about the current document: summarize it, find something, ask questions. Answers stream in live.
- **Agent mode** — describe a change in plain language and the AI proposes edits. They appear as an **inline diff in the editor** (green added / red removed) which you **review and accept or reject** — per change, or all at once. Nothing is written until you approve.
- **Selection assist** — select text and press `Alt+J` / `⌘J` to rewrite, explain, shorten, expand, continue, or translate it into any of 9 languages in place.
- **Bring your own model** — works with any OpenAI-compatible endpoint: OpenAI, Google Gemini (OpenAI-compat), Ollama, llama.cpp, and more. Configure it in **Settings → AI** on Windows, macOS or Linux; your API key is stored in the OS keychain.

### <img src="images/art/icon-folder.png" width="26" alt=""> Files & workflow

- **Command palette & Quick Switcher** (Ctrl+P) — search commands, workspace notes across subfolders, headings, toggles
- **Cheatsheet** (`?`) — every shortcut categorized and searchable
- **Settings modal** (Ctrl+,) — sidebar nav with Appearance / Editor / AI / About
- **New File** (Ctrl+N) and **Save As** (Ctrl+Shift+S)
- **Auto-save** (optional, debounced) with status indicator
- **External-change detection** — reload or keep your version when the file changes outside the app; Paperling never silently overwrites newer work
- **Crash-safe** — unsaved changes, even in never-saved notes, come back after a crash or force-quit
- **File history** — earlier versions of each file, kept locally for 30 days, with a diff and one-click restore
- **HTML files** — open `.html` pages rendered with their own styles in a sandbox where scripts can't run (including Android "Open with" for local HTML files)
- **File encodings** — UTF-16 and Windows-1252 notes open normally and save back unchanged
- **Copy as rich text or HTML** — paste a whole document into Word, Gmail or Google Docs with its formatting
- **Recent files** on the welcome screen — missing files marked
- **Restore last opened file** on launch
- **File Explorer** with inline expandable folder trees, a filter, recent folders, new note / new folder, rename (F2), duplicate, copy path, reveal in system file manager, and move to trash
- **Custom keyboard shortcuts** — rebind any command in Settings → Shortcuts
- **Outline pane** that follows the cursor
- **Backlinks panel** showing which notes in the current folder link to the open file

### <img src="images/art/icon-theme-swatches.png" width="26" alt=""> Customization

- **Seven themes** — Dark, Graphite, Nord, Midnight, Light, Paper, Dracula — with an adjustable accent color and WCAG AA contrast
- **Nine languages** — English, 简体中文, 繁體中文, Español, Français, Deutsch, 日本語, 한국어, and Português — following your OS language automatically or switchable live in Settings
- **Five bundled fonts plus custom system fonts** — Inter, Merriweather, Lora, Source Serif, Fira Sans, or a locally installed family
- **Four font sizes** and **adjustable reading width** — Default (800 px), Full width, or a custom width (480–1600 px)
- **Custom CSS** — add your own styles in Settings
- **WCAG-friendly** — visible focus rings, `prefers-reduced-motion` respected

### <img src="images/art/icon-bolt.png" width="26" alt=""> Platform

- **Native performance** — built with Tauri
- **Cross-platform** — Windows, macOS, Linux, and Android (arm64)

## <img src="images/art/icon-rocket.png" width="30" alt=""> Installation

Download the latest release from the [Releases](https://github.com/Razee4315/Paperling/releases/latest) page and pick the file for your device.

| Your device | File to pick (its name ends in) |
| --- | --- |
| **Windows**, almost every PC (Intel or AMD) | `x64-setup.exe` |
| **Windows on ARM** only, such as Snapdragon laptops | `arm64-setup.exe` |
| **Windows**, no installer | `x64-portable.zip` |
| **macOS**, Apple Silicon or Intel | `universal.dmg` |
| **Linux**, Debian or Ubuntu | `amd64.deb` |
| **Linux**, Fedora or openSUSE | `x86_64.rpm` |
| **Linux**, anything else | `amd64.AppImage` |
| **Android** 10 or newer, arm64 | `aarch64.apk` (allow "install unknown apps" once) |

Not sure about your Windows PC? Open _Settings → System → About_. "x64-based
processor" means x64, and "ARM-based processor" means arm64.

There are also `.msi` files for managed PCs. Use either the `.msi` or the
`setup.exe`, not both, or Windows can list Paperling twice.

### Scoop (Windows)

```powershell
scoop bucket add paperling https://github.com/Razee4315/scoop-bucket
scoop install paperling
```

Update with `scoop update paperling`, not with the update prompt inside the app.

### Nix (x86_64 Linux)

```sh
nix run github:Razee4315/Paperling
```

### If your system shows a warning

> **Note:** builds aren't code-signed yet, so Windows SmartScreen or macOS
> Gatekeeper may warn on first launch. On Windows choose _More info → Run anyway_.
>
> **Windows says "This app can't run on your PC":** the arm64 version was
> installed on an Intel or AMD PC. Uninstall every Paperling entry in _Settings →
> Apps_, then install the `x64-setup.exe` file. From version 1.5.0 the arm64
> installer stops with a message on the wrong kind of PC.
>
> **macOS:** recent macOS versions report an unsigned app as _"damaged and
> can't be opened"_ — right-click → _Open_ does **not** clear that message.
> After copying the app to `/Applications`, run this once in Terminal and it
> opens normally:
>
> ```sh
> xattr -cr /Applications/Paperling.app
> ```
>
> (Alternatively: System Settings → Privacy & Security → _Open Anyway_.) This
> is a consequence of shipping without Apple's paid notarization, not a broken
> download. Auto-update packages are signed and verified before installing.

## Development

### Prerequisites

- [Bun](https://bun.sh/) (1.4 or newer)
- [Rust](https://www.rust-lang.org/tools/install) and the
  [Tauri system packages](https://v2.tauri.app/start/prerequisites/) for your OS

### Setup

```bash
# Clone the repository
git clone https://github.com/Razee4315/Paperling.git
cd Paperling

# Install dependencies
bun install

# Run in development mode
bun run tauri dev

# Run the tests
bun run test

# Build for production
bun run tauri build
```

## <img src="images/art/icon-keyboard.png" width="30" alt=""> Keyboard Shortcuts

A few essentials — press `?` inside the app for the full searchable list.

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
| Find / Replace          | Ctrl+F / Ctrl+H                    |
| Bold / Italic / Link    | Ctrl+B / Ctrl+I / Ctrl+K           |
| Toggle blockquote       | Ctrl+/                             |
| AI panel / assist       | Alt+J (Windows) · ⌘J (macOS/Linux) |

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
