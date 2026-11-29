import { Controller } from "@hotwired/stimulus"
import { appEvents, AppEvent } from "@/stores/app-events"
import { tabsFor, startTabs } from "@/stores/tabs-store"
import { editorHub, type PaneId } from "@/stores/pane-hub"
import { prefsStore } from "@/stores/preferences-store"
import { activeProviderId } from "@/stores/provider-store"
import { pageDisplayName } from "@/utils/display-name"
import { isMobileDock } from "@/utils/mobile"

// Strip of open documents for one pane. Two shapes share this controller:
//   data-tabs-mode="global" — the full-width strip above the toolbar, shown
//     when there is a single pane and more than one document is open;
//   data-tabs-mode="pane"   — a strip at the top of a pane while the view is split,
//     shown per pane only once that pane has more than one document open.
// Large viewports only. Turning tabs off lives in Preferences ▸ Accessibility.
const BAR_HEIGHT = "28px"

export default class TabsController extends Controller {
  private unsubs: (() => void)[] = []
  private dirty = new Set<string>()
  private media = window.matchMedia("(min-width: 768px)")
  private onMedia = () => this.render()

  private get pane(): PaneId {
    return (this.element as HTMLElement).dataset.tabsPane === "b" ? "b" : "a"
  }
  private get global(): boolean {
    return (this.element as HTMLElement).dataset.tabsMode === "global"
  }

  connect(): void {
    startTabs()
    this.element.addEventListener("click", this.onClick)
    this.element.addEventListener("auxclick", this.onAuxClick)
    this.media.addEventListener("change", this.onMedia)
    const rerender = () => this.render()
    this.unsubs.push(
      appEvents.on(AppEvent.TabsChanged, rerender),
      appEvents.on(AppEvent.PanesChanged, rerender),
      appEvents.on(AppEvent.PaneFocusChanged, rerender),
      appEvents.on(AppEvent.DirtyChanged, ({ dirtyPaths }) => {
        this.dirty = new Set(dirtyPaths)
        this.render()
      }),
    )
    this.render()
  }

  disconnect(): void {
    this.element.removeEventListener("click", this.onClick)
    this.element.removeEventListener("auxclick", this.onAuxClick)
    this.media.removeEventListener("change", this.onMedia)
    this.unsubs.forEach((u) => u())
    this.unsubs = []
    if (this.global) this.setBarHeight(false)
  }

  private visible(): boolean {
    if (!prefsStore.showTabs || !this.media.matches || isMobileDock()) return false
    const count = tabsFor(this.pane).list().length
    if (this.global) return !editorHub.isSplit() && count >= 2
    return editorHub.isSplit() && editorHub.get(this.pane) !== undefined && count >= 2
  }

  private setBarHeight(on: boolean): void {
    // The sticky toolbar sits just under the global strip (lib/style/layout.css).
    document.getElementById("app")?.style.setProperty("--tab-bar-h", on ? BAR_HEIGHT : "0px")
  }

  private render(): void {
    const el = this.element as HTMLElement
    const show = this.visible()
    el.hidden = !show
    if (this.global) this.setBarHeight(show)
    if (!show) {
      el.replaceChildren()
      return
    }
    const group = tabsFor(this.pane)
    const active = group.active()
    const prefix = `${activeProviderId()}/`
    const focused = editorHub.isSplit() && editorHub.focusedPane() === this.pane
    el.classList.toggle("is-focused-pane", focused)
    // The lone tab of the primary pane has nowhere to go when closed.
    const lastOfPrimary = this.pane === "a" && group.list().length === 1
    el.replaceChildren(
      ...group.list().map((path) => {
        const tab = document.createElement("div")
        tab.className = "doc-tab"
        tab.dataset.path = path
        tab.title = path
        tab.setAttribute("role", "tab")
        tab.setAttribute("aria-selected", String(path === active))
        if (path === active) tab.classList.add("is-active")

        const label = document.createElement("span")
        label.className = "doc-tab__label"
        label.textContent = pageDisplayName(path)
        tab.appendChild(label)

        if (this.dirty.has(prefix + path)) {
          const dot = document.createElement("span")
          dot.className = "doc-tab__dirty"
          dot.title = "Unsaved changes"
          tab.appendChild(dot)
        }

        if (!lastOfPrimary) {
          const close = document.createElement("button")
          close.type = "button"
          close.className = "doc-tab__close"
          close.setAttribute("aria-label", `Close ${label.textContent}`)
          close.textContent = "×"
          tab.appendChild(close)
        }
        return tab
      }),
    )
    el.querySelector<HTMLElement>(".doc-tab.is-active")?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    })
  }

  private tabOf(e: Event): HTMLElement | null {
    return (e.target as HTMLElement).closest<HTMLElement>(".doc-tab")
  }

  private closeTab(path: string): void {
    const group = tabsFor(this.pane)
    if (this.pane === "a" && group.list().length === 1) return
    const wasActive = group.active() === path
    const next = group.close(path)
    if (this.pane === "b" && group.list().length === 0) {
      // Pane B's last document closed: that ends the split.
      appEvents.emit(AppEvent.SplitToggleRequested)
      return
    }
    if (wasActive && next) {
      editorHub.focus(this.pane)
      appEvents.emit(AppEvent.Navigate, { path: next })
    }
  }

  private onClick = (e: Event): void => {
    const path = this.tabOf(e)?.dataset.path
    if (!path) return
    if ((e.target as HTMLElement).closest(".doc-tab__close")) {
      this.closeTab(path)
      return
    }
    // Focus first: navigation always targets the focused pane.
    editorHub.focus(this.pane)
    if (path !== tabsFor(this.pane).active()) {
      appEvents.emit(AppEvent.Navigate, { path })
    }
  }

  // Middle click closes, like every browser's tab strip.
  private onAuxClick = (e: Event): void => {
    if ((e as MouseEvent).button !== 1) return
    const path = this.tabOf(e)?.dataset.path
    if (path) {
      e.preventDefault()
      this.closeTab(path)
    }
  }
}
