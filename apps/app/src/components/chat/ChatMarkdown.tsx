"use client";

import { useRef, useState } from "react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Copy, FileText } from "@/components/ui/icons";
import { readFence } from "@/lib/fence";

type HastNode = NonNullable<ExtraProps["node"]>;
type HastChild = HastNode["children"][number];

const REMARK_PLUGINS = [remarkGfm];

function textOf(node: HastNode | HastChild): string {
  if (node.type === "text") return node.value;
  if (node.type === "element") return node.children.map(textOf).join("");
  return "";
}

function languageOf(code: HastNode): string | null {
  const raw = code.properties.className;
  const classes: string[] = Array.isArray(raw) ? raw.map(String) : [];
  const tagged = classes.find((name) => name.startsWith("language-"));
  return tagged ? tagged.slice("language-".length) : null;
}

type CopyState = "idle" | "copied" | "failed";

function CopyText({ value, what }: { value: string; what: string }) {
  const [state, setState] = useState<CopyState>("idle");
  const reset = useRef<ReturnType<typeof setTimeout> | null>(null);

  const settle = (next: CopyState) => {
    setState(next);
    if (reset.current) clearTimeout(reset.current);
    reset.current = setTimeout(() => setState("idle"), 1600);
  };

  const copy = () => {
    // The clipboard is missing outside a secure page (plain http), and a write can be refused by the browser.
    if (!navigator.clipboard) {
      settle("failed");
      return;
    }
    navigator.clipboard.writeText(value).then(
      () => settle("copied"),
      () => settle("failed"),
    );
  };

  return (
    <button type="button" className="md-copy" onClick={copy} aria-label={`Copy ${what}`}>
      {state === "copied" ? <Check size={13} strokeWidth={2.2} aria-hidden /> : <Copy size={13} strokeWidth={1.8} aria-hidden />}
      <span aria-live="polite">{state === "copied" ? "Copied" : state === "failed" ? "Could not copy" : "Copy"}</span>
    </button>
  );
}

function CodeBlock({ text, label }: { text: string; label: string }) {
  return (
    <div className="md-code">
      <div className="md-block-head">
        <span className="md-block-label">{label}</span>
        <CopyText value={text} what="code" />
      </div>
      <pre className="md-code-body">
        <code>{text}</code>
      </pre>
    </div>
  );
}

function DocBlock({ text, label, markdown }: { text: string; label: string; markdown: boolean }) {
  return (
    <section className="md-doc" aria-label={label}>
      <div className="md-block-head">
        <span className="md-block-label">
          <FileText size={14} aria-hidden />
          {label}
        </span>
        <CopyText value={text} what={label} />
      </div>
      {markdown ? (
        <div className="md-doc-body markdown-content">
          <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={DOC_COMPONENTS}>
            {text}
          </ReactMarkdown>
        </div>
      ) : (
        <div className="md-doc-body md-doc-body--text">{text}</div>
      )}
    </section>
  );
}

function FencedBlock({ node, children, allowDoc }: { node: HastNode | undefined; children: React.ReactNode; allowDoc: boolean }) {
  const code = node?.children.find(
    (child): child is HastNode => child.type === "element" && child.tagName === "code",
  );
  if (!code) return <pre className="md-code-body">{children}</pre>;

  // The parser ends every fenced block with a newline; copying it would add a blank line wherever it is pasted.
  const text = textOf(code).replace(/\n$/, "");
  const view = readFence(languageOf(code), code.data?.meta, text);
  // A fence inside a note stays code, so a document never holds another document.
  if (allowDoc && view.kind !== "code") {
    return <DocBlock text={text} label={view.label} markdown={view.kind === "doc-markdown"} />;
  }
  return <CodeBlock text={text} label={view.label} />;
}

function Link(props: React.ComponentProps<"a"> & ExtraProps) {
  const anchor = { ...props };
  delete anchor.node;
  // A link out of the app opens beside it, so the chat stays where the owner left it.
  const external = typeof anchor.href === "string" && /^https?:\/\//i.test(anchor.href);
  return <a {...anchor} {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})} />;
}

function isOwnOrigin(src: string): boolean {
  try {
    return new URL(src, window.location.href).origin === window.location.origin;
  } catch {
    return false;
  }
}

function Image(props: React.ComponentProps<"img"> & ExtraProps) {
  const image = { ...props };
  delete image.node;
  const src = typeof image.src === "string" ? image.src : "";
  // A reply can be shaped by text the agent read (a mail, a web page). An image from another site would load by
  // itself and could carry data out in its address, so it stays a link the owner chooses to open.
  if (src !== "" && isOwnOrigin(src)) return <img {...image} alt={image.alt ?? ""} />;
  if (src === "") return <>{image.alt ?? ""}</>;
  return (
    <a href={src} target="_blank" rel="noopener noreferrer">
      {image.alt ? `Image: ${image.alt}` : "Image"}
    </a>
  );
}

const DOC_COMPONENTS: Components = {
  pre: ({ node, children }) => (
    <FencedBlock node={node} allowDoc={false}>
      {children}
    </FencedBlock>
  ),
  a: Link,
  img: Image,
};

const MESSAGE_COMPONENTS: Components = {
  pre: ({ node, children }) => (
    <FencedBlock node={node} allowDoc>
      {children}
    </FencedBlock>
  ),
  a: Link,
  img: Image,
};

/** An agent's message as formatted text: prose, lists, tables, notes it wrote and code, none of it wider than the
 *  message. The caller supplies the `.markdown-content` wrapper that sets the type. */
export default function ChatMarkdown({ children }: { children: string }) {
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MESSAGE_COMPONENTS}>
      {children}
    </ReactMarkdown>
  );
}
