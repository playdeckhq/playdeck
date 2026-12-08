/**
 * How a fenced block in a chat message is shown. A note the agent wrote (```md) reads as a small document; real
 * code keeps its characters exactly and gets a language label. The info string after the fence may also name the
 * file, which then heads the block.
 */

export type FenceKind = "doc-markdown" | "doc-text" | "code";

export interface FenceView {
  kind: FenceKind;
  /** What the block's header says: the file name when one is given, else the language in words. Empty when the
   *  fence named nothing. */
  label: string;
  fileName: string | null;
}

const MARKDOWN_LANGS = new Set(["md", "markdown", "mdx"]);
const TEXT_LANGS = new Set(["text", "txt", "plaintext", "plain"]);

const LANGUAGE_NAMES: Record<string, string> = {
  js: "JavaScript",
  javascript: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  jsx: "JSX",
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TSX",
  py: "Python",
  python: "Python",
  sh: "Shell",
  bash: "Shell",
  zsh: "Shell",
  shell: "Shell",
  console: "Shell",
  json: "JSON",
  jsonc: "JSON",
  yaml: "YAML",
  yml: "YAML",
  toml: "TOML",
  html: "HTML",
  xml: "XML",
  css: "CSS",
  scss: "SCSS",
  sql: "SQL",
  go: "Go",
  rs: "Rust",
  rust: "Rust",
  sol: "Solidity",
  solidity: "Solidity",
  rb: "Ruby",
  ruby: "Ruby",
  java: "Java",
  kt: "Kotlin",
  kotlin: "Kotlin",
  swift: "Swift",
  c: "C",
  h: "C",
  cpp: "C++",
  "c++": "C++",
  cs: "C#",
  csharp: "C#",
  php: "PHP",
  diff: "Diff",
  graphql: "GraphQL",
  dockerfile: "Dockerfile",
  csv: "CSV",
  ini: "INI",
};

// A bare file name or path: letters, digits, dot, dash, underscore or slash, ending in a dot and a 1-8 character
// extension ("notes.md", "plan-2.txt", "scripts/run.py").
const FILE_NAME_RE = /^[\w./-]*\w\.[A-Za-z0-9+]{1,8}$/;
// `title="notes.md"`, `file=notes.md` or `filename='notes.md'` in the info string after the language.
const META_FILE_RE = /\b(?:title|file|filename|name)=["']?([^"'\s]+)["']?/;

// Signs that a plain-text block is markdown after all: a heading line, a bullet or numbered item, or bold words.
const MARKDOWN_SIGNS_RE = /^(?:#{1,6}\s+\S|\s*[-*+]\s+\S|\s*\d{1,3}[.)]\s+\S)|\*\*[^*\n]+\*\*/m;

// An unlabelled block is a note when it opens with a heading line and has list items; "#" alone is not enough,
// because shell and Python comments start with it too.
const NOTE_OPENING_RE = /^\s*#{1,6}\s+\S/;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d{1,3}[.)])\s+\S/m;
// Line endings and keywords that only code has: braces or semicolons ending a line, a shell prompt, or a
// statement keyword at the start of a line.
const CODE_SIGNS_RE = /[{};]\s*$|^\s*(?:\$ |def |import |from \S+ import |const |let |var |function |class |return )/m;

function looksLikeNote(text: string): boolean {
  return NOTE_OPENING_RE.test(text) && LIST_ITEM_RE.test(text) && !CODE_SIGNS_RE.test(text);
}

function extensionOf(fileName: string): string {
  return fileName.slice(fileName.lastIndexOf(".") + 1).toLowerCase();
}

function fileNameFrom(lang: string, meta: string): { fileName: string | null; lang: string } {
  // "md:notes.md" names both the language and the file.
  const colon = lang.indexOf(":");
  if (colon > 0) {
    const named = lang.slice(colon + 1);
    return { fileName: named || null, lang: lang.slice(0, colon) };
  }
  if (FILE_NAME_RE.test(lang)) return { fileName: lang, lang: extensionOf(lang) };
  const fromMeta = META_FILE_RE.exec(meta)?.[1];
  if (fromMeta) return { fileName: fromMeta, lang };
  const bare = meta.split(/\s+/).find((word) => FILE_NAME_RE.test(word));
  return { fileName: bare ?? null, lang };
}

export function readFence(rawLang: string | null | undefined, rawMeta: string | null | undefined, text: string): FenceView {
  const { fileName, lang } = fileNameFrom((rawLang ?? "").trim(), (rawMeta ?? "").trim());
  const key = lang.toLowerCase();

  if (MARKDOWN_LANGS.has(key)) {
    return { kind: "doc-markdown", label: fileName ?? "Markdown", fileName };
  }
  if (TEXT_LANGS.has(key)) {
    const kind: FenceKind = MARKDOWN_SIGNS_RE.test(text) ? "doc-markdown" : "doc-text";
    return { kind, label: fileName ?? (kind === "doc-markdown" ? "Markdown" : "Text"), fileName };
  }
  if (key === "" && looksLikeNote(text)) {
    return { kind: "doc-markdown", label: fileName ?? "Markdown", fileName };
  }
  return { kind: "code", label: fileName ?? LANGUAGE_NAMES[key] ?? lang, fileName };
}
