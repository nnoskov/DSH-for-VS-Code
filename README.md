# DSH for VS Code

**English** · [Русский](https://github.com/nnoskov/DSH-for-VS-Code/blob/main/README.ru.md) · [简体中文](https://github.com/nnoskov/DSH-for-VS-Code/blob/main/README.zh-CN.md)

A zero-dependency VS Code extension that connects **DeepSeek Harness (DSH)** to VS Code in two modes:

1. **Original window**: embeds the DSH web interface unchanged in the VS Code sidebar / secondary sidebar / editor tab, automatically detects and starts the DSH service — without script injection, UI modification, or interaction interception. It does not interfere with any of your DSH customizations: page organization, third-party plugin setup, and so on.
2. **Copilot bridge (since v0.7.13)**: registers DSH as a VS Code chat model — **DeepSeek Harness models** appear in the model picker: `DSH (DeepSeek Harness)` uses the default model from DSH settings, while the other items map strictly to current official DeepSeek models (their names are updated with DeepSeek model releases). Select an item to solve tasks in Copilot Chat using DSH's powerful task orchestration and tool calling.

> **⚠️ The Copilot bridge is not recommended for regular use because it consumes more tokens than the Original window mode.** Use the Original window whenever possible; choose the Copilot bridge only if you specifically need Copilot Chat integration.

> **The Copilot bridge does not affect the Original window mode** — it is an optional integration; if you do not select these models, everything works exactly as it does without the bridge.

If you like this extension, please star the [DSH-for-VS-Code](https://github.com/nnoskov/DSH-for-VS-Code) repository.

> **Version compatibility**: starting with **v0.8.34**, this extension supports **dsh v0.1.2-rc.1 and newer** — it automatically handles the web browser authentication introduced in that version (an extension-managed authentication proxy lets the panel and Copilot bridge work without sign-in or extra steps; see “dsh web browser authentication” below). It also remains **backward-compatible** with older dsh versions without authentication (launch-argument detection and automatic fallback between old and new RPC endpoint formats). Starting with **1.0.0**, the **dsh 0.2.x** answer event channel is supported too (`assistant/message`; the old `assistant/chunk` remains compatible), and current DeepSeek models are used (`deepseek-flash` = V4.1-Flash, `deepseek-v4-pro`).

<details>
<summary dir="rtl"><h2 dir="ltr">🆕 What's new in recent versions</h2></summary>

### v2.1.1 — Marketplace metadata, English install prompts and settings polish

- **Marketplace metadata**: added the `AI` and `Chat` categories and the `DSH` and `DeepSeek` keywords to `package.json`.
- **English installation prompts**: the DSH installation confirmation, progress, failure message and Windows desktop-app hint are now in English.
- **`dshPanel.dshCommand` documentation**: clarified PATH resolution and that Linux, macOS and Remote-WSL require a single executable path without arguments; added a reload hint and updated all three READMEs.
- **Settings UI**: renamed the settings section from `DeepSeek Harness Panel` to `DSH Panel`.

### v2.1.0 — DSH command palette, bundled plugin diagnostics and Secondary Side Bar

- **DSH command palette**: all Command Palette entries now use the `DSH:` prefix instead of `DeepSeek Harness:`.
- **New `DSH: Diagnose Bundled Plugins` command**: read-only diagnostics for bundled plugins in the active DSH web profile — `vendor/` and `node_modules/` copies, content parity with bundled sources, profile dependencies and `dsh.profile.bundles` declarations, and controlling `dshPanel.*` settings. The report opens in the **DSH Bundled Plugins** output channel.
- **Secondary Side Bar**: the DSH panel moved to the Secondary Side Bar and opens automatically on startup with quiet retries. The new `dshPanel.openOnStartup` setting (default `true`) turns automatic opening off.
- **English logging**: DSH language model provider registration and failure logs are translated to English.
- **Tests**: added `test/diagnose-bundled-plugins.test.js` (61 assertions) and `test/reveal-on-startup.test.js` (20 assertions).

### v2.0.1 — Automated Marketplace releases and fork identity cleanup

- **Automated releases**: a GitHub Actions workflow triggered by `release.published` validates the publisher/name and tag, packages `dsh-panel-vscode-<version>.vsix`, attaches it to the GitHub Release and publishes to the Visual Studio Marketplace via Trusted Publishing (OIDC).
- **Fork identity**: the READMEs point to the fork's own Marketplace listing `nnoskov.dsh-panel-vscode`; the upstream `vithrive.deepseek-harness-vscode` listing is separate.
- **English prompts and packaging**: the remaining restart prompts were translated to English, and `.github/**` was excluded from the VSIX.

### v2.0.0 — VS Code active editor context and English-first project

- **Active VS Code editor context**: the extension automatically sends DSH a bounded snapshot of the active editor — file, absolute and relative path, language, cursor, selection and unsaved/untitled buffer — on the first step of a turn when it changed. See “VS Code active editor context” below.
- **English-first project**: `package.json` setting descriptions, enum descriptions and command titles are now English; the primary README is English, with full Russian and Chinese versions available from the language switcher. New comments, tests and changelog entries are written in English.
- **New plugin and tests**: the bundled Host plugin `dsh-vscode-active-editor` was added with 51 assertions in `test/active-editor-context.test.js`; the bundled-plugin vendor tests cover Host-only plugins, and a cross-drive Windows precondition in the file-link test was fixed.

**Upgrading from Marketplace 1.1.3?** The 1.1.x series includes changes from four versions:

- **1.1.7 · Model catalog and authentication recovery**: compatibility with the new DSH model catalog; after an external restart, the panel refreshes and lets you paste a new link for re-authentication.
- **1.1.6 · Remote settings**: the DSH address is now resolved correctly in Remote-SSH, and 401/403 messages are clearer; authentication usually no longer requires a restart.
- **1.1.5 · Panel compatibility**: fixed the `403 forbidden` error when opening DSH 0.3.0-rc.1 in a VS Code sidebar or tab.
- **1.1.4 · Copilot write-back**: fixed an error where Copilot Chat reported a history-reading failure even though DSH had already generated the answer.

### v1.1.8 — Copilot bridge image input and stale-session recovery

- **Image input**: PNG, JPEG, WebP and GIF images in the current user message are forwarded to DSH as prompt image parts; image-only prompts use a `[图片]` placeholder, and image content hashes are included in the duplicate-delivery signature. If an older DSH rejects images, the extension falls back to plain text and notifies the user without blocking the conversation.
- **Stale-session recovery**: when `session.selectModel` or `session.prompt` returns a session-unavailable error such as `session/not-found`, the extension creates a new DSH session, replays the current context, reapplies the model selection and updates the chat mapping.
- **Cleaner question display**: ordinary follow-up prompts keep only the original question; structured context wrapping is used only when history or another model's answers must be carried, and Copilot answers no longer include a visible “submitted to DeepSeek Harness” prefix.

### v1.1.7 — Model catalog compatibility and panel authentication recovery

- Added support for the new DSH model catalog interface with fallback to the old version; existing model choices are unchanged.
- If DSH at the same address was restarted externally, refreshing the panel offers the new authentication link; no restart interception through VS Code is needed.

### v1.1.6 — Remote settings and panel authentication diagnostics

- In Remote-SSH and similar scenarios, the correct remote `dshPanel.url` is now preferred; workspace overrides and the separate launch-port setting are preserved (Issue #37).
- For an external DSH, authenticating by pasting the launch link — without restarting — is now preferred; a loopback authentication link in the configuration and the connection address are handled separately (Issue #30).
- 401/403 problems no longer remain unresolved because of hanging authentication requests or missing hints; the remote panel suggests checking the private loopback port forward and does not weaken origin checks on the upstream server (Issue #35).

### v1.1.5 — Fix for forbidden errors in the DSH 0.3.0 panel (Issue #40)

- Fixed an error where DSH 0.3.0-rc.1 returned `403 forbidden` for the panel's main page when the managed authentication proxy received the cross-site navigation header of the VS Code iframe.
- The exception applies only to top-level iframe navigation carrying the extension's high-entropy random capability token; other requests keep their cross-site headers and Origin untouched, and DSH security checks remain in place.

### v1.1.4 — Fix for Copilot bridge history polling (Issue #39)

- Fixed an error where, with the new DSH error text `session history cut X exceeds N`, the extension did not recognize the cursor and wrongly fell back to the legacy interface, leaving Copilot Chat unable to read the result after sending a task. Compatibility with the old `past cursor N` is preserved.
- Regression tests call the extension's production history-polling function directly and cover both new and old cursor messages as well as fallback to the legacy interface.

### v1.1.3 — Protection against companion plugin removal (Issue #31) + anchor-link fallback (Issue #32, 2026-11)

- **Companion plugins no longer disappear silently after `dsh plugin` commands (Issue #31)**: the extension writes three companion plugins (`dsh-webview-clipboard` / `dsh-vscode-file-links` / `dsh-vscode-open-external`) into the profile's `node_modules`, but they were previously missing from the profile's `dependencies`. As a result, `pnpm` (used by `dsh plugin add/install`) could treat them as extraneous and move them to `node_modules/.ignored` — when dsh started, those bundles were skipped silently, and file-link navigation, clipboard forwarding and `window.open` redirection quietly stopped working. Now:
  - the plugins are also written to `profiles/web/vendor/<name>`, and the profile's `package.json` declares `"<name>": "file:./vendor/<name>"`, so pnpm keeps them as regular dependencies;
  - every panel preparation still checks both copies — `node_modules` and `vendor`; if either is missing or has a different version, it is recreated automatically (self-healing);
  - if an install or repair happened while dsh was already running, a hint asks you to click “Restart dsh web” — no more silent degradation.
- **Fallback handling for anchor file links (Issue #32)**: the bundled `dsh-vscode-file-links` plugin was updated to 0.2.0 — in addition to the existing `button.fileLink` button, it now intercepts ordinary `<a href>` links to **local paths** (relative paths, `./`, and absolute paths with a drive letter). External links, `#anchors`, and `mailto:` / `file:` / `javascript:` schemes are not intercepted; if the host rejects the target (a path outside the workspace), the original click is replayed — behavior stays as before.
- **Verification**: assertions in `file-link-client-sim` grew from 27 to 36 (anchor link interception, ignoring external links/anchors/schemes, modifiers, original-click replay, absolute paths with drive letters); 33 assertions were added to `bundled-plugin-vendor` (writing both copies to vendor and node_modules, declaring the `file:` dependency, self-healing after `node_modules`/`vendor` loss); assertions in `workspace-file-link` grew from 74 to 78. All 17 test suites pass.
- **Note**: the root cause claimed in Issue #32 — “DSH does not render `button.fileLink` when the path contains separators” — reproduces neither on DSH 0.2.2-rc.1 nor on DSH 0.2.2-rc.4 (links render normally, and the plugin and host both parse paths with separators correctly). Most likely that report was related to companion plugin removal from #31. The anchor-link fallback in 0.2.0 together with the deletion protection from #31 covers both failure categories.

### v1.1.2 — Fixed desktop app detection in a custom directory (Issue #29, 2026-11)

- **Symptom**: if the official Windows desktop app is installed in a non-standard directory (for example, `E:\DSH`), the panel reports “DeepSeek Harness not detected… installation canceled” and the extension cannot find the desktop app's bundled CLI.
- **Root cause**: the detector searched by data (`/d`) in `reg query … /s /f "DeepSeek Harness" /d` and received only value rows in which the **data matched**. The default install path contains “DeepSeek Harness”, so the `InstallLocation` row appeared in the output and its value was found. With the custom directory `E:\DSH`, the `InstallLocation` data does not contain the product name, so that row was not printed at all, while the old implementation looked only for the `InstallLocation` line in the output. That is why the bug did not appear on the default path.
- **Fix**: first, matching registry **subkeys** are found through `/f … /d`, then `reg query <subkey>` is run for each subkey to read **all values** and take `InstallLocation`. The path no longer has to contain the product name. If `InstallLocation` is missing, the directory is derived from the executable path in `DisplayIcon` / `UninstallString`; the previous parsing of the search output directly is kept as a fallback. Variables such as `%ProgramFiles%` in `REG_EXPAND_SZ` strings are expanded beforehand.
- **Verification**: the `desktop-app-support` test grew from 37 to 62 assertions (a new custom-directory scenario, subkey parsing, a subkey name with spaces, DisplayIcon/UninstallString fallbacks, environment variable expansion, and firing of the injected probe); additionally verified manually with a fake uninstall entry whose install directory does not contain the product name — the old logic did not find it, while the new logic does.

### v1.1.1 — Fixed the non-working “Copy” button in the panel (Issue #28, 2026-11)

- **Root cause (at the VS Code level)**: the panel embeds DSH in a webview as a cross-origin iframe, and VS Code's Electron permission handler allows `clipboard-read` / `clipboard-sanitized-write` only for requests whose `requestingUrl` starts with `vscode-webview://`. The iframe origin is `http://127.0.0.1:<port>`, so `navigator.clipboard.writeText()` rejects (`Write permission denied`). The iframe's `allow="clipboard-read; clipboard-write"` attribute only delegates the Permissions Policy and has no effect on that handler (upstream issue microsoft/vscode#182642 is still open).
- **Why clicking does nothing**: the copy tool in the DSH UI falls back to a `textarea + execCommand('copy')` path only when `navigator.clipboard.writeText` is **absent**; if `writeText()` exists but rejects, it simply returns false — with no error and no icon change, so the button gives no signal at all.
- **Fix: clipboard forwarding through the host**. After handshaking with the host, the bundled `dsh-webview-clipboard` plugin (v0.3.0) wraps `navigator.clipboard.writeText`: the text is sent through the webview to the extension host, which writes it via `vscode.env.clipboard.writeText()` — bypassing the Electron permission handler restrictions. **In Remote-WSL / Remote-SSH, this writes to the client's (Windows) clipboard**; the result comes back the same way, and the copy button shows its check mark ✓ again. If the host channel is unavailable (old extension version / timeout), the native implementation is used automatically; without a handshake (in a regular browser), behavior does not change at all.
- The existing fix for `⌘C/⌘V/⌘X` on macOS is preserved; the plugin is now shipped as a real file inside the extension (no longer generated from a template literal).
- The setting is unchanged: `dshPanel.installClipboardPlugin` (default `true`).

### v1.1.0 — DeepSeek account sign-in from Remote-WSL / Remote-SSH (the authorization page opens in a local browser, 2026-10)

- **Fix: clicking “Sign in” in a remote window did nothing**. Sign-in on the DSH page is handled by `BrowserLogin`: first `window.open('about:blank')` opens a tab in advance, and once the authorization link arrives the tab is redirected to it. But the panel embeds DSH in a VS Code webview as a cross-origin iframe, and webviews **do not allow new windows** (`window.open` returns null); in a remote WSL / Remote-SSH environment there is no graphical browser for the fallback either — so sign-in got stuck on the message “New page did not open automatically?”.
- The bundled plugin **`dsh-vscode-open-external`** now intercepts `window.open` on panel pages: for a pre-opened `about:blank` it returns a controllable stub object that can be redirected; when DSH redirects it to the authorization link with `location.replace(...)`, the link is passed through the webview to the extension host, which calls `vscode.env.openExternal` and opens the authorization page in the default browser of the **client machine** (in WSL/Remote scenarios, your local Windows machine). The return address after sign-in is a loopback address on the machine running DSH; from Windows it is reachable through WSL's localhost forwarding, and once sign-in finishes the panel automatically refreshes to the signed-in state.
- **Only http/https links are forwarded** (with a length check), and interception is enabled **only after handshaking with the host** — behavior in a regular browser or other hosts does not change; `file`, `javascript:` and other schemes use native behavior.
- Setting: `dshPanel.installOpenExternalPlugin` (default `true`, added in v1.1.0; disabling restores the old behavior).
- Manual fallback that works in any version: “Copy sign-in link” in the sign-in dialog — copy the authorization link and open it in the Windows browser; sign-in will complete that way too.

### v1.0.2 — Remote-SSH / Dev Containers support (2026-10)

- **A truly remote panel no longer gets 401 (fixes Issue #24)**: previously `isLocalLoopbackTarget()` disabled the managed authentication proxy whenever `remoteName` was not `wsl`, so in a remote window dsh was already running but the panel only showed “Unable to connect to DeepSeek Harness”. Now the extension decides whether the proxy is available based on whether `dshPanel.url` is a loopback address (the extension declares `extensionKind: workspace`, and in a true remote mode the extension host and dsh are on the same machine anyway). In true remote mode:
  - the proxy still runs on a random server loopback port; the panel address is forwarded to the client through `vscode.env.asExternalUri` and loaded there (you only need to allow the port forward on first request);
  - **Copilot bridge** `/api` calls also go through the proxy and no longer return 401;
  - **“Open in Browser”** also uses forwarding: it opens DSH on the server, not `127.0.0.1:3080` on the local client machine.
- **Security hardening**: in remote mode the proxy admits anonymous requests only when the Host equals the authority the extension forwarded to the client (all others get 403); the extension's own requests carry a one-time random key in a header. The `dshPanel.remoteAuthProxy` setting was added (default `true`) — on a shared multi-user server it is recommended to turn it off; the panel then returns to the previous browser-authentication prompt.
- **Clear error page**: if `asExternalUri` fails (port forwarding disabled or denied), the panel explains the cause instead of showing a blank screen.
- **Limitations**: scenarios such as Codespaces / Remote Tunnels with forwarding to a public HTTPS name are not supported yet (dsh's `/api` trust boundary accepts loopback authority only); in true remote mode, origin isolation between the tab and sidebar may degrade to same-origin (the “single active view” strategy still applies).

### v1.0.1 — Official Windows desktop app support (2026-10)

- **The desktop app works right after installation**: the Windows version downloaded from the official site includes the dsh runtime inside Electron's `app.asar`, and `dsh` is absent from PATH; users usually do not have npm either, so the older extension treated an installed desktop app as “not installed”. Now the extension automatically detects it:
  - **Install location**: `InstallLocation` from the registry Uninstall entry is preferred (HKCU/HKLM are supported, i.e. per-user and per-machine installs), with standard directories such as `%LOCALAPPDATA%\Programs\DeepSeek Harness` as a fallback;
  - **Launch method**: `<install dir>\resources\runtime\cli\bin\dsh.cmd web …` — **no PATH / npm / Node needed** (the desktop app has its own Electron runtime); the same `web` profile is used, and companion plugins and the managed authentication proxy work as before;
  - **Priority**: `dshPanel.dshCommand` (or `dsh` from PATH) → the desktop app's bundled CLI → `npx`.
- **Relationship with the desktop application**: the desktop app's own backend is pinned to `127.0.0.1:19387` with a reserved `desktop` profile and browser authentication (the token is passed only via Electron IPC and cannot be reused from outside), so the panel **does not take over** that instance; instead it starts a separate web instance using the same `~/.dsh`: **sessions and credentials are shared, plugins and UI settings are independent** (the same session is visible in both the app and the VS Code panel).
- The “not installed” error page and the npm installation failure hint now mention this desktop-app path and how to set a path via `dshPanel.dshCommand`.

> For the full change lists of both lines, including test and verification details, see [CHANGELOG.md](./CHANGELOG.md).

</details>

## 🙏 Acknowledgements

- [Pelapis](https://github.com/Pelapis) — contributed the macOS panel clipboard-shortcut fix and helped narrow its scope (bundled plugin `dsh-webview-clipboard`, PR #11, #14).
- [curtainsmall](https://github.com/curtainsmall) — fixed blurriness of the whole page at non-integer iframe zoom (switched to CSS zoom, PR #10).
- [anupamme](https://github.com/anupamme) — pointed out the workspace-settings injection risk that led to hardening child-process invocation security (PR #12).

---

## 🚀 Quick installation

- **Marketplace**: install the extension from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=nnoskov.dsh-panel-vscode) (extension ID `nnoskov.dsh-panel-vscode`), or run:

  ```bash
  code --install-extension nnoskov.dsh-panel-vscode
  ```

  This fork is published only as `nnoskov.dsh-panel-vscode`. The upstream `vithrive.deepseek-harness-vscode` listing is a separate extension and is not updated by releases from this repository.
- **.vsix**: download `dsh-panel-vscode-<version>.vsix` from [GitHub Releases](https://github.com/nnoskov/DSH-for-VS-Code/releases/latest), then:

  ```bash
  code --install-extension dsh-panel-vscode-<version>.vsix
  ```

  or in VS Code: `Ctrl+Shift+P` → `Extensions: Install from VSIX...`.

After installation, run `Ctrl+Shift+P` → `Reload Window`. When you open the panel, the extension automatically detects and starts DSH (if it is not installed, it offers to run `npm install -g @deepseek-ai/dsh` for you); if the **official Windows desktop app** is installed, the extension starts its bundled CLI immediately — **without npm / Node** (see the next section).

### Official Windows desktop app (supported automatically since v1.0.1)

**DeepSeek Harness for Windows**, downloaded from the [official website](https://deepseek.com), is an Electron application: the DSH runtime is embedded in `app.asar` and `dsh` is not on PATH, so early versions wrongly considered it “not installed”. Since v1.0.1 the extension recognizes it automatically:

- **Install location**: first it reads `InstallLocation` from the registry Uninstall entry (`HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall`; per-machine installs are supported too; **since v1.1.2 custom install directories are supported**, for example `E:\DSH`: matching subkeys are found from the Uninstall entry first, then `InstallLocation` is read from each of them, and if it is absent the path is derived from `DisplayIcon` / `UninstallString`), then it checks standard directories such as `%LOCALAPPDATA%\Programs\DeepSeek Harness`;
- **Launch method**: the desktop app's bundled CLI `<install dir>\resources\runtime\cli\bin\dsh.cmd` starts a `dsh web` instance (the default port is still `dshPanel.port` = 3080) in the same **web** profile — the extension's companion plugins (`dsh-drop-caret` / `dsh-webview-clipboard` / `dsh-vscode-file-links`) are installed and work as usual;
- **Authentication**: the launch link printed by the desktop CLI also contains a token, and the extension's managed authentication proxy completes browser authentication just as invisibly;
- **Relationship with the desktop application**: the app's own backend is pinned to `127.0.0.1:19387` plus the `desktop` profile and uses browser authentication (the token is passed only via Electron IPC and cannot be reused from outside), so the panel **does not take over** an already running app instance; using the same `~/.dsh`, it starts a separate web instance: **sessions and credentials are shared, plugins and UI settings are independent** — the same session is visible in both the app and the VS Code panel;
- **Detection order**: `dshPanel.dshCommand` (or `dsh` from PATH) → the desktop app's bundled CLI → the `npx` cache; you can also set a full path to the bundled CLI in `dshPanel.dshCommand` to force it.

---

## 🪟 Original window (panel)

- Embeds the DSH web interface unchanged in the sidebar / secondary sidebar / **editor tab** (the tab can be pinned; the tab and sidebar automatically yield to each other under the “single active view” strategy to work around the DSH frontend's single-webview-instance limitation);
- **Auto-detection / auto-start / auto-install** of dsh; the panel is shown only after the service is ready, without a white screen;
- **Automatic workspace connection**: dsh starts with the current VS Code workspace and is registered in the DSH workspace list (idempotently, without overwriting your manual choice in DSH);
- **Remote operation**: in Remote-SSH / Dev Containers the extension runs on the server side, automatically detects and installs dsh on the server, and connects the panel to the local VS Code through port forwarding;
- Panel buttons: refresh (without interrupting running tasks) / restart dsh web / open in browser; the font size follows `editor.fontSize` proportionally (via CSS zoom — sharpness is preserved even at fractional scales);
- **Sending a selection / dragging files into the DSH dialog** (the companion plugin `dsh-drop-caret` is installed automatically): files, folders and code fragments are inserted exactly at the dialog cursor position as a `path:line` reference — **when you drag from the VS Code Explorer, the reference points to the source file itself** (no copy is created); only when dragging from the OS file manager, where the browser cannot obtain a real path, is a content snapshot used in the workspace's `.dsh-drop/` directory. External links in DSH dialogs open in the system browser (together with the DSH plugin `dsh-open-links`).
- **Fix for macOS clipboard shortcuts (automatically installed companion plugin `dsh-webview-clipboard`)**: fixes non-working ⌘C/⌘V/⌘X in the panel on macOS — when the DSH page is embedded in a webview as a cross-origin iframe, standard browser clipboard actions do not happen. Once injected into the DSH page, the plugin intercepts these three shortcuts and explicitly performs them via execCommand. It is enabled only on macOS when embedded; other environments are unchanged.
- **Clicking a workspace file/folder link in a dialog → reveal and open in the VS Code Explorer (automatically installed companion plugin `dsh-vscode-file-links`, since v1.0.0)**: links to paths relative to the workspace, such as `src/a.ts` or `docs/`, in a model answer used to open in the DSH sidebar; now clicking them inside the panel instead reveals and opens them in the **Explorer** of the current VS Code window (files also open in the editor; folders are only revealed). **Condition**: the target must be inside the workspace open in VS Code and must really exist — otherwise the previous DSH sidebar behavior is used automatically, so “clicked and nothing happened” never occurs. See the dedicated section below.
- **VS Code active editor context**: the extension sends DSH information about the file open in the active editor — path, language, cursor, selection and unsaved buffer (see below).

### Example: sending a selected fragment to the dialog

Dragging and sending through the context menu are the most frequently used features of `dsh-drop-caret`. Steps:

1. **Select** the code or text fragment you need in VS Code;
2. Right-click and choose **“DSH: Send selection to chat”**:

   ![Context menu: send selection to chat](media/send-selection-menu.png)
3. A reference to the selected lines (`path:start_line-end_line`) is sent to the dialog and inserted at the current cursor position:

   ![Result of sending in the DSH dialog](media/send-selection-result.png)
4. Type your message directly in DSH: the model can use the reference to locate the exact file and lines of the selected fragment.

> Similarly, files / folders can be **dragged directly into** the dialog from the OS file manager or the VS Code Explorer — insertion also happens at the cursor position corresponding to the drop point.

### VS Code active editor context

The extension automatically sends DSH information about the file open in the active VS Code text editor. At the start of every turn (on its first step), DSH receives a service `system-reminder`:

- the file name, absolute path and workspace-relative path, language, cursor position and selection range;
- the selected text — up to 4000 characters;
- for an unsaved or untitled file — the current editor contents (up to 12000 characters), so the model sees changes that are not on disk yet. If such a file has a selection, only the selected fragment is sent.

For an ordinary unmodified file, the whole content is not inserted: the model reads it with file tools when needed. The context is tied to the workspace and VS Code window; it updates when the active file, cursor, selection or text changes and reaches DSH starting from the next turn. An unchanged snapshot is not sent again (except for a refresh once every 10 minutes); auxiliary subagent sessions do not receive it. On first use, the Host plugin `dsh-vscode-active-editor` is installed automatically — restart `dsh web` once using the panel button so that it takes effect.

Disable it with `dshPanel.activeEditorContext: false`: the extension then writes no state file and the plugin is not installed.

### Panel settings

| Setting | Default | Description |
| --- | --- | --- |
| `dshPanel.url` | `http://127.0.0.1:3080` | The DSH address the panel connects to. In Remote-SSH, set the server address in the remote settings; it is independent of `dshPanel.port`, which is used for auto-start |
| `dshPanel.host` / `dshPanel.port` | `127.0.0.1` / `3080` | Host and port to bind for automatic launch |
| `dshPanel.autoStart` | `true` | Whether to start dsh automatically when it is not running |
| `dshPanel.openOnStartup` | `true` | Whether to automatically open (expand) the DSH panel in the Secondary Side Bar when VS Code starts. When off, the panel opens only after clicking its icon or running a command. With `dshPanel.autoStart` on, opening the panel at startup may also start `dsh web` |
| `dshPanel.autoRegisterWorkspace` | `true` | Whether to automatically register the current workspace as a DSH workspace |
| `dshPanel.autoInstallDsh` | `true` | Whether to prompt and install dsh when it is not installed |
| `dshPanel.dshCommand` | `dsh` | Executable for dsh. The default `dsh` is resolved from PATH; a full Windows `.cmd` path is allowed. On Linux, macOS and Remote-WSL put a single executable path here with no arguments — see the note below |
| `dshPanel.remoteAuthProxy` | `true` | Whether to enable the managed authentication proxy in Remote-SSH / Dev Containers (on by default since v1.0.2). On a shared server, consider the risks: the proxy listens on server loopback only, but other users of the same machine who discover the port could use it to access your DSH |
| `dshPanel.killOnDispose` | `true` | Whether to stop the dsh process started by the extension when the extension deactivates |
| `dshPanel.openSystemBrowser` | `false` | Whether to keep the legacy behavior of opening the system browser when the extension starts dsh |
| `dshPanel.installClipboardPlugin` | `true` | Automatically install the bundled `dsh-webview-clipboard` plugin (since v0.3.0: on all platforms, `navigator.clipboard.writeText` in the panel is written to the clipboard through the host, fixing the silent copy-button failure; macOS editing shortcuts in the panel are also fixed). If you suspect it affects `dsh web` startup, disable it and compare |
| `dshPanel.installOpenExternalPlugin` | `true` | Automatically install the bundled `dsh-vscode-open-external` plugin (since v1.1.0): `window.open` on the DSH page in the panel (typically the DeepSeek account authorization page) opens in the local system browser — in Remote-WSL / Remote-SSH that is your Windows browser |
| `dshPanel.installSidebarVersionPlugin` | `true` | Automatically install and enable the bundled `@local/dsh-sidebar-version` plugin: shows the running DSH version and account balance beside HARNESS in the sidebar. Requires DSH `0.4.0-alpha.1` or newer |
| `dshPanel.installChatListRightPlugin` | `true` | Automatically install and enable the bundled `@local/dsh-chat-list-right` plugin: moves the workspace and chat navigation sidebar to the right side of the DSH page. Requires DSH `0.4.0-alpha.1` or newer |
| `dshPanel.workspaceFileLinkAction` | `revealAndOpen` | Behavior when clicking a workspace file/folder link in a dialog (since v1.1.3 covers both `button.fileLink` and ordinary local `<a href>` links): `revealAndOpen` — reveal in Explorer and open / `revealOnly` — reveal only / `off` — do not intercept (open in the DSH sidebar; do not install the companion plugin) |
| `dshPanel.activeEditorContext` | `true` | Automatically send DSH information about the active VS Code editor (file, cursor, selection, unsaved buffer) through the bundled Host plugin `dsh-vscode-active-editor`. When `false`, no state is written and the plugin is not installed |

**`dshPanel.dshCommand` on Linux, macOS and Remote-WSL:** the extension starts this value without a shell, so it must be one executable path, not a command with arguments. For a local checkout use `/home/<user>/DSH/apps/cli/lib/bin.js` (it has an executable shebang), **not** `node /home/<user>/DSH/apps/cli/lib/bin.js`. In a WSL window set it in the Remote settings scope. After changing the value, run **Developer: Reload Window** so the extension rechecks the command (the resolved command is cached for 15 minutes). If the configured command cannot run, the existing fallback order still applies: the official Windows desktop app's bundled CLI, then npx.

### Clicking a file/folder link in a dialog → reveal in VS Code (since v1.0.0)

Links to workspace paths in a model answer (Markdown links pointing to `src/a.ts`, `docs/`, etc.) are clickable in DSH: DSH opens them in its right sidebar. Our extension redirects such a click in the panel to VS Code:

| Situation | Behavior |
| --- | --- |
| The target is inside the current VS Code workspace and exists | Revealed in the Explorer; the file is also opened in the editor **as a regular tab, not in preview mode** (folders are only revealed) |
| The target is outside the workspace (or does not exist) | Automatic fallback to DSH behavior: opening in the DSH sidebar and a status-bar hint “outside the current VS Code workspace” |
| Click with `Ctrl`/`Cmd`/`Shift`/`Alt` held | Always open in the DSH sidebar (temporary bypass of interception) |
| DSH opened in a system browser (not in the panel) | The extension does not interfere; behavior is unchanged |
| `dshPanel.workspaceFileLinkAction` = `off` | Interception fully disabled; behavior is unchanged |

Implementation and boundaries of the “Original window” principle:

- The bundled `dsh-vscode-file-links` plugin on the DSH page **only listens** for clicks on the “file link button” (the `MarkdownFileLink` button in DSH; its `title` is the path the link points to), leaving the rest of the DOM untouched;
- The path from a click is passed along the chain via `postMessage`: DSH page → webview → extension host; the extension host resolves the path (relative paths are tried in each workspace folder in turn; absolute paths and escapes via `../` are always rejected), runs `revealInExplorer` / `vscode.open`, and returns the result along the same path;
- The plugin starts intercepting only after receiving the panel handshake acknowledgement (`ack`); with `off` the panel does not answer and the plugin stays inactive;
- After first installing or updating this plugin, click “Restart dsh web” at the top of the panel to load it (the extension shows a hint);
- Known limitation: line numbers in DSH links (for example, `src/a.ts#L12`) are not used for positioning — the opened editor stays on the first line.

### dsh web browser authentication (since v0.8.35, performed automatically, no action needed)

Since dsh `0.1.2-rc`, browser authentication is enabled for the web interface: every `dsh web` start generates a one-time “process launch token” and prints an authorization link like `dsh web: http://127.0.0.1:3080/?token=…`; opening it in a browser gives you a signed Cookie, which you then use. A request to the address without the token always returns 401. In addition, `/api` has a browser trust boundary (Host must be loopback, Origin must match Host, cross-site requests are rejected).

What the extension does (**without disabling any of dsh's safeguards; everything happens invisibly to the user**):

- When the extension starts dsh, it automatically intercepts the authentication link printed to stdout and raises a **managed authentication proxy** on a random local `127.0.0.1` port: the proxy exchanges the token for a Cookie, then injects the credentials into every forwarded request (pages, API, WebSocket); the panel and Copilot bridge use the proxy entirely;
- The token is cached in VS Code global state: in other windows and after VS Code restarts, as long as the dsh instance has not changed, authentication still works without extra actions;
- When starting dsh, `--no-open` is added by default, so the system browser no longer opens (enable `dshPanel.openSystemBrowser` for the old behavior);
- If dsh **was started outside the extension**, it is preferable to choose “Paste authentication link”: paste the `dsh web:` link that the current instance printed in the terminal, without interrupting the existing browser or tasks. The extension takes control of the instance only after an explicit restart choice and confirmation. In `dshPanel.url`, it is recommended to put only the service address without a token; do not share the authentication link and do not save it in workspace settings. If an authentication link was accidentally pasted into a loopback address, the extension handles the address and token separately;
- The “Open in Browser” button automatically uses the current token, so the system browser can obtain its own Cookie in the usual way; in Remote-SSH / Dev Containers this address is also forwarded through a port first and then opened (otherwise it would open the 127.0.0.1 **of the client machine**, not DSH on the server);
- In true remote mode (Remote-SSH / Dev Containers), the proxy is enabled too (since v1.0.2): it listens only on server loopback, and the port is forwarded to the client via `vscode.env.asExternalUri` for the panel to load; the extension's own `/api` calls stay on the server side and talk to the proxy directly. For security on a shared server, see “Remote server scenario” below;

### Compatibility with older dsh versions (without authentication)

The extension is fully compatible with older dsh versions without web authentication; all fallback paths work automatically and invisibly:

- **Launch arguments**: support for `--no-open` is first checked via `dsh web --help`; if an older dsh does not support it, the argument is not passed (launch will not break because of an unknown argument);
- **Authentication chain**: before loading the panel, the extension checks the main page state — an older dsh returns 200 (no authentication), and then the previous direct path without proxy injection is used; prompts such as “Restart and sign in automatically” appear only when a 401 is detected;
- **RPC endpoints**: the extension calls new-style endpoints with a slash (`workspace/create`, etc.) and on 404 automatically falls back to the old dot-style ones (`workspace.create`); if `session/page` is unavailable, `session.history` is used;
- **Waiting for full startup**: the readiness signal is the `dsh web:` line printed by both new and old versions; if a very old version never prints it, the extension remembers that (`dsh.quietBoot`) and stops waiting for it.

### Remote server scenario (vscode-server)

The extension declares `extensionKind: ["workspace"]` and runs on the server side in Remote-SSH / Dev Containers and similar scenarios:

1. It automatically detects and installs dsh on the server (`npm install -g @deepseek-ai/dsh`; Node.js and npm are required on the server);
2. **The managed authentication proxy works as usual (since v1.0.2, Issue #24)**: the extension host and dsh are on the same machine, the proxy listens on a random loopback port on the server; the panel address is then forwarded to the client via `vscode.env.asExternalUri` (on the first forward it is enough to confirm the permission); the panel and Copilot bridge no longer get stuck at 401;
3. dsh is started with the remote workspace as its cwd and is registered automatically.

`dshPanel.url` under “Settings → Remote” points to the **actual address on which DSH listens on the remote server**: if DSH listens on `127.0.0.1:3999` on the server, specify `http://127.0.0.1:3999`. If dsh is started automatically by the extension and you want to use `3999`, also set `dshPanel.port`. VS Code workspace settings can override remote user settings. It is normal for the panel to display a different client-side loopback forwarding port from the remote port.

**Security (important)**: the proxy itself does not authenticate — that is how it has always been in the local scenario. In true remote mode this means a port appears on the server's loopback interface that other users of the same machine may discover, so two restrictions were added in v1.0.2:

- In remote mode, the proxy admits anonymous requests only when the **Host equals the authority the extension already forwarded to the client**; everyone else (no key or a different Host) gets 403; the extension's own requests contain a one-time random key in a header;
- The `dshPanel.remoteAuthProxy` switch is provided (default `true`); on a shared multi-user server it is recommended to set it to `false`, and the panel returns to the old “complete browser authentication” prompt.

The default chain with the managed proxy suits the **private loopback forward** provided by VS Code. If the actual forward leads to a non-loopback HTTPS domain, DSH may return 403 by default; the extension will not add that domain to the trusted list automatically and will not rewrite a mismatched `Origin`. Use a private loopback forward (or `ssh -L` with a connection from the local window) and do not open ports or disable DSH security checks for diagnostics.

If DSH runs on another machine and the connection does not go through VS Code Remote, you can create a tunnel manually: `ssh -L 3080:127.0.0.1:3080 user@server`, and set `dshPanel.autoStart` to `false`.

---

## 🧭 Copilot bridge: user guide

> **⚠️ Not recommended:** the Copilot bridge uses more tokens than working in the Original window. Prefer the Original window unless you specifically need to work through Copilot Chat.

### Quick start

1. Open the Chat panel (`Ctrl+Alt+I`) → in the model picker (`Ctrl+Alt+.`) choose a **DeepSeek Harness model** (`DSH (DeepSeek Harness)` or any of the fixed official DeepSeek model entries);
2. Just ask a question, for example “Analyze this project's data” — DSH will perform the task in the workspace with the configured model and call tools to solve it, and the answer is **streamed back** into the chat;
3. Each Copilot chat corresponds to one DSH session: **a new chat automatically creates a new DSH session, and follow-up questions in the same chat use the same session**; you can watch the entire execution live in the DSH panel.

### Models and reasoning effort

- **Model**: the `DSH (DeepSeek Harness)` entry follows the default model from DSH settings (`agent-default-model`) by default; it can also be set via `dshPanel.chatProvider` / `dshPanel.chatModel` (for example, `deepseek-official` / `deepseek-flash`; the corresponding provider must be configured in DSH beforehand). The other entries are fixed **DeepSeek Harness** model records, pinned to the current **active** official DeepSeek models; their names are updated with DeepSeek models (current mapping is in the table below).
- **Reasoning effort**: selected in the model settings in the chat UI (off / low / high / max, synchronized with the DSH session); `dshPanel.dshReasoningEffort` is the fallback setting.

#### Mapping to current DeepSeek models (1.0.0)

On September 10, 2026, DeepSeek released **DeepSeek-V4.1-Flash** (a natively multimodal model) and **moved** the former V4 Flash and V4 Flash Vision Exp into compatibility mode (old names still work; requests are served by V4.1-Flash at Flash pricing) — so only the current entries remain in the model picker (the current DeepSeek Harness models):

| VS Code model entry | DSH-side model ID | Description |
| --- | --- | --- |
| `DSH (DeepSeek Harness)` | Follows DSH settings | The current default model in DSH is `deepseek-flash` (V4.1-Flash) |
| `DeepSeek-V4.1-Flash (DSH)` | `deepseek-flash` | 1M context, native multimodality (the bridge forwards images from the current message) |
| `DeepSeek-V4-Pro (DSH)` | `deepseek-v4-pro` | DeepSeek-V4-Pro-0813 |

> DSH `session.selectModel` checks whether the model is registered in the `llm-deepseek` configuration; for an unregistered id it returns `session/model-unavailable`, and the extension **silently** falls back to the DSH default model — that is why the mapping uses “real DSH-side model ids” rather than obsolete DeepSeek API compatibility names. Since v0.8.48, on the first question in each session an additional drift self-check runs (reading DSH's `session/modelCatalog`): when the mapping does not match, a warning is shown instead of silently continuing.
>
> Entry names and the mapping are updated with DeepSeek models: the `DeepSeek-V4-Flash (DSH)` / `deepseek-v4-flash-vision-exp (DSH)` entries that existed before v1.0.0 were removed; if old sessions or settings still contain their ids, the extension still maps them to `deepseek-flash`. If a name in the dropdown does not match the actual model, it usually means the extension needs an update.

### Switching to another model and back

If you switch to another user model mid-session in Copilot, ask it questions, and then return to the DSH model, the extension **also forwards the intermediate dialogue produced by the other model into the DSH session with a provenance label**; what DSH already answered itself is not sent again (saving tokens and context) — the DSH-side timeline remains complete.

### Main commands

| Command | Action |
| --- | --- |
| `DSH: Reset DSH Session Mapping` | Clear the chat → DSH session mapping; the next question creates a new DSH session |
| `DSH: Check DSH Status` | Check DSH reachability, model-provider registration and the current model configuration |
| `DSH: Diagnose DSH Model Registry` | Export model-registry diagnostic data (for troubleshooting) |
| `DSH: Diagnose Bundled Plugins` | Check whether the bundled plugins are installed in the active DSH web profile, declared there, and identical to the files shipped with the extension; the report opens in the **DSH Bundled Plugins** output channel |

> Canceling the wait does not stop the DSH task: it keeps running in DSH and can be viewed in the panel.

### Bridge settings

| Setting | Default | Description |
| --- | --- | --- |
| `dshPanel.enableDshModel` | `true` | Whether to register the DSH chat model entry (when disabled, the bridge does not work; the panel is unaffected) |
| `dshPanel.chatProvider` / `dshPanel.chatModel` | empty | Provider / model for the `DSH (DeepSeek Harness)` entry (for example, `deepseek-official` / `deepseek-flash`); empty means follow DSH default settings |
| `dshPanel.chatAgentPreset` | empty | Agent preset used when creating a DSH session (for example, `liangshen`); empty = DSH default preset |
| `dshPanel.dshReasoningEffort` | empty | Fallback reasoning effort: off / low / high / max; the UI selection takes priority |
| `dshPanel.chatTimeoutMs` | `900000` | Maximum wait time for one task in milliseconds (15 minutes); after the timeout the task keeps running in the DSH panel |
| `dshPanel.chatSyncLookbackMin` | `60` | Scan window for chat session files (in minutes) |
| `dshPanel.debugModelMessages` | `false` | Debug: write the structure of messages VS Code sends to the model into `.dsh-debug/` |

---

## 🧩 Copilot bridge: how it works

Overall data-flow diagram:

```
Copilot Chat (dialogue prepared by VS Code)
        │  Language Model Provider protocol (vscode.lm.registerLanguageModelChatProvider)
        ▼
This extension (dsh provider)
  1. Noise filtering: remove system prompts, tool definitions and environment/context wrappers (<prompt>/<userRequest>/<instructions>…),
     leaving only real questions and answers plus Copilot memory text
  2. Session mapping: key = Copilot chat sessionId, value = DSH session (one chat — one session)
  3. Incremental synchronization: only what DSH has not seen yet is sent (its own answers are not repeated; questions and answers from other models are appended with a provenance label)
  4. Reasoning-effort synchronization: reasoningEffort selected in the UI is passed to DSH (session.selectModel)
        │  session.create / session.prompt / session.history (DSH RPC)
        ▼
DSH: re-organizes the task with its own harness (memory / skills / AGENTS.md / tools / agent preset) and hands it to the configured model for execution
        │  session event stream (text blocks in assistant/message; in older dsh — text-delta from assistant/chunk)
        ▼
This extension: streams the answer incrementally back into the Copilot Chat window
```

> **Answer channel (v1.0.0 fix)**: starting with dsh 0.2.x, assistant text arrives as “one `assistant/message` event per step” (the text is in `text` blocks of `data.message.content`; `reasoning` / `tool-call` blocks are not sent out), and the old incremental `assistant/chunk` channel is no longer sent. The extension now understands both protocol generations: the new protocol writes the answer by whole messages, the old one still writes it incrementally via `text-delta` (when history replay only has a whole `block-end`, the whole text is used without duplication). If a round ends without any text, the answer contains an explicit warning instead of silent emptiness.

Key points:

- **Noise filtering**: each message VS Code passes to the model may contain `<instructions>` wrappers (references to .copilot/instructions, AGENTS.md), `<prompt>` with the real question, `<userMemory>/<sessionMemory>` memory blocks, and so on. The extension extracts only the real question and memory text — DSH's own harness is responsible for organizing context, so the two harnesses do not get in each other's way.
- **Session mapping (direct by sessionId)**: every Copilot chat has a unique file on disk, `workspaceStorage/<hash>/chatSessions/<sessionId>.jsonl` (the file name is the sessionId). The extension builds a one-to-one “chat → DSH session” mapping keyed by `m-<sessionId>`:
  - non-first turn: the chat file is identified by “the last question in the file == the previous question of the current transcript” (the previous turn is necessarily already on disk — no races or waiting);
  - first turn: a new chat file at that moment contains only metadata, so the current chat is identified as “an empty chat file created in the last 60 seconds”;
  - Windows / macOS / Linux are supported, as are the various user-data directories of vscode-server (Remote-SSH / WSL / Dev Containers), with the current workspace preferred;
  - fallback: in rare cases such as a race when writing the request to disk, a hash of the first question together with a transcript check is used so sessions cannot be confused.
- **Incremental synchronization (token savings)**: DSH replays what it already answered itself, so the extension sends only “what is new after the last DSH answer” — in an ongoing dialogue only the new question is sent; when switching to another model and back, external questions and answers are appended with the `【Copilot 其他模型回答】` provenance label.
- **Clean write-back**: a regular request to DSH in an ongoing dialogue no longer gets the `用户：` prefix; the `【历史对话上下文】/【当前提问】` wrapper is used only when history needs to be passed. A Copilot answer no longer shows the `⏳ 已提交给 DeepSeek Harness…` placeholder prefix; an invisible provenance marker is used instead.
- **Images and visual input**: images in the current user message (PNG/JPEG/WebP/GIF) are forwarded as image parts of the DSH request; images from history are kept by the DSH session itself. If an older DSH version rejects images, the extension automatically falls back to plain text and reports this in the answer. An image-only question gets the `[图片]` placeholder so that session mapping does not break.
- **Invalid-session recovery**: if the mapped DSH session was deleted or is unavailable, the bridge creates a new DSH session, replays the current context into it, and updates the mapping so the current dialogue does not hang forever.
- **Dual-delivery deduplication**: VS Code delivers the same question twice (bare question + context variant); the extension recognizes it as one task, executes it once, and simply replays the same answer to the second stream.
- **Parallel operation**: when several chats use DSH models at the same time, each chat independently finds its session and receives its answer in parallel; the extension memoizes and caches launch detection and file parsing so parallel requests do not slow each other down.

---

## 🌱 Version status statement

**2.0.0 adds active VS Code editor context and makes English the primary project and documentation language; starting with 1.0.0 the version is official; 1.0.1 adds support for the official Windows desktop app; 1.0.2 supports Remote-SSH / Dev Containers; 1.1.0 lets you sign in to a DeepSeek account from a remote panel in the local browser; 1.1.1 fixes the panel copy button (clipboard through the host); 1.1.2 supports custom install directories of the desktop app (for example, E:\DSH); 1.1.3 protects companion plugins from removal and adds fallback handling for anchor file links**: both feature lines — “Original window” (panel) and the Copilot bridge — have long been used by the author and are covered by regression tests; all features are fully implemented and working:

- Two feature lines: **Original window** (embedding the unchanged DSH web interface in a sidebar / editor tab) and the **Copilot bridge** (registering DSH as a VS Code chat model) — the bridge keeps following DeepSeek model and dsh version evolution; on a mismatch it warns explicitly in the extension instead of degrading silently;
- Everyone is welcome to test and use the extension on different operating systems (Windows / macOS / Linux, and in remote scenarios: Remote-SSH, WSL, Dev Containers);
- If you run into problems, report them in [GitHub Issues](https://github.com/nnoskov/DSH-for-VS-Code/issues); the author will try to respond and improve the extension;
- To reiterate: **the Copilot bridge does not affect the “Original window” mode** — the panel always displays the DSH web interface faithfully, injects nothing, changes nothing and intercepts nothing on the page, and does not interfere with your DSH plugin development or UI setup. (The only two exceptions are two optional companion plugins: `dsh-webview-clipboard`, which fixes macOS clipboard shortcuts, and `dsh-vscode-file-links`, which redirects dialog file links to the VS Code Explorer; both ship with the extension and can be disabled with one click.)

---

## 🔧 Install from source (development mode)

This extension is written in plain JavaScript: no npm install or compilation is required:

```bash
git clone https://github.com/nnoskov/DSH-for-VS-Code.git
code DSH-for-VS-Code
```

In VS Code, press `F5` to open an Extension Development Host window, then open your project folder there. To build and install your own package:

```bash
npx --yes @vscode/vsce package --allow-missing-repository
code --install-extension dsh-panel-vscode-<version>.vsix
```

## Prerequisites and known limitations

- **Prerequisites**: an installed DeepSeek Harness. The extension automatically detects all three variants; you can also set a full path in `dshPanel.dshCommand`: ① a global install with `npm install -g @deepseek-ai/dsh`; ② `npx @deepseek-ai/dsh`; ③ the **official Windows desktop app** (since v1.0.1 its bundled CLI is detected automatically; npm/Node are not needed). DSH's standard response headers do not set `X-Frame-Options` / a strict CSP, so the page embeds normally via an iframe.
- **Known limitations**: the DSH frontend behaves as a singleton with multiple webviews in VS Code (multiple instances work fine in a regular browser; this is a DSH frontend implementation issue), so the editor tab and the sidebar cannot load DSH at the same time yet. The extension works around this with a “single active view” strategy (opening the tab makes the sidebar yield automatically by showing a placeholder, and closing the tab restores the sidebar). In Remote-SSH / Dev Containers, the tab and sidebar forward addresses may coincide on the same client port (same origin), in which case this isolation trick does not apply, but “single active view” still does.
