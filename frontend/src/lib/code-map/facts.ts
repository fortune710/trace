/**
 * What a code map is, without the parser that builds it: the app's main bundle
 * imports this, and only the worker loads the parser.
 */
import type { CodeMapKind } from "../device-tools/protocol"

export const ANALYZER_VERSION = "1"
export const MAX_FILES = 3_000
export const MAX_FILE_BYTES = 256_000

const EXCLUDED_PARTS = new Set([
  "node_modules",
  "vendor",
  "dist",
  "build",
  ".git",
  "_generated",
  "__pycache__",
])
const SOURCE_SUFFIXES = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".json",
  ".md",
])
export type CodeFact = {
  kind: CodeMapKind
  path: string
  line: number
  name: string | null
}

export type ScanResult = {
  facts: CodeFact[]
  frameworks: string[]
  skipped: {
    excluded: number
    oversized: number
    binary: number
    limit: number
  }
}

export function suffix(path: string) {
  const name = path.slice(path.lastIndexOf("/") + 1)
  const dot = name.lastIndexOf(".")
  return dot > 0 && dot < name.length - 1 ? name.slice(dot) : ""
}

export function isScannablePath(path: string) {
  return (
    !path.startsWith("/") &&
    !path
      .split("/")
      .some((part) => part === ".." || EXCLUDED_PARTS.has(part)) &&
    SOURCE_SUFFIXES.has(suffix(path))
  )
}
