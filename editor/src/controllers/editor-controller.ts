/**
 * EditorController — Stimulus controller managing ProseKit editor lifecycle and state.
 *
 * Editor creation is delegated to config/editor-config.ts.
 * Conflict resolution is delegated to features/conflict-resolver.ts.
 * This class owns: path context, editor state, content loading, source mode.
 */

import { Controller } from "@hotwired/stimulus";
import type { EditorInstance } from "@/config/editor-config";
import { createEditor, type EditorHost } from "@/config/editor-config";
import { getMarkdown } from "@/config/editor-markdown";
import { createMarkdownBridge } from "@/config/editor-markdown";
import { TextSelection } from "prosemirror-state";
import { EditorState } from "prosemirror-state";
import { initEditorMutationService } from "@/services/editor-mutation-service";
import { initLinkHandler } from "@/features/link-handler";
import { appEvents, AppEvent } from "@/stores/app-events";
import { pagesStore } from "@/stores/page-store";
import { pendingOpsStore } from "@/stores/pending-ops-store";
import { PendingOps, PendingOpType } from "@/entities/PendingOps";
import { showSourceMode, hideSourceMode } from "@/features/editor-source";
import renderSourceEditor from "@/eta/views/controller/source-editor";
import { getProvider } from "@/stores/provider-store";
import { stripFrontmatter } from "@/utils/frontmatter";
import { merge3 } from "@/utils/merge3";
import { imageService } from "@/services/image-service";
import {
  resolveConflict,
  executeConflictDecision,
  applyNoConflict,
} from "@/features/conflict-resolver";
import {
  findDocMatches,
  pickDocMatch,
  findHeadingRange,
} from "@/features/search/doc-search";
import { centerSpan, scrollContainer } from "@/utils/scroll";
import { clearFlash, flashRange } from "@/plugins/search-highlight";
import type { MentionView } from "@/features/mention";
import { applySpellcheck } from "@/plugins/spellcheck";
import { editorHub, type PaneId } from "@/stores/pane-hub";

export interface OutlineItem {
  level: number;
  text: string;
  pos: number;
}

/**
 * Trailing-newline-insensitive body comparison.
 *
 * The markdown serializer emits no trailing newline, while on-disk bodies and
 * the merge output retain whichever trailing newline the file had. Comparing
 * raw bytes would therefore treat a canonical file as "unformatted".
 */
function sameBody(a: string, b: string): boolean {
  return a.replace(/\n+$/, "") === b.replace(/\n+$/, "");
}

export class EditorController extends Controller {
  static targets = ["inb4doc", "source", "loadLogo"];

  declare readonly inb4docTarget: HTMLElement;
  declare readonly sourceTarget: HTMLElement;
  declare readonly loadLogoTarget: HTMLElement;

  private editor: EditorInstance | null = null;
  private host: EditorHost | null = null;
  private editorStates = new Map<string, any>();
  private editorContents = new Map<string, string>();
  private lastSetContent = new Map<string, string>();
  private mentionView: MentionView | null = null;
  private currentPath: string = "";
  private paneId: PaneId = "a";
  private sourceMode: boolean = false;
  private sourceEntryContent: string = "";
  private unsubs: (() => void)[] = [];

  // ── Accessors ──

  getEditor(): EditorInstance | null {
    return this.editor;
  }
  getMentionView(): MentionView | null {
    return this.mentionView;
  }
  getPaneId(): PaneId {
    return this.paneId;
  }
  /** Path of the document shown in this pane. */
  getCurrentPath(): string {
    return this.currentPath;
  }
  isSourceMode(): boolean {
    return this.sourceMode;
  }

  invalidateState(path: string): void {
    this.editorStates.delete(path);
    this.editorContents.delete(path);
  }

  currentPathDir(): string {
    return this.currentPath.includes("/")
      ? this.currentPath.substring(0, this.currentPath.lastIndexOf("/"))
      : "";
  }

  // ── Path context ──

  setCurrentPath(path: string): void {
    const prev = this.currentPath;
    if (prev && prev !== path && this.editor) {
      const view = this.editor.view;
      this.editorStates.set(prev, view.state);
      this.editorContents.set(prev, this.serializeDoc(view));
    }
    this.currentPath = path;
    if (this.host) this.host.currentPath = path;
    const dir = this.currentPathDir();
    imageService.setCurrentDocDir(dir);
    getProvider()
      .listImages?.(dir, false)
      .catch(() => {});
  }

  // ── Skeleton ──

  showSkeleton(): void {
    const el = this.element.querySelector(".editor-skeleton");
    el?.classList.remove("is-hidden");
    this.inb4docTarget.style.visibility = "hidden";
  }

  hideSkeleton(): void {
    const el = this.element.querySelector(".editor-skeleton");
    el?.classList.add("is-hidden");
    this.loadLogoTarget.classList.add("is-hidden");
    this.inb4docTarget.style.visibility = "";
  }

  // ── Editor lifecycle ──

  async ensureEditor(content: string): Promise<void> {
    content ??= "";
    if (this.editor) {
      this.updateEditorContent(content);
      return;
    }

    const editorEl = this.inb4docTarget;
    const host: EditorHost = {
      currentPathDir: () => this.currentPathDir(),
      currentPath: this.currentPath,
      paneId: this.paneId,
      stateCache: {
        getLastSet: (p: string) => this.lastSetContent.get(p),
        setLastSet: (p: string, c: string) => {
          this.lastSetContent.set(p, c);
        },
      },
      onMentionView: (mv) => {
        this.mentionView = mv;
      },
    };
    this.host = host;
    this.lastSetContent.delete(this.currentPath);
    this.editor = await createEditor(editorEl, content, host);
    this.lastSetContent.set(
      this.currentPath,
      this.serializeDoc(this.editor.view)
    );
    appEvents.emit(AppEvent.OutlineChanged);
    applySpellcheck(this.editor.view);
    this.scrollEditorToTop();
  }

  /**
   * Focus the empty title heading of a freshly created page (File ▸ New /
   * "+ New") so typing starts immediately. The heading already renames the
   * file on input (features/auto-name); this only places the caret.
   */
  focusFirstHeading(): void {
    const view = this.editor?.view;
    if (!view) return;
    const first = view.state.doc.firstChild;
    if (!first || first.type.name !== "heading" || first.content.size > 0) {
      return;
    }
    view.focus();
    view.dispatch(
      view.state.tr
        .setSelection(TextSelection.near(view.state.doc.resolve(0), 1))
        .scrollIntoView(),
    );
  }

  // ── Content loading ──

  async fetchContent(
    path: string,
    onMetaUpdate?: (data: any) => void
  ): Promise<string | null> {
    try {
      const provider = getProvider();
      const raw = await provider?.readFile(path);
      if (raw === null) {
        const cached = pagesStore.get(path);
        const cachedBody = cached?.bodyState.body ?? cached?.bodyState.baseline;
        if (cachedBody !== undefined) {
          const fm = cached!.getFrontmatter();
          if (fm) onMetaUpdate?.(fm);
          return cachedBody;
        }
        const ops = pendingOpsStore.load();
        const createOp = ops.find(
          (o) => o.type === PendingOpType.Create && o.path === path
        ) as { content?: string } | undefined;
        if (createOp?.content) {
          const { frontmatter, body } = stripFrontmatter(createOp.content);
          const page = pagesStore.getOrCreate(path);
          if (frontmatter) {
            const { Frontmatter } = await import("@/entities/Frontmatter");
            page.frontmatter = Frontmatter.fromMeta(frontmatter);
            onMetaUpdate?.(page.getFrontmatter());
          }
          page.bodyState.cacheBody(body);
          page.setBaseline(body);
          return body;
        }
        return null;
      }

      const { frontmatter, body } = stripFrontmatter(raw);
      const serverTime = await provider?.getServerTime(path);
      const page = pagesStore.get(path);
      const savedOps = pendingOpsStore.load();
      const localPendingOps = new PendingOps(savedOps);
      const decision = resolveConflict(
        page,
        body,
        frontmatter,
        serverTime,
        localPendingOps
      );

      if (!decision) {
        return applyNoConflict(
          path,
          body,
          frontmatter,
          serverTime,
          onMetaUpdate,
          localPendingOps
        );
      }

      executeConflictDecision(
        decision,
        path,
        raw,
        serverTime,
        {
          currentPath: this.currentPath,
          ensureEditor: (c) => this.ensureEditor(c),
          onMetaUpdate,
        },
        localPendingOps
      );

      this.editorStates.delete(path);
      this.editorContents.delete(path);
      if (frontmatter) onMetaUpdate?.(frontmatter);

      const editOp = localPendingOps.findEdit(path);
      if (editOp && editOp.patch) {
        return editOp.patch;
      }
      return body;
    } catch {
      return null;
    }
  }

  async loadContent(
    path: string,
    onMetaUpdate?: (data: any) => void
  ): Promise<void> {
    const content = await this.fetchContent(path, onMetaUpdate);
    return this.ensureEditor(content ?? "");
  }

  // ── Source mode ──

  toggleSourceMode(): boolean {
    if (!this.editor) return this.sourceMode;

    if (this.sourceMode) {
      hideSourceMode(this.sourceTarget, this.inb4docTarget);
      this.sourceMode = false;
    } else {
      showSourceMode(this.sourceTarget, this.inb4docTarget, () =>
        getMarkdown(this.editor!)
      );
      const ta = this.sourceTarget.querySelector(
        "textarea"
      ) as HTMLTextAreaElement;
      this.sourceEntryContent = ta ? ta.value : "";
      this.sourceMode = true;
    }
    return this.sourceMode;
  }

  async applySourceContent(): Promise<void> {
    if (!this.editor) return;

    const textarea = this.sourceTarget.querySelector(
      "textarea"
    ) as HTMLTextAreaElement;
    if (!textarea) return;

    const md = textarea.value;
    this.exitSourceMode();

    this.lastSetContent.delete(this.currentPath);
    this.setEditorContent(md);
    appEvents.emit(AppEvent.SourceApplyRequested, {
      path: this.currentPath,
      content: md,
    });
  }

  async cancelSourceContent(): Promise<void> {
    if (!this.editor) return;
    // The textarea holds a copy; nothing was applied to the document yet. Leave
    // source mode and keep the model (and any pending ops) untouched.
    this.exitSourceMode();
    this.sourceEntryContent = "";
  }

  /**
   * Leave source mode (no-op when not in it). Hiding the textarea is a view
   * concern only — the document model was never touched by Cancel, and Apply
   * applies explicitly.
   */
  exitSourceMode(): void {
    if (!this.sourceMode) return;
    hideSourceMode(this.sourceTarget, this.inb4docTarget);
    this.sourceMode = false;
    appEvents.emit(AppEvent.SourceModeChanged, { source: false });
  }

  // ── Content access ──

  getCurrentContent(): string {
    if (this.sourceMode) {
      const ta = this.sourceTarget.querySelector(
        "textarea"
      ) as HTMLTextAreaElement;
      if (ta && ta.value !== this.sourceEntryContent) {
        return ta.value.replace(/\r\n/g, "\n").replace(/\n+$/, "\n");
      }
    }
    if (!this.editor) return "";
    return this.serializeDoc(this.editor.view);
  }

  /**
   * True when the file currently in the editor still has unformatted regions,
   * i.e. a normal (merge-preserving) save would leave raw formatting behind.
   * This stays true while the user edits untouched sections — the affordance
   * is gated on "the file could be tidied", not on "no pending edits". Used to
   * drive the File → Format document item. Never queues an op (read-only probe).
   */
  isFormattable(): boolean {
    if (!this.editor || this.sourceMode) return false;
    const path = this.currentPath;
    const baseline = pagesStore.get(path)?.bodyState.baseline;
    if (baseline === undefined) return false;

    // A whole-file format already requested? Then there is nothing left to do.
    const editOp = pendingOpsStore.load().find(
      (o) => o.type === PendingOpType.Edit && o.path === path
    ) as { fullFormat?: boolean } | undefined;
    if (editOp?.fullFormat) return false;

    const c0 = this.canonicalize(baseline);
    // The raw on-disk body is already canonical: nothing to tidy. Compare
    // ignoring trailing newlines — the serializer never emits one, while an
    // on-disk body (and the merge output) keeps the file's original newline,
    // so a raw byte comparison would report every loaded file as formattable.
    if (sameBody(baseline, c0)) return false;
    // Otherwise a normal (merge-preserving) save keeps the raw formatting of
    // untouched regions; the file is formattable iff that merged body still
    // differs from the fully canonical serialization.
    const canonical = this.getCurrentContent();
    return !sameBody(merge3(baseline, c0, canonical).merged, canonical);
  }

  /**
   * Canonical Markdown for arbitrary body text (parse + serialize) using the
   * editor's schema. Used as the 3-way-merge ancestor (C0) so per-section
   * saves can preserve the raw on-disk formatting of untouched blocks.
   */
  canonicalize(md: string): string {
    if (!this.editor) return md;
    const bridge = createMarkdownBridge(this.editor.schema);
    return bridge
      .serialize(bridge.parse(md))
      .replace(/\r\n/g, "\n")
      .replace(/\n+$/, "\n");
  }

  private serializeDoc(view: any): string {
    return this.serializeState(view.state);
  }

  private serializeState(state: EditorState): string {
    const bridge = createMarkdownBridge(state.schema);
    return bridge.serialize(state.doc)
      .replace(/\r\n/g, "\n")
      .replace(/\n+$/, "\n");
  }

  /**
   * Jump to the first match of `query` in the current document, preferring the
   * clicked search-result block when `blockText` is given.
   */
  scrollToText(
    query: string,
    matchIndex?: number,
    blockText?: string,
    headingPath?: string[],
  ): void {
    const matches = this.editor
      ? findDocMatches(this.editor.view.state.doc, query)
      : [];
    const match = pickDocMatch(matches, { matchIndex, blockText, headingPath });
    if (match) this.revealInDoc(match.from, match.to);
  }

  /**
   * Jump to a heading by its level + text. `fallbackPos` is a stored doc
   * position used only when the heading can no longer be found.
   */
  scrollToHeading(text: string, level: number, fallbackPos?: number): void {
    if (!this.editor) return;

    const doc = this.editor.view.state.doc;
    const heading = findHeadingRange(doc, text, level);
    if (heading) {
      this.revealInDoc(heading.from, heading.to);
      return;
    }
    if (fallbackPos == null) return;
    const pos = Math.max(1, Math.min(fallbackPos + 1, doc.content.size));
    this.revealInDoc(pos, pos);
  }

  /** Select a document range, center it, and flash it. */
  private revealInDoc(from: number, to: number): void {
    if (!this.editor) return;
    const editor = this.editor;

    (editor.view.dom as HTMLElement).focus({ preventScroll: true });

    // Let the (possibly just-loaded) doc mount before measuring coordinates.
    requestAnimationFrame(() => {
      if (!this.editor || this.sourceMode) return;
      const view = this.editor.view;
      const state = view.state;
      const size = state.doc.content.size;
      const start = Math.max(0, Math.min(from, size));
      const end = Math.max(start, Math.min(to, size));

      const tr = state.tr;
      if (end > start) {
        tr.setSelection(TextSelection.create(state.doc, start, end));
      } else {
        tr.setSelection(TextSelection.near(state.doc.resolve(start)));
      }
      tr.scrollIntoView();
      view.dispatch(tr);

      const coords = view.coordsAtPos(start);
      if (coords && (coords.top !== 0 || coords.bottom !== 0)) {
        centerSpan(coords);
      }

      flashRange(view, start, end);
      window.setTimeout(() => {
        if (this.editor) clearFlash(this.editor.view);
      }, 1600);
    });
  }

  getOutline(): OutlineItem[] {
    if (!this.editor || this.sourceMode) return [];
    return this.editor.action(({ view }) => {
      const items: OutlineItem[] = [];
      view.state.doc.descendants((node, pos) => {
        if (node.type.name === "heading") {
          const text = node.textContent.trim();
          if (text) items.push({ level: node.attrs.level as number, text, pos });
        }
      });
      return items;
    });
  }

  // ── Lifecycle ──

  connect() {
    this.paneId = (this.element as HTMLElement).dataset.pane === "b" ? "b" : "a";
    if (!this.element.querySelector("#source-editor")) {
      this.element.insertAdjacentHTML("beforeend", renderSourceEditor({}));
    }
    editorHub.register(this.paneId, this);
    this.element.addEventListener("focusin", this.onFocusIn);
    this.element.addEventListener("pointerdown", this.onFocusIn, true);
    this.unsubs.push(
      // A same-path edit made in the other pane lands here too.
      appEvents.on(AppEvent.EditorChanged, ({ path, md, pane }) =>
        this.onPeerChange(path, md, pane)
      ),
      appEvents.on(AppEvent.ScrollToText, (hit) => {
        if (!editorHub.isFocused(this)) return;
        this.scrollToText(hit.query, hit.matchIndex, hit.blockText, hit.headingPath);
      })
    );
    // App-wide command listeners are registered once (by the primary pane) and
    // act on whichever pane is focused — one subscription per pane would run
    // every toolbar command twice.
    if (this.paneId === "a") {
      this.unsubs.push(
        initEditorMutationService(() => editorHub.focused()?.getEditor() ?? null),
        initLinkHandler(
          () => editorHub.focused()?.getEditor()?.action(({ view }) => view) ?? null
        ),
        // Spellcheck is a view attribute, so it applies to every pane.
        appEvents.on(AppEvent.SpellcheckChanged, () =>
          editorHub.all().forEach((p) => applySpellcheck(p.getEditor()?.view ?? null))
        )
      );
    }
  }

  disconnect() {
    this.element.removeEventListener("focusin", this.onFocusIn);
    this.element.removeEventListener("pointerdown", this.onFocusIn, true);
    this.unsubs.forEach((u) => u());
    this.unsubs = [];
    editorHub.unregister(this.paneId, this);
    this.destroy();
  }

  private onFocusIn = (): void => {
    editorHub.focus(this.paneId);
  };

  /**
   * The same document can be open in both panes. The pane that was typed in
   * owns the change; this one adopts it. The dirty plugin is primed with the
   * adopted doc's own serialization first, so applying it is not mistaken for
   * a local edit (which would echo back and ping-pong between the panes).
   */
  private peerFrame = 0;
  private peerPending: { path: string; md: string } | null = null;

  private onPeerChange(path: string, md: string, origin?: string): void {
    if (!this.editor || origin === this.paneId || origin === undefined) return;
    if (path !== this.currentPath || this.sourceMode) return;
    // Typing fires this per keystroke; adopt only the newest text per frame.
    this.peerPending = { path, md };
    if (this.peerFrame) return;
    this.peerFrame = requestAnimationFrame(() => {
      this.peerFrame = 0;
      const next = this.peerPending;
      this.peerPending = null;
      if (next && next.path === this.currentPath) this.adoptPeerContent(next.md);
    });
  }

  private adoptPeerContent(md: string): void {
    if (!this.editor || this.sourceMode) return;
    const path = this.currentPath;
    const view = this.editor.view;
    if (this.serializeDoc(view) === md) return;
    const doc = createMarkdownBridge(view.state.schema).parse(md);
    const next = EditorState.create({
      schema: view.state.schema,
      doc,
      plugins: view.state.plugins,
    });
    this.lastSetContent.set(path, this.serializeState(next));
    const tr = view.state.tr
      .replaceWith(0, view.state.doc.content.size, doc.content)
      .setMeta("addToHistory", false);
    const pos = Math.min(view.state.selection.from, tr.doc.content.size);
    view.dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(pos))));
    appEvents.emit(AppEvent.OutlineChanged);
  }

  destroy(): void {
    const editor = this.editor;
    this.editor = null;
    this.host = null;
    this.mentionView = null;
    this.editorStates.clear();
    this.editorContents.clear();
    this.lastSetContent.clear();
    if (editor) {
      editor.destroy();
      this.inb4docTarget.replaceChildren();
    }
  }

  // ── Private ──

  // Reset the editor's scroll containers to the top when a document is opened
  // or navigated to, so navigation/app-open lands on the document start rather
  // than carrying over the previous page's scroll position.
  private scrollEditorToTop(): void {
    const view = this.editor?.view;
    const targets = new Set<HTMLElement>();
    const layout = scrollContainer();
    if (layout) targets.add(layout);
    let el: HTMLElement | null = (view?.dom as HTMLElement) ?? null;
    while (el && el !== document.body) {
      if (el.scrollHeight > el.clientHeight + 1) targets.add(el);
      el = el.parentElement;
    }
    for (const t of targets) {
      t.scrollTop = 0;
      t.scrollLeft = 0;
    }
  }

  private updateEditorContent(content: string): void {
    if (!this.editor) return;

    const cached = this.editorStates.get(this.currentPath);
    const cachedContent = this.editorContents.get(this.currentPath);
    if (cached && cachedContent !== undefined && cachedContent === content) {
      // Restoring a cached doc must not read as a format change: prime the
      // dirty plugin with the CANONICAL serialization of the restored doc,
      // not the raw persisted body. A non-canonical file would otherwise diff
      // (serialize(doc) !== raw body) on this update and re-queue itself as a
      // whole-file "formatted" Edit op (same priming as ensureEditor below).
      this.lastSetContent.set(this.currentPath, this.serializeState(cached));
      this.editor.action(({ view }) => {
        view.updateState(cached);
      });
    } else {
      this.lastSetContent.delete(this.currentPath);
      this.editor.action(({ view }) => {
        const bridge = createMarkdownBridge(view.state.schema);
        const doc = bridge.parse(content);
        const newState = EditorState.create({
          schema: view.state.schema,
          doc,
          plugins: view.state.plugins,
        });
        view.updateState(newState);
        this.editorStates.set(this.currentPath, newState);
        this.editorContents.set(this.currentPath, content);
      });
      this.scrollEditorToTop();
    }
    appEvents.emit(AppEvent.OutlineChanged);
  }

  private setEditorContent(content: string): void {
    if (!this.editor) return;
    this.editor.action(({ view }) => {
      const bridge = createMarkdownBridge(view.state.schema);
      const doc = bridge.parse(content);
      const newState = EditorState.create({
        schema: view.state.schema,
        doc,
        plugins: view.state.plugins,
      });
      view.updateState(newState);
    });
    appEvents.emit(AppEvent.OutlineChanged);
  }
}

export default EditorController;
