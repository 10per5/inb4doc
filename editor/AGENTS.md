# Agent Notes — inb4doc editor

## Rules

- **Never modify `node_modules/`** — use custom plugins or project source files instead.
- **Never create postinstall/patch scripts** that modify node_modules at install time.
- **No raw global (document/window) event bindings outside `src/plugins/keyboard.ts`.** All global key handling is a static list in `src/plugins/keyboard.ts` (the `globalKeyBindings` array), which owns the single document-level `keydown` listener. Its handlers emit app events (e.g. Escape → `AppEvent.SidebarCancel`); controllers subscribe to those events instead of registering their own document listeners. Editor keybindings live in the ProseKit keymap (`createKeymap`) in the same file. Do NOT call `document.addEventListener` in controllers, services, or other plugins.
- **Do not run Playwright/E2E browser tests unless the user explicitly asks.** Verify changes with `bun --bun tsc --noEmit` and static reasoning; leave E2E repro scripts out of the repo (keep them in `/tmp/opencode/` only if asked).
- **Verify once, then stop.** `bun --bun tsc --noEmit`, `bun test` (for logic-level changes), and a build when CSS/Eta changed are the whole verification step — do not re-grep built artifacts or re-inspect output files to confirm a fact you already confirmed. If the primary checks pass, ask the user to verify the behavior rather than running further checks.
- **Stop early on rabbit holes.** During investigation, don't keep drilling into `node_modules` sources or tracing dependency internals hoping the answer surfaces. If a few targeted reads don't resolve it, stop and ask the user for input — many issues resolve faster with a web search (docs, issue trackers) or a fresh git clone than with local source spelunking.
- **Verify CSS custom property names against the declarations before using them.** Color/semantic vars (`--color-*`, `--font-size-*`) are declared in `src/styles/foundation/base.css` (`:root` block, Nord theme; dark mode in the `:root[data-theme="dark"]` block). Layout/spacing vars (`--sidebar-width`, `--aside-width`, `--editor-padding-*`, visibility) live in `lib/style/layout.css`. Do not invent var names — e.g. `--color-danger` does not exist; the error/destructive color is `--color-error` (using a non-existent var silently falls back to the property's initial value, producing wrong colors with no build error). When in doubt, grep the declaration file for the exact name before writing `var(--...)`.

## Content State Invariants (metadata / content-loss regressions)

File content is stored **body-only**; frontmatter lives separately (`Page.frontmatter`, pending edits carry a `frontmatterPatch`). Several subtle invariants prevent metadata/content loss when a page is re-opened, flushed, or shown in the pending-changes dialog. Breaking any of them resurfaces the "metadata shows as discarded" / "body cleared on re-open" regression.

1. **`Page.bodyState.body` must always be set to the loaded content.** It is the authoritative "current body" used by `onMetaDataChanged` (dirty-tracking-service), `applyNoConflict`, `executeConflictDecision`, `reloadCurrentFromDisk`, and `Page.flushIn`. If a page loads but `bodyState.body` stays `undefined`, a metadata-only edit produces an Edit op with `patch = ""` → re-open shows an empty doc and flush can wipe the real body. Set `bodyState.body` anywhere you set `setBaseline()` on a freshly read page.

2. **Empty string is a valid body state** (a cleared file). Use `!== undefined` / `?? ""` checks on `op.patch` / `page.bodyState.body`, NEVER `||` truthiness. `if (op.patch)` skips the empty patch and falls through to disk re-read or body-only editor content, resurrecting old content and dropping metadata. `getDirtyPaths()` must include Edit ops even when `patch === ""`.

3. **The changes dialog "current" side must include the pending frontmatter.** Build `md` from `body` + `page.getFrontmatter()` (fall back to `originalFrontmatter` merged with `op.frontmatterPatch`). If you fall back to `editor.getCurrentContent()` it is **body-only** — diffing it against the original makes `diffFrontmatter` report every metadata field as `removed`. Only re-read from disk when `md === undefined`, never when `md === ""`.

4. **Metadata-only edits queue an Edit op with `patch =` the current body** (`onMetaDataChanged` uses `page.bodyState.body ?? ""`). Keep `bodyState.body` in sync (invariant 1) so `patch` carries the real body; `flushDirtyFiles`/`flushPendingEdit` must then trust `editOp.patch ?? page.bodyState.body ?? ""`.

5. **The dirty plugin's "uninitialized" sentinel is `undefined` (absent key), never `""`.** `src/plugins/dirty.ts` uses `prevLastSet === undefined` to mean "a programmatic content set happened; re-baseline from the doc". An empty serialized doc is a **valid baseline** (`""`), so using `""` as the sentinel made cut→flush→reopen→paste invisible to dirty-tracking. Programmatic sets must `lastSetContent.delete(path)` (not `.set(path, "")`) before the state update so the plugin absorbs only the programmatic update; `ensureEditor` primes the baseline by serializing the created doc. Do not reintroduce a string sentinel that collides with real content.

6. **Never create or keep a no-op Edit op.** `onMetaDataChanged` (dirty-tracking-service) must not `queueEdit` when neither the frontmatter changed nor the body differs from baseline, and must `remove` an existing Edit op when `frontmatterPatch` becomes `undefined` and `patch === baseline` (e.g., a metadata change reverted to its original value). Otherwise a revert leaves an op that diffs as "No changes" but still shows `Pending changes (1)` / `+0B unflushed`.

## Pending-changes surfaces

Three places can show "there is unsaved work" — keep the split:

- **Files panel footer** (`.sidebar-pending-row`) owns the root-wide picture:
  pending count + icon-only **Review** (doc + magnifying glass) and **Save**
  (floppy disk). This is the only place that acts on *all* files.
- **Topbar badge** (top-right) is **current-document only** and is *just* the
  size delta (`+1.2 KB`, green on growth / red on shrink) — clicking it opens
  the pending-changes review (`dirtyClicked`). No eye and no discard button:
  those actions belong to the Files panel row. `DirtyChanged` carries
  `bytesByPath` (per-path byte deltas from `dirty-tracking-service`) and the
  counter hides unless `dirtyPaths` contains the open path. Don't switch it
  back to `count` — it fired for edits in files you were not looking at.
- **Topbar Save button** was removed deliberately: it duplicated the Files
  panel row. Don't reintroduce `.flush-btn` / `ToolbarAction.FlushAll` markup;
  the Files panel (and Ctrl+S) are the save paths.

## Project Switching Invariants

Switching projects happens in two very different ways; don't conflate them.

- **Content-root switch** (`File ▸ Open Project…` / Recent Projects) →
  `NavigationService.openProject()`. It re-points the provider root and already
  restores `recentProjectsStore.getLastFile(root)`.
- **Scope switch** (the project picker in Preferences ▸ Navigation) writes
  `prefsStore.rootScope` and only emits `RootScopeChanged`. Nothing navigates by
  itself: `NavigationService` listens to it and calls
  `resolveProjectEntryPath()` (`src/features/project-entry.ts`), which picks the
  most recent document **inside that scope**, else the first page whose content
  goes beyond a title block (`# thisthat`-only `_index` stubs are skipped), else
  the first page there is. A scope change that still contains the open document
  is *not* a switch — context is kept, nothing reloads.

Scope containment must use `isPathInScope()` (exact match or `scope/` prefix):
a plain `startsWith` counts a sibling folder like `docs-old` as inside `docs`.

## Explorer Tree Invariants

The file tree renders **collapsed by default**; only the chain of folders that
leads to the open document is expanded (`ancestorDirs()` in `src/utils/tree.ts`,
passed to the renderer as `RenderContext.revealPaths`). Don't reintroduce a
default-expanded tree or a "expand all on load" helper.

1. `renderItems()` decides a folder's state as `collapsedSections.get(path) ?? !revealPaths.has(path)` — `collapsedSections` holds **user toggles only**, and `revealPaths` is recomputed from the current path on every render. Deriving state from the DOM class instead of the map (e.g. in `onToggleSection`) silently resets whichever folders were only opened by the reveal.
2. Revealing is two-tiered: navigation expands softly (`revealAncestors(path, false)`, skips folders the user toggled by hand), the reveal shortcut `Ctrl/Cmd+Shift+E` expands hard (records `false` in the map so the next render keeps it open). Both must expand before scrolling — a row inside a collapsed section has no box to scroll to.
3. Search opens every folder while a query is active and restores the tree when it is cleared (`setSearchExpansion`), otherwise matches inside collapsed folders stay invisible.

## Architecture — Stimulus + Eta

### Controller Hierarchy

```
ShellController (#app, data-controller="shell", data-shell-editor-outlet="#editor-area")
├── TopbarController (.app-toolbar, data-controller="topbar")
│   ├── FileMenuController (data-controller="file-menu")
│   └── ViewMenuController (data-controller="view-menu")
├── SidebarController (#sidebar-nav, data-controller="sidebar")
├── EditorController (#editor-area, data-controller="editor") ← outlet of ShellController
├── NavigationService (plain class, receives editor + cache via constructor)
├── FileSyncController (plain class, no DOM)
└── ViewController (plain class, accesses editor targets for element visibility)
```

- **Stimulus controllers** own DOM elements and have `static targets` for child references. They are registered in `src/app.ts` via `app.register("name", ControllerClass)`.
- **Plain class controllers** receive Stimulus controllers as constructor args for cross-controller calls. They do NOT use `document.getElementById`.
- **ShellController** is the composition root: finds child Stimulus controllers via `this.application.getControllerForElementAndIdentifier()`, creates plain class sub-controllers, wires event subscriptions, and runs the async initialization lifecycle.
- **Event bus** (`appEvents`) is the primary decoupling mechanism. Controllers emit user-intents; other controllers subscribe.
- **Prefer array payloads over twin events.** Do NOT add a second event (e.g. `FooRequested` + `FooManyRequested`) for the same action just to support a batch. Model the payload as an array and let a single operation be a one-element array. Examples: `SidebarDeleteRequested` carries `{ paths: string[] }` (delete one page = `paths: [path]`), `SidebarWeightsRequested` carries `{ weights: [...] }` (single reorder = one-element array). There is deliberately no `*ManyRequested` event and no separate `setPageWeight`/`deletePage` function — the array form handles both. Similarly prefer one batching backend endpoint (`POST /api/delete` taking `{ paths }`) over N single deletes.

### Stimulus Outlets

Outlets connect a parent controller to a child controller's element. The attribute goes on the **parent** controller element, and its value is a **CSS selector** for the child element (NOT the child's controller identifier):

```html
<!-- CORRECT: attribute on parent, value is CSS selector -->
<div data-controller="shell" data-shell-editor-outlet="#editor-area">
  <div id="editor-area" data-controller="editor"></div>
</div>

<!-- WRONG: attribute on child, value is identifier -->
<div data-controller="shell">
  <div data-controller="editor" data-shell-editor-outlet="editor"></div>
</div>
```

The callback is `{outletName}OutletConnected(outlet, element)` on the parent controller. It fires when both the parent and outlet controllers are connected and the outlet element matches the selector.

### Stimulus Initialization Order

Use `new Application()` → register all controllers → `await app.start()`. Do NOT use `Application.start()` which starts DOM observers before controllers are registered:

```ts
const app = new Application();
app.register("shell", ShellController);
app.register("editor", EditorController);
// ... register all controllers ...
await app.start();
```

`app.register()` immediately connects controllers if matching DOM elements exist. `app.start()` starts the MutationObserver for future DOM changes.

### Stimulus presence getters are SINGULAR

`static targets = ["pane"]` generates `paneTarget`, `paneTargets`, **and
`hasPaneTarget`** — NOT `hasPaneTargets`. The plural form does not exist, and
because the getter is missing TypeScript never complains if you also declared it
with `declare readonly hasPaneTargets: boolean`; the property is simply
`undefined` at runtime, so a guard like `if (!this.hasPaneTargets) return`
silently skips the work with no error anywhere. Use `has<Name>Target` (singular
target name) for presence, always. (This cost a debugging session when the
preferences tab rail looked fine but did nothing on click.)

### TypeScript `declare` for Stimulus Targets/Values

With `target: "ESNext"` (or `useDefineForClassFields: true`), TypeScript compiles `foo!: HTMLElement` to `this.foo = undefined` in the constructor, which **shadows** the Stimulus prototype getter that queries the DOM. Always use `declare` for Stimulus-managed properties:

```ts
// CORRECT: declare emits no runtime code
declare readonly sidebarTarget: HTMLElement

// WRONG: shadows Stimulus getter with undefined
sidebarTarget!: HTMLElement
```

This applies to all `static targets`, `static values`, and `static outlets` blessed properties. Private fields assigned manually (e.g., `private editor!: EditorController`) are fine with `!` since they don't shadow Stimulus getters.

### DOM Element Access

- **Stimulus targets**: Use `static targets = ["name"]` + `this.nameTarget` to reference child elements. The controller's element is `this.element` (typed as `Element`, cast to `HTMLElement` when needed for DOM APIs).
- **Cross-controller access**: Use `this.application.getControllerForElementAndIdentifier(element, "controller-name")` to find another controller. Call this lazily in `connect()` body or `initialize()` — children connect after parent in Stimulus DOM order.
- **Never use `document.getElementById`** in controllers or view components. All element access goes through Stimulus targets or constructor-injected references.
- **Exception**: Global UI cleanup (e.g., `document.querySelectorAll(".toolbar-menu.open")` to close menus) is acceptable.

### Loading Skeleton

There is no full-screen loading overlay. `shell.eta` renders skeleton placeholders directly in the layout slots (`skeleton-topbar`, `skeleton-sidebar`, `skeleton-editor`, `skeleton-meta` partials). Their styles live in `lib/style/loading.css` (a build-time asset inlined into `<head>` by `lib/build.ts`) so they paint before `app.css` / JS arrive. Each controller replaces its skeleton with the real view on `connect()` — no explicit hide step is needed. Do not reintroduce a blocking overlay or logo animation.

### Eta Templates

- **Build-time rendering**: `build.ts` renders `shell.eta` → `public/index.html`. Partials in `src/templates/partials/` are included via `<%~ include('partial-name', it) %>`.
- **Template context**: `build.ts` passes `it` with `BUILD_MODE`, enum prefixes (`TOOLBAR_ACTION_PREFIX`, `SIDEBAR_ACTION_PREFIX`, etc.), enum objects (`ToolbarAction`, `SidebarAction`, etc.), `icons`, `showMobileButtons`, etc.
- **Include paths**: Partials include other partials with just the filename (e.g., `include('source-editor', it)`), NOT with `partials/` prefix. The Eta `views` root is `src/templates/`.
- **Stimulus attributes in templates**: Use `<%= it.ENUM_PREFIX %><%= it.Enum.Value %>` for `data-action` values. Use `data-controller="name"` for Stimulus bindings. Use `data-name-target="target"` for targets.
- **Partials are compiled at build time** — the Eta compiler never ships to the browser. Compiled templates (`.eta.ts`) are used for runtime rendering (e.g., `mobile.eta`).
- **Icons**: Pass SVG icon strings via the template context (`it.icons.boldIcon`), not imported directly in templates.
- **Looking up icons**: `src/eta/icons.ts` is auto-generated by `lib/build/iconoir.ts` as a **usage-scanned subset** of the iconoir catalog: only names referenced anywhere in `src/`, `templates/` or `lib/` (as `icons.X`, `it.icons?.X`, or a named import from `…eta/icons`) are emitted. To use a new icon, just reference its camelCase name — the next build scans it in automatically. To browse available iconoir names, list `node_modules/iconoir/icons/regular/` and kebab→camel them (`bold.svg` → `boldIcon` style rules apply); the generator warns at build time if a referenced name doesn't exist. Note: dynamic access (`icons[var]`, `Object.keys(icons)`) defeats the scan — don't.
  Then verify the exact exported name exists before using it in a template (an icon used under a wrong name is `undefined` and renders as nothing). Icons render through `<%~ it.icons.<name> %>` (raw output); never `<%=`.
- **Eta tags used in this codebase** — exactly three, so pick deliberately:
  - `<% code %>` — scriptlet (control flow). Used for `if`/`for` conditionals, nothing else.
  - `<%= it.x %>` — **escaped** output (compiles to `__eta.e(it.x)`). Use for all text, labels, and attribute values.
  - `<%~ it.x %>` — **raw** output (no escaping). Use ONLY for prebuilt markup you control: icon SVGs, `childrenHtml`, `include('partial', it)`.
  - The compiled function tells you if you picked wrong: `<%=` shows up as `__eta.e(...)` (escaped), `<%~` as a plain `res+=...`.
  - Gotcha: `<%= it.childrenHtml %>` in `submenu.eta` once escaped the nested item markup, so the "No recent projects" empty state rendered as literal HTML tags in the DOM instead of elements.

### Int-Based Enum Pattern

- Each domain has a short prefix: `tb-` (toolbar), `sb-` (sidebar), `sc-` (slash), `img-` (image), `dlg-` (dialog), `prov-` (provider), `proj-` (project), `ed-` (editor).
- `data-action` attributes use `PREFIX${EnumInt}` format: `data-action="tb-0"`.
- Handler parsing: `Number(str.replace(PREFIX, "")) as EnumType`.
- CSS uses classes (`.ctx-action`, `.action-delete`) not `[data-action="value"]` selectors.
- Enum values are ints for HTML compactness; the enum exists for type safety and documentation.

### Build Commands

```bash
bun lib/build.ts     # Full build: Eta render → CSS → Farm bundle → SW + KaTeX assets
bun lib/dev.ts       # Dev server: Farm watch build + static serve + eta recompile
bun --bun tsc --noEmit # TypeScript check
bun test             # Unit tests (Bun's built-in runner)
```

**Never run `bun lib/dev.ts` and `bun lib/build.ts` concurrently in the same repo.** The developer runs `bun dev` concurrently most of the time, so stale-chunk symptoms are usually caused by that, not by the build itself. Both write `public/assets/sw-assets.js` and `public/assets/manifest.json`, and the dev watch server regenerates them from its own (incremental, stale-accumulating) chunk graph — a production build run alongside a dev server gets clobbered with stale chunk entries. The symptom is old chunk filenames (e.g. a deleted controller's `changes-dialog-*.js`) lingering in the manifest's `AFFECTED_BY` / `COLD_ON_CHANGE` maps (the runtime `chunkMap` stays clean, so lazy loading still works). If a `manifest.json` / `sw-assets.js` check turns up stale names, first stop the dev server, then delete `node_modules/.farm` (Farm's persistent cache is the other source of stale resources) and rebuild once. Don't chase the stale map entries as a code bug — verify the runtime `chunkMap` and the actual chunk files instead.

**CSS cascade order (same-specificity rules):** `src/styles/index.ts` imports `../eta/styles/conditions.css` LAST (it is compiled from `templates/styles/*.eta` by `lib/build/styles.ts` and claimed into the styles chunk by `lib/build/bundle.ts` `SRC_DOMAIN_RULES`). So every `templates/styles/*.eta` rule — mobile-dock.eta included — cascades after every `src/styles/` rule and deliberately overrides them. Consequence: a single-class modifier at equal specificity LOSES to a base rule living in the later stylesheet no matter where the modifier is defined (e.g. `.toolbar-menu--up` used to lose to mobile-dock.eta's `.edit-toolbar { top: 100% }`). When a modifier class must override a parent's base rule, scope it under the parent class so it wins by specificity, not cascade order: `.toolbar-menu.toolbar-menu--up, .edit-toolbar.toolbar-menu--up { top: auto; bottom: calc(100% + 12px) }`. Keep flip/utility styles in CSS as scoped modifiers — don't switch to inline styles just because a later stylesheet wins the tie.

**Toolbar auto-hide uses `toolbar-hidden`, not `hidden`.** `ToolbarStore` (toggled by scroll direction) must add the `toolbar-hidden` class — styled in `src/styles/app/toolbar.css` as a `transform: translateY(-100%)` + opacity slide that leaves layout untouched. Do NOT reuse the generic `hidden` class: `src/styles/foundation/base.css` defines `.hidden { display: none !important }`, which overrides the toolbar's opacity rule and rips the sticky bar out of flow on every toggle. That 28px reflow changes the scroller's content height, fires a spurious scroll event, and the direction handler flips the bar back — the on-again/off-again "regression". For the same reason the scroll handler keeps a small dead-zone (`SCROLL_MARGIN`) so few-px scroll jitter can't flip it. The `hidden` **attribute** is separate and owned by `TopbarController` (mobile view switching); don't conflate the two.

### Unit tests

Logic-level tests live in `tests/` and run on **Bun's built-in test runner**
(`bun test`, no extra deps). `tests/helpers/markdown.ts` builds the real editor
schema (via `union(createSchemaExtension(), createMathExtension())`) and exposes
the markdown `parse`/`serialize` bridge plus `roundtrip()` — the same code path
the app uses to load and save files, so tests exercise production behavior.

- `tests/fixtures/markdown.ts` — the fixture catalog (`MARKDOWN_FIXTURES`,
  `UNICODE_FIXTURES`). Add new block/inline syntax here and the round-trip
  suites pick it up.
- `tests/markdown/roundtrip.test.ts` — fixed-point + text-fidelity invariants.
- `tests/markdown/empty-blocks.test.ts` — empty paragraphs serialize to
  `<br />` (and parse back to empty paragraphs).
- `tests/markdown/dynamic-elements.test.ts` — exact serialization of schema
  nodes (alerts, video, image-block, math, divCenter, hugoRef, tables, …).
- `tests/markdown/unicode.test.ts` — exact glyph/unicode/spacing preservation.
- `tests/markdown/long-documents.test.ts` — long synthesized docs + every real
  page under `content/` (frontmatter stripped).
- `tests/utils/merge3.test.ts` — the per-section formatting merge (only
  `.merged` is consumed by callers, so `conflicts` is informational).

**`bun test` MUST run under Bun's runtime, not `tsc`/Farm.** Under Bun, bare
`prosemirror-model` must resolve to its **ESM** build so that `orderedmap` is a
single module instance. The `OrderedMap` CJS and ESM builds are different
classes, and `prosemirror-model`'s CJS build does `OrderedMap.from(map)` which
silently mangles the schema (`Schema is missing its top node type ('doc')`) when
the two instances differ. For this reason `tsconfig.json` deliberately does
**not** map `prosemirror-*` under `paths` (those entries force Bun to resolve the
directory `main`, i.e. the CJS build). Do not re-add them. Farm ignores tsconfig
`paths`, so the browser bundle is unaffected either way.

Run `bun --bun tsc --noEmit` after touching tests; `tests` is in the tsconfig
`include`, so the suites are type-checked too. Note Bun's `test.todo` *types*
require a callback — pass a no-op (`test.todo("…", () => {})`).

**Mark rank is serialization-significant.** prosemirror-markdown renders a mark
whose serializer spec has `escape: false` (our `code` mark) as the innermost
span only when it is **last** in `node.marks` — i.e. it must have the **highest
schema rank**. Ranks follow the order mark specs land in the schema, and ProseKit
produces them in the *reverse* of the order listed in `defineBasicExtension`
(`src/config/prosekit-basic.ts`), which is why `defineCode()` is listed first
there. If `code`'s rank drops below `bold`/`italic`, `**`code`**` regresses to
the literal text `` `**code**` `` and both marks are lost. A test in
`tests/markdown/roundtrip.test.ts` asserts `code` has the highest rank — keep it
green before reordering marks.

**Lists are flat, one `list` node per item.** `createMarkdownParser` opens a
`list` node for each `list_item` (there is no separate list container), so the
serializer must emit the item marker (`* ` / `1. `) for the item's **first**
block only — later blocks are indented continuations of the same item. Getting
this wrong makes a multi-paragraph item re-parse as several sibling items and the
document churns on every save. Each item also carries its own `order` attr (set
by the parser) so `5.`/`6.` survive a round-trip.

### Build Mode and AppFunc

- `BuildMode` is the deployment target: `web-remote`, `web-local`, `gui-desktop`, `gui-mobile`.
- `AppFunc` is a bitmask of feature flags derived from the current build mode via `hasFunc()`.
- **Prefer `hasFunc(AppFunc.X)` over checking `BuildMode` directly.** This keeps runtime behavior decoupled from the deployment target and makes it easy to add new modes without scattering mode-name checks.
- Meta tags in `templates/partials/head-meta.eta` are the bridge between build-time config and runtime. When adding a new build-time value, add the meta tag there and read it in `src/config/index.ts`.
- `UPDATES_OPT_IN=1` (the F-Droid build, see `android/fdroid/README.md`) keeps `RemoteUpdates` but defaults `mobileAutoUpdate` to off, and `startUpdater` makes no background requests while it is off. Manual Update still checks. Don't add update traffic that bypasses `scheduledCheck` in `updater-service.ts`.
- The APK's `versionName`/`versionCode` derive from `package.json` `version` in `android/app/build.gradle.kts`. Never hardcode them there; bump `package.json` (pre-push and the Android workflow check it against the branch / `build(vX.Y.Z)` commit).

## Supported Formatting in WYSIWYG

- **CommonMark** — via `@prosekit/basic`
- **GFM** — via `@prosekit/extensions` (tables, strikethrough, task lists)
- **Autolinks — scheme-only, two layers** (upstream fuzzy autolinking is deliberately disabled):
  - Parse-time: markdown-it runs with `linkify` OFF (`editor-markdown.ts`). Upstream linkify treats bare `name.tld` as a domain (`.md` is Moldova's ccTLD → "AGENTS.md" became a link).
  - Editor-time: `src/plugins/link-autolink.ts` adds scheme-strict rules: URL + space (input rule, re-inserts the space itself — matching a rule skips PM's default insertion), URL + Enter (enter rule), and pasted URLs.
  - Gotcha: `@prosekit/basic`'s `defineBasicExtension()` unions `defineLink()`, which silently includes ProseKit's fuzzy autolink rules despite its `.d.ts` type claiming spec+commands only. The app therefore uses `src/config/prosekit-basic.ts` — same composition, link contributes spec+commands only. Don't switch back to `defineBasicExtension()` without re-checking typing behavior of bare domains.
- **Markdown alerts** (`> [!NOTE]`, `> [!WARNING]`, etc.) — custom `$remark` + `$nodeSchema` in `src/plugins/alert.ts`
  - Transforms MDAST blockquote nodes with `[!TYPE]` prefix into custom `alert` nodes
  - Renders as `<blockquote class="book-hint TYPE">` in the editor
  - Serializes back to `> [!TYPE] ...` syntax
  - Supported types: note, tip, important, warning, caution, info, success, danger
- **Collapsible `<details>`** — node in `src/config/editor-schema.ts`, view in
  `src/plugins/details.ts` (registered in `editor-config.ts` as `detailsView`).
  The summary text and the open state live in node **attrs** (`title`, `open`);
  there is no child node for them, so the view toggles with `setNodeMarkup` and
  never lets the browser's native summary toggle through — a DOM-only toggle is
  reverted on the next state update. Parsed from either dialect (raw HTML or the
  Hugo Book shortcode) in `fixBlockChildren`.
  The pencil starts a rename that swaps the title span for a real `<input>`
  (Enter commits, Esc/blur cancels). Do NOT go back to a contenteditable
  summary: ProseMirror owns contenteditable inside the editor — it is reset on
  re-render and typing is swallowed as caret moves — and the click that would
  place the caret also toggles the panel.
  The node spec sets `isolating: true` so coordinate→block lookups (the drag
  "+" handle) stop at the panel instead of walking into children that have no
  box while collapsed — without it the handle never appears over a closed
  details. Isolating also blocks the stock `lift`, so toggling off unwraps by
  hand in `wrapInDetailsCommand` (`tests/markdown/details-toggle.test.ts`).

### Input rules must be anchored at both ends

The blockquote rule lives in `src/config/blockquote-input-rule.ts` because
ProseKit's stock one ships `/^>\s/`, which misfires badly:
`prosemirror-inputrules` matches against the **last 500 characters before the
caret**, so `^` is the start of that sliding window (not of the textblock), and
the missing `$` lets anything follow the `> `. Net effect: a `>` typed
mid-paragraph ("Preferences > Storage") turned the paragraph into a blockquote
~500 characters later, exactly when the window slid onto it, deleting the `>`.
Any new input rule needs **both** anchors (`^…$`), and only the characters that
must be directly behind the caret — see
`tests/input-rules/blockquote.test.ts`.

### Block / syntax feature requests — verify standard markdown first

When a requested change involves **block or syntax behavior** (e.g. lists inside
table cells, block content where the schema only allows inline, new rendering
syntax), first check whether **standard markdown** (CommonMark + GFM, the
formats the repo targets) supports it before implementing. GFM table cells, for
example, only contain inline content — lists or other block nodes inside a cell
are not valid standard markdown. If the request isn't supported by standard
markdown, **warn the user** and confirm they still want it (or a non-standard
extension) before writing code. Do not silently implement non-standard
extensions, and do not work around the schema limit with lossy rewrites
(flattening lists to literal bullet characters, etc.) without asking first.

## Clipboard / Paste

- ProseKit clipboard extension (via `@prosekit/extensions`)
- Handles VS Code paste detection (code block with language)
- Handles Google Docs multi-table paste (strips `docs-internal-guid` wrapper)
- If rich paste formatting is still lost, add a `$prose` plugin with turndown HTML→Markdown conversion

## File Clipboard Invariants (Ctrl+X / Ctrl+V in the explorer)

The explorer's file clipboard (`src/stores/file-clipboard.ts`) is separate from
the OS/ProseMirror clipboard and owns **moving whole pages**, not text. It is
in-memory on purpose — the durable half of a cut is the pending Delete op it
queues, so a cut page stays visible (struck through) until it is pasted
somewhere or flushed. Carried contents deliberately do NOT survive a reload.

1. **Who owns `Mod-x` / `Mod-v`:** inside the document the ProseKit keymap
   (`src/plugins/keyboard.ts`) owns both — `Mod-x` cuts the block, `Mod-v`
   pastes the carried *file contents* at the caret (`features/file-clipboard-
   paste.ts`) and returns `false` when the clipboard is empty so ordinary OS
   paste falls through. Never return `true` unconditionally there: that would
   swallow every normal paste.
2. **In the tree, `Ctrl+X`/`Ctrl+V` belong to `SidebarController#onKeydown`**,
   not to a document-level listener. The tree is a focusable list, so the
   shortcut must resolve against the focused row (`focusedPath()`, falling back
   to the open document) — a global handler would either fight the document's
   own Mod-x/v or act on the wrong path. This is the one place a keydown is
   handled locally; it is scoped to the sidebar element, which keeps the
   "no global bindings outside keyboard.ts" rule intact.
3. A paste rebuilds a pending **Create** (in a folder target / next to a page
   target), keeping the original name unless it is taken, seeding both the new
   `Page` body and its baseline — otherwise the new file diffs as one huge
   change. The clipboard clears after a successful paste.

## Sidebar search is block-level

Results are per **block**, not per file. `src/utils/content-search.ts::extractHits`
splits the body into paragraphs/headings/list items/table rows/code fences,
strips markdown through markdown-it (`markdownToText`) and records the heading
trail; providers return `hits: { text, headingPath }[]` (older remote servers
may still send `snippets`, mapped by `hitsFromSnippets`).

Clicking a hit passes its `blockText` through `AppEvent.Navigate` to
`EditorController.scrollToText`, which locates the block in the ProseMirror
document (`src/features/search/doc-search.ts`) and selects/flashes the exact
range. Do **not** reintroduce DOM text walking (`cleanMarkdown`,
`document.querySelector(".ProseMirror")`, `posAtDOM`) for search: DOM text does
not match markdown for tables/alerts/code fences, and duplicate snippets then
always land on the first occurrence. The flash is an inline decoration
(`src/plugins/search-highlight.ts`), not a fixed overlay pinned to viewport
coordinates.

For `Ctrl+F` counts/indexing, `src/bridge/find.ts` uses the same doc search via
`getEditorView()`; source mode still scans the textarea.

`.book-layout` (the app's document scroller) is looked up in exactly one place —
`src/utils/scroll.ts::scrollContainer()` — and its visible-band math lives there
(`scrollSpanIntoView`, `centerSpan`, `scrollMainTo`). Don't re-query it with
`document.querySelector` in controllers/plugins/stores.

## File jumper / stepping hotkeys

- `Ctrl/Cmd+Shift+Space` → `AppEvent.FileJumpRequested`-style overlay picker
  (`src/features/file-jump.ts`): recents lead, then every tree path in explorer
  order (`flattenTreeOrder()`), fuzzy-filtered (`src/utils/fuzzy.ts`). Loaded
  lazily from the `globalKeyBindings` entry, so the picker costs nothing until
  it is used.
- `Alt+↑` / `Alt+↓` → `AppEvent.FileStepRequested` with `delta` ∓1: step through
  documents in explorer order with wrap-around. Both are registered in
  `globalKeyBindings` with an `isTextEntry()` guard so typing is unaffected.
- The jumper's own key handling is bound to **its overlay element**, never to
  `document` — the rule against global listeners still holds.

## Markdown compat (serializer dialect)

`prefsStore.compatGithubAlerts` / `compatRawHtml` are read **live** inside the
serializer functions in `src/config/editor-markdown.ts`, so flipping a pref
changes what the next save writes without rebuilding the bridge. Keep it that
way — do not snapshot them at bridge construction. The `markdownCompat`
preset only pins the two flags (General ▸ Syntax); it is never consulted by the
serializer itself.

- `details` writes raw `<details><summary>…` when `compatRawHtml` is on, and
  Hugo Book's `{{% details title="…" [open=true] %}}` when off. Both dialects
  parse back into the same node, so switching is not lossy.
- The blank line after `<summary>` is load-bearing: without it markdown-it keeps
  the whole block as one HTML block and the body does not survive as paragraphs.
- `alert` writes `> [!NOTE]` only when `compatGithubAlerts` is on; `divCenter`
  drops its `<div align="center">` wrapper when `compatRawHtml` is off.

## Hugo Shortcodes — Decoration + Text Handler Override

Shortcodes use `src/plugins/shortcode.ts`:

1. **`$prose` decoration plugin** (`shortcodeDecoration`): Styles `{{<...>}}` / `{{%...%}}` text patterns as styled badges. Uses a stack-based approach to match opening/closing shortcode pairs and adds `.shortcode-body` decoration to content between them. Uses a local regex instance to avoid `lastIndex` conflicts.

2. **Text handler override** in `editor_controller.ts` config: Overrides the `text` handler via `remarkStringifyOptionsCtx`. For text nodes containing `{{`, returns the raw value directly (skipping `state.safe()`), preventing `[` from being escaped to `\[`. This avoids `$remark` race condition issues since it's applied in the config callback.

Regex (decoration): `/\{\{(<|%)\s*\/?\s*(\w+(?:\.\w+)?)((?:\s+(?:"[^"]*"|\[[^\]]*\]|\S+))*)\s*[>%]\}\}/g`

Supported syntax:

| Part | Class | Style |
|---|---|---|
| Shortcode tag | `.shortcode-tag` | gray border, monospace |
| Content between paired tags | `.shortcode-body` | subtle blue background |
| `{{< param ... >}}` | `.shortcode-param` | teal border |
| `{{< details ... >}}` / `{{< /details >}}` | `.shortcode-detail-tag` | blue border, bold |
| `{{% ... %}}` | `.shortcode-percent` | purple border, italic |

## Backend Compatibility

Only backend: **Hugo + Hugo Book theme** (v0.14.0)

- Formatting table in `content/docs/backends.md`
- Hugo Book shortcode reference: <https://book.alxs.dev/docs/content/shortcodes/>
- Hugo shortcode reference: <https://gohugo.io/content-management/shortcodes/>

## Inline / Floating Element Patterns

When rendering popups, pickers, or floating UIs that must anchor to a ProseMirror position:

### Slash Menu (custom `SlashView`)

The `/` slash menu is implemented as a custom ProseMirror plugin view in
`src/features/block-edit.ts` (`SlashView` class).

The slash menu mounts its DOM element to `#inb4doc-editor` (the
`view.dom.parentNode`) in the constructor. Positioning uses
`view.coordsAtPos()` converted to container-relative coordinates by
subtracting the parent element's `getBoundingClientRect()`.

**Key flow:**

1. `SlashView.update()` calls `#detectAndShow()` on every state update
2. `#detectAndShow()` checks if the cursor is in a paragraph/heading and the text starts with `/`
3. If matched, `show()` sets `data-show="true"` and `#positionMenu()` sets `left`/`top`
4. Arrow keys navigate items; Enter executes; Escape hides

**Important:** All coordinates from `view.coordsAtPos()` are viewport-relative.
When positioning inside a `position: absolute` container, subtract the
container's `getBoundingClientRect()` to get container-relative values.

### Block Handle (custom `BlockHandleView`)

The drag handle (`+` and `grab` icons) is implemented as a custom ProseMirror
plugin view in `src/features/block-edit.ts` (`BlockHandleView` class).

It mounts to `#inb4doc-editor` (`view.dom.parentNode`). The handle only
appears when the cursor is at the start of an empty paragraph at depth 1
(not inside a table cell). Positioning converts viewport coordinates to
container-relative via `parentRect`.

### ProseMirror Plugin with `handleDOMEvents`

For user interactions on specific nodes (e.g., double-click on an image), use a `Plugin` with `props.handleDOMEvents`:

```ts
new Plugin({
  key: new PluginKey("my-handler"),
  props: {
    handleDOMEvents: {
      dblclick: (view, event) => {
        const target = event.target as HTMLElement;
        const el = target.closest("[data-my-attr]");
        if (!el) return false;
        const pos = view.posAtDOM(el, 0);
        // dispatch custom event or open a popup
        view.dom.dispatchEvent(new CustomEvent("my-custom-event", {
          bubbles: true, detail: { pos, ... }
        }));
        return true;
      },
    },
  },
})
```

Listen for the custom event on `view.dom` in the component that manages the popup. This decouples the ProseMirror plugin from the UI code.

### Avoiding Position Flash

When a floating element transitions from hidden to shown, it may briefly appear at (0,0) before repositioning. To prevent this:

1. Set CSS `left`/`top` BEFORE setting `data-show="true"` using `view.coordsAtPos(pos)` converted to container-relative coordinates
2. Set `data-show="false"` on the element until coordinates are computed, then set to `"true"`

## Bundle Analysis

To analyze bundle size and find bloat:

```bash
bun build src/app.ts --outdir /tmp/analyze --minify --metafile-md=/tmp/analyze/report.md
```

This generates an LLM-friendly markdown report with largest modules, dependency chains, and optimization opportunities. Use `--splitting` to see lazy chunk breakdowns. The JSON version (`--metafile=meta.json`) works with tools like `esbuild-visualizer`.

### Known size issues

| Asset     | Size           | Cause                                                                                                                                  |
| --------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `app.js`  | ~1.3 MB initial | ProseKit + ProseMirror                                                                                                                 |
| `app.css` | 1.5 MB         | `katex/dist/katex.min.css` has `@font-face` blocks → Bun inlines all woff2/woff/ttf fonts as base64 data URIs (~60 font files, 1.2 MB) |

## Playwright Testing

For any behavior that depends on the real app runtime (Stimulus connect timing, view switching, providers, SVG/browser rendering), use **Playwright + Chromium** against the built app. Do not rely on happy-dom-style mocks for these — DOM-lite environments hide runtime errors that a real browser surfaces as `pageerror`/console errors.

### Tooling

- devDeps: `@playwright/test` + `@playwright/browser-chromium`.
- Chromium binary: `bun x playwright install chromium` (the browser-chromium package does not auto-install; the postinstall is blocked by bun by default).
- **Browser location:** always install with `PLAYWRIGHT_BROWSERS_PATH=0 bun x playwright install chromium` so the binary lives in `node_modules/playwright-core/.local-browsers/` instead of `~/.cache/ms-playwright` (which gets wiped). The `PLAYWRIGHT_BROWSERS_PATH` env var is read at module load, so it must be set before `@playwright/test` is imported.
- **Shared bootstrap:** standalone scripts should `import { chromium } from "../e2e/launch"` (re-exported from `e2e/launch.ts`), which sets `PLAYWRIGHT_BROWSERS_PATH` to the project-local install before dynamically importing `@playwright/test`. Do not `import` `@playwright/test` directly in scripts — `playwright.config.ts` is **not** loaded for standalone `bun e2e/<test>.ts` scripts (it only applies to `bun playwright test`).
- Test server: `bun lib/serve.ts` serves the built `public/` and reads content from `../../content`.

### Port convention

Use a **distinctive, far-from-common port** so the test server never collides with a dev server or anything already bound. The canonical test port is **`32600`** — memorable as "big far clear". Common ports (3000, 5173, 8080) are frequently already taken; check with `curl -s -o /dev/null -w "%{http_code}" http://localhost:32600/` before assuming the server is up.

### Workflow

```bash
bun lib/build.ts                              # build the app into public/
PORT=32600 bun lib/serve.ts &                 # serve it (background)
bun e2e/<test>.ts                             # run a Playwright script (top-level await OK)
```

### Script template

```ts
import { chromium } from "../e2e/launch";

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

const errors: string[] = [];
page.on("console", (m) => { if (m.type() === "error") errors.push("console: " + m.text()); });
page.on("pageerror", (e) => errors.push("pageerror: " + e.message));

await page.goto("http://localhost:32600/", { waitUntil: "load" });
await page.waitForTimeout(3000); // let the app boot + controllers connect

// ... interact with the real DOM ...
await page.screenshot({ path: "/tmp/opencode/out.png" });
console.log(JSON.stringify(await page.evaluate(() => { /* inspect state */ }), null, 2));
console.log("ERRORS:", errors);
await browser.close();
```

### Gotchas

- **Always capture `console` errors + `pageerror`** — the root cause usually shows up there (e.g., a thrown TypeError in an async handler that a happy-dom test never executes).
- Locate interactive elements by their rendered label/`data-action` (`#menu-panel-2 [data-action="menu-item"]`), not by guessing selectors.
- Wait generous boot time after `goto` — the app is a large bundle and controllers connect asynchronously.
- Use `page.evaluate` with `getComputedStyle`/`getBoundingClientRect` to verify *visible* state, not just DOM presence (an element can exist with `display: none`).
- Keep throwaway repro scripts in `/tmp/opencode/`; keep reusable checks in `e2e/`.

### Cache / connection injection

The app's **remote connection store defaults to `localhost:3000`**. To point a Playwright session at the e2e server, the connection must be seeded in `localStorage` **before the app bundle runs** — use `page.addInitScript`, not `page.evaluate` after `goto` (the app reads it during boot):

```ts
await page.addInitScript(() => {
  localStorage.setItem("inb4doc:connections:0", JSON.stringify({ host: "localhost", port: 32600 }));
});
```

- Storage keys are namespaced `inb4doc:<type>:<id>` (see `src/services/storage.ts` `entityKey()`). The connection key is `inb4doc:connections:0` — `STORE_CONNECTIONS = "connections"` (`src/config/storage-keys.ts`) and provider id `0` (the single remote provider).
- Pending ops persist under `inb4doc:pending-ops:<providerId>/<path>` (`STORE_PENDING_OPS`, per-path entries). Useful to inspect `localStorage` in `page.evaluate` to confirm an op was queued without waiting for UI.
- The served content repo is `../../content` relative to the editor. After an edit, re-read the file with `page.request.get("http://localhost:32600/content/<path>.md")` to assert what actually hit disk (e.g., title persisted in frontmatter).

## Template HMR (Hot Module Replacement)

When a controller's template file (Eta) or the controller itself is edited, the build produces a new chunk. The SW detects the change, activates, and calls `registry.swap()` to re-import the controller module. `ModuleRegistry.swap()` unloads the controller identifier, re-imports the module, and re-registers the class.

Controllers do **not** implement `refresh()` — view components are re-mounted and call `load()` again on the next activation with fresh data.

**Sidebar decoupling**: `NavigationService` and `SidebarController` are fully decoupled via the event bus. The sidebar self-sources its data on each load (from `treeStore`, `pendingOpsStore`, provider-store, and `getCurrentPath()`), and its actions emit `AppEvent.Navigate` / `AppEvent.Sidebar*Requested` events that `NavigationService` handles. `NavigationService.loadSidebar()` is purely a re-render trigger (`AppEvent.SidebarReload`). Do NOT reintroduce direct sidebar references into services.

### Pending Image Lifecycle

Pending images (unflushed) are tracked in `ImageRegistry` with `pendingByDir`. They appear in `getAllImages()` alongside known (committed) images. When discarded or deleted:

- **Discard All** must call `imageRegistry.removeAllForDir(dir)` (added in `CacheManagementService.onDiscardAll`)
- **Single delete** via Image Manager must call `imageRegistry.removePending(id)` (handled in `deleteImage()` for names starting with `pi-`)
- **Flush** calls `commitPending(dir)` which uploads the file, builds the URL map, then removes from registry

## Preferences window (tabs / mobile screens)

`src/config/enums/prefs-section.ts` owns the four sections (`General`,
`Editor`, `Navigation`, `Storage`). They render from one place —
`src/components/ui/prefs-panes.ts::buildPrefsPanes()` — so the desktop tabbed
dialog and the mobile per-section screens can never drift apart.

- Desktop: `AppEvent.PrefsOpened` → `openPrefsWindow(section)` renders all four
  panes in one centered **window** (see "Mini windows" below);
  `PrefsController.switchTab` toggles `[hidden]` and `is-active` — no re-render
  (that would drop focus). The window re-renders only when a window stacked on
  top of it closes (`AppEvent.WindowResumed`), so the Storage pane's backend
  label stays honest after a storage-backend change.
- A menu may own its own trigger via `[data-menu-mount]` + `[data-menu-trigger]`
  (see `TopbarController.createOwnTriggerMenus`). The trigger must be a SIBLING
  of the mount, never a child: `Menu.build()` replaces the mount's `innerHTML`
  with the panel and would delete a nested trigger.
- Mobile: the `prefs` fullview first renders a menu of sections; picking one
  pushes that section's screen (`PrefsController.openSectionValue`). Leaving the
  view resets it to the menu (see `watchViewChanges()`).
- Every field change funnels through `src/components/ui/prefs.ts` (shared by
  both surfaces) and emits an AppEvent so consumers update live.
- The project scope picker (Navigation) is **badges + a paginated table**, never
  a growing radio list: `PROJECT_BADGE_LIMIT` root folders get a badge (after
  "Show all"), and everything else lives in the table behind the "More…" badge
  (`PROJECT_PAGE_SIZE` rows per page, rows pre-rendered and toggled by
  `PrefsController.showProjectPage`). Selecting any option applies the scope
  through `onPrefsRootScopeChanged`, marks the badges/rows `is-active`, collapses
  the table and closes the preferences surface so the retargeted tree shows.
  Do not reintroduce a full list of radio rows — the content root can hold any
  number of top-level folders.
- **Starring is not selecting.** The star column toggles
  `prefsStore.pinnedProjects` only; it must never write `rootScope` or emit
  `RootScopeChanged`. Keep the row's `click` action on the name/pages cells (not
  the `<tr>`) and guard `projectRowKey` against events from the pin button, so a
  star click/Enter cannot bubble into scope picking. Pins are an array and
  persist across window reopens; starring several in a row is supported.
  Pinned-first sorting applies to the **badge row** only — the "More…" table
  stays alphabetical, and `redrawProjectPicker` restores the pane/table scroll,
  the open page and the focused star after the pane is rebuilt.
- The sidebar's "Filters" button opens the same window on `PrefsSection.Navigation`
  (`AppEvent.PrefsOpened` carries `{ section }`), so there is exactly one
  navigation-preferences UI.

## Mini windows (window-service)

Every floating secondary surface that is **not** a modal dialog — Preferences,
About, the storage-backend picker, the image manager — is a *window* owned by
`src/services/window-service.ts`. They must all be opened through
`openWindow(id, payload, { title, … })`; do not add a bespoke overlay or call
`openDialog()` for them (dialog-service stays for true modals: confirm, prompt,
create, link, …).

- **One chrome for all of them.** The manager renders
  `templates/views/window/window-frame.eta` (`.window-box`: header + X, body,
  action row) and mounts `<div data-controller="<id>" data-<id>-payload-value>` in
  `.window-body`. Body templates therefore render **only** their content
  (`templates/views/window/*.eta`) — never their own box/header/footer — and width
  tweaks live in `src/styles/ui/window.css` as `.window-box.<boxClass>` rules.
- **The stack is what makes navigation work.** Windows form a stack in one
  `#inb4doc-window-overlay`; only the top layer is visible, the parents keep
  their DOM and Stimulus controllers. So a window opened *from* another window
  returns to it on Cancel/Accept/Escape/backdrop — Preferences → Storage →
  Change… → Cancel lands back in Preferences, on the section the user was
  reading. A window opened on its own has no parent and simply closes: callers
  need no special case.
- **Promise semantics mirror dialog-service.** `handle.promise` resolves with
  `dialog:confirm`'s detail (or whatever a `listeners` option closes with) and
  `null` on cancel/dismiss. `handle.layer` is the mounted frame; `handle.close()`
  dismisses it programmatically.
- **The frame's buttons are the manager's, not the body's.** They live outside
  the body controller's Stimulus scope, so a `data-action="click-><id>#close"`
  on them silently does nothing: they carry `data-window-action="close|cancel|
  accept"` and `window-service` owns the click. `close`/`cancel` dismiss with
  `null`; `accept` is forwarded to the body as
  `WindowEvent.AcceptRequest` on the body element, which the manager binds via
  `data-action="window:accept-request-><id>#accept"` — so each window keeps
  deciding what accepting means (and only `"confirm"` windows need an
  `accept()`). Anything a *body* template renders stays a normal `data-action`.
- **Actions**: `mode: "close"` renders a single Close button (Preferences,
  About, images), `mode: "confirm"` renders Cancel + Accept (storage backend).
  The Accept button lives in the frame, so a body controls its enabled state with
  `setWindowAcceptEnabled(el, boolean)` — never by querying the frame's markup.
- **Escape** is owned by `src/plugins/keyboard.ts` (single document keydown
  listener → `AppEvent.Escape`); the manager cancels only the topmost window and
  stays out of the way while a modal dialog is mounted. The native back press
  unwinds dialogs first, then windows (`ShellController.handleBackPressed`).
- Adding a window: a Stimulus body controller extending `BaseDialogController`,
  a body-only template in `templates/views/window/`, a facade calling
  `openWindow()`, and lazily registering the controller in
  `src/controllers/lazy.ts`.

## Mobile dock — two tabs, no FAB menu, no "More" screen

`#dock` renders two **identical** tabs: Files / Editor (`DockController`),
styled by `.dock-item` with no special case for either. The middle tab used to
be a raised circular `.dock-item--fab` that doubled as an "add block" trigger;
that duplicated the edit-toolbar's "+", so both the FAB chrome and its insert
menu are gone. A third "More" tab used to open a fullview of secondary actions —
it is gone too, because the mobile topbar's **File ▸** dropdown now carries what
it did as `View ▸` (screens, panels) and `More ▸` (Disk Stats, Meta Panel, Image
Manager) submenus, with Preferences and About as their own entries. Do not
reintroduce any of them: secondary screens have exactly one entry point, the
`file` menu registry (`src/config/menu-definitions.ts`), and the pending-changes
badge lives on the Files tab (the Files screen also has the Review / Save row
below "+ New").

## Native "back" press (host → JS contract)

The Android system back press / gesture goes through
`window.inb4docUI.handleBack()` (declared in `src/bridge/interface.ts`, mounted
by `exposeHostApi()` for every host). It returns **true** when the app consumed
the press and **false** when nothing was left to unwind — then the host falls
back to in-page history and finally exits (`WebViewActivity.onBackPressed`).

The decision lives in `ShellController.handleBackPressed()`, which unwinds
**exactly one layer per press**, innermost first:

1. an open state-driven dialog (`closeTopDialog()` in dialog-service),
2. the topmost window (`closeTopWindow()` in window-service — a parent window
   below stays open),
3. an open menu/dropdown (`closeTopMenu()` in `components/ui/menu`, or
   `closeTopNavMenu()` for the edit-toolbar "+" drill-down — it steps out of a
   submenu level first, then closes),
4. anything a controller owns via `AppEvent.BackRequested` (payload
   `{ handled: boolean }` — a pushed preferences section steps back to the
   preferences menu, the Files multi-select mode exits selection; the handler
   sets `handled = true`),
5. the fullview itself — **every** fullview (Files included) goes straight to
   `editor`. There is no intermediate "More" screen any more, so one press
   always lands on the editor.

Only when the editor is already frontmost does it return false, so a press can
never quit the app from a subscreen — it walks back to the editor first, and the
next press exits. Add new unwinding steps as `AppEvent.BackRequested`
subscribers, never by teaching the host about app views.

**Browser / PWA** have no bridge, so session history feeds the *same* unwinder.
`services/back-service.ts` owns the one handler registration (the host bridge
and history both call `handleBack()`); `services/ui-history-service.ts` owns the
browser side:

- While at least one layer is open it keeps **one** extra history entry on top
  of the document. Layers report counts by source — `view` (shell, from
  `ViewChanged`), `menu` (Menu.open/close), `nav-menu` (NavMenu.open/close,
  the edit-toolbar "+"), `dialog` (dialog-service), `window` (window-service) —
  so a window stack still needs one Back per window.
- A user Back pops that entry, calls the shared `handleBack()`, and re-pushes the
  entry when anything is still open; closing the last layer ourselves pops it
  (on a macrotask, so a `replacePath` that follows the close wins —
  `setBeforePathReplace` releases the sentinel instead of popping it). Do not
  add another `popstate` listener (e.g. in `features/navigation.ts`): it would
  navigate away from the layer the shell is still unwinding. URL-only
  Back/Forward goes through `AppEvent.HistoryNavigate`, which loads the document
  without pushing a duplicate entry.
- It is **browser-only** (`usesBrowserHistory()` in `src/utils/url.ts`). Native
  hosts (Android WebView included) reach the app at a fixed shell URL and send
  back presses through the bridge; calling `pushState`/`back()` there made
  `popstate` re-navigate to the previous (or home) document, so tapping a file
  on mobile appeared not to open it.
- A switch to the editor that is part of opening a document must carry
  `ViewChanged { reason: "document" }`. The shell then *adopts* the layer's
  history entry (`markDocumentSwitch()` → `markDocumentPathAdopted()` →
  `replacePath` in `navigate()`) instead of popping it. Calling `history.back()`
  next to the navigation's `pushState` races the traversal and pops the document
  that was just opened. Emit that reason from any path that switches to the
  editor before emitting `AppEvent.Navigate` (view-service's Navigate listener,
  the shell's first-page / dir-index / shared-doc handlers).

## Bottom-strip clearance (desktop)

`#edit-toolbar` lives inside `#dock`, which is a **sibling** of `.book-layout`
(see `shell.eta`) — so any clearance rule written as
`.book-layout:has(#edit-toolbar…)` silently never matches and nothing reserves
space (the fixed strip then covers `.editor-statusbar` and the navigator's
"+ New"). Always drive it from `#app`, the shared ancestor:

```css
.desktop-layout.block-handle-narrow
  #app:has(#edit-toolbar:not([hidden])):not(:has(#edit-toolbar.is-follow-mode))
  .book-layout { padding-bottom: var(--edit-toolbar-clearance, 0px) }
```

Two more things follow from that shape:

- The columns (`.book-leftpanel`, `.book-rightpanel`, `.book-leftpanel
  .sidebar-wrapper`) carry an explicit `height: var(--vp)` in the critical
  layout, so the flex parent's padding cannot shorten them — they need
  `height: calc(var(--vp) - var(--edit-toolbar-clearance, 0px))` too.
- Do **not** re-offset the sticky status bar (`bottom: <clearance>`): it stacks
  with the parent padding and leaves a dead gap. The padding alone puts it
  flush above the strip.
- Always give the custom property a fallback (`0px`): the var is only defined
  in the contexts where the strip is actually displayed, and an unresolved
  `calc()` would drop the column height to `auto`.

Follow mode (`.is-follow-mode`) is excluded on purpose: there the strip is a
popover anchored at the caret, not a bottom bar.

## New files are named by their first `# heading`

"New" (File ▸ New and the Files screen's "+ New") no longer asks for a name: it
creates the page under a throwaway three-word slug (`quiet-river-stone`) with an
empty `#` heading, focuses it, and `src/features/auto-name.ts` renames the file
to whatever the user types in that heading (debounced 1.2s, through
`NavigationService.renameTo`).

- **Where it lands**: the project scope selected in Preferences ▸ Navigation
  (`prefsStore.rootScope`), else the vault root. Do not derive the folder from
  the currently open document — on boot that is whichever page the initial-path
  resolver picked, so new files appeared under an arbitrary directory. A
  folder-specific "New…" is the explorer row's context menu
  (`SidebarNewItemRequested`, which carries `parentPath`).

- The empty heading shows a gray **decoration-only** prompt
  (`plugins/auto-title-placeholder.ts`, styled in `styles/editor/editor.css`).
  It is never serialized and disappears on the first typed character; it is
  gated on `isAutoNamed`, so an empty heading in an ordinary document stays
  plain. `EditorController.focusFirstHeading()` places the caret in it after
  `createQuickPage` finishes navigating.

- Only files created this way auto-rename — `markAutoNamed(path)` records them
  and any explicit rename clears the mark. Never infer a name for a file the
  user named themselves.
- **Saving settles the debounce.** Ctrl+S (`saveCurrentFile`) settles the rename
  before it chooses between "flush pending ops" and "write the open file", and
  `flushDirtyFiles()` flushes the 300ms dirty body timer first, then runs its
  `setBeforeFlush` hook (`ShellController.settleAutoRename`). So a Save pressed
  inside the 1.2s naming pause writes the title-derived path on the *first*
  save — never content under the old name followed by a still-unflushed Rename.
  `queueRename` folds a pending Edit's body patch into the page before
  reconstructing the op content, so the rename carries the latest text. The
  marker only moves after `renameTo` reports success (a taken target keeps the
  old name and retries on a later save), and `renameTo` re-keys the cached page
  instead of dropping it so the pending Create keeps its parsed
  frontmatter/baseline for that write.
- Deleting or omitting the heading yields nothing: the file keeps its name and
  the explorer's **… ▸ Rename** is the only way forward. Do not fall back to the
  slug, and do not wipe the name when the heading disappears.
- An inferred name must never clobber: `renameTo` bails when the target path is
  taken.

## Explorer row actions

The `…` menu on every row carries Duplicate and Clear content alongside Delete.
Both are **pending ops** (a `queueCreate` per copy, an Edit with an empty patch
for a clear), so they appear in Pending Changes and only reach disk on a flush —
the same guarantee Delete gives. Duplicating a folder copies its `_index` and
every descendant; clearing a folder empties its `_index`. Remember that an
empty patch is a valid Edit (use `!== undefined`, never truthiness).

**Renaming a folder is a batch of Rename ops**, one per descendant page, each
carrying `folderRename: <old folder path>` (see `renameFolder`). The marker is
what lets `buildPendingSets` expose `pendingFolderRenameMap` and the explorer
style the old folder row with a `→ newname` badge; don't derive folder renames
from ordinary file renames (moving one file out of a folder looks the same by
path alone). The tree intentionally keeps the old paths until flush (same UX as
file rename), so cache/editor state stays keyed to the readable old path;
typing after the rename must fold into the Rename op's `content` (see
`foldIntoRename`) instead of replacing it with an Edit. On flush the per-file
`renamedPaths` map makes the open document inside the namespace navigate to its
new path.

## Imports never overtake what is already there

`src/features/import-resolve.ts` decides where an imported file lands **before**
anything is written:

- A name owned by a DIRECTORY becomes `<name>-file` — a stable suffix, so later
  imports of the same name land on the same companion file instead of spawning
  `-2`, `-3`.
- A name owned by a FILE is the user's call: replace / append / merge (merge is
  a real `merge3` line merge over an empty ancestor).
- Every import goes through `FileSyncService.importContent()` — a pending Edit,
  never a bare `provider.writeFile`. That is what makes it reviewable and gives
  the changes dialog a real per-line diff; a direct write was invisible and no
  diff was ever shown.

## Sidebar chrome

The sidebar carries no provider/storage chrome — no provider bar, no backend
switch, no live-version link. Anything about *where content lives* belongs in
**Preferences ▸ Storage** (backend + Change…), and project links belong in the
**About** window. The only sidebar toolbar control is the full-width **Filters**
button (`AppEvent.PrefsOpened` → Navigation section); it shows the active
filters as a chip so a scoped/emptied tree never looks like missing content.

## Edit toolbar ordering and placement

The strip order is fixed: history → contextual list/table groups → "+" → **Save
(last, disk icon)**. The disk is the *save/flush* button: it emits
`ToolbarCommand.Save`, which the mutation service maps to `AppEvent.FlushAll`
(the same target as the desktop topbar's flush button), so it writes every
pending change including the open document. It is disabled while nothing is
pending (state comes from `DirtyChanged`, seeded from `pendingOpsStore` at
connect). Placement is a preference (`followCaretToolbar`, Editor section):
when off the strip stays pinned to the bottom even while the OSK is up; when on
it becomes the block-anchored popover (`is-follow-mode`). **Pinning is explicit,
not implicit**: `updateFollowMode()` toggles BOTH `is-follow-mode` and
`is-pinned-mode` from one eligibility check (`isMobileViewport ||
isTabletViewport || isMobileOrTabletUA`), so a touch device is always in exactly
one of the two states. Do not leave "pinned" as merely "absence of follow mode"
— nothing then docks the bar, and the only place it can still appear is the
follow-style placement. Keep the two states driven by the same device test.

**"Is the keyboard open?" is a threshold, never `offset > 0`.** `trackKeyboardOffset()`
(`src/utils/mobile.ts`) measures `window.innerHeight - (visualViewport.offsetTop +
height)`, and the visual viewport is routinely a few px smaller than the layout
viewport even with no keyboard (horizontal scrollbar ~15px, fractional
device-pixel rounding). Testing `> 0` therefore reported "keyboard up" forever
on every eligible device — including desktop browsers in a device simulator —
so the toolbar never left follow mode. It now rounds and clamps anything below
`KEYBOARD_MIN_OFFSET` (80px) to 0; a real OSK is hundreds of px. Use the tracked
offset, never a raw `> 0` comparison, for keyboard-driven behavior.

**Follow mode must not be gated on "useful actions".** The caret-anchored popover
is visible whenever it is following and the anchored block is on screen — do not
require undo/redo availability or contextual list/table actions. A document with
no history yet is not a reason to hide the bar while typing; the old
`hasUsableActions()` gate made the popover appear only after the first edit.

Save/flush placement per surface: **desktop keeps it in the topbar** (the disk
icon now; it used to be a nonsense "sort" arrow); **mobile puts it in the edit
toolbar**, because the mobile topbar's right slot belongs to the File dropdown.

**File menu → single top-right control below the big layout** (1200px, the aside
breakpoint in `lib/style/layout.css` — the app's own definition of "big"):
- ≥1200px: File menu keeps its label slot in the left section, top-right is the
  plain **Save button**. Unchanged desktop behaviour.
- <1200px (tablet band and the mobile dock bar): no room for both, so the File
  menu collapses into one **icon-only dropdown** in the top-right and both the
  left File trigger and the Save button are display:none. Its items come
  straight from the `file` menu registry, which now also carries
  **Save pending changes** (`AppEvent.FlushAll`) so nothing is lost.
- Both trigger shapes are always rendered and the switch is pure CSS (no
  re-render on resize). `Menu.trigger` exists so `TopbarController` can resolve
  an Alt+mnemonic to the *visible* instance — a mnemonic may map to several
  instances once a menu has more than one trigger shape.
- The own-trigger (`[data-menu-mount]` + `[data-menu-trigger]`) rules: the
  trigger must be a SIBLING of the mount, never a child — `Menu.build()` replaces
  the mount's `innerHTML` with the panel and deletes anything nested — and the
  trigger is icon-only because a "File ▾" label pushed the row past the right
  margin on a 390px phone. The panel + every nested submenu are right-anchored
  in `templates/styles/mobile-dock.eta`.

**While the add-block menu is open the bar must not reposition.** Pressing "+"
closes the OSK, which re-enters `positionPopover()` with `followMode` already
false — `positionPopover()` therefore returns early while `addMenuOpen` and
`setAddMenuOpen(false)` re-runs the layout after close.

## Writing assistance

There is no bundled dictionary: typo highlighting is the browser's. The editor
owns it via `src/plugins/spellcheck.ts` — `spellcheck` + `lang` on
`view.dom`, opt-in languages in `prefsStore.spellcheckLanguages`, and styling
through `::spelling-error` / `::grammar-error`
(`src/styles/editor/spellcheck.css`). Adding features here means adding CSS +
DOM attributes, never a new dictionary.

## Document tabs

`#doc-tabs` (shell.eta, first child of `.book-content`) is `TabsController`
(core-registered), fed by `src/stores/tabs-store.ts`. A `TabGroup` is one strip
of open paths; the app has one editor, so there is one group (`tabsStore`). A
split view would own one `TabGroup` per pane and route `Navigate` to the focused
one — do not grow `TabGroup` into a multi-pane store.

- **Opening is observed, not driven:** the controller adds a tab on
  `SidebarActive` (emitted after a document has loaded). Clicking a tab only
  emits `Navigate`; closing the active tab emits `Navigate` to the neighbour.
  Never navigate from the store.
- **Identity follows the cache:** `movePageState()` (navigation-service) renames
  the tab, `deletePages` closes it (folders close everything under them).
  Folder renames keep old paths until flush, so tabs stay on those too.
- **Visibility** = `prefsStore.showTabs` (Preferences ▸ Accessibility) AND
  ≥768px AND not `isMobileDock()` AND ≥2 tabs. While shown it sets `--tab-bar-h`
  on `#app`; the sticky `.app-toolbar` uses it as `top` (lib/style/layout.css),
  so keep both sticky and in that order.
- Tab lists persist per provider (see Split view ▸ Workspace restore).

## Split view (two editor panes)

View ▸ Split view adds pane **B** beside pane **A** (`services/split-service.ts`).
Each pane is its own `EditorController` (`data-pane="a|b"`, class `.editor-pane`)
with its own ProseMirror state, source textarea, skeleton, current path and tab
strip (`tabsFor(pane)`); B is built at runtime from A's markup pieces, so id-based
CSS selectors are written `:is(#editor-area, .pane-b)` / `:is(#inb4doc-editor,
.pane-b .pane-editor)` — keep that form when adding editor-area rules.

- **`stores/pane-hub.ts` is the only registry.** Exactly one pane is *focused*
  (focus follows `focusin`/`pointerdown` on the pane, strips included). Services
  hold `editorHub.proxy`, a `Proxy` that forwards to the focused pane, so
  `nav.editor.loadContent()` / `cache.editor.getCurrentContent()` act on the pane
  the user is in. Never capture a pane's controller or its elements in a service
  at construction time; ask the hub when you need it.
- **Focus switch = current-document switch.** `NavigationService.syncToFocusedPane`
  adopts the focused pane's path (cache current path, URL, sidebar highlight,
  meta panel, dirty badge, tint) without loading anything.
- **App-wide command subscriptions are registered once**, by pane A's controller
  (toolbar commands, link dialog), and resolve the focused pane per event.
  Subscribing per pane would run every command twice, and a "no editor yet" path
  (`CreateFirstPage`) would fire from the idle pane.
- **Same file in both panes**: the dirty plugin tags `EditorChanged` with `pane`;
  the other pane adopts the text (`adoptPeerContent`) after priming its
  `lastSetContent` with its own serialization of it, so adopting is not an edit
  and cannot echo back. Edits are stored per *path* (pending ops), never per pane.
- **Scrolling**: in split mode `.book-layout` stops scrolling and each pane
  scrolls itself; `scrollContainer()` returns the focused pane then.
- **In-pane views are per pane.** `ViewService` keeps one `PaneViewState` per pane
  (current view, handlers, no-file / empty-folder paths); `st` is the focused
  pane's. `initPane()` binds a pane's closures at setup time via `setupTarget`;
  `syncPanes()` (on `PanesChanged`) builds B's. Phone fullviews exist for pane A
  only (split never coexists with the dock).
- **Narrow windows close the split** (`split-service` media listener, <768px).
- **Workspace restore** (`services/workspace-service.ts`): tab lists, which tab is
  active, split on/off and focus are saved per provider (`STORE_WORKSPACE`) and
  restored after the first document loads. Only paths are stored; vanished paths
  are dropped, and the document the app opened on stays active in A. Persistence
  starts *after* restore reads, so boot cannot overwrite the saved layout.
- Closing B's last tab, or View ▸ Split view again, tears B down; unsaved edits
  are already in the pending ops.
