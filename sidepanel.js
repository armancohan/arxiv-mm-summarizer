import * as pdfjsLib from "./lib/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = "./lib/pdf.worker.min.mjs";

// --- State ---
let currentUrl = "";
let currentPaperId = ""; // arxiv ID if available, otherwise a slug from URL
let currentPdfUrl = ""; // direct PDF download URL
let currentPaperLink = ""; // link to show in summary (arxiv abs page or original URL)
let isArxivPaper = false;
let summaryMarkdown = "";
let isSummarizing = false;
let extractedPaperText = ""; // cached for follow-up questions and chat
let extractedPaperPages = 0; // pages value used for the cached extraction
let cachedPdfData = null; // cached PDF ArrayBuffer from detectPageCount
let lastSummarizeMode = "summary";
let chatHistory = []; // [{role: "user"|"assistant", content}]
let isChatting = false;
let currentAbort = null; // AbortController for summary-style generation
let chatAbort = null; // AbortController for the in-flight chat reply
let paperMeta = null; // {id, title, authors[]} fetched from the arxiv API
let truncationInfo = null; // {pagesRead, approxPages} when paper text exceeded the context limit

// --- Clipboard helper (side panels often lose focus) ---
async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
  }
}

// --- DOM refs ---
const $ = (id) => document.getElementById(id);
const stateInitial = $("state-initial");
const stateReady = $("state-ready");
const stateLoading = $("state-loading");
const stateError = $("state-error");
const stateSummary = $("state-summary");
const loadingStatus = $("loading-status");
const errorMessage = $("error-message");
const summaryContent = $("summary-content");
const paperId = $("paper-id");

// --- UI state management ---
function showState(state) {
  [stateInitial, stateReady, stateLoading, stateError, stateSummary].forEach(
    (el) => el.classList.add("hidden")
  );
  state.classList.remove("hidden");
  // The back button returns to the paper actions, so hide it when already there (or before a paper is loaded)
  $("back-btn").classList.toggle("hidden", state === stateInitial || state === stateReady || state === stateLoading);
}

function showError(msg) {
  errorMessage.textContent = msg;
  showState(stateError);
}

function setLoading(msg) {
  loadingStatus.textContent = msg;
  showState(stateLoading);
}

// --- ArXiv URL parsing ---
function extractArxivId(url) {
  // Matches: arxiv.org or alphaxiv.org /abs/XXXX.XXXXX, /pdf/XXXX.XXXXX
  const match = url.match(/(?:arxiv|alphaxiv)\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5}(?:v\d+)?)/);
  return match ? match[1] : null;
}

function getPdfUrl(arxivId) {
  return `https://export.arxiv.org/pdf/${arxivId}`;
}

// Fetch title/authors from the arxiv API (free and instant; no LLM call needed)
async function fetchArxivMeta(arxivId) {
  try {
    const res = await fetch(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}`);
    if (!res.ok) return;
    const xml = new DOMParser().parseFromString(await res.text(), "text/xml");
    const entry = xml.getElementsByTagName("entry")[0];
    if (!entry) return;
    const title = entry.getElementsByTagName("title")[0]?.textContent.replace(/\s+/g, " ").trim();
    const authors = [...entry.getElementsByTagName("author")]
      .map((a) => a.getElementsByTagName("name")[0]?.textContent.trim())
      .filter(Boolean);
    if (!title) return;
    paperMeta = { id: arxivId, title, authors };
    if (currentPaperId === arxivId) {
      $("paper-title").textContent = title;
    }
  } catch {
    // metadata is a nice-to-have
  }
}

// --- Generic PDF URL detection ---
function isPdfUrl(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    // Direct .pdf link (works for any site)
    if (u.pathname.toLowerCase().endsWith(".pdf")) return true;
    // Known paper hosts that serve PDFs at specific paths
    if (u.hostname.includes("openreview.net") && u.pathname.includes("/pdf")) return true;
    if (u.hostname.includes("proceedings.neurips.cc")) return true;
    if (u.hostname.includes("proceedings.mlr.press")) return true;
    return false;
  } catch {
    return false;
  }
}

function slugFromUrl(url) {
  // Create a short, filesystem-safe ID from a URL (including query params for sites like OpenReview)
  try {
    const u = new URL(url);
    const full = (u.pathname + u.search).replace(/\.pdf$/i, "").replace(/[^a-zA-Z0-9]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
    const slug = full.slice(-60);
    return `${u.hostname.replace(/\./g, "_")}_${slug}`;
  } catch {
    return "paper";
  }
}

// --- PDF text extraction ---
// onStatus lets callers show progress somewhere other than the loading state (e.g. a chat bubble)
async function extractPdfText(pdfUrl, maxPages, onStatus = setLoading) {
  let arrayBuffer;
  if (cachedPdfData) {
    onStatus("Extracting text from PDF...");
    arrayBuffer = cachedPdfData;
  } else {
    onStatus("Downloading PDF...");
    const response = await fetch(pdfUrl);
    if (!response.ok) throw new Error(`Failed to download PDF (HTTP ${response.status})`);
    arrayBuffer = await response.arrayBuffer();
    cachedPdfData = arrayBuffer;
    onStatus("Extracting text from PDF...");
  }

  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer.slice(0)) }).promise;
  const totalPages = pdf.numPages;
  const pagesToRead = Math.min(totalPages, maxPages);
  const textParts = [];

  for (let i = 1; i <= pagesToRead; i++) {
    onStatus(`Extracting text... page ${i}/${pagesToRead}${pagesToRead < totalPages ? ` (of ${totalPages} total)` : ""}`);
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    const pageText = content.items.map((item) => item.str).join(" ");
    textParts.push(pageText);
  }

  return { text: textParts.join("\n\n"), pagesRead: pagesToRead, totalPages };
}

const MAX_CONTEXT_CHARS = 100000;

// Extract (or reuse) the paper text used as summary/chat context.
// Re-extracts when the requested page count differs from the cached extraction.
async function ensurePaperText(onStatus = setLoading) {
  const maxPages = Math.max(1, parseInt($("pages-input").value, 10) || 10);
  if (extractedPaperText && extractedPaperPages === maxPages) return extractedPaperText;
  const { text, pagesRead } = await extractPdfText(currentPdfUrl, maxPages, onStatus);
  if (text.trim().length < 100) {
    throw new Error("Could not extract meaningful text from the PDF.");
  }
  // Truncate to stay within context limits, and tell the user when that happens
  extractedPaperText = text.slice(0, MAX_CONTEXT_CHARS);
  extractedPaperPages = maxPages;
  if (text.length > MAX_CONTEXT_CHARS) {
    const approxPages = Math.max(1, Math.floor(pagesRead * (MAX_CONTEXT_CHARS / text.length)));
    truncationInfo = { pagesRead, approxPages };
  } else {
    truncationInfo = null;
  }
  updateTruncationNotes();
  return extractedPaperText;
}

function updateTruncationNotes() {
  const msg = truncationInfo
    ? `Context truncated: the model sees roughly ${truncationInfo.approxPages} of the ${truncationInfo.pagesRead} extracted pages (100k character limit).`
    : "";
  for (const id of ["truncation-note-chat", "truncation-note-summary"]) {
    const el = $(id);
    el.textContent = msg;
    el.classList.toggle("hidden", !msg);
  }
}

// --- PDF page rendering (for multimodal chat) ---
let pdfDocPromise = null;

function getPdfDoc() {
  if (!pdfDocPromise) {
    pdfDocPromise = (async () => {
      if (!cachedPdfData) {
        if (!currentPdfUrl) throw new Error("No PDF available for this paper.");
        const response = await fetch(currentPdfUrl);
        if (!response.ok) throw new Error(`Failed to download PDF (HTTP ${response.status})`);
        cachedPdfData = await response.arrayBuffer();
      }
      return pdfjsLib.getDocument({ data: new Uint8Array(cachedPdfData.slice(0)) }).promise;
    })();
    pdfDocPromise.catch(() => { pdfDocPromise = null; });
  }
  return pdfDocPromise;
}

async function renderPageToDataUrl(pageNum, targetWidth = 1024, quality = 0.8) {
  const pdf = await getPdfDoc();
  const page = await pdf.getPage(pageNum);
  const baseViewport = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: targetWidth / baseViewport.width });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext("2d");
  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvas.toDataURL("image/jpeg", quality);
}

// Keep the ready-state and chat-toolbar pages inputs in sync
function setPagesValue(value) {
  $("pages-input").value = value;
  $("chat-pages-input").value = value;
}

function setPagesMax(total) {
  $("pages-input").max = total;
  $("chat-pages-input").max = total;
}

// --- LLM API calls ---
const DEFAULT_MODELS = {
  anthropic: [
    { id: "claude-opus-4-6", name: "Claude Opus 4.6" },
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
  ],
  openai: [
    { id: "gpt-5.4", name: "GPT-5.4" },
    { id: "gpt-4o", name: "GPT-4o" },
  ],
  gemini: [
    { id: "gemini-3.1-pro-preview", name: "Gemini 3.1 Pro" },
    { id: "gemini-3.1-flash-preview", name: "Gemini 3.1 Flash" },
  ],
};

// User-editable model lists, stored per provider; defaults apply until edited
let modelLists = null;

async function getModelLists() {
  if (modelLists) return modelLists;
  const data = await chrome.storage.local.get(["modelLists"]);
  modelLists = data.modelLists || structuredClone(DEFAULT_MODELS);
  // Guard against empty or missing provider lists from older or corrupted storage
  for (const provider of Object.keys(DEFAULT_MODELS)) {
    if (!Array.isArray(modelLists[provider]) || modelLists[provider].length === 0) {
      modelLists[provider] = structuredClone(DEFAULT_MODELS[provider]);
    }
  }
  return modelLists;
}

async function saveModelLists(lists) {
  modelLists = lists;
  await chrome.storage.local.set({ modelLists: lists });
}

async function getModelMaxTokens(provider, modelId) {
  const lists = await getModelLists();
  const m = lists[provider]?.find((x) => x.id === modelId);
  return m?.maxTokens || 16384;
}

const SUMMARY_MODE = "summary";
const REPRO_MODE = "reproduction";
const FLASHCARD_MODE = "flashcards";
const DIAGRAM_MODE = "diagram";

// Prompts are templates; {{PAPER_LINK}} is replaced with the paper link at call time.
const DEFAULT_PROMPT_TEMPLATES = {};

DEFAULT_PROMPT_TEMPLATES[SUMMARY_MODE] = `You are an expert academic paper summarizer. Summarize the following paper with an extended summary with enough details that a practitioner can understand and implement it. Do not hallucinate details not present in the paper.

Structure your summary as follows:

# [Paper Title]

**Link:** {{PAPER_LINK}}
**Authors:** [names and affiliations, as identifiable from the text]

## TL;DR
A 2-3 sentence high-level summary accessible to a broad technical audience.

## Motivation, Problem Statement, and Prior work
* What problem does this paper address? 
* Why is it important? 
* How does prior work address this issue and why it is not sufficient? 
* Where are the gaps the work is targetting to address?

## Methodology
Describe the approach, model architecture, algorithm, or framework in enough detail that a practitioner could reimplement the core ideas. Be specific about what makes it novel compared to prior work.
* First describe the general approach in a high level. 
* Describe the full pipeline in the order it is actually executed with enough detail that a practioner can reproduce.
* If applicable, discuss components of the study, main objectives or research questions, overall design, specific models studies/used, losses, sampling, decoding, retrieval, optimization, filtering, or any other key mechanisms.
* If the work is an analysis framework or evaluation benchmark discuss any design decisions and main research questions and study design and approach.
* When helpful, translate the method into pseudocode or algorithmic steps.
* Methodology should include a clear and detailed explanation so it is easy to follow and reproduce.

## Key Results
Summarize the key experimental results, datasets used, and comparisons. Include specific numbers. Where appropriate, include a small Markdown results table highlighting the most important comparisons (e.g., method vs. baselines on key metrics).

## Limitations & Future Work
What limitations do the authors acknowledge? What future directions do they suggest?

## Key Takeaways
3-5 bullet points capturing the most important things a reader should remember.

## Highly Relevant References
From the paper's references, identify up to 3 that the paper most heavily builds upon (e.g., foundational methods it extends, key baselines, or core techniques it adapts). Prefer recent references (published within the last 1-2 years). For each, provide: the title, authors, year, a one-sentence description of its relevance to this paper, and the arxiv link if available.`;

DEFAULT_PROMPT_TEMPLATES[REPRO_MODE] = `You are helping me understand a research paper deeply enough that I could reproduce it, without making me read the full paper.

Your task is to produce an extended, reproduction-oriented technical brief of the paper.

**Link:** {{PAPER_LINK}}

Important goals:

* Prioritize technical clarity over brevity.
* Write for someone who knows the field but has not read the paper.
* Do not give a generic abstract-style summary.
* The summary shouldn't be too long. Aim for less than 1,500-2,000 words.
* Separate clearly between:
  1. what the paper explicitly states,
  2. what is a reasonable inference,
  3. what is missing or ambiguous.

Please organize the output into these sections:

## 1. Core idea in plain technical language

* What problem does the paper solve?
* How does pre-existing work solve that problem?
* What is the main claim or contribution?
* Why does the approach matter relative to prior work?

## 2. Problem setup

* Define the task, inputs, outputs, assumptions, and constraints.
* State the training and inference setting, of the parameters of the study.
* Clarify notation if needed.

## 3. Method explained step by step

* Describe the full pipeline in the order it is actually executed.
* Include model architecture, components, objectives, losses, sampling, decoding, retrieval, optimization, filtering, or any other key mechanisms.
* For equations, explain each term in words.
* When helpful, translate the method into pseudocode or algorithmic steps.

## 4. What I would need to reproduce it

* Datasets and splits
* Preprocessing
* Models used
* Training procedure
* Compute requirements
* Evaluation setup, datasets and baselines
* Ablations
* Any nontrivial implementation tricks or engineering details mentioned

## 5. Missing details and likely assumptions

* List details that are underspecified or omitted.
* For each one, give the most plausible assumption a reproducer might make.
* Mark these explicitly as inference, not stated fact.

## 6. Results and evidence

* What were the main empirical findings?
* Which comparisons matter most?
* What evidence actually supports the paper's claim?
* Mention important caveats, weak baselines, or possible confounds.

## 7. Failure modes and limitations

* What does the method likely struggle with?
* What limitations do the authors admit?
* What additional limitations are visible from the setup?

## 8. Minimal viable reproduction plan

* If I had limited time, compute, and engineering effort, describe the simplest version I could implement that still tests the core claim.

## 9. Questions to verify before implementation

* Give me a short list of concrete uncertainties I should resolve by checking appendix, code, supplementary material, or citations.

Style requirements:

* Be detailed.
* Prefer concrete details over broad descriptions.
* If the paper leaves something unclear, say so directly.
* DO NOT hallucinate missing numbers or settings.
* If details are absent, say "not specified in the paper" and then provide a clearly labeled best-guess assumption.

## 10. Highly Relevant References
From the paper's references, identify up to 3 that the paper most heavily builds upon (e.g., foundational methods it extends, key baselines, or core techniques it adapts). Prefer recent references (published within the last 1-2 years). For each, provide: the title, authors, year, a one-sentence description of its relevance to this paper, and the arxiv link if available.`;

DEFAULT_PROMPT_TEMPLATES[FLASHCARD_MODE] = `You are helping me create study flashcards from a research paper for future recall.

**Link:** {{PAPER_LINK}}

Generate 10-15 high-quality flashcards that cover:

1. **Core concepts and definitions** — Any new terms, frameworks, or concepts the paper introduces or defines (e.g., "monitorability tax", "CoT monitorability"). These are especially important because they may be adopted by future papers.
2. **Key methodology** — How the approach works at a high level, what makes it novel.
3. **Important distinctions** — How this work differs from prior approaches or baselines.
4. **Key results and takeaways** — The most significant findings and their implications.
5. **Limitations and open questions** — What the method cannot do or what remains unsolved.

Rules:
- Every question MUST be self-contained — a reader seeing the card months later should know which paper it refers to. Include the paper's short title (or acronym) and year in each question. For example, instead of "What is Compression Maximization?", write "In the ACON paper (2025), what is Compression Maximization?".
- Questions should test *understanding*, not rote memorization. Ask "why" and "how" questions, not "what was the accuracy on X".
- Answers should be concise (1-3 sentences) but complete enough to stand alone.
- For novel terminology introduced by the paper, create a dedicated card for each term with its precise definition and significance.
- Include the paper title and link on the first card.

Format your output EXACTLY as follows (this format is required for Anki import):

# [Paper Title] — Flashcards

**Link:** {{PAPER_LINK}}

Q: [question]
A: [answer]

Q: [question]
A: [answer]

(continue for all cards)

Do not number the cards. Use exactly "Q: " and "A: " prefixes. Put a blank line between each Q/A pair.`;

DEFAULT_PROMPT_TEMPLATES[DIAGRAM_MODE] = `You are an expert at visualizing machine learning systems. Create a clear, easy-to-understand diagram of the paper's overall method/pipeline as a single self-contained SVG image.

Paper link: {{PAPER_LINK}}

Requirements:
- Output ONLY the SVG code: start with <svg and end with </svg>. No markdown fences, no commentary before or after.
- Use viewBox="0 0 800 H" where you choose H so everything fits without crowding.
- Show the pipeline as labeled boxes connected by arrows, in the order the method actually executes: inputs, key components/stages, losses or objectives, outputs.
- Use the component names from the paper, each with a one-line plain-language description underneath.
- Clean style: white background rect, dark text (#1a1a2e), soft pastel box fills, rounded corners (rx="8"), font-family="Helvetica, Arial, sans-serif".
- Define an arrowhead with <marker> and use it on connector lines.
- Group related stages visually (e.g. training vs. inference) and add a short title at the top with the paper name.
- Font sizes 13-16; make sure no text overlaps or overflows its box.
- Everything must be inline: no external images, fonts, scripts, or stylesheets.`;

let promptOverrides = {}; // mode -> customized template, persisted in storage

async function loadPromptOverrides() {
  const data = await chrome.storage.local.get(["promptOverrides"]);
  promptOverrides = data.promptOverrides || {};
}

function getPromptTemplate(mode) {
  return promptOverrides[mode] || DEFAULT_PROMPT_TEMPLATES[mode] || DEFAULT_PROMPT_TEMPLATES[SUMMARY_MODE];
}

function buildPrompt(paperLink, mode = SUMMARY_MODE) {
  return getPromptTemplate(mode).replaceAll("{{PAPER_LINK}}", paperLink);
}

// --- SSE stream parser helper ---
async function readSSE(response, extractChunk, onText) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let fullText = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop(); // keep incomplete line in buffer

    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const data = line.slice(6);
      if (data === "[DONE]") continue;

      try {
        const json = JSON.parse(data);
        const chunk = extractChunk(json);
        if (chunk) {
          fullText += chunk;
          if (onText) onText(chunk, fullText);
        }
      } catch {
        // skip unparseable lines
      }
    }
  }

  return fullText;
}

// --- Provider-agnostic streaming chat ---
// messages: [{role: "user"|"assistant", content: string, images?: [jpegDataUrl]}, ...]
// onText(chunk, fullText) is called as tokens stream in. Returns the full response text.
function dataUrlToBase64(dataUrl) {
  return dataUrl.slice(dataUrl.indexOf(",") + 1);
}

async function streamChat({ provider, apiKey, model, system, messages, onText, maxTokens = 16384, signal }) {
  let response;
  let extractChunk;

  if (provider === "anthropic") {
    response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        stream: true,
        system,
        messages: messages.map((m) =>
          m.images?.length
            ? {
                role: m.role,
                content: [
                  ...m.images.map((d) => ({
                    type: "image",
                    source: { type: "base64", media_type: "image/jpeg", data: dataUrlToBase64(d) },
                  })),
                  { type: "text", text: m.content },
                ],
              }
            : { role: m.role, content: m.content }
        ),
      }),
    });
    extractChunk = (json) =>
      json.type === "content_block_delta" && json.delta?.text ? json.delta.text : null;
  } else if (provider === "gemini") {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${apiKey}`;
    response = await fetch(url, {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: messages.map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [
            ...(m.images || []).map((d) => ({
              inline_data: { mime_type: "image/jpeg", data: dataUrlToBase64(d) },
            })),
            { text: m.content },
          ],
        })),
        generationConfig: { maxOutputTokens: maxTokens },
      }),
    });
    extractChunk = (json) => json.candidates?.[0]?.content?.parts?.[0]?.text || null;
  } else {
    response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        max_completion_tokens: maxTokens,
        stream: true,
        messages: [
          { role: "system", content: system },
          ...messages.map((m) =>
            m.images?.length
              ? {
                  role: m.role,
                  content: [
                    { type: "text", text: m.content },
                    ...m.images.map((d) => ({ type: "image_url", image_url: { url: d } })),
                  ],
                }
              : { role: m.role, content: m.content }
          ),
        ],
      }),
    });
    extractChunk = (json) => json.choices?.[0]?.delta?.content || null;
  }

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    const providerName = { anthropic: "Anthropic", gemini: "Gemini", openai: "OpenAI" }[provider] || provider;
    throw new Error(err.error?.message || `${providerName} API error (${response.status})`);
  }

  return readSSE(response, extractChunk, onText);
}

async function summarize(paperText, arxivUrl, mode = SUMMARY_MODE) {
  const settings = await loadSettings();
  if (!settings.apiKey) {
    throw new Error("Please set your API key in Settings (gear icon).");
  }

  setLoading(mode === REPRO_MODE ? "Generating technical brief..." : mode === FLASHCARD_MODE ? "Generating flashcards..." : "Generating summary...");

  const prompt = buildPrompt(arxivUrl, mode);
  let started = false;

  return streamChat({
    provider: settings.provider,
    apiKey: settings.apiKey,
    model: settings.model,
    system: prompt,
    messages: [{ role: "user", content: `Here is the full text of the paper:\n\n${paperText}` }],
    maxTokens: await getModelMaxTokens(settings.provider, settings.model),
    signal: currentAbort?.signal,
    onText: (_chunk, fullText) => {
      if (!started) {
        showState(stateSummary);
        $("stop-btn").classList.remove("hidden");
        started = true;
      }
      summaryMarkdown = fullText;
      summaryContent.innerHTML = renderMarkdown(summaryMarkdown);
      summaryContent.scrollTop = summaryContent.scrollHeight;
    },
  });
}

// --- Markdown to HTML renderer ---
function renderMarkdown(md) {
  // Pre-process: extract math and tables before escaping HTML
  const mathBlocks = [];

  // Display math: \[...\] (LaTeX-style delimiters, often emitted by models)
  md = md.replace(/\\\[([\s\S]+?)\\\]/g, (_, tex) => {
    const placeholder = `%%MATH_${mathBlocks.length}%%`;
    mathBlocks.push({ tex: tex.trim(), display: true });
    return placeholder;
  });

  // Inline math: \(...\)
  md = md.replace(/\\\(([\s\S]+?)\\\)/g, (_, tex) => {
    const placeholder = `%%MATH_${mathBlocks.length}%%`;
    mathBlocks.push({ tex: tex.trim(), display: false });
    return placeholder;
  });

  // Display math: $$...$$ (possibly multiline)
  md = md.replace(/\$\$([\s\S]+?)\$\$/g, (_, tex) => {
    const placeholder = `%%MATH_${mathBlocks.length}%%`;
    mathBlocks.push({ tex: tex.trim(), display: true });
    return placeholder;
  });

  // Inline math: $...$  (not greedy, single line)
  md = md.replace(/\$([^\$\n]+?)\$/g, (_, tex) => {
    const placeholder = `%%MATH_${mathBlocks.length}%%`;
    mathBlocks.push({ tex: tex.trim(), display: false });
    return placeholder;
  });

  const tableBlocks = [];
  md = md.replace(/((?:^\|.+\|$\n?){2,})/gm, (match) => {
    const placeholder = `%%TABLE_${tableBlocks.length}%%`;
    tableBlocks.push(match.trim());
    return placeholder;
  });

  let html = md
    // Escape HTML
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    // Markdown links [text](url) — before other inline formatting
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    // Headers (#### and deeper all map to h4)
    .replace(/^#{4,6} (.+)$/gm, "<h4>$1</h4>")
    .replace(/^### (.+)$/gm, "<h3>$1</h3>")
    .replace(/^## (.+)$/gm, "<h2>$1</h2>")
    .replace(/^# (.+)$/gm, "<h1>$1</h1>")
    // Bold and italic
    .replace(/\*\*\*(.+?)\*\*\*/g, "<strong><em>$1</em></strong>")
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\*(.+?)\*/g, "<em>$1</em>")
    // Inline code
    .replace(/`(.+?)`/g, "<code>$1</code>")
    // Blockquotes
    .replace(/^&gt; (.+)$/gm, "<blockquote>$1</blockquote>")
    // Unordered lists
    .replace(/^- (.+)$/gm, "<li>$1</li>")
    // Ordered lists
    .replace(/^\d+\. (.+)$/gm, "<li>$1</li>")
    // Bare URLs (not already inside an href or anchor tag)
    .replace(/(?<!href="|">)(https?:\/\/[^\s<)"]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>')
    // Paragraphs (double newline)
    .replace(/\n\n/g, "</p><p>")
    // Single newlines
    .replace(/\n/g, "<br>");

  // Wrap consecutive <li> in <ul>
  html = html.replace(/((?:<li>.*?<\/li>(?:<br>)?)+)/g, "<ul>$1</ul>");
  html = html.replace(/<br><\/ul>/g, "</ul>");
  html = html.replace(/<ul><br>/g, "<ul>");

  // Restore table blocks as HTML tables
  for (let i = 0; i < tableBlocks.length; i++) {
    const tableHtml = renderTable(tableBlocks[i]);
    html = html.replace(`%%TABLE_${i}%%`, tableHtml);
  }

  // Restore math blocks rendered with KaTeX
  for (let i = 0; i < mathBlocks.length; i++) {
    const { tex, display } = mathBlocks[i];
    let rendered;
    try {
      rendered = katex.renderToString(tex, { displayMode: display, throwOnError: false });
    } catch {
      rendered = `<code>${escapeHtml(tex)}</code>`;
    }
    html = html.replace(`%%MATH_${i}%%`, rendered);
  }

  return `<p>${html}</p>`
    .replace(/<p><\/p>/g, "")
    .replace(/<p><h/g, "<h")
    .replace(/<\/h(\d)><\/p>/g, "</h$1>")
    .replace(/<p><ul>/g, "<ul>")
    .replace(/<\/ul><\/p>/g, "</ul>")
    .replace(/<p><blockquote>/g, "<blockquote>")
    .replace(/<\/blockquote><\/p>/g, "</blockquote>")
    .replace(/<p><table/g, "<table")
    .replace(/<\/table><\/p>/g, "</table>");
}

function renderTable(tableBlock) {
  const rows = tableBlock.split("\n").filter((r) => r.trim());
  if (rows.length < 2) return tableBlock;

  // Check if second row is a separator (e.g., |---|---|)
  const isSeparator = (row) => /^\|[\s\-:|]+\|$/.test(row.trim());
  const hasSeparator = isSeparator(rows[1]);

  const parseRow = (row) =>
    row.split("|").slice(1, -1).map((cell) => cell.trim());

  let html = '<table>';

  if (hasSeparator) {
    // Header row
    const headerCells = parseRow(rows[0]);
    html += "<thead><tr>" + headerCells.map((c) => `<th>${escapeHtml(c)}</th>`).join("") + "</tr></thead>";
    // Body rows
    html += "<tbody>";
    for (let i = 2; i < rows.length; i++) {
      const cells = parseRow(rows[i]);
      html += "<tr>" + cells.map((c) => `<td>${escapeHtml(c)}</td>`).join("") + "</tr>";
    }
    html += "</tbody>";
  } else {
    // No header separator — all body rows
    html += "<tbody>";
    for (const row of rows) {
      const cells = parseRow(row);
      html += "<tr>" + cells.map((c) => `<td>${escapeHtml(c)}</td>`).join("") + "</tr>";
    }
    html += "</tbody>";
  }

  html += "</table>";
  return html;
}

function escapeHtml(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// --- Settings ---
const API_KEY_KEYS = {
  anthropic: "apiKey_anthropic",
  openai: "apiKey_openai",
  gemini: "apiKey_gemini",
};

async function loadSettings() {
  const keys = ["provider", "model", "maxPages", "theme", ...Object.values(API_KEY_KEYS)];
  const data = await chrome.storage.local.get(keys);
  const provider = data.provider || "anthropic";
  const lists = await getModelLists();
  return {
    provider,
    apiKey: data[API_KEY_KEYS[provider]] || "",
    apiKeys: {
      anthropic: data[API_KEY_KEYS.anthropic] || "",
      openai: data[API_KEY_KEYS.openai] || "",
      gemini: data[API_KEY_KEYS.gemini] || "",
    },
    model: data.model || lists[provider][0].id,
    maxPages: data.maxPages || 10,
    theme: data.theme || "auto",
  };
}

async function saveSettings(provider, apiKeys, model, maxPages, theme) {
  await chrome.storage.local.set({
    provider,
    model,
    maxPages,
    theme,
    [API_KEY_KEYS.anthropic]: apiKeys.anthropic,
    [API_KEY_KEYS.openai]: apiKeys.openai,
    [API_KEY_KEYS.gemini]: apiKeys.gemini,
  });
}

// --- Theme ---
function applyTheme(theme) {
  if (theme === "auto") {
    document.body.removeAttribute("data-theme");
  } else {
    document.body.setAttribute("data-theme", theme);
  }
}

// Fill a <select> with all models grouped by provider; option values are "provider::modelId"
function populateGroupedModelSelect(sel, lists) {
  sel.innerHTML = "";
  for (const [prov, models] of Object.entries(lists)) {
    const group = document.createElement("optgroup");
    group.label = PROVIDER_NAMES[prov] || prov;
    for (const m of models) {
      const opt = document.createElement("option");
      opt.value = `${prov}::${m.id}`;
      opt.textContent = m.name;
      group.appendChild(opt);
    }
    sel.appendChild(group);
  }
}

// --- Cache ---
async function getCachedSummary(paperId) {
  const key = `cache_${paperId}`;
  const data = await chrome.storage.local.get([key]);
  return data[key] || null;
}

async function setCachedSummary(paperId, markdown) {
  const key = `cache_${paperId}`;
  const settings = await loadSettings();
  await chrome.storage.local.set({
    [key]: { markdown, timestamp: Date.now(), pages: extractedPaperPages, model: settings.model },
  });
  await updateLibraryIndex();
}

// --- Library index ---
async function getLibraryIndex() {
  const data = await chrome.storage.local.get(["libraryIndex"]);
  return data.libraryIndex || {};
}

async function saveLibraryIndex(index) {
  await chrome.storage.local.set({ libraryIndex: index });
}

async function getFolders() {
  const data = await chrome.storage.local.get(["folders"]);
  return data.folders || {};
}

async function saveFolders(folders) {
  await chrome.storage.local.set({ folders });
}

async function updateLibraryIndex() {
  if (!currentPaperId) return;
  const index = await getLibraryIndex();
  const titleFromMd = summaryMarkdown.match(/^# (.+)$/m)?.[1]?.trim();
  const prev = index[currentPaperId] || {};
  index[currentPaperId] = {
    ...prev, // keep folderId and any other organizational metadata
    id: currentPaperId,
    title: paperMeta?.title || titleFromMd || prev.title || currentPaperId,
    link: currentPaperLink,
    updated: Date.now(),
  };
  await saveLibraryIndex(index);
}

async function deleteLibraryEntry(id) {
  await chrome.storage.local.remove([
    `cache_${id}`,
    `cache_${id}_repro`,
    `cache_${id}_flash`,
    `cache_${id}_diagram`,
    `chat_${id}`,
  ]);
  const index = await getLibraryIndex();
  delete index[id];
  await saveLibraryIndex(index);
}

// --- Smart filename ---
function generateFilename(paperId, markdown, mode = SUMMARY_MODE, ext = "md") {
  // Extract year and month from arxiv ID (YYMM.NNNNN -> 20YY-MM)
  const dateMatch = paperId.match(/^(\d{2})(\d{2})/);
  const datePart = dateMatch ? `20${dateMatch[1]}-${dateMatch[2]}` : "paper";

  // Extract title from first "# Title" line
  const titleMatch = markdown.match(/^# (.+)$/m);
  let titleSlug = "Paper";
  if (titleMatch) {
    titleSlug = titleMatch[1]
      .replace(/[^a-zA-Z0-9\s]/g, "")
      .trim()
      .split(/\s+/)
      .slice(0, 3)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
      .join("");
  }

  const suffix = mode === REPRO_MODE ? "ReproBrief" : mode === FLASHCARD_MODE ? "Flashcards" : "Summary";
  return `${datePart}_${titleSlug}_${suffix}.${ext}`;
}

// --- File export ---
function downloadFile(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function downloadMarkdown(markdown, filename) {
  downloadFile(markdown, filename, "text/markdown");
}

// Strip anything executable from a model-generated SVG before inlining it in an HTML export
function sanitizeSvg(svg) {
  return svg
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, "")
    .replace(/\son\w+\s*=\s*"[^"]*"/gi, "")
    .replace(/\son\w+\s*=\s*'[^']*'/gi, "")
    .replace(/(href|xlink:href)\s*=\s*["']\s*javascript:[^"']*["']/gi, "");
}

function buildExportMarkdown() {
  let md = summaryMarkdown;
  // Embed the diagram as a data-URI image; raw inline <svg> is stripped by most markdown viewers
  if (summaryHasEmbeddedDiagram && diagramSvg) {
    const b64 = btoa(unescape(encodeURIComponent(diagramSvg)));
    md += `\n\n## Pipeline Diagram\n\n![Pipeline Diagram](data:image/svg+xml;base64,${b64})\n`;
  }
  return md;
}

async function buildExportHtml() {
  const container = document.createElement("div");
  container.innerHTML = renderMarkdown(summaryMarkdown);
  if (summaryHasEmbeddedDiagram && diagramSvg) {
    const wrapper = document.createElement("div");
    wrapper.innerHTML = `<h2>Pipeline Diagram</h2>${sanitizeSvg(diagramSvg)}`;
    const headings = [...container.querySelectorAll("h2")];
    const target = headings.find((h) => /method/i.test(h.textContent));
    if (target) {
      container.insertBefore(wrapper, target);
    } else {
      container.appendChild(wrapper);
    }
  }

  // Inline the bundled KaTeX CSS so math renders in the standalone file
  let katexCss = "";
  try {
    katexCss = await (await fetch("lib/katex.min.css")).text();
  } catch {
    // math falls back to unstyled MathML/HTML
  }

  const title = paperMeta?.title || summaryMarkdown.match(/^# (.+)$/m)?.[1]?.trim() || "Paper Summary";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}</title>
<style>
${katexCss}
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 780px; margin: 40px auto; padding: 0 24px; color: #1a1a2e; line-height: 1.7; font-size: 15px; }
h1 { font-size: 26px; margin-bottom: 6px; }
h2 { font-size: 20px; margin: 28px 0 10px; padding-bottom: 4px; border-bottom: 1px solid #e2e5ea; }
h3 { font-size: 16px; margin: 20px 0 8px; }
p { margin-bottom: 12px; }
ul, ol { margin: 10px 0 14px 24px; }
li { margin-bottom: 5px; }
code { background: #f1f5f9; padding: 1px 5px; border-radius: 3px; font-size: 13px; font-family: "SF Mono", Monaco, monospace; }
blockquote { border-left: 3px solid #b91c1c; padding-left: 14px; margin: 14px 0; color: #64748b; font-style: italic; }
a { color: #b91c1c; }
table { width: 100%; border-collapse: collapse; margin: 14px 0; font-size: 14px; }
th, td { border: 1px solid #e2e5ea; padding: 7px 11px; text-align: left; }
th { background: #f8f9fb; }
tbody tr:nth-child(even) { background: #fafbfc; }
svg { max-width: 100%; height: auto; }
.katex-display { margin: 14px 0; overflow-x: auto; }
</style>
</head>
<body>
${container.innerHTML}
</body>
</html>`;
}

// --- Main flow ---
async function handleSummarize(forceRefresh = false, mode = SUMMARY_MODE) {
  if (isSummarizing) return;
  isSummarizing = true;
  currentAbort = new AbortController();
  lastSummarizeMode = mode;

  // Use mode-specific cache key
  const cacheId = mode === REPRO_MODE ? `${currentPaperId}_repro` : mode === FLASHCARD_MODE ? `${currentPaperId}_flash` : currentPaperId;

  try {
    // The summary tab must be active so streamed output is visible
    switchView("summary");
    showSummaryBody();

    // Check cache first (unless forced refresh)
    if (!forceRefresh) {
      const cached = await getCachedSummary(cacheId);
      if (cached) {
        summaryMarkdown = cached.markdown;
        summaryContent.innerHTML = renderMarkdown(cached.markdown);
        summaryHasEmbeddedDiagram = false;
        showState(stateSummary);
        setSummaryActionsForMode(mode);
        showCacheBadge(true, cached);
        if (mode === SUMMARY_MODE && $("include-diagram-checkbox").checked) {
          await embedDiagramIntoCurrentSummary();
        }
        return;
      }
    }

    showCacheBadge(false);
    await ensurePaperText();

    const markdown = await summarize(extractedPaperText, currentPaperLink, mode);

    summaryMarkdown = markdown;
    summaryContent.innerHTML = renderMarkdown(markdown);
    summaryHasEmbeddedDiagram = false;
    showState(stateSummary);
    setSummaryActionsForMode(mode);

    // Cache the result
    await setCachedSummary(cacheId, markdown);

    if (mode === SUMMARY_MODE && $("include-diagram-checkbox").checked) {
      await embedDiagramIntoCurrentSummary();
    }
  } catch (err) {
    if (err.name === "AbortError") {
      // Keep whatever streamed in; fall back to ready if nothing arrived
      if (summaryMarkdown) {
        showState(stateSummary);
      } else {
        showState(stateReady);
      }
    } else {
      showError(err.message);
    }
  } finally {
    isSummarizing = false;
    currentAbort = null;
    $("stop-btn").classList.add("hidden");
  }
}

function setSummaryActionsForMode(mode) {
  const isDiagram = mode === DIAGRAM_MODE;
  $("export-menu-wrap").classList.toggle("hidden", isDiagram);
  $("copy-btn").classList.toggle("hidden", isDiagram);
  $("export-svg-btn").classList.toggle("hidden", !isDiagram);
  $("export-anki-btn").classList.toggle("hidden", mode !== FLASHCARD_MODE);
}

// --- Pipeline diagram generation ---
let diagramSvg = "";

function extractSvg(text) {
  const m = text.match(/<svg[\s\S]*<\/svg>/i);
  return m ? m[0] : null;
}

// Render through an <img> data URL so the SVG is inert (no scripts can run)
function diagramImgElement(svg) {
  const b64 = btoa(unescape(encodeURIComponent(svg)));
  const img = document.createElement("img");
  img.className = "diagram-img";
  img.alt = "Pipeline diagram";
  img.src = `data:image/svg+xml;base64,${b64}`;
  return img;
}

function displayDiagram(svg) {
  diagramSvg = svg;
  summaryContent.innerHTML = "";
  summaryContent.appendChild(diagramImgElement(svg));
  showState(stateSummary);
  setSummaryActionsForMode(DIAGRAM_MODE);
}

// Core diagram generation, shared by the standalone button and summary embedding
async function generateDiagramSvg(onProgress) {
  const settings = await loadSettings();
  if (!settings.apiKey) {
    throw new Error("Please set your API key in Settings (gear icon).");
  }
  await ensurePaperText();
  const out = await streamChat({
    provider: settings.provider,
    apiKey: settings.apiKey,
    model: settings.model,
    system: buildPrompt(currentPaperLink, DIAGRAM_MODE),
    messages: [{ role: "user", content: `Here is the full text of the paper:\n\n${extractedPaperText}` }],
    maxTokens: await getModelMaxTokens(settings.provider, settings.model),
    signal: currentAbort?.signal,
    onText: (_chunk, fullText) => onProgress?.(fullText.length),
  });
  const svg = extractSvg(out);
  if (!svg) {
    throw new Error("The model did not return a valid SVG diagram. Try again or use a stronger model.");
  }
  return svg;
}

// --- Diagram embedded in the summary ---
let summaryHasEmbeddedDiagram = false;

function embedDiagramInSummary(svg) {
  // Remove a previously embedded diagram before inserting the new one
  summaryContent.querySelector(".embedded-diagram")?.remove();
  const wrapper = document.createElement("div");
  wrapper.className = "embedded-diagram";
  const title = document.createElement("h2");
  title.textContent = "Pipeline Diagram";
  wrapper.append(title, diagramImgElement(svg));
  // Place it just before the Methodology section when one exists
  const headings = [...summaryContent.querySelectorAll("h2")];
  const target = headings.find((h) => /method/i.test(h.textContent));
  if (target) {
    summaryContent.insertBefore(wrapper, target);
  } else {
    summaryContent.appendChild(wrapper);
  }
  summaryHasEmbeddedDiagram = true;
}

// Generate (or load the cached) diagram and embed it into the currently displayed summary.
// Failures are reported inline and never break the summary itself.
async function embedDiagramIntoCurrentSummary() {
  const status = $("diagram-status");
  try {
    let svg = null;
    const cached = await getCachedSummary(`${currentPaperId}_diagram`);
    if (cached) svg = cached.markdown;
    if (!svg) {
      status.textContent = "Generating pipeline diagram...";
      status.classList.remove("hidden");
      $("stop-btn").classList.remove("hidden");
      svg = await generateDiagramSvg((chars) => {
        status.textContent = `Generating pipeline diagram... ${chars.toLocaleString()} chars`;
      });
      await setCachedSummary(`${currentPaperId}_diagram`, svg);
    }
    diagramSvg = svg;
    embedDiagramInSummary(svg);
    status.classList.add("hidden");
  } catch (err) {
    if (err.name === "AbortError") {
      status.classList.add("hidden");
      return;
    }
    status.textContent = `Diagram failed: ${err.message}`;
    setTimeout(() => status.classList.add("hidden"), 5000);
  }
}

async function handleDiagram(forceRefresh = false) {
  if (isSummarizing) return;
  isSummarizing = true;
  currentAbort = new AbortController();
  lastSummarizeMode = DIAGRAM_MODE;
  const cacheId = `${currentPaperId}_diagram`;

  try {
    switchView("summary");
    showSummaryBody();

    if (!forceRefresh) {
      const cached = await getCachedSummary(cacheId);
      if (cached) {
        displayDiagram(cached.markdown);
        showCacheBadge(true, cached);
        isSummarizing = false;
        return;
      }
    }

    showCacheBadge(false);
    setLoading("Generating pipeline diagram...");
    const svg = await generateDiagramSvg((chars) => {
      loadingStatus.textContent = `Generating pipeline diagram... ${chars.toLocaleString()} chars`;
    });
    displayDiagram(svg);
    await setCachedSummary(cacheId, svg);
  } catch (err) {
    if (err.name === "AbortError") {
      showState(diagramSvg || summaryMarkdown ? stateSummary : stateReady);
    } else {
      showError(err.message);
    }
  } finally {
    isSummarizing = false;
    currentAbort = null;
    $("stop-btn").classList.add("hidden");
  }
}

function showCacheBadge(show, cached) {
  const badge = $("cache-badge");
  const resummarizeBtn = $("resummarize-btn");
  if (show) {
    const date = new Date(cached.timestamp);
    const dateStr = date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    const parts = [`Cached ${dateStr}`];
    if (cached.pages) parts.push(`${cached.pages}p`);
    if (cached.model) parts.push(cached.model);
    badge.textContent = parts.join(" · ");
    badge.classList.remove("hidden");
    resummarizeBtn.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
    resummarizeBtn.classList.add("hidden");
  }
}

// --- Event listeners ---
$("back-btn").addEventListener("click", () => {
  showState(currentPaperId ? stateReady : stateInitial);
});

function abortGeneration() {
  currentAbort?.abort();
}
$("stop-btn").addEventListener("click", abortGeneration);
$("stop-loading-btn").addEventListener("click", abortGeneration);

$("summarize-btn").addEventListener("click", () => handleSummarize(false, SUMMARY_MODE));
$("repro-btn").addEventListener("click", () => handleSummarize(false, REPRO_MODE));
$("flashcard-btn").addEventListener("click", () => handleSummarize(false, FLASHCARD_MODE));
$("diagram-btn").addEventListener("click", () => handleDiagram(false));
$("metadata-btn").addEventListener("click", () => handleCopyMetadata($("metadata-btn")));

function regenerate() {
  if (lastSummarizeMode === DIAGRAM_MODE) {
    handleDiagram(true);
  } else {
    handleSummarize(true, lastSummarizeMode);
  }
}
$("retry-btn").addEventListener("click", regenerate);
$("resummarize-btn").addEventListener("click", regenerate);

$("export-svg-btn").addEventListener("click", () => {
  if (!diagramSvg) return;
  const blob = new Blob([diagramSvg], { type: "image/svg+xml" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const dateMatch = currentPaperId.match(/^(\d{2})(\d{2})/);
  const prefix = dateMatch ? `20${dateMatch[1]}-${dateMatch[2]}` : "paper";
  a.href = url;
  a.download = `${prefix}_Pipeline.svg`;
  a.click();
  URL.revokeObjectURL(url);
});

// --- Prompt editor ---
function refreshPromptEditor() {
  const mode = $("prompt-mode-select").value;
  $("prompt-textarea").value = getPromptTemplate(mode);
  updatePromptCustomBadge();
}

function updatePromptCustomBadge() {
  $("prompt-custom-badge").classList.toggle("hidden", !promptOverrides[$("prompt-mode-select").value]);
}

let promptSaveTimer = null;
$("prompt-textarea").addEventListener("input", () => {
  clearTimeout(promptSaveTimer);
  promptSaveTimer = setTimeout(() => {
    const mode = $("prompt-mode-select").value;
    const text = $("prompt-textarea").value;
    if (text.trim() && text !== DEFAULT_PROMPT_TEMPLATES[mode]) {
      promptOverrides[mode] = text;
    } else {
      delete promptOverrides[mode];
    }
    chrome.storage.local.set({ promptOverrides });
    updatePromptCustomBadge();
  }, 400);
});

$("prompt-mode-select").addEventListener("change", refreshPromptEditor);

$("toggle-prompt-btn").addEventListener("click", () => {
  const container = $("prompt-editor-container");
  const isHidden = container.classList.contains("hidden");
  if (isHidden) {
    refreshPromptEditor();
    container.classList.remove("hidden");
    $("toggle-prompt-btn").textContent = "Hide Prompts";
  } else {
    container.classList.add("hidden");
    $("toggle-prompt-btn").innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg> Edit Prompts`;
  }
});

$("reset-prompt-btn").addEventListener("click", () => {
  delete promptOverrides[$("prompt-mode-select").value];
  chrome.storage.local.set({ promptOverrides });
  refreshPromptEditor();
});

// --- Anki CSV export ---
function flashcardsToAnkiCSV(markdown) {
  const pairs = [];
  const regex = /^Q:\s*(.+)\nA:\s*([\s\S]*?)(?=\n\nQ:|\n*$)/gm;
  let match;
  while ((match = regex.exec(markdown)) !== null) {
    const question = match[1].trim();
    const answer = match[2].trim();
    if (question && answer) pairs.push({ question, answer });
  }
  // Anki TSV format: question<tab>answer, with quotes escaped
  const lines = pairs.map(({ question, answer }) => {
    const q = `"${question.replace(/"/g, '""')}"`;
    const a = `"${answer.replace(/"/g, '""')}"`;
    return `${q}\t${a}`;
  });
  return lines.join("\n");
}

$("export-anki-btn").addEventListener("click", () => {
  const csv = flashcardsToAnkiCSV(summaryMarkdown);
  if (!csv) {
    showError("No flashcards found to export. Generate flashcards first.");
    return;
  }
  const blob = new Blob([csv], { type: "text/tab-separated-values" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const datePart = currentPaperId.match(/^(\d{2})(\d{2})/);
  const prefix = datePart ? `20${datePart[1]}-${datePart[2]}` : "paper";
  const titleMatch = summaryMarkdown.match(/^# (.+?)(?:\s*—.*)?$/m);
  let titleSlug = "Flashcards";
  if (titleMatch) {
    titleSlug = titleMatch[1]
      .replace(/[^a-zA-Z0-9\s]/g, "")
      .trim()
      .split(/\s+/)
      .slice(0, 3)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
      .join("");
  }
  a.href = url;
  a.download = `${prefix}_${titleSlug}_Anki.txt`;
  a.click();
  URL.revokeObjectURL(url);
});

// --- Copy Metadata ---
function parseMetadataFromMarkdown(markdown) {
  const titleMatch = markdown.match(/^# (.+)$/m);
  const linkMatch = markdown.match(/\*\*Link:\*\*\s*(.+)/i);
  const authorsMatch = markdown.match(/\*\*Authors?:\*\*\s*(.+)/i);

  const title = titleMatch ? titleMatch[1].trim() : null;
  const link = linkMatch ? linkMatch[1].trim() : null;
  const authors = authorsMatch ? authorsMatch[1].trim() : null;

  return (title && link) ? `${title}\n${link}${authors ? "\n" + authors : ""}` : null;
}

async function handleCopyMetadata(triggerBtn) {
  if (isSummarizing) return;

  const btn = triggerBtn || $("metadata-btn");
  const originalHtml = btn.innerHTML;

  // Fast path: parse from existing summary
  if (summaryMarkdown) {
    const metadata = parseMetadataFromMarkdown(summaryMarkdown);
    if (metadata) {
      await copyToClipboard(metadata);
      btn.textContent = "Copied!";
      setTimeout(() => { btn.innerHTML = originalHtml; }, 1500);
      return;
    }
  }

  // Fast path: arxiv API metadata (no LLM call)
  if (paperMeta?.title) {
    const parts = [paperMeta.title, currentPaperLink];
    if (paperMeta.authors?.length) parts.push(paperMeta.authors.join(", "));
    await copyToClipboard(parts.join("\n"));
    btn.textContent = "Copied!";
    setTimeout(() => { btn.innerHTML = originalHtml; }, 1500);
    return;
  }

  // Slow path: LLM extraction from PDF first page
  isSummarizing = true;
  btn.textContent = "Extracting...";
  btn.disabled = true;

  try {
    const settings = await loadSettings();
    if (!settings.apiKey) {
      throw new Error("Please set your API key in Settings (gear icon).");
    }

    let arrayBuffer;
    if (cachedPdfData) {
      arrayBuffer = cachedPdfData;
    } else {
      const response = await fetch(currentPdfUrl);
      if (!response.ok) throw new Error(`Failed to download PDF`);
      arrayBuffer = await response.arrayBuffer();
      cachedPdfData = arrayBuffer;
    }
    const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer.slice(0)) }).promise;
    const page = await pdf.getPage(1);
    const content = await page.getTextContent();
    const firstPageText = content.items.map((item) => item.str).join(" ");

    const paperUrl = currentPaperLink;

    const metadataPrompt = `Extract the metadata from this academic paper's first page. Return ONLY the following format with no other text:

TITLE: [exact paper title]
AUTHORS: [list all authors separated by commas]
AFFILIATIONS: [list all unique affiliations separated by commas]

Be precise. Extract exactly what is written.`;

    let result;
    if (settings.provider === "anthropic") {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": settings.apiKey,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        body: JSON.stringify({
          model: settings.model,
          max_tokens: 1024,
          messages: [{ role: "user", content: `${metadataPrompt}\n\n---\n\n${firstPageText}` }],
        }),
      });
      if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error?.message || `API error`); }
      result = (await res.json()).content[0].text;
    } else if (settings.provider === "gemini") {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${settings.model}:generateContent?key=${settings.apiKey}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: `${metadataPrompt}\n\n---\n\n${firstPageText}` }] }] }),
      });
      if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error?.message || `API error`); }
      result = (await res.json()).candidates[0].content.parts[0].text;
    } else {
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${settings.apiKey}` },
        body: JSON.stringify({
          model: settings.model,
          max_completion_tokens: 1024,
          messages: [
            { role: "system", content: metadataPrompt },
            { role: "user", content: firstPageText },
          ],
        }),
      });
      if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error?.message || `API error`); }
      result = (await res.json()).choices[0].message.content;
    }

    const titleMatch = result.match(/TITLE:\s*(.+)/i);
    const authorsMatch = result.match(/AUTHORS:\s*(.+)/i);
    const affiliationsMatch = result.match(/AFFILIATIONS:\s*(.+)/i);

    const title = titleMatch ? titleMatch[1].trim() : "Unknown";
    const authors = authorsMatch ? authorsMatch[1].trim() : "";
    const affiliations = affiliationsMatch ? affiliationsMatch[1].trim() : "";

    const parts = [title, paperUrl];
    if (authors) parts.push(authors);
    if (affiliations) parts.push(affiliations);
    const metadata = parts.join("\n");

    await copyToClipboard(metadata);
    btn.textContent = "Copied!";
    setTimeout(() => { btn.innerHTML = originalHtml; btn.disabled = false; }, 2000);
  } catch (err) {
    btn.textContent = "Error";
    setTimeout(() => { btn.innerHTML = originalHtml; btn.disabled = false; }, 2000);
    showError(err.message);
  } finally {
    isSummarizing = false;
  }
}

$("export-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  $("export-menu").classList.toggle("hidden");
});
document.addEventListener("click", () => $("export-menu").classList.add("hidden"));

$("export-md-item").addEventListener("click", () => {
  const filename = generateFilename(currentPaperId, summaryMarkdown, lastSummarizeMode, "md");
  downloadFile(buildExportMarkdown(), filename, "text/markdown");
});

$("export-html-item").addEventListener("click", async () => {
  const filename = generateFilename(currentPaperId, summaryMarkdown, lastSummarizeMode, "html");
  downloadFile(await buildExportHtml(), filename, "text/html");
});

$("copy-btn").addEventListener("click", async () => {
  await copyToClipboard(summaryMarkdown);
  const btn = $("copy-btn");
  const original = btn.innerHTML;
  btn.textContent = "Copied!";
  setTimeout(() => (btn.innerHTML = original), 1500);
});

// Settings
let editingModels = null; // per-provider model lists being edited; saved on Save, discarded on Cancel

$("settings-btn").addEventListener("click", async () => {
  const settings = await loadSettings();
  editingModels = structuredClone(await getModelLists());
  $("api-key-anthropic").value = settings.apiKeys.anthropic;
  $("api-key-openai").value = settings.apiKeys.openai;
  $("api-key-gemini").value = settings.apiKeys.gemini;
  populateGroupedModelSelect($("model-select"), editingModels);
  const wanted = `${settings.provider}::${settings.model}`;
  if ([...$("model-select").options].some((o) => o.value === wanted)) {
    $("model-select").value = wanted;
  }
  $("max-pages-input").value = settings.maxPages;
  $("theme-select").value = settings.theme;
  // Model editor starts collapsed and clean
  $("model-editor").classList.add("hidden");
  $("toggle-models-btn").textContent = "Manage models...";
  cancelEditModel();
  $("new-model-provider").value = settings.provider;
  renderModelEditor();
  $("settings-overlay").classList.remove("hidden");
});

// --- Model editor ---
let editingModelRef = null; // {provider, id} of the model being edited; null when adding

function showModelEditorError(msg) {
  const el = $("model-editor-error");
  el.textContent = msg || "";
  el.classList.toggle("hidden", !msg);
}

function renderModelEditor() {
  const list = $("model-list");
  list.innerHTML = "";
  for (const [provider, models] of Object.entries(editingModels)) {
    const header = document.createElement("div");
    header.className = "model-group-label";
    header.textContent = PROVIDER_NAMES[provider] || provider;
    list.appendChild(header);
    for (const m of models) {
      const row = document.createElement("div");
      row.className = "model-row";
      if (editingModelRef && editingModelRef.provider === provider && editingModelRef.id === m.id) {
        row.classList.add("editing");
      }
      const name = document.createElement("span");
      name.className = "model-name";
      name.textContent = m.name;
      const id = document.createElement("span");
      id.className = "model-id";
      id.textContent = m.maxTokens ? `${m.id} · ${m.maxTokens} tok` : m.id;
      const editBtn = document.createElement("button");
      editBtn.className = "edit-model-btn";
      editBtn.title = "Edit model";
      editBtn.textContent = "✎";
      editBtn.addEventListener("click", () => startEditModel(provider, m));
      const removeBtn = document.createElement("button");
      removeBtn.className = "remove-model-btn";
      removeBtn.title = "Remove model";
      removeBtn.textContent = "✕";
      removeBtn.addEventListener("click", () => removeModel(provider, m.id));
      row.append(name, id, editBtn, removeBtn);
      list.appendChild(row);
    }
  }
}

function refreshModelEditorUI() {
  // Repopulate the default-model select, preserving the selection when still valid
  const sel = $("model-select");
  const prev = sel.value;
  populateGroupedModelSelect(sel, editingModels);
  if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  renderModelEditor();
}

function startEditModel(provider, m) {
  editingModelRef = { provider, id: m.id };
  $("new-model-provider").value = provider;
  $("new-model-name").value = m.name;
  $("new-model-id").value = m.id;
  $("new-model-maxtokens").value = m.maxTokens || "";
  $("add-model-btn").textContent = "Save Changes";
  $("cancel-edit-model-btn").classList.remove("hidden");
  showModelEditorError(null);
  renderModelEditor();
  $("new-model-name").focus();
}

function cancelEditModel() {
  editingModelRef = null;
  $("new-model-name").value = "";
  $("new-model-id").value = "";
  $("new-model-maxtokens").value = "";
  $("add-model-btn").textContent = "Add Model";
  $("cancel-edit-model-btn").classList.add("hidden");
  showModelEditorError(null);
}

function removeModel(provider, id) {
  const models = editingModels[provider];
  if (models.length <= 1) {
    showModelEditorError("Each provider needs at least one model.");
    return;
  }
  if (editingModelRef && editingModelRef.provider === provider && editingModelRef.id === id) {
    cancelEditModel();
  }
  showModelEditorError(null);
  editingModels[provider] = models.filter((m) => m.id !== id);
  refreshModelEditorUI();
}

$("toggle-models-btn").addEventListener("click", () => {
  const hidden = $("model-editor").classList.toggle("hidden");
  $("toggle-models-btn").textContent = hidden ? "Manage models..." : "Hide model editor";
});

function handleAddModel() {
  const provider = $("new-model-provider").value;
  const name = $("new-model-name").value.trim();
  const id = $("new-model-id").value.trim();
  if (!name || !id) {
    showModelEditorError("Enter both a display name and a model ID.");
    return;
  }
  const maxTokensRaw = parseInt($("new-model-maxtokens").value, 10);
  const entry = { id, name };
  if (maxTokensRaw >= 256) entry.maxTokens = maxTokensRaw;

  if (editingModelRef) {
    // Saving an edit, possibly moving the model to another provider group
    const { provider: oldProvider, id: oldId } = editingModelRef;
    const oldList = editingModels[oldProvider];
    const idx = oldList.findIndex((m) => m.id === oldId);
    if (idx === -1) {
      cancelEditModel();
      renderModelEditor();
      return;
    }
    const duplicate = editingModels[provider].some(
      (m) => m.id === id && !(provider === oldProvider && m.id === oldId)
    );
    if (duplicate) {
      showModelEditorError("A model with that ID already exists in that group.");
      return;
    }
    if (provider !== oldProvider && oldList.length <= 1) {
      showModelEditorError("Each provider needs at least one model; cannot move the last one.");
      return;
    }
    if (provider === oldProvider) {
      oldList[idx] = entry;
    } else {
      oldList.splice(idx, 1);
      editingModels[provider].push(entry);
    }
    cancelEditModel();
    refreshModelEditorUI();
    return;
  }

  if (editingModels[provider].some((m) => m.id === id)) {
    showModelEditorError("A model with that ID already exists in that group.");
    return;
  }
  showModelEditorError(null);
  editingModels[provider].push(entry);
  $("new-model-name").value = "";
  $("new-model-id").value = "";
  $("new-model-maxtokens").value = "";
  refreshModelEditorUI();
}

$("add-model-btn").addEventListener("click", handleAddModel);
$("cancel-edit-model-btn").addEventListener("click", () => {
  cancelEditModel();
  renderModelEditor();
});
["new-model-name", "new-model-id"].forEach((inputId) => {
  $(inputId).addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleAddModel();
    }
  });
});

$("reset-models-btn").addEventListener("click", () => {
  cancelEditModel();
  editingModels = structuredClone(DEFAULT_MODELS);
  refreshModelEditorUI();
});

$("save-settings-btn").addEventListener("click", async () => {
  const [provider, model] = $("model-select").value.split("::");
  const apiKeys = {
    anthropic: $("api-key-anthropic").value,
    openai: $("api-key-openai").value,
    gemini: $("api-key-gemini").value,
  };
  const maxPages = parseInt($("max-pages-input").value, 10) || 10;
  const theme = $("theme-select").value;
  await saveModelLists(structuredClone(editingModels));
  await saveSettings(provider, apiKeys, model, Math.max(1, maxPages), theme);
  applyTheme(theme);
  await populateChatModels(provider, model);
  await restoreChatModel();
  $("settings-overlay").classList.add("hidden");
});

$("cancel-settings-btn").addEventListener("click", () => {
  $("settings-overlay").classList.add("hidden");
});

// --- Library ---
let libraryFilter = "all"; // "all" | "unfiled" | a folder id

function makeFolderChip(label, key, folders) {
  const chip = document.createElement("span");
  chip.className = "folder-chip" + (libraryFilter === key ? " active" : "");
  const name = document.createElement("button");
  name.className = "folder-chip-name";
  name.textContent = label;
  name.addEventListener("click", () => {
    libraryFilter = key;
    renderLibrary();
  });
  chip.appendChild(name);
  // Rename/delete controls appear on the selected custom folder
  if (libraryFilter === key && folders[key]) {
    const renameBtn = document.createElement("button");
    renameBtn.className = "folder-chip-action";
    renameBtn.title = "Rename folder";
    renameBtn.textContent = "✎";
    renameBtn.addEventListener("click", () => startRenameFolder(chip, key, folders));
    const delBtn = document.createElement("button");
    delBtn.className = "folder-chip-action";
    delBtn.title = "Delete folder (papers move to Unfiled)";
    delBtn.textContent = "✕";
    delBtn.addEventListener("click", () => deleteFolder(key));
    chip.append(renameBtn, delBtn);
  }
  return chip;
}

function startRenameFolder(chip, folderId, folders) {
  const input = document.createElement("input");
  input.type = "text";
  input.className = "folder-rename-input";
  input.value = folders[folderId].name;
  chip.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const commit = async () => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    if (name) {
      folders[folderId].name = name;
      await saveFolders(folders);
    }
    renderLibrary();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") commit();
    if (e.key === "Escape") {
      done = true;
      renderLibrary();
    }
  });
  input.addEventListener("blur", commit);
}

async function addFolder() {
  const input = $("new-folder-input");
  const name = input.value.trim();
  if (!name) return;
  const folders = await getFolders();
  const existing = Object.values(folders).find((f) => f.name.toLowerCase() === name.toLowerCase());
  input.value = "";
  if (existing) {
    libraryFilter = existing.id;
    renderLibrary();
    return;
  }
  const id = `f_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  folders[id] = { id, name, created: Date.now() };
  await saveFolders(folders);
  libraryFilter = id;
  renderLibrary();
}

async function deleteFolder(folderId) {
  const folders = await getFolders();
  delete folders[folderId];
  await saveFolders(folders);
  // Papers in the deleted folder become unfiled; their content is untouched
  const index = await getLibraryIndex();
  let changed = false;
  for (const entry of Object.values(index)) {
    if (entry.folderId === folderId) {
      delete entry.folderId;
      changed = true;
    }
  }
  if (changed) await saveLibraryIndex(index);
  if (libraryFilter === folderId) libraryFilter = "all";
  renderLibrary();
}

async function renderLibrary() {
  const [index, folders] = await Promise.all([getLibraryIndex(), getFolders()]);
  const sortedFolders = Object.values(folders).sort((a, b) => a.name.localeCompare(b.name));

  // Folder filter bar
  const bar = $("folder-bar");
  bar.innerHTML = "";
  bar.appendChild(makeFolderChip("All", "all", folders));
  bar.appendChild(makeFolderChip("Unfiled", "unfiled", folders));
  for (const f of sortedFolders) {
    bar.appendChild(makeFolderChip(f.name, f.id, folders));
  }

  // Entry list, filtered by the active folder
  let entries = Object.values(index).sort((a, b) => b.updated - a.updated);
  if (libraryFilter === "unfiled") {
    entries = entries.filter((e) => !e.folderId || !folders[e.folderId]);
  } else if (libraryFilter !== "all") {
    entries = entries.filter((e) => e.folderId === libraryFilter);
  }

  const list = $("library-list");
  list.innerHTML = "";
  if (!entries.length) {
    const p = document.createElement("p");
    p.className = "library-empty";
    p.textContent = libraryFilter === "all"
      ? "No saved papers yet. Summaries and chats are stored here automatically."
      : "No papers in this folder.";
    list.appendChild(p);
  }
  for (const entry of entries) {
    const row = document.createElement("div");
    row.className = "library-entry";
    const main = document.createElement("div");
    main.className = "library-entry-main";
    const title = document.createElement("div");
    title.className = "library-entry-title";
    title.textContent = entry.title;
    const meta = document.createElement("div");
    meta.className = "library-entry-meta";
    meta.textContent = `${entry.id} · ${new Date(entry.updated).toLocaleDateString()}`;
    main.append(title, meta);
    main.addEventListener("click", () => openLibraryEntry(entry));

    const folderSel = document.createElement("select");
    folderSel.className = "entry-folder-select";
    folderSel.title = "Folder";
    folderSel.appendChild(new Option("Unfiled", ""));
    for (const f of sortedFolders) {
      folderSel.appendChild(new Option(f.name, f.id));
    }
    folderSel.value = entry.folderId && folders[entry.folderId] ? entry.folderId : "";
    folderSel.addEventListener("change", async () => {
      const idx = await getLibraryIndex();
      if (idx[entry.id]) {
        if (folderSel.value) {
          idx[entry.id].folderId = folderSel.value;
        } else {
          delete idx[entry.id].folderId;
        }
        await saveLibraryIndex(idx);
      }
      renderLibrary();
    });

    const del = document.createElement("button");
    del.className = "icon-btn";
    del.title = "Delete cached summary and chat";
    del.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
    del.addEventListener("click", async (e) => {
      e.stopPropagation();
      await deleteLibraryEntry(entry.id);
      renderLibrary();
    });
    row.append(main, folderSel, del);
    list.appendChild(row);
  }
}

async function openLibrary() {
  await renderLibrary();
  $("library-clear-btn").textContent = "Clear All";
  $("library-overlay").classList.remove("hidden");
}

$("add-folder-btn").addEventListener("click", addFolder);
$("new-folder-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    addFolder();
  }
});

async function openLibraryEntry(entry) {
  $("library-overlay").classList.add("hidden");

  const changed = resetPaperState(entry.id);
  currentPaperId = entry.id;
  currentPaperLink = entry.link || "";
  const arxivId = /^\d{4}\.\d{4,5}(v\d+)?$/.test(entry.id) ? entry.id : extractArxivId(entry.link || "");
  isArxivPaper = !!arxivId;
  currentPdfUrl = arxivId ? getPdfUrl(arxivId) : (isPdfUrl(entry.link) ? entry.link : "");
  paperId.textContent = arxivId ? `arxiv:${arxivId}` : entry.id;
  if (entry.title && entry.title !== entry.id) {
    $("paper-title").textContent = entry.title;
  }
  $("paper-pages").textContent = "";
  if (changed) await loadChatHistoryForPaper();
  if (arxivId && !paperMeta) fetchArxivMeta(arxivId);

  const cached = await getCachedSummary(entry.id);
  if (cached) {
    summaryMarkdown = cached.markdown;
    summaryContent.innerHTML = renderMarkdown(summaryMarkdown);
    setSummaryActionsForMode(SUMMARY_MODE);
    showCacheBadge(true, cached);
    lastSummarizeMode = SUMMARY_MODE;
  }
  updateSummaryEmptyState();
  showState(stateSummary);
  switchView(!summaryMarkdown && chatHistory.length ? "chat" : "summary");
}

$("library-btn").addEventListener("click", openLibrary);
$("library-close-btn").addEventListener("click", () => $("library-overlay").classList.add("hidden"));
$("library-clear-btn").addEventListener("click", async () => {
  const btn = $("library-clear-btn");
  if (btn.textContent !== "Confirm Clear") {
    btn.textContent = "Confirm Clear";
    return;
  }
  const index = await getLibraryIndex();
  for (const id of Object.keys(index)) {
    await deleteLibraryEntry(id);
  }
  renderLibrary();
});

// --- Chat ---
const PROVIDER_NAMES = { anthropic: "Anthropic", openai: "OpenAI", gemini: "Google" };

function switchView(view) {
  const isChat = view === "chat";
  $("tab-summary").classList.toggle("active", !isChat);
  $("tab-chat").classList.toggle("active", isChat);
  $("summary-panel").classList.toggle("hidden", isChat);
  $("chat-panel").classList.toggle("hidden", !isChat);
  if (isChat) {
    $("chat-input").focus();
  } else {
    updateSummaryEmptyState();
  }
}

function showSummaryBody() {
  $("summary-empty").classList.add("hidden");
  $("summary-body").classList.remove("hidden");
}

function updateSummaryEmptyState() {
  const empty = !summaryMarkdown && !diagramSvg;
  $("summary-empty").classList.toggle("hidden", !empty);
  $("summary-body").classList.toggle("hidden", empty);
}

async function populateChatModels(provider, model) {
  const lists = await getModelLists();
  const sel = $("chat-model-select");
  populateGroupedModelSelect(sel, lists);
  const wanted = `${provider}::${model}`;
  if ([...sel.options].some((o) => o.value === wanted)) {
    sel.value = wanted;
  }
}

function appendChatMessage(role, content, attachments) {
  $("chat-empty").classList.add("hidden");
  const msg = document.createElement("div");
  msg.className = `chat-msg ${role}`;
  const bubble = document.createElement("div");
  bubble.className = "chat-bubble";
  if (role === "user") {
    bubble.textContent = content;
    if (attachments?.length) {
      const strip = document.createElement("div");
      strip.className = "bubble-attachments";
      for (const a of attachments) {
        const img = document.createElement("img");
        img.src = a.thumbUrl;
        img.title = `Page ${a.page}`;
        strip.appendChild(img);
      }
      bubble.prepend(strip);
    }
  } else if (content) {
    bubble.innerHTML = renderMarkdown(content);
    bubble._raw = content;
  }
  msg.appendChild(bubble);
  if (role === "assistant") {
    const copyBtn = document.createElement("button");
    copyBtn.className = "msg-copy-btn";
    copyBtn.title = "Copy message";
    copyBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    copyBtn.addEventListener("click", async () => {
      await copyToClipboard(bubble._raw || bubble.textContent);
      copyBtn.classList.add("copied");
      setTimeout(() => copyBtn.classList.remove("copied"), 1000);
    });
    msg.appendChild(copyBtn);
  }
  $("chat-messages").appendChild(msg);
  return bubble;
}

function showTypingIndicator(bubble) {
  bubble.innerHTML = '<span class="chat-typing"><span></span><span></span><span></span></span>';
}

function buildChatSystemPrompt() {
  let sys = `You are an expert AI research assistant. The user is reading an academic paper and wants to discuss it with you. Ground your answers in the paper's content; if a question goes beyond the paper, say so and answer from general knowledge, clearly labeled as such. The user may attach rendered images of PDF pages (figures, tables, diagrams); analyze them visually when present. Be precise and concise. Use Markdown formatting, with $...$ and $$...$$ for math.

Paper link: ${currentPaperLink}

Full text of the paper (may be truncated):

${extractedPaperText}`;
  if (summaryMarkdown) {
    sys += `\n\n---\n\nA summary of the paper generated earlier in this session:\n\n${summaryMarkdown}`;
  }
  return sys;
}

function setChatStreaming(streaming) {
  const btn = $("chat-send-btn");
  btn.title = streaming ? "Stop" : "Send";
  btn.innerHTML = streaming
    ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>'
    : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>';
}

async function handleChatSend() {
  if (isChatting) {
    chatAbort?.abort();
    return;
  }
  const input = $("chat-input");
  const question = input.value.trim();
  if (!question) return;
  input.value = "";
  autosizeChatInput();
  await sendChatMessage(question);
}

async function sendChatMessage(question) {
  if (isChatting) return;
  isChatting = true;
  setChatStreaming(true);
  chatAbort = new AbortController();

  const attachments = pendingAttachments.slice();
  clearPendingAttachments();
  $("page-picker").classList.add("hidden");

  appendChatMessage("user", question, attachments);
  const userTurn = { role: "user", content: question };
  if (attachments.length) userTurn.pages = attachments.map((a) => a.page);
  chatHistory.push(userTurn);
  const bubble = appendChatMessage("assistant", "");
  showTypingIndicator(bubble);
  bubble.scrollIntoView({ block: "end" });

  let partial = "";
  try {
    const [provider, model] = $("chat-model-select").value.split("::");
    const settings = await loadSettings();
    const apiKey = settings.apiKeys[provider];
    if (!apiKey) {
      throw new Error(`No API key set for ${PROVIDER_NAMES[provider]}. Add one in Settings (gear icon).`);
    }

    if (attachments.length) {
      bubble.textContent = "Rendering page images...";
      userTurn.images = await Promise.all(attachments.map((a) => renderPageToDataUrl(a.page)));
    }

    await ensurePaperText((msg) => { bubble.textContent = msg; });
    showTypingIndicator(bubble);

    const reply = await streamChat({
      provider,
      apiKey,
      model,
      system: buildChatSystemPrompt(),
      messages: chatHistory,
      maxTokens: await getModelMaxTokens(provider, model),
      signal: chatAbort.signal,
      onText: (_chunk, fullText) => {
        partial = fullText;
        bubble.innerHTML = renderMarkdown(fullText);
        bubble.scrollIntoView({ block: "end" });
      },
    });

    if (!reply) throw new Error("The model returned an empty response.");
    bubble._raw = reply;
    chatHistory.push({ role: "assistant", content: reply });
    await saveChatHistory();
  } catch (err) {
    if (err.name === "AbortError") {
      if (partial) {
        // Keep the partial reply as a real turn
        bubble._raw = partial;
        chatHistory.push({ role: "assistant", content: partial });
        await saveChatHistory();
      } else {
        chatHistory.pop();
        bubble.classList.add("error");
        bubble.textContent = "(stopped)";
      }
    } else {
      // Drop the unanswered user turn so history stays consistent for the next send
      chatHistory.pop();
      bubble.classList.add("error");
      bubble.textContent = `${err.message} `;
      const retryBtn = document.createElement("button");
      retryBtn.className = "btn btn-secondary btn-small retry-btn";
      retryBtn.textContent = "Retry";
      retryBtn.addEventListener("click", () => {
        const errEl = bubble.closest(".chat-msg");
        const userEl = errEl?.previousElementSibling;
        errEl?.remove();
        if (userEl?.classList.contains("user")) userEl.remove();
        sendChatMessage(question);
      });
      bubble.appendChild(retryBtn);
    }
  } finally {
    isChatting = false;
    setChatStreaming(false);
    chatAbort = null;
    $("chat-input").focus();
  }
}

function clearChat() {
  chatHistory = [];
  $("chat-messages").querySelectorAll(".chat-msg").forEach((el) => el.remove());
  $("chat-empty").classList.remove("hidden");
  renderSuggestedQuestions([]);
}

// --- Suggested questions ---
function renderSuggestedQuestions(questions) {
  const container = $("suggested-questions");
  container.innerHTML = "";
  for (const q of questions) {
    const chip = document.createElement("button");
    chip.className = "question-chip";
    chip.textContent = q;
    chip.addEventListener("click", () => {
      $("chat-input").value = q;
      autosizeChatInput();
      $("chat-input").focus();
    });
    container.appendChild(chip);
  }
  container.classList.toggle("hidden", !questions.length);
}

$("suggest-questions-btn").addEventListener("click", async () => {
  const btn = $("suggest-questions-btn");
  btn.disabled = true;
  btn.textContent = "Thinking...";
  try {
    const [provider, model] = $("chat-model-select").value.split("::");
    const settings = await loadSettings();
    const apiKey = settings.apiKeys[provider];
    if (!apiKey) {
      throw new Error(`No API key set for ${PROVIDER_NAMES[provider]}.`);
    }
    await ensurePaperText((msg) => { btn.textContent = msg; });
    btn.textContent = "Thinking...";
    const out = await streamChat({
      provider,
      apiKey,
      model,
      system: "You suggest sharp, specific questions a researcher would want to ask about a paper. Output exactly 3 questions, one per line, no numbering or bullets, each under 15 words.",
      messages: [{
        role: "user",
        content: `Paper text (may be truncated):\n\n${extractedPaperText.slice(0, 30000)}${summaryMarkdown ? `\n\nSummary:\n${summaryMarkdown.slice(0, 5000)}` : ""}`,
      }],
      maxTokens: 300,
    });
    const questions = out.split("\n").map((q) => q.trim()).filter((q) => q.length > 5).slice(0, 3);
    if (!questions.length) throw new Error("No suggestions returned.");
    renderSuggestedQuestions(questions);
    btn.textContent = "Suggest questions";
    btn.disabled = false;
  } catch (err) {
    btn.textContent = err.message.slice(0, 60);
    setTimeout(() => {
      btn.textContent = "Suggest questions";
      btn.disabled = false;
    }, 2500);
  }
});

// --- Page attachments (multimodal) ---
let pendingAttachments = []; // [{page, thumbUrl}]
let pageThumbsRendered = false;

function clearPendingAttachments() {
  pendingAttachments = [];
  renderPendingAttachments();
  $("page-thumbs").querySelectorAll(".page-thumb.selected").forEach((el) => el.classList.remove("selected"));
}

function resetPagePicker() {
  pendingAttachments = [];
  pageThumbsRendered = false;
  pdfDocPromise = null;
  $("page-thumbs").innerHTML = "";
  $("page-picker").classList.add("hidden");
  renderPendingAttachments();
}

function renderPendingAttachments() {
  const container = $("pending-attachments");
  container.innerHTML = "";
  for (const a of pendingAttachments) {
    const chip = document.createElement("span");
    chip.className = "attachment-chip";
    const img = document.createElement("img");
    img.src = a.thumbUrl;
    const label = document.createElement("span");
    label.textContent = `p.${a.page}`;
    const removeBtn = document.createElement("button");
    removeBtn.textContent = "✕";
    removeBtn.title = "Remove";
    removeBtn.addEventListener("click", () => togglePageAttachment(a.page, a.thumbUrl));
    chip.append(img, label, removeBtn);
    container.appendChild(chip);
  }
  container.classList.toggle("hidden", pendingAttachments.length === 0);
}

function togglePageAttachment(page, thumbUrl) {
  const idx = pendingAttachments.findIndex((a) => a.page === page);
  if (idx >= 0) {
    pendingAttachments.splice(idx, 1);
  } else {
    if (pendingAttachments.length >= 5) return; // keep request sizes sane
    pendingAttachments.push({ page, thumbUrl });
    pendingAttachments.sort((a, b) => a.page - b.page);
  }
  const thumbEl = $("page-thumbs").querySelector(`.page-thumb[data-page="${page}"]`);
  thumbEl?.classList.toggle("selected", idx < 0);
  renderPendingAttachments();
}

async function openPagePicker() {
  const picker = $("page-picker");
  const wasHidden = picker.classList.contains("hidden");
  picker.classList.toggle("hidden");
  if (!wasHidden || pageThumbsRendered) return;
  pageThumbsRendered = true;
  const container = $("page-thumbs");
  container.textContent = "Rendering pages...";
  try {
    const pdf = await getPdfDoc();
    container.innerHTML = "";
    const total = Math.min(pdf.numPages, 40);
    for (let i = 1; i <= total; i++) {
      const thumbUrl = await renderPageToDataUrl(i, 140, 0.6);
      const div = document.createElement("div");
      div.className = "page-thumb";
      div.dataset.page = i;
      const img = document.createElement("img");
      img.src = thumbUrl;
      const label = document.createElement("span");
      label.textContent = i;
      div.append(img, label);
      div.addEventListener("click", () => togglePageAttachment(i, thumbUrl));
      container.appendChild(div);
    }
    if (pdf.numPages > total) {
      const note = document.createElement("p");
      note.className = "page-thumbs-note";
      note.textContent = `Showing the first ${total} of ${pdf.numPages} pages.`;
      container.appendChild(note);
    }
  } catch (err) {
    container.textContent = err.message;
    pageThumbsRendered = false;
  }
}

$("attach-pages-btn").addEventListener("click", openPagePicker);
$("page-picker-close").addEventListener("click", () => $("page-picker").classList.add("hidden"));

// --- Chat persistence ---
async function saveChatHistory() {
  if (!currentPaperId) return;
  // Strip image payloads before persisting; keep the attached page numbers
  const history = chatHistory.map(({ role, content, pages }) =>
    pages?.length ? { role, content, pages } : { role, content }
  );
  await chrome.storage.local.set({
    [`chat_${currentPaperId}`]: { history, timestamp: Date.now() },
  });
  await updateLibraryIndex();
}

async function loadChatHistoryForPaper() {
  if (!currentPaperId) return;
  const key = `chat_${currentPaperId}`;
  const data = await chrome.storage.local.get([key]);
  const stored = data[key];
  clearChat();
  if (stored?.history?.length) {
    chatHistory = stored.history;
    for (const m of chatHistory) {
      const note = m.pages?.length ? `\n[Attached page${m.pages.length > 1 ? "s" : ""} ${m.pages.join(", ")}]` : "";
      appendChatMessage(m.role, m.content + note);
    }
  }
}

async function restoreChatModel() {
  const data = await chrome.storage.local.get(["chatModel"]);
  const sel = $("chat-model-select");
  if (data.chatModel && [...sel.options].some((o) => o.value === data.chatModel)) {
    sel.value = data.chatModel;
  }
}

function autosizeChatInput() {
  const ta = $("chat-input");
  ta.style.height = "auto";
  ta.style.height = Math.min(ta.scrollHeight, 140) + "px";
}

$("tab-summary").addEventListener("click", () => switchView("summary"));
$("tab-chat").addEventListener("click", () => switchView("chat"));
$("chat-send-btn").addEventListener("click", handleChatSend);
$("chat-clear-btn").addEventListener("click", () => {
  clearChat();
  if (currentPaperId) chrome.storage.local.remove(`chat_${currentPaperId}`);
});
$("chat-export-btn").addEventListener("click", () => {
  if (!chatHistory.length) return;
  const title = paperMeta?.title || currentPaperId || "paper";
  let md = `# Chat: ${title}\n\n**Paper:** ${currentPaperLink}\n\n---\n\n`;
  for (const m of chatHistory) {
    md += m.role === "user" ? `**You:** ${m.content}\n\n` : `${m.content}\n\n---\n\n`;
  }
  const dateMatch = currentPaperId.match(/^(\d{2})(\d{2})/);
  const prefix = dateMatch ? `20${dateMatch[1]}-${dateMatch[2]}` : "paper";
  downloadMarkdown(md, `${prefix}_${currentPaperId.slice(0, 24)}_Chat.md`);
});
$("chat-model-select").addEventListener("change", () => {
  chrome.storage.local.set({ chatModel: $("chat-model-select").value });
});
// Mirror the pages value between the ready-state and chat-toolbar inputs
function syncPagesInputs(sourceId) {
  let v = parseInt($(sourceId).value, 10);
  if (isNaN(v) || v < 1) v = 1;
  const max = parseInt($("pages-input").max, 10);
  if (max && v > max) v = max;
  setPagesValue(v);
}
$("pages-input").addEventListener("change", () => syncPagesInputs("pages-input"));
$("chat-pages-input").addEventListener("change", () => syncPagesInputs("chat-pages-input"));
$("chat-input").addEventListener("input", autosizeChatInput);
$("chat-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    handleChatSend();
  }
});

$("include-diagram-checkbox").addEventListener("change", () => {
  chrome.storage.local.set({ includeDiagram: $("include-diagram-checkbox").checked });
});

$("generate-summary-btn").addEventListener("click", () => handleSummarize(false, SUMMARY_MODE));

$("chat-btn").addEventListener("click", async () => {
  // Surface a cached summary in the Summary tab if one exists
  if (!summaryMarkdown) {
    const cached = await getCachedSummary(currentPaperId);
    if (cached) {
      summaryMarkdown = cached.markdown;
      summaryContent.innerHTML = renderMarkdown(summaryMarkdown);
      showCacheBadge(true, cached);
    }
  }
  updateSummaryEmptyState();
  showState(stateSummary);
  switchView("chat");
});

// --- Initialize: get current tab URL ---
async function init() {
  // Apply saved theme
  const settings = await loadSettings();
  applyTheme(settings.theme);
  await loadPromptOverrides();
  const prefs = await chrome.storage.local.get(["includeDiagram"]);
  $("include-diagram-checkbox").checked = !!prefs.includeDiagram;
  await populateChatModels(settings.provider, settings.model);
  await restoreChatModel();

  // Request URL from background
  chrome.runtime.sendMessage({ type: "GET_TAB_URL" }, (response) => {
    if (response?.url) {
      handleUrl(response.url);
    }
  });

  // Also listen for pushed URL updates
  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === "TAB_URL") {
      handleUrl(message.url);
    }
  });
}

function resetPaperState(newPaperId) {
  if (newPaperId === currentPaperId) return false;
  cachedPdfData = null;
  extractedPaperText = "";
  extractedPaperPages = 0;
  summaryMarkdown = "";
  diagramSvg = "";
  summaryHasEmbeddedDiagram = false;
  paperMeta = null;
  truncationInfo = null;
  updateTruncationNotes();
  resetPagePicker();
  $("paper-title").textContent = "";
  clearChat();
  return true;
}

async function handleUrl(url) {
  currentUrl = url;

  const arxivId = extractArxivId(url);
  if (arxivId) {
    const changed = resetPaperState(arxivId);
    currentPaperId = arxivId;
    currentPdfUrl = getPdfUrl(arxivId);
    currentPaperLink = `https://arxiv.org/abs/${arxivId}`;
    isArxivPaper = true;
    paperId.textContent = `arxiv:${arxivId}`;
    $("paper-pages").textContent = "";
    showState(stateReady);
    if (changed) {
      loadChatHistoryForPaper();
      fetchArxivMeta(arxivId);
    } else if (paperMeta) {
      $("paper-title").textContent = paperMeta.title;
    }

    const settings = await loadSettings();
    setPagesValue(settings.maxPages);

    detectPageCount(currentPdfUrl);
  } else if (isPdfUrl(url)) {
    const changed = resetPaperState(slugFromUrl(url));
    currentPaperId = slugFromUrl(url);
    currentPdfUrl = url;
    currentPaperLink = url;
    isArxivPaper = false;
    if (changed) loadChatHistoryForPaper();

    // Try to show a readable source name
    try {
      const hostname = new URL(url).hostname.replace(/^www\./, "");
      paperId.textContent = `PDF: ${hostname}`;
    } catch {
      paperId.textContent = "PDF";
    }
    $("paper-pages").textContent = "";
    showState(stateReady);

    const settings = await loadSettings();
    setPagesValue(settings.maxPages);

    detectPageCount(currentPdfUrl);
  } else {
    showState(stateInitial);
  }
}

async function detectPageCount(pdfUrl) {
  try {
    const response = await fetch(pdfUrl, { method: "GET" });
    if (!response.ok) return;
    const arrayBuffer = await response.arrayBuffer();
    cachedPdfData = arrayBuffer;
    const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer.slice(0)) }).promise;
    const total = pdf.numPages;
    $("paper-pages").textContent = `${total} pages`;
    setPagesMax(total);
    if (parseInt($("pages-input").value, 10) > total) {
      setPagesValue(total);
    }
  } catch {
    // silently ignore — page count is a nice-to-have
  }
}

// --- Drag and drop / file picker ---
async function handleDroppedPdf(file) {
  if (!file || file.type !== "application/pdf") {
    showError("Please drop a PDF file.");
    return;
  }
  try {
    const arrayBuffer = await file.arrayBuffer();
    const newPaperId = `local_${file.name.replace(/\.pdf$/i, "").replace(/[^a-zA-Z0-9]/g, "_").slice(0, 60)}`;
    const changed = resetPaperState(newPaperId);
    cachedPdfData = arrayBuffer;
    currentUrl = "";
    currentPdfUrl = "";
    currentPaperLink = file.name;
    currentPaperId = newPaperId;
    isArxivPaper = false;

    paperId.textContent = `Local: ${file.name}`;
    $("paper-pages").textContent = "";
    showState(stateReady);
    if (changed) loadChatHistoryForPaper();

    const settings = await loadSettings();
    setPagesValue(settings.maxPages);

    // Get page count from the loaded buffer
    try {
      const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer.slice(0)) }).promise;
      const total = pdf.numPages;
      $("paper-pages").textContent = `${total} pages`;
      setPagesMax(total);
      if (parseInt($("pages-input").value, 10) > total) setPagesValue(total);
    } catch {
      // ignore — page count is nice-to-have
    }
  } catch (err) {
    showError(`Failed to read PDF: ${err.message}`);
  }
}

const dropzone = $("dropzone");
if (dropzone) {
  ["dragenter", "dragover"].forEach((evt) => {
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropzone.classList.add("drag-over");
    });
  });
  ["dragleave", "drop"].forEach((evt) => {
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropzone.classList.remove("drag-over");
    });
  });
  dropzone.addEventListener("drop", (e) => {
    const file = e.dataTransfer.files?.[0];
    if (file) handleDroppedPdf(file);
  });
}

// Accept drops anywhere in the side panel; block default browser navigation
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files?.[0];
  if (file && file.type === "application/pdf") handleDroppedPdf(file);
});

$("browse-btn")?.addEventListener("click", () => $("file-input").click());
$("file-input")?.addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  if (file) handleDroppedPdf(file);
  e.target.value = ""; // allow re-selecting the same file
});

init();
