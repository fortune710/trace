/** Parses off the window's thread, so a large folder does not freeze it. */
import pythonGrammar from "tree-sitter-python/tree-sitter-python.wasm?url"
import javascriptGrammar from "tree-sitter-javascript/tree-sitter-javascript.wasm?url"
import tsxGrammar from "tree-sitter-typescript/tree-sitter-tsx.wasm?url"
import typescriptGrammar from "tree-sitter-typescript/tree-sitter-typescript.wasm?url"
import runtime from "web-tree-sitter/tree-sitter.wasm?url"

import { loadGrammars, scanFiles } from "./scanner"

self.onmessage = async (
  event: MessageEvent<{ files: Array<[string, Uint8Array]> }>,
) => {
  try {
    const grammars = await loadGrammars({
      runtime,
      javascript: javascriptGrammar,
      typescript: typescriptGrammar,
      tsx: tsxGrammar,
      python: pythonGrammar,
    })
    self.postMessage({ result: scanFiles(grammars, event.data.files) })
  } catch {
    self.postMessage({ result: null })
  }
}
