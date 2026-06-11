# ArXiv Paper Summarizer

A Chrome extension that summarizes arxiv papers using LLM APIs. Click the extension icon on any arxiv (or alphaxiv) page to get a detailed, structured summary in a side panel.

## Features

- **One-click summarization** of any arxiv paper via the side panel
- **Multi-provider LLM support**: Anthropic (Claude), OpenAI (GPT), Google (Gemini)
- **Streaming output** with a **Stop button** to abort generation at any point
- **Chat about the paper** - a dedicated Chat tab with multi-turn conversation, a per-message model picker, per-paper persistent history, message copy/retry, chat export, and on-demand suggested questions
- **Multimodal chat** - attach rendered PDF pages (figures, tables, architecture diagrams) as images so vision models can analyze them directly
- **Pipeline diagram** - ask the model to draw the paper's method as a clean SVG diagram, rendered inline and downloadable; an "Include pipeline diagram in summary" checkbox embeds it directly in the generated summary (and in the markdown export)
- **Library with folders** - browse, reopen, and delete every paper you've summarized or chatted about; organize papers into folders (create, rename, delete) and filter by folder
- **Instant arxiv metadata** - title and authors come from the arxiv API, no LLM call needed
- **Summary caching** - revisiting a paper shows the cached summary instantly, with the page count and model noted in the badge
- **Markdown or HTML export** with smart filenames; HTML export is a standalone styled page with the diagram inlined and math rendered, markdown embeds the diagram as a data-URI image
- **Customizable prompts** - edit any mode's prompt; customizations persist across sessions
- **PDF page control** - configure how many pages to extract, with auto-detected page count and a truncation warning when the text exceeds the context limit
- **Dark/Light/Auto theme** support
- **AlphaXiv support** - works on alphaxiv.org pages too

## Summary Structure

Each summary includes:
- Paper title, link, authors & affiliations
- TL;DR
- Motivation & Problem Statement
- Key Contributions
- Methodology (implementation-level detail)
- Key Results (with tables where appropriate)
- Limitations & Future Work
- Key Takeaways

## Installation

1. Clone this repository:
   ```bash
   git clone https://github.com/armancohan/arxiv-mm-summarizer.git
   ```
2. Open Chrome and navigate to `chrome://extensions/`
3. Enable **Developer mode** (toggle in top right)
4. Click **Load unpacked** and select the cloned folder
5. Click the extension icon on any arxiv paper page
6. Open **Settings** (gear icon) and enter your API key

## Supported Models

| Provider | Default Models |
|----------|----------------|
| Anthropic | Claude Opus 4.6, Claude Sonnet 4.6 |
| OpenAI | GPT-5.4, GPT-4o |
| Google | Gemini 3.1 Pro, Gemini 3.1 Flash |

Each provider uses its own API key, stored separately.

The model list is fully editable: open **Settings → Manage models...** to see all models grouped by provider. You can add a model (display name plus API model ID), edit an existing one with the pencil button, assign it to a different provider group (which determines the API used to call it), or remove any model, including the defaults. A **Restore Defaults** button brings back the built-in lists. Custom models appear in both the settings model picker and the chat model picker.

## Configuration

All settings are accessible via the gear icon in the side panel:

- **Default Model** - one grouped picker covering all providers; the provider is inferred from the model's group
- **Manage models** - add, edit, or remove models (name + model ID + optional max output tokens) and assign each to a provider group
- **API Keys** - all three provider keys visible and editable at once
- **Max PDF Pages** - default pages to extract (also adjustable per-paper before summarizing, and from the chat toolbar; chat re-extracts automatically when the value changes)
- **Theme** - Auto (system), Light, or Dark

## Development

### File Structure

```
arxiv-mm-summarizer/
├── manifest.json       # Chrome Extension Manifest V3
├── background.js       # Service worker - handles icon click, opens side panel
├── sidepanel.html      # Side panel UI
├── sidepanel.css       # Styles (light + dark mode)
├── sidepanel.js        # Core logic: PDF extraction, LLM APIs, caching, export
├── icons/              # Extension icons (16/48/128px)
└── lib/
    ├── pdf.min.mjs     # PDF.js library
    └── pdf.worker.min.mjs
```

### Running Tests

```bash
npm install
npm test
```

### Architecture

- **No backend server** - calls LLM APIs directly from the extension
- **Client-side PDF extraction** - PDF.js runs in the browser
- **Chrome Side Panel API** - summary persists while you browse the paper
- **SSE streaming** - custom parser handles all three providers' streaming formats

## License

MIT
