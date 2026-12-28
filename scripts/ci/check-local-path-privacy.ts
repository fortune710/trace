import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import path from "node:path"

const repositoryDirectory = path.resolve(import.meta.dir, "../..")

async function source(relativePath: string) {
  return readFile(path.join(repositoryDirectory, relativePath), "utf8")
}

function functionBody(contents: string, functionName: string) {
  const start = contents.indexOf(`function ${functionName}`)
  assert.notEqual(start, -1, `${functionName} must exist`)

  const openingBrace = contents.indexOf("{", start)
  assert.notEqual(openingBrace, -1, `${functionName} must have a body`)

  let depth = 0
  for (let index = openingBrace; index < contents.length; index += 1) {
    if (contents[index] === "{") depth += 1
    if (contents[index] !== "}") continue

    depth -= 1
    if (depth === 0) return contents.slice(start, index + 1)
  }

  throw new Error(`${functionName} has an unterminated body`)
}

const desktopProjects = await source("frontend/src/lib/desktop-projects.ts")
const folderPicker = await source("frontend/src/hooks/use-local-folder-picker.ts")
const nativePicker = await source("frontend/src-tauri/src/folder_picker.rs")

assert.doesNotMatch(
  functionBody(desktopProjects, "toProjectResponse"),
  /canonicalPath/,
  "safe project responses must not include canonicalPath",
)
assert.doesNotMatch(
  functionBody(folderPicker, "safeSelection"),
  /canonicalPath/,
  "safe picker selections must not include canonicalPath",
)
assert.match(nativePicker, /pub struct FolderPickerError \{\s*pub code:/s)
const nativeErrorStruct = nativePicker.slice(
  nativePicker.indexOf("pub struct FolderPickerError"),
  nativePicker.indexOf("}", nativePicker.indexOf("pub struct FolderPickerError")) + 1,
)
assert.doesNotMatch(
  nativeErrorStruct,
  /canonical_path|path:/,
  "native picker errors must not serialize paths",
)

const productionFrontendFiles = [
  "frontend/src/lib/desktop-projects.ts",
  "frontend/src/hooks/use-local-folder-picker.ts",
  "frontend/src/lib/local-projects-database.ts",
]

for (const relativePath of productionFrontendFiles) {
  const contents = await source(relativePath)
  assert.doesNotMatch(
    contents,
    /(?:console\.(?:log|warn|error)|telemetry|analytics)[^\n]*(?:canonicalPath|localCanonicalPath|source\.contents)/,
    `${relativePath} must not log or emit local paths or source contents`,
  )
}

// A local folder stays on its computer: a review request names it by fingerprint.
const apiTypes = await source("frontend/src/lib/api.ts")
const reviewRequest = apiTypes.slice(
  apiTypes.indexOf("export type ReviewCreate = {"),
  apiTypes.indexOf("export type FindingSeverity"),
)
assert.match(reviewRequest, /device_id/)
assert.doesNotMatch(
  reviewRequest,
  /upload|entries|content/,
  "a review request must not carry folder contents",
)
assert.doesNotMatch(
  nativePicker,
  /create_local_review_snapshot|content_base64/,
  "native code must not export folder contents for upload",
)

// What answers the server knows copies by id, never by the folder they came from.
for (const relativePath of [
  "frontend/src/lib/device-tools/service.ts",
  "frontend/src/lib/device-tools/listeners.ts",
  "frontend/src/lib/device-tools/protocol.ts",
  "frontend/src/lib/device-tools/bridge.ts",
  "frontend/src/lib/device-tools/desktop.ts",
  "frontend/src/lib/device-tools/review-copies.ts",
]) {
  assert.doesNotMatch(
    await source(relativePath),
    /canonicalPath|canonical_path/,
    `${relativePath} must not handle local paths`,
  )
}

console.log("desktop local-path privacy scan passed")
