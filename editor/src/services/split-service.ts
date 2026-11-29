import { appEvents, AppEvent } from "@/stores/app-events"
import { editorHub } from "@/stores/pane-hub"
import { resetPaneTabs, tabsFor } from "@/stores/tabs-store"
import { dirtyTrackingService } from "@/services/dirty-tracking-service"

// Split view: a second editor pane (B) beside the primary one (A). B is built
// from A's own markup pieces so it picks up the same skeleton/logo, and the
// editor + tabs Stimulus controllers connect to it on insertion. Every pane
// keeps its own document and its own tab strip; the focused one receives
// navigation (see stores/pane-hub.ts).

const SPLIT_CLASS = "layout-split"

function paneConnected(): Promise<void> {
  return new Promise((resolve) => {
    if (editorHub.get("b")) return resolve()
    const off = appEvents.on(AppEvent.PanesChanged, () => {
      if (!editorHub.get("b")) return
      off()
      resolve()
    })
  })
}

function buildPaneB(a: HTMLElement): HTMLElement {
  const pane = document.createElement("div")
  pane.className = "editor-pane pane-b"
  pane.dataset.controller = "editor"
  pane.dataset.pane = "b"

  const tabs = document.createElement("div")
  tabs.className = "doc-tabs doc-tabs--pane"
  tabs.setAttribute("role", "tablist")
  tabs.setAttribute("aria-label", "Open documents")
  tabs.dataset.controller = "tabs"
  tabs.dataset.tabsPane = "b"
  tabs.dataset.tabsMode = "pane"
  tabs.hidden = true
  pane.appendChild(tabs)

  // The controller's loadLogo target and the loading skeleton are copied from
  // A (ids dropped: B must not duplicate them) and start hidden.
  for (const sel of ['[data-editor-target="loadLogo"]', ".editor-skeleton"]) {
    const node = a.querySelector<HTMLElement>(sel)?.cloneNode(true) as HTMLElement | undefined
    if (!node) continue
    node.removeAttribute("id")
    node.classList.add("is-hidden")
    pane.appendChild(node)
  }

  const host = document.createElement("div")
  host.className = "pane-editor"
  host.dataset.editorTarget = "inb4doc"
  pane.appendChild(host)
  return pane
}

function syncFocusClass(): void {
  const focused = editorHub.focusedPane()
  for (const c of editorHub.all()) {
    c.element.classList.toggle("is-focused", c.getPaneId() === focused)
  }
}

export async function enableSplit(): Promise<void> {
  const a = editorHub.get("a")
  if (!a || editorHub.isSplit()) return
  const aEl = a.element as HTMLElement
  const path = a.getCurrentPath()

  // B starts on what A shows, including edits still inside the save debounce.
  dirtyTrackingService.flush()
  aEl.after(buildPaneB(aEl))
  document.body.classList.add(SPLIT_CLASS)
  await paneConnected()

  const b = editorHub.get("b")
  if (!b) return
  if (path) {
    b.setCurrentPath(path)
    tabsFor("b").open(path)
    await b.loadContent(path, () => appEvents.emit(AppEvent.MetaPanelReload))
  }
  b.hideSkeleton()
  syncFocusClass()
  appEvents.emit(AppEvent.TabsChanged)
}

export function disableSplit(): void {
  const b = editorHub.get("b")
  if (!b) return
  // Unsaved edits already live in the pending ops; flush the debounce so the
  // last keystrokes are in them before the pane (and its view) goes away.
  dirtyTrackingService.flush()
  if (editorHub.focusedPane() === "b") editorHub.focus("a")
  b.element.remove()
  resetPaneTabs("b")
  document.body.classList.remove(SPLIT_CLASS)
  syncFocusClass()
  appEvents.emit(AppEvent.TabsChanged)
}

export async function toggleSplit(): Promise<void> {
  if (editorHub.isSplit()) disableSplit()
  else await enableSplit()
}

let started = false

/** Wire the focus highlight and the View ▸ Split view request (once). */
export function startSplit(): void {
  if (started) return
  started = true
  appEvents.on(AppEvent.PaneFocusChanged, syncFocusClass)
  appEvents.on(AppEvent.SplitToggleRequested, () => void toggleSplit())
  // Two columns need a tablet-or-wider window: shrinking past it closes B.
  const wide = window.matchMedia("(min-width: 768px)")
  wide.addEventListener("change", () => {
    if (!wide.matches && editorHub.isSplit()) disableSplit()
  })
}
