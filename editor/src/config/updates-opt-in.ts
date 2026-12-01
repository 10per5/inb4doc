// Opt-in remote updates (UPDATES_OPT_IN=1 — the F-Droid build): automatic
// updates default to off and the updater makes no background requests until the
// user turns them on. Manual Update still checks on demand.
// Its own module (re-exported by @/config) so preferences-store can read it
// without loading the rest of the DOM-reading config into unit tests.
export const updatesOptIn: boolean =
  typeof document !== "undefined" &&
  document.querySelector('meta[name="updates-opt-in"]')?.getAttribute("content") === "1";
