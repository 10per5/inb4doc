import type { ImageStorageMode, MarkdownCompat } from "@/services/storage-service"
import { prefsStore } from "@/stores/preferences-store"
import { appEvents, AppEvent } from "@/stores/app-events"
import { applyCustomCss } from "@/services/custom-css-service"
import { applyTheme } from "@/utils/theme"
import { showNotification } from "@/components/notification/notification"

/**
 * Shared preferences handlers — used by the desktop tabbed dialog and the
 * mobile per-section screens (one controller per feature: PrefsController
 * renders either from the payload presence). The controller wires these to its
 * own Stimulus change actions.
 */
export function onPrefsStickyChanged(sticky: boolean): void {
  prefsStore.setStickyToolbar(sticky)
  appEvents.emit(AppEvent.StickyPreferenceChanged, { sticky })
}

export function onPrefsDarkChanged(dark: boolean): void {
  prefsStore.setDarkMode(dark)
  applyTheme(dark)
}

export function onPrefsImageModeChanged(mode: ImageStorageMode): void {
  prefsStore.setImageStorageMode(mode)
}

export function onPrefsHideEmptyFoldersChanged(hide: boolean): void {
  prefsStore.setHideEmptyFolders(hide)
  appEvents.emit(AppEvent.RootScopeChanged)
}

/**
 * Star/unstar a root-level folder in the project picker. Pinning is pure
 * ordering — it never filters the tree — so no RootScopeChanged: only the
 * picker itself has to re-sort.
 */
export function onPrefsPinnedProjectsChanged(pinned: string[]): void {
  prefsStore.setPinnedProjects(pinned)
  appEvents.emit(AppEvent.ProjectPinsChanged)
}

/** `root` is a root-level folder path; "" shows every project at once. */
export function onPrefsRootScopeChanged(root: string): void {
  prefsStore.setRootScope(root)
  appEvents.emit(AppEvent.RootScopeChanged)
}

export function onPrefsSpellcheckChanged(enabled: boolean): void {
  prefsStore.setSpellcheck(enabled)
  appEvents.emit(AppEvent.SpellcheckChanged)
}

export function onPrefsSpellcheckLanguagesChanged(tags: string[]): void {
  prefsStore.setSpellcheckLanguages(tags)
  appEvents.emit(AppEvent.SpellcheckChanged)
}

/** Mobile edit toolbar: follow the caret, or stay pinned at the bottom. */
export function onPrefsFollowCaretToolbarChanged(follow: boolean): void {
  prefsStore.setFollowCaretToolbar(follow)
  appEvents.emit(AppEvent.FollowCaretToolbarChanged, { follow })
}

/**
 * Markdown dialect preset. The mode is a *preset*: it also pins the two
 * behavior flags (modern turns both on, legacy turns both off) so switching
 * presets immediately changes what a save writes. The flags stay independently
 * editable afterwards — the serializer reads the flags, never the mode.
 */
export function onPrefsMarkdownCompatChanged(mode: MarkdownCompat): void {
  prefsStore.setMarkdownCompat(mode)
  const modern = mode !== "legacy"
  prefsStore.setCompatGithubAlerts(modern)
  prefsStore.setCompatRawHtml(modern)
  appEvents.emit(AppEvent.MarkdownCompatChanged)
}

export function onPrefsCompatGithubAlertsChanged(on: boolean): void {
  prefsStore.setCompatGithubAlerts(on)
  appEvents.emit(AppEvent.MarkdownCompatChanged)
}

export function onPrefsShowTabsChanged(on: boolean): void {
  prefsStore.setShowTabs(on)
  appEvents.emit(AppEvent.TabsChanged)
}

export function onPrefsMobileAutoUpdateChanged(on: boolean): void {
  prefsStore.setMobileAutoUpdate(on)
  // Turning it on takes whatever was being held back.
  if (on) void import("@/services/updater-service").then((m) => m.applyHeldUpdate())
}

export function onPrefsUpdateNow(): void {
  void import("@/services/updater-service").then((m) => {
    if (!m.applyHeldUpdate()) showNotification("Updates are not available here.", { type: "info", id: "app-update" })
  })
}

export function onPrefsCompatRawHtmlChanged(on: boolean): void {
  prefsStore.setCompatRawHtml(on)
  appEvents.emit(AppEvent.MarkdownCompatChanged)
}

/**
 * User stylesheet. The CSS is injected verbatim into a single <style> element
 * (see custom-css-service), so it cascades after every bundled rule — anything
 * in the app can be overridden. Nothing is sanitized beyond what the browser's
 * CSS parser drops: it is the author's own browser and their own stylesheet,
 * and a `<style>` body cannot escape into HTML.
 */
export function onPrefsCustomCssChanged(css: string): void {
  prefsStore.setCustomCss(css)
  applyCustomCss(css)
  appEvents.emit(AppEvent.CustomCssChanged, { css })
}
