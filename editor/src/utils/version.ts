// App versions as package.json carries them: "X.Y.Z" or "X.Y.Z" + "pN" (patch
// builds, bumped on every build commit). A bare "X.Y.Z" sorts before its first
// patch ("0.0.8" < "0.0.8p1").
function parseAppVersion(v: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:p(\d+))?$/.exec(v.trim())
  return m ? [m[1], m[2], m[3], m[4] ?? "0"].map(Number) : null
}

// True when `remote` is a strictly higher version than `booted`. An unparseable
// booted version (dev/unknown) accepts any parseable remote; an unparseable
// remote (e.g. a deployment from before manifests carried a version) is never
// newer than a known booted one.
export function isNewerAppVersion(remote: string, booted: string): boolean {
  const r = parseAppVersion(remote)
  if (!r) return false
  const b = parseAppVersion(booted)
  if (!b) return true
  for (let i = 0; i < r.length; i++) {
    if (r[i] !== b[i]) return r[i] > b[i]
  }
  return false
}
