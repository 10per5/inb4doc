# Releasing

## Version

`editor/package.json` `version` is the only place to bump. The Android build
derives from it (`editor/android/app/build.gradle.kts`):

| package.json | versionName | versionCode |
|---|---|---|
| `0.0.8` | `0.0.8` | `800` |
| `0.0.8p1` | `0.0.8p1` | `801` |
| `0.1.0` | `0.1.0` | `10000` |

versionCode = `((major*100 + minor)*100 + patch)*100 + N`. Android needs an
integer that only ever goes up. Each part may go up to 99.

Checks:
- `.githooks/pre-push`: on a `vX.Y.Z[pN]` branch, `package.json` must match.
- `build-android.yml`: a `build(vX.Y.Z[pN])` commit on `main` must match
  `package.json`, or the run fails.

## Release steps

1. Bump `editor/package.json` on the `vX.Y.Z` branch.
2. Add `editor/android/app/fastlane/metadata/android/en-US/changelogs/<versionCode>.txt` (e.g.
   `800.txt` for 0.0.8). F-Droid names changelogs by versionCode, not by
   version name. Max 500 characters.
3. Merge to `main` with a `build(vX.Y.Z)` commit. The Android workflow builds
   the signed release APK and creates the `vX.Y.Z` GitHub release.
4. F-Droid: add a `Builds:` entry for the new tag in fdroiddata (see
   `editor/android/fdroid/README.md`).

## Android signing secrets

The workflow signs the release APK with a keystore from repository secrets
(Settings ▸ Secrets and variables ▸ Actions). Without them the APK is unsigned:
the build artifact still uploads, but publishing a GitHub release fails.

| Secret | Value |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | the `.jks` file, base64-encoded |
| `ANDROID_KEYSTORE_PASSWORD` | keystore password |
| `ANDROID_KEY_ALIAS` | key alias inside the keystore |
| `ANDROID_KEY_PASSWORD` | key password |

Create the keystore once and **keep it safe**. Every future update must be
signed with the same key, or Android refuses to install it over the old one:

```bash
keytool -genkeypair -v -keystore inb4doc-release.jks -alias inb4doc \
  -keyalg RSA -keysize 4096 -validity 10000
base64 -w0 inb4doc-release.jks   # → ANDROID_KEYSTORE_BASE64
```

Never commit the keystore (`*.jks` is in `editor/android/.gitignore`).

Local signed build: export the same values as `INB4DOC_KEYSTORE` (path to the
`.jks`), `INB4DOC_KEYSTORE_PASSWORD`, `INB4DOC_KEY_ALIAS`,
`INB4DOC_KEY_PASSWORD`, then run `gradle assembleRelease` in `editor/android`.

F-Droid doesn't use this key: it builds unsigned and signs with its own.
