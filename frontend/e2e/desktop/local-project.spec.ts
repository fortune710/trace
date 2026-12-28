import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { createWriteStream } from "node:fs"
import { execFileSync, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import { fileURLToPath } from "node:url"
import path from "node:path"

import { assertPathFree } from "../../src/test/path-redaction"
import { startDesktopTestApi } from "./test-api"
import { WebDriverClient } from "./webdriver"

const frontendDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const repositoryDirectory = path.resolve(frontendDirectory, "..")

type DesktopDriver = {
  client: WebDriverClient
  process: ChildProcessWithoutNullStreams
  log: ReturnType<typeof createWriteStream>
}

function applicationPath() {
  const targetDirectory = path.join(frontendDirectory, "src-tauri", "target", "debug")

  if (process.platform === "darwin") {
    return path.join(targetDirectory, "bundle", "macos", "Trace.app")
  }

  if (process.platform === "win32") {
    return path.join(targetDirectory, "trace-desktop.exe")
  }

  throw new Error("Desktop E2E is supported only on macOS and Windows")
}

function buildDesktopApplication(apiBaseUrl: string) {
  execFileSync("bun", ["run", "tauri:build", "--", "--debug"], {
    cwd: frontendDirectory,
    env: {
      ...process.env,
      VITE_API_BASE_URL: apiBaseUrl,
    },
    stdio: "inherit",
  })
}

async function startDesktopDriver(
  pickerPath: string,
  testResultsDirectory: string,
  logName: string,
): Promise<DesktopDriver> {
  const driverProcess = spawn("tauri-driver", ["--port", "4444"], {
    cwd: repositoryDirectory,
    env: {
      ...process.env,
      TRACE_E2E_PICKER_PATH: pickerPath,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const driverLog = createWriteStream(path.join(testResultsDirectory, logName))
  driverProcess.stdout.pipe(driverLog)
  driverProcess.stderr.pipe(driverLog)
  let driverOutput = ""
  driverProcess.stderr.on("data", (chunk) => {
    driverOutput += String(chunk)
  })

  const driver = new WebDriverClient("http://127.0.0.1:4444")
  try {
    await driver.waitFor(
      async () => fetch("http://127.0.0.1:4444/status"),
      (status) => status.ok,
    )
    await driver.start(applicationPath())
  } catch (error) {
    // The log file needs a CI artifact download, so print what the driver said.
    console.error(`tauri-driver did not start (exit ${driverProcess.exitCode})\n${driverOutput}`)
    await stopDriverProcess(driverProcess)
    driverLog.end()
    throw error
  }

  return {
    client: driver,
    process: driverProcess,
    log: driverLog,
  }
}

// The next scenario reuses the port, so wait until this driver has let go of it.
async function stopDriverProcess(driverProcess: ChildProcess) {
  if (driverProcess.exitCode !== null || driverProcess.signalCode !== null) return

  const exited = new Promise((resolve) => driverProcess.once("exit", resolve))
  driverProcess.kill()
  await exited
}

async function closeDesktopDriver(driver: DesktopDriver) {
  await driver.client.close()
  await stopDriverProcess(driver.process)
  driver.log.end()
}

async function withDesktopDriver(
  pickerPath: string,
  scenario: string,
  testResultsDirectory: string,
  callback: (driver: WebDriverClient) => Promise<void>,
) {
  const desktopDriver = await startDesktopDriver(
    pickerPath,
    testResultsDirectory,
    `tauri-driver-${scenario}.log`,
  )

  try {
    await callback(desktopDriver.client)
  } catch (error) {
    // The screenshot needs a CI artifact download, so log the page as well.
    const url = await desktopDriver.client.currentUrl().catch(() => "unknown")
    const body = await desktopDriver.client.text("css selector", "body").catch(() => "unavailable")
    console.error(`Scenario ${scenario} failed at ${url}\n${body}`)
    await desktopDriver.client
      .screenshot(testResultsDirectory, `desktop-${scenario}-failure.png`)
      .catch(() => undefined)
    throw error
  } finally {
    await closeDesktopDriver(desktopDriver)
  }
}

// Cached pages appear before the session is confirmed, and actions need it.
async function waitForSignIn(driver: WebDriverClient) {
  await driver.waitForText("css selector", "body", "Desktop Tester")
}

// Where the app keeps its database.
function databasePath() {
  const directory =
    process.platform === "win32"
      ? process.env.APPDATA!
      : path.join(os.homedir(), "Library", "Application Support")

  return path.join(directory, "com.trace.desktop", "trace.db")
}

function savedQueryKeys() {
  const database = new Database(databasePath(), { readonly: true })
  try {
    return database
      .query<{ query_key: string }, []>("SELECT query_key FROM query_cache")
      .all()
      .map((row) => row.query_key)
  } finally {
    database.close()
  }
}

async function openLocalFolderPicker(driver: WebDriverClient) {
  await waitForSignIn(driver)
  await driver.waitForText("css selector", "body", "Projects")
  await driver.click("xpath", "//button[contains(normalize-space(.), 'Create project')]")
  await driver.click("xpath", "//button[.//span[normalize-space(.)='Local folder']]")
}

async function closeCreateProjectDialog(driver: WebDriverClient) {
  await driver.click("xpath", "//button[normalize-space(.)='Cancel']")
}

async function run() {
  const api = startDesktopTestApi()
  const fixtureDirectory = await mkdtemp(path.join(os.tmpdir(), "trace-desktop-e2e-"))
  const projectDirectory = path.join(fixtureDirectory, "Local project")
  const remediationDirectory = path.join(fixtureDirectory, "Remediation project")
  const missingDirectory = path.join(fixtureDirectory, "Missing project")
  const filePath = path.join(fixtureDirectory, "Not a folder.txt")
  const testResultsDirectory = path.join(frontendDirectory, "test-results")

  await mkdir(projectDirectory)
  await mkdir(remediationDirectory)
  await writeFile(path.join(remediationDirectory, "first.txt"), "before-one\n")
  await writeFile(path.join(remediationDirectory, "second.txt"), "before-two\n")
  await writeFile(path.join(fixtureDirectory, "fixture.txt"), "desktop e2e fixture")
  await writeFile(filePath, "not a directory")
  await mkdir(testResultsDirectory, { recursive: true })

  let remediationProjectUrl = ""

  try {
    buildDesktopApplication(api.baseUrl)

    await withDesktopDriver(
      projectDirectory,
      "local-project-success",
      testResultsDirectory,
      async (driver) => {
        await openLocalFolderPicker(driver)
        await driver.waitForElement("css selector", "#project-name")
        assert.equal(await driver.has("xpath", "//*[normalize-space(.)='Choose a repository']"), false)
        assert.equal(await driver.has("xpath", "//*[normalize-space(.)='Choose branch']"), false)

        await driver.type("css selector", "#project-name", "Desktop E2E project")
        await driver.click("xpath", "//button[@type='submit' and normalize-space(.)='Create project']")
        // The page already reads "Projects", so wait for the navigation itself.
        await driver.waitFor(async () => driver.currentUrl(), (url) => url.includes("/projects/local:"))

        api.expireSession()
        // React Query refetches the session on visibilitychange, not on focus.
        await driver.execute("window.dispatchEvent(new Event('visibilitychange'))")
        await driver.waitForText("css selector", "body", "Your session has ended")
        await driver.click("xpath", "//button[normalize-space(.)='Go to sign in']")
        await driver.waitForElement("css selector", "#email")
        await driver.type("css selector", "#email", "desktop-e2e@example.test")
        await driver.type("css selector", "#password", "correct-horse-battery-staple")
        await driver.click("xpath", "//button[@type='submit' and normalize-space(.)='Sign in']")
        await driver.waitForText("css selector", "body", "Projects")
      },
    )

    await withDesktopDriver(
      remediationDirectory,
      "local-remediation-apply",
      testResultsDirectory,
      async (driver) => {
        await openLocalFolderPicker(driver)
        await driver.waitForElement("css selector", "#project-name")
        await driver.type("css selector", "#project-name", "Desktop E2E project")
        await driver.click("xpath", "//button[@type='submit' and normalize-space(.)='Create project']")
        await driver.waitForText("css selector", "body", "Start review")
        remediationProjectUrl = await driver.currentUrl()
        await driver.click("xpath", "//button[normalize-space(.)='Start review']")
        await driver.waitForElement("css selector", "#review-agent-agent-desktop-e2e")
        await driver.click("css selector", "#review-agent-agent-desktop-e2e")
        await driver.click("xpath", "//button[@type='submit' and normalize-space(.)='Start review']")
        await driver.waitFor(async () => driver.currentUrl(), (url) => url.includes("/reviews/review-desktop-e2e"))

        await driver.navigate("http://tauri.localhost/reviews/review-desktop-e2e/findings/finding-desktop-e2e")
        await waitForSignIn(driver)
        await driver.waitForElement("xpath", "//button[normalize-space(.)='Apply change']")
        api.failNextLocalApply()
        await driver.click("xpath", "//button[normalize-space(.)='Apply change']")
        await driver.waitFor(
          () => Promise.resolve(api.localApplyRequests.length),
          (count) => count === 1,
        )
        await driver.waitForText("css selector", "body", "The remediation could not be recorded.")
        assert.equal(await Bun.file(path.join(remediationDirectory, "first.txt")).text(), "before-one\n")
        assert.equal(await Bun.file(path.join(remediationDirectory, "second.txt")).text(), "before-two\n")

        await driver.click("xpath", "//button[normalize-space(.)='Apply change']")
        await driver.waitFor(
          () => Promise.resolve(api.localApplyRequests.length),
          (count) => count === 2,
        )

        assert.equal(await Bun.file(path.join(remediationDirectory, "first.txt")).text(), "after-one\n")
        assert.equal(await Bun.file(path.join(remediationDirectory, "second.txt")).text(), "after-two\n")
        const body = api.localApplyRequests[1]?.body as {
          files: Array<{
            file_path: string
            backup_reference: string
            source_hash: string
            applied_hash: string
          }>
        }
        assert.deepEqual(
          body.files.map((file) => ({
            file_path: file.file_path,
            backup_reference: file.backup_reference,
          })),
          [
            {
              file_path: "first.txt",
              backup_reference: "local-remediation-backups/remediation-desktop-e2e/first.txt",
            },
            {
              file_path: "second.txt",
              backup_reference: "local-remediation-backups/remediation-desktop-e2e/second.txt",
            },
          ],
        )
        for (const file of body.files) {
          assert.match(file.source_hash, /^[a-f0-9]{64}$/)
          assert.match(file.applied_hash, /^[a-f0-9]{64}$/)
        }
      },
    )

    // A new app process, with no folder picked in it, must still be able to
    // read the folder chosen before.
    await withDesktopDriver(
      "__cancel__",
      "local-review-after-restart",
      testResultsDirectory,
      async (driver) => {
        await driver.waitForText("css selector", "body", "Projects")
        await driver.navigate(remediationProjectUrl)
        await waitForSignIn(driver)
        await driver.waitForElement("xpath", "//button[normalize-space(.)='Start review']")
        await driver.click("xpath", "//button[normalize-space(.)='Start review']")
        await driver.waitForElement("css selector", "#review-agent-agent-desktop-e2e")
        assert.equal(await driver.has("xpath", "//button[normalize-space(.)='Reconnect folder']"), false)
        await driver.click("css selector", "#review-agent-agent-desktop-e2e")
        await driver.click("xpath", "//button[@type='submit' and normalize-space(.)='Start review']")
        await driver.waitFor(async () => driver.currentUrl(), (url) => url.includes("/reviews/review-desktop-e2e"))
      },
    )

    await withDesktopDriver(
      "__cancel__",
      "local-project-cancel",
      testResultsDirectory,
      async (driver) => {
        await openLocalFolderPicker(driver)
        await driver.waitForText("css selector", "body", "Choose a folder on this device")
        assert.equal(await driver.has("css selector", "#project-name"), false)
        await closeCreateProjectDialog(driver)
      },
    )

    await withDesktopDriver(
      missingDirectory,
      "local-project-missing",
      testResultsDirectory,
      async (driver) => {
        await openLocalFolderPicker(driver)
        const body = await driver.waitForText("css selector", "body", "no longer exists")
        assertPathFree(body, [missingDirectory])
        await closeCreateProjectDialog(driver)
      },
    )

    await withDesktopDriver(
      filePath,
      "local-project-file",
      testResultsDirectory,
      async (driver) => {
        await openLocalFolderPicker(driver)
        const body = await driver.waitForText("css selector", "body", "Choose a folder rather than a file")
        assertPathFree(body, [filePath])
        await closeCreateProjectDialog(driver)
      },
    )

    // What one launch loaded, the next shows before the server answers.
    await withDesktopDriver(
      "__cancel__",
      "cache-before-restart",
      testResultsDirectory,
      async (driver) => {
        await waitForSignIn(driver)
        // The driver kills the app, so wait until the write has reached disk.
        await driver.waitFor(
          async () => savedQueryKeys(),
          (keys) => keys.includes(JSON.stringify(["agents", 1, 9, "all"])),
          "the agent list to be saved",
        )
      },
    )

    api.holdResponses()
    await withDesktopDriver(
      "__cancel__",
      "cache-after-restart",
      testResultsDirectory,
      async (driver) => {
        // Navigating while the app is still starting loses to its own redirect.
        await driver.waitForText("css selector", "body", "Projects")
        await driver.navigate("http://tauri.localhost/agents")
        await driver.waitForText("css selector", "body", "Desktop reviewer")

        api.renameAgent("Renamed reviewer")
        api.releaseResponses()
        await driver.waitForText("css selector", "body", "Renamed reviewer")

        await driver.click("xpath", "//button[starts-with(@aria-label, 'Open account menu')]")
        await driver.click("xpath", "//button[contains(normalize-space(.), 'Log Out')]")
        await driver.waitForElement("css selector", "#email")
        await driver.waitFor(
          async () => savedQueryKeys(),
          (keys) => keys.length === 0,
          "the cache to be wiped",
        )
      },
    )

    assert.equal(api.projectCreateRequests.length, 1)
    assertPathFree(api.requests)
  } finally {
    api.close()
    await rm(fixtureDirectory, { recursive: true, force: true })
  }
}

await run()
