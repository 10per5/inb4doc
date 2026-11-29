/**
 * ViewService — manages view switching and disk usage view.
 *
 * ViewManager was inlined here since it was only used as an implementation
 * detail of this controller. The view type and switching logic live together.
 */

import { stripFrontmatter } from "@/utils/frontmatter";
import type NoFileController from "@/controllers/no-file-controller";
import type DirIndexEmptyController from "@/controllers/dir-index-empty-controller";
import type DiskUsageController from "@/controllers/disk-usage-controller";
import type { DiskUsageData } from "@/controllers/disk-usage-controller";
import type ImageManagerController from "@/controllers/image-manager-controller";
import type ChangesController from "@/controllers/changes-controller";
import { registerEditorView } from "@/utils/editor-view";
import { pagesStore } from "@/stores/page-store";
import { getProvider, getProviderDisplayInfo } from "@/stores/provider-store";
import { treeStore } from "@/stores/tree-store";
import { getSuggestions } from "@/utils/tree";
import { getRecents } from "@/utils/recent-files";
import { appEvents, AppEvent } from "@/stores/app-events";
import { isMobileDock } from "@/utils/mobile";
import { LayoutService } from "@/services/layout-service";
import type { EditorController } from "@/controllers/editor-controller";
import * as focusHandler from "@/services/focus-handler-service";
import { editorHub } from "@/stores/pane-hub";

export type ViewType =
  | "editor"
  | "disk-usage"
  | "no-file"
  | "dir-index-empty"
  | "navigation"
  | "meta"
  | "prefs"
  | "about"
  | "images"
  | "changes";

type ViewHandlers = {
  activate: () => void;
  deactivate: () => void;
  focus?: () => void;
};

/**
 * What one editor pane is showing. Every pane has its own current view (the
 * document, or one of the in-pane states: no file, empty folder, disk usage) and
 * its own handlers, because the elements they toggle live inside that pane.
 */
interface PaneViewState {
  editor: EditorController;
  current: ViewType;
  views: Map<ViewType, ViewHandlers>;
  noFileLastPath: string;
  dirIndexEmptyPath: string;
}

export class ViewService {
  private states = new Map<string, PaneViewState>();
  // While a pane is being set up its closures must bind to that pane, not to
  // whichever one happens to be focused.
  private setupTarget: PaneViewState | null = null;
  private fallback: PaneViewState;
  private sessionStarted: number;
  private unsubs: (() => void)[] = [];

  /** The state of the pane that is focused (the one navigation targets). */
  private get st(): PaneViewState {
    return (
      this.setupTarget ??
      this.states.get(editorHub.focusedPane()) ??
      this.fallback
    );
  }
  private get current(): ViewType { return this.st.current; }
  private set current(v: ViewType) { this.st.current = v; }
  private get views(): Map<ViewType, ViewHandlers> { return this.st.views; }
  private get editor(): EditorController { return this.st.editor; }
  private get noFileLastPath(): string { return this.st.noFileLastPath; }
  private set noFileLastPath(v: string) { this.st.noFileLastPath = v; }
  private get dirIndexEmptyPath(): string { return this.st.dirIndexEmptyPath; }
  private set dirIndexEmptyPath(v: string) { this.st.dirIndexEmptyPath = v; }

  constructor(editor: EditorController, sessionStarted: number = 0) {
    this.fallback = this.newState(editor);
    this.sessionStarted = sessionStarted;
    this.unsubs.push(
      appEvents.on(AppEvent.PanesChanged, () => this.syncPanes()),
      appEvents.on(AppEvent.DirIndexEmpty, ({ path }) => {
        this.dirIndexEmptyPath = path;
        this.switchTo("dir-index-empty");
      }),
      appEvents.on(AppEvent.TreeChanged, () => {
        if (this.current === "disk-usage") this.showDiskUsage();
      }),
      appEvents.on(AppEvent.Navigate, () => {
        // Selecting a file while a full-screen view (navigation / meta) is the
        // center view lands back in the editor. Marked as a document switch so
        // the shell replaces this history entry rather than popping it.
        if (this.current === "navigation" || this.current === "meta") {
          this.switchTo("editor", "document");
        }
      }),
      appEvents.on(AppEvent.LayoutChanged, () => {
        if (isMobileDock()) return;
        // The meta panel is only a center-screen fullview on mobile (reached
        // via the Files ▸ menu). On tablet it is a left-bar panel and on
        // desktop the aside column — so drop any leftover center meta view.
        if (this.current === "meta") this.switchTo("editor");
      })
    );
  }

  switchTo(type: ViewType, reason?: "document"): void {
    if (type === this.current) return;
    if (type === "meta") this.ensureMetaScreenView();
    if (type === "navigation") {
      this.ensureNavigationScreenView();
      // The navigation screen is the nav tree as the center view — collapse the
      // left nav panel so the tree isn't shown twice. setLeftPanel(false)
      // no-ops when it's already off (mobile drawer is independent of this state).
      LayoutService.getInstance().setLeftPanel(false);
    }
    this.views.get(this.current)?.deactivate();
    this.current = type;
    this.views.get(type)?.activate();
    appEvents.emit(AppEvent.ViewChanged, { view: type, ...(reason ? { reason } : {}) });
  }

  setNoFileLastPath(path: string): void {
    this.noFileLastPath = path;
  }

  getCurrent(): ViewType {
    return this.current;
  }

  focusCurrent(): void {
    this.views.get(this.current)?.focus?.();
  }

  /** Expose register for editor-view.ts registration. */
  get register(): (type: ViewType, handlers: ViewHandlers) => void {
    return (type, handlers) => this.views.set(type, handlers);
  }

  private newState(editor: EditorController): PaneViewState {
    return {
      editor,
      current: "editor",
      views: new Map(),
      noFileLastPath: "",
      dirIndexEmptyPath: "",
    };
  }

  /** Build one pane's in-pane views, binding every closure to that pane. */
  private initPane(editor: EditorController, primary: boolean): void {
    const state = primary ? this.fallback : this.newState(editor);
    state.editor = editor;
    this.states.set(editor.getPaneId(), state);
    this.setupTarget = state;
    try {
      registerEditorView(this.register, {
        sourceMode: () => editor.isSourceMode(),
        inb4docEl: editor.inb4docTarget,
        sourceEl: editor.sourceTarget,
        editorArea: editor.element as HTMLElement,
      });
      this.setupDiskUsageView();
      this.setupNoFileView();
      this.setupDirIndexEmptyView();
      // Fullview screens are a phone feature; split view never coexists with it.
      if (primary && isMobileDock()) this.setupMobileViews();
    } finally {
      this.setupTarget = null;
    }
  }

  /** Pane B appeared or went away: give it views, or drop its state. */
  private syncPanes(): void {
    for (const pane of editorHub.all()) {
      if (!this.states.has(pane.getPaneId())) this.initPane(pane, false);
    }
    for (const id of [...this.states.keys()]) {
      if (id !== "a" && !editorHub.get(id as "a" | "b")) this.states.delete(id);
    }
  }

  initialize(): void {
    const primary = editorHub.get("a") ?? this.fallback.editor;
    this.initPane(primary, true);

    focusHandler.setDefaultFocus(() => this.focusCurrent());
  }

  destroy(): void {
    this.unsubs.forEach((unsub) => unsub());
    this.unsubs = [];
  }

  private setupNoFileView(): void {
    const editorArea = this.editor.element as HTMLElement;
    const inb4docEl = this.editor.inb4docTarget;
    const sourceEl = this.editor.sourceTarget;
    const noFileEl = document.createElement("div");
    noFileEl.dataset.controller = "no-file";
    noFileEl.className = "no-file-view";
    noFileEl.style.display = "none";
    editorArea.appendChild(noFileEl);

    this.views.set("no-file", {
      activate: () => {
        this.editor.hideSkeleton();
        inb4docEl.style.display = "none";
        sourceEl.style.display = "none";
        const tree = treeStore.getTree();
        const isEmpty = treeStore.isEmpty();
        const recents = getRecents();
        const suggestions = getSuggestions(tree, this.noFileLastPath);
        noFileEl.style.display = "";
        const ctrl =
          this.editor.application.getControllerForElementAndIdentifier(
            noFileEl,
            "no-file"
          ) as NoFileController | null;
        ctrl?.load({ isEmpty, recents, suggestions });
      },
      deactivate: () => {
        noFileEl.style.display = "none";
      },
    });
  }

  private setupDiskUsageView(): void {
    const editorArea = this.editor.element as HTMLElement;
    const inb4docEl = this.editor.inb4docTarget;
    const sourceEl = this.editor.sourceTarget;
    const diskUsageEl = document.createElement("div");
    diskUsageEl.dataset.controller = "disk-usage";
    diskUsageEl.style.display = "none";
    editorArea.appendChild(diskUsageEl);

    this.views.set("disk-usage", {
      activate: () => {
        inb4docEl.style.display = "none";
        sourceEl.style.display = "none";
        diskUsageEl.style.display = "";
        this.showDiskUsage();
      },
      deactivate: () => {
        diskUsageEl.style.display = "none";
      },
    });
  }

  private setupDirIndexEmptyView(): void {
    const editorArea = this.editor.element as HTMLElement;
    const inb4docEl = this.editor.inb4docTarget;
    const sourceEl = this.editor.sourceTarget;
    const dirIndexEmptyEl = document.createElement("div");
    dirIndexEmptyEl.dataset.controller = "dir-index-empty";
    dirIndexEmptyEl.style.display = "none";
    editorArea.appendChild(dirIndexEmptyEl);

    this.views.set("dir-index-empty", {
      activate: () => {
        this.editor.hideSkeleton();
        inb4docEl.style.display = "none";
        sourceEl.style.display = "none";
        dirIndexEmptyEl.style.display = "";
        const ctrl =
          this.editor.application.getControllerForElementAndIdentifier(
            dirIndexEmptyEl,
            "dir-index-empty"
          ) as DirIndexEmptyController | null;
        ctrl?.load({ path: this.dirIndexEmptyPath });
      },
      deactivate: () => {
        dirIndexEmptyEl.style.display = "none";
      },
    });
  }

  private setupMobileViews(): void {
    const editorArea = this.editor.element as HTMLElement;
    const inb4docEl = this.editor.inb4docTarget;
    const sourceEl = this.editor.sourceTarget;

    // `navigation` — fullview that reuses the sidebar as its content. The
    // sidebar instance inside it is self-sourcing (subscribes to SidebarReload
    // etc.), so it needs no data wiring here.
    const navigationEl = document.createElement("div");
    navigationEl.dataset.controller = "navigation";
    navigationEl.className = "fullview-view navigation-view";
    navigationEl.style.display = "none";
    editorArea.appendChild(navigationEl);

    // `prefs` — preferences as a fullview screen (desktop keeps the dialog).
    // On a phone the tabbed desktop dialog becomes a menu that pushes one
    // section per screen, so nothing extra is wired here.
    const prefsEl = document.createElement("div");
    prefsEl.dataset.controller = "prefs";
    prefsEl.className = "fullview-view";
    prefsEl.style.display = "none";
    editorArea.appendChild(prefsEl);

    // `about` — project info links as a fullview screen (desktop keeps the
    // dialog), reached from the meta panel and the more screen.
    const aboutEl = document.createElement("div");
    aboutEl.dataset.controller = "about";
    aboutEl.className = "fullview-view";
    aboutEl.style.display = "none";
    editorArea.appendChild(aboutEl);

    // `images` — image manager as a fullview screen (desktop keeps the dialog).
    // Data loads on activation (like disk-usage), after the provider is ready.
    const imagesEl = document.createElement("div");
    imagesEl.dataset.controller = "image-manager";
    imagesEl.className = "fullview-view";
    imagesEl.style.display = "none";
    editorArea.appendChild(imagesEl);

    // `changes` — pending changes as a fullview screen (desktop keeps the
    // dialog). The shell builds the item list + action closures into
    // changes-screen-store before switching here; load() renders from it.
    const changesEl = document.createElement("div");
    changesEl.dataset.controller = "changes";
    changesEl.className = "fullview-view";
    changesEl.style.display = "none";
    editorArea.appendChild(changesEl);

    const fullview = (el: HTMLElement): ViewHandlers => ({
      activate: () => {
        inb4docEl.style.display = "none";
        sourceEl.style.display = "none";
        el.style.display = "";
      },
      deactivate: () => {
        el.style.display = "none";
      },
    });

    this.views.set("navigation", fullview(navigationEl));
    this.views.set("prefs", fullview(prefsEl));
    this.views.set("about", fullview(aboutEl));
    this.views.set("images", {
      activate: () => {
        inb4docEl.style.display = "none";
        sourceEl.style.display = "none";
        imagesEl.style.display = "";
        const ctrl =
          this.editor.application.getControllerForElementAndIdentifier(
            imagesEl,
            "image-manager"
          ) as ImageManagerController | null;
        void ctrl?.load();
      },
      deactivate: () => {
        imagesEl.style.display = "none";
      },
    });
    this.views.set("changes", {
      activate: () => {
        inb4docEl.style.display = "none";
        sourceEl.style.display = "none";
        changesEl.style.display = "";
        const ctrl =
          this.editor.application.getControllerForElementAndIdentifier(
            changesEl,
            "changes"
          ) as ChangesController | null;
        ctrl?.load();
      },
      deactivate: () => {
        changesEl.style.display = "none";
      },
    });
  }

  /**
   * The meta panel as a center screen. Created lazily: needed on mobile (the
   * Files ▸ Meta panel) and on tablet (the View-menu Meta toggle, where the aside
   * column is hidden below 1200px). Desktop never uses it — meta there is the
   * aside column. A second meta-panel instance renders inside the editor area
   * and shares the same outlet/event wiring as the aside.
   */
  private ensureMetaScreenView(): void {
    if (this.views.has("meta")) return;
    const editorArea = this.editor.element as HTMLElement;
    const inb4docEl = this.editor.inb4docTarget;
    const sourceEl = this.editor.sourceTarget;
    const metaEl = document.createElement("div");
    metaEl.dataset.controller = "meta-panel";
    metaEl.dataset.metaPanelEditorOutlet = "#editor-area";
    metaEl.className = "fullview-view";
    metaEl.style.display = "none";
    editorArea.appendChild(metaEl);
    this.views.set("meta", {
      activate: () => {
        inb4docEl.style.display = "none";
        sourceEl.style.display = "none";
        metaEl.style.display = "";
      },
      deactivate: () => {
        metaEl.style.display = "none";
      },
    });
  }

  /**
   * The navigation fullview as a center screen — the full navbar view. Created
   * lazily so it is reachable on tablet/desktop (mobile registers it eagerly in
   * setupMobileViews). The sidebar instance inside is self-sourcing, so no data
   * wiring is needed here.
   */
  private ensureNavigationScreenView(): void {
    if (this.views.has("navigation")) return;
    const editorArea = this.editor.element as HTMLElement;
    const inb4docEl = this.editor.inb4docTarget;
    const sourceEl = this.editor.sourceTarget;
    const navigationEl = document.createElement("div");
    navigationEl.dataset.controller = "navigation";
    navigationEl.className = "fullview-view navigation-view";
    navigationEl.style.display = "none";
    editorArea.appendChild(navigationEl);
    this.views.set("navigation", {
      activate: () => {
        inb4docEl.style.display = "none";
        sourceEl.style.display = "none";
        navigationEl.style.display = "";
      },
      deactivate: () => {
        navigationEl.style.display = "none";
      },
    });
  }

  private showDiskUsage(): void {
    const self = this;
    const tree = treeStore.getTree();
    const provider = getProvider();

    if (self.current !== "disk-usage") return;

    (async () => {
      const fileSizes = new Map<string, number>();
      const lastModified = new Map<string, number>();
      const leaves = Array.from(tree.paths);

      for (const leaf of leaves) {
        const existing = pagesStore.get(leaf);
        const body = existing?.bodyState.body || existing?.bodyState.baseline;
        if (body) {
          fileSizes.set(leaf, body.length);
        } else {
          try {
            const content = await provider?.readFile(leaf);
            if (content && self.current === "disk-usage") {
              fileSizes.set(leaf, stripFrontmatter(content).body.length);
            }
          } catch (error) {
            console.error(`Failed to read ${leaf}:`, error);
          }
        }

        const st = pagesStore.get(leaf)?.getServerTime();
        if (st) lastModified.set(leaf, st);
      }

      if (self.current !== "disk-usage") return;

      const freshTree = treeStore.getTree();
      const el = self.editor.element as HTMLElement;
      const diskUsageEl = el.querySelector<HTMLElement>(
        '[data-controller="disk-usage"]'
      );
      if (!diskUsageEl) return;

      const data: DiskUsageData = {
        tree: freshTree,
        fileSizes,
        lastModified,
        providerName: getProviderDisplayInfo(provider.name).label,
        sessionStarted: self.sessionStarted,
      };

      const ctrl = self.editor.application.getControllerForElementAndIdentifier(
        diskUsageEl,
        "disk-usage"
      ) as DiskUsageController | null;
      ctrl?.load(data);
    })();
  }
}
