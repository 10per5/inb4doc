import { appEvents, AppEvent } from "@/stores/app-events"
import { editorHub, type PaneId } from "@/stores/pane-hub"

/**
 * One strip of open documents. The app has a single editor today, so there is
 * one group (`tabsStore`); a split view would own one `TabGroup` per pane.
 * Paths are provider-relative (the same ones `AppEvent.Navigate` carries).
 */
export class TabGroup {
  private paths: string[] = []
  private current = ""

  list(): readonly string[] {
    return this.paths
  }

  active(): string {
    return this.current
  }

  /** Make `path` the active tab, adding it right after the active one. */
  open(path: string): void {
    if (!path) return
    if (!this.paths.includes(path)) {
      const at = this.paths.indexOf(this.current)
      this.paths.splice(at === -1 ? this.paths.length : at + 1, 0, path)
    }
    this.current = path
    this.changed()
  }

  /**
   * Close tabs (a folder path closes everything under it). Returns the tab to
   * show next when the active one went away, else null.
   */
  close(...targets: string[]): string | null {
    const gone = (p: string) =>
      targets.some((t) => p === t || p.startsWith(t + "/"))
    const before = this.paths
    const activeIndex = before.indexOf(this.current)
    this.paths = before.filter((p) => !gone(p))
    if (this.paths.length === before.length) return null
    let next: string | null = null
    if (gone(this.current)) {
      // Prefer the tab that slid into the closed one's slot, else the last.
      const survivors = before.slice(activeIndex).filter((p) => !gone(p))
      next = survivors[0] ?? this.paths[this.paths.length - 1] ?? null
      this.current = next ?? ""
    }
    this.changed()
    return next
  }

  /** Move a tab's identity (rename / move) without reordering it. */
  rename(from: string, to: string): void {
    const i = this.paths.indexOf(from)
    if (i === -1) return
    this.paths[i] = to
    this.paths = this.paths.filter((p, j) => p !== to || j === i)
    if (this.current === from) this.current = to
    this.changed()
  }

  /** Replace the strip (workspace restore). `active` must be one of `paths`. */
  restore(paths: string[], active: string): void {
    this.paths = [...new Set(paths)]
    this.current = this.paths.includes(active) ? active : (this.paths[0] ?? "")
    this.changed()
  }

  /** Active tab's neighbour, wrapping; null when fewer than two tabs. */
  step(delta: number): string | null {
    if (this.paths.length < 2) return null
    const i = this.paths.indexOf(this.current)
    const n = this.paths.length
    return this.paths[(i + delta + n) % n]
  }

  private changed(): void {
    appEvents.emit(AppEvent.TabsChanged)
  }
}

const groups: Record<PaneId, TabGroup> = { a: new TabGroup(), b: new TabGroup() }

export function tabsFor(pane: PaneId): TabGroup {
  return groups[pane]
}

/**
 * App-wide view over both panes' groups, for code that does not care which pane
 * a document sits in (renames, deletes).
 */
export const tabsStore = {
  rename(from: string, to: string): void {
    groups.a.rename(from, to)
    groups.b.rename(from, to)
  },
  /** Close in every pane; returns the focused pane's next tab, if it moved. */
  close(...targets: string[]): string | null {
    const focused = editorHub.focusedPane()
    let next: string | null = null
    for (const pane of ["a", "b"] as const) {
      const n = groups[pane].close(...targets)
      if (pane === focused) next = n
    }
    return next
  },
}

let started = false

/** Documents that finish opening join the focused pane's strip (once). */
export function startTabs(): void {
  if (started) return
  started = true
  appEvents.on(AppEvent.SidebarActive, ({ path }) => {
    groups[editorHub.focusedPane()].open(path)
  })
  // Tabs name provider-relative paths: another provider's are meaningless.
  appEvents.on(AppEvent.ProviderChanged, () => {
    groups.a.restore([], "")
    groups.b.restore([], "")
  })
}

/** Split view closed: pane B's strip is gone with it. */
export function resetPaneTabs(pane: PaneId): void {
  groups[pane] = new TabGroup()
}
