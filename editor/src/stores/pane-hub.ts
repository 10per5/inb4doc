import type { EditorController } from "@/controllers/editor-controller"
import { appEvents, AppEvent } from "@/stores/app-events"

/**
 * Registry of editor panes. The app shows one pane, or two side by side
 * (View ▸ Split view). Every pane is an `EditorController`; exactly one is
 * *focused*, and everything that used to talk to "the editor" — navigation,
 * saving, toolbars, find — talks to the focused pane.
 *
 * Services keep a plain `EditorController` reference: they are handed
 * `editorHub.proxy`, which forwards every property to whichever pane is
 * focused at that moment. So `nav.editor.loadContent(path)` always loads into
 * the pane the user is working in, with no pane plumbing at the call sites.
 */
export type PaneId = "a" | "b"

class PaneHub {
  private panes = new Map<PaneId, EditorController>()
  private focusedId: PaneId = "a"

  readonly proxy: EditorController = new Proxy({} as EditorController, {
    get: (_t, prop) => {
      const target = this.focused() ?? this.panes.values().next().value
      if (!target) return undefined
      const value = Reflect.get(target, prop, target)
      return typeof value === "function" ? value.bind(target) : value
    },
    set: (_t, prop, value) => {
      const target = this.focused()
      return target ? Reflect.set(target, prop, value, target) : false
    },
  })

  register(id: PaneId, controller: EditorController): void {
    this.panes.set(id, controller)
    appEvents.emit(AppEvent.PanesChanged)
  }

  unregister(id: PaneId, controller: EditorController): void {
    if (this.panes.get(id) !== controller) return
    this.panes.delete(id)
    if (this.focusedId === id) this.focusedId = "a"
    appEvents.emit(AppEvent.PanesChanged)
  }

  get(id: PaneId): EditorController | undefined {
    return this.panes.get(id)
  }

  all(): EditorController[] {
    return [...this.panes.values()]
  }

  focused(): EditorController | undefined {
    return this.panes.get(this.focusedId) ?? this.panes.get("a")
  }

  focusedPane(): PaneId {
    return this.panes.has(this.focusedId) ? this.focusedId : "a"
  }

  isFocused(controller: EditorController): boolean {
    return this.focused() === controller
  }

  isSplit(): boolean {
    return this.panes.has("b")
  }

  /** Make `id` the pane that receives navigation, commands and shortcuts. */
  focus(id: PaneId): void {
    if (!this.panes.has(id) || this.focusedId === id) return
    this.focusedId = id
    appEvents.emit(AppEvent.PaneFocusChanged, { pane: id })
  }
}

export const editorHub = new PaneHub()
