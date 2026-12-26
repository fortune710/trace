import { describe, expect, it } from "vitest"

import {
  REDACTED,
  sanitizeLogAttributes,
  sanitizeProperties,
  sanitizeUrl,
  scrubString,
} from "@/lib/analytics/sanitize"

describe("analytics sanitize", () => {
  it("redacts sensitive query params from URLs", () => {
    expect(
      sanitizeUrl("https://trace.app/auth/callback?token=abc&next=/projects"),
    ).toBe(
      `https://trace.app/auth/callback?token=${encodeURIComponent(REDACTED)}&next=%2Fprojects`,
    )
  })

  it("redacts sensitive params from URL fragments", () => {
    expect(
      sanitizeUrl("https://trace.app/auth/reset-password#token=abc"),
    ).toBe(
      `https://trace.app/auth/reset-password#token=${encodeURIComponent(REDACTED)}`,
    )
    expect(sanitizeUrl("https://trace.app/#features")).toBe(
      "https://trace.app/#features",
    )
  })

  it("scrubs secret-looking substrings including credential assignments", () => {
    expect(scrubString("Authorization Bearer sk-live-secret")).toContain(REDACTED)
    expect(scrubString("password=hunter2")).toBe(REDACTED)
    expect(scrubString("api_key=abc123")).toBe(REDACTED)
    expect(scrubString("access_token: secret-value")).toBe(REDACTED)
    expect(scrubString("prefix password=hunter2 suffix")).toBe(
      `prefix ${REDACTED} suffix`,
    )
  })

  it("redacts the search text of the search endpoint only", () => {
    expect(
      sanitizeUrl("https://api.trace.app/api/v1/search?q=payroll&limit=5"),
    ).toBe(
      `https://api.trace.app/api/v1/search?q=${encodeURIComponent(REDACTED)}&limit=5`,
    )
    expect(
      sanitizeUrl("https://api.trace.app/api/v1/skills/search?q=postgres"),
    ).toBe("https://api.trace.app/api/v1/skills/search?q=postgres")
  })

  it("redacts sensitive property keys and nested values", () => {
    expect(
      sanitizeProperties({
        project_id: "proj_1",
        api_key: "should-not-leak",
        nested: { password: "hunter2", count: 2 },
        message: "password=hunter2",
      }),
    ).toEqual({
      project_id: "proj_1",
      api_key: REDACTED,
      nested: { password: REDACTED, count: 2 },
      message: REDACTED,
    })
  })

  it("sanitizes log attributes", () => {
    expect(
      sanitizeLogAttributes({
        message: "ok",
        token: "secret",
      }),
    ).toEqual({
      message: "ok",
      token: REDACTED,
    })
  })
})
