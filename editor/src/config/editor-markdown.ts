import type { Node as ProseNode, Schema } from "prosemirror-model";
import { Fragment } from "prosemirror-model";
import {
  MarkdownParser,
  MarkdownSerializer,
  MarkdownSerializerState,
} from "prosemirror-markdown";
import MarkdownIt from "markdown-it";
// @ts-expect-error no types
import taskLists from "markdown-it-task-lists";

import { ALERT_TYPES } from "./editor-schema";
import type { EditorInstance } from "./editor-config";
import { prefsStore } from "@/stores/preferences-store";

/**
 * Markdown <-> ProseKit bridge.
 *
  * Parsing uses markdown-it (native GFM tables + strikethrough, no linkify —
  * autolinks are editor-level, see src/plugins/link-autolink.ts,
  * markdown-it-task-lists) via prosemirror-markdown's token
 * handlers, plus a post-parse doc fixup that rebuilds the app's custom
 * nodes (video, div-center, details, alert, hugoRef, math, image-block, task
 * checkboxes). Serialization uses a MarkdownSerializer covering the same
 * custom nodes so the markdown corpus round-trips.
 */

type ParseState = {
  schema: Schema;
  parse(text: string): ProseNode;
  serialize(doc: ProseNode): string;
};

// --- markdown-it tokens -----------------------------------------------------

function listIsTight(tokens: any[], i: number): boolean {
  while (++i < tokens.length)
    if (tokens[i].type !== "list_item_open") return tokens[i].hidden;
  return false;
}

function alignmentOf(tok: any): string {
  const style: string = tok.attrGet("style") || "";
  const m = style.match(/text-align:\s*(left|center|right)/);
  return m ? m[1] : "left";
}

/** `$...$` inline math tokenizer (mirrors remark-math's inline rule). */
function mathInlineRule(md: MarkdownIt) {
  md.inline.ruler.before("text", "math_inline", (state: any, silent: boolean) => {
    const pos = state.pos;
    const src = state.src;
    if (src.charCodeAt(pos) !== 0x24) return false;
    if (src.charCodeAt(pos + 1) === 0x24) return false;
    const next = src.indexOf("$", pos + 1);
    if (next === -1 || next === pos + 1) return false;
    const content = src.slice(pos + 1, next);
    if (/^\s|\s$/.test(content)) return false;
    if (/\d/.test(src[next + 1] ?? "")) return false;
    if (!silent) state.push("math_inline", "math", 0).content = content;
    state.pos = next + 1;
    return true;
  });
}

/** `$$...$$` block math tokenizer (mirrors remark-math's block rule). */
function mathBlockRule(md: MarkdownIt) {
  md.block.ruler.before(
    "fence",
    "math_block",
    (state: any, startLine: number, endLine: number, silent: boolean) => {
      const startPos = state.bMarks[startLine] + state.tShift[startLine];
      const maxPos = state.eMarks[startLine];
      const openLine = state.src.slice(startPos, maxPos);
      // Single-line form: $$ E=mc^2 $$
      const oneLine = openLine.match(/^\$\$(.*?)(?<!\\)\$\$\s*$/);
      if (!oneLine && !/^\$\$\s*$/.test(openLine)) return false;
      if (silent) return true;

      let content = "";
      let closeLine = startLine;
      if (oneLine) {
        content = oneLine[1] ?? "";
      } else {
        let found = false;
        for (let line = startLine + 1; line < endLine; line++) {
          const s = state.bMarks[line] + state.tShift[line];
          const e = state.eMarks[line];
          const text = state.src.slice(s, e);
          if (/^\$\$\s*$/.test(text)) {
            found = true;
            closeLine = line;
            break;
          }
          content += (content ? "\n" : "") + text;
        }
        if (!found) return false;
      }

      const token = state.push("math_block", "math", 0);
      token.content = content;
      token.markup = "$$";
      state.line = closeLine + 1;
      return true;
    },
  );
}

function noOp() {}

// --- parser -----------------------------------------------------------------

export function createMarkdownParser(schema: Schema): MarkdownParser {
  // No parse-time linkify: autolinking happens at the editor level
  // (src/plugins/link-autolink.ts). Parse-time linkify turned bare
  // filenames like "AGENTS.md" into http://agents.md links (.md is a
  // real ccTLD) and silently mutated loaded file semantics.
  const md = MarkdownIt("default", { html: true });
  md.use(taskLists);
  mathInlineRule(md);
  mathBlockRule(md);

  const tokens: Record<string, any> = {
    blockquote: { block: "blockquote" },
    paragraph: { block: "paragraph" },

    // Lists: markdown-it emits bullet_list/ordered_list + list_item_open/close.
    // ProseKit uses a flat 'list' node with kind attr; each list item is its
    // own list node (no list_item wrapper). We use ignore+override to track
    // context and create individual list nodes per item.
    list_item: { ignore: true },
    bullet_list: { ignore: true },
    ordered_list: { ignore: true },

    heading: {
      block: "heading",
      getAttrs: (tok: any) => ({ level: +tok.tag.slice(1) }),
    },
    code_block: { block: "codeBlock", noCloseToken: true },
    fence: {
      block: "codeBlock",
      getAttrs: (tok: any) => ({ language: tok.info || "" }),
      noCloseToken: true,
    },
    hr: { node: "horizontalRule" },
    image: {
      node: "image",
      getAttrs: (tok: any) => ({
        src: tok.attrGet("src") || "",
        title: tok.attrGet("title") || "",
        alt:
          (tok.children && tok.children[0] && tok.children[0].content) || "",
      }),
    },
    hardbreak: { node: "hardBreak" },
    em: { mark: "italic" },
    strong: { mark: "bold" },
    s: { mark: "strike" },
    link: {
      mark: "link",
      getAttrs: (tok: any) => ({
        href: tok.attrGet("href") || "",
        title: tok.attrGet("title") || null,
      }),
    },
    code_inline: { mark: "code", noCloseToken: true },
    math_inline: { ignore: true },
    math_block: { ignore: true },

    // Raw HTML -> `html` atom node (inline); block-level html tokens get
    // wrapped in a paragraph so the inline atom can be placed.
    html_inline: {
      node: "html",
      getAttrs: (tok: any) => ({ value: tok.content }),
    },
    html_block: {
      block: "paragraph",
      noCloseToken: true,
      getAttrs: () => ({}),
    },

    // GFM tables (markdown-it native).
    // prosemirror-markdown's tokenHandlers only accepts spec objects, not raw
    // functions. We register all table tokens as ignored here, then override
    // the handlers post-construction with the actual open/close logic.
    table: { ignore: true },
    thead: { ignore: true },
    tbody: { ignore: true },
    tr: { ignore: true },
    th: { ignore: true },
    td: { ignore: true },
  };

  const parser = new MarkdownParser(schema, md, tokens);

  // Override table token handlers (prosekit-markdown doesn't support raw
  // function specs, but the handler map is a plain object we can patch).
  const TH = schema.nodes.tableHeaderCell;
  const TD = schema.nodes.tableCell;
  const TR = schema.nodes.tableRow;
  const TB = schema.nodes.table;

  const handlers = (parser as any).tokenHandlers;

  // Math nodes hold their TeX source as plain text content (official
  // prosemirror-math specs), so the token-content → text-node mapping is
  // done with custom handlers.
  const openMathBlock = (state: any, tok: any) => {
    state.openNode(schema.nodes.mathBlock);
    if (tok.content) state.addText(String(tok.content));
    state.closeNode();
  };
  const fenceHandler = (state: any, tok: any) => {
    const info = String(tok.info || "").trim();
    const canon = info.toLowerCase();
    if (canon === "math" || canon === "latex" || canon === "tex") {
      openMathBlock(state, tok);
      return;
    }
    state.openNode(schema.nodes.codeBlock, { language: info });
    const text = String(tok.content).replace(/\n$/, "");
    if (text) state.addText(text);
    state.closeNode();
  };

  Object.assign(handlers, {
    math_inline(state: any, tok: any) {
      state.openNode(schema.nodes.mathInline);
      if (tok.content) state.addText(String(tok.content));
      state.closeNode();
    },
    math_block: openMathBlock,
    fence: fenceHandler,
    table_open(state: any) {
      state.openNode(TB);
    },
    table_close(state: any) {
      state.closeNode();
    },
    thead_open: noOp,
    thead_close: noOp,
    tbody_open: noOp,
    tbody_close: noOp,
    tr_open(state: any) {
      if (state.top().type.name === "table") {
        state.openNode(TR);
      }
    },
    tr_close(state: any) {
      const top = state.top();
      if (top.type.name === "tableRow") state.closeNode();
    },
    th_open(state: any, tok: any) {
      state.openNode(TH, { alignment: alignmentOf(tok) });
      state.openNode(schema.nodes.paragraph);
    },
    th_close(state: any) {
      state.closeNode();
      state.closeNode();
    },
    td_open(state: any, tok: any) {
      state.openNode(TD, { alignment: alignmentOf(tok) });
      state.openNode(schema.nodes.paragraph);
    },
    td_close(state: any) {
      state.closeNode();
      state.closeNode();
    },
  });

  // Override list token handlers: track list kind via stack, create individual
  // list nodes per list_item (not per bullet_list/ordered_list). Ordered lists
  // keep a running counter so each item carries its own `order`; without it
  // every item serialized as "1." and a list starting mid-sequence (e.g. "5.")
  // silently lost its start.
  type ListFrame = { kind: "bullet" | "ordered"; next: number };
  const listStack: ListFrame[] = [];
  const ListNode = schema.nodes.list;

  const orderedStart = (tok: any): number => {
    const attr = tok?.attrs?.find((a: string[]) => a[0] === "start");
    const n = attr ? Number(attr[1]) : 1;
    return Number.isFinite(n) && n > 0 ? n : 1;
  };

  Object.assign(handlers, {
    bullet_list_open() {
      listStack.push({ kind: "bullet", next: 1 });
    },
    bullet_list_close() {
      listStack.pop();
    },
    ordered_list_open(_state: any, tok: any) {
      listStack.push({ kind: "ordered", next: orderedStart(tok) });
    },
    ordered_list_close() {
      listStack.pop();
    },
    list_item_open(state: any, _tok: any) {
      const frame = listStack[listStack.length - 1];
      const kind = frame?.kind || "bullet";
      const order = kind === "ordered" ? frame!.next++ : null;
      state.openNode(ListNode, { kind, order });
    },
    list_item_close(state: any) {
      state.closeNode();
    },
  });

  return parser;
}

// --- post-parse doc fixup ---------------------------------------------------

const DIV_CENTER_OPEN = /^<div\s+align\s*=\s*"center"\s*>/i;
const BR_ONLY = /^<\s*br\s*\/?\s*>$/i;
const DETAILS_CLOSE = /<\/details>\s*$/i;
const DETAILS_SUMMARY = /^\s*<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>/i;
// Hugo Book's collapsible shortcode — the legacy spelling of the same block
// (`{{% details title="X" %}}`, `{{< details "X" >}}`).
const DETAILS_SHORTCODE_OPEN = /^\{\{[<%]\s*details\b([\s\S]*?)[%>]\}\}/;
const DETAILS_SHORTCODE_CLOSE = /^\{\{[<%]\s*\/details\b\s*[%>]\}\}$/;
const TASK_CHECKBOX =
  /<input\b[^>]*class\s*=\s*"[^"]*task-list-item-checkbox[^"]*"[^>]*>/i;
const REF_LINK = /^\{\{%\s*ref\s/;
const REF_PATH = /ref\s+path="([^"]+)"/;

export function parseVideoAttrs(html: string): Record<string, unknown> {
  const trimmed = html.trim();
  const openingTag = trimmed.match(/<video\s[^>]*>/)?.[0] || "";
  const srcVideo = openingTag.match(/src\s*=\s*"([^"]+)"/)?.[1] || "";
  const srcSource =
    trimmed.match(/<source\s[^>]*src\s*=\s*"([^"]+)"/)?.[1] || "";
  const getBool = (attr: string, def: boolean): boolean => {
    const re = new RegExp(`${attr}\\s*=\\s*"(true|false)"`, "i");
    const m = openingTag.match(re);
    if (m) return m[1] === "true";
    return new RegExp(`\\b${attr}\\b`, "i").test(openingTag) || def;
  };
  return {
    src: srcSource || srcVideo,
    poster: openingTag.match(/poster\s*=\s*"([^"]+)"/)?.[1] || "",
    controls: getBool("controls", true),
    loop: getBool("loop", false),
    muted: getBool("muted", false),
    autoplay: getBool("autoplay", false),
    playsinline: getBool("playsinline", false),
    width: openingTag.match(/width\s*=\s*"([^"]+)"/)?.[1] || "",
    height: openingTag.match(/height\s*=\s*"([^"]+)"/)?.[1] || "",
  };
}

export function parseAlt(
  alt: string | undefined | null,
): { ratio: number; w: number; h: number } {
  const parts = String(alt ?? "").split(";");
  let ratio = Number(parts[0] || 1);
  if (Number.isNaN(ratio) || ratio === 0) ratio = 1;
  let w = 0;
  let h = 0;
  for (const p of parts.slice(1)) {
    if (p.startsWith("w=")) {
      const n = Number(p.slice(2));
      if (!Number.isNaN(n) && n > 0) w = n;
    } else if (p.startsWith("h=")) {
      const n = Number(p.slice(2));
      if (!Number.isNaN(n) && n > 0) h = n;
    }
  }
  return { ratio, w, h };
}

/** Rebuild inline children, applying task-checkbox and hugoRef fixups. */
function fixInline(schema: Schema, node: ProseNode): ProseNode[] | null {
  const out: ProseNode[] = [];
  let changed = false;
  node.content.forEach((child, _o, i) => {
    if (child.isText && child.marks.length > 0) {
      const link = child.marks.find((m) => m.type.name === "link");
      if (link && REF_LINK.test(link.attrs.href || "")) {
        const pathMatch = (link.attrs.href || "").match(REF_PATH);
        out.push(
          schema.nodes.hugoRef.create({
            path: pathMatch ? pathMatch[1] : link.attrs.href,
            title: child.text || "",
          }),
        );
        changed = true;
        return;
      }
    }
    if (child.type.name === "html" && TASK_CHECKBOX.test(child.attrs.value)) {
      changed = true;
      return;
    }
    if (child.isText && child.text!.trim() === "" && i === 0) {
      out.push(child);
      return;
    }
    out.push(child);
  });
  return changed ? out : null;
}

/** Returns true when the node is a paragraph wrapping a single html atom. */
function htmlInParagraph(node: ProseNode): string | null {
  if (node.type.name !== "paragraph" || node.childCount !== 1) return null;
  const only = node.firstChild;
  if (!only || only.type.name !== "html") return null;
  return only.attrs.value;
}

/**
 * Concatenated raw source of a paragraph that holds nothing but text and raw
 * html atoms (a markdown-it html_block lands here either way). Returns null for
 * any other block, or for a paragraph containing other inline nodes.
 */
function rawBlockHtml(node: ProseNode): string | null {
  if (node.type.name !== "paragraph" || node.childCount === 0) return null;
  let out = "";
  let simple = true;
  node.forEach((child) => {
    if (child.isText) out += child.text ?? "";
    else if (child.type.name === "html") out += String(child.attrs.value ?? "");
    else simple = false;
  });
  return simple ? out : null;
}

interface DetailsHeader {
  title: string;
  open: boolean;
  /** Text after the opening construct — the body when it fits in one block. */
  rest: string;
  /** True when the closer is written as the Hugo Book shortcode. */
  shortcode: boolean;
}

/**
 * Recognizes either dialect of a collapsible block's opening line: the raw
 * `<details [open]>` HTML or `{{% details title="…" [open=true] %}}` /
 * `{{< details "…" >}}`. Returns null for anything else.
 */
function parseDetailsOpen(raw: string): DetailsHeader | null {
  const tag = raw.match(/^<details(\s[^>]*)?>/i);
  if (tag) {
    let rest = raw.slice(tag[0].length);
    const summary = rest.match(DETAILS_SUMMARY);
    let title = "";
    if (summary) {
      title = summary[1].trim();
      rest = rest.slice(summary[0].length);
    }
    return {
      title,
      open: /\bopen\b/i.test(tag[0]),
      rest,
      shortcode: false,
    };
  }

  const shortcode = raw.match(DETAILS_SHORTCODE_OPEN);
  if (!shortcode) return null;
  const params = shortcode[1] ?? "";
  const title =
    params.match(/title\s*=\s*"([^"]*)"/)?.[1] ??
    params.match(/^"([^"]*)"/)?.[1] ??
    "";
  return {
    title: title.trim(),
    open: /\bopen\s*=\s*(?:true|1)\b/i.test(params) || /^\s*open\b/i.test(params),
    rest: raw.slice(shortcode[0].length),
    shortcode: true,
  };
}

/** Closing line of a collapsible block in either dialect. */
function isDetailsClose(raw: string, shortcode: boolean): boolean {
  const trimmed = raw.trim();
  return shortcode
    ? DETAILS_SHORTCODE_CLOSE.test(trimmed)
    : DETAILS_CLOSE.test(trimmed);
}

/**
 * Builds one `details` node starting at `children[i]`. Two shapes are handled:
 * the whole block collapsed into a single markdown block, and the open tag,
 * body and closer living in separate blocks. Returns null when `children[i]`
 * does not open a details block or when its closer is missing.
 */
function tryDetailsBlock(
  schema: Schema,
  children: readonly ProseNode[],
  i: number,
): { node: ProseNode; next: number } | null {
  const detailsType = schema.nodes.details;
  if (!detailsType) return null;

  const openRaw = rawBlockHtml(children[i]);
  if (openRaw === null) return null;
  const header = parseDetailsOpen(openRaw.trimStart().trim());
  if (!header) return null;

  const attrs = { title: header.title, open: header.open };

  // One-block form: `<details>` … `</details>` inside a single html_block.
  if (isDetailsClose(header.rest, header.shortcode)) {
    const body = header.rest.replace(
      header.shortcode ? DETAILS_SHORTCODE_CLOSE : DETAILS_CLOSE,
      "",
    );
    return {
      node: detailsType.create(attrs, detailsBodyBlocks(schema, body)),
      next: i + 1,
    };
  }

  let closeIdx = -1;
  for (let j = i + 1; j < children.length; j++) {
    const cv = rawBlockHtml(children[j]);
    if (cv !== null && isDetailsClose(cv, header.shortcode)) {
      closeIdx = j;
      break;
    }
  }
  if (closeIdx === -1) return null;

  const middle = children.slice(i + 1, closeIdx);
  // Leftover text on the opening line (rare) becomes its own leading block; a
  // bare newline left by the tag must NOT become one, or every save appends
  // another empty paragraph.
  const prelude = header.rest.trim()
    ? detailsBodyBlocks(schema, header.rest)
    : [];
  const inner = fixBlockChildren(schema, middle) ?? [...middle];
  // Only fall back to an empty block when there is genuinely no content left —
  // otherwise the placeholder paragraph is serialized as `<br />` and comes
  // back as another real block on the next load.
  const content =
    inner.length > 0 || prelude.length > 0
      ? inner
      : [schema.nodes.paragraph.create()];

  return {
    node: detailsType.create(attrs, [...prelude, ...content]),
    next: closeIdx + 1,
  };
}

/**
 * Body text of a one-block `<details>…</details>` → paragraphs. Blank lines
 * separate paragraphs; the result is never empty (content is `block+`).
 */
function detailsBodyBlocks(schema: Schema, body: string): ProseNode[] {
  const chunks = body
    .split(/\n\s*\n/)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  if (chunks.length === 0) return [schema.nodes.paragraph.create()];
  return chunks.map((c) => schema.nodes.paragraph.create({}, schema.text(c)));
}

/**
 * Detect task list items in a `list` node: look for `<input>` checkbox in
 * the first child paragraph and set kind/checked attrs accordingly.
 *
 * In ProseKit's flat-list model, list children are direct blocks (no
 * list_item wrapper). Task detection happens on the first block child.
 */
function fixTaskListItems(schema: Schema, node: ProseNode): ProseNode | null {
  if (node.type.name !== "list") return null;
  const first = node.firstChild;
  if (!first || first.type.name !== "paragraph") return null;

  const fixed = fixInline(schema, first);
  if (!fixed) return null;

  const checked = (() => {
    for (let i = 0; i < first.content.size; i++) {
      const c = first.child(i);
      if (c.type.name === "html" && TASK_CHECKBOX.test(c.attrs.value)) {
        return /checked/.test(c.attrs.value);
      }
    }
    return null;
  })();

  if (checked === null) return null;

  // Strip checkbox HTML from the paragraph content
  let rest = fixed.filter(
    (c) => !(c.type.name === "html" && TASK_CHECKBOX.test(c.attrs.value)),
  );
  // markdown-it-task-lists leaves the space after "] " in the text; drop it so
  // serialization yields "- [ ] text", not "- [ ]  text".
  if (rest[0]?.isText && /^ +/.test(rest[0].text ?? "")) {
    const trimmed = rest[0].text!.replace(/^ +/, "");
    rest = trimmed
      ? [schema.text(trimmed, rest[0].marks), ...rest.slice(1)]
      : rest.slice(1);
  }
  const newPara = first.type.create(first.attrs, rest);

  // Rebuild children: replace first paragraph with fixed version
  const kids: ProseNode[] = [newPara];
  node.content.forEach((c, _o, i) => {
    if (i > 0) kids.push(c);
  });
  // Nested sub-lists are children of this node, which the caller does not
  // recurse into once we return — fix their checkboxes here.
  const nested = fixBlockChildren(schema, kids.slice(1));
  if (nested) kids.splice(1, kids.length - 1, ...nested);

  return node.type.create({ kind: "task", checked }, kids);
}

/** Convert a paragraph-wrapped `<video>` html atom into a video node. */
function fixVideo(schema: Schema, node: ProseNode): ProseNode | null {
  // Case 1: single html atom (e.g. <video ...></video> inlined in one token)
  const value = htmlInParagraph(node);
  if (value && /^<video\b/i.test(value.trim())) {
    if (
      value.trim().endsWith("</video>") ||
      /\/>\s*$/.test(value.trim())
    ) {
      return schema.nodes.video.create(parseVideoAttrs(value));
    }
  }

  // Case 2: paragraph with multiple html children where the first starts with
  // <video and the last ends with </video>. markdown-it splits the opening and
  // closing tags into separate html_inline tokens.
  if (node.type.name === "paragraph" && node.childCount >= 2) {
    const first = node.firstChild;
    const last = node.lastChild;
    if (
      first &&
      first.type.name === "html" &&
      last &&
      last.type.name === "html"
    ) {
      const firstVal = String(first.attrs.value || "");
      const lastVal = String(last.attrs.value || "");
      if (
        /^<video\b/i.test(firstVal.trim()) &&
        (lastVal.trim().endsWith("</video>") || /\/>\s*$/.test(lastVal.trim()))
      ) {
        // Concatenate all html children to form the full video tag
        const parts: string[] = [];
        node.forEach((child) => {
          if (child.type.name === "html") parts.push(String(child.attrs.value || ""));
        });
        const full = parts.join("");
        return schema.nodes.video.create(parseVideoAttrs(full));
      }
    }
  }

  return null;
}

function fixBlockChildren(
  schema: Schema,
  children: readonly ProseNode[],
): ProseNode[] | null {
  const out: ProseNode[] = [];
  let changed = false;
  let i = 0;
  while (i < children.length) {
    const node = children[i];

    // empty paragraph preservation: `<br />` html atom -> empty paragraph
    const htmlOnly = htmlInParagraph(node);
    if (htmlOnly && BR_ONLY.test(htmlOnly.trim())) {
      out.push(schema.nodes.paragraph.create());
      changed = true;
      i++;
      continue;
    }

    // Also catch paragraphs whose text content is literally `<br />`
    // (from html_block tokens that markdown-it produces for standalone <br />)
    if (node.type.name === "paragraph" && node.childCount === 1) {
      const text = node.child(0).text;
      if (text && BR_ONLY.test(text.trim())) {
        out.push(schema.nodes.paragraph.create());
        changed = true;
        i++;
        continue;
      }
    }

    // <video ...>...</video>
    const video = fixVideo(schema, node);
    if (video) {
      out.push(video);
      changed = true;
      i++;
      continue;
    }

    // <div align="center"> ... </div>
    if (htmlOnly && DIV_CENTER_OPEN.test(htmlOnly.trim())) {
      let closeIdx = -1;
      for (let j = i + 1; j < children.length; j++) {
        const cv = htmlInParagraph(children[j]);
        if (cv && /^<\/div>\s*$/i.test(cv.trim())) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx !== -1) {
        const inner = fixBlockChildren(
          schema,
          children.slice(i + 1, closeIdx),
        ) ?? [...children.slice(i + 1, closeIdx)];
        out.push(schema.nodes.divCenter.create({}, inner));
        changed = true;
        i = closeIdx + 1;
        continue;
      }
    }

    // <details> [<summary>title</summary>] … </details> — or the Hugo Book
    // shortcode form. markdown-it swallows consecutive HTML-only lines into one
    // html_block, so either the whole thing lands in a single paragraph or
    // (with blank lines inside) open tag, body and closer are separate blocks.
    const details = tryDetailsBlock(schema, children, i);
    if (details) {
      out.push(details.node);
      changed = true;
      i = details.next;
      continue;
    }

    // blockquote -> alert when it opens with `> [!TYPE]`
    if (node.type.name === "blockquote") {
      const alert = fixAlert(schema, node);
      if (alert) {
        out.push(alert);
        changed = true;
        i++;
        continue;
      }
    }

    // paragraph containing only an image -> image-block
    if (
      node.type.name === "paragraph" &&
      node.childCount === 1 &&
      node.firstChild?.type.name === "image"
    ) {
      const img = node.firstChild;
      const { ratio, w, h } = parseAlt(img.attrs.alt);
      out.push(
        schema.nodes["image-block"].create({
          src: img.attrs.src,
          caption: img.attrs.title || "",
          ratio,
          w,
          h,
        }),
      );
      changed = true;
      i++;
      continue;
    }

    // list node: detect task items
    if (node.type.name === "list") {
      const fixed = fixTaskListItems(schema, node);
      if (fixed) {
        out.push(fixed);
        changed = true;
        i++;
        continue;
      }
    }

    // recurse into block containers
    if (node.isBlock && !node.isLeaf && node.childCount > 0) {
      const kids = fixBlockChildren(schema, node.content.content);
      if (kids) {
        out.push(node.copy(Fragment.from(kids)));
        changed = true;
        i++;
        continue;
      }
    }

    out.push(node);
    i++;
  }
  return changed ? out : null;
}

function fixAlert(schema: Schema, blockquote: ProseNode): ProseNode | null {
  const first = blockquote.firstChild;
  if (!first || first.type.name !== "paragraph") return null;
  const firstText = first.firstChild;
  if (!firstText || !firstText.isText) return null;
  const m = /^\[!([A-Z]+)\]\s*/i.exec(firstText.text || "");
  if (!m) return null;
  const type = m[1].toLowerCase();
  if (!ALERT_TYPES.includes(type)) return null;

  const rest = firstText.text!.slice(m[0].length);
  const paraKids: ProseNode[] = [];
  if (rest) paraKids.push(schema.text(rest, firstText.marks));
  first.content.forEach((c, _o, i) => {
    if (i > 0) paraKids.push(c);
  });
  const blocks: ProseNode[] = [];
  if (paraKids.length > 0)
    blocks.push(first.type.create(first.attrs, paraKids));
  blockquote.content.forEach((c, _o, i) => {
    if (i > 0) blocks.push(c);
  });
  return schema.nodes.alert.create({ type }, blocks);
}

/** Post-parse walk: rebuilds the doc with app-specific node fixups. */
export function fixUpDoc(schema: Schema, doc: ProseNode): ProseNode {
  const kids = fixBlockChildren(schema, doc.content.content);
  if (!kids) return doc;
  return doc.type.create(doc.attrs, kids);
}

// --- serializer -------------------------------------------------------------

function renderFlatList(
  state: MarkdownSerializerState,
  node: ProseNode,
  delim: string,
  firstDelim: (index: number, child: ProseNode) => string,
) {
  const anyState = state as any;
  if (anyState.closed && anyState.closed.type === node.type)
    anyState.flushClose(3);
  else if (anyState.inTightList) anyState.flushClose(1);

  // In ProseKit's flat-list model, list children are direct blocks.
  // "Tight" lists have paragraphs without wrapping; "loose" lists have
  // paragraphs with blank lines between them. We detect tightness by
  // checking if the first child is a paragraph with a single text node
  // (tight) vs multiple blocks (loose).
  const isTight =
    node.childCount === 1 &&
    node.firstChild?.type.name === "paragraph" &&
    node.firstChild?.childCount === 1 &&
    node.firstChild?.firstChild?.isText;
  const prevTight = anyState.inTightList;
  anyState.inTightList = isTight;
  node.forEach((child, _o, i) => {
    if (i && isTight) anyState.flushClose(1);
    // A `list` node is a single item, so only its FIRST block carries the item
    // marker. Every later block is a continuation block of the same item (the
    // second paragraph of a loose item, a code block, …) and must be indented
    // by `delim` WITHOUT a marker — otherwise it re-parses as a new sibling
    // item and the document churns on every save. Nested sub-lists (also
    // `list` nodes) emit their own markers, so they never take this item's.
    // Its first-line prefix is the indent itself: an empty prefix leaves the
    // line "started", so the child's own marker lands at the OUTER indent and
    // a third nesting level collapses onto the second.
    const marker =
      child.type.name === "list"
        ? delim
        : i === 0
          ? firstDelim(0, child)
          : "";
    state.wrapBlock(delim, marker, node, () => state.render(child, node, i));
  });
  anyState.inTightList = prevTight;
}

function renderTable(state: MarkdownSerializerState, node: ProseNode) {
  // Find the first row that contains any header cells. A table with no
  // header cells at all (possible after deleting the header row in the
  // editor) falls back to its first row — GFM has no headerless form, and
  // returning early here would silently drop the whole table on save.
  let headerRow: ProseNode | null = null;
  let headerRowIdx = 0;
  node.forEach((row, _o, i) => {
    if (headerRow) return;
    let hasHeader = false;
    row.forEach((cell) => {
      if (cell.type.name === "tableHeaderCell") hasHeader = true;
    });
    if (hasHeader) {
      headerRow = row;
      headerRowIdx = i;
    }
  });

  if (!headerRow) {
    headerRow = node.firstChild ?? null;
    headerRowIdx = 0;
  }
  if (!headerRow) return;

  const align: string[] = [];
  (headerRow as ProseNode).forEach((cell: ProseNode) =>
    align.push(cell.attrs.alignment || "left"),
  );
  const ncols = (headerRow as ProseNode).childCount;

  const renderRow = (row: ProseNode): string => {
    const cells: string[] = [];
    row.forEach((cell) => {
      const sub = new (MarkdownSerializerState as any)(
        (state as any).nodes,
        (state as any).marks,
        { ...(state as any).options, tightLists: false },
      );
      cell.forEach((p) => sub.render(p, cell, 0));
      cells.push((sub as any).out.trim().replace(/\|/g, "\\|"));
    });
    while (cells.length < ncols) cells.push("");
    return "| " + cells.join(" | ") + " |";
  };

  // Emit the whole table as ONE block: header, separator, then every body
  // row. A blank line anywhere inside would end the GFM table, so the old
  // write()/closeBlock()-per-section approach corrupted tables on reload.
  const sep = align.map((a) =>
    a === "center" ? ":---:" : a === "right" ? "---:" : "---",
  );
  const lines: string[] = [
    renderRow(headerRow),
    "| " + sep.join(" | ") + " |",
  ];
  node.forEach((row, _o, i) => {
    if (i === headerRowIdx) return;
    lines.push(renderRow(row));
  });

  state.write(lines.join("\n"));
  state.closeBlock(node);
}

/**
 * Backtick delimiter for an inline `code` mark, mirroring prosemirror-markdown's
 * `backticksFor`. `side` < 0 is the opening fence, > 0 the closing fence. The
 * fence is one backtick longer than the longest run of backticks in the text,
 * and a space is added on the side that faces the content when the fence is
 * longer than one backtick (CommonMark requires it so the delimiter does not
 * merge with the literal backticks).
 */
function codeFence(node: ProseNode | null | undefined, side: number): string {
  let len = 0;
  if (node && node.isText && node.text) {
    const m = /`+/g;
    let mm: RegExpExecArray | null;
    while ((mm = m.exec(node.text))) len = Math.max(len, mm[0].length);
  }
  let result = len > 0 && side > 0 ? " `" : "`";
  for (let i = 0; i < len; i++) result += "`";
  if (len > 0 && side < 0) result += " ";
  return result;
}

export function createMarkdownSerializer(schema: Schema): MarkdownSerializer {
  const serializer = new MarkdownSerializer(
    {
      blockquote(state, node) {
        state.wrapBlock("> ", null, node, () => state.renderContent(node));
      },
      codeBlock(state, node) {
        const language = String(node.attrs.language || "");
        const backticks = node.textContent.match(/`{3,}/gm);
        const fence = backticks
          ? backticks.sort().slice(-1)[0] + "`"
          : "```";
        state.write(
          fence + (language ? String(node.attrs.language) : "") + "\n",
        );
        state.text(node.textContent, false);
        state.write("\n");
        state.write(fence);
        state.closeBlock(node);
      },
      heading(state, node) {
        state.write(state.repeat("#", node.attrs.level) + " ");
        state.renderInline(node, false);
        state.closeBlock(node);
      },
      horizontalRule(state, node) {
        state.write("---");
        state.closeBlock(node);
      },
      list(state, node) {
        const kind = node.attrs.kind || "bullet";
        if (kind === "ordered") {
          const start = node.attrs.order ?? 1;
          const maxW = String(start + node.childCount - 1).length;
          const space = state.repeat(" ", maxW + 2);
          renderFlatList(state, node, space, (i) => {
            const nStr = String(start + i);
            return state.repeat(" ", maxW - nStr.length) + nStr + ". ";
          });
        } else if (kind === "task") {
          // Task lists: each direct block child is the content.
          // Prefix with [x] or [ ] based on the list node's checked attr.
          const checked = node.attrs.checked;
          const anyState = state as any;
          if (anyState.closed && anyState.closed.type === node.type)
            anyState.flushClose(3);
          else if (anyState.inTightList) anyState.flushClose(1);
          const prevTight = anyState.inTightList;
          anyState.inTightList = true;
          const prefix = `- [${checked ? "x" : " "}] `;
          node.forEach((child, _o, i) => {
            if (i) anyState.flushClose(1);
            if (child.type.name === "list") {
              // A nested list is a sub-list: indent it, but let it emit its
              // own "- [ ] " markers. Wrapping it in our prefix would double
              // the marker and collapse the nesting on reload.
              state.wrapBlock("  ", "  ", node, () =>
                state.render(child, node, i),
              );
            } else {
              // GFM task items need the list marker: "- [ ] text". A bare
              // "[ ] text" line is not a task list and won't parse back.
              state.wrapBlock("  ", prefix, node, () =>
                state.render(child, node, i),
              );
            }
          });
          anyState.inTightList = prevTight;
        } else {
          // bullet, toggle, and any other kind
          renderFlatList(state, node, "  ", () => "* ");
        }
      },
      paragraph(state, node, parent) {
        if (node.content.size === 0) {
          // Preserve an empty paragraph as an explicit `<br />` line whenever
          // it is not the sole block. This covers blank lines between blocks
          // AND a trailing empty block the user created with Enter at the end
          // of the document — the latter MUST produce a real body change so
          // the file registers as dirty. A document that is just one empty
          // paragraph still serializes to "" so an empty file round-trips.
          if (parent && parent.childCount > 1) {
            state.write("<br />");
            state.closeBlock(node);
            return;
          }
          state.closeBlock(node);
          return;
        }
        state.renderInline(node);
        state.closeBlock(node);
      },
      image(state, node) {
        const alt = node.attrs.alt || "";
        const src = String(node.attrs.src).replace(/[()]/g, "\\$&");
        const title = node.attrs.title
          ? ` "${String(node.attrs.title).replace(/"/g, '\\"')}"`
          : "";
        state.write(`![${alt}](${src}${title})`);
      },
      hardBreak(state, node, parent, index) {
        for (let i = index + 1; i < parent.childCount; i++)
          if (parent.child(i).type !== node.type) {
            state.write("\\\n");
            return;
          }
      },
      text(state, node) {
        if (node.text!.includes("{{")) state.write(node.text!);
        else state.text(node.text!, !(state as any).inAutolink);
      },
      alert(state, node) {
        const type = node.attrs.type || "note";
        // Legacy: no GitHub callout marker — just a plain blockquote.
        const callout = prefsStore.compatGithubAlerts;
        state.wrapBlock("> ", null, node, () => {
          node.forEach((child, _o, i) => {
            if (i === 0 && callout && child.type.name === "paragraph") {
              state.write(`[!${type.toUpperCase()}] `);
              state.renderInline(child, false);
              state.closeBlock(child);
            } else {
              state.render(child, node, i);
            }
          });
        });
      },
      video(state, node) {
        const a = node.attrs;
        let html = "<video";
        if (a.width) html += ` width="${a.width}"`;
        if (a.height) html += ` height="${a.height}"`;
        if (a.controls) html += " controls";
        if (a.loop) html += " loop";
        if (a.muted) html += " muted";
        if (a.autoplay) html += " autoplay";
        if (a.playsinline) html += " playsinline";
        if (a.poster) html += ` poster="${a.poster}"`;
        html += a.src ? ` src="${a.src}">` : ">";
        html += "</video>";
        state.write(html);
        state.closeBlock(node);
      },
      divCenter(state, node) {
        // Legacy renderers drop raw HTML, so the wrapper is dropped too and the
        // content saves as plain blocks.
        if (!prefsStore.compatRawHtml) {
          state.renderContent(node);
          state.closeBlock(node);
          return;
        }
        state.write('<div align="center">\n');
        state.renderContent(node);
        state.write("</div>");
        state.closeBlock(node);
      },
      details(state, node) {
        const title = String(node.attrs.title ?? "").trim();
        // Legacy: the Hugo Book shortcode instead of raw `<details>` HTML.
        if (!prefsStore.compatRawHtml) {
          const params = [
            title ? `title="${title.replace(/"/g, '\\"')}"` : "",
            node.attrs.open ? "open=true" : "",
          ]
            .filter(Boolean)
            .join(" ");
          state.write(params ? `{{% details ${params} %}}\n\n` : "{{% details %}}\n\n");
          state.renderContent(node);
          state.write("{{% /details %}}");
          state.closeBlock(node);
          return;
        }
        // The blank line after `<summary>` is load-bearing: without it
        // markdown-it keeps the whole block as one HTML block and the body
        // would not survive as separate paragraphs.
        const open = node.attrs.open ? " open" : "";
        state.write(`<details${open}>\n`);
        if (title) state.write(`<summary>${title}</summary>\n\n`);
        state.renderContent(node);
        state.write("</details>");
        state.closeBlock(node);
      },
      hugoRef(state, node) {
        state.write(
          `[${node.attrs.title}](<{{% ref path="${node.attrs.path}" %}}>)`,
        );
      },
      "image-block"(state, node) {
        const a = node.attrs;
        const parts = [Number.parseFloat(String(a.ratio)).toFixed(2)];
        if (a.w > 0 || a.h > 0)
          parts.push(`w=${Math.round(a.w)}`, `h=${Math.round(a.h)}`);
        state.write(
          `![${parts.join(";")}](${String(a.src).replace(/[()]/g, "\\$&")}${
            a.caption ? ` "${String(a.caption).replace(/"/g, '\\"')}"` : ""
          })`,
        );
        state.closeBlock(node);
      },
      mathInline(state, node) {
        state.write("$" + node.textContent + "$");
      },
      mathBlock(state, node) {
        state.write("$$\n");
        state.text(node.textContent, false);
        state.write("\n$$");
        state.closeBlock(node);
      },
      html(state, node) {
        state.write(node.attrs.value);
      },
      table: renderTable,
      tableRow() {},
      tableCell(state, node) {
        state.renderContent(node);
      },
      tableHeaderCell(state, node) {
        state.renderContent(node);
      },
    },
    {
      italic: { open: "*", close: "*", mixable: true, expelEnclosingWhitespace: true },
      bold: { open: "**", close: "**", mixable: true, expelEnclosingWhitespace: true },
      link: {
        open(state, mark, parent, index) {
          const isPlain =
            !mark.attrs.title &&
            /^\w+:/.test(mark.attrs.href) &&
            parent.child(index).isText &&
            parent.child(index).text === mark.attrs.href &&
            index === parent.childCount - 1;
          (state as any).inAutolink = isPlain;
          return isPlain ? "<" : "[";
        },
        close(state, mark) {
          const inAutolink = (state as any).inAutolink;
          (state as any).inAutolink = undefined;
          return inAutolink
            ? ">"
            : "](" +
                String(mark.attrs.href).replace(/[()"]/g, "\\$&") +
                (mark.attrs.title
                  ? ` "${String(mark.attrs.title).replace(/"/g, '\\"')}"`
                  : "") +
                ")";
        },
        mixable: true,
      },
      code: {
        open(_state, _mark, parent, index) {
          return codeFence(parent.child(index), -1);
        },
        close(_state, _mark, parent, index) {
          return codeFence(parent.child(index - 1), 1);
        },
        escape: false,
      },
      strike: { open: "~~", close: "~~", mixable: true, expelEnclosingWhitespace: true },
    },
    {
      tightLists: false,
      hardBreakNodeName: "hardBreak",
    } as any,
  );
  return serializer;
}

export function createMarkdownBridge(schema: Schema): ParseState {
  const parser = createMarkdownParser(schema);
  const serializer = createMarkdownSerializer(schema);
  return {
    schema,
    parse(text) {
      return fixUpDoc(schema, parser.parse(text));
    },
    serialize(doc) {
      return serializer.serialize(doc);
    },
  };
}

/** Serialize the given editor's current doc to normalized Markdown. */
export function getMarkdown(editor: EditorInstance): string {
  const view = editor.view;
  return createMarkdownBridge(view.state.schema)
    .serialize(view.state.doc)
    .replace(/\r\n/g, "\n")
    .replace(/\n+$/, "\n");
}
