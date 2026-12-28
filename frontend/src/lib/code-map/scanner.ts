/**
 * The server's `repository_intelligence/scanner.py`, run on this computer so
 * the code never leaves it. It returns pointers (kind, path, line and name),
 * never source text. Shared examples hold the two to the same results.
 *
 * The Python scanner also records which files import which. No tool asks for
 * that, so it is not ported.
 */
import { Language, Parser, type Node } from "web-tree-sitter"

import type { CodeMapKind } from "../device-tools/protocol"

import {
  MAX_FILES,
  MAX_FILE_BYTES,
  isScannablePath,
  suffix,
  type CodeFact,
  type ScanResult,
} from "./facts"

export {
  ANALYZER_VERSION,
  isScannablePath,
  MAX_FILE_BYTES,
  MAX_FILES,
} from "./facts"
export type { CodeFact, ScanResult } from "./facts"

const FRAMEWORKS = ["next", "react", "convex", "prisma"]

// Python's `\b` counts every letter and digit as part of a word; JavaScript's
// counts only ASCII ones.
const WORD = "[\\p{L}\\p{N}_]"
const ROUTE_PATH =
  /(?:^|\/)(?:api\/.*?\/route|pages\/api\/.*|routes\/.*)\.[jt]sx?$/u
const INTEGRATION = new RegExp(
  `(?<!${WORD})(stripe|posthog|clerk|sentry|resend|openai|anthropic)(?!${WORD})`,
  "giu",
)
const POLICY = /(?:privacy|terms|consent|pricing|refund|delete-account)/iu
const IMPORT = new RegExp(
  `(?<!${WORD})(?:import\\s+.*?\\s+from|require\\()\\s*['"]([^'"]+)['"]`,
  "gu",
)
// Where Python's `splitlines` splits, control characters included.
// eslint-disable-next-line no-control-regex
const LINE_BREAK = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/

/** Each grammar as an address to load it from, or as its bytes. */
export type GrammarFiles = {
  /** Where the parser itself is. Node finds it without being told. */
  runtime?: string
  javascript: string | Uint8Array
  typescript: string | Uint8Array
  tsx: string | Uint8Array
  python: string | Uint8Array
}

export type Grammars = Record<".js" | ".jsx" | ".ts" | ".tsx" | ".py", Parser>

export async function loadGrammars(files: GrammarFiles): Promise<Grammars> {
  const { runtime } = files
  await Parser.init(runtime ? { locateFile: () => runtime } : undefined)

  async function parser(grammar: string | Uint8Array) {
    const created = new Parser()
    created.setLanguage(await Language.load(grammar))
    return created
  }

  const javascript = await parser(files.javascript)
  return {
    ".js": javascript,
    ".jsx": javascript,
    ".ts": await parser(files.typescript),
    ".tsx": await parser(files.tsx),
    ".py": await parser(files.python),
  }
}

function lines(content: string) {
  const split = content.split(LINE_BREAK)
  if (split.at(-1) === "") {
    split.pop()
  }
  return split
}

function walk(root: Node, visit: (node: Node) => void) {
  const pending: Node[] = [root]
  while (pending.length > 0) {
    const node = pending.pop()!
    for (let index = node.namedChildCount - 1; index >= 0; index -= 1) {
      pending.push(node.namedChild(index)!)
    }
    visit(node)
  }
}

type Add = (kind: CodeMapKind, line: number, name: string | null) => void

function scanJavaScript(root: Node, add: Add) {
  walk(root, (node) => {
    const line = node.startPosition.row + 1
    if (
      node.type === "function_declaration" ||
      node.type === "method_definition"
    ) {
      const name = node.childForFieldName("name")
      if (name) {
        add("function", line, name.text)
      }
    }
    if (node.type !== "call_expression") {
      return
    }
    const called = node.childForFieldName("function")?.text
    if (called === "eval" || called === "Function") {
      add("rule_hit", line, called)
    } else if (
      called === "fetch" ||
      called === "axios" ||
      called === "axios.post" ||
      called === "axios.get"
    ) {
      add("outbound_request", line, called)
    }
  })
}

/**
 * Python refuses a block with nothing in it, or a line indented differently
 * from its neighbours. The grammar lets both through.
 */
function isBadlyIndented(node: Node) {
  if (node.type !== "module" && node.type !== "block") {
    return false
  }
  let column = node.type === "module" ? 0 : undefined
  let endRow = -1
  for (let index = 0; index < node.namedChildCount; index += 1) {
    const statement = node.namedChild(index)!
    if (statement.type === "comment") {
      continue
    }
    if (statement.startPosition.row !== endRow) {
      column ??= statement.startPosition.column
      if (statement.startPosition.column !== column) {
        return true
      }
    }
    endRow = statement.endPosition.row
  }
  return node.type === "block" && endRow === -1
}

function scanPython(root: Node, add: Add) {
  const found: Array<Parameters<Add>> = []
  let isRefused = false
  walk(root, (node) => {
    const line = node.startPosition.row + 1
    // The grammar accepts these; Python 3 does not.
    isRefused ||=
      node.type === "print_statement" ||
      node.type === "exec_statement" ||
      isBadlyIndented(node)
    if (node.type === "function_definition") {
      const name = node.childForFieldName("name")
      if (name) {
        found.push(["function", line, name.text])
      }
    }
    if (node.type !== "call") {
      return
    }
    let called = node.childForFieldName("function")
    while (called?.type === "parenthesized_expression") {
      called = called.namedChild(0)
    }
    if (
      called?.type === "identifier" &&
      (called.text === "eval" || called.text === "exec")
    ) {
      found.push(["rule_hit", line, called.text])
    }
  })
  if (!isRefused) {
    found.forEach((entry) => add(...entry))
  }
}

/** Parses the file and frees the tree, which lives outside the JS heap. */
function parse(parser: Parser, content: string, visit: (root: Node) => void) {
  const tree = parser.parse(content)
  if (!tree) {
    return
  }
  try {
    visit(tree.rootNode)
  } finally {
    tree.delete()
  }
}

export function scanFiles(
  grammars: Grammars,
  files: Array<[string, Uint8Array]>,
): ScanResult {
  const facts: CodeFact[] = []
  const frameworks = new Set<string>()
  const skipped = { excluded: 0, oversized: 0, binary: 0, limit: 0 }
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let accepted = 0

  const ordered = [...files].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )
  for (const [path, raw] of ordered) {
    if (!isScannablePath(path)) {
      skipped.excluded += 1
      continue
    }
    if (raw.length > MAX_FILE_BYTES) {
      skipped.oversized += 1
      continue
    }
    let content: string
    try {
      if (raw.includes(0)) {
        throw new Error("binary")
      }
      content = decoder.decode(raw)
    } catch {
      skipped.binary += 1
      continue
    }
    if (accepted >= MAX_FILES) {
      skipped.limit += 1
      continue
    }
    accepted += 1

    const add: Add = (kind, line, name) => {
      facts.push({ kind, path, line, name })
    }
    add("file", 1, null)
    if (ROUTE_PATH.test(path)) {
      add("route", 1, null)
    }
    if (POLICY.test(path)) {
      add("policy_or_disclosure", 1, null)
    }
    if (path.endsWith("package.json")) {
      FRAMEWORKS.filter((name) => content.includes(`"${name}"`)).forEach(
        (name) => frameworks.add(name),
      )
    }
    lines(content).forEach((line, index) => {
      for (const match of line.matchAll(INTEGRATION)) {
        add("integration_reference", index + 1, match[1].toLowerCase())
      }
      for (const match of line.matchAll(IMPORT)) {
        add("import", index + 1, match[1])
      }
    })

    const kind = suffix(path)
    if (kind === ".py") {
      // Python refuses the whole file for a syntax error, byte order mark
      // included.
      if (!content.startsWith("\uFEFF")) {
        parse(grammars[".py"], content, (root) => {
          if (!root.hasError) {
            scanPython(root, add)
          }
        })
      }
    } else if (kind in grammars) {
      parse(grammars[kind as keyof Grammars], content, (root) =>
        scanJavaScript(root, add),
      )
    }
  }

  return { facts, frameworks: [...frameworks].sort(), skipped }
}
