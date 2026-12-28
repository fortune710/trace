import pythonGrammar from "tree-sitter-python/tree-sitter-python.wasm?url&inline"
import javascriptGrammar from "tree-sitter-javascript/tree-sitter-javascript.wasm?url&inline"
import tsxGrammar from "tree-sitter-typescript/tree-sitter-tsx.wasm?url&inline"
import typescriptGrammar from "tree-sitter-typescript/tree-sitter-typescript.wasm?url&inline"
import { beforeAll, describe, expect, it } from "vitest"

import fixtureText from "../../../../backend/device_bridge/fixtures/code_map.json?raw"

import {
  ANALYZER_VERSION,
  isScannablePath,
  loadGrammars,
  MAX_FILE_BYTES,
  MAX_FILES,
  scanFiles,
  type CodeFact,
  type Grammars,
} from "./scanner"

type Fixture = {
  analyzer_version: string
  files: Record<string, string>
  expected: {
    entries: Array<[string, string, number, string | null]>
    frameworks: string[]
    skipped: Record<string, number>
  }
}

const fixture = JSON.parse(fixtureText) as Fixture
const encoder = new TextEncoder()

function sorted(rows: unknown[]) {
  return rows.map((row) => JSON.stringify(row)).sort()
}

function asRows(facts: CodeFact[]) {
  return facts.map((fact) => [fact.kind, fact.path, fact.line, fact.name])
}

let grammars: Grammars

function bytes(dataUrl: string) {
  return Uint8Array.from(atob(dataUrl.split(",")[1]), (character) =>
    character.charCodeAt(0),
  )
}

beforeAll(async () => {
  grammars = await loadGrammars({
    javascript: bytes(javascriptGrammar),
    typescript: bytes(typescriptGrammar),
    tsx: bytes(tsxGrammar),
    python: bytes(pythonGrammar),
  })
})

function scan(files: Record<string, string | Uint8Array>) {
  return scanFiles(
    grammars,
    Object.entries(files).map(([path, content]) => [
      path,
      typeof content === "string" ? encoder.encode(content) : content,
    ]),
  )
}

describe("the desktop code scanner", () => {
  it("is the version the Python scanner is", () => {
    expect(ANALYZER_VERSION).toBe(fixture.analyzer_version)
  })

  it.each(Object.keys(fixture.files))(
    "finds in %s what the Python scanner finds",
    (path) => {
      const result = scan({ [path]: fixture.files[path] })

      expect(sorted(asRows(result.facts))).toEqual(
        sorted(fixture.expected.entries.filter((row) => row[1] === path)),
      )
    },
  )

  it("counts what it skipped and names the frameworks as Python does", () => {
    const result = scan(fixture.files)

    expect(result.skipped).toEqual(fixture.expected.skipped)
    expect(result.frameworks).toEqual(fixture.expected.frameworks)
    expect(result.facts).toHaveLength(fixture.expected.entries.length)
  })

  it("skips files that are too large or not text", () => {
    const result = scan({
      "big.ts": "a".repeat(MAX_FILE_BYTES + 1),
      "latin.ts": new Uint8Array([0x63, 0x61, 0x66, 0xe9]),
    })

    expect(result.facts).toEqual([])
    expect(result.skipped).toMatchObject({ oversized: 1, binary: 1 })
  })

  it("stops at the file limit", () => {
    const files = Object.fromEntries(
      Array.from({ length: MAX_FILES + 2 }, (_, index) => [
        `f${index}.md`,
        "x",
      ]),
    )

    const result = scan(files)

    expect(result.facts).toHaveLength(MAX_FILES)
    expect(result.skipped.limit).toBe(2)
  })

  it("knows which files are worth reading", () => {
    expect(isScannablePath("src/a.tsx")).toBe(true)
    expect(isScannablePath("node_modules/a.js")).toBe(false)
    expect(isScannablePath("a.png")).toBe(false)
    expect(isScannablePath(".md")).toBe(false)
  })
})
