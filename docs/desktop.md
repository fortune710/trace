# Trace desktop development

Trace uses Tauri 2 to package the existing Vite React application for macOS and
Windows. The supported baseline is macOS 10.15 or later and Windows 10 or 11.

## Prerequisites

All platforms require Rust 1.90 or later and Bun. The desktop project pins Rust
1.90.0 in `frontend/src-tauri/rust-toolchain.toml`. macOS desktop development
requires Xcode Command Line Tools. Windows desktop development requires the
Visual Studio C++ Build Tools with **Desktop development with C++** selected,
plus Microsoft Edge WebView2.

The Tauri CLI and frontend plugins are installed from `frontend/package.json`.

## Environment modes

Vite modes provide build-time configuration:

```text
frontend/.env                 # local shared defaults; ignored
frontend/.env.example         # committed template
frontend/.env.web             # committed web defaults
frontend/.env.web.local       # local web overrides; ignored
frontend/.env.desktop         # committed desktop defaults
frontend/.env.desktop.local   # local desktop overrides; ignored
```

Only `VITE_*` values are available to frontend code. They are compiled into the
bundle and must never contain secrets, credentials, tokens, or absolute local
filesystem paths.

```bash
bun run --cwd frontend dev
bun run --cwd frontend dev:desktop
bun run --cwd frontend build
bun run --cwd frontend build:desktop
bun run --cwd frontend tauri:dev
bun run --cwd frontend tauri:build
```

`dev` and `build` use the `web` mode. Tauri commands use the `desktop` mode.
The runtime environment is determined by Tauri's `isTauri()` API, not by
`VITE_APP_MODE`.

The public landing page at `/` renders only in the browser. Inside the desktop
app, `/` redirects to `/account`. Its "Download for macOS" button points to
`VITE_DESKTOP_DOWNLOAD_URL` when that is set to an `https:` URL, and otherwise to
the repository's latest GitHub release.

The backend separately allows credentialed desktop origins with
`AUTH_DESKTOP_ALLOWED_ORIGINS`. Local development should include
`http://127.0.0.1:5173`; packaged builds use the configured Tauri webview
origins (`https://tauri.localhost` and `tauri://localhost`). This setting is
backend-only and must not be copied into a `VITE_*` variable. GitHub and Google
desktop sign-in reuse the existing server-side provider credentials and callback
URLs; no provider secret belongs in the desktop bundle.

## Releases

Publishing a GitHub release runs `.github/workflows/desktop-release.yml`, which
builds the installers and attaches them to that release.

1. Create the release from `main`, with a new tag such as `v1.2.3`. The tagged
   commit must contain the workflow file: a tag on an older commit starts no
   build. Write the notes with the `release-notes` skill.
2. Untick **Set as the latest release**. The workflow marks the release latest
   once its installers are attached. Left ticked, the release is latest for a
   moment with nothing to download.
3. If a version such as `v1.2.3-beta.1` should not become latest, tick **Set as
   a pre-release**. The workflow goes by that box, not by the tag.
4. Publish it. The tag sets the app's version, so no version file needs editing.
5. Wait for the **Desktop Release** run to finish.

| Platform                        | Under the version number              | Under latest                         |
| ------------------------------- | ------------------------------------- | ------------------------------------ |
| macOS (Apple Silicon and Intel) | `Trace_1.2.3_macos_universal.dmg`     | `Trace_latest_macos_universal.dmg`   |
| Windows x64                     | `Trace_1.2.3_windows_x64-setup.exe`   | `Trace_latest_windows_x64-setup.exe` |

The `latest` names give download links that stay the same across releases:

```text
https://github.com/fortune710/trace/releases/latest/download/Trace_latest_macos_universal.dmg
https://github.com/fortune710/trace/releases/latest/download/Trace_latest_windows_x64-setup.exe
```

A release marked as a pre-release gets only the version-numbered files and never
becomes the latest one. If a build fails, nothing is attached. Re-run the failed
jobs from the Actions tab, or fix the problem on `main` and publish a new release.

Running the workflow by hand (**Run workflow**), or opening a pull request into
`main` that changes it, is a dry run: the installers are kept as workflow
artifacts and nothing is published.

The installers are not signed with an Apple or Windows certificate. On macOS,
allow the app under **System Settings > Privacy & Security** after the first
launch attempt. On Windows, choose **More info > Run anyway** in SmartScreen.

## Storage boundary

The desktop SQLite database is created in Tauri's application-data directory.
Its path is not configured through an environment variable. Local projects and
their canonical source paths stay on the device and are partitioned by the
authenticated account. API projects are copied into the local cache at desktop
startup; local projects are preserved during refreshes.

The desktop source contract and store interfaces live in
`frontend/src/lib/desktop-projects.ts`. Desktop folder selection is provided by
`useLocalFolderPicker()`. The native picker validates and canonicalizes the
selected folder, grants filesystem scope only after explicit selection, and
stores the canonical path only in the account-scoped local database. React
receives an opaque source ID and safe display metadata. Local project creation is
completed entirely in the desktop database: the dialog skips repository and branch
selection for local folders, defaults the project name to the safe folder label,
and revalidates the source before inserting the local record. Missing, moved,
unreadable, and permission-denied folders remain recoverable without exposing
their paths.
