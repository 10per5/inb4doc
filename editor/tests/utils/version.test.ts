import { describe, expect, test } from "bun:test"
import { isNewerAppVersion } from "@/utils/version"

describe("isNewerAppVersion", () => {
  test("patch, release and major ordering", () => {
    expect(isNewerAppVersion("0.0.7p24", "0.0.7p23")).toBe(true)
    expect(isNewerAppVersion("0.0.8", "0.0.7p24")).toBe(true)
    expect(isNewerAppVersion("0.0.8p1", "0.0.8")).toBe(true)
    expect(isNewerAppVersion("0.0.7p10", "0.0.7p9")).toBe(true)
    expect(isNewerAppVersion("0.1.0", "0.0.9p99")).toBe(true)
  })

  test("same or older is not an update", () => {
    expect(isNewerAppVersion("0.0.8", "0.0.8")).toBe(false)
    expect(isNewerAppVersion("0.0.7p24", "0.0.8")).toBe(false)
    expect(isNewerAppVersion("0.0.8", "0.0.8p1")).toBe(false)
  })

  test("unknown versions", () => {
    expect(isNewerAppVersion("", "0.0.8")).toBe(false)
    expect(isNewerAppVersion("0.0.8", "")).toBe(true)
    expect(isNewerAppVersion("", "")).toBe(false)
  })
})
