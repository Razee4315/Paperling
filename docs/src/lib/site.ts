export const SITE = {
  name: "Paperling",
  origin: "https://razee4315.github.io",
  base: "/Paperling/",
  repo: "https://github.com/Razee4315/Paperling",
  releases: "https://github.com/Razee4315/Paperling/releases/latest",
  notes: "https://github.com/Razee4315/Paperling/blob/v1.6.0/release-notes/v1.6.0.md",
};

// WEB-01: one URL policy for navigation, canonicals, JSON-LD and the sitemap.
// Keep the established project path; relative links break on nested Pages routes.
export function url(path = ""): string {
  if (/^(https?:|mailto:|#)/.test(path)) return path;
  return SITE.base + path.replace(/^\/+/, "");
}
export function absolute(path = ""): string {
  return new URL(url(path), SITE.origin).href;
}

export const features = [
  {
    slug: "live-preview",
    title: "Markdown, beautifully rendered.",
    name: "Live preview",
    pageTitle: "Markdown Live Preview: Read, Edit or Split View",
    description:
      "Read a formatted page or edit the Markdown source. On desktop, Split view keeps both in sight as you type.",
    intro: "Read, write, or see both at once.",
    sections: [
      [
        "Read without the punctuation",
        "Open a .md file to see headings, tables, task lists, callouts and code. Ticking a task in Reader changes the Markdown too. To experiment, use Save As before you start.",
      ],
      [
        "Keep the source in sight",
        "On desktop, choose Split to scroll the source and preview together, or Edit for a full-width editor. On Android, tap Edit to change the text and Read to see the result.",
      ],
      [
        "Keep everyday Markdown portable",
        "Your files stay plain-text Markdown. Math and diagram extensions need a compatible renderer in other apps.",
      ],
    ],
  },
  {
    slug: "math-and-diagrams",
    title: "Big ideas. Clear notation.",
    name: "Math & diagrams",
    pageTitle: "Markdown Editor with Math, Chemistry & Mermaid",
    description:
      "Write KaTeX math, mhchem chemistry, and Mermaid diagrams directly in your Markdown documents.",
    intro: "Keep the equation, diagram, and explanation in one file.",
    sections: [
      [
        "Math that belongs in your notes",
        "Use $ for inline math and $$ for display equations. KaTeX renders the result in your preview.",
      ],
      [
        "Chemistry, without image attachments",
        "Write chemical formulae with mhchem notation inside math expressions. The formula stays editable text.",
      ],
      [
        "Diagrams from a few lines of text",
        "Use a fenced mermaid block for flowcharts, sequence diagrams, and more. Edit the text to update the diagram.",
      ],
    ],
  },
  {
    slug: "focused-writing",
    title: "Typewriter and Zen modes",
    name: "Focused writing",
    pageTitle: "Focused Markdown Writing: Typewriter & Zen Mode",
    description:
      "Write in typewriter or Zen mode, with slash commands, visual table tools, and seven built-in themes.",
    intro: "A comfortable page, with the tools close by.",
    sections: [
      [
        "Keep your place while typing",
        "Typewriter mode keeps the line you’re typing near the middle of the window. On desktop, turn it on in Settings → Editor. On Android, open Menu → All commands… and search for Typewriter.",
      ],
      [
        "Hide the toolbars and panels",
        "Turn on Zen mode in Settings → Editor. On desktop, F9 switches it on and off. On Android, tap Normal at the top to leave Zen mode.",
      ],
      [
        "Make structure feel natural",
        "Type / at the start of a line for headings, lists and tables. In a Markdown table, press Tab to move between cells or use the toolbar to add a column.",
      ],
      [
        "Make the page feel like yours",
        "Seven themes, adjustable reading fonts and width, right-to-left text support, custom shortcuts, and an optional Vim mode. The app itself speaks nine languages.",
      ],
    ],
  },
  {
    slug: "ai-assistant",
    title: "A second pair of eyes. Your final say.",
    name: "Optional AI",
    pageTitle: "Markdown Editor with Optional AI You Control",
    description:
      "On desktop, connect an OpenAI-compatible service to ask about a note or review proposed edits. Learn which text goes to the service before you send it.",
    intro: "AI is off by default. You can use the editor without it.",
    sections: [
      [
        "Bring a provider you choose",
        "On Windows, macOS or Linux, open Settings → AI and choose an endpoint and model. Enable AI when you’re ready. Use HTTPS for remote services. Put credentials in the API key field. Some providers charge for requests.",
      ],
      [
        "Choose how much to share",
        "The AI panel sends your request and the open note, including unsaved changes. It can also send recent chat and your selection separately. The note and selection are each limited to 100,000 characters in the panel. To share just a passage, select it in Edit. Open selection assist with Alt+J on Windows, Cmd+J on macOS or Ctrl+J on Linux.",
      ],
      [
        "Check the destination",
        "A local service can still log or forward requests. Check the endpoint before sending a private note. Test connection sends a short prompt without your note or chat.",
      ],
      [
        "Switching providers",
        "Paperling 1.6.0 uses a saved key only at the service address you approved. Chats also belong to the note you opened. In 1.5 and earlier, clear the API key before switching providers and start a new chat when changing providers or notes.",
      ],
      [
        "Review changes",
        "Use Ask for questions or Agent for suggested changes. Review each change in the editor and accept or reject it. Autosave can write accepted changes. Start a new chat when you switch projects or accounts.",
      ],
    ],
  },
  {
    slug: "local-files",
    title: "Open local Markdown files",
    name: "Local files",
    pageTitle: "Open Local Markdown Files Without a Vault",
    description:
      "Open ordinary Markdown files, browse a folder, follow wikilinks, and keep your notes in a portable text format.",
    intro: "Open the files you already have. No vault required.",
    sections: [
      [
        "Start with one file",
        "Open a .md file on desktop. To browse related notes, choose Options → Open folder… and select their folder. Autosave is on for new users. To keep the original unchanged, choose Save As before editing. For manual saves, turn off Autosave in Settings → Editor.",
      ],
      [
        "Find an earlier version",
        "With file history on, open File history in the menu to compare and restore recent versions. The history view covers the past 30 days, with up to 40 versions per file and limits on size and storage.",
      ],
      [
        "Keep a separate backup",
        "Paperling periodically copies unsaved text to this device. A crash can still cost recent edits, and large drafts or extra tabs may be missing. Save important work and keep a backup elsewhere.",
      ],
      [
        "Give your notes a little context",
        "Use Outline to jump to a heading. Link to a note with [[folder/note]] or [[note#Heading]]. Save the current note before checking Backlinks for other notes that point to it.",
      ],
      [
        "Search before replacing",
        "Find in Files searches for literal text in up to 5,000 files on disk, skipping dotfiles and files over 5 MiB. Paperling 1.6.0 also checks eligible open drafts. In 1.5 and earlier, save first and review your matches. Those versions search the files on disk and ignore spaces at either end of your search. Results list up to 300 files with up to 50 matching lines each. Replace can change every match in the listed files, including lines outside the preview.",
      ],
      [
        "Keep sync a separate choice",
        "There is no built-in cloud sync. Use your own storage tools, keep backups, and avoid simultaneous edits.",
      ],
    ],
  },
  {
    slug: "export",
    title: "Export Markdown to PDF, Word or HTML",
    name: "Export & sharing",
    pageTitle: "Export Markdown to PDF, Word & HTML",
    description:
      "Export Markdown to HTML, PDF or Word on desktop, or save an HTML page to Downloads on Android 10 and later.",
    intro: "Keep the Markdown original. Share a copy in another format.",
    sections: [
      [
        "Save a PDF",
        "Choose Export → PDF in the desktop title bar. On Windows or macOS, choose a filename and save location. On Linux, select a PDF destination in the print dialog. Open the PDF to check page breaks.",
      ],
      [
        "Make an editable Word document",
        "On desktop, choose Export → Word (.docx) and save the file. Open it in your word processor to check equations, diagrams and tables. Their formatting can change during conversion.",
      ],
      [
        "Share an HTML page",
        "On desktop, choose Export → HTML and save the page. On Android 10 or later, choose Menu → Export as HTML… to save it in Downloads. Online images can still contact their hosts when the recipient opens the page.",
      ],
      [
        "Print a paper copy",
        "On desktop, open Options (…) → Print… and choose a printer. If printing is unavailable, export a PDF and print it from your PDF viewer.",
      ],
    ],
  },
];

export const faqs = [
  [
    "Is Paperling free?",
    "Yes. Paperling is free and open source under Apache-2.0, for personal and commercial use. Optional third-party AI providers may charge for their service.",
  ],
  [
    "Do I need an account or a vault?",
    "No. Download the app and open a Markdown file. There is no Paperling account, vault setup, or plugin installation required for the bundled editor features.",
  ],
  [
    "Can I use it offline?",
    "Yes. You can read and edit local files offline. HTTPS images can load automatically by default. Before opening an unfamiliar file, turn off Load remote images in Settings → Editor. Custom CSS can request images separately. Desktop update checks and optional services can also use the network.",
  ],
  [
    "Which platforms can I download it for?",
    "Windows, macOS, Linux and Android. The Android APK on GitHub Releases is for arm64 devices. Saving to Downloads and exporting HTML require Android 10 or later. There is currently no iOS version.",
  ],
  [
    "Does Paperling support right-to-left languages?",
    "Yes. Arabic, Hebrew, Persian and Urdu lines read right-to-left automatically in the editor and the reader, while code stays left-to-right. You can also force a direction in Settings → Editor → Text direction.",
  ],
  [
    "Which languages is the app available in?",
    "Paperling supports English, Simplified Chinese, Traditional Chinese, Spanish, French, German, Japanese, Korean and Brazilian Portuguese. It follows your system language. You can change it in Settings → Appearance.",
  ],
  [
    "Can I use my existing Markdown notes?",
    "Yes. Open existing .md files directly. App-specific plugins, embeds, and some Markdown extensions from other editors may render differently. Keep a backup when trying a new workflow.",
  ],
  [
    "Does Paperling sync between devices?",
    "There is no built-in sync service. Your documents are ordinary files that you can manage with your own storage and backup tools. Avoid editing the same file simultaneously on multiple devices.",
  ],
  [
    "How do I keep the original file unchanged?",
    "Use Save As and give the copy a new name before editing or ticking tasks. Autosave starts on for new users. You can turn it off in Settings → Editor. Draft recovery and file history have storage limits, so keep separate backups.",
  ],
  [
    "Is the AI required?",
    "No. AI is off by default and available on desktop. The panel sends the open note, up to 100,000 characters, even if you select a passage. It may include recent chat and the selection too. Use selection assist to send just the selected passage with your request.",
  ],
  [
    "Where can I report a problem?",
    "For a bug, include your app version, operating system and steps to reproduce it in a GitHub issue. Issues are public. Remove notes, file paths, credentials and other private details. Use the repository’s private reporting option for security issues.",
  ],
];

export const utilityPages = [
  "download",
  "guide",
  "open-md-files",
  "markdown-viewer-android",
  "shortcuts",
  "faq",
  "privacy",
  "open-source",
  "changelog",
];
export const comparisonSlugs = ["obsidian", "typora", "vscode", "marktext"];
export const paths = [
  "",
  "features/",
  ...features.map((f) => `features/${f.slug}/`),
  "compare/",
  ...comparisonSlugs.map((s) => `compare/${s}/`),
  ...utilityPages.map((s) => `${s}/`),
];
