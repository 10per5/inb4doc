import { appEvents, AppEvent } from "@/stores/app-events"
import { editorHub, type PaneId } from "@/stores/pane-hub"
import { tabsFor } from "@/stores/tabs-store"
import { storageService } from "@/services/storage-service"
import { activeProviderId } from "@/stores/provider-store"
import { STORE_WORKSPACE } from "@/config/storage-keys"
import { enableSplit } from "@/services/split-service"

// Remembers the open tabs and the split layout across reloads, per provider.
// Only paths are stored — content always comes from the normal load path, so a
// restored tab can never resurrect stale text.

interface SavedWorkspace {
  a: string[]
  aActive: string
  b: string[]
  bActive: string
  split: boolean
  focus: PaneId
}

const SAVE_DELAY_MS = 400
let timer: ReturnType<typeof setTimeout> | null = null
let restoring = false

function snapshot(): SavedWorkspace {
  const a = tabsFor("a")
  const b = tabsFor("b")
  return {
    a: [...a.list()],
    aActive: a.active(),
    b: [...b.list()],
    bActive: b.active(),
    split: editorHub.isSplit(),
    focus: editorHub.focusedPane(),
  }
}

function save(): void {
  if (restoring) return
  storageService.setJSON(STORE_WORKSPACE, activeProviderId(), snapshot())
}

/** Persist on every change to tabs, panes or focus (debounced). */
export function startWorkspacePersistence(): void {
  const later = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(save, SAVE_DELAY_MS)
  }
  appEvents.on(AppEvent.TabsChanged, later)
  appEvents.on(AppEvent.PanesChanged, later)
  appEvents.on(AppEvent.PaneFocusChanged, later)
}

/**
 * Bring back the saved tabs and split once the first document is open. Paths
 * that no longer exist are dropped; the document the app opened on stays the
 * active one in pane A.
 */
export async function restoreWorkspace(
  exists: (path: string) => Promise<boolean>,
): Promise<void> {
  const saved = storageService.getJSON<SavedWorkspace>(STORE_WORKSPACE, activeProviderId())
  const a = editorHub.get("a")
  if (!saved || !a) return
  const keep = async (paths: string[]) =>
    (await Promise.all(paths.map(async (p) => ((await exists(p)) ? p : null)))).filter(
      (p): p is string => p !== null,
    )

  restoring = true
  try {
    const open = a.getCurrentPath()
    const aPaths = await keep(saved.a)
    if (open && !aPaths.includes(open)) aPaths.push(open)
    tabsFor("a").restore(aPaths, open || saved.aActive)

    const bPaths = saved.split ? await keep(saved.b) : []
    if (bPaths.length === 0) return
    await enableSplit()
    const b = editorHub.get("b")
    if (!b) return
    const active = bPaths.includes(saved.bActive) ? saved.bActive : bPaths[0]
    tabsFor("b").restore(bPaths, active)
    if (active !== b.getCurrentPath()) {
      b.setCurrentPath(active)
      await b.loadContent(active, () => appEvents.emit(AppEvent.MetaPanelReload))
      b.hideSkeleton()
    }
    // Pane A keeps focus: it owns the document the app just opened.
  } finally {
    restoring = false
    save()
  }
}
