# F-Droid

F-Droid builds the APK itself from a tagged commit, using a recipe that lives
in **their** repo, not ours. This folder holds the drafts:

| File | Goes to (in fdroiddata) |
|---|---|
| `inb4doc.editor.yml` | `metadata/inb4doc.editor.yml` |

Store text, icon and changelogs are in `app/fastlane/metadata/android/en-US/`.
F-Droid finds them there because the recipe's `subdir` is `editor/android/app`
(the other allowed spot is the repo root), and reads them from the tagged commit. Add
`changelogs/<versionCode>.txt` for every release. Versioning, the release steps
and GitHub signing are in `docs/RELEASE.md`.

## Submitting

1. Tag the release (`build(vX.Y.Z)` on main → the workflow creates `vX.Y.Z`).
2. Fork https://gitlab.com/fdroid/fdroiddata and copy the recipe in.
3. Test locally: `fdroid readmeta && fdroid lint inb4doc.editor && fdroid build -v -l inb4doc.editor`.
4. Open the merge request. Reviewers usually ask follow-up questions there.

## What the F-Droid build changes

- **Opt-in updates.** `UPDATES_OPT_IN=1` sets the editor's "Update
  automatically" preference to off by default. With it off, the updater makes
  no network requests at all. Turning it on (Preferences ▸ General) or pressing
  Update fetches the editor from `UPDATE_BASE` as usual. F-Droid's inclusion
  policy forbids downloading code without the user asking. The GitHub APK
  keeps updates on by default.
- **Unsigned release.** Without `INB4DOC_KEYSTORE`, `assembleRelease` leaves the
  APK unsigned, and F-Droid signs it with its own key.
- **No predep.** The GitHub workflows run predep's `init` stage to copy the
  shared icons from `images/` into `editor/static/`. The recipe does those
  copies with plain `cp` instead, so F-Droid doesn't have to build predep from
  source. If the editor entries of `init` in the root `predep.toml` change,
  update the `cp` lines in `prebuild` to match.

## Bun

Bun itself is MIT-licensed, so the licence is not the problem. The gray area is
how it gets installed. F-Droid wants every build tool to come from Debian or be
built from source. Bun isn't packaged in Debian, and building it from source
needs Zig, LLVM and WebKit's JavaScriptCore, which nobody does on F-Droid's
build server. So the recipe downloads the upstream release binary in `sudo`.
That is tolerated for some toolchains (Node and Flutter recipes do the same) but
is up to the reviewer.

Is the build ready to run without Bun? **Partly; not tested.**

- `lib/build.ts` and `lib/build/*` use no `Bun.*` APIs. Only `lib/dev.ts`,
  `lib/serve.ts` and `lib/chunk-analytics.ts` do, and the APK doesn't need them.
- They are TypeScript run directly and use `enum`s (`lib/build/build-mode.ts`),
  so Node would need `--experimental-transform-types` (Node 22.7+) or `tsx`.
  Node's default type stripping alone can't run them.
- The only lockfile is `bun.lock`. An npm build would need a committed
  `package-lock.json` kept in sync with it.

The bigger scanner issue is the same with Bun or npm. `@farmfe/core` and
Tailwind v4 install **prebuilt native binaries** (Rust) from npm. The recipe
builds the editor in `prebuild` and lists `editor/node_modules` under
`scandelete`, so those binaries are gone before Gradle runs and only
`editor/dist` reaches the APK. Reviewers may still ask about them.

## Update checks

`editor/package.json` `version` is the only version source. There is no second,
stored versionCode. F-Droid's checkupdates can only pull a plain integer out of
a file with a regex. It can't turn `0.0.8` into 800 the way Gradle does, so
`AutoUpdateMode`/`UpdateCheckMode` stay `None`. Each release adds one `Builds:`
entry in fdroiddata (versionName, versionCode from the table in
`docs/RELEASE.md`, tag).

## Worth checking before the MR

- `settings.gradle.kts` lists Google's Maven Central mirror
  (`maven-central.storage-download.googleapis.com`). Make sure `fdroid scanner`
  accepts it. Otherwise the F-Droid build can drop it with a `prebuild` `sed`,
  since `mavenCentral()` stays as the fallback.
- `android:usesCleartextTraffic="true"` is allowed but often questioned. Have a
  reason ready, for example LAN/remote backends.
