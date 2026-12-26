const SENSITIVE_QUERY_PARAMS = new Set([
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "code",
  "password",
  "secret",
  "api_key",
  "apikey",
  "auth",
  "authorization",
  "session",
  "session_id",
  "csrf",
  "csrf_token",
  "key",
  "private_key",
  "client_secret",
])

const SENSITIVE_PROPERTY_KEYS = new Set([
  "password",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "api_key",
  "apikey",
  "secret",
  "authorization",
  "auth",
  "cookie",
  "csrf",
  "csrf_token",
  "private_key",
  "client_secret",
  "payload",
  "diff",
  "proposed_diff",
  "patch",
  "raw_code",
  "source_code",
  "file_contents",
  "body_markdown",
  "prompt",
  "prompt_text",
])

const SECRET_PATTERN =
  /(?:(?:password|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[:=]\s*\S+)|(?:bearer\s+[a-z0-9._-]+)|(?:sk-[a-z0-9]+)|(?:phc_[a-z0-9]+)/gi

const ABSOLUTE_URL_PATTERN = /^https?:\/\/\S+$/i

export const REDACTED = "[redacted]"

function isSensitiveKey(key: string) {
  const normalized = key.toLowerCase()
  if (SENSITIVE_PROPERTY_KEYS.has(normalized)) return true
  return (
    normalized.includes("password") ||
    normalized.includes("secret") ||
    normalized.includes("token") ||
    normalized.includes("api_key") ||
    normalized.includes("apikey") ||
    normalized.includes("private_key") ||
    normalized === "key" ||
    normalized.endsWith("_secret")
  )
}

function redactParams(params: URLSearchParams): boolean {
  let redacted = false
  for (const key of [...params.keys()]) {
    if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) {
      params.set(key, REDACTED)
      redacted = true
    }
  }
  return redacted
}

// What a user searches their own work for is private, and replays record the
// URL of every request.
function redactSearchText(url: URL): void {
  if (url.pathname.endsWith("/api/v1/search") && url.searchParams.has("q")) {
    url.searchParams.set("q", REDACTED)
  }
}

// Password reset and email verification links carry their token in the fragment.
function sanitizeFragment(hash: string): string {
  const params = new URLSearchParams(hash.slice(1))
  return redactParams(params) ? `#${params.toString()}` : hash
}

export function sanitizeUrl(url: string): string {
  try {
    const parsed = new URL(url, typeof window !== "undefined" ? window.location.origin : "https://trace.local")
    redactParams(parsed.searchParams)
    redactSearchText(parsed)
    return `${parsed.origin}${parsed.pathname}${parsed.search}${sanitizeFragment(parsed.hash)}`
  } catch {
    return url.replace(/([?&#](token|code|password|secret|api_key|auth)=)[^&#]*/gi, `$1${REDACTED}`)
  }
}

export function scrubString(value: string): string {
  return value.replace(SECRET_PATTERN, REDACTED)
}

export function sanitizeProperties(
  properties: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!properties) return undefined

  const sanitized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(properties)) {
    if (isSensitiveKey(key)) {
      sanitized[key] = REDACTED
      continue
    }
    sanitized[key] = sanitizeValue(value)
  }
  return sanitized
}

function sanitizeValue(value: unknown): unknown {
  if (value == null) return value
  if (typeof value === "string") {
    // URLs are redacted by parameter name. Other values, including PostHog's
    // "$direct" referrer marker, only need the secret scrubber.
    return ABSOLUTE_URL_PATTERN.test(value) ? sanitizeUrl(value) : scrubString(value)
  }
  if (typeof value === "number" || typeof value === "boolean") return value
  if (Array.isArray(value)) return value.map(sanitizeValue)
  if (typeof value === "object") {
    return sanitizeProperties(value as Record<string, unknown>)
  }
  return undefined
}

export function sanitizeLogAttributes(
  attributes: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return sanitizeProperties(attributes)
}
