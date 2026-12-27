const vscode = require('vscode');
const http = require('http');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const { spawn, exec, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

const VIEW_ID = 'dsh.webview';
const DEFAULT_URL = 'http://127.0.0.1:3080';

// Reference to the current webview view, used by the "Refresh" command.
let activeView = null;
// The dsh child process started by this extension; an existing service is reused but neither tracked nor managed.
let managedChild = null;
// Prevents multiple view instances from triggering startup at the same time.
let ensurePromise = null;
// The resolved dsh invocation: { cmd, prefix, kind }. null means it has not been resolved yet or none are available.
// Priority: dsh on PATH (npm global install) → the official Windows desktop app's bundled CLI → npx cache install.
let dshInvocation = null;
let dshInvocationAt = 0;
// Editor tab mode: the currently open DSH tab panel (null when not open).
let activeTab = null;
// Extension context (globalState persists session mappings).
let gContext = null;
// Whether the dsh language model provider (DSH (DeepSeek Harness) in the model picker) was registered successfully.
let dshModelProviderRegistered = false;
// Starting with dsh 0.1.2-rc, web browser authentication uses a per-process launch token (changes on every restart and is learned from stdout).
let dshLaunchToken = null;
let dshLaunchTokenTarget = null;
// Managed authentication proxy (null = not created or unavailable: target is non-loopback, or disabled by configuration in a remote scenario).
let authProxy = null;
let activeProxyConfiguredToken = null;
// Concurrency deduplication for ensureAuthProxy: create it only once when multiple views/APIs trigger it simultaneously.
let authProxyPromise = null;
// Set when an older dsh does not recognize --no-open (after a quick exit during startup, automatically omit the flag and retry).
let dshNoOpenBroken = false;
// Whether dsh supports web browser authentication (set to true when a token line is first captured from stdout;
// after confirming an older dsh, set it to false and persist it, so the startup wait logic skips the authentication wait accordingly).
let dshAuthCapable;
// Timestamp of the last "dsh web: <url>" output line (printed by both old and new versions as the fully started signal).
let dshBootAnnouncedAt = 0;
// In-process cached result of probing --no-open support (undefined = not probed).
let dshNoOpenSupported;
// Last time the authentication guidance prompt was shown (cooldown to avoid repeated interruptions).
let lastAuthPromptAt = 0;
// Reload function for tab mode (re-renders the tab after authentication guidance completes).
let tabReloadFn = null;

/**
 * Read configuration.
 */
function cfg() {
  return vscode.workspace.getConfiguration();
}

function getConfiguredUrl() {
  const config = cfg();
  const key = 'dshPanel.url';
  const url = config.get(key, DEFAULT_URL);
  // Normally use VS Code's merged value. On some remote hosts, inspect reports the remote user value while get still returns the client value.
  // Fix only that fallback: do not overwrite workspace settings, and do not treat a mixed globalValue as the remote user value.
  if (!vscode.env?.remoteName || typeof config.inspect !== 'function') return url;
  const values = config.inspect(key);
  const remote = values?.globalRemoteValue;
  if (typeof remote !== 'string' || !remote.trim() ||
      values.workspaceValue !== undefined || values.workspaceFolderValue !== undefined ||
      values.policyValue !== undefined || (values.globalValue !== undefined && values.globalValue !== remote)) return url;
  const local = values.globalLocalValue;
  return url === (local === undefined ? DEFAULT_URL : local) ? remote : url;
}

function getUrl() {
  return splitDshTarget(getConfiguredUrl()).url;
}

// ── Configuration input sanitization (security hardening: the settings below pass through a child process launched with shell:true and must be restricted to a safe character set) ──
// Hostname allowlist: IPv4/IPv6 literals and domain names.
const HOST_PATTERN = /^[A-Za-z0-9._:-]+$/;
// Shell metacharacters: reject if present (interpreted by both cmd.exe and POSIX sh).
const SHELL_META_PATTERN = /[&|<>^%!"`;]|\r|\n/;
const DEFAULT_PORT = 3080;

function getHost() {
  const raw = String(cfg().get('dshPanel.host', '127.0.0.1') || '').trim();
  // Any invalid value (including shell metacharacters) falls back to the default loopback address, closing startDsh argument injection.
  return HOST_PATTERN.test(raw) ? raw : '127.0.0.1';
}

function getPort() {
  // Enforce an integer and validate the port range: closes shell-interpolation injection in freePort and argument injection in startDsh.
  const n = Math.floor(Number(cfg().get('dshPanel.port', DEFAULT_PORT)));
  return Number.isFinite(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
}

/** Sanitize a user-configured command: reject shell metacharacters (spaces are allowed; the Windows shell quotes the command before launch). */
function sanitizeCommand(cmd) {
  const s = String(cmd || '').trim();
  if (!s || SHELL_META_PATTERN.test(s)) return null;
  return s;
}

function getDshCommand() {
  // If the configured command is invalid (contains metacharacters), fall back to 'dsh'; if probing fails later, it naturally falls through to the desktop app/npx fallback.
  return sanitizeCommand(cfg().get('dshPanel.dshCommand', 'dsh')) || 'dsh';
}

// ── Support for the official Windows desktop app (Electron application) ──
// The desktop app embeds the full dsh runtime in app.asar and ships a directly invocable CLI:
//   <installation directory>\resources\runtime\cli\bin\dsh.cmd
// It runs the dsh CLI in Node mode using the Electron bundled with the app (`dsh web` still uses the web profile),
// so neither dsh on PATH nor npm / Node is required. The desktop app's own backend is fixed on
// 127.0.0.1:19387 + the desktop profile, with browser authentication (the token is only issued through Electron IPC),
// so it cannot be reused externally; therefore we start a web profile instance using the CLI bundled with the desktop app.
const DESKTOP_UNINSTALL_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';
const DESKTOP_CLI_REL = path.join('resources', 'runtime', 'cli', 'bin', 'dsh.cmd');
// Desktop CLI probe cache: the value is {cmd, installDir} or null; both positive and negative results are cached for 5 minutes,
// to avoid querying the registry on every panel refresh (a newly installed desktop app takes effect within 5 minutes; reloading the window rechecks immediately).
let desktopDshCache;
let desktopDshCacheAt = 0;
const DESKTOP_DSH_CACHE_MS = 5 * 60 * 1000;

/**
 * Execute a command and determine whether it succeeded (exit code === 0).
 * Runs on the machine hosting the extension — the local machine in local scenarios, or the remote server in Remote/vscode-server scenarios.
 * @param {string} cmd
 * @param {string[]} args
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
/**
 * Command text used when launching via cmd.exe on Windows: a single-file command containing spaces must be quoted as a whole.
 * The official desktop app's CLI path looks like
 *   C:\Users\<user>\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd
 * and contains spaces; without quotes, cmd.exe splits it at the spaces.
 * @param {string} cmd
 * @returns {string}
 */
function shellCommandText(cmd) {
  return (process.platform === 'win32' && /\s/.test(cmd) && fs.existsSync(cmd)) ? '"' + cmd + '"' : cmd;
}

function runCommandOk(cmd, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    // Defense in depth (PR #12 idea): cmd comes from getDshCommand() (already sanitized); reject it again here.
    if (typeof cmd !== 'string' || cmd === '' || SHELL_META_PATTERN.test(cmd)) {
      resolve(false);
      return;
    }
    // Same rules as startDsh: contains spaces and is an existing file → quote it; multi-token prefix → shell tokenization.
    // On POSIX, shell:false passes arguments directly to the process as an array (no interpreter, no injection surface);
    // On Windows, shell:true is required to reach the dsh.cmd shim (Node ≥18.20 without a shell cannot execute
    // .cmd files and throws EINVAL; CVE-2024-27980 mitigation). The injection surface is narrowed by the sanitization + allowlist above.
    const cmdText = shellCommandText(cmd);
    const child = spawn(cmdText, args, {
      shell: process.platform === 'win32',
      stdio: 'ignore',
      windowsHide: true
    });
    let settled = false;
    const finish = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    child.on('error', () => finish(false));
    child.on('exit', (code) => finish(code === 0));
    setTimeout(() => {
      try { child.kill(); } catch (_) { /* noop */ }
      finish(false);
    }, timeoutMs);
  });
}

/**
 * Execute a command and capture stdout (used to probe dsh capabilities, such as `dsh web --help`).
 * @param {string} cmd
 * @param {string[]} args
 * @param {number} timeoutMs
 * @returns {Promise<string>} stdout (throws on failure)
 */
function runCommandOutput(cmd, args, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    // Defense in depth (PR #12 idea): same as runCommandOk.
    if (typeof cmd !== 'string' || cmd === '' || SHELL_META_PATTERN.test(cmd)) {
      reject(new Error('命令包含 shell 元字符或为空，已拒绝执行'));
      return;
    }
    if (process.platform === 'win32') {
      // Windows: dsh is a .cmd shim and must go through cmd.exe (without a shell it fails with EINVAL/ENOENT;
      // see the CVE-2024-27980 mitigation); cmd/arguments are sanitized and paths with spaces are quoted.
      const quoted = shellCommandText(cmd);
      exec(`${quoted} ${args.join(' ')}`, {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024
      }, (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout || ''));
      });
    } else {
      // POSIX: execFile runs without a shell — arguments are passed directly to the process as an array (adopting PR #12's second line of defense:
      // even if sanitization is bypassed, metacharacters are only literal filename characters and cannot inject anything).
      execFile(cmd, args, {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024
      }, (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout || ''));
      });
    }
  });
}

/**
 * Parse InstallLocation lines from the output of `reg query … /f "DeepSeek Harness" /d`.
 * Registry output looks like `    InstallLocation    REG_SZ    D:\Apps\DeepSeek Harness`.
 * @param {string} stdout
 * @returns {string[]}
 */
function parseRegInstallLocations(stdout) {
  const dirs = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = /^\s*InstallLocation\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/i.exec(line);
    if (m) dirs.push(m[1]);
  }
  return dirs;
}

/**
 * Pick the first candidate installation directory that contains the desktop app's bundled CLI (pure function for testability).
 * @param {string[]} dirs Candidate installation directories
 * @param {(p: string) => boolean} [exists] Existence check (injected in tests)
 * @returns {{cmd: string, installDir: string} | null}
 */
function pickDesktopCli(dirs, exists = fs.existsSync) {
  const seen = new Set();
  for (const dir of dirs || []) {
    if (typeof dir !== 'string' || dir.trim() === '') continue;
    const key = dir.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const cli = path.join(dir, DESKTOP_CLI_REL);
    if (exists(cli)) return { cmd: cli, installDir: dir };
  }
  return null;
}

/**
 * Parse uninstall-entry subkey paths appearing in the output of `reg query <key> /s …`.
 *
 * Why this is needed (Issue #29): `reg query … /s /f "DeepSeek Harness" /d` prints only
 * value lines with a data match; when the desktop app is installed in a custom directory (such as E:\DSH), the InstallLocation data
 * does not contain the product name, so that line never appears in the output. The old implementation only looked for InstallLocation lines in the output
 * and therefore missed custom-directory installations (the default install path itself contains "DeepSeek Harness", so this was never exposed).
 * Here we first extract the matched subkeys, then read all values with `reg query <subkey>` one by one, regardless of whether the install path contains the product name.
 * @param {string} stdout
 * @returns {string[]} Uninstall-entry subkey paths (deduplicated)
 */
function parseRegKeyPaths(stdout) {
  const keys = [];
  const seen = new Set();
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    if (!/^HKEY_/i.test(raw)) continue; // Value lines are indented; the Root hint line is not a key path
    const key = raw.trim();
    if (key === '' || !/\\Uninstall\\/i.test(key)) continue;
    const lower = key.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    keys.push(key);
  }
  return keys;
}

/** Get the parent directory of a Windows-style path (does not depend on the host platform's path implementation, for easier cross-platform testing). */
function windowsDirname(p) {
  const v = String(p || '').trim().replace(/[\\/]+$/, '');
  const idx = Math.max(v.lastIndexOf('\\'), v.lastIndexOf('/'));
  return idx > 0 ? v.slice(0, idx) : v;
}

/**
 * Find installation directories in the full output of `reg query <uninstall subkey>`.
 * InstallLocation takes priority; if it is missing, infer the directory from the executable in DisplayIcon / UninstallString
 * (some installer versions or cleanup tools remove InstallLocation, but these two entries remain).
 * @param {string} stdout
 * @returns {string[]} Candidate installation directories
 */
function parseRegSubkeyDirs(stdout) {
  const dirs = [];
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const m = /^\s*(InstallLocation|DisplayIcon|UninstallString)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/i.exec(raw);
    if (!m) continue;
    const name = m[1].toLowerCase();
    const rawValue = m[2].trim();
    if (name === 'installlocation') {
      dirs.push(rawValue.replace(/^"(.*)"$/, '$1'));
      continue;
    }
    if (name === 'displayicon') {
      // DisplayIcon looks like `E:\DSH\DeepSeek Harness.exe,0`; `"E:\DSH\x.exe",0` has also been seen.
      const comma = rawValue.indexOf(',');
      let exe = (comma > 0 ? rawValue.slice(0, comma) : rawValue).trim();
      exe = exe.replace(/^"(.*)"$/, '$1').trim();
      const dir = windowsDirname(exe);
      if (dir) dirs.push(dir);
      continue;
    }
    // UninstallString looks like `"E:\DSH\Uninstall DeepSeek Harness.exe" /currentuser /S`
    const quoted = /^"([^"]+)"/.exec(rawValue);
    const exe = quoted ? quoted[1] : rawValue.split(/\s+/)[0];
    const dir = windowsDirname(exe);
    if (dir) dirs.push(dir);
  }
  return dirs;
}

/**
 * Expand %VAR% in REG_EXPAND_SZ values (such as %ProgramFiles%); otherwise the literal path will never exist.
 * @param {string} value
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
function expandRegEnv(value, env) {
  const source = env || process.env;
  return String(value || '').replace(/%([^%]+)%/g, (whole, name) => {
    const hit = source[name] !== undefined ? source[name] : source[String(name).toUpperCase()];
    return typeof hit === 'string' && hit !== '' ? hit : whole;
  });
}

/**
 * Probe the official Windows desktop app's bundled CLI.
 * Installation location sources: 1) Registry uninstall entries — prefer InstallLocation from the matched subkey (covers custom
 * install drives/directories and fixes Issue #29); when missing, infer it from DisplayIcon / UninstallString;
 * the old "find InstallLocation lines directly in /f /d output" approach remains as a fallback (faster for default paths);
 * 2) fallback to common default directories (registry cleaned, installer path variants, etc.).
 * @param {{run?: (cmd: string, args: string[], timeoutMs: number) => Promise<string>,
 *          exists?: (p: string) => boolean, env?: Record<string, string | undefined>,
 *          force?: boolean}} [opts] Test injection points (run/exists/env); force allows the parsing logic to run on non-Windows systems
 * @returns {Promise<{cmd: string, installDir: string} | null>}
 */
async function probeDesktopDshCli(opts = {}) {
  if (process.platform !== 'win32' && !opts.force) return null;
  const run = typeof opts.run === 'function' ? opts.run : runCommandOutput;
  const exists = typeof opts.exists === 'function' ? opts.exists : fs.existsSync;
  const env = opts.env || process.env;
  const dirs = [];
  const keys = [
    'HKCU\\' + DESKTOP_UNINSTALL_KEY,
    'HKLM\\' + DESKTOP_UNINSTALL_KEY,
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
  ];
  // Subkey paths may contain spaces (uninstall entries named after the product) and must be quoted when passed as cmd.exe arguments.
  const quoteArg = (s) => (/\s/.test(s) ? '"' + s + '"' : s);
  for (const key of keys) {
    let out = '';
    try {
      // /f … /d searches "data"; the uninstall entry's DisplayName is "DeepSeek Harness <version>".
      out = await run('reg', ['query', key, '/s', '/f', '"DeepSeek Harness"', '/d'], 8000);
    } catch (_) {
      continue; // No match in this hive or no permission: continue to the next one
    }
    // A) Legacy parse: when the installation path itself contains the product name (default install directory), this line is printed and can be used directly.
    dirs.push(...parseRegInstallLocations(out));
    // B) New parse: read all values of each matched uninstall subkey — this also finds custom directories (E:\DSH).
    for (const subkey of parseRegKeyPaths(out).slice(0, 16)) {
      try {
        const detail = await run('reg', ['query', quoteArg(subkey)], 6000);
        dirs.push(...parseRegSubkeyDirs(detail));
      } catch (_) {
        // Failed to read the subkey (permissions/already uninstalled): skip it
      }
    }
  }
  // 2) Fallback to default installation directories (registry cleaned, installer path variants, etc.).
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  dirs.push(path.join(localAppData, 'Programs', 'DeepSeek Harness'));
  dirs.push(path.join(env.ProgramFiles || 'C:\\Program Files', 'DeepSeek Harness'));
  dirs.push(path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'DeepSeek Harness'));
  return pickDesktopCli(dirs.map((dir) => (typeof dir === 'string' ? expandRegEnv(dir, env) : dir)), exists);
}

/** Locate the desktop app's bundled CLI (cached to avoid querying the registry on every panel refresh). */
async function findDesktopDshCli() {
  if (desktopDshCache !== undefined && (Date.now() - desktopDshCacheAt) < DESKTOP_DSH_CACHE_MS) {
    return desktopDshCache;
  }
  const found = await probeDesktopDshCli();
  desktopDshCache = found;
  desktopDshCacheAt = Date.now();
  return found;
}

/**
 * Resolve an available dsh invocation, returning { cmd, prefix, kind } or null in priority order.
 * 1) The configured dsh command (default 'dsh', i.e. an npm global install on PATH);
 * 2) The official Windows desktop app's bundled CLI (no PATH / npm / Node required; the desktop app includes the Electron runtime);
 * 3) An npx cache install (npx installs only into the npx directory and does not write to the global PATH,
 *    so 'dsh' is not on PATH, but 'npx @deepseek-ai/dsh' can still run).
 * Probing npx uses --no-install: it only checks the local/global/npx caches and does not trigger a download when missing,
 * preserving the existing flow of showing an install prompt when nothing is installed.
 * @param {{probe?: (cmd: string, args: string[]) => Promise<boolean>, desktop?: {cmd: string, installDir?: string} | null}} [opts]
 *   Test injection points: probe overrides command probing, desktop overrides the desktop discovery result.
 * @returns {Promise<{cmd: string, prefix: string[], kind: string, installDir?: string} | null>}
 */
async function resolveDshInvocation(opts) {
  const probe = (opts && opts.probe) || runCommandOk;
  const cmd = getDshCommand();
  if (await probe(cmd, ['--version'])) {
    return { cmd, prefix: [], kind: 'command' };
  }
  const hasDesktopOverride = !!opts && Object.prototype.hasOwnProperty.call(opts, 'desktop');
  const desktop = hasDesktopOverride ? opts.desktop : await findDesktopDshCli();
  if (desktop) {
    if (await probe(desktop.cmd, ['--version'])) {
      console.info('[DeepSeek Harness] 使用官网 Windows 桌面版内置 dsh：' + desktop.cmd);
      return { cmd: desktop.cmd, prefix: [], kind: 'desktop', installDir: desktop.installDir };
    }
    console.warn('[DeepSeek Harness] 检测到官网桌面版，但其内置 dsh CLI 无法运行：' + desktop.cmd);
  }
  if (await probe('npx', ['--no-install', '@deepseek-ai/dsh', '--version'])) {
    return { cmd: 'npx', prefix: ['--yes', '@deepseek-ai/dsh'], kind: 'npx' };
  }
  return null;
}

/**
 * Install dsh (npm global install). In a remote scenario, this runs on the server.
 * @returns {Promise<void>}
 */
function installDsh() {
  return new Promise((resolve, reject) => {
    exec('npm install -g @deepseek-ai/dsh', {
      timeout: 300000,
      windowsHide: true
    }, (err, _stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || '').trim() || err.message));
      } else {
        resolve();
      }
    });
  });
}

/**
 * Ensure dsh is installed. If it is not installed, prompt the user according to configuration and install it on their behalf.
 * @returns {Promise<boolean>} Whether it is installed and available in the end.
 */
async function ensureDshInstalled() {
  // Reuse a previously resolved invocation (for 15 minutes): avoids spawning a probe subprocess for
  // dsh/npx on every request (repeated probing during concurrent chats slows down the extension host and makes later chats lag).
  if (dshInvocation && (Date.now() - dshInvocationAt) < 15 * 60 * 1000) {
    return true;
  }
  const inv = await resolveDshInvocation();
  if (inv) {
    dshInvocation = inv;
    dshInvocationAt = Date.now();
    return true;
  }

  if (!cfg().get('dshPanel.autoInstallDsh', true)) {
    return false;
  }

  const choice = await vscode.window.showWarningMessage(
    'DeepSeek Harness (dsh) is not installed in the current environment. Would you like to install it now?',
    { modal: true },
    'Install'
  );
  if (choice !== 'Install') {
    return false;
  }

  const installed = await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: 'Installing DeepSeek Harness (npm install -g @deepseek-ai/dsh)…',
    cancellable: false
  }, async () => {
    try {
      await installDsh();
      return true;
    } catch (e) {
      // Desktop app users usually do not have Node/npm: explicitly offer the "install the desktop app" option so they do not have to dig through logs.
      const hint = process.platform === 'win32'
        ? ' Alternatively, you can switch to the official Windows desktop version—the extension will detect it automatically—or specify the path to its CLI executable directly within `dshPanel.dshCommand`. '
        : '';
      vscode.window.showErrorMessage(`DeepSeek Harness installation failed: ${e.message}${hint}`);
      return false;
    }
  });

  if (!installed) {
    return false;
  }
  const after = await resolveDshInvocation();
  if (after) {
    dshInvocation = after;
    dshInvocationAt = Date.now();
    return true;
  }
  return false;
}

/**
 * Workspace directory: prefer the first workspace folder opened in VS Code; otherwise fall back to the user's home directory.
 * This is the workspace (cwd) used when dsh starts.
 * @returns {string}
 */
function getWorkspaceDir() {
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length > 0) {
    return folders[0].uri.fsPath;
  }
  return os.homedir();
}

/**
 * Probe whether the DSH service is reachable. A successful connection (any status code) means it is already running.
 * @param {string} url
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
function checkUrl(url, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const lib = url.startsWith('https://') ? https : http;
    const req = lib.get(url, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(false);
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Send a JSON-RPC request to a DSH /api endpoint.
 * @param {string} url
 * @param {object} payload
 * @param {number} timeoutMs
 * @returns {Promise<any>}
 */
function httpPostJson(url, payload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (e) {
      reject(e);
      return;
    }
    const lib = target.protocol === 'https:' ? https : http;
    const data = JSON.stringify(payload);
    // In remote mode the proxy rejects requests without a key: the extension's own /api calls always include the current proxy key
    // (when connecting directly to dsh, this extra custom header is ignored by dsh and has no side effects).
    const proxyAuth = (remoteAuthProxyKey() || {});
    const req = lib.request({
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        ...proxyAuth
      }
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        let out;
        try {
          out = JSON.parse(body);
        } catch {
          out = { raw: body };
        }
        out.__httpStatus = res.statusCode;
        resolve(out);
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.write(data);
    req.end();
  });
}

/**
 * Determine whether a content block injected by VS Code is "non-conversational" (system prompt/environment info/context reminder, etc.).
 * @param {string} t
 * @returns {boolean}
 */
function isJunkUserText(t) {
  if (!t) return true;
  if (/^You are an expert/i.test(t)) return true; // VS Code system prompt (includes <instructions><skills><description>, etc.)
  if (t.indexOf('<instructions>') >= 0 && t.indexOf('<skills>') >= 0) return true;
  if (/^\s*<(environment_info|workspace_info|context|reminderInstructions|user_info|instructions|userMemory|sessionMemory|repoMemory)>/.test(t)) return true;
  return false;
}

/**
 * Extract the actual user request from a <userRequest>...</userRequest> wrapper; return null if it is not wrapped.
 * @param {string} t
 * @returns {string|null}
 */
function extractUserRequest(t) {
  let m = t.match(/<userRequest>\s*([\s\S]*?)\s*<\/userRequest>/);
  if (m) return m[1].trim();
  // VS Code also wraps the actual request in <prompt>…</prompt> (often preceded by instructions/context blocks)
  m = t.match(/<prompt>\s*([\s\S]*?)\s*<\/prompt>/);
  return m ? m[1].trim() : null;
}

/**
 * Strip the Copilot instructions preamble and <instructions>…</instructions> blocks injected by VS Code.
 * These are "context", not a user request; DSH has its own instruction system, so they should not be returned as conversation content.
 * @param {string} t
 * @returns {string}
 */
function stripCopilotContext(t) {
  let s = String(t || '');
  // Remove <instructions>…</instructions> (including .copilot/instructions attachments and AGENTS.md references, etc.)
  s = s.replace(/<instructions>[\s\S]*?<\/instructions>/gi, '');
  // Remove VS Code's instructions preamble sentences (fallback for Chinese and English variants)
  s = s.replace(/when generating code, please follow these user provided coding instructions\.?/gi, '');
  s = s.replace(/you can ignore an instruction if it contradicts a system message\.?/gi, '');
  return s.trim();
}

/**
 * Register the current VS Code workspace in DSH's workspace list.
 * workspace/create is idempotent: it returns the existing record when present and does not create duplicates.
 * Best effort; failure does not affect panel rendering.
 * @returns {Promise<boolean>}
 */
async function registerWorkspace() {
  if (!cfg().get('dshPanel.autoRegisterWorkspace', true)) {
    return false;
  }
  try {
    const base = await apiBase();
    const value = await dshRpc(base, 'workspace.create', { path: getWorkspaceDir() }, 8000);
    return !!value;
  } catch {
    return false;
  }
}

// =====================================================================
// dsh web browser authentication (added in dsh 0.1.2-rc) and the local managed authentication proxy
// ---------------------------------------------------------------------
// Each time the new dsh web starts, it generates a "process launch token" and prints an authentication link to stdout in this form:
//   dsh web: http://127.0.0.1:3080/?token=<64-character token>
// When a browser opens the link, the server exchanges the token for a signed `HttpOnly; SameSite=Strict`
// Cookie (bound to the request Host); after that, all requests pass with the Cookie, while bare addresses always return 401.
// /api additionally has a browser trust fence: Host must be loopback (or trusted), Origin must match Host,
// and cross-site sec-fetch-site is rejected.
//
// Inside a webview, the dsh page is in a third-party iframe context, where a SameSite=Strict Cookie
// can be neither set nor sent, so loading the token link directly in an iframe is unreliable. Therefore:
// the extension captures the token link from stdout and starts an "authentication proxy" on a random local loopback port; the proxy
// exchanges the token for a Cookie, then injects Cookie and Host into every forwarded request. The webview and
// the extension's own /api calls all go through the proxy — without disabling any dsh security mechanism, and transparently throughout.
// =====================================================================

const AUTH_PROXY_STATE_KEY = 'dsh.webAuth.tokenCache';

/**
 * Whether dshPanel.url points to a loopback address (from the extension host's perspective).
 *
 * The extension declares `extensionKind: ["workspace"]`, so under local / WSL Remote / Remote-SSH /
 * Dev Containers the extension host runs on the same machine as dsh: as long as the url is a loopback address, the host can connect directly,
 * and the managed authentication proxy can also be created (the proxy listens on the host's loopback). The only difference is "whether the client webview can
 * directly reach the host's 127.0.0.1" — WSL can (VS Code's localhost forwarding), while true remote cannot
 * and needs asExternalUri to forward the proxy port once (see toClientUrl).
 * @returns {boolean}
 */
function isLocalLoopbackTarget() {
  try {
    const u = new URL(getUrl());
    return isLoopbackHostname(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Whether this is a "true remote" window: Remote-SSH / Dev Containers, etc., where the client webview cannot reach
 * the host's 127.0.0.1 and the port must be forwarded to the client via asExternalUri.
 * WSL Remote is the exception: VS Code's localhost forwarding lets the Windows side reach the WSL loopback directly, so no forwarding is needed.
 * @returns {boolean}
 */
function needsPortForwarding() {
  return !!(vscode.env && vscode.env.remoteName && vscode.env.remoteName !== 'wsl');
}

/**
 * Convert an "extension-host-reachable address" into a "client webview/browser-reachable address".
 * For true remote, establish port forwarding via vscode.env.asExternalUri (returning a client-local forwarded address or tunnel domain);
 * for local / WSL, return it unchanged (behavior is unchanged).
 * @param {string} url
 * @returns {Promise<{url: string, forwarded: boolean}>} forwarded=false means no forwarding is needed or forwarding failed
 */
async function toClientUrlInfo(url) {
  if (!needsPortForwarding()) return { url, forwarded: false };
  try {
    const external = await vscode.env.asExternalUri(vscode.Uri.parse(url));
    const out = external && typeof external.toString === 'function' ? external.toString() : '';
    return { url: out || url, forwarded: !!out };
  } catch (e) {
    console.warn('[DeepSeek Harness] asExternalUri 端口转发失败，退回宿主地址：' + ((e && e.message) || e));
    return { url, forwarded: false };
  }
}

/**
 * Shorthand for toClientUrlInfo: return just the address (falling back to the host address if forwarding fails).
 * @param {string} url
 * @returns {Promise<string>}
 */
async function toClientUrl(url) {
  return (await toClientUrlInfo(url)).url;
}

/** Host normalization matching the dsh server: new URL('http://' + host).host. */
function normAuthority(hostHeader) {
  try {
    return new URL('http://' + String(hostHeader || '')).host;
  } catch {
    return undefined;
  }
}

function isLoopbackHostname(hostname) {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostname);
}

/** The token in a loopback authentication link is not part of the service address and must not enter the iframe base URL, error messages, or cache keys. */
function splitDshTarget(raw) {
  try {
    const u = new URL(raw);
    if (!['http:', 'https:'].includes(u.protocol) || !isLoopbackHostname(u.hostname) || !u.searchParams.has('token')) {
      return { url: raw, token: null };
    }
    const values = u.searchParams.getAll('token');
    const token = values.length === 1 && /^[A-Za-z0-9_.-]+$/.test(values[0]) ? values[0] : null;
    u.searchParams.delete('token');
    return { url: !u.search && !u.hash && u.pathname === '/' && !u.username && !u.password ? u.origin : u.toString(), token };
  } catch {
    return { url: raw, token: null };
  }
}

function dshAuthTargetKey(raw) {
  try {
    const u = new URL(splitDshTarget(raw).url);
    u.hash = '';
    return u.href;
  } catch { return raw; }
}

/** For troubleshooting, show only the connection endpoint, not URL queries, authentication parameters in the path, or the username. */
function dshConnectionHint(raw) {
  try {
    const url = new URL(raw);
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : '配置的 DSH 地址';
  } catch { return '配置的 DSH 地址'; }
}

function tokenForTarget(url) {
  return dshLaunchTokenTarget === dshAuthTargetKey(url) ? dshLaunchToken : null;
}

/** Extract the token parameter value from an authentication link or a bare token string. */
function extractTokenParam(input) {
  const s = String(input || '').trim();
  if (/^[A-Za-z0-9_.\-]{16,}$/.test(s)) return s; // Already a token
  const m = s.match(/[?&]token=([A-Za-z0-9_.\-]+)/);
  return m ? m[1] : null;
}

/**
 * Learn/update the dsh launch token (from a stdout line or an authentication link pasted by the user).
 * After an update, immediately and silently exchange a Cookie for the proxy's local origins (127.0.0.1 / localhost),
 * and cache the token in globalState for reuse by other VS Code windows / after a reload (without interruption).
 * @param {string} tokenOrUrl
 * @returns {boolean} Whether the token was extracted successfully
 */
/** Record/persist dsh's web authentication capability (true = supported, false = old version without authentication). */
function setDshAuthCapable(value) {
  dshAuthCapable = value;
  if (gContext) {
    gContext.globalState.update('dsh.authCapable', value).then(() => {}, () => {});
  }
}

function learnDshToken(tokenOrUrl, url = getUrl()) {
  const token = extractTokenParam(tokenOrUrl);
  if (!token) return false;
  const target = dshAuthTargetKey(url);
  dshLaunchToken = token;
  dshLaunchTokenTarget = target;
  if (dshAuthCapable !== true) {
    setDshAuthCapable(true);
  }
  if (gContext) {
    gContext.globalState.update(AUTH_PROXY_STATE_KEY, {
      target,
      token: token,
      ts: Date.now()
    }).then(() => {}, () => {});
  }
  if (authProxy && dshAuthTargetKey(authProxy.target()) === target) authProxy.onToken(token);
  return true;
}

/**
 * Ensure the local managed authentication proxy is running (random 127.0.0.1 port, accessible only locally).
 * Return null if the target is non-loopback or if dshPanel.remoteAuthProxy is disabled in a true remote scenario (keeping the original direct behavior).
 * @returns {Promise<object|null>}
 */
/** Whether the managed authentication proxy should be enabled in this scenario: loopback target; true remote also requires that the user has not disabled remoteAuthProxy. */
function authProxyWanted() {
  if (!isLocalLoopbackTarget()) return false;
  if (needsPortForwarding() && !cfg().get('dshPanel.remoteAuthProxy', true)) return false;
  return true;
}

async function ensureAuthProxy() {
  if (!authProxyWanted()) {
    // When configuration disables the proxy (or the target becomes non-loopback), promptly release the old proxy to avoid a lingering listener.
    if (authProxy) {
      const old = authProxy;
      authProxy = null;
      authProxyPromise = null;
      await old.close().catch(() => {});
    }
    return null;
  }
  const remote = needsPortForwarding();
  if (authProxy) {
    if (authProxy.target() !== getUrl() || authProxy.remoteMode() !== remote) {
      // Target/remote mode changed in configuration: old Cookies/tokens/origin allowlist are invalid for the new instance; rebuild the whole set.
      const old = authProxy;
      authProxy = null;
      authProxyPromise = null;
      await old.close().catch(() => {});
    } else {
      const configured = splitDshTarget(getConfiguredUrl());
      if (configured.token !== activeProxyConfiguredToken) {
        activeProxyConfiguredToken = configured.token;
        if (configured.token) authProxy.onToken(configured.token, authProxy.token());
      }
      return authProxy;
    }
  }
  if (authProxyPromise) return authProxyPromise;
  authProxyPromise = (async () => {
    let proxy;
    try {
      proxy = await createAuthProxy(getUrl(), { remote });
    } catch (e) {
      console.error('[DeepSeek Harness] 认证代理启动失败，回退直连：', e);
      return null;
    }
    authProxy = proxy;
    // Prefer reusing tokens and the authentication capability flag cached by other windows/previous sessions, to stay as transparent as possible.
    if (gContext) {
      try {
        if (dshAuthCapable === undefined) {
          const cap = gContext.globalState.get('dsh.authCapable');
          if (typeof cap === 'boolean') dshAuthCapable = cap;
        }
      } catch { /* Ignore cache read failure */ }
    }
    const url = proxy.target();
    let cachedToken = null;
    if (gContext) {
      try {
        const cache = gContext.globalState.get(AUTH_PROXY_STATE_KEY);
        if (cache && dshAuthTargetKey(cache.target) === dshAuthTargetKey(url) && typeof cache.token === 'string') {
          cachedToken = cache.token;
        }
      } catch { /* Ignore cache read failure */ }
    }
    const configured = splitDshTarget(getConfiguredUrl());
    const explicitToken = dshAuthTargetKey(configured.url) === dshAuthTargetKey(url) ? configured.token : null;
    activeProxyConfiguredToken = explicitToken;
    // A token from stdout / just pasted by the user takes priority. If the configured URL contains a stale token, do not overwrite a known working Cookie.
    const learned = tokenForTarget(url);
    if (learned) proxy.onToken(learned);
    else if (explicitToken) proxy.onToken(explicitToken, cachedToken);
    else if (cachedToken) proxy.onToken(cachedToken);
    return proxy;
  })();
  const result = await authProxyPromise;
  if (result === null) authProxyPromise = null; // Allow a retry next time after failure
  return result;
}

/**
 * Create the authentication proxy HTTP server:
 * - Listen on a random 127.0.0.1 port (localhost is accessible too, serving tab origin isolation);
 * - Each origin authority (request Host) holds its own exchanged signed Cookie;
 * - Inject Host and Cookie when forwarding; on 401 while holding a token, automatically exchange again and retry once;
 * - Strip Set-Cookie from responses (the proxy holds the Cookie, so it does not enter the webview's third-party context);
 * - Forward WebSocket upgrades with the original headers and pass through bidirectionally (injecting Host/Cookie).
 *
 * Extra constraint in remote windows (Remote-SSH / Dev Containers): once the proxy port is forwarded
 * to the client via asExternalUri, there is an additional port on the server's loopback that other users on the same machine can enumerate. Therefore remote
 * mode requires the Host of **keyless requests** to belong to the allowlist of "authorities the extension has already forwarded to the client"
 * (registered by acceptClientAuthority); the extension's own requests are admitted by the x-dsh-proxy-key header; everything else gets 403.
 * Local mode keeps the original behavior (Host is the proxy's own authority) with no additional validation.
 * @param {string} targetUrl dsh web service address
 * @param {{remote?: boolean}} [options]
 * @returns {Promise<object>} Proxy handle
 */
function createAuthProxy(targetUrl, options) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl);
    const targetPort = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
    const remoteMode = !!(options && options.remote);
    // Shared key for the extension's own access to the proxy (in remote mode, keyless requests can only rely on the client authority allowlist).
    const proxyKey = crypto.randomBytes(24).toString('base64url');
    // Dedicated capability for the iframe's initial cross-site navigation: Host or cross-site request headers alone must not authorize it,
    // otherwise any web page could use the authentication Cookie injected by the proxy to bypass DSH's browser fence.
    const embedKey = crypto.randomBytes(32).toString('base64url');
    const embedParam = '__dsh_vscode_embed';
    const clientAuthorities = new Set(); // Authorities already forwarded to the client (remote-mode allowlist)
    const cookies = new Map(); // authority -> 'name=value'
    const exchanges = new Map(); // authority -> { token, promise } (deduplicate concurrent exchanges for the same token)
    let token = null;
    let port = 0;

    /** Key header sent on the extension's own requests (also sent in local mode; the local proxy does not validate it, so there is no side effect). */
    function keyHeaders() {
      return { 'x-dsh-proxy-key': proxyKey };
    }

    /** Remote mode: keyless requests are allowed only for authorities registered for the client. */
    function allowsRequest(req) {
      if (!remoteMode) return true;
      if (req.headers && req.headers['x-dsh-proxy-key'] === proxyKey) return true;
      const authority = normAuthority(req.headers && req.headers.host);
      return !!(authority && clientAuthorities.has(authority));
    }

    /** Issue a Cookie for the specified authority (GET /?token=, with Host pointing to the proxy's own authority). */
    function exchangeFor(authority) {
      const key = normAuthority(authority) || String(authority);
      const exchangeToken = token;
      if (!exchangeToken) return Promise.resolve(null);
      const inFlight = exchanges.get(key);
      if (inFlight && inFlight.token === exchangeToken) return inFlight.promise;
      const p = new Promise((done) => {
        const req = http.request({
          hostname: target.hostname,
          port: targetPort,
          path: '/?token=' + encodeURIComponent(exchangeToken),
          method: 'GET',
          headers: { host: key, connection: 'close', accept: '*/*' }
        }, (res) => {
          res.resume();
          let cookieValue = null;
          const setCookies = res.headers['set-cookie'];
          if (res.statusCode === 303 && Array.isArray(setCookies) && setCookies.length > 0) {
            const raw = setCookies[0];
            const eq = raw.indexOf('=');
            const semi = raw.indexOf(';');
            if (eq > 0 && (semi < 0 || semi > eq)) cookieValue = raw.slice(0, semi < 0 ? raw.length : semi).trim();
          }
          if (token !== exchangeToken) return done(null);
          if (cookieValue) cookies.set(key, cookieValue);
          done(cookieValue);
        });
        req.on('error', () => done(null));
        req.setTimeout(5000, () => req.destroy(new Error('auth exchange timeout')));
        req.end();
      }).finally(() => {
        if (exchanges.get(key)?.promise === p) exchanges.delete(key);
      });
      exchanges.set(key, { token: exchangeToken, promise: p });
      return p;
    }

    /** Once the token is available, silently pre-exchange Cookies for both local origins. */
    async function preAuth() {
      if (!token) return false;
      const [baseCookie] = await Promise.all([
        exchangeFor(`127.0.0.1:${port}`),
        exchangeFor(`localhost:${port}`)
      ]);
      return !!baseCookie;
    }

    /** Authentication probe when there is no Cookie: request the upstream index directly and return its status code (401 = authentication required). */
    function probeIndexStatus(timeoutMs = 4000) {
      return new Promise((done) => {
        try {
          const req = http.request({
            hostname: target.hostname,
            port: targetPort,
            path: '/',
            method: 'GET',
            headers: { accept: '*/*' }
          }, (res) => {
            res.resume();
            done(res.statusCode || 0);
          });
          req.on('error', () => done(0));
          req.setTimeout(timeoutMs, () => { req.destroy(); done(0); });
          req.end();
        } catch {
          done(0);
        }
      });
    }

    /** End-to-end self-check: request the proxy's own index (through the full forwarding chain); 200 means "webview is usable". */
    function probeSelf(timeoutMs = 2500) {
      return new Promise((done) => {
        try {
          const req = http.get({
            host: '127.0.0.1',
            port,
            path: '/',
            headers: keyHeaders(),
            agent: new http.Agent({ keepAlive: false })
          }, (res) => {
            res.resume();
            done(res.statusCode || 0);
          });
          req.on('error', () => done(0));
          req.setTimeout(timeoutMs, () => { req.destroy(); done(0); });
        } catch {
          done(0);
        }
      });
    }

    /** Only an iframe navigation carrying the random capability may have the cross-site marker removed; other requests retain the upstream fence. */
    function embedNavigation(req) {
      let url;
      try { url = new URL(req.url, 'http://proxy.invalid'); } catch { return { allowed: false, hasParam: false, path: req.url }; }
      const keys = url.searchParams.getAll(embedParam);
      if (!keys.length) return { allowed: false, hasParam: false, path: req.url };
      url.searchParams.delete(embedParam); // The capability must not leak to upstream DSH or its access logs
      const supplied = Buffer.from(keys[0]);
      const expected = Buffer.from(embedKey);
      const authority = normAuthority(req.headers.host);
      const validAuthority = remoteMode ? clientAuthorities.has(authority)
        : authority === `127.0.0.1:${port}` || authority === `localhost:${port}`;
      const panelDocument = validAuthority && url.pathname === '/' && keys.length === 1
        && supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected)
        && req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'iframe';
      const allowed = panelDocument && req.headers['sec-fetch-site'] === 'cross-site';
      return { allowed, panelDocument, hasParam: true, path: url.pathname + url.search };
    }

    /** Remove hop-by-hop headers, inject Host/Cookie, and forward. */
    function buildForwardHeaders(req, authority, cookieValue, embedAllowed) {
      const headers = { ...req.headers };
      delete headers.host;
      delete headers.cookie;
      if (embedAllowed) delete headers['sec-fetch-site'];
      for (const h of ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailers', 'transfer-encoding', 'upgrade']) {
        delete headers[h];
      }
      headers.host = authority;
      if (cookieValue) headers.cookie = cookieValue;
      return headers;
    }

    /** Normal HTTP forwarding (includes automatically re-exchanging and retrying once on 401). */
    async function forward(req, res) {
      const authority = normAuthority(req.headers.host) || `127.0.0.1:${port}`;
      const embed = embedNavigation(req);
      let cookie = cookies.get(authority) || null;
      if (!cookie && token) cookie = await exchangeFor(authority);
      let status = await attempt(cookie);
      if (status === 401 && token) {
        const fresh = await exchangeFor(authority);
        if (fresh && fresh !== cookie) status = await attempt(fresh);
      }
      // Upstream 401 is intercepted on the first forward for a retry; if it still fails, the response must be ended or the panel stays blank forever.
      if (status === 401 && !res.headersSent) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        res.end('DeepSeek Harness：认证已失效或尚未完成（HTTP 401）。请刷新面板并粘贴当前实例的认证链接；无需重启服务。');
      }
      return status;

      function attempt(cookieValue) {
        return new Promise((done) => {
          let settled = false;
          const finish = (v) => { if (!settled) { settled = true; done(v); } };
          let upstream;
          try {
            upstream = http.request({
              hostname: target.hostname,
              port: targetPort,
              path: embed.path,
              method: req.method,
              headers: buildForwardHeaders(req, authority, cookieValue, embed.allowed)
            }, (ures) => {
              if (ures.statusCode === 401) {
                // Evict only the Cookie that was just rejected; do not overwrite a fresh Cookie just exchanged by a concurrent request.
                if (cookieValue && cookies.get(authority) === cookieValue) cookies.delete(authority);
                ures.resume();
                finish(401);
                return;
              }
              if (ures.statusCode === 403 && embed.panelDocument) {
                // Do not alter Host / Origin trust rules; only explain the real upstream rejection to the main page authorized by this extension.
                ures.resume();
                res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
                res.end('DeepSeek Harness：DSH 拒绝了面板请求（HTTP 403）。' + (remoteMode
                  ? '请核对 Remote 设置中的 DSH 地址、实际监听端口及 VS Code 的私有回环端口转发；不要关闭 DSH 的来源校验。'
                  : '请核对 DSH 地址和版本，再刷新面板。'));
                finish(403);
                return;
              }
              const outHeaders = { ...ures.headers };
              delete outHeaders['set-cookie'];
              delete outHeaders['transfer-encoding'];
              delete outHeaders['connection'];
              // The document URL contains the capability value and must not leak as a Referer when navigating to another site.
              if (embed.hasParam) {
                outHeaders['referrer-policy'] = 'no-referrer';
                outHeaders['cache-control'] = 'no-store';
              }
              res.writeHead(ures.statusCode || 502, outHeaders);
              ures.pipe(res);
              ures.on('end', () => finish(ures.statusCode || 0));
              ures.on('error', () => finish(ures.statusCode || 0));
            });
          } catch {
            finish(0);
            return;
          }
          upstream.on('error', () => {
            if (!res.headersSent) {
              res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
            }
            try { res.end('DeepSeek Harness 代理：上游 dsh 连接失败'); } catch { /* noop */ }
            finish(0);
          });
          req.on('error', () => { try { upstream.destroy(); } catch { /* noop */ } });
          req.pipe(upstream);
        });
      }
    }

    /** Pass through WebSocket upgrades (inject Host/Cookie and forward raw bytes in both directions). */
    function onUpgrade(req, socket, head) {
      if (!allowsRequest(req)) {
        try {
          socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
          socket.destroy();
        } catch { /* noop */ }
        return;
      }
      const authority = normAuthority(req.headers.host) || `127.0.0.1:${port}`;
      // Even if the capability is mistakenly used on a WebSocket, it must not be forwarded upstream or remove the cross-site marker.
      const path = embedNavigation(req).path;
      const cookie = cookies.get(authority) || null;
      const headers = { ...req.headers };
      headers.host = authority;
      if (cookie) headers.cookie = cookie;
      const upstream = http.request({
        hostname: target.hostname,
        port: targetPort,
        path,
        method: req.method,
        headers
      });
      upstream.on('upgrade', (ures, usocket, uhead) => {
        try {
          const lines = [`HTTP/1.1 ${ures.statusCode} ${ures.statusMessage || ''}`.trimEnd()];
          for (const [k, v] of Object.entries(ures.headers)) {
            if (Array.isArray(v)) { for (const vv of v) lines.push(`${k}: ${vv}`); }
            else if (v !== undefined) lines.push(`${k}: ${v}`);
          }
          socket.write(lines.join('\r\n') + '\r\n\r\n');
          if (uhead && uhead.length) usocket.write(uhead);
          const cleanup = () => {
            try { socket.destroy(); } catch { /* noop */ }
            try { usocket.destroy(); } catch { /* noop */ }
          };
          socket.on('error', cleanup);
          usocket.on('error', cleanup);
          socket.on('close', cleanup);
          usocket.on('close', cleanup);
          usocket.pipe(socket);
          socket.pipe(usocket);
        } catch {
          try { socket.destroy(); } catch { /* noop */ }
        }
      });
      upstream.on('response', (ures) => {
        // Upstream refused the upgrade (such as 401/404): return the status verbatim to the client.
        const chunks = [];
        ures.on('data', (c) => chunks.push(c));
        ures.on('end', () => {
          try {
            socket.write(
              `HTTP/1.1 ${ures.statusCode} ${ures.statusMessage || ''}\r\n` +
              'content-type: text/plain; charset=utf-8\r\nconnection: close\r\n\r\n' +
              Buffer.concat(chunks).toString('utf8')
            );
            socket.end();
          } catch {
            try { socket.destroy(); } catch { /* noop */ }
          }
        });
      });
      upstream.on('error', () => { try { socket.destroy(); } catch { /* noop */ } });
      upstream.end();
    }

    const server = http.createServer((req, res) => {
      if (!allowsRequest(req)) {
        // Remote mode: no key and Host is not in the client forwarding allowlist (a typical request from another user on the same machine who enumerated the port).
        try {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('DeepSeek Harness 认证代理：拒绝未授权的来源');
        } catch { /* noop */ }
        return;
      }
      forward(req, res).catch(() => { try { res.destroy(); } catch { /* noop */ } });
    });
    server.on('upgrade', onUpgrade);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      server.removeAllListeners('error');
      server.on('error', (e) => console.error('[DeepSeek Harness] 认证代理错误：', e));
      resolve({
        target: () => targetUrl,
        port: () => port,
        remoteMode: () => remoteMode,
        baseUrl: () => `http://127.0.0.1:${port}`,
        /** For trusted VS Code panel embedding only; do not use in ordinary browser links or logs. */
        embedUrl: (url) => {
          const u = new URL(url);
          u.searchParams.set(embedParam, embedKey);
          return u.toString();
        },
        urlForTab: () => {
          const u = new URL(`http://127.0.0.1:${port}`);
          u.hostname = 'localhost';
          return u.toString();
        },
        hasCookieForBase: () => cookies.has(`127.0.0.1:${port}`),
        hasCookieForTab: () => cookies.has(`localhost:${port}`),
        token: () => token,
        /** Key header for the extension's own access to the proxy (keyless requests receive 403 in remote mode). */
        keyHeaders,
        /** Register an authority already forwarded to the client (remote-mode allowlist, from the asExternalUri result). */
        acceptClientAuthority: (authority) => {
          const norm = normAuthority(authority);
          if (norm) clientAuthorities.add(norm);
        },
        status: () => ({
          target: targetUrl,
          proxy: `http://127.0.0.1:${port}`,
          remoteMode,
          clientAuthorities: [...clientAuthorities],
          tokenKnown: !!token,
          authedAuthorities: [...cookies.keys()]
        }),
        /** For "Open in Browser": an authentication link carrying the current token (a real browser can exchange its own Cookie). */
        authenticatedUrl: () => {
          if (!token) return targetUrl;
          try {
            const u = new URL(targetUrl);
            u.pathname = '/';
            u.search = '';
            u.hash = '';
            u.searchParams.set('token', token);
            return u.toString();
          } catch {
            return targetUrl;
          }
        },
        onToken: (t, fallback) => {
          token = t;
          preAuth().then((authenticated) => {
            // The configuration may contain a link left over from before a restart. Only try the cache if this exchange fails and there is no newer token.
            if (!authenticated && token === t && fallback && fallback !== t) {
              token = fallback;
              return preAuth();
            }
          }).catch(() => {});
        },
        exchangeFor,
        probeIndexStatus,
        probeSelf,
        /** Wait for the base origin's (127.0.0.1) Cookie to become ready or time out; return immediately when there is no token. */
        waitAuthed: (ms = 8000) => new Promise((done) => {
          if (!token || cookies.has(`127.0.0.1:${port}`)) { done(); return; }
          const t0 = Date.now();
          const timer = setInterval(() => {
            if (cookies.has(`127.0.0.1:${port}`) || Date.now() - t0 > ms) {
              clearInterval(timer);
              done();
            }
          }, 120);
        }),
        close: () => new Promise((done) => {
          try {
            server.close(() => done());
            setTimeout(() => done(), 1500).unref();
          } catch { done(); }
        })
      });
    });
  });
}

/** Without a proxy, probe the dsh index status directly (401 = new version requires authentication, used to keep the guidance reachable). */
function probeDirectIndexStatus(timeoutMs = 4000) {
  return new Promise((done) => {
    try {
      const u = new URL(getUrl());
      const lib = u.protocol === 'https:' ? https : http;
      const req = lib.request({
        hostname: u.hostname,
        port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
        path: '/',
        method: 'GET',
        headers: { accept: '*/*' }
      }, (res) => {
        res.resume();
        done(res.statusCode || 0);
      });
      req.on('error', () => done(0));
      req.setTimeout(timeoutMs, () => { req.destroy(); done(0); });
      req.end();
    } catch {
      done(0);
    }
  });
}

/**
 * Resolve the final display address for the panel:
 * - Proxy available and Cookie ready → proxy address (webview gets transparent authentication);
 * - Proxy available but unauthenticated and upstream returns 401 → { unauthorized: true } (guidance takes over);
 * - No proxy (true remote/non-loopback) but direct probe returns 401 → { unauthorized: true } (so the Chinese guidance
 *   and "Open in Browser (with token)" remain reachable, instead of showing the user the raw English 401 text);
 * - Otherwise (local older dsh / remote without authentication) → original direct display address;
 * - True remote also needs to forward the address to the client via asExternalUri: if forwarding fails, return
 *   { forwardFailed: true, reason }, so the caller can show a readable error page rather than a blank screen.
 * @param {boolean} isTab Whether in tab mode
 * @returns {Promise<{displayUrl: string} | {unauthorized: true} | {forwardFailed: true, reason: string}>}
 */
async function resolvePanelTarget(isTab) {
  const proxy = await ensureAuthProxy();
  let displayUrl = null;
  let usingProxy = false;
  if (proxy) {
    await proxy.waitAuthed(8000);
    if (proxy.hasCookieForBase()) {
      displayUrl = isTab ? proxy.urlForTab() : proxy.baseUrl();
      usingProxy = true;
      // End-to-end readiness confirmation: hand over to the iframe only after the proxy chain (inject Cookie → upstream → response) gets 200,
      // avoiding first-load failure when dsh is only partially ready (port listening but plugins/connection not fully loaded).
      const deadline = Date.now() + 6000;
      let status = 0;
      while (Date.now() < deadline) {
        status = await proxy.probeSelf(2500);
        if (status === 200) break;
        await sleep(400);
      }
      // After an external instance at the same address restarts, the cached Cookie may no longer be valid. After the startup grace period, if it is still
      // 401, enter the paste-authentication-link flow instead of handing the panel an iframe that still cannot authenticate.
      if (status === 401) return { unauthorized: true };
    }
  }
  if (!displayUrl) {
    displayUrl = isTab ? getTabDisplayUrl(getUrl()) : getUrl();
    // No proxy (non-loopback / remote proxy disabled / creation failed) or proxy unauthenticated: probe the direct connection status,
    // and on 401 return guidance (an older dsh without authentication connects directly as before).
    const status = proxy ? await proxy.probeIndexStatus() : await probeDirectIndexStatus();
    if (status === 401) return { unauthorized: true };
    // Unmanaged deployments may apply different policies to Node probes than to browsers; do not treat a probe's 403 as equivalent to actual navigation.
    if (proxy && status === 403) return {
      forwardFailed: true,
      reason: 'DSH 拒绝了面板连接（HTTP 403）。请检查 DSH 的来源信任规则和转发地址；不要关闭安全检查。'
    };
  }
  // True remote (Remote-SSH / Dev Containers): forward the "host-reachable" address via asExternalUri
  // into a "client-reachable" address so the webview iframe can load it.
  const info = await toClientUrlInfo(displayUrl);
  if (needsPortForwarding() && !info.forwarded) {
    // asExternalUri failed (port forwarding disabled/denied): if we keep returning the host address, the webview will only
    // show a blank screen or connection failure with no readable reason — return a readable error here instead, so the user can diagnose it.
    return {
      forwardFailed: true,
      reason: '面板地址端口转发失败：无法把服务器回环地址经 VS Code 端口转发暴露给客户端' +
        '（请确认 Remote 会话允许端口转发，或检查 remote.autoForwardPorts / 代理设置）。'
    };
  }
  const clientUrl = info.url;
  if (proxy && clientUrl !== displayUrl) {
    // Register the forwarded authority: in remote mode the proxy allows anonymous requests only from that authority,
    // so other users on the same machine scanning the host loopback port directly receive 403.
    try { proxy.acceptClientAuthority(new URL(clientUrl).host); } catch { /* noop */ }
  }
  return { displayUrl: usingProxy ? proxy.embedUrl(clientUrl) : clientUrl };
}

/**
 * Authentication guidance (interruption-avoidance policy: triggered only after confirming 401 and that silent authentication is unavailable, with a 3-minute cooldown):
 * Prefer the paste flow that does not interrupt service; restarting still requires an explicit choice and confirmation.
 * @param {boolean} isTab
 */
function maybeGuideAuth(isTab) {
  const now = Date.now();
  if (now - lastAuthPromptAt < 3 * 60 * 1000) return;
  lastAuthPromptAt = now;
  const hasProxy = !!authProxy; // No proxy = true remote/non-loopback: offer a browser authentication path
  const restartAction = 'Restart and take over dsh web…';
  const actions = hasProxy
    ? ['Paste the verification link', restartAction]
    : ['Open in browser (with token)', 'Paste the verification link'];
  const message = hasProxy
    ? 'The new version of DSH Web has enabled browser-based authentication. Since the current instance was not launched from this window, silent authentication cannot be performed.'
    : 'The new version of DSH Web requires browser-based authentication; in remote or non-loopback scenarios, automatic proxy-based authentication cannot be performed within the panel.';
  vscode.window.showWarningMessage(message, ...actions).then(async (choice) => {
    if (!choice) return;
    if (choice === restartAction) {
      const confirmed = await vscode.window.showWarningMessage(
        'A restart will interrupt browsers, VS Code windows, and tasks currently using this dsh web. Do you want to continue?',
        { modal: true }, 'Restart'
      );
      if (confirmed !== 'Restart') return;
      const ok = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: 'Restarting dsh web to complete automatic authentication…',
        cancellable: false
      }, async () => {
        const installed = await ensureDshInstalled();
        if (!installed) return false;
        return restartDsh();
      });
      if (ok) {
        lastAuthPromptAt = 0;
        if (isTab && tabReloadFn) tabReloadFn();
        else if (activeView) render(activeView);
      } else {
        vscode.window.showErrorMessage('DSH Web failed to restart; please restart it manually and try again.');
      }
    } else if (choice === 'Open in browser (with token)') {
      await vscode.commands.executeCommand('dshPanel.openInBrowser');
      lastAuthPromptAt = 0;
      // After completing authentication in the browser, the user can manually refresh the panel to view it (in true remote, the panel still cannot carry the Cookie).
    } else if (choice === '粘贴认证链接') {
      const input = await vscode.window.showInputBox({
        prompt: '粘贴 dsh web 启动时打印的认证链接（形如 http://127.0.0.1:3080/?token=…，整行粘贴即可）',
        ignoreFocusOut: true
      });
      if (input && learnDshToken(input)) {
        lastAuthPromptAt = 0;
        await (authProxy && authProxy.waitAuthed(8000));
        if (isTab && tabReloadFn) tabReloadFn();
        else if (activeView) render(activeView);
      }
    }
  });
}

/** Key header for the current proxy; returns null when there is no proxy (for attaching to the extension's own /api requests). */
function remoteAuthProxyKey() {
  return (authProxy && typeof authProxy.keyHeaders === 'function') ? authProxy.keyHeaders() : null;
}

/**
 * Base URL for the extension's own access to dsh /api: use the proxy when it is ready (automatically carries authentication).
 * The proxy is also available in remote windows (in Remote-SSH / Dev Containers the extension host is on the same machine as dsh);
 * only the iframe side additionally needs the proxy port forwarded to the client via asExternalUri (see resolvePanelTarget).
 */
async function apiBase() {
  if (isLocalLoopbackTarget()) {
    const proxy = await ensureAuthProxy();
    if (proxy) {
      // The Cookie exchange may not have completed yet (dsh just started): wait briefly to avoid hitting the bare address and getting 401.
      await proxy.waitAuthed(5000);
      if (proxy.hasCookieForBase()) {
        return proxy.baseUrl();
      }
    }
  }
  return getUrl().replace(/\/+$/, '');
}

/**
 * Target URL for "Open in Browser": prefer the authentication link carrying the launch token (top-level navigation in a real browser
 * can exchange it for a Cookie normally); in true remote, forward it to the client via asExternalUri — otherwise under Remote-SSH
 * you would open **client-local** 127.0.0.1:3080 instead of DSH on the server.
 * @returns {Promise<string>}
 */
async function resolveBrowserUrl() {
  let url = getUrl();
  const proxy = await ensureAuthProxy();
  if (proxy && proxy.token()) {
    url = proxy.authenticatedUrl();
  } else {
    const configured = splitDshTarget(getConfiguredUrl());
    const token = tokenForTarget(url) || (dshAuthTargetKey(configured.url) === dshAuthTargetKey(url) ? configured.token : null);
    if (!token) return toClientUrl(url);
    try {
      const u = new URL(url);
      u.searchParams.set('token', token);
      url = u.toString();
    } catch { /* Keep the bare address */ }
  }
  return toClientUrl(url);
}

/**
 * Start the dsh web process. On Windows, execute through a shell to reach the dsh.cmd shim.
 * Compatible with old and new versions: probe --no-open first via `dsh web --help`, and omit it when an older version does not support it
 * to avoid startup failure from an unknown argument.
 * @returns {Promise<import('child_process').ChildProcess>}
 */
async function startDsh() {
  // Use the invocation resolved by ensureDshInstalled (dsh on PATH / official desktop app's bundled CLI / npx).
  // Fall back to the configured command to avoid getting an empty value under abnormal timing.
  const inv = dshInvocation || { cmd: getDshCommand(), prefix: [] };
  // host/port are both sanitized (getHost allowlist / getPort integer validation); cmd has been sanitized via sanitizeCommand
  // to reject shell metacharacters — the shell:true flagged by Semgrep detect-child-process has no injection surface on this data flow
  // (win32 needs a shell to reach the dsh.cmd shim; POSIX does not go through a shell).
  // Defense in depth (PR #12 idea): cmd comes from getDshCommand() (already sanitized); reject it again here.
  if (typeof inv.cmd !== 'string' || inv.cmd === '' || SHELL_META_PATTERN.test(inv.cmd)) {
    throw new Error('dsh 命令包含 shell 元字符或为空，已拒绝启动');
  }
  const args = [
    ...inv.prefix,
    'web',
    '--host', String(getHost()),
    '--port', String(getPort())
  ];
  // Web browser authentication added in dsh 0.1.2-rc is handled automatically by the extension (managed authentication proxy),
  // so the system browser is no longer opened by default; enable dshPanel.openSystemBrowser to retain the old behavior.
  // Older dsh versions do not recognize --no-open: pass it only if probing reports support; treat probe failure as supported (there is still a fallback).
  if (!cfg().get('dshPanel.openSystemBrowser', false) && (dshNoOpenBroken !== true)) {
    if (await dshWebSupportsNoOpen(inv)) {
      args.push('--no-open');
    }
  }
  // Windows launches through cmd.exe: commands containing spaces fall into two forms —
  //   a) a single existing executable file (in a directory whose path contains spaces, including the official desktop app's bundled dsh.cmd) → quote the whole command;
  //   b) a multi-token command-line prefix (such as "node C:\x\dsh.js") → pass through unchanged for shell tokenization (behavior in versions ≤0.8.33).
  const cmdText = shellCommandText(inv.cmd);
  const startupUrl = getUrl();
  const child = spawn(cmdText, args, {
    cwd: getWorkspaceDir(),
    shell: process.platform === 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  managedChild = child;
  attachDshOutputReader(child, startupUrl);

  child.on('error', (err) => {
    if (activeView) {
      activeView.description = '启动失败';
    }
    vscode.window.showErrorMessage(`DeepSeek Harness 启动失败: ${err.message}`);
  });
  child.on('exit', (code) => {
    if (managedChild === child) {
      managedChild = null;
    }
  });

  return child;
}

/**
 * Probe whether the current dsh web subcommand supports --no-open (read the output of `dsh web --help`).
 * Cache the result per process; on probe exceptions treat it as supported (retaining the dshNoOpenBroken fallback).
 * @param {{cmd: string, prefix: string[]}} inv
 * @returns {Promise<boolean>}
 */
async function dshWebSupportsNoOpen(inv) {
  if (dshNoOpenSupported !== undefined) return dshNoOpenSupported;
  try {
    const out = await runCommandOutput(inv.cmd, [...inv.prefix, 'web', '--help'], 12000);
    dshNoOpenSupported = /--no-open/.test(out);
  } catch {
    dshNoOpenSupported = true;
  }
  if (dshNoOpenSupported === false) {
    dshNoOpenBroken = true; // Old version: stop trying this flag (the wait logic also skips waiting for an authentication link entirely)
  }
  return dshNoOpenSupported;
}

/**
 * Read dsh web stdout line by line:
 * - Capture the "fully started" signal: any `dsh web: <url>` line (new versions include token=,
 *   old versions print a plain URL; both mean dsh itself is ready);
 * - Pass lines with a token to learnDshToken (the authentication proxy exchanges Cookies based on it);
 * - Lines without a token mean this dsh has no web authentication (older version); record dshAuthCapable=false.
 * stderr is only logged to help troubleshooting.
 * @param {import('child_process').ChildProcess} child
 * @param {string} startupUrl Target address at startup; after settings change, do not send the old process's token to the new target
 */
function attachDshOutputReader(child, startupUrl) {
  let buf = '';
  const onData = (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      const m = line.match(/dsh web:\s*(\S+)/);
      if (m) {
        dshBootAnnouncedAt = Date.now();
        if (extractTokenParam(m[1])) {
          learnDshToken(m[1], startupUrl);
        } else if (dshAuthCapable !== true) {
          setDshAuthCapable(false); // Older dsh: URL has no token parameter
        }
      }
      if (line.indexOf('opening the default browser') >= 0) {
        // --no-open had no effect (older version does not support it, etc.): notify once to help diagnose.
        console.warn('[DeepSeek Harness] dsh 自行打开了系统浏览器（--no-open 未生效）。' +
          '新版 dsh 由扩展自动抑制弹页；若仍弹页请检查 dshPanel.openSystemBrowser 与 dsh 配置。');
      }
    }
    if (buf.length > 64 * 1024) buf = '';
  };
  if (child.stdout) child.stdout.on('data', onData);
  if (child.stderr) {
    child.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8').trimEnd();
      if (s) console.error('[dsh web]', s);
    });
  }
}

/**
 * Kill the process tree. On Windows, when spawn goes through a shell, child.kill() only kills cmd.exe;
 * taskkill /t is needed to terminate the actual node process as well.
 */
function killTree(child) {
  if (!child || child.pid == null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: 'ignore',
      windowsHide: true
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch (_) {
      child.kill('SIGTERM');
    }
  }
}

/**
 * Ensure DSH is running: check -> (if not running) start -> poll until ready.
 * Returns whether it became ready successfully.
 * @returns {Promise<boolean>}
 */
async function ensureRunning() {
  const url = getUrl();
  const autoStart = cfg().get('dshPanel.autoStart', true);

  if (await checkUrl(url)) {
    return true; // Existing service, reuse it directly
  }

  if (!autoStart) {
    return false;
  }

  return startDshAndWaitReady(url);
}

/**
 * Start dsh and wait until ready (about 30 seconds max).
 * Older dsh may not recognize --no-open (it exits immediately on startup): automatically omit the flag and retry once.
 * @param {string} url
 * @returns {Promise<boolean>}
 */
async function startDshAndWaitReady(url) {
  // Record the "startup announcement" snapshot from before launch: dsh prints it only when fully ready (plugins/connections loaded)
  // the `dsh web: <url>` line — new versions include token=, older versions have a plain URL. Port reachable ≠ ready,
  // rendering the iframe too early causes the frontend to fail on a partially ready service (manifesting as the first load after a restart
  // not loading until refreshed once).
  const announceBefore = dshBootAnnouncedAt;
  if (!await startDshAndAwaitPort(url)) {
    return false;
  }
  return await waitDshFullBoot(announceBefore);
}

/** Return as soon as the port is reachable (even with 401); includes one retry without the flag when probing misjudges --no-open. */
async function startDshAndAwaitPort(url) {
  startDsh().catch(() => {});
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (await checkUrl(url)) {
      return true;
    }
  }
  if (!dshNoOpenBroken && !cfg().get('dshPanel.openSystemBrowser', false)) {
    // Fallback: a probe misjudgment (such as abnormal --help output) causes launch with the flag to fail; remove the flag and retry once.
    startDsh().catch(() => {});
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      if (await checkUrl(url)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Wait for this dsh launch to print its startup announcement line (fully started signal, common to old and new versions).
 * - Remember a "quiet dsh that never announces" in globalState (dsh.quietBoot), and skip waiting thereafter;
 * - Fallback for an announcement timeout: if the process is still alive, proceed (proxy self-check still backs rendering), and remember
 *   quietBoot so we stop waiting thereafter.
 * @param {number} announceBefore Snapshot of the announcement timestamp before launch
 * @returns {Promise<boolean>}
 */
async function waitDshFullBoot(announceBefore) {
  if (gContext && gContext.globalState.get('dsh.quietBoot') === true) {
    return true;
  }
  const budget = dshAuthCapable === true ? 30000 : 20000;
  const deadline = Date.now() + budget;
  while (Date.now() < deadline) {
    await sleep(250);
    if (managedChild === null) {
      return false; // Exited immediately on startup / killed
    }
    if (dshBootAnnouncedAt !== announceBefore) {
      // Announcement received; with a token, the authentication proxy has started pre-exchanging Cookies; wait a little longer.
      await sleep(300);
      return true;
    }
  }
  if (managedChild === null) {
    return false;
  }
  // Process is alive but never printed an announcement (a very old quiet dsh): remember it and stop waiting.
  if (gContext) {
    gContext.globalState.update('dsh.quietBoot', true).then(() => {}, () => {});
  }
  return true;
}

/**
 * Concurrency deduplication: ensure startup runs only once no matter how many views resolve concurrently.
 */
function ensureRunningOnce() {
  if (!ensurePromise) {
    ensurePromise = ensureRunning().finally(() => {
      ensurePromise = null;
    });
  }
  return ensurePromise;
}

/**
 * Release the process listening on the specified port (best-effort).
 * Used for "Restart": dsh held by this window is terminated by killTree; this also cleans up any
 * dsh not held by this window (externally started / leftover process) as a fallback, ensuring the new process can bind the port. Called only after the user confirms a restart.
 * @param {number} port
 * @returns {Promise<void>}
 */
function freePort(port) {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      exec('netstat -ano -p tcp', { windowsHide: true, timeout: 10000 }, (err, stdout) => {
        if (err) { resolve(); return; }
        const pids = new Set();
        for (const line of (stdout || '').split(/\r?\n/)) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 5 &&
              parts[0].toUpperCase() === 'TCP' &&
              parts[1] && parts[1].endsWith(`:${port}`) &&
              parts[3] && parts[3].toUpperCase() === 'LISTENING' &&
              parts[4]) {
            pids.add(parts[4]);
          }
        }
        if (pids.size === 0) { resolve(); return; }
        let remaining = pids.size;
        const done = () => { if (--remaining === 0) resolve(); };
        for (const pid of pids) {
          const k = spawn('taskkill', ['/pid', pid, '/t', '/f'], { stdio: 'ignore', windowsHide: true });
          k.on('exit', done);
          k.on('error', done);
        }
      });
    } else {
      // POSIX: prefer fuser; if it fails, fall back to lsof + kill. The commands themselves are best-effort; ignore exit codes.
      exec(`fuser -k ${port}/tcp 2>/dev/null`, { timeout: 10000 }, () => {
        exec(`lsof -ti:${port} 2>/dev/null | xargs -r kill -9 2>/dev/null`, { timeout: 10000 }, () => resolve());
      });
    }
  });
}

/**
 * Restart dsh web: stop the current dsh, free the port, start again, and wait until ready.
 * If this window owns dsh, call killTree directly; if not owned (externally started/leftover), freePort releases it by port.
 * The caller must first obtain the user's confirmation to avoid accidentally killing dsh used by other windows.
 * @returns {Promise<boolean>} Whether the restart succeeded and is ready.
 */
async function restartDsh() {
  const url = getUrl();
  // 1. Terminate the dsh process tree started by this window.
  if (managedChild) {
    killTree(managedChild);
    managedChild = null;
  }
  // 2. Release the port (fallback for externally started / leftover processes).
  await freePort(getPort());
  // 3. Wait for the port to actually be released (about 5 seconds max).
  for (let i = 0; i < 10; i++) {
    await sleep(500);
    if (!(await checkUrl(url))) break;
  }
  // 4. Start again and wait until ready (about 30 seconds max; includes the --no-open compatibility fallback).
  return startDshAndWaitReady(url);
}

/**
 * Compute the iframe's font scaling ratio.
 * The DSH conversation body base font size is 16px; scale by editor.fontSize / 16
 * so the panel font size follows the editor; editor font size is safely clamped to 8..72, and scale to 0.5..2.
 * @returns {number}
 */
function getFontScale() {
  const raw = vscode.workspace.getConfiguration('editor').get('fontSize', 16);
  const fontSize = Number(raw);
  const base = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 16;
  const clamped = Math.min(72, Math.max(8, base));
  const scale = clamped / 16;
  return Math.min(2, Math.max(0.5, scale));
}

/**
 * Generate a one-time CSP nonce to allow the inline zoom listener script.
 * @returns {string}
 */
function makeNonce() {
  return crypto.randomBytes(16).toString('base64');
}

function buildLoadingHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  html, body { margin: 0; height: 100%; }
  body {
    display: flex;
    align-items: center;
    justify-content: center;
    font-family: var(--vscode-editor-font-family, -apple-system, 'Segoe UI', sans-serif);
    font-size: var(--vscode-editor-font-size, 13px);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
  }
  .sub { margin-top: 8px; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
  <div style="text-align:center;">
    <div>Launching DeepSeek Harness…</div>
    <div class="sub">Workspace: ${escapeHtml(getWorkspaceDir())}</div>
  </div>
</body>
</html>`;
}

function buildErrorHtml(reason) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  html, body { margin: 0; height: 100%; }
  body {
    display: flex;
    align-items: center;
    justify-content: center;
    font-family: var(--vscode-editor-font-family, -apple-system, 'Segoe UI', sans-serif);
    font-size: var(--vscode-editor-font-size, 13px);
    color: var(--vscode-errorForeground);
    background: var(--vscode-editor-background);
  }
  .box { text-align: center; max-width: 80%; }
  .title { font-weight: 600; }
  .sub { margin-top: 8px; color: var(--vscode-descriptionForeground); word-break: break-all; }
  .hint { margin-top: 12px; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
  <div class="box">
    <div class="title">Unable to connect to DeepSeek Harness</div>
    <div class="sub">${escapeHtml(reason)}</div>
    <div class="hint">Please ensure that dsh is installed, or click "Refresh" at the top of the panel to retry.</div>
    <div class="hint">If you have not installed dsh, please refer to: https://www.deepseek.com/en/harness/</div>
  </div>
</body>
</html>`;
}

/**
 * Sidebar placeholder page in tab mode: DSH is already handled by the tab, so the sidebar no longer loads it again,
 * avoiding two webviews loading DSH simultaneously and causing plugin loading exclusion (a DSH frontend limitation with two webview instances).
 */
function buildSuspendedHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  html, body { margin: 0; height: 100%; }
  body {
    display: flex; align-items: center; justify-content: center;
    font-family: var(--vscode-editor-font-family, -apple-system, 'Segoe UI', sans-serif);
    font-size: var(--vscode-editor-font-size, 13px);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
  }
  .box { text-align: center; max-width: 80%; }
  .title { font-weight: 600; }
  .sub { margin-top: 8px; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
  <div class="box">
    <div class="title">DeepSeek Harness has been opened in a tab.</div>
    <div class="sub">This sidebar panel will automatically reload after the tab is closed.</div>
  </div>
</body>
</html>`;
}

/**
 * Encode a string as a JS literal that can be safely embedded in <script> (escape `<`/`>`/`&` and line separators
 * to prevent the content from closing the script tag early).
 * @param {unknown} value
 * @returns {string}
 */
function jsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Generate the panel HTML: an iframe embedding the DSH Web GUI + a relay script for communicating with plugins inside the DSH page.
 * @param {string} url Display address (DSH Web GUI)
 * @param {number} scale Font scaling ratio
 * @param {'revealAndOpen'|'revealOnly'|'off'} [requestedFileLinkMode] Workspace file link takeover switch
 * @returns {string}
 */
function buildIframeHtml(url, scale, requestedFileLinkMode) {
  // Parse the display address, allow only http/https, and add its exact origin to frame-src,
  // instead of wildcarding the whole local loopback range, keeping the webview sandbox least-privileged.
  // In Remote scenarios, asExternalUri may return a localhost address with a forwarded port, or an HTTPS forwarding domain;
  // both are explicitly allowed here by their actual origin, so both forms are compatible.
  let target;
  try {
    target = new URL(url);
  } catch (e) {
    throw new Error(`无法解析显示地址：${url}`);
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(`不允许的显示地址协议：${target.protocol}`);
  }
  const origin = target.origin; // Format: http://127.0.0.1:3080 or https://xxxx.example.com
  const nonce = makeNonce();
  const s = Number.isFinite(scale) ? Math.min(2, Math.max(0.5, scale)) : 1;
  // Workspace file link takeover switch (off = only an environment marker, no handshake acknowledgment, and the plugin inside the DSH page stays dormant).
  const fileLinkMode = FILE_LINK_ACTIONS.includes(requestedFileLinkMode) && requestedFileLinkMode !== 'off' ? requestedFileLinkMode : 'off';
  // Use CSS zoom for scaling (reflows and renders at device resolution, staying sharp at any font size),
  // not transform:scale (rasterizes after rendering and then scales, blurring the whole page at non-integer scale factors).
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; frame-src ${escapeHtml(origin)}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
</head>
<body style="margin:0;padding:0;width:100vw;height:100vh;overflow:hidden;background:var(--vscode-editor-background);">
<iframe id="dsh-frame" name="${VSCODE_HOST_ID}" src="${escapeHtml(url)}"
        style="width:100%;height:100%;border:none;display:block;zoom:${s};"
        allow="clipboard-read; clipboard-write; autoplay"></iframe>
<script nonce="${nonce}">
(function () {
  var frame = document.getElementById('dsh-frame');
  var current = ${s};
  var vscode = acquireVsCodeApi();
  // 与 DSH 页面内插件 dsh-vscode-file-links 之间的协议常量：插件发消息时带
  // source = PLUGIN_ID，本 webview 回消息时带 source = HOST_ID。
  var HOST_ID = ${jsonForScript(VSCODE_HOST_ID)};
  var PLUGIN_ID = ${jsonForScript(FILE_LINK_PLUGIN_SOURCE)};
  var OPEN_PLUGIN_ID = ${jsonForScript(OPEN_EXTERNAL_PLUGIN_SOURCE)};
  var CLIPBOARD_PLUGIN_ID = ${jsonForScript(CLIPBOARD_PLUGIN_SOURCE)};
  var FRAME_ORIGIN = ${jsonForScript(origin)};
  var fileLinkMode = ${jsonForScript(fileLinkMode)};
  function frameWindow() {
    return frame && frame.contentWindow ? frame.contentWindow : null;
  }
  /** 消息是否来自本面板的 DSH iframe：origin 必须相符；source 正常为 iframe 的
   *  window，个别宿主/沙箱环境下可能为 null（此时 origin 已足以判定——本页可达的
   *  同源窗口只有 DSH iframe 本身）。 */
  function fromOurFrame(event) {
    if (event.origin !== FRAME_ORIGIN) return false;
    return event.source === null || event.source === frameWindow();
  }
  function postToFrame(payload) {
    var w = frameWindow();
    if (!w) return;
    try { w.postMessage(payload, FRAME_ORIGIN); } catch (e) { /* 页面正在切换：忽略 */ }
  }
  /** 握手回执：插件据此确认「外层是本 VS Code 面板」。fileLinks=false 表示不接管
   *  文件链接（插件保持惰性），openExternal=true 表示可以转交外链/登录链接，
   *  clipboard=true 表示可以把剪贴板写操作中继给宿主。 */
  function ackFrame() {
    postToFrame({
      source: HOST_ID,
      type: 'ack',
      fileLinks: fileLinkMode !== 'off',
      openExternal: true,
      clipboard: true,
      mode: fileLinkMode
    });
  }
  if (frame) {
    // iframe 每次加载（刷新 / 重启 dsh web）后重新握手，兼容插件先于或后于本脚本就绪。
    frame.addEventListener('load', function () {
      ackFrame();
      setTimeout(ackFrame, 600);
      setTimeout(ackFrame, 2000);
    });
  }
  function apply(scale) {
    var n = Number(scale);
    if (!isFinite(n)) return;
    n = Math.min(2, Math.max(0.5, n));
    if (n === current) return;
    current = n;
    frame.style.zoom = String(n);
  }
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data) return;
    if (data.source === PLUGIN_ID) {
      // DSH 页面内插件发来的消息：只认自己那个 iframe、且 origin 必须是 DSH 地址。
      if (!fromOurFrame(event)) return;
      if (data.type === 'hello') {
        ackFrame();
        return;
      }
      if (data.type === 'reveal' && fileLinkMode !== 'off' && typeof data.token === 'string' && typeof data.path === 'string') {
        // 点击了工作区文件/文件夹链接：交给扩展宿主去资源管理器里定位并打开。
        vscode.postMessage({
          type: 'dsh-reveal-path',
          token: data.token.slice(0, 64),
          path: data.path.slice(0, 4096)
        });
      }
      return;
    }
    if (data.source === OPEN_PLUGIN_ID) {
      // 外链/登录链接插件：DSH 页面里的 window.open 无法真正打开浏览器窗口，
      // 由插件把 http(s) 链接转交宿主，用系统默认浏览器（Remote/WSL 下即客户端）打开。
      if (!fromOurFrame(event)) return;
      if (data.type === 'hello') {
        ackFrame();
        return;
      }
      if (data.type === 'open' && typeof data.url === 'string') {
        var link = data.url.trim();
        if (link.length > 0 && link.length <= 8192 && /^https?:\\/\\//i.test(link)) {
          vscode.postMessage({ type: 'dsh-open-link', url: link });
        }
      }
      return;
    }
    if (data.source === CLIPBOARD_PLUGIN_ID) {
      // 剪贴板兼容插件：面板 iframe 的异步 Clipboard API 被 Electron 权限处理器拒绝
      // （microsoft/vscode#182642），由插件把 writeText 的文本转交宿主写入剪贴板。
      if (!fromOurFrame(event)) return;
      if (data.type === 'hello') {
        ackFrame();
        return;
      }
      if (data.type === 'copy' && typeof data.token === 'string' && typeof data.text === 'string') {
        vscode.postMessage({
          type: 'dsh-clipboard-write',
          token: data.token.slice(0, 64),
          text: data.text.slice(0, 4 * 1024 * 1024)
        });
      }
      return;
    }
    if (data.type === 'dsh-reveal-result' && typeof data.token === 'string') {
      // 扩展宿主的处理结果：转发回 DSH 页面，由插件决定是否回放原始点击。
      postToFrame({ source: HOST_ID, type: 'reveal-result', token: data.token, ok: data.ok === true });
      return;
    }
    if (data.type === 'dsh-clipboard-result' && typeof data.token === 'string') {
      // 扩展宿主的剪贴板写入结果：转发回 DSH 页面，由插件 resolve/reject 复制 Promise。
      postToFrame({ source: HOST_ID, type: 'clipboard-result', token: data.token, ok: data.ok === true });
      return;
    }
    if (data.type === 'dsh-font-scale' && typeof data.scale === 'number') {
      apply(data.scale);
    } else if (data.type === 'dsh-open-link' && typeof data.url === 'string') {
      // DSH 页面内点击外部链接：转发给扩展宿主，用系统浏览器打开。
      var u = data.url;
      // 注意：此处必须写成 \\/\\/ —— 模板字面量会把 \/ 折叠成 /，
      // 若写成 \/\/ 则注入的脚本变成 /^https?:///i，整段内联脚本语法错误，
      // 导致 insert-selection 消息监听器注册失败（发送选中内容不生效）。
      if (/^https?:\\/\\//i.test(u)) {
        vscode.postMessage({ type: 'dsh-open-link', url: u });
      }
    } else if (data.type === 'insert-selection') {
      // 扩展宿主发来的「选中代码」：转发给 DSH iframe，由 dsh-drop-caret 插件插入对话框。
      try {
        if (!frame || !frame.contentWindow) {
          vscode.postMessage({ type: 'insert-selection-ack', status: 'no-frame' });
        } else {
          frame.contentWindow.postMessage(data, '*');
          vscode.postMessage({ type: 'insert-selection-ack', status: 'forwarded' });
        }
      } catch (e) {
        try {
          vscode.postMessage({ type: 'insert-selection-ack', status: 'error' });
        } catch (e2) { /* ignore */ }
      }
    }
  });
}());
</script>
</body>
</html>`;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// =====================================================================
// Automatic installation/management of companion DSH plugins
// Architectural reason: the panel embeds the DSH Web GUI in a cross-origin iframe; the extension (the webview is
// the iframe's parent container) is isolated by security and cannot directly manipulate inputs inside the DSH page.
// "Drag files/folders/selected code snippets into the dialog" must be received by a plugin inside the DSH page,
// so the extension automatically adds the companion plugin dsh-drop-caret to the DSH web profile;
// users only need to install this extension and do not have to install DSH plugins manually.
// =====================================================================
const DSH_PLUGIN_NAME = 'dsh-drop-caret';
const DSH_PLUGIN_MIN = '0.2.3';
const NPMJS_REGISTRY = 'https://registry.npmjs.org/';
// Bundled compatibility plugin (source in the dsh-plugins/ directory, written directly into the DSH web profile along with the extension files,
// without npm): 1) on macOS, when the DSH page is embedded in a cross-origin iframe, ⌘C/⌘V/⌘X stop working;
// 2) cross-platform: in the panel, navigator.clipboard.writeText is denied by Electron's permission handler,
// so the copy button silently fails — the plugin relays writes through the host's vscode.env.clipboard.writeText.
const CLIPBOARD_PLUGIN_NAME = 'dsh-webview-clipboard';
// Bundled workspace file link plugin (source in the dsh-plugins/ directory, written directly into
// the DSH web profile without npm): clicking a workspace file/folder link in the conversation instead locates and opens it in this window's
// VS Code Explorer.
const FILE_LINK_PLUGIN_NAME = 'dsh-vscode-file-links';
// Bundled external/login link plugin (source in the dsh-plugins/ directory, written directly into
// the DSH web profile without npm): when the DSH page is embedded in a cross-origin iframe, window.open cannot open
// a browser window (DeepSeek account login uses exactly this path); the plugin hands the link to the host's
// vscode.env.openExternal to open in the client's browser (such as the local Windows browser under WSL/Remote).
const OPEN_EXTERNAL_PLUGIN_NAME = 'dsh-vscode-open-external';
// Bundled active-editor context plugin (source in dsh-plugins/, written directly into
// the DSH web profile without npm): on the first step of each turn its Host half reads
// the state file written by this extension and provides the active VS Code file,
// cursor, selection and unsaved buffer to the model as a system-reminder.
const ACTIVE_EDITOR_PLUGIN_NAME = 'dsh-vscode-active-editor';
// Bundled Web UI plugins (source directories under dsh-plugins/):
// - dsh-sidebar-version adds the running DSH version and account balance to the sidebar brand;
// - dsh-chat-list-right moves the workspaces/chats navigation column to the right edge.
const SIDEBAR_VERSION_PLUGIN_NAME = '@local/dsh-sidebar-version';
const SIDEBAR_VERSION_PLUGIN_DIR = 'dsh-sidebar-version';
const CHAT_LIST_RIGHT_PLUGIN_NAME = '@local/dsh-chat-list-right';
const CHAT_LIST_RIGHT_PLUGIN_DIR = 'dsh-chat-list-right';
// Directory containing the plugin source (packaged into .vsix and read from a single source at runtime to avoid template-literal escaping issues).
const BUNDLED_PLUGINS_DIR = 'dsh-plugins';
// Handshake/forwarding protocol identifier between the DSH page (iframe) and the webview.
const VSCODE_HOST_ID = 'dsh-vscode-host';
const FILE_LINK_PLUGIN_SOURCE = 'dsh-vscode-file-links';
const OPEN_EXTERNAL_PLUGIN_SOURCE = 'dsh-vscode-open-external';
const CLIPBOARD_PLUGIN_SOURCE = 'dsh-webview-clipboard';
// File link click behavior: reveal in Explorer + open file / reveal only / do not take over (keep DSH behavior).
const FILE_LINK_ACTION_KEY = 'dshPanel.workspaceFileLinkAction';
const FILE_LINK_ACTIONS = ['revealAndOpen', 'revealOnly', 'off'];
// Whether the Copilot bridge's "entry ↔ registered DSH model" drift self-check has reached a conclusion (see checkDshModelDrift).
let dshModelDriftChecked = false;

function dshHomeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function dshWebProfileDir() {
  return path.join(dshHomeDir(), 'profiles', 'web');
}

/** Simple version comparison: returns >=0 for a >= b, and <0 for a < b. */
function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

async function readJsonFile(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function writeJsonFile(file, obj) {
  await fs.promises.writeFile(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

/**
 * Idempotent: ensure the profile's package.json declares this plugin (dependencies + dsh.profile.bundles).
 * @param {string|null} versionSpec Dependency version range; pass null to omit writing to dependencies
 *   (for bundled plugins distributed with the extension and written directly to disk — this package is not on the npm registry, and adding it to
 *   dependencies would instead make a user's subsequent pnpm / dsh plugin add resolution fail).
 */
async function ensureProfileDeclaration(profileDir, plugin, versionSpec) {
  const pkgFile = path.join(profileDir, 'package.json');
  const pkg = (await readJsonFile(pkgFile)) || { name: 'dsh-profile-web', private: true, dependencies: {}, dsh: { profile: { bundles: [] } } };
  pkg.dependencies = pkg.dependencies || {};
  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  pkg.dsh.profile.bundles = pkg.dsh.profile.bundles || [];
  let changed = false;
  if (versionSpec !== null && !pkg.dependencies[plugin]) {
    pkg.dependencies[plugin] = versionSpec;
    changed = true;
  }
  if (!pkg.dsh.profile.bundles.includes(plugin)) {
    pkg.dsh.profile.bundles.push(plugin);
    changed = true;
  }
  if (changed) await writeJsonFile(pkgFile, pkg);
}

/** Read the installed plugin version; return null if it is not installed. */
async function installedPluginVersion(profileDir, plugin) {
  const pkg = await readJsonFile(path.join(profileDir, 'node_modules', plugin, 'package.json'));
  return pkg && pkg.version ? pkg.version : null;
}

/** Read the version from package.json in the "plugin package root directory" (used for the vendor copy); return null if it does not exist. */
async function pluginVersionAt(dir) {
  const pkg = await readJsonFile(path.join(dir, 'package.json'));
  return pkg && pkg.version ? pkg.version : null;
}

/** Directory name of the vendored copy in the profile for a bundled plugin distributed with the extension. */
const VENDORED_PLUGINS_DIR = 'vendor';

/**
 * Dependency declaration for bundled plugins in the profile's package.json: `file:./vendor/<name>`.
 *
 * Why write dependencies (Issue #31): the extension writes plugins directly into the profile's
 * node_modules, but pnpm (the underlying package manager for `dsh plugin add/install`) treats packages not listed in dependencies
 * as extraneous and moves them to node_modules/.ignored; at startup dsh then silently skips those
 * bundles — file link navigation, clipboard relay, and window.open redirection all quietly stop working.
 * By also writing a copy of the plugin to profile/vendor/ and declaring it as a file: dependency, pnpm treats them as regular
 * dependencies, keeps them, and links them back into node_modules.
 * @param {string} name
 * @param {string} [vendorDirName] Directory name under vendor/ when it differs from
 *   the package name (for example a scoped @local package).
 * @returns {string}
 */
function vendoredPluginSpec(name, vendorDirName = name) {
  return 'file:./' + VENDORED_PLUGINS_DIR + '/' + (vendorDirName || name);
}

/**
 * Idempotently write bundled plugin files: write both vendor/<name> (the stable copy pnpm keeps) and
 * node_modules/<name> (for dsh to load immediately; if already linked to vendor by pnpm, writing is equivalent).
 * @param {string} profileDir
 * @param {string} name Package name; together with vendorDirName it also forms the node_modules path.
 * @param {Record<string, string>} files Relative path → content
 * @param {string} [vendorDirName] Directory name under vendor/ (defaults to name).
 */
async function writeBundledPlugin(profileDir, name, files, vendorDirName = name) {
  const bases = [
    path.join(profileDir, VENDORED_PLUGINS_DIR, vendorDirName || name),
    path.join(profileDir, 'node_modules', name)
  ];
  for (const base of bases) {
    for (const rel of Object.keys(files)) {
      const dest = path.join(base, rel);
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.writeFile(dest, files[rel], 'utf8');
    }
  }
}

/**
 * Whether a bundled plugin needs to be written to disk again: node_modules is missing or has a version mismatch (for example, it was cleaned into .ignored by the dsh plugin
 * command), or the vendor copy is missing or has a version mismatch (vendor copies have only existed since v1.1.3).
 * @param {string} profileDir
 * @param {string} name
 * @param {string} version
 * @param {string} [vendorDirName] Directory name under vendor/ (defaults to name).
 * @returns {Promise<boolean>}
 */
async function bundledPluginNeedsInstall(profileDir, name, version, vendorDirName = name) {
  const installed = await installedPluginVersion(profileDir, name);
  const vendored = await pluginVersionAt(path.join(profileDir, VENDORED_PLUGINS_DIR, vendorDirName || name));
  return installed !== version || vendored !== version;
}

/**
 * Generic helper: ensure a bundled plugin distributed with the extension is written to disk (vendor + node_modules) and declared as
 * a `file:./vendor/<name>` dependency.
 * @param {string} profileDir
 * @param {string} name
 * @param {string} version Version bundled with the extension
 * @param {() => Record<string, string>} filesGetter
 * @param {string} label Human-readable plugin name used in error messages
 * @param {string} [vendorDirName] Directory name under vendor/ (defaults to name).
 * @returns {Promise<boolean>} Whether any addition/upgrade/repair occurred this time (when true, dsh web must be restarted to take effect)
 */
async function ensureBundledPlugin(profileDir, name, version, filesGetter, label, vendorDirName = name) {
  try {
    if (!(await bundledPluginNeedsInstall(profileDir, name, version, vendorDirName))) {
      await ensureProfileDeclaration(profileDir, name, vendoredPluginSpec(name, vendorDirName));
      return false;
    }
    await writeBundledPlugin(profileDir, name, filesGetter(), vendorDirName);
    await ensureProfileDeclaration(profileDir, name, vendoredPluginSpec(name, vendorDirName));
    return true;
  } catch (e) {
    console.error(`[DeepSeek Harness] 安装内置插件 ${name} 失败：`, e);
    vscode.window.showWarningMessage(`安装 ${label} ${name} 失败：${e.message}`);
    return false;
  }
}

/** Use npm pack to fetch the plugin and extract it into the profile's node_modules (does not depend on pnpm). */
async function installPluginViaNpm(profileDir, plugin) {
  // Security-surface guard: plugin may only be a built-in constant (no general escaping is performed for npm pack/tar command concatenation).
  if (plugin !== DSH_PLUGIN_NAME) {
    throw new Error('installPluginViaNpm 仅支持内置插件 ' + DSH_PLUGIN_NAME);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-'));
  try {
    const packOut = await new Promise((resolve, reject) => {
      exec(
        `npm pack ${plugin} --pack-destination "${tmp}" --registry ${NPMJS_REGISTRY} --json`,
        { timeout: 180000, windowsHide: true },
        (err, stdout) => (err ? reject(new Error((stdout || '').trim() || err.message)) : resolve(stdout))
      );
    });
    const parsed = JSON.parse(packOut);
    const tarball = parsed && parsed[0] && parsed[0].filename ? parsed[0].filename : null;
    if (!tarball) throw new Error('npm pack 未能解析 tarball 文件名');
    const extractDir = path.join(tmp, 'extract');
    await fs.promises.mkdir(extractDir, { recursive: true });
    await new Promise((resolve, reject) => {
      exec(`tar -xzf "${path.join(tmp, tarball)}" -C "${extractDir}"`, { timeout: 60000, windowsHide: true }, (err) => (err ? reject(err) : resolve()));
    });
    const pkgSrc = path.join(extractDir, 'package');
    const dest = path.join(profileDir, 'node_modules', plugin);
    await fs.promises.rm(dest, { recursive: true, force: true });
    await fs.promises.cp(pkgSrc, dest, { recursive: true });
    return true;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Try installing with the official dsh plugin add (requires dsh + pnpm; the desktop app uses its bundled pnpm); return true on success. */
function tryDshPluginAdd(plugin) {
  // Security-surface guard: plugin may only be a built-in constant (concatenated through a shell on win32).
  if (plugin !== DSH_PLUGIN_NAME) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    // Use the resolved invocation (dsh on PATH / official desktop app's bundled CLI / npx): desktop app users
    // do not have a global dsh, so hardcoding 'dsh.cmd' would make companion plugins impossible to install.
    const inv = dshInvocation || { cmd: process.platform === 'win32' ? 'dsh.cmd' : 'dsh', prefix: [] };
    const env = Object.assign({}, process.env, {
      // Put the npm global bin directory first to avoid interference from an old corepack shim when running pnpm
      Path: path.join(os.homedir(), 'AppData', 'Roaming', 'npm') + path.delimiter + (process.env.Path || process.env.PATH || ''),
      npm_config_registry: NPMJS_REGISTRY
    });
    const child = spawn(shellCommandText(inv.cmd), [...inv.prefix, 'plugin', '--profile', 'web', 'add', plugin], {
      stdio: 'ignore',
      env,
      windowsHide: true,
      shell: process.platform === 'win32'
    });
    let done = false;
    const finish = (ok) => {
      if (!done) {
        done = true;
        resolve(ok);
      }
    };
    child.on('error', () => finish(false));
    child.on('exit', (code) => finish(code === 0));
    setTimeout(() => {
      try { child.kill(); } catch (_) { /* noop */ }
      finish(false);
    }, 180000);
  });
}

/**
 * Recursively read bundled plugin files distributed with the extension (relative path → content).
 * Plugin source lives as real files in the dsh-plugins/ directory (rather than template literals inside the extension),
 * avoiding issues such as regex backslashes being folded by template escaping, and also letting plugins be syntax-checked separately.
 * Both layouts are supported: Host/Client entries under lib/, and packages whose
 * index.js/client.js, locales, icons and README live at the package root.
 * @param {string} name Plugin source directory under dsh-plugins/
 * @returns {Record<string, string>} Relative path → file content
 */
function readBundledPluginFiles(name) {
  const base = path.join(__dirname, BUNDLED_PLUGINS_DIR, name);
  const files = {};
  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(file);
      } else if (entry.isFile()) {
        const rel = path.relative(base, file).split(path.sep).join('/');
        files[rel] = fs.readFileSync(file, 'utf8');
      }
    }
  }
  walk(base);
  return files;
}

/**
 * File manifest for bundled clipboard compatibility plugin dsh-webview-clipboard (relative path → content).
 *
 * Responsibilities (since v0.3.0):
 * 1. **Cross-platform clipboard write relay**: for a DSH page inside the panel (cross-origin iframe),
 *    navigator.clipboard.writeText is denied by Electron's permission handler (it only allows clipboard-* for
 *    vscode-webview:// origins; see microsoft/vscode#182642), and DSH's
 *    frontend copy utility silently returns false when denied → the copy button does nothing. After the host handshake, the plugin
 *    relays writeText through the webview to the extension host's vscode.env.clipboard.writeText
 *    (under Remote-WSL / Remote-SSH this is the client clipboard), and returns the result along the same path.
 * 2. **macOS shortcut fix** (present since v0.2.x): ⌘C/⌘V/⌘X do not work when embedded with Electron;
 *    use document.execCommand explicitly instead.
 * @returns {Record<string, string>} Relative path → file content
 */
function clipboardPluginFiles() {
  return readBundledPluginFiles(CLIPBOARD_PLUGIN_NAME);
}

/** Version of the bundled clipboard compatibility plugin (single source of truth: the plugin's own package.json). */
function clipboardPluginVersion() {
  try {
    return JSON.parse(clipboardPluginFiles()['package.json']).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Ensure bundled compatibility plugin dsh-webview-clipboard is written to disk and declared (without npm).
 * Since v1.1.3, also write a vendor/ copy and declare a `file:` dependency, so `dsh plugin`'s pnpm
 * does not clean it up as extraneous (Issue #31).
 * @returns {Promise<boolean>} Whether any addition/upgrade/repair occurred this time (when true, dsh web must be restarted to take effect).
 */
async function ensureClipboardPlugin(profileDir) {
  return ensureBundledPlugin(
    profileDir,
    CLIPBOARD_PLUGIN_NAME,
    clipboardPluginVersion(),
    clipboardPluginFiles,
    'DSH 剪贴板兼容插件'
  );
}

/**
 * File manifest for bundled workspace file link plugin dsh-vscode-file-links (relative path → content).
 * Source lives as real files in the extension's dsh-plugins/ directory (rather than template literals inside the extension),
 * avoiding issues such as regex backslashes being folded by template escaping, and also letting plugins be syntax-checked separately.
 * @returns {Record<string, string>} Relative path → file content
 */
function fileLinkPluginFiles() {
  return readBundledPluginFiles(FILE_LINK_PLUGIN_NAME);
}

/** Version of the bundled workspace file link plugin (single source of truth: the plugin's own package.json). */
function fileLinkPluginVersion() {
  try {
    return JSON.parse(fileLinkPluginFiles()['package.json']).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Ensure bundled plugin dsh-vscode-file-links is written to disk and declared (without npm).
 * Since v1.1.3, also write a vendor/ copy and declare a `file:` dependency (Issue #31).
 * @returns {Promise<boolean>} Whether any addition/upgrade/repair occurred this time (when true, dsh web must be restarted to take effect).
 */
async function ensureFileLinkPlugin(profileDir) {
  return ensureBundledPlugin(
    profileDir,
    FILE_LINK_PLUGIN_NAME,
    fileLinkPluginVersion(),
    fileLinkPluginFiles,
    'DSH 工作区文件链接插件'
  );
}

/**
 * File manifest for bundled external/login link plugin dsh-vscode-open-external (relative path → content).
 * @returns {Record<string, string>} Relative path → file content
 */
function openExternalPluginFiles() {
  return readBundledPluginFiles(OPEN_EXTERNAL_PLUGIN_NAME);
}

/** Version of the bundled external/login link plugin (single source of truth: the plugin's own package.json). */
function openExternalPluginVersion() {
  try {
    return JSON.parse(openExternalPluginFiles()['package.json']).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Ensure bundled plugin dsh-vscode-open-external is written to disk and declared (without npm).
 * Since v1.1.3, also write a vendor/ copy and declare a `file:` dependency (Issue #31).
 * @returns {Promise<boolean>} Whether any addition/upgrade/repair occurred this time (when true, dsh web must be restarted to take effect).
 */
async function ensureOpenExternalPlugin(profileDir) {
  return ensureBundledPlugin(
    profileDir,
    OPEN_EXTERNAL_PLUGIN_NAME,
    openExternalPluginVersion(),
    openExternalPluginFiles,
    'DSH 外链打开插件'
  );
}

/**
 * Files of the bundled active-editor context plugin dsh-vscode-active-editor (Host-only).
 * @returns {Record<string, string>} Relative path -> file contents
 */
function activeEditorPluginFiles() {
  return readBundledPluginFiles(ACTIVE_EDITOR_PLUGIN_NAME);
}

/** Version of the bundled active-editor context plugin (single source: its own package.json). */
function activeEditorPluginVersion() {
  try {
    return JSON.parse(activeEditorPluginFiles()['package.json']).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Ensure the bundled plugin dsh-vscode-active-editor is on disk and declared (without npm).
 * @returns {Promise<boolean>} Whether anything was added, upgraded or repaired (true means dsh web must be restarted).
 */
async function ensureActiveEditorPlugin(profileDir) {
  return ensureBundledPlugin(
    profileDir,
    ACTIVE_EDITOR_PLUGIN_NAME,
    activeEditorPluginVersion(),
    activeEditorPluginFiles,
    'DSH active editor context plugin'
  );
}

/** Files of the bundled sidebar version/balance UI plugin. */
function sidebarVersionPluginFiles() {
  return readBundledPluginFiles(SIDEBAR_VERSION_PLUGIN_DIR);
}

/** Version from the bundled plugin's own package.json. */
function sidebarVersionPluginVersion() {
  try {
    return JSON.parse(sidebarVersionPluginFiles()['package.json']).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Install and enable the bundled sidebar version/balance UI plugin.
 * Uses the unscoped vendor directory name for the scoped package, so a profile
 * that already installed vendor/dsh-sidebar-version manually stays compatible.
 * @returns {Promise<boolean>} Whether anything was added, upgraded or repaired.
 */
async function ensureSidebarVersionPlugin(profileDir) {
  return ensureBundledPlugin(
    profileDir,
    SIDEBAR_VERSION_PLUGIN_NAME,
    sidebarVersionPluginVersion(),
    sidebarVersionPluginFiles,
    'DSH sidebar version plugin',
    SIDEBAR_VERSION_PLUGIN_DIR
  );
}

/** Files of the bundled right-aligned workspaces/chats list UI plugin. */
function chatListRightPluginFiles() {
  return readBundledPluginFiles(CHAT_LIST_RIGHT_PLUGIN_DIR);
}

/** Version from the bundled plugin's own package.json. */
function chatListRightPluginVersion() {
  try {
    return JSON.parse(chatListRightPluginFiles()['package.json']).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Install and enable the bundled right-aligned workspaces/chats list UI plugin.
 * @returns {Promise<boolean>} Whether anything was added, upgraded or repaired.
 */
async function ensureChatListRightPlugin(profileDir) {
  return ensureBundledPlugin(
    profileDir,
    CHAT_LIST_RIGHT_PLUGIN_NAME,
    chatListRightPluginVersion(),
    chatListRightPluginFiles,
    'DSH chat list right plugin',
    CHAT_LIST_RIGHT_PLUGIN_DIR
  );
}

// =====================================================================
// Diagnostic command: "DSH: Diagnose Bundled Plugins"
// =====================================================================

/**
 * Bundled plugins managed by the extension (each has a source directory under dsh-plugins/).
 * `enabled` reflects the user setting that decides whether ensureDshPlugins installs/updates it.
 * @returns {Array<{name: string, dirName: string, setting: string, enabled: () => boolean}>}
 */
function bundledPluginDefinitions() {
  return [
    {
      name: CLIPBOARD_PLUGIN_NAME,
      dirName: CLIPBOARD_PLUGIN_NAME,
      setting: 'dshPanel.installClipboardPlugin',
      enabled: () => cfg().get('dshPanel.installClipboardPlugin', true) !== false
    },
    {
      name: FILE_LINK_PLUGIN_NAME,
      dirName: FILE_LINK_PLUGIN_NAME,
      setting: 'dshPanel.workspaceFileLinkAction',
      enabled: () => fileLinkAction() !== 'off'
    },
    {
      name: OPEN_EXTERNAL_PLUGIN_NAME,
      dirName: OPEN_EXTERNAL_PLUGIN_NAME,
      setting: 'dshPanel.installOpenExternalPlugin',
      enabled: () => cfg().get('dshPanel.installOpenExternalPlugin', true) !== false
    },
    {
      name: ACTIVE_EDITOR_PLUGIN_NAME,
      dirName: ACTIVE_EDITOR_PLUGIN_NAME,
      setting: 'dshPanel.activeEditorContext',
      enabled: () => activeEditorContextEnabled()
    },
    {
      name: SIDEBAR_VERSION_PLUGIN_NAME,
      dirName: SIDEBAR_VERSION_PLUGIN_DIR,
      setting: 'dshPanel.installSidebarVersionPlugin',
      enabled: () => cfg().get('dshPanel.installSidebarVersionPlugin', true) !== false
    },
    {
      name: CHAT_LIST_RIGHT_PLUGIN_NAME,
      dirName: CHAT_LIST_RIGHT_PLUGIN_DIR,
      setting: 'dshPanel.installChatListRightPlugin',
      enabled: () => cfg().get('dshPanel.installChatListRightPlugin', true) !== false
    }
  ];
}

/** Compare bundled plugin text ignoring CRLF/LF differences (Windows checkouts use CRLF). */
function normalizeBundledPluginText(text) {
  return String(text).replace(/\r\n?/g, '\n');
}

/**
 * Inspect one installed copy (vendor/... or node_modules/...) against the files bundled with the extension.
 * @param {string} baseDir
 * @param {Record<string, string>} bundledFiles
 * @returns {Promise<{installed: boolean, version: string|null, missing: string[], different: string[]}>}
 */
async function inspectBundledPluginCopy(baseDir, bundledFiles) {
  const pkg = await readJsonFile(path.join(baseDir, 'package.json'));
  if (!pkg) {
    return { installed: false, version: null, missing: Object.keys(bundledFiles), different: [] };
  }
  const missing = [];
  const different = [];
  for (const rel of Object.keys(bundledFiles)) {
    try {
      const installedText = await fs.promises.readFile(path.join(baseDir, ...rel.split('/')), 'utf8');
      if (normalizeBundledPluginText(installedText) !== normalizeBundledPluginText(bundledFiles[rel])) {
        different.push(rel);
      }
    } catch {
      missing.push(rel);
    }
  }
  return { installed: true, version: pkg.version || null, missing, different };
}

/**
 * Whether a profile dependency declaration still points at the bundled vendor copy.
 * Besides the canonical `file:./vendor/<dir>` spec, pnpm/the DSH plugin manager may normalize
 * scoped packages to `link:<profile>/vendor/<dir>`; both are accepted.
 */
function profileDependencyPointsToVendor(spec, vendorDirName) {
  if (typeof spec !== 'string' || spec === '') return false;
  if (spec === vendoredPluginSpec('', vendorDirName)) return true;
  if (!/^(?:file:|link:)/i.test(spec)) return false;
  const normalized = spec.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized.endsWith('/vendor/' + vendorDirName) || normalized === 'vendor/' + vendorDirName;
}

/** Human-readable state of one installed copy for the report. */
function describeBundledPluginCopy(copy, label, totalFiles) {
  if (!copy) return label + ': not checked (bundled source unavailable)';
  if (!copy.installed) return label + ': MISSING (no package.json)';
  const bad = copy.missing.length + copy.different.length;
  let text = label + ': version ' + (copy.version || '?') + ', ' + (totalFiles - bad) + '/' + totalFiles + ' bundled files match';
  if (copy.missing.length) text += '; missing: ' + copy.missing.join(', ');
  if (copy.different.length) text += '; differs: ' + copy.different.join(', ');
  return text;
}

/**
 * Read-only: inspect the bundled plugins against the DSH web profile used by this extension.
 * Never writes to the profile; safe to run at any time.
 * @returns {Promise<object>}
 */
async function collectBundledPluginReport() {
  const profileDir = dshWebProfileDir();
  const profilePkg = await readJsonFile(path.join(profileDir, 'package.json'));
  const deps = (profilePkg && profilePkg.dependencies) || {};
  const bundles = (profilePkg && profilePkg.dsh && profilePkg.dsh.profile && Array.isArray(profilePkg.dsh.profile.bundles))
    ? profilePkg.dsh.profile.bundles
    : [];
  const results = [];
  for (const def of bundledPluginDefinitions()) {
    let bundledFiles = null;
    let bundledFileCount = 0;
    let bundledVersion = null;
    let bundleError = null;
    try {
      bundledFiles = readBundledPluginFiles(def.dirName);
      bundledFileCount = Object.keys(bundledFiles).length;
      bundledVersion = JSON.parse(bundledFiles['package.json']).version || null;
    } catch (e) {
      bundleError = (e && e.message) ? e.message : String(e);
    }
    let enabled = false;
    try {
      enabled = !!def.enabled();
    } catch {
      enabled = false;
    }
    const vendor = bundledFiles ? await inspectBundledPluginCopy(path.join(profileDir, VENDORED_PLUGINS_DIR, def.dirName), bundledFiles) : null;
    const nodeModules = bundledFiles ? await inspectBundledPluginCopy(path.join(profileDir, 'node_modules', ...def.name.split('/')), bundledFiles) : null;
    const depSpec = typeof deps[def.name] === 'string' ? deps[def.name] : null;
    const depOk = profileDependencyPointsToVendor(depSpec, def.dirName);
    const listedInBundles = bundles.includes(def.name);
    const issues = [];
    const flags = { bundleSourceError: !!bundleError, profileMissing: !profilePkg, declaration: false, missingCopy: false, versionMismatch: false, contentMismatch: false };
    if (bundleError) {
      issues.push('Bundled source cannot be read from the extension: ' + bundleError);
    } else {
      if (!profilePkg) {
        issues.push('Profile package.json was not found: ' + path.join(profileDir, 'package.json') + ' (open the DSH panel once so the extension creates it)');
      } else {
        if (!depOk) {
          flags.declaration = true;
          if (!depSpec) issues.push('dependencies["' + def.name + '"] is missing');
          else issues.push('dependencies["' + def.name + '"] = "' + depSpec + '" does not point to the bundled vendor/' + def.dirName + ' copy (expected "' + vendoredPluginSpec(def.name, def.dirName) + '")');
        }
        if (!listedInBundles) {
          flags.declaration = true;
          issues.push('dsh.profile.bundles does not list "' + def.name + '" (DSH will not load the plugin)');
        }
      }
      for (const [label, copy] of [['vendor/' + def.dirName, vendor], ['node_modules/' + def.name, nodeModules]]) {
        if (!copy.installed) {
          flags.missingCopy = true;
          issues.push(label + '/package.json is missing');
          continue;
        }
        if (copy.version !== bundledVersion) {
          flags.versionMismatch = true;
          issues.push(label + ' version ' + (copy.version || '?') + ' differs from the bundled version ' + (bundledVersion || '?'));
        }
        if (copy.missing.length || copy.different.length) {
          flags.contentMismatch = true;
          const parts = [];
          if (copy.different.length) parts.push('differs: ' + copy.different.join(', '));
          if (copy.missing.length) parts.push('missing: ' + copy.missing.join(', '));
          issues.push(label + ' is out of date (' + parts.join('; ') + ')');
        }
      }
    }
    const status = !enabled ? 'disabled' : (issues.length ? 'problem' : 'ok');
    results.push({
      name: def.name,
      vendorDirName: def.dirName,
      setting: def.setting,
      enabled,
      bundledVersion,
      bundledFileCount,
      bundleError,
      vendor,
      nodeModules,
      depSpec,
      depOk,
      listedInBundles,
      issues,
      flags,
      status
    });
  }
  let extensionVersion = '?';
  try {
    extensionVersion = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || '?';
  } catch {
    // Version is informational only.
  }
  return {
    generatedAt: new Date().toISOString(),
    extensionDir: __dirname,
    extensionVersion,
    dshHome: dshHomeDir(),
    dshHomeSource: process.env.DSH_HOME ? 'environment variable DSH_HOME' : 'default (~/.dsh)',
    profileDir,
    profilePackageFound: !!profilePkg,
    results,
    summary: {
      total: results.length,
      ok: results.filter((r) => r.status === 'ok').length,
      problems: results.filter((r) => r.status === 'problem').length,
      disabled: results.filter((r) => r.status === 'disabled').length
    }
  };
}

/** Build the plain-text report shown in the "DSH Bundled Plugins" output channel. */
function formatBundledPluginReport(report, serviceInfo) {
  const lines = [];
  lines.push('DSH Bundled Plugins Diagnostic');
  lines.push('==============================');
  lines.push('Generated: ' + report.generatedAt);
  lines.push('Extension: version ' + report.extensionVersion + ' at ' + report.extensionDir);
  lines.push('DSH_HOME: ' + report.dshHome + ' (from ' + report.dshHomeSource + ')');
  lines.push('Profile: ' + report.profileDir);
  if (serviceInfo && typeof serviceInfo.reachable === 'boolean') {
    lines.push('dsh web: ' + (serviceInfo.reachable ? 'reachable at ' + serviceInfo.url : 'not reachable at ' + serviceInfo.url));
  }
  const s = report.summary;
  lines.push('Summary: ' + s.total + ' bundled plugin(s), ' + s.ok + ' OK, ' + s.problems + ' problem(s), ' + s.disabled + ' skipped by settings');
  lines.push('');
  const markers = { ok: '[OK]', problem: '[PROBLEM]', disabled: '[SKIPPED]' };
  for (const r of report.results) {
    lines.push(markers[r.status] + ' ' + r.name + ' ' + (r.bundledVersion || '?'));
    if (r.status === 'disabled') {
      const active = (r.vendor && r.vendor.installed) || (r.nodeModules && r.nodeModules.installed) || r.listedInBundles;
      lines.push('     disabled by ' + r.setting + '; the extension does not install or update it.' +
        (active ? ' A copy is still present in the profile and may still be loaded by DSH.' : ''));
    } else {
      lines.push('     enabled by ' + r.setting);
    }
    lines.push('     ' + describeBundledPluginCopy(r.vendor, 'vendor/' + r.vendorDirName, r.bundledFileCount));
    lines.push('     ' + describeBundledPluginCopy(r.nodeModules, 'node_modules/' + r.name, r.bundledFileCount));
    const depText = r.depSpec
      ? '"' + r.depSpec + '"' + (r.depOk ? ' (points to the bundled vendor copy)' : ' (does not point to the bundled vendor copy)')
      : 'missing';
    lines.push('     profile declaration: dependencies=' + depText + '; dsh.profile.bundles=' + (r.listedInBundles ? 'listed' : 'NOT listed'));
    for (const issue of r.issues) {
      lines.push('     ! ' + issue);
    }
    lines.push('');
  }

  const problems = report.results.filter((r) => r.status === 'problem');
  if (problems.length === 0) {
    lines.push(s.disabled === s.total
      ? 'All bundled plugins are disabled by settings; nothing to check.'
      : 'All enabled bundled plugins are installed and match the files shipped with this extension.');
    lines.push('If the panel still shows old behavior, restart dsh web ("DSH: Restart dsh web").');
    return lines.join('\n');
  }
  lines.push('Hints:');
  const has = (flag) => problems.some((r) => r.flags && r.flags[flag]);
  if (has('missingCopy') || has('profileMissing') || has('declaration') || has('versionMismatch')) {
    lines.push('- Open the DSH panel once (this runs the bundled plugin installer) or run "DSH: Restart dsh web"; the extension installs/repairs missing, undeclared or old-version copies.');
  }
  if (has('contentMismatch')) {
    lines.push("- A copy differs from the bundled source while its version is unchanged: ensureBundledPlugin only rewrites copies when the version changes. Bump the plugin version in dsh-plugins/<dir>/package.json and rebuild/reinstall the VSIX, or delete that plugin's vendor/<dir> and node_modules/<name> copies in the profile and open the DSH panel again.");
  }
  if (has('bundleSourceError')) {
    lines.push('- The extension installation is incomplete: dsh-plugins/ is missing or broken. Reinstall the extension/VSIX.');
  }
  lines.push('- After plugins are installed or repaired while dsh web is already running, restart dsh web so it loads them.');
  return lines.join('\n');
}

// Output channel for the bundled plugins diagnostic (created on first use).
let bundledPluginsOutputChannel = null;

/**
 * Command handler: inspect bundled plugins, print a read-only report to the "DSH Bundled Plugins" output channel,
 * and show a one-line summary notification.
 * @returns {Promise<object>} The collected report (also used by tests/diagnostics).
 */
async function diagnoseBundledPlugins() {
  const report = await collectBundledPluginReport();
  const url = getUrl();
  let reachable = false;
  try {
    reachable = await checkUrl(url);
  } catch {
    reachable = false;
  }
  const text = formatBundledPluginReport(report, { reachable, url });
  if (!bundledPluginsOutputChannel) {
    bundledPluginsOutputChannel = vscode.window.createOutputChannel('DSH Bundled Plugins');
    if (gContext && Array.isArray(gContext.subscriptions)) gContext.subscriptions.push(bundledPluginsOutputChannel);
  }
  bundledPluginsOutputChannel.clear();
  bundledPluginsOutputChannel.appendLine(text);
  bundledPluginsOutputChannel.show(true);
  const s = report.summary;
  if (s.problems > 0) {
    vscode.window.showWarningMessage('DSH bundled plugins: ' + s.problems + ' problem(s) found in ' + s.total + ' plugin(s). See the "DSH Bundled Plugins" output channel.');
  } else if (s.disabled === s.total) {
    vscode.window.showInformationMessage('DSH bundled plugins: all plugins are disabled by settings.');
  } else {
    vscode.window.showInformationMessage('DSH bundled plugins: all ' + (s.total - s.disabled) + ' enabled plugin(s) are installed and up to date.' + (s.disabled ? ' ' + s.disabled + ' disabled by settings.' : ''));
  }
  return report;
}

/**
 * Configuration for workspace file link click behavior.
 * @returns {'revealAndOpen'|'revealOnly'|'off'}
 */
function fileLinkAction() {
  const raw = String(cfg().get(FILE_LINK_ACTION_KEY, 'revealAndOpen') || '');
  return FILE_LINK_ACTIONS.includes(raw) ? raw : 'revealAndOpen';
}

/**
 * Ensure the DSH web profile has the dsh-drop-caret plugin installed and declared.
 * @returns {Promise<boolean>} Whether an addition/upgrade installation occurred this time (when true, dsh web usually must be restarted to take effect).
 */
async function ensureDshPlugins() {
  const profileDir = dshWebProfileDir();
  try {
    const installed = await installedPluginVersion(profileDir, DSH_PLUGIN_NAME);
    await ensureProfileDeclaration(profileDir, DSH_PLUGIN_NAME, `^${DSH_PLUGIN_MIN}`);
    let changed = false;
    if (installed && compareVersions(installed, DSH_PLUGIN_MIN) >= 0) {
      // dsh-drop-caret is already satisfied; no installation needed
    } else {
      // Not installed or version too old: first try the official dsh plugin add; on failure, fall back to npm pack.
      const viaCli = await tryDshPluginAdd(DSH_PLUGIN_NAME);
      if (!viaCli) {
        await installPluginViaNpm(profileDir, DSH_PLUGIN_NAME);
      }
      await ensureProfileDeclaration(profileDir, DSH_PLUGIN_NAME, `^${DSH_PLUGIN_MIN}`);
      changed = true;
    }
    // Bundled clipboard compatibility plugin (files written directly with the extension, not via npm).
    // Activated only in the VS Code webview embedding scenario on macOS (determined locally by the DSH page);
    // on Windows/Linux it is an inert file; can be disabled via dshPanel.installClipboardPlugin.
    if (cfg().get('dshPanel.installClipboardPlugin', true)) {
      if (await ensureClipboardPlugin(profileDir)) {
        changed = true;
      }
    }
    // Bundled workspace file link plugin (files written directly with the extension, not via npm):
    // Makes workspace file/folder links in DSH conversations reveal and open in VS Code Explorer instead.
    // When configured as off (do not take over), do not install/update it; the plugin leaves DSH's existing behavior untouched.
    if (fileLinkAction() !== 'off') {
      if (await ensureFileLinkPlugin(profileDir)) {
        changed = true;
      }
    }
    // Bundled external/login link plugin (files written directly with the extension, not via npm):
    // window.open in the panel (typically the authorization page for DeepSeek account login) opens in the client's system browser instead.
    // Can be disabled via dshPanel.installOpenExternalPlugin.
    if (cfg().get('dshPanel.installOpenExternalPlugin', true)) {
      if (await ensureOpenExternalPlugin(profileDir)) {
        changed = true;
      }
    }
    // Bundled active-editor context plugin (Host-only, written directly without npm):
    // on the first step of each DSH turn it injects the active VS Code file/selection
    // as a system-reminder. When disabled, we stop writing state and do not install it;
    // an already installed plugin stays silent because no state file is available.
    if (activeEditorContextEnabled()) {
      if (await ensureActiveEditorPlugin(profileDir)) {
        changed = true;
      }
    }
    // Bundled Web UI plugins. They are enabled in dsh.profile.bundles by
    // ensureProfileDeclaration, just like the other bundled bundles.
    if (cfg().get('dshPanel.installSidebarVersionPlugin', true)) {
      if (await ensureSidebarVersionPlugin(profileDir)) {
        changed = true;
      }
    }
    if (cfg().get('dshPanel.installChatListRightPlugin', true)) {
      if (await ensureChatListRightPlugin(profileDir)) {
        changed = true;
      }
    }
    return changed;
  } catch (e) {
    console.error(`[DeepSeek Harness] 自动安装 ${DSH_PLUGIN_NAME} 失败：`, e);
    vscode.window.showWarningMessage(`自动安装 DSH 插件 ${DSH_PLUGIN_NAME} 失败：${e.message}`);
    return false;
  }
}

/**
 * Normalize path text from a link: strip matching quotes and leading/trailing whitespace, normalize backslashes to `/`, and remove a leading `./`.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeLinkPath(raw) {
  let s = typeof raw === 'string' ? raw.trim() : '';
  if (s.length === 0) return '';
  if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/\\/g, '/');
  return s.replace(/^(?:\.\/)+/, '');
}

/** Whether it is an absolute path (POSIX /, Windows drive `C:/`, UNC `//server/share`). */
function isAbsoluteLinkPath(p) {
  return p.startsWith('/') || /^[A-Za-z]:\//.test(p);
}

/** Canonical form for path comparison: unify separators, remove trailing slashes, case-insensitive on Windows/macOS. */
function normalizePathForCompare(p) {
  let s = path.normalize(String(p)).replace(/\\/g, '/');
  if (process.platform === 'win32' || process.platform === 'darwin') s = s.toLowerCase();
  return s.replace(/\/+$/, '');
}

/** Whether abs is inside folder (including folder itself). */
function isInsideFolder(abs, folder) {
  const a = normalizePathForCompare(abs);
  const f = normalizePathForCompare(folder);
  if (f === '') return false;
  return a === f || a.startsWith(f + '/');
}

/** Build candidate Uris from a link path: absolute paths as-is; for a relative path, join it with each workspace folder. */
function candidateLinkUris(p, folders) {
  const out = [];
  if (isAbsoluteLinkPath(p)) {
    try {
      out.push(vscode.Uri.file(p));
    } catch {
      // Invalid path: no candidates
    }
    return out;
  }
  const segments = p.split('/').filter((s) => s !== '');
  for (const folder of folders) {
    try {
      // joinPath normalizes `.` / `..`; candidates escaping the workspace are rejected later by isInsideFolder.
      out.push(vscode.Uri.joinPath(folder.uri, ...segments));
    } catch {
      // Invalid path: skip this candidate
    }
  }
  return out;
}

/**
 * Resolve a path from a link to an existing file/folder in the current VS Code workspace.
 * Resolution order: as-is → strip a trailing line number (`:12` / `#L12`) and try again; for a relative path, build a candidate
 * for each workspace folder; absolute paths are used as-is; every candidate must fall inside a workspace folder and pass stat.
 * This enforces the precondition "the file/folder is contained in the workspace opened in VS Code".
 * @param {unknown} raw Path text from the link
 * @returns {Promise<{uri: any, kind: 'file'|'folder'} | null>}
 */
async function resolveWorkspaceTarget(raw) {
  const folders = (vscode.workspace.workspaceFolders || []).filter((f) => f.uri && f.uri.scheme === 'file');
  if (folders.length === 0) return null;
  const cleaned = normalizeLinkPath(raw);
  if (cleaned === '' || cleaned.length > 4096 || /[\u0000-\u001f\u007f]/.test(cleaned)) return null;
  const variants = [cleaned];
  const withoutLine = cleaned.replace(/[:#]L?\d+(?:-\d+)?$/i, '');
  if (withoutLine !== cleaned && withoutLine !== '') variants.push(withoutLine);
  for (const v of variants) {
    for (const uri of candidateLinkUris(v, folders)) {
      if (!folders.some((f) => isInsideFolder(uri.fsPath, f.uri.fsPath))) continue;
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        return { uri, kind: stat.type === vscode.FileType.Directory ? 'folder' : 'file' };
      } catch {
        // This candidate does not exist: try the next one
      }
    }
  }
  return null;
}

/** Send the handling result receipt to the webview (which relays it back to the plugin in the DSH page). */
function replyRevealResult(webview, token, ok) {
  if (!webview || typeof webview.postMessage !== 'function') return;
  try {
    webview.postMessage({ type: 'dsh-reveal-result', token: token, ok: ok === true });
  } catch {
    // Webview already disposed: ignore
  }
}

/** Maximum clipboard text length for a single relay (kept consistent with the webview relay and the page plugin). */
const CLIPBOARD_TEXT_MAX = 4 * 1024 * 1024;

/**
 * Relay a copy operation inside the panel to the VS Code clipboard and send a receipt to the webview.
 * The async Clipboard API in the panel iframe is denied by Electron's permission handler, but the extension host's
 * vscode.env.clipboard is not subject to that restriction; under Remote-WSL / Remote-SSH, this writes to the client clipboard itself.
 * @param {any} [webview]
 * @param {string} token Request identifier generated by the page plugin
 * @param {string} text Text to write
 */
function replyClipboardResult(webview, token, text) {
  const safeToken = String(token || '').slice(0, 64);
  const reply = (ok) => {
    if (!webview || typeof webview.postMessage !== 'function') return;
    try {
      webview.postMessage({ type: 'dsh-clipboard-result', token: safeToken, ok: ok === true });
    } catch {
      // Webview already disposed: ignore
    }
  };
  const value = typeof text === 'string' ? text : '';
  if (safeToken === '' || value.length === 0 || value.length > CLIPBOARD_TEXT_MAX) {
    reply(false);
    return;
  }
  const clipboard = vscode.env && vscode.env.clipboard;
  if (!clipboard || typeof clipboard.writeText !== 'function') {
    reply(false);
    return;
  }
  Promise.resolve(clipboard.writeText(value)).then(
    () => reply(true),
    () => reply(false)
  );
}

/**
 * Handle a click on a workspace file/folder link inside a DSH conversation: reveal and open it in the current window's
 * VS Code Explorer, then send the result receipt to the webview.
 *
 * Report success only when opening is confirmed possible (target is inside the current workspace and actually exists); otherwise report failure, and the plugin in the DSH page
 * replays the original click, preserving DSH's own behavior (opening in the DSH sidebar) — so clicking never does nothing.
 * @param {{token?: unknown, path?: unknown}} msg
 * @param {any} webview Webview that initiated the request (sidebar view or editor tab)
 */
async function revealWorkspaceTarget(msg, webview) {
  const token = typeof msg.token === 'string' ? msg.token.slice(0, 64) : '';
  let target = null;
  if (fileLinkAction() !== 'off') {
    target = await resolveWorkspaceTarget(msg.path);
  }
  if (!target) {
    replyRevealResult(webview, token, false);
    const shown = typeof msg.path === 'string' ? msg.path : '';
    vscode.window.setStatusBarMessage(
      'DSH 链接不在当前 VS Code 工作区内：' + (shown.length > 60 ? shown.slice(0, 57) + '…' : shown),
      4000
    );
    return;
  }
  await vscode.commands.executeCommand('revealInExplorer', target.uri);
  if (fileLinkAction() === 'revealAndOpen' && target.kind === 'file') {
    // Use vscode.open to let VS Code choose the editor itself (opens text/images/PDFs).
    await vscode.commands.executeCommand('vscode.open', target.uri, { preview: false, preserveFocus: false });
  }
  replyRevealResult(webview, token, true);
}

/**
 * Handle webview messages: clicking an external link in the DSH page opens it in the system browser; clicking a workspace file link reveals and opens it in
 * VS Code Explorer; writing to the clipboard (host relay for the panel's copy button); sending selected-content receipt notifications.
 * Shared by the sidebar panel and the editor tab.
 * @param {any} msg
 * @param {any} [webview] Webview that sent the message (for receipts; older call sites may omit it)
 */
function handleWebviewMessage(msg, webview) {
  if (msg && msg.type === 'dsh-open-link' && typeof msg.url === 'string') {
    const u = msg.url;
    if (/^https?:\/\//i.test(u)) {
      vscode.env.openExternal(vscode.Uri.parse(u));
    }
  } else if (msg && msg.type === 'dsh-clipboard-write' && typeof msg.token === 'string' && typeof msg.text === 'string') {
    // The async Clipboard API in the panel iframe is denied by Electron's permission handler (it only allows
    // clipboard-* for vscode-webview:// origins; see microsoft/vscode#182642).
    // The page plugin relays the writeText text here, where it is written to the clipboard via the extension API
    // (under Remote-WSL / Remote-SSH, this writes to the client clipboard itself).
    replyClipboardResult(webview, msg.token, msg.text);
  } else if (msg && msg.type === 'dsh-reveal-path') {
    const token = typeof msg.token === 'string' ? msg.token.slice(0, 64) : '';
    revealWorkspaceTarget(msg, webview).catch(() => replyRevealResult(webview, token, false));
  } else if (msg && msg.type === 'insert-selection-ack') {
    if (msg.status === 'forwarded') {
      vscode.window.showInformationMessage('Forwarded to the DSH conversation window');
    } else if (msg.status === 'no-frame') {
      vscode.window.showErrorMessage('Forwarding failed: The DSH iframe failed to load. Please click "Refresh" and try again.');
    } else {
      vscode.window.showErrorMessage('Forwarding failed: Unknown error');
    }
  }
}

/**
 * Display address used only by tabs: in local scenarios, swap the host between 127.0.0.1 and localhost,
 * producing an origin different from the sidebar's so the two webviews do not share an origin and trigger DSH frontend plugin-loading exclusion.
 * Swap only when the host is 127.0.0.1 or localhost; other addresses (such as remote forwarded domains) are returned unchanged.
 * @param {string} displayUrl
 * @returns {string}
 */
function getTabDisplayUrl(displayUrl) {
  try {
    const u = new URL(displayUrl);
    if (u.hostname === '127.0.0.1') {
      u.hostname = 'localhost';
      return u.toString();
    }
    if (u.hostname === 'localhost') {
      u.hostname = '127.0.0.1';
      return u.toString();
    }
    return displayUrl;
  } catch {
    return displayUrl;
  }
}

/**
 * Prepare panel content HTML: ensure dsh is installed, companion plugins are present, and the service is ready;
 * return iframe HTML or an error. Shared by the sidebar view and editor tab.
 * @param {boolean} [isTab] Whether in tab mode (tabs use a different origin to stay isolated from the sidebar).
 * @returns {Promise<{ok: true, html: string} | {ok: false, kind: 'not-installed'|'unreachable'|'unloadable'|'unauthorized', reason: string}>}
 */
async function preparePanelHtml(isTab) {
  // First ensure dsh is installed (in remote scenarios, check/install on the server).
  const installed = await ensureDshInstalled();
  if (!installed) {
    return {
      ok: false,
      kind: 'not-installed',
      reason: process.platform === 'win32'
        ? 'DeepSeek Harness (either the npm-based `dsh` or the official Windows desktop version) was not detected, and the installation has been cancelled. Please install it and then click "Refresh."'
        : 'DeepSeek Harness (dsh) was not detected, and the installation has been cancelled. Please install it manually and then click "Refresh".'
    };
  }

  // Automatically ensure the DSH-side companion plugins (dsh-drop-caret + three bundled compatibility plugins) are present.
  // Since v1.1.3, also repairs plugins that the `dsh plugin` command cleaned into node_modules/.ignored (Issue #31).
  const pluginInstalled = await ensureDshPlugins();
  if (pluginInstalled && (await checkUrl(getUrl()))) {
    // The service is already running but a plugin was just installed/repaired; dsh web must be restarted to load it.
    vscode.window.showInformationMessage('DSH companion plugins were installed, updated, or repaired (dsh-drop-caret / dsh-webview-clipboard / dsh-vscode-file-links / dsh-vscode-open-external / dsh-vscode-active-editor). These plugins may have been removed by a `dsh plugin` command (Issue #31). Click "Restart dsh web" at the top of the panel to apply them.');
  }

  const ok = await ensureRunningOnce();
  if (!ok) {
    const endpoint = dshConnectionHint(getUrl());
    return {
      ok: false,
      kind: 'unreachable',
      reason: `Unable to connect ${endpoint}，And automatic startup failed (or automatic startup has been disabled).` + (needsPortForwarding()
        ? 'Please verify that `dshPanel.url` in the VS Code Remote settings matches the actual address on which the remote DSH is listening; if you are using the automatic startup feature, please also verify `dshPanel.port`.'
        : '')
    };
  }

  // Once the service is ready, best-effort register the current VS Code workspace in the DSH workspace list (without blocking rendering).
  registerWorkspace().catch(() => {});
  // Resolve the final display address: for loopback targets, use the managed authentication proxy (passes dsh web browser authentication transparently);
  // for true remote (Remote-SSH / Dev Containers), forward the address to the client via asExternalUri as well.
  const target = await resolvePanelTarget(isTab);
  if (target.forwardFailed) {
    return { ok: false, kind: 'unreachable', reason: target.reason };
  }
  if (target.unauthorized) {
    maybeGuideAuth(isTab);
    const hasProxy = !!authProxy;
    return {
      ok: false,
      kind: 'unauthorized',
      reason: hasProxy
        ? 'dsh web the new version utilizes browser-based authentication; since the current instance was not launched from this window, silent authentication cannot be performed.' +
          'Please paste the authentication link generated by the current instance into the notification; there is no need to restart the service.'
        : 'The new version of DSH Web requires browser-based authentication; in remote or non-loopback scenarios, automatic proxy authentication cannot be performed within the panel.' +
          'Please refer to the notification: complete the authentication by opening the link (which contains a token) in your browser, or by pasting the authentication link provided by DSH Web Print.'
    };
  }
  try {
    return { ok: true, html: buildIframeHtml(target.displayUrl, getFontScale(), fileLinkAction()) };
  } catch (e) {
    // If the display address cannot be resolved or its protocol is not http/https, refuse to load the iframe and show an error page.
    return { ok: false, kind: 'unloadable', reason: e.message };
  }
}

async function render(view) {
  // When a tab has already taken over DSH, the sidebar no longer loads it again (avoiding plugin-loading exclusion between two webviews) and shows a placeholder.
  if (activeTab) {
    view.description = 'Open in a tab';
    view.webview.html = buildSuspendedHtml();
    return;
  }
  view.description = dshConnectionHint(getUrl());
  view.webview.html = buildLoadingHtml();
  let r;
  try {
    r = await preparePanelHtml(false);
  } catch {
    r = { ok: false, kind: 'unloadable', reason: '面板加载失败。请核对 DSH 地址及远程端口转发后刷新。' };
  }
  // The view may have been closed during await; continue rendering only if it is still the active view.
  if (activeView !== view || activeTab) return;
  if (!r.ok) {
    view.description = r.kind === 'not-installed' ? '未安装 dsh' : (r.kind === 'unloadable' ? '无法加载' : '未连接');
    view.webview.html = buildErrorHtml(r.reason);
    return;
  }
  view.description = dshConnectionHint(getUrl());
  view.webview.html = r.html;
}

// Starting with dsh 0.1.2-rc, the /api RPC endpoints changed from dot notation to a "namespace/method" slash convention
// (for example workspace.create → workspace/create). The old/new name mapping is maintained here:
// Request the new endpoint first; if it returns 404 (route does not exist in older dsh), automatically fall back to the old dotted endpoint.
const DSH_RPC_ENDPOINT_RENAME = {
  'workspace.create': 'workspace/create',
  'session.create': 'session/create',
  'session.prompt': 'session/prompt',
  'session.selectModel': 'session/selectModel',
  'session.page': 'session/page'
};

/** Whether the response means "route does not exist" (used to decide old/new endpoint fallback). */
function isRpcRouteMissing(resp) {
  return !!resp && (resp.__httpStatus === 404 || resp.raw === 'not found');
}

/**
 * Execute a DSH RPC (client-request envelope); return result.value on success and throw on failure.
 * Compatible with two generations of dsh:
 * - New (0.1.2-rc.x): slash endpoint (such as workspace/create), payload must be
 *   a named-argument wrapper with "exactly one plain-object field": { args: { request: <business payload> } };
 * - Old: dotted endpoint (workspace.create), payload is the business payload itself.
 * Request in the new format first; when the route does not exist (404), automatically fall back to the old format.
 * @param {string} base
 * @param {string} method
 * @param {object} payload
 * @param {number} timeoutMs
 * @returns {Promise<any>}
 */
async function dshRpc(base, method, payload, timeoutMs) {
  const renamed = DSH_RPC_ENDPOINT_RENAME[method];
  const rpcId = 'dsh-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const attempts = [];
  if (renamed) {
    attempts.push({
      path: '/api/' + renamed,
      body: {
        type: 'client-request',
        rpcId,
        method: renamed,
        payload: { args: { request: payload } }
      }
    });
  }
  attempts.push({
    path: '/api/' + method,
    body: { type: 'client-request', rpcId, method, payload }
  });

  let resp = null;
  for (const attempt of attempts) {
    resp = await httpPostJson(base + attempt.path, attempt.body, timeoutMs || 15000);
    if (!isRpcRouteMissing(resp)) break;
  }
  const result = resp && resp.result;
  if (result && result.ok) {
    return result.value;
  }
  const err = result && result.error;
  const msg = (err && (err.message || err.code)) || ('DSH RPC 失败: ' + method);
  const error = new Error(msg);
  error.routeMissing = resp?.__httpStatus === 404;
  throw error;
}

/**
 * Fetch DSH conversation history (for streaming replay polling).
 * New dsh (0.1.2-rc.x) renamed the endpoint to session/page and changed the parameters to
 * { address: {kind:'session', sessionId}, throughSeq, maxMessages }, where
 * throughSeq must not exceed the session's current cursor (when exceeded, the gateway returns N in "past cursor N" or
 * "session history cut X exceeds N").
 * Here we first probe the cursor with an oversized value, then fetch the last page up to the cursor, and normalize it to the old { events: [...] }
 * shape; older dsh falls back to session.history ({sessionId}).
 * @param {string} base
 * @param {string} sid DSH session id
 * @returns {Promise<{events: any[]}>}
 */
async function fetchSessionHistory(base, sid) {
  const pagePayload = (seq, maxMessages) => ({
    address: { kind: 'session', sessionId: sid },
    throughSeq: seq,
    maxMessages
  });
  try {
    // 1) Cursor probe: an empty session's latest cursor is -1; for a non-empty session, throughSeq=0 is always valid,
    //    but to get the "latest cursor," parsing the cursor value from the probe error here saves a round trip —
    //    so first try an inevitably out-of-range large value and parse the current cursor from the error.
    let cursor = -1;
    try {
      await dshRpc(base, 'session.page', pagePayload(Number.MAX_SAFE_INTEGER, 1), 15000);
      // Unreachable in theory (MAX_SAFE_INTEGER is always out of range); if reached, there is no cursor validation, so fetch directly with 0.
      cursor = 0;
    } catch (e) {
      const message = String((e && e.message) || '');
      // 0.2.2-rc.4+ uses "session history cut X exceeds N"; N is the latest cursor.
      const m = /past cursor (-?\d+)/.exec(message) || /session history cut -?\d+ exceeds (-?\d+)/.exec(message);
      if (!m) throw e;
      cursor = parseInt(m[1], 10);
      if (!Number.isFinite(cursor)) cursor = -1;
    }
    if (cursor < 0) {
      return { events: [] }; // Empty session
    }
    // 2) Fetch the last page up to the cursor (walk back maxMessages events from the newest event).
    const page = await dshRpc(base, 'session.page', pagePayload(cursor, 4000), 15000);
    const records = Array.isArray(page && page.records) ? page.records : [];
    return { events: records.map((x) => (x && x.event) ? x.event : x) };
  } catch (_) {
    // Older dsh: old endpoint + old parameters.
    const hist = await dshRpc(base, 'session.history', { sessionId: sid }, 15000);
    return hist;
  }
}


// =====================================================================
// Direct disk read: parse VS Code's private chatSessions/*.jsonl session files
// Advantages: does not touch any model configuration (no proxy dependency), and leaves no residue after uninstalling the extension
// =====================================================================

/**
 * Parse a session .jsonl file, replaying kind:0/kind:2 patches.
 * Turn structure: { ts, agent, model, user, assistant }
 * @param {string} filePath
 * @returns {{ sessionId: string|null, turns: any[] }}
 */
function parseChatSessionText(text) {
  const turns = [];
  let sessionId = null;
  try {
    const lines = String(text || '').split(/\r?\n/).filter(Boolean);
    let state = null;
    const seen = new Set();
    for (const line of lines) {
      let j;
      try { j = JSON.parse(line); } catch (_) { continue; }
      if (j && j.kind === 0 && j.v) {
        state = j.v;
        sessionId = (j.v && typeof j.v.sessionId === 'string') ? j.v.sessionId : null;
      }
      if (!state) continue;
      if (!Array.isArray(state.requests)) state.requests = [];
      if (j && j.kind === 2 && Array.isArray(j.k) && j.k[0] === 'requests') {
        if (j.k.length === 1 && Array.isArray(j.v)) {
          // k:["requests"] → append a new request
          for (const r of j.v) {
            if (r && r.requestId) state.requests.push(r);
          }
        } else if (j.k.length === 3 && typeof j.k[1] === 'number' && j.k[2] === 'response' && Array.isArray(j.v)) {
          // k:["requests",i,"response"] → merge the reply into request i
          const idx = j.k[1];
          if (state.requests[idx]) state.requests[idx].response = j.v;
        }
      }
    }
    for (const req of state.requests || []) {
      if (!req || !req.requestId || seen.has(req.requestId)) continue;
      seen.add(req.requestId);
      const user = (req.message && (typeof req.message.text === 'string'
        ? req.message.text
        : (Array.isArray(req.message.parts)
          ? req.message.parts.map((pp) => (pp && typeof pp.text === 'string' ? pp.text : '')).join('\n')
          : ''))) || '';
      const assistant = ((req.response || [])
        .map((p) => (p && typeof p.value === 'string' ? p.value : ''))
        .filter(Boolean))
        .join('\n');
      turns.push({
        ts: typeof req.timestamp === 'number' ? req.timestamp : 0,
        agent: (req.agent && req.agent.id) || '',
        model: req.modelId || '',
        user,
        assistant
      });
    }
  } catch (e) {
    console.warn('[DeepSeek Harness] 解析会话文本失败：', e && e.message);
  }
  return { sessionId, turns };
}

/**
 * Synchronously parse a session .jsonl file (read from disk + parse).
 * @param {string} filePath
 * @returns {{sessionId: string|null, turns: any[]}}
 */
function parseChatSessionFile(filePath) {
  try {
    return parseChatSessionText(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    console.warn('[DeepSeek Harness] 解析会话文件失败：', filePath, e && e.message);
    return { sessionId: null, turns: [] };
  }
}

/**
 * Asynchronous, cached session-file reads (cache hit for 10 seconds while mtime+size are unchanged):
 * avoids repeated full disk reads/parses for every request during concurrent chats, reducing extension-host blocking.
 * @param {string} file
 * @returns {Promise<{sessionId: string|null, turns: any[]}|null>}
 */
const chatFileReadCache = new Map();
async function readChatSessionCached(file) {
  let st;
  try { st = fs.statSync(file); } catch (_) { return null; }
  const hit = chatFileReadCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && (Date.now() - hit.ts) < 10000) {
    return hit.value;
  }
  let text;
  try { text = await fs.promises.readFile(file, 'utf8'); } catch (_) { return null; }
  const value = parseChatSessionText(text);
  chatFileReadCache.set(file, { ts: Date.now(), mtimeMs: st.mtimeMs, size: st.size, value });
  if (chatFileReadCache.size > 40) {
    const oldest = chatFileReadCache.keys().next().value;
    if (oldest) chatFileReadCache.delete(oldest);
  }
  return value;
}

/**
 * Enumerate VS Code user data directories (cross-platform + remote):
 * - Windows: %APPDATA%\Code\User
 * - macOS: ~/Library/Application Support/Code/User
 * - Linux desktop: ~/.config/Code/User
 * - vscode-server (Remote-SSH / WSL / container): ~/.vscode-server/data/User
 * - Legacy vscode-remote: ~/.vscode-remote/data/User
 * All candidates are tried; missing ones are skipped automatically (existence is checked by the caller).
 * @returns {string[]}
 */
function chatUserDataDirs() {
  const home = os.homedir();
  const dirs = [];
  if (process.platform === 'win32') dirs.push(path.join(home, 'AppData', 'Roaming', 'Code', 'User'));
  if (process.platform === 'darwin') dirs.push(path.join(home, 'Library', 'Application Support', 'Code', 'User'));
  dirs.push(path.join(home, '.config', 'Code', 'User'));
  dirs.push(path.join(home, '.vscode-server', 'data', 'User'));
  dirs.push(path.join(home, '.vscode-remote', 'data', 'User'));
  const seen = new Set();
  return dirs.filter((d) => { if (seen.has(d)) return false; seen.add(d); return true; });
}

/**
 * Extract the local path from the folder field of workspace.json (both file:/// and vscode-remote:// are supported),
 * used to determine whether a workspaceStorage hash directory belongs to the current workspace.
 * @param {string} folderUri
 * @returns {string|null}
 */
function folderPathFromWorkspaceJson(folderUri) {
  if (!folderUri || typeof folderUri !== 'string') return null;
  try {
    const u = new URL(folderUri);
    let p = decodeURIComponent(u.pathname || '');
    if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    return path.normalize(p);
  } catch (_) {
    return null;
  }
}

/**
 * Enumerate recently modified session files (workspace windows + empty windows), preferring the current workspace and falling back to other workspaces.
 * @param {number} [lookbackMinOverride]
 * @returns {{file: string, mtimeMs: number}[]} Sorted by (current workspace first →) modification time descending.
 */
function listChatSessionFiles(lookbackMinOverride) {
  const out = [];
  const now = Date.now();
  const lookbackMs = ((lookbackMinOverride != null ? lookbackMinOverride : (Number(cfg().get('dshPanel.chatSyncLookbackMin', 60)) || 60))) * 60 * 1000;
  const localDir = getWorkspaceDir();
  const normLocal = (() => {
    try {
      const n = path.normalize(String(localDir || ''));
      return process.platform === 'win32' ? n.toLowerCase() : n;
    } catch (_) { return String(localDir || ''); }
  })();
  const roots = []; // { dir, pri } pri=1 current workspace, 0 other
  for (const u of chatUserDataDirs()) {
    const ws = path.join(u, 'workspaceStorage');
    try {
      for (const d of fs.readdirSync(ws)) {
        let pri = 0;
        try {
          const wj = JSON.parse(fs.readFileSync(path.join(ws, d, 'workspace.json'), 'utf8'));
          const folder = (wj && (wj.folder || (wj.workspace && typeof wj.workspace === 'string' ? wj.workspace : null))) || null;
          const fp = folderPathFromWorkspaceJson(folder);
          if (fp) {
            const n = process.platform === 'win32' ? fp.toLowerCase() : fp;
            if (n === normLocal || n.startsWith(normLocal + path.sep) || normLocal.startsWith(n + path.sep)) pri = 1;
          }
        } catch (_) { /* If workspace.json is missing/invalid, treat it as another workspace */ }
        const p = path.join(ws, d, 'chatSessions');
        if (fs.existsSync(p)) roots.push({ dir: p, pri });
      }
    } catch (_) { /* Skip if it does not exist */ }
    const empty = path.join(u, 'globalStorage', 'emptyWindowChatSessions');
    if (fs.existsSync(empty)) roots.push({ dir: empty, pri: 1 });
  }
  for (const r of roots) {
    let files = [];
    try { files = fs.readdirSync(r.dir).filter((f) => f.endsWith('.jsonl')); } catch (_) { continue; }
    for (const f of files) {
      const fp = path.join(r.dir, f);
      let st;
      try { st = fs.statSync(fp); } catch (_) { continue; }
      if (now - st.mtimeMs < lookbackMs) out.push({ file: fp, mtimeMs: st.mtimeMs, pri: r.pri });
    }
  }
  out.sort((a, b) => (b.pri - a.pri) || (b.mtimeMs - a.mtimeMs));
  return out;
}

// =====================================================================
// DSH language model provider (v0.7.0): register DSH as a VS Code chat model,
// "DSH (DeepSeek Harness)" appears in the model picker — selecting it makes VS Code pass
// the fully assembled conversation directly to the extension (including compaction handled by VS Code),
// which filters out noise and forwards it to DSH for execution, streaming the result back. No residue after uninstalling the extension.
// =====================================================================

const DSH_MODEL_MAP_KEY = 'dsh.modelSessions';

/**
 * Extract the first/last/second-to-last real user request from the message list.
 * Note: memory-block messages (those starting with the bracketed "Copilot memory" marker) are not requests; skip them.
 */
function firstLmQuestionText(messages) {
  for (const m of messages || []) {
    const role = m && m.role;
    if (role !== 1 && role !== 'user' && role !== 'User') continue;
    const full = lmMessageText(m);
    if (full.startsWith('用户：')) return stripAttachSuffix(full.slice(3));
  }
  return '';
}

function lastLmUserText(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    const role = m && m.role;
    if (role !== 1 && role !== 'user' && role !== 'User') continue;
    const full = lmMessageText(m);
    if (full.startsWith('用户：')) return stripAttachSuffix(full.slice(3));
  }
  return '';
}

function prevLmUserText(messages) {
  let seen = 0;
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    const role = m && m.role;
    if (role !== 1 && role !== 'user' && role !== 'User') continue;
    const full = lmMessageText(m);
    if (!full.startsWith('用户：')) continue;
    const t = stripAttachSuffix(full.slice(3));
    if (!t) continue;
    seen++;
    if (seen === 2) return t;
  }
  return '';
}

function findLmUserIndex(messages, lastUserText) {
  if (!lastUserText) return -1;
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    const role = m && m.role;
    if (role !== 1 && role !== 'user' && role !== 'User') continue;
    const full = lmMessageText(m);
    if (full.startsWith('用户：') && stripAttachSuffix(full.slice(3)) === lastUserText) return i;
  }
  return -1;
}

/**
 * Normalize the raw user request stored in a chat file (strip <prompt>/<userRequest>/instructions wrappers),
 * aligned with lmMessageText's sanitization rules for VS Code messages.
 * @param {string} u
 * @returns {string}
 */
function normalizeFileUserText(u) {
  const raw = String(u || '').trim();
  if (!raw) return '';
  const inner = extractUserRequest(raw);
  if (inner !== null) return stripAttachSuffix(inner);
  const cleaned = stripCopilotContext(raw);
  if (!cleaned) return '';
  const inner2 = extractUserRequest(cleaned);
  if (inner2 !== null) return stripAttachSuffix(inner2);
  return stripAttachSuffix(cleaned);
}

/**
 * Locate the current Copilot chat's sessionId (the chat file name).
 * Main path (zero race): the current request takes a few seconds to reach disk, but the "previous turn's request" is already on disk —
 * claim the chat file by matching "file's last request (normalized) == previous request in the current transcript (prevPrompt)";
 * among multiple candidates (several chats open at once, mirrored chats), choose the one with the largest last-request timestamp = the most recently active chat.
 * Fallback: on the first turn (no prevPrompt) or when history was edited, poll until the current request is written to disk (exact text match + fresh ts).
 * @param {string} currentPrompt
 * @param {any[]} messages
 * @returns {Promise<string|null>}
 */
async function locateModelChatSessionId(currentPrompt, messages) {
  const q = String(currentPrompt || '').trim();
  const prevPrompt = prevLmUserText(messages);
  if (!q && !prevPrompt) return null;
  const FRESH_TURN_MS = 3 * 60 * 1000;
  const FRESH_EMPTY_MS = 60 * 1000;
  // Single scan: wide lookback (24h) + the 12 most recent files (current workspace first + mtime descending).
  // - hitPrev: file's last request (normalized) == previous turn's request (no ts gate, for compatibility with resuming old chats);
  // - hitCur: file's last request == current request and ts is fresh (fast path when the request has reached disk);
  // - empty chat file (only kind:0 metadata, no requests): a new chat is in this state while the first question is in progress
  //   (in practice, the request is only written to the file after the answer completes); record the newest one within the last 60 seconds as the first-turn candidate.
  const scanOnce = async () => {
    const now = Date.now();
    let bestId = null;
    let bestTs = 0;
    let newestEmptyId = null;
    let newestEmptyMtime = 0;
    try {
      const files = listChatSessionFiles(60 * 24).slice(0, 12);
      for (const f of files) {
        const p = await readChatSessionCached(f.file);
        if (!p || !p.sessionId) continue;
        if (!Array.isArray(p.turns) || !p.turns.length) {
          if ((now - f.mtimeMs) < FRESH_EMPTY_MS && f.mtimeMs > newestEmptyMtime) {
            newestEmptyMtime = f.mtimeMs;
            newestEmptyId = p.sessionId;
          }
          continue;
        }
        const last = p.turns[p.turns.length - 1];
        if (!last || !last.user) continue;
        const nu = normalizeFileUserText(last.user);
        const lastTs = (typeof last.ts === 'number' && last.ts > 0) ? last.ts : 0;
        const hitPrev = prevPrompt ? (nu === prevPrompt) : false;
        const hitCur = q ? (nu === q && (now - lastTs) < FRESH_TURN_MS) : false;
        if ((hitPrev || hitCur) && lastTs > bestTs) {
          bestTs = lastTs;
          bestId = p.sessionId;
        }
      }
    } catch (_) { /* Fall back to the hash key if locating fails */ }
    return { bestId, newestEmptyId };
  };
  if (prevPrompt) {
    // Not first turn: the previous turn must already be on disk, so usually one hit; still retry lightly twice to cover "resuming a chat idle for a long time"
    // (as soon as the current request reaches disk, hitCur matches).
    for (let i = 0; i < 3; i++) {
      if (i > 0) await sleep(i === 1 ? 600 : 1500);
      const { bestId } = await scanOnce();
      if (bestId) return bestId;
    }
    return null;
  }
  // First turn: do not poll waiting for the disk write (in practice the request is only written after the answer completes; waiting just wastes about 8 seconds
  // and slows down the first question in a new chat while making concurrent chats feel "serialized"). Try the hitCur fast path first,
  // then take "the newest empty chat file created within the last 60 seconds" = the current new chat (zero waiting).
  const { bestId, newestEmptyId } = await scanOnce();
  return bestId || newestEmptyId || null;
}

/**
 * Build a text response part (prefer the official class; fall back to a plain object for older versions).
 * @param {string} text
 * @returns {any}
 */
function makeTextPart(text) {
  try {
    if (vscode.LanguageModelTextPart) {
      return new vscode.LanguageModelTextPart(String(text));
    }
  } catch (_) { /* Fallback */ }
  return { type: 'text', value: String(text) };
}

/**
 * Convert a single message to plain conversation text (filter out harness noise such as system prompts/tools/environment).
 * @param {any} m
 * @returns {string}
 */
/**
 * Extract the body of Copilot memory injection blocks (userMemory/sessionMemory/repoMemory) —
 * these are useful memories unique to Copilot; strip only the XML wrappers and "empty" notices, and keep the rest as plain text.
 * @param {string} t
 * @returns {string}
 */
function extractMemoryBlocks(t) {
  const re = /<(userMemory|sessionMemory|repoMemory)>\s*([\s\S]*?)\s*<\/\1>/g;
  const parts = [];
  let m;
  while ((m = re.exec(t))) {
    let inner = m[2].trim();
    // Remove Copilot's explanatory preamble (such as "The following are your persistent user memory notes..."),
    // keeping only the actual memory body (starting at the first markdown heading)
    const lines = inner.split('\n');
    const headIdx = lines.findIndex((l) => /^\s*#{1,6}\s/.test(l));
    if (headIdx > 0) inner = lines.slice(headIdx).join('\n').trim();
    if (!inner) continue;
    if (/is empty\.|no [^.]+ notes have been created/i.test(inner)) continue; // Skip "empty" notices
    parts.push(inner);
  }
  return parts.join('\n\n');
}

/**
 * Strip prefixes of junk blocks injected by VS Code (context/reminderInstructions/environment, etc.),
 * keeping the real content after them (the user's request may be mixed into the tail of the same message).
 * @param {string} t
 * @returns {string}
 */
function stripJunkPrefix(t) {
  const markers = ['</reminderInstructions>', '</editorContext>', '</context>', '</environment_info>', '</workspace_info>', '</instructions>', '</skills>', '</agents>', '</user_info>', '</userMemory>', '</sessionMemory>', '</repoMemory>'];
  let idx = -1;
  for (const marker of markers) {
    const i = t.lastIndexOf(marker);
    if (i >= 0 && i + marker.length > idx) idx = i + marker.length;
  }
  if (idx > 0) {
    const rest = t.slice(idx).trim();
    // The trailing note itself is VS Code metadata (such as "This is the state of the context...") → discard it
    if (/^This is the state of the context/i.test(rest)) return '';
    if (rest) return rest;
  }
  return '';
}

/**
 * Parse an "attachment message" (VS Code delivers files dragged into the chat box as separate user messages,
 * with the whole message shaped like <attachment id="...">…file content…</attachment>) and extract the file path.
 * Path sources (in priority order):
 *  1) filepath comment in the body (three observed variants: <!-- filepath: p --> / // filepath: p / # filepath: p);
 *  2) filePath/path/uri attribute on the opening tag (file:// URI normalized to a local path);
 *  3) id attribute ("file:NAME" or "NAME", filename only — joined with the current workspace path; if not found, passed through as-is).
 * Note: do not use a pairing regex to strip "<attachment …>…</attachment>": file content may contain
 * literal <attachment> text (for example, when dragging in this extension's source), which would break pairing.
 * @param {string} t Entire message text
 * @returns {string[]}
 */
function stripAndExtractAttachments(t) {
  const s = String(t || '');
  const paths = [];
  const push = (p) => { if (p && !paths.includes(p)) paths.push(p); };
  // Path extraction: prefer the opening tag's filePath attribute (main observed format: <attachment id=... filePath="...">),
  // then the filepath comment in the body (<!-- --> / // / # variants), and finally the id attribute as a fallback (joined with the workspace).
  const attrRe = /<attachment\b[^>]*\bfilePath\s*=\s*"([^"]+)"/gi;
  let m;
  while ((m = attrRe.exec(s))) push(m[1].trim());
  if (!paths.length) {
    const attrRe2 = /<attachment\b[^>]*\b(?:path|uri)\s*=\s*"([^"]+)"/gi;
    while ((m = attrRe2.exec(s))) {
      let p = m[1].trim();
      if (/^file:\/\//i.test(p)) {
        try { p = decodeURIComponent(new URL(p).pathname); } catch (_) { /* Keep as-is */ }
        if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) p = p.slice(1);
      }
      push(p);
    }
  }
  if (!paths.length) {
    const cm = s.match(/<!--\s*filepath:\s*([^>\r\n]+?)\s*-->/i)
      || s.match(/(?:^|\n)\s*(?:\/\/|#)\s*filepath:\s*(.+?)(?:\r?\n|$)/i);
    if (cm) push(cm[1].trim());
  }
  if (!paths.length) {
    const im = s.match(/<attachment\b[^>]*\bid\s*=\s*"([^"]+)"/i);
    if (im) {
      let name = im[1].trim().replace(/^file:/i, '').replace(/^active editor:/i, '').trim();
      if (name && !/^[A-Za-z]:[\\/]/.test(name) && !/^[\\/]/.test(name)) {
        const ws = getWorkspaceDir();
        if (ws) name = path.join(ws, name);
      }
      push(name);
    }
  }
  // Container stripping: prefer <attachments>…</attachments> (the plural wrapper is VS Code-specific,
  // and the file content is very unlikely to contain </attachments>, so taking the last one is safe);
  // fall back to <attachment>…</attachment> (from the first opening tag to the last closing tag; literal
  // <attachment> text inside the content is in between and does not affect locating the start and end).
  let cleaned = s;
  const a1 = s.search(/<attachments\b/i);
  const z1 = s.lastIndexOf('</attachments>');
  if (a1 >= 0 && z1 > a1) {
    cleaned = s.slice(0, a1) + s.slice(z1 + '</attachments>'.length);
  } else {
    const a2 = s.search(/<attachment\b/i);
    const z2 = s.lastIndexOf('</attachment>');
    if (a2 >= 0 && z2 > a2) {
      cleaned = s.slice(0, a2) + s.slice(z2 + '</attachment>'.length);
    }
  }
  return { cleaned: cleaned.trim(), paths };
}

/**
 * Identity-key sanitization: strip the trailing [file references] section from "User: question",
 * so identity checks such as lastLmUserText/prevLmUserText/findLmUserIndex compare only the actual question text.
 * @param {string} t
 * @returns {string}
 */
function stripAttachSuffix(t) {
  const idx = String(t || '').indexOf('\n\n【文件引用】');
  return idx >= 0 ? t.slice(0, idx).trim() : t;
}

function lmMessageText(m) {
  const role = m && m.role;
  const isUser = role === 'user' || role === 1 || role === 'User';
  const isAssistant = role === 'assistant' || role === 2 || role === 'Assistant';
  if (!isUser && !isAssistant) return ''; // Ignore system(role=3)/tool and the like entirely (DSH has its own harness)
  let text = '';
  if (typeof m.content === 'string') {
    text = m.content;
  } else if (Array.isArray(m.content)) {
    text = m.content
      .map((p) => {
        if (!p) return '';
        if (typeof p === 'string') return p;
        if (typeof p.value === 'string') return p.value;
        if (typeof p.content === 'string') return p.content;
        if (typeof p.text === 'string') return p.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (!text.trim()) return '';
  if (isUser) {
    // Environment/workspace snapshot message: discard the whole message (DSH has live file access, so static snapshots are useless; the trailing note is also VS Code metadata)
    if (/^\s*<(environment_info|workspace_info)>/.test(text)) return '';
    // Handling file references: VS Code wraps files dragged into the chat box in <attachments>/<attachment> containers inside
    // a user message (both forms occur: a standalone message, or the same message as the <userRequest> question). Uniformly first strip
    // the attachment container, extract filePath paths, then run question parsing on the remaining text — pass only paths, never file contents.
    const noInstr0 = text.replace(/<instructions>[\s\S]*?<\/instructions>/gi, '').trim();
    const { cleaned: noAttach, paths: attachPaths } = stripAndExtractAttachments(noInstr0);
    const attachSuffix = attachPaths.length ? ('\n\n【文件引用】\n' + attachPaths.map((p) => '- ' + p).join('\n')) : '';
    if (!noAttach) {
      // The whole message is only attachments: output a reference block (without a "User:" prefix; the identity key skips it automatically,
      // and the reference block is serialized with the actual question message that follows and sent to DSH)
      return attachPaths.length ? ('【文件引用】\n' + attachPaths.map((p) => '- ' + p).join('\n')) : '';
    }
    text = noAttach; // All subsequent parsing works on text after attachment stripping; file contents are never passed through
    // Keep Copilot-specific memory (the body of userMemory/sessionMemory/repoMemory, with XML wrappers removed)
    const memText = extractMemoryBlocks(text);
    if (memText) {
      const rest = text.replace(/<(userMemory|sessionMemory|repoMemory)>\s*[\s\S]*?\s*<\/\1>/g, '').trim();
      if (rest) {
        const innerQ = extractUserRequest(rest);
        return '【Copilot 记忆】\n' + memText + '\n\n用户：' + (innerQ !== null ? innerQ : rest) + attachSuffix;
      }
      return '【Copilot 记忆】\n' + memText + attachSuffix;
    }
    // Prefer extracting the real question inside <userRequest> / <prompt> (VS Code wraps the question in <prompt>,
    // preceded by context such as instructions/AGENTS.md — keep only the question itself to avoid polluting the conversation and identity key)
    const inner = extractUserRequest(text);
    if (inner !== null) return '用户：' + inner + attachSuffix;
    // After stripping the Copilot instructions preamble and <instructions> blocks, continue if real content remains
    const cleaned = stripCopilotContext(text);
    if (cleaned !== text) {
      if (!cleaned) return ''; // Pure instructions/context → discard
      text = cleaned;
      const inner2 = extractUserRequest(text);
      if (inner2 !== null) return '用户：' + inner2 + attachSuffix;
    }
    // Junk block prefix: strip the prefix and keep the real tail content instead of discarding the whole message
    if (isJunkUserText(text)) {
      const stripped = stripJunkPrefix(text);
      if (stripped) return '用户：' + stripped + attachSuffix;
      return '';
    }
    return '用户：' + text + attachSuffix;
  }
  // Assistant message: strip the "⏳ Submitted to DeepSeek Harness…" placeholder prefix we sent last turn,
  // to avoid passing it back to DSH as conversation context (keep the actual answer content after it)
  {
    // New answers use an invisible marker; old sessions may still contain the visible ⏳ prefix from earlier versions, so clean that up too.
    text = text.split(DSH_ANSWER_MARKER).join('');
    const marker = LEGACY_DSH_ANSWER_MARKER;
    const mi = text.indexOf(marker);
    if (mi >= 0) {
      const nl = text.indexOf('\n\n', mi + marker.length);
      if (nl >= 0) {
        text = text.slice(nl + 2);
      } else {
        text = '';
      }
    }
  }
  // VS Code-injected blocks inside assistant messages (such as <system-reminder>): strip the prefix and keep only the answer body,
  // to avoid passing system prompts back to DSH as "already answered content"
  {
    const sm = text.match(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/i);
    if (sm) text = text.replace(sm[0], '');
  }
  if (!text.trim()) return '';
  return '助手：' + text;
}

/**
 * Provenance marker for DSH answers in the VS Code transcript.
 * Uses an invisible Unicode sequence so prompts such as "⏳ Submitted to DeepSeek Harness…" do not remain
 * at the start of the answer the user sees; it still lets the bridge identify which assistant messages were produced by DSH and set incremental-context boundaries.
 * Visible prefixes left by older versions are cleaned up for compatibility by LEGACY_DSH_ANSWER_MARKER.
 */
const DSH_ANSWER_MARKER = '\u200B\u2063\u200B';
const LEGACY_DSH_ANSWER_MARKER = '⏳ 已提交给 DeepSeek Harness';

/**
 * Extract the raw text of a single message (without any sanitization), used for provenance-marker detection.
 * @param {any} m
 * @returns {string}
 */
function lmRawText(m) {
  if (!m) return '';
  let text = '';
  if (typeof m.content === 'string') {
    text = m.content;
  } else if (Array.isArray(m.content)) {
    text = m.content
      .map((p) => {
        if (!p) return '';
        if (typeof p === 'string') return p;
        if (typeof p.value === 'string') return p.value;
        if (typeof p.content === 'string') return p.content;
        if (typeof p.text === 'string') return p.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return text;
}

// Image media types accepted by DSH session prompts (see dsh-attachment's ImageMediaType).
const DSH_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const DSH_IMAGE_MAX_BASE64_BYTES = 24 * 1024 * 1024;

function isLmImagePart(p) {
  if (!p || typeof p !== 'object') return false;
  const src = (p.value && typeof p.value === 'object') ? p.value : p;
  return typeof src.mimeType === 'string' && src.data != null;
}

function lmImageDataToBase64(data) {
  try {
    if (typeof data === 'string') return data; // Pass through implementations that are already base64
    if (Buffer.isBuffer(data)) return data.toString('base64');
    if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
    if (data instanceof ArrayBuffer) return Buffer.from(data).toString('base64');
    if (Array.isArray(data)) return Buffer.from(data).toString('base64');
  } catch (_) { /* Treat invalid binary data as no image */ }
  return '';
}

/**
 * Extract images that can be forwarded to DSH from a single Copilot model message.
 * Images in the VS Code model protocol are LanguageModelDataPart (mimeType + Uint8Array data);
 * this also accepts plain-object forms for tests and different VS Code versions.
 * @param {any} m
 * @returns {{mediaType:string, base64:string, name?:string}[]}
 */
function lmImagesFromMessage(m) {
  if (!m || !Array.isArray(m.content)) return [];
  const out = [];
  for (const p of m.content) {
    if (!isLmImagePart(p)) continue;
    const src = (p.value && typeof p.value === 'object') ? p.value : p;
    let mediaType = String(src.mimeType || '').toLowerCase();
    if (mediaType === 'image/jpg') mediaType = 'image/jpeg';
    if (!DSH_IMAGE_MEDIA_TYPES.has(mediaType)) continue;
    const base64 = lmImageDataToBase64(src.data);
    if (!base64 || base64.length > DSH_IMAGE_MAX_BASE64_BYTES) continue;
    const name = typeof src.name === 'string' && src.name
      ? src.name
      : (typeof src.fileName === 'string' && src.fileName ? src.fileName : undefined);
    out.push(name ? { mediaType, base64, name } : { mediaType, base64 });
  }
  return out;
}

/**
 * Collect images from the user messages in the "current turn" (scan back from the end until the previous assistant message).
 * Images from earlier turns are already in the DSH session and need not be resubmitted; this also provides image content hashes for the deduplication signature.
 * @param {any[]} messages
 * @returns {{mediaType:string, base64:string, name?:string}[]}
 */
function collectCurrentLmImages(messages) {
  const out = [];
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    const role = m && m.role;
    const isAssistant = role === 'assistant' || role === 2 || role === 'Assistant';
    if (isAssistant) break;
    const isUser = role === 'user' || role === 1 || role === 'User';
    if (!isUser) continue;
    out.unshift(...lmImagesFromMessage(m));
  }
  return out;
}

function lmImagesSignature(images) {
  if (!images || images.length === 0) return '';
  const h = crypto.createHash('sha1');
  for (const img of images) {
    h.update(img.mediaType || '');
    h.update(':');
    h.update(img.base64 || '');
    h.update('|');
  }
  return h.digest('hex').slice(0, 16);
}

function buildLmPromptContent(text, images) {
  const content = [{ type: 'text', text: String(text) }];
  for (const img of images || []) {
    const part = { type: 'image', mediaType: img.mediaType, data: img.base64 };
    if (img.name) part.name = img.name;
    content.push(part);
  }
  return content;
}

function isDshImageRejectedError(e) {
  const s = String((e && (e.message || e.code)) || e || '');
  return /session\/attachment-invalid|UNSUPPORTED_IMAGE_TYPE|image (?:type|.*not accepted)|attachment-invalid|mediaType/i.test(s);
}

function isMissingDshSessionError(e) {
  if (e && e.routeMissing) return false;
  const s = String((e && (e.message || e.code)) || e || '');
  return /session\/not-found|session\s+"[^"]+"\s+not found|session\s+not found|会话不存在|session\/archived|session\s+is archived/i.test(s);
}

/**
 * Determine whether a message is an answer produced by DSH itself (an assistant message carrying the ⏳ provenance marker).
 * @param {any} m
 * @returns {boolean}
 */
function isDshProducedAnswer(m) {
  const role = m && m.role;
  const isAssistant = role === 'assistant' || role === 2 || role === 'Assistant';
  if (!isAssistant) return false;
  const raw = lmRawText(m);
  return raw.indexOf(DSH_ANSWER_MARKER) >= 0 || raw.indexOf(LEGACY_DSH_ANSWER_MARKER) >= 0;
}

/**
 * Find the index (boundary) of the last message in messages that is "already known to DSH".
 * - Primary signal: the last assistant message carrying the ⏳ provenance marker (the answer DSH itself streamed), the most reliable signal;
 * - Secondary signal (fallback when there is no marker): the user request corresponding to lastUserText; the assistant message immediately after it is DSH's answer from the same turn;
 * return -1 if neither is found.
 * Everything after the boundary = Q&A with other models while switched away (the foreign segment) + the current request; this is the only increment DSH needs to receive.
 */
function findDshKnownBoundary(messages, lastUserText) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    if (isDshProducedAnswer(messages[i])) return i;
  }
  // Secondary signal (fallback when there is no ⏳ marker): scan from the end for every question whose text equals lastUserText,
  // taking the first one "immediately followed by an assistant message" — supports the case where the user asks the same text repeatedly
  // (the last occurrence has no answer yet and is skipped; the answer from the previous Q&A pair is used as the boundary).
  if (lastUserText) {
    for (let i = (messages || []).length - 1; i >= 0; i--) {
      const m = messages[i];
      const role = m && m.role;
      if (role !== 1 && role !== 'user' && role !== 'User') continue;
      const full = lmMessageText(m);
      if (!full.startsWith('用户：') || stripAttachSuffix(full.slice(3)) !== lastUserText) continue;
      for (let j = i + 1; j < (messages || []).length; j++) {
        const mm = messages[j];
        const r2 = mm && mm.role;
        const isUser = r2 === 'user' || r2 === 1 || r2 === 'User';
        const isAssistant = r2 === 'assistant' || r2 === 2 || r2 === 'Assistant';
        if (isAssistant) return j;
        if (isUser) break; // Answer was edited/lost → that Q&A pair is incomplete; keep looking for an earlier question with the same text
      }
    }
  }
  return -1;
}

/**
 * Serialize the message list VS Code passes to the model as plain conversation text.
 * @param {any[]} messages
 * @param {{markForeignAssistant?: boolean}} [opts] When markForeignAssistant=true, tag foreign assistant messages with a provenance marker
 * @returns {string}
 */
function serializeLmMessages(messages, opts) {
  const markForeign = !!(opts && opts.markForeignAssistant);
  const out = [];
  const emittedBlocks = new Set();
  for (const m of messages || []) {
    const s = lmMessageText(m);
    if (!s) continue;
    if (s.startsWith('【文件引用】')) {
      // Reference-block messages: deduplicate across messages — VS Code sends the same file once as the active file and again as an attachment
      if (emittedBlocks.has(s)) continue;
      emittedBlocks.add(s);
      out.push(s);
      continue;
    }
    if (markForeign && s.startsWith('助手：')) {
      out.push('【Copilot 其他模型回答】' + s);
    } else {
      out.push(s);
    }
  }
  return out.join('\n\n');
}

/**
 * Prompt text for DSH: for ordinary follow-up turns, send only the clean current request and do not stuff a "User:" prefix into the DSH session;
 * only when the increment/new session needs history or another model's answers, wrap it in an explicit "history context" block once.
 * This way the Q&A seen by both Copilot (context channel) and DSH (session display) is cleaner.
 * @param {any[]} messages
 * @param {{markForeignAssistant?: boolean}} [opts]
 * @returns {string}
 */
function buildDshTaskText(messages, opts) {
  const markForeign = !!(opts && opts.markForeignAssistant);
  const blocks = [];
  for (const m of messages || []) {
    const s = lmMessageText(m);
    if (!s) continue;
    if (s.startsWith('用户：')) blocks.push({ role: 'user', text: s.slice(3) });
    else if (s.startsWith('助手：')) blocks.push({ role: 'assistant', text: s.slice(3) });
    else blocks.push({ role: 'context', text: s });
  }
  if (blocks.length === 0) return '';
  let current = null;
  if (blocks[blocks.length - 1].role === 'user') current = blocks.pop();
  // Common follow-up turn: only the current user question → send as-is, removing all bridge labels.
  if (blocks.length === 0 && current) return current.text;
  // Only context blocks such as file references/memory, with no historical assistant answers: concatenate directly, without an extra wrapper heading.
  if (!blocks.some((b) => b.role === 'assistant')) {
    const plain = blocks.map((b) => b.text);
    if (current) plain.push(current.text);
    return plain.join('\n\n');
  }
  const parts = [];
  if (blocks.length > 0) {
    parts.push('【历史对话上下文】');
    for (const b of blocks) {
      if (b.role === 'assistant') {
        parts.push((markForeign ? '【其他模型回答】\n' : '') + b.text);
      } else if (b.role === 'user') {
        parts.push('用户：\n' + b.text);
      } else {
        parts.push(b.text);
      }
    }
  }
  if (current) {
    parts.push(parts.length > 0 ? '【当前提问】\n' + current.text : current.text);
  }
  return parts.join('\n\n');
}

/**
 * Recognize VS Code's synthetic UI helper requests (progress text/title generation, etc.), returning { kind, count, scenario, titleSeed } or null.
 * These requests are not user questions and should not be forwarded to DSH.
 * @param {any[]} messages
 * @returns {any|null}
 */
function detectSyntheticRequest(messages) {
  const q = lastLmUserText(messages);
  if (!q) return null;
  let m = q.match(/generate exactly (\d+) unique progress messages for the "([^"]+)" scenario/i);
  if (m) return { kind: 'progress', count: parseInt(m[1], 10) || 10, scenario: m[2] || 'task' };
  m = q.match(/write a brief title for the following request[:：]\s*([\s\S]*)/i);
  if (m) return { kind: 'title', titleSeed: (m[1] || '').trim() };
  if (/^Please generate/i.test(q) || /^Return only a JSON array/i.test(q)) {
    return { kind: 'generic' };
  }
  return null;
}

const SYNTHETIC_PROGRESS_TEXTS = {
  'edit code': ['正在读取文件…', '正在分析代码结构…', '正在生成修改方案…', '正在编辑文件…', '正在校验修改…', '正在应用更改…', '正在检查语法…', '正在运行测试…', '正在复查结果…', '即将完成…'],
  'generate code': ['正在理解需求…', '正在设计结构…', '正在生成代码…', '正在组织模块…', '正在补充细节…', '正在检查语法…', '正在优化逻辑…', '正在生成测试…', '正在复查结果…', '即将完成…']
};

/**
 * Replay/wait for the current turn's answer from the DSH session for this provider call (deduplication scenarios only):
 * when VS Code delivers the same question again, do not create a new session or resubmit the prompt; just stream the existing/in-progress answer
 * to this call again, ensuring both the "bare question" and "with context" calls receive an answer.
 */
/**
 * Extract the "assistant body text to write back to Copilot" from a DSH session event.
 *
 * Two protocol generations:
 *  - DSH 0.2.x (current): `assistant/message` — one assistant message per step, with the body in the `text` blocks of
 *    `data.message.content` (`reasoning` / `tool-call` blocks are not sent out);
 *  - DSH 0.1.x (old): `text-delta` increments in `assistant/chunk`; history only has a whole-block
 *    `block-end` (use the whole text here; see alreadyEmitted semantics).
 *
 * Note: starting with 0.2.x, DSH **no longer emits `assistant/chunk`**; recognizing only the old event leaves the Copilot side with
 * "task submitted, but no answer received" — the root cause of the production issue in versions before v0.8.48.
 * @param {any} event
 * @param {boolean} alreadyEmitted Whether body text has already been written back this turn (determines whether the whole block-end should be emitted)
 * @returns {{kind: 'message'|'delta', text: string} | null}
 */
function dshEventText(event, alreadyEmitted) {
  const e = event || {};
  const data = e.data || {};
  if (e.type === 'assistant/message') {
    const content = data.message && data.message.content;
    if (!Array.isArray(content)) return null;
    let text = '';
    for (const c of content) {
      if (c && c.type === 'text' && typeof c.text === 'string') text += c.text;
    }
    return text ? { kind: 'message', text } : null;
  }
  if (e.type === 'assistant/chunk' && data.chunk) {
    const c = data.chunk;
    if (c.type === 'block-end' && c.block && typeof c.block.text === 'string' && c.block.text.length > 0) {
      // Once increments have streamed through, do not resend the whole block (older-protocol history replay only has the whole block).
      return alreadyEmitted ? null : { kind: 'message', text: c.block.text };
    }
    if (c.type === 'text-delta' && typeof c.text === 'string' && c.text.length > 0) {
      return { kind: 'delta', text: c.text };
    }
  }
  return null;
}

/**
 * Consume a batch of DSH session events: write the assistant body back to Copilot, advance the cursor, and report whether the turn has ended.
 * Extracted as a pure function (depends only on progress.report) for easier unit testing; live polling and history replay share the same semantics.
 * @param {any[]} events
 * @param {{lastSeq?: number, started?: boolean, emitted?: boolean}} state
 * @param {{report: (part: any) => void}} progress
 * @returns {{lastSeq: number, started: boolean, emitted: boolean, ended: boolean, endReason: any}}
 */
function applyDshEvents(events, state, progress) {
  const st = {
    lastSeq: (state && state.lastSeq) || 0,
    started: !!(state && state.started),
    emitted: !!(state && state.emitted),
    ended: false,
    endReason: undefined
  };
  for (const item of events || []) {
    const e = item && item.event ? item.event : item;
    if (!e || typeof e.seq !== 'number' || e.seq <= st.lastSeq) continue;
    st.lastSeq = e.seq;
    if (e.type === 'turn/start') {
      st.started = true; // Defensive: stream as usual even if turn/start was missed
      continue;
    }
    if (e.type === 'turn/end') {
      st.started = true; // Defensive: finish normally even if turn/start was missed
      st.ended = true;
      st.endReason = e.data && e.data.reason;
      continue;
    }
    const piece = dshEventText(e, st.emitted);
    if (piece === null) continue;
    let text = piece.text;
    if (piece.kind === 'message') {
      // Trim outer whitespace from the whole message: DSH multi-step answers/trailing newlines should not enter the Copilot answer as blank lines or trailing whitespace.
      text = text.trim();
      if (!text) continue;
    }
    st.started = true;
    // Insert a blank line between multiple assistant messages in the same turn so their text does not run together.
    const sep = piece.kind === 'message' && st.emitted ? '\n\n' : '';
    progress.report(makeTextPart(sep + text));
    st.emitted = true;
  }
  return st;
}

async function replayDshAnswer(base, sid, timeoutMs, progress, token) {
  const deadline = Date.now() + timeoutMs;
  let lastSeq = 0;
  let started = false;
  let emitted = false;
  try {
    const pre = await fetchSessionHistory(base, sid);
    const events = (pre && Array.isArray(pre.events)) ? pre.events : [];
    for (const item of events) {
      const e = item && item.event ? item.event : item;
      if (e && typeof e.seq === 'number' && e.type === 'turn/start') lastSeq = e.seq > 0 ? e.seq - 1 : 0;
    }
  } catch (_) { /* If the start cannot be determined, start from 0 */ }
  while (Date.now() < deadline) {
    if (token.isCancellationRequested) return;
    let hist;
    try {
      hist = await fetchSessionHistory(base, sid);
    } catch (_) { return; }
    const events = (hist && Array.isArray(hist.events)) ? hist.events : [];
    const res = applyDshEvents(events, { lastSeq, started, emitted }, progress);
    lastSeq = res.lastSeq;
    started = res.started;
    emitted = res.emitted;
    if (res.ended) {
      const reason = res.endReason;
      if (reason && reason.kind !== 'completed') {
        const errDesc = reason.error ? (reason.error.code + ': ' + reason.error.message) : reason.kind;
        progress.report(makeTextPart('\n\n> ⚠️ DSH 任务未正常完成（' + errDesc + '）。可到 DSH 面板查看。'));
      } else if (!res.emitted) {
        // A silent empty answer was the nastiest failure mode in the previous version (the event channel changed but gave no clue why); explicitly notify here.
        progress.report(makeTextPart('> ⚠️ DSH 本轮没有产生可回写的正文（可能只执行了工具调用）。可到 DSH 面板查看完整执行过程。'));
      }
      return;
    }
    await sleep(1000);
  }
}

/**
 * Request handler for the dsh language model provider.
 * @param {any[]} messages
 * @param {any} progress Progress<LanguageModelResponsePart>
 * @param {any} token CancellationToken
 * @returns {Promise<void>}
 */
async function handleDshModelRequest(model, messages, options, progress, token) {
  const base = await apiBase();
  // Resolve model selection: dsh-deepseek-* maps to fixed official DeepSeek models; dsh entries follow VS Code configuration
  const fixed = resolveDshModelSelection((model && model.id) || 'dsh');
  const provider = fixed ? fixed.provider : cfg().get('dshPanel.chatProvider', '');
  const chatModel = fixed ? fixed.model : cfg().get('dshPanel.chatModel', '');
  // Reasoning effort: the VS Code UI selection (options.modelConfiguration.reasoningEffort) takes priority,
  // then the dshPanel.dshReasoningEffort configuration as fallback, and finally DSH's default.
  // Mapping: none/off → off; low/high/max pass through (values empirically supported by DSH); ignore the rest.
  const DSH_EFFORTS = ['off', 'low', 'high', 'max'];
  const EFFORT_MAP = { none: 'off', off: 'off', low: 'low', high: 'high', max: 'max' };
  const uiEffort = String((options && (options.modelConfiguration || {}).reasoningEffort) || (options && (options.configuration || {}).reasoningEffort) || '');
  let effort = uiEffort || String(cfg().get('dshPanel.dshReasoningEffort', '') || '');
  if (EFFORT_MAP[effort]) effort = EFFORT_MAP[effort];
  if (effort && !DSH_EFFORTS.includes(effort)) effort = ''; // Invalid reasoning effort → follow the DSH default
  const selectionKey = provider && chatModel ? (provider + '/' + chatModel + (effort ? '/' + effort : '')) : '';
  // Images for the current turn: DSH models support visual input (images are forwarded as image parts in the DSH prompt).
  // Image-only questions have no visible text; use placeholder text to preserve session mapping and deduplication semantics.
  const currentImages = collectCurrentLmImages(messages);
  const currentPrompt = lastLmUserText(messages) || (currentImages.length ? '[图片]' : '');
  // Locate the current chat's sessionId (chat file name) in parallel in advance: persisting to disk has a race of a few seconds,
  // starting polling early can hide the wait behind the DSH readiness check without slowing down the first answer.
  const sessionIdPromise = currentPrompt ? locateModelChatSessionId(currentPrompt, messages) : Promise.resolve(null);
  try {
    // Synthetic requests (VS Code UI helpers): answer locally and immediately; do not forward to DSH or create a DSH session
    const synthetic = detectSyntheticRequest(messages);
    if (synthetic) {
      if (synthetic.kind === 'progress') {
        const texts = SYNTHETIC_PROGRESS_TEXTS[synthetic.scenario]
          || Array.from({ length: Math.min(synthetic.count, 10) }, (_, i) => '正在处理（' + (i + 1) + '/' + Math.min(synthetic.count, 10) + '）…');
        progress.report(makeTextPart(JSON.stringify(texts.slice(0, Math.min(synthetic.count, 10)))));
      } else if (synthetic.kind === 'title') {
        const title = (synthetic.titleSeed || 'DeepSeek Harness 对话').slice(0, 40);
        progress.report(makeTextPart(title));
      } else {
        progress.report(makeTextPart('[]'));
      }
      return;
    }
    const installed = await ensureDshInstalled();
    if (!installed) {
      progress.report(makeTextPart('❌ 未检测到 DeepSeek Harness (dsh)。请安装 npm install -g @deepseek-ai/dsh，或打开 DSH 面板触发自动安装。'));
      return;
    }
    const running = await ensureRunningOnce();
    if (!running) {
      progress.report(makeTextPart('❌ 无法连接 DSH 服务（' + getUrl() + '）。请打开 DSH 面板确认其已启动。'));
      return;
    }
    // Mapping-drift self-check (once per extension session, once DSH is confirmed reachable): after a model is renamed, it no longer silently falls back.
    checkDshModelDrift().catch(() => {});

    const fullConvText = serializeLmMessages(messages);
    const fullTaskText = buildDshTaskText(messages, {
      markForeignAssistant: cfg().get('dshPanel.markForeignAssistant', true)
    });

    // Debug capture: persist the message structure VS Code passes to the model verbatim (for diagnosing serialization issues)
    if (cfg().get('dshPanel.debugModelMessages', false)) {
      try {
        const debugDir = path.join(getWorkspaceDir(), '.dsh-debug');
        fs.mkdirSync(debugDir, { recursive: true });
        const dump = {
          ts: Date.now(),
          model: {
            id: model && model.id,
            vendor: model && model.vendor,
            family: model && model.family,
            version: model && model.version,
            name: model && model.name,
            modelKeys: model ? Object.keys(model) : []
          },
          options: {
            allKeys: options ? Object.keys(options) : [],
            shallow: (() => {
              const o = {};
              if (!options) return o;
              for (const k of Object.keys(options)) {
                try {
                  const v = options[k];
                  if (v === null || v === undefined) { o[k] = String(v); continue; }
                  if (typeof v === 'object') {
                    if (Array.isArray(v)) { o[k] = 'array[' + v.length + ']'; continue; }
                    o[k] = { keys: Object.keys(v), json: JSON.stringify(v).slice(0, 600) };
                  } else {
                    o[k] = String(v).slice(0, 300);
                  }
                } catch (e) { o[k] = '<unserializable>'; }
              }
              return o;
            })()
          },
          messages: (messages || []).map((m) => ({
            role: m.role,
            name: m.name,
            parts: Array.isArray(m.content)
              ? m.content.map((p) => {
                  if (p == null) return null;
                  const o = (typeof p === 'object' && p !== null) ? p : null;
                  return {
                    ctor: (o && o.constructor && o.constructor.name) || typeof p,
                    keys: o ? Object.keys(o) : [],
                    value: o && typeof o.value === 'string' ? o.value : undefined,
                    content: o && typeof o.content === 'string' ? o.content : undefined,
                    text: o && typeof o.text === 'string' ? o.text : undefined
                  };
                })
              : (typeof m.content === 'string' ? m.content : null)
          })),
          convText: fullConvText
        };
        fs.writeFileSync(path.join(debugDir, 'lm-messages-' + Date.now() + '.json'), JSON.stringify(dump, null, 2), 'utf8');
      } catch (e) {
        console.warn('[DeepSeek Harness] 写模型消息调试文件失败：', e && e.message);
      }
    }

    // Chat identity → DSH session mapping: key directly by the Copilot chat file name (sessionId) —
    // each chat is unique and stable, one chat corresponds to one DSH session; only when the request has still not reached disk for a long time (very rare)
    // fall back to the first-question hash (only for deduplicating a second delivery of the same question; transcript verification prevents collisions).
    const workspacePath = getWorkspaceDir();
    const map = Object.assign({}, gContext.globalState.get(DSH_MODEL_MAP_KEY) || {});
    const diskId = await sessionIdPromise;
    const chatKey = diskId
      ? ('m-' + String(diskId))
      : ('m-' + crypto.createHash('sha1').update(firstLmQuestionText(messages) || currentPrompt || 'first').digest('hex').slice(0, 16));
    const FRESH_MS = 15 * 60 * 1000;
    const entryFresh = (e, ms) => e && typeof e.lastUsedAt === 'number' && (Date.now() - e.lastUsedAt) < (ms || FRESH_MS);
    let entry = map[chatKey];
    // Direct-hit verification (to prevent cross-talk): the same chat's transcript must still contain the "previously sent question";
    // if it cannot be found, the key collided (another chat/old chat) → treat as no entry (create a new one rather than cross-talk).
    // On the first turn (no previous question), transcript verification is impossible, so only "same question + active within 60 seconds" can identify
    // a second delivery of the same question (VS Code's bare-question and with-context calls are only seconds apart);
    // beyond 60 seconds, treat it as a different chat colliding on the same question → create a new session.
    if (entry && entry.dshSessionId && entry.workspacePath === workspacePath) {
      const prevPrompt = prevLmUserText(messages);
      const isSameChat = prevPrompt
        ? findLmUserIndex(messages, entry.lastUserText) >= 0
        : (entry.lastUserText === currentPrompt && entryFresh(entry, 60 * 1000));
      if (!isSameChat) entry = null;
    }
    // Fallback recovery: for the rare case where "request took a long time to reach disk → the previous turn used the hash key, while this turn got the sessionId key",
    // recover the entry belonging to the same chat from the mapping table (a safety net under direct sessionId mapping).
    if (!entry || !entry.dshSessionId || entry.workspacePath !== workspacePath) {
      const prevPrompt = prevLmUserText(messages);
      if (prevPrompt) {
        // Non-first-turn transcript recovery: among all entries in the same workspace active within 15 minutes, find candidates whose "recorded previous question still appears in
        // the current transcript"; prefer the one appearing at the latest position (closest to the current question → most likely the same conversation).
        // Note: do not anchor to prevPrompt: after switching to another model, the immediately preceding question was answered by that other model,
        // whereas the entry records the last DSH question; the two are not necessarily the same (the root cause of the broken link when switching back a second time).
        let best = null;
        let bestIdx = -1;
        for (const k of Object.keys(map)) {
          const e = map[k];
          if (!e || !e.dshSessionId || e.workspacePath !== workspacePath || !entryFresh(e)) continue;
          const idx = findLmUserIndex(messages, e.lastUserText);
          if (idx >= 0 && idx > bestIdx) { best = e; bestIdx = idx; }
        }
        if (best) {
          entry = best;
          map[chatKey] = best; // Register under the current key so subsequent lookups stay consistent
        }
      } else {
        // First turn: only allow same-question merging within 60 seconds (VS Code's bare-question and with-context calls are several seconds apart)
        for (const k of Object.keys(map)) {
          const e = map[k];
          if (e && e.dshSessionId && e.workspacePath === workspacePath
            && e.lastUserText === currentPrompt && entryFresh(e, 60 * 1000)) {
            entry = e;
            map[chatKey] = e;
            break;
          }
        }
      }
    }
    // Attachment signature of the current question (last user message): a reference change means new files were added,
    // so this is not a "repeat delivery of the same question"; it must be allowed to send (otherwise newly dragged files could never be sent).
    // Use only the last user message — the serialized history may differ between the bare-question and with-context deliveries;
    // concatenating the whole conversation would break deduplication (a lesson from earlier v0.8.30).
    let currentAttachSig = currentImages.length ? ('|images:' + lmImagesSignature(currentImages)) : '';
    for (let i = (messages || []).length - 1; i >= 0; i--) {
      const mm = messages[i];
      const r2 = mm && mm.role;
      if (r2 !== 1 && r2 !== 'user' && r2 !== 'User') continue;
      const s = lmMessageText(mm);
      if (s) {
        const ai = s.indexOf('【文件引用】');
        if (ai >= 0) currentAttachSig = s.slice(ai);
        break;
      }
    }
    // Deduplication: VS Code delivers the same question twice ("bare question" + "instructions+<prompt> question");
    // after normalization currentPrompt is identical and attachment signatures match; if that session already has an in-progress/completed same-question
    // turn (within 20 seconds), replay the answer directly to avoid DSH showing two sessions or submitting the same question twice.
    if (entry && entry.dshSessionId && entry.workspacePath === workspacePath
      && entry.lastUserText === currentPrompt
      && (entry.lastAttachSig || '') === currentAttachSig
      && (entry.pending || entry.completed)
      && entryFresh(entry, 20 * 1000)) {
      progress.report(makeTextPart(DSH_ANSWER_MARKER));
      await replayDshAnswer(base, entry.dshSessionId, Number(cfg().get('dshPanel.chatTimeoutMs', 900000)) || 900000, progress, token);
      return;
    }
    let sid = null;
    let taskText = fullTaskText;
    let isNewSession = false;
    if (entry && entry.dshSessionId && entry.workspacePath === workspacePath) {
      sid = entry.dshSessionId;
      // Increment (Option A): locate the boundary at the last "already known to DSH" message and send only what follows —
      // turns DSH answered itself are replayed by the DSH session and not sent back (saves tokens);
      // Q&A from other models while switched away (the foreign segment) + the current question are the only information DSH is missing; resend them with provenance tags.
      const boundary = findDshKnownBoundary(messages, entry.lastUserText);
      if (boundary >= 0) {
        const delta = buildDshTaskText((messages || []).slice(boundary + 1), { markForeignAssistant: cfg().get('dshPanel.markForeignAssistant', true) });
        if (delta.trim()) taskText = delta;
      } else {
        // Fallback: provenance marker not found (history was edited, etc.) → degrade to the increment "after the last sent question"
        const idx = findLmUserIndex(messages, entry.lastUserText);
        if (idx >= 0) {
          const delta = buildDshTaskText((messages || []).slice(idx + 1), { markForeignAssistant: cfg().get('dshPanel.markForeignAssistant', true) });
          if (delta.trim()) taskText = delta;
        }
      }
      // Model/effort switch: when different from the last selection, call selectModel again (the same chat keeps the same DSH session)
      if (selectionKey && entry.selection !== selectionKey) {
        try {
          await selectModelForSession(base, sid, provider, chatModel, effort);
          entry.selection = selectionKey;
        } catch (e) {
          // If the session no longer exists, let the subsequent session.prompt go through the unified recovery flow; do not fail early here.
          if (!isMissingDshSessionError(e)) throw e;
        }
      }
      // If the last question cannot be found (message edited, etc.), use the full history (redundant but correct)
    } else {
      const createPayload = { cwd: workspacePath };
      const preset = cfg().get('dshPanel.chatAgentPreset', '');
      if (preset) createPayload.agentPreset = preset;
      const created = await dshRpc(base, 'session.create', createPayload, 20000);
      sid = created.sessionId;
      isNewSession = true;
      entry = { dshSessionId: sid, workspacePath, lastUserText: '', selection: '', pending: false, completed: false, lastUsedAt: Date.now() };
      map[chatKey] = entry;
      if (selectionKey) {
        await selectModelForSession(base, sid, provider, chatModel, effort);
        entry.selection = selectionKey;
      }
    }
    entry.lastUserText = currentPrompt;
    entry.lastAttachSig = currentAttachSig;
    entry.pending = true;
    entry.completed = false;
    entry.lastUsedAt = Date.now();
    await gContext.globalState.update(DSH_MODEL_MAP_KEY, map);
    if (!taskText.trim()) taskText = currentPrompt || '[图片]';
    // Get the event cursor first (must be before submitting the task, to avoid consuming turn/start as well and breaking streaming detection)
    const timeoutMs = Number(cfg().get('dshPanel.chatTimeoutMs', 900000)) || 900000;
    const deadline = Date.now() + timeoutMs;
    let lastSeq = 0;
    let started = false;
    let emitted = false;
    try {
      const pre = await fetchSessionHistory(base, sid);
      const preEvents = (pre && Array.isArray(pre.events)) ? pre.events : [];
      for (const item of preEvents) {
        const e = item && item.event ? item.event : item;
        if (e && typeof e.seq === 'number' && e.seq > lastSeq) lastSeq = e.seq;
      }
    } catch (_) { /* If the cursor cannot be read, start from 0 */ }

    let promptContent = buildLmPromptContent(taskText, currentImages);
    const submitPrompt = async (content) => {
      await dshRpc(base, 'session.prompt', {
        requestId: 'vscode-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex'),
        sessionId: sid,
        mode: 'queue',
        content
      }, 30000);
    };
    try {
      try {
        await submitPrompt(promptContent);
      } catch (imageErr) {
        if (currentImages.length > 0 && isDshImageRejectedError(imageErr)) {
          console.warn('[DeepSeek Harness] DSH 拒绝图片输入，回退为纯文本发送：', imageErr && imageErr.message);
          progress.report(makeTextPart('⚠️ 当前 DSH 未能接收图片输入，已按纯文本发送。\n\n'));
          promptContent = buildLmPromptContent(taskText + '\n\n[图片未能转发：' + (imageErr && imageErr.message ? imageErr.message : 'unsupported image') + ']', []);
          await submitPrompt(promptContent);
        } else {
          throw imageErr;
        }
      }
    } catch (promptErr) {
      if (isMissingDshSessionError(promptErr) && !isNewSession) {
        console.warn('[DeepSeek Harness] DSH 会话已不可用，自动新建并回放上下文：', promptErr && promptErr.message);
        const createPayload = { cwd: workspacePath };
        const preset = cfg().get('dshPanel.chatAgentPreset', '');
        if (preset) createPayload.agentPreset = preset;
        const created = await dshRpc(base, 'session.create', createPayload, 20000);
        const newSid = created && created.sessionId;
        if (!newSid) throw promptErr;
        sid = newSid;
        isNewSession = true;
        lastSeq = 0;
        started = false;
        emitted = false;
        entry.dshSessionId = newSid;
        entry.selection = '';
        entry.lastUserText = currentPrompt;
        entry.lastAttachSig = currentAttachSig;
        entry.pending = true;
        entry.completed = false;
        entry.lastUsedAt = Date.now();
        if (selectionKey) {
          try {
            await selectModelForSession(base, newSid, provider, chatModel, effort);
            entry.selection = selectionKey;
          } catch (_) { /* Model selection failure does not block session recovery; run with DSH's default model */ }
        }
        try { await gContext.globalState.update(DSH_MODEL_MAP_KEY, map); } catch (_) {}
        taskText = fullTaskText || taskText;
        promptContent = buildLmPromptContent(taskText, currentImages);
        await submitPrompt(promptContent);
        progress.report(makeTextPart('⚠️ 原 DSH 会话已不可用，已自动创建新会话并回放本次上下文。\n\n'));
      } else {
        throw promptErr;
      }
    }
    // No longer write "⏳ Submitted to DeepSeek Harness…" into the user-visible answer; retain provenance detection with an invisible marker.
    progress.report(makeTextPart(DSH_ANSWER_MARKER));
    console.log('[DeepSeek Harness] DSH model request submitted，session=' + sid);

    while (Date.now() < deadline) {
      if (token.isCancellationRequested) {
        entry.pending = false;
        try { await gContext.globalState.update(DSH_MODEL_MAP_KEY, map); } catch (_) {}
        progress.report(makeTextPart('\n\n> ⏹ 已停止等待。任务仍在 DSH 中运行，可到 DSH 面板查看。'));
        return;
      }
      let hist;
      try {
        hist = await fetchSessionHistory(base, sid);
      } catch (e) {
        entry.pending = false;
        try { await gContext.globalState.update(DSH_MODEL_MAP_KEY, map); } catch (_) {}
        progress.report(makeTextPart('\n\n> ⚠️ Failed to read DSH task status: ' + e.message + ' (The task may still be running; you can check it in the DSH panel.) '));
        return;
      }
      const events = (hist && Array.isArray(hist.events)) ? hist.events : [];
      const res = applyDshEvents(events, { lastSeq, started, emitted }, progress);
      lastSeq = res.lastSeq;
      started = res.started;
      emitted = res.emitted;
      if (res.ended) {
        const reason = res.endReason;
        if (reason && reason.kind !== 'completed') {
          const errDesc = reason.error ? (reason.error.code + ': ' + reason.error.message) : reason.kind;
          progress.report(makeTextPart('\n\n> ⚠️ DSH 任务未正常完成（' + errDesc + '）。可到 DSH 面板查看。'));
        } else if (!res.emitted) {
          // A silent empty answer was the nastiest failure mode in the previous version (the event channel changed but gave no clue why); explicitly notify here.
          progress.report(makeTextPart('> ⚠️ DSH 本轮没有产生可回写的正文（可能只执行了工具调用）。可到 DSH 面板查看完整执行过程。'));
        }
        console.log('[DeepSeek Harness] dsh 模型请求完成');
        entry.pending = false;
        entry.completed = true;
        try { await gContext.globalState.update(DSH_MODEL_MAP_KEY, map); } catch (_) {}
        return;
      }
      await sleep(1000);
    }
    entry.pending = false;
    try { await gContext.globalState.update(DSH_MODEL_MAP_KEY, map); } catch (_) {}
    progress.report(makeTextPart('\n\n> ⏱ 超过等待上限（' + Math.round(timeoutMs / 60000) + ' 分钟）仍未完成。任务仍在 DSH 面板运行。'));
  } catch (e) {
    progress.report(makeTextPart('❌ DSH 模型执行出错：' + (e && e.message ? e.message : String(e))));
  }
}

/**
 * Parse a DSH model entry → fixed official DeepSeek selection; the 'dsh' entry returns null (follows VS Code configuration).
 *
 * Aligned with DeepSeek's currently available models (2026-09-10 API change; only active entries remain in the model picker):
 *  - `deepseek-flash` = DeepSeek-V4.1-Flash (natively multimodal), replacing the old `deepseek-v4-flash`;
 *  - Old names `deepseek-v4-flash` / `deepseek-v4-flash-vision-exp` are only kept as compatibility routes by the official API
 *    (requests are handled by V4.1-Flash and billed at Flash rates); these two model ids **do not exist** on the DSH side,
 *    so their entries have been removed from the picker; these historical ids are still resolved here for compatibility with older chats or configuration entries that still use them;
 *  - `deepseek-v4-pro` = DeepSeek-V4-Pro-0813, still available.
 * Mapped values must be model ids actually registered in DSH's `llm-deepseek` configuration — DSH's
 * `session.selectModel` validates with `llm.listModels`; an unavailable model reports
 * `session/model-unavailable` and falls back to the DSH default model (see {@link checkDshModelDrift}).
 * @param {string} modelId
 * @returns {{provider: string, model: string} | null}
 */
function resolveDshModelSelection(modelId) {
  if (modelId === 'dsh-deepseek-v4-pro') return { provider: 'deepseek-official', model: 'deepseek-v4-pro' };
  if (modelId === 'dsh-deepseek-flash') return { provider: 'deepseek-official', model: 'deepseek-flash' };
  // Legacy entry ids (used by versions 0.8.47 and earlier): they may still be present in old sessions/settings and continue to point to the same model.
  if (modelId === 'dsh-deepseek-v4-flash') return { provider: 'deepseek-official', model: 'deepseek-flash' };
  if (modelId === 'dsh-deepseek-v4-flash-vision-exp') return { provider: 'deepseek-official', model: 'deepseek-flash' };
  return null;
}

/**
 * Pure function: compare the "entry → DSH model" mapping against the groups in the DSH model catalog,
 * returning mappings that are not registered. Extracted for easy unit testing (does not depend on a real DSH instance).
 * @param {Array<{id: string, models: Array<{id: string}>}>} groups
 * @param {Array<{id: string}>} defs
 * @returns {Array<{entryId: string, provider: string, model: string}>}
 */
function findMissingDshModels(groups, defs) {
  const list = Array.isArray(groups) ? groups : [];
  const missing = [];
  for (const def of defs) {
    const sel = resolveDshModelSelection(def.id);
    if (sel === null) continue; // The 'dsh' entry follows DSH settings and does not pin a model
    const group = list.find((g) => g && g.id === sel.provider);
    const hit = group && Array.isArray(group.models) && group.models.some((m) => m && m.id === sel.model);
    if (!hit) missing.push({ entryId: def.id, provider: sel.provider, model: sel.model });
  }
  return missing;
}

/** Newer DSH provides the catalog through models; fall back only when the new route is not found, without masking authentication/service errors. */
async function fetchDshModelCatalog(base) {
  const payload = { args: {} };
  let catalog;
  try {
    catalog = await dshRpc(base, 'models/catalog', payload, 15000);
  } catch (error) {
    if (!error?.routeMissing) throw error;
    catalog = await dshRpc(base, 'session/modelCatalog', payload, 15000);
  }
  if (!Array.isArray(catalog?.groups) || catalog.groups.some((group) => (
    !group || typeof group.id !== 'string' || !Array.isArray(group.models) ||
    group.models.some((model) => !model || typeof model.id !== 'string')
  ))) {
    throw new Error('DSH 模型目录格式无效');
  }
  return catalog;
}

/**
 * Verify that the "VS Code entry → DSH model id" mapping actually exists in DSH (at most once per extension session).
 *
 * Why this is needed: when DSH's `session.selectModel` validation fails, the extension **silently** falls back to the DSH default model,
 * so users only see the option in the picker and do not know another model is actually running (this is how a model rename broke things).
 * Here, once DSH is reachable, read the model catalog once (the same data source as the DSH Web model picker)
 * and clearly warn on mismatches, avoiding another silent fallback.
 * @returns {Promise<void>}
 */
async function checkDshModelDrift() {
  if (dshModelDriftChecked) return;
  try {
    if (!(await checkUrl(getUrl()))) return; // DSH is not running: do not set the flag this time; check again on the next question
    const base = await apiBase();
    const catalog = await fetchDshModelCatalog(base);
    dshModelDriftChecked = true; // Set the flag only after reaching a definite conclusion
    const groups = catalog.groups;
    const missing = findMissingDshModels(groups, DSH_MODEL_DEFS);
    if (missing.length === 0) return;
    const registered = groups
      .filter((g) => g && g.id === 'deepseek-official')
      .flatMap((g) => (g.models || []).map((m) => m.id));
    const text = 'DSH 模型条目与 DSH 在册模型不一致：'
      + missing.map((m) => m.entryId + ' → ' + m.provider + '/' + m.model).join('；')
      + '。DSH 当前在册：' + (registered.length ? registered.join(', ') : '（未配置 deepseek-official）')
      + '。选中这些条目会静默回落 DSH 默认模型，请升级扩展或在 dshPanel.chatModel 里手动指定。';
    console.warn('[DeepSeek Harness] ' + text);
    vscode.window.showWarningMessage(text);
  } catch (e) {
    // Older dsh has no model catalog, or authentication is unavailable: do not interrupt the conversation (the mapping still works under the existing convention).
    dshModelDriftChecked = true;
  }
}

/**
 * Select a model for the DSH session (with optional reasoning effort); on failure, silently fall back to the DSH default.
 * @param {string} base
 * @param {string} sid
 * @param {string} provider
 * @param {string} chatModel
 * @param {string} effort
 * @returns {Promise<boolean>}
 */
async function selectModelForSession(base, sid, provider, chatModel, effort) {
  const payload = { sessionId: sid, provider, model: chatModel };
  if (effort) payload.reasoningEffort = effort;
  try {
    await dshRpc(base, 'session.selectModel', payload, 20000);
    return true;
  } catch (_) {
    return false; // If selection fails, use the DSH default model/effort
  }
}

/**
 * DSH entry definitions in the VS Code model picker — list only DeepSeek's **active** models (retired models no longer appear,
 * otherwise users could pick an entry DSH does not recognize at all and be silently fallen back).
 *
 * Cost basis: DeepSeek's official Models & Pricing (**peak pricing** after the 2026-09 price update, per 1M tokens;
 * half price during off-peak hours). Field names align with vizards' toModelCostInfo.
 */
const DSH_MODEL_DEFS = [
  { id: 'dsh', name: 'DSH (DeepSeek Harness)', detail: '默认：跟随 DSH 设置模型 · 档位可配',
    imageInput: true,
    cost: { inputCost: '$0.3', outputCost: '$1.2', cacheCost: '$0.006' } },
  { id: 'dsh-deepseek-flash', name: 'DeepSeek-V4.1-Flash (DSH)',
    detail: 'DSH 模型 id：deepseek-flash · 原生多模态（桥接转发当前轮图片）· 档位 off/low/high/max',
    imageInput: true,
    cost: { inputCost: '$0.3', outputCost: '$1.2', cacheCost: '$0.006' } },
  { id: 'dsh-deepseek-v4-pro', name: 'DeepSeek-V4-Pro (DSH)',
    detail: 'DSH 模型 id：deepseek-v4-pro（V4-Pro-0813）· 档位 off/low/high/max',
    imageInput: false,
    cost: { inputCost: '$1.32', outputCost: '$3.96', cacheCost: '$0.044' } }
];

/**
 * Register the dsh language model provider (VS Code 1.94+, vscode.lm).
 * @param {import('vscode').ExtensionContext} context
 */
function registerDshModelProvider(context) {
  if (!vscode.lm || typeof vscode.lm.registerLanguageModelChatProvider !== 'function') {
    console.warn('[DeepSeek Harness] vscode.lm 不可用，跳过 dsh 语言模型提供方注册');
    return;
  }
  if (!cfg().get('dshPanel.enableDshModel', true)) return;
  try {
    // Key point (borrowed from vizards.deepseek-v4-for-copilot): provide onDidChangeLanguageModelChatInformation
    // event and fire it once after registration — VS Code caches model information; if no change event is fired,
    // the cache may contain old data without configurationSchema, so the "reasoning effort" UI does not render.
    const dshModelEmitter = new vscode.EventEmitter();
    // Aligned with vizards.deepseek-v4-for-copilot: VS Code core renders the "reasoning effort" configuration pill based on
    // top-level fields of languageModelChatInformation returned by the provider. For cost, use a valid currency string
    // (to avoid invalid values such as '—'), and the reasoningEffort property has group:'navigation'.
    const dshModelDefs = DSH_MODEL_DEFS;
    const dshReasoningEffortSchema = {
      type: 'string',
      title: 'Reasoning Mode',
      default: 'high',
      enum: ['none', 'low', 'high', 'max'],
      enumItemLabels: ['Сlosure（off）', 'Low', 'High', 'Highest'],
      enumDescriptions: [
        'Disable inference (corresponds to the "off" setting for DSH) ',
        'Low-grade reasoning ',
        'High-Level Reasoning (DSH default setting) ',
        'Top-Tier Mystery '
      ],
      group: 'navigation'
    };
    const provider = {
      onDidChangeLanguageModelChatInformation: dshModelEmitter.event,
      provideLanguageModelChatInformation(_options, _token) {
        const info = dshModelDefs.map((m) => ({
          id: m.id,
          name: m.name,
          family: 'dsh',
          version: '0.8.9',
          detail: m.detail,
          tooltip: 'DeepSeek Harness：Analyze tasks and execute tools within the workspace before providing an answer; model and reasoning settings are configurable.',
          // Context/output limits match the actual model configuration on the DSH side (llm-deepseek: contextWindow 1000000,
          // maxTokens 393216) — VS Code uses this to decide how much history to pass to DSH; setting it too low silently truncates.
          maxInputTokens: 1000000,
          maxOutputTokens: 393216,
          // Gate fields (aligned with vizards: isBYOK/isUserSelectable make the model selectable and configurable)
          isBYOK: true,
          isUserSelectable: true,
          // Declare toolCalling as true: the model picker in Agent mode only lists models that support tools.
          // DSH uses its own tool execution; tools passed by VS Code (options.tools) are ignored entirely and no tool calls are returned, so there is no conflict.
          // Images from the current turn are forwarded to DSH as image parts; each model declares according to its own input modalities.
          // If some older DSH does not accept images, the request automatically falls back to plain text and explains this in the answer, without blocking the conversation.
          capabilities: { toolCalling: true, imageInput: m.imageInput !== false },
          // Cost information (aligned with vizards toModelCostInfo fields; use valid currency strings to avoid core parsing errors)
          priceCategory: 'low',
          ...m.cost,
          // Model configuration schema: lets VS Code show a "reasoning effort" dropdown in the model picker,
          // and the user's selected value is passed back to the provider via options.modelConfiguration.reasoningEffort.
          configurationSchema: { properties: { reasoningEffort: dshReasoningEffortSchema } }
        }));
        // Persist the provider info actually returned, to verify whether configurationSchema is passed to VS Code.
        try {
          const dbgDir = path.join(os.homedir(), '.dsh-debug');
          fs.mkdirSync(dbgDir, { recursive: true });
          fs.writeFileSync(path.join(dbgDir, 'provider-info.json'), JSON.stringify({ ts: Date.now(), models: info }, null, 2), 'utf8');
        } catch (_) { /* Ignore */ }
        return info;
      },
      provideLanguageModelChatResponse(model, messages, options, progress, token) {
        return handleDshModelRequest(model, messages, options, progress, token);
      },
      provideTokenCount(_model, text, _token) {
        const s = typeof text === 'string' ? text : (text && text.value ? text.value : '');
        return Promise.resolve(Math.max(1, Math.ceil(String(s).length / 3)));
      }
    };
    context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider('dsh', provider));
    // (1) Activate Copilot Chat (if installed) to ensure the live listener for model information exists;
    // (2) Fire the change event several times + actively call selectChatModels to force a re-query, covering the model caches of core/chat extensions.
    try {
      const copilotChat = vscode.extensions.getExtension('github.copilot-chat');
      if (copilotChat) {
        copilotChat.activate().then(() => {
          setTimeout(() => { try { dshModelEmitter.fire(); } catch (_) { /* Ignore if already disposed */ } }, 50);
        }).catch(() => { /* Ignore if there is no listener */ });
      }
    } catch (_) { /* Ignore if not installed or no listener */ }
    [300, 1200, 3000, 6000].forEach((ms) => {
      setTimeout(() => { try { dshModelEmitter.fire(); } catch (_) { /* Ignore if already disposed */ } }, ms);
    });
    setTimeout(() => { try { vscode.lm.selectChatModels({ vendor: 'dsh' }).catch(() => {}); } catch (_) { /* Ignore */ } }, 700);
    context.subscriptions.push(dshModelEmitter);
    dshModelProviderRegistered = true;
    console.log('[DeepSeek Harness] dsh Language model provider registered (visible in the model selector); model information refresh triggered.');
  } catch (e) {
    console.error('[DeepSeek Harness] Failed to register the DSH language model provider: ', e);
  }
}

/**
 * Diagnostics: list models in the VS Code language model registry and their metadata (including whether configurationSchema exists),
 * and compare with vizards (vendor=deepseek), to locate why the "reasoning effort" UI does not render.
 */
async function diagnoseModels() {
  // Write fixed output to the user's home directory (independent of the current workspace, so it is always findable)
  const debugDir = path.join(os.homedir(), '.dsh-debug');
  try {
    fs.mkdirSync(debugDir, { recursive: true });
    const all = await vscode.lm.selectChatModels();
    const vendors = {};
    for (const m of all || []) {
      const obj = m;
      const vendor = String(obj.vendor || '?');
      vendors[vendor] = vendors[vendor] || [];
      const meta = obj.metadata !== undefined ? obj.metadata : null;
      vendors[vendor].push({
        id: obj.id,
        name: obj.name,
        family: obj.family,
        version: obj.version,
        maxInputTokens: obj.maxInputTokens,
        maxOutputTokens: obj.maxOutputTokens,
        priceCategory: obj.priceCategory,
        category: obj.category,
        inputCost: obj.inputCost,
        outputCost: obj.outputCost,
        cacheCost: obj.cacheCost,
        capabilities: obj.capabilities,
        isUserSelectable: obj.isUserSelectable,
        isBYOK: obj.isBYOK,
        hasConfigSchema: !!(meta && meta.configurationSchema),
        metaKeys: meta ? Object.keys(meta) : [],
        metaPreview: meta ? JSON.stringify(meta).slice(0, 500) : null,
        objKeys: Object.keys(obj)
      });
    }
    const file = path.join(debugDir, 'models-diagnose.json');
    fs.writeFileSync(file, JSON.stringify({ ts: Date.now(), vendors }, null, 2), 'utf8');
    vscode.window.showInformationMessage('模型注册表诊断已写入：' + file);
  } catch (e) {
    vscode.window.showErrorMessage('诊断失败：' + (e && e.message ? e.message : String(e)));
  }
}

/**
 * "DSH Status" diagnostic command: report model provider registration status, DSH connectivity, and current model configuration.
 */
async function showChatStatus() {
  const reachable = await checkUrl(getUrl());
  const provider = cfg().get('dshPanel.chatProvider', '');
  const model = cfg().get('dshPanel.chatModel', '');
  const effort = cfg().get('dshPanel.dshReasoningEffort', '');
  const lines = [
    'DeepSeek Harness DSH 状态',
    'DSH 服务可达: ' + (reachable ? '是 (' + getUrl() + ')' : '否'),
    'Web 认证: ' + (await authStatusText()),
    'dsh 语言模型提供方: ' + (dshModelProviderRegistered ? '已注册（模型选择器可见）' : '未注册'),
    '模型配置: provider=' + (provider || '(跟随 DSH 默认)') + ' / model=' + (model || '(跟随 DSH 默认)'),
    '推理档位: ' + (effort || '(跟随 DSH 默认)'),
    '已映射聊天数: ' + Object.keys(gContext.globalState.get(DSH_MODEL_MAP_KEY) || {}).length
  ];
  vscode.window.showInformationMessage(lines.join('\n'), { modal: false });
}

/**
 * Generate diagnostic text for authentication status (used by the "DSH Status" command).
 * @returns {Promise<string>}
 */
async function authStatusText() {
  const proxy = await ensureAuthProxy();
  if (!proxy) {
    return '未启用受管认证代理（目标非回环地址，或远程场景已在设置中关闭），面板走直连';
  }
  const s = proxy.status();
  const mode = s.remoteMode ? '远程模式' : '本地模式';
  if (proxy.hasCookieForBase()) {
    return '已认证（' + mode + '受管代理 ' + s.proxy + '）';
  }
  if (!s.tokenKnown) {
    return '未认证（尚未捕获 dsh 启动令牌；若 dsh 正在运行且返回 401，请重启 dsh web 由扩展接管）';
  }
  return '令牌已捕获，Cookie 换发中/失败（' + mode + '受管代理 ' + s.proxy + '）';
}

// =====================================================================
// Active editor context (read by the companion Host plugin dsh-vscode-active-editor)
//
// The extension host reads vscode.window.activeTextEditor directly and writes a small
// snapshot to $DSH_HOME/vscode-active-editor/<pid>.json (one file per VS Code window).
// On the first step of each turn, the DSH Host plugin reads the snapshot of the live
// window matching the Session working directory and appends a system-reminder through
// the public agent/pre-step channel.
// =====================================================================
const ACTIVE_EDITOR_STATE_SUBDIR = 'vscode-active-editor';
const ACTIVE_EDITOR_SELECTED_TEXT_LIMIT = 4000;
const ACTIVE_EDITOR_BUFFER_TEXT_LIMIT = 12000;
// Writer for this window (cleans up the state file and listeners when disabled or deactivated).
let activeEditorContextRuntime = null;

/** Whether active editor context is enabled (enabled by default). */
function activeEditorContextEnabled() {
  try {
    return cfg().get('dshPanel.activeEditorContext', true) !== false;
  } catch {
    return true;
  }
}

function activeEditorStateDir() {
  return path.join(dshHomeDir(), ACTIVE_EDITOR_STATE_SUBDIR);
}

function activeEditorStateFile(pid = process.pid) {
  return path.join(activeEditorStateDir(), String(pid) + '.json');
}

/** Truncate editor text to a UTF-16 length limit and keep a truncated flag. */
function clipEditorText(value, limit) {
  const text = value == null ? '' : String(value);
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit), truncated: true };
}

/**
 * Build an active editor snapshot (pure function, easy to unit-test).
 * It stores only metadata the model needs plus bounded buffer/selection text, never an
 * entire unmodified file.
 * @param {any} editor vscode.TextEditor | undefined
 * @param {any[]|undefined} folders vscode.WorkspaceFolder[]
 * @returns {object|null}
 */
function snapshotActiveEditor(editor, folders) {
  if (!editor || !editor.document) return null;
  const doc = editor.document;
  const uri = doc.uri || {};
  const scheme = typeof uri.scheme === 'string' ? uri.scheme : 'file';
  const fsPath = typeof uri.fsPath === 'string' ? uri.fsPath : (typeof doc.fileName === 'string' ? doc.fileName : '');
  const untitled = scheme === 'untitled';
  const selection = editor.selection || null;
  const start = selection && selection.start ? selection.start : null;
  const end = selection && selection.end ? selection.end : null;
  const active = selection && selection.active ? selection.active : (start || { line: 0, character: 0 });
  const nonEmpty = !!selection && (typeof selection.isEmpty === 'boolean'
    ? !selection.isEmpty
    : !!(start && end && (start.line !== end.line || start.character !== end.character)));
  const selected = nonEmpty ? clipEditorText((() => {
    try { return doc.getText(selection); } catch { return ''; }
  })(), ACTIVE_EDITOR_SELECTED_TEXT_LIMIT) : { text: '', truncated: false };
  // Unsaved changes and untitled files have no up-to-date content on disk, so provide
  // the current buffer to the model. For ordinary unmodified files only the path is
  // reported; DSH file tools can read the contents on demand and save context tokens.
  const dirty = !!doc.isDirty;
  const buffer = (dirty || untitled) && !nonEmpty ? clipEditorText((() => {
    try { return doc.getText(); } catch { return ''; }
  })(), ACTIVE_EDITOR_BUFFER_TEXT_LIMIT) : { text: '', truncated: false };
  const folderPaths = (folders || [])
    .map((f) => f && f.uri && f.uri.fsPath)
    .filter((p) => typeof p === 'string' && p !== '');
  let relativePath = '';
  if (fsPath && !untitled) {
    let bestRoot = '';
    for (const folder of folderPaths) {
      if (isInsideFolder(fsPath, folder) && folder.length > bestRoot.length) bestRoot = folder;
    }
    if (!bestRoot) bestRoot = folderPaths[0] || getWorkspaceDir();
    try {
      relativePath = path.relative(bestRoot, fsPath).replace(/\\/g, '/');
    } catch {
      relativePath = '';
    }
  }
  return {
    untitled,
    uriScheme: scheme,
    fileName: untitled ? (doc.fileName || 'Untitled') : (path.basename(fsPath) || doc.fileName || ''),
    absolutePath: untitled ? '' : fsPath,
    relativePath,
    languageId: doc.languageId || '',
    line: active.line + 1,
    column: active.character + 1,
    selection: selection && start && end ? {
      nonEmpty,
      startLine: start.line + 1,
      startColumn: start.character + 1,
      endLine: end.line + 1,
      endColumn: end.character + 1
    } : null,
    selectedText: selected.text,
    selectedTextTruncated: selected.truncated,
    bufferText: buffer.text,
    bufferTextTruncated: buffer.truncated,
    dirty
  };
}

/**
 * Contents of one VS Code window's state file (pure function).
 * @param {any} editor
 * @param {any[]|undefined} folders
 * @param {number} [now]
 * @param {number} [pid]
 */
function buildActiveEditorState(editor, folders, now = Date.now(), pid = process.pid) {
  const roots = (folders || [])
    .map((f) => f && f.uri && f.uri.fsPath)
    .filter((p) => typeof p === 'string' && p !== '');
  if (roots.length === 0) roots.push(os.homedir());
  return {
    version: 1,
    pid,
    updatedAt: now,
    workspaceRoots: roots,
    active: snapshotActiveEditor(editor, folders)
  };
}

/**
 * Start writing this window's active editor state: event-driven, debounced, serial
 * atomic writes. The state file lives in the local user directory; the DSH Host plugin
 * filters live windows by PID.
 */
function startActiveEditorContext() {
  if (activeEditorContextRuntime) return;
  const stateDir = activeEditorStateDir();
  const stateFile = activeEditorStateFile(process.pid);
  // Use a unique temp file per start so quickly toggling the setting cannot clobber another writer.
  const tmpFile = stateFile + '.' + Math.random().toString(36).slice(2) + '.tmp';
  let stopped = false;
  let timer = null;
  let warned = false;
  let chain = Promise.resolve();

  const writeNow = async () => {
    if (stopped) return;
    let payload;
    try {
      payload = buildActiveEditorState(
        vscode.window.activeTextEditor,
        vscode.workspace.workspaceFolders,
        Date.now(),
        process.pid
      );
    } catch {
      return;
    }
    try {
      await fs.promises.mkdir(stateDir, { recursive: true });
      if (stopped) return;
      await fs.promises.writeFile(tmpFile, JSON.stringify(payload), 'utf8');
      if (stopped) {
        await fs.promises.rm(tmpFile, { force: true }).catch(() => {});
        return;
      }
      await fs.promises.rename(tmpFile, stateFile);
      // If disabled and immediately re-enabled, the old runtime's cleanup must not delete the new runtime's state.
      if (stopped && !activeEditorContextRuntime) await fs.promises.rm(stateFile, { force: true }).catch(() => {});
    } catch (e) {
      if (!warned) {
        warned = true;
        console.warn('[DeepSeek Harness] Failed to write active editor context state:', e && e.message ? e.message : e);
      }
    }
  };
  const enqueue = () => {
    chain = chain.then(writeNow, writeNow);
  };
  const schedule = (delay = 150) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      enqueue();
    }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };

  const disposables = [];
  const listen = (register, handler) => {
    if (typeof register !== 'function') return;
    try {
      const d = register(handler);
      if (d) disposables.push(d);
    } catch {
      // VS Code API unavailable: this event source needs no listener.
    }
  };
  listen(vscode.window.onDidChangeActiveTextEditor, () => schedule(60));
  listen(vscode.window.onDidChangeTextEditorSelection, () => schedule(160));
  // When two windows share a workspace, prefer the one that most recently gained focus.
  listen(vscode.window.onDidChangeWindowState, (state) => {
    if (state && state.focused) schedule(0);
  });
  listen(vscode.workspace.onDidChangeTextDocument, (e) => {
    try {
      const active = vscode.window.activeTextEditor;
      if (e && active && e.document === active.document) schedule(200);
    } catch {
      // Ignore transient document events.
    }
  });
  listen(vscode.workspace.onDidChangeWorkspaceFolders, () => schedule(60));

  const runtime = {
    stateFile,
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      for (const d of disposables) {
        try { d.dispose && d.dispose(); } catch { /* ignore */ }
      }
      chain = chain.then(
        () => {
          if (!activeEditorContextRuntime) return fs.promises.rm(stateFile, { force: true }).catch(() => {});
        },
        () => {
          if (!activeEditorContextRuntime) return fs.promises.rm(stateFile, { force: true }).catch(() => {});
        }
      );
    }
  };
  activeEditorContextRuntime = runtime;
  // Write an initial state immediately on activation (without waiting for an event).
  enqueue();
}

function stopActiveEditorContext() {
  const runtime = activeEditorContextRuntime;
  if (!runtime) return;
  activeEditorContextRuntime = null;
  runtime.stop();
}

function syncActiveEditorContext() {
  if (activeEditorContextEnabled()) startActiveEditorContext();
  else stopActiveEditorContext();
}

// Workbench command that reveals the view container contributed by this extension.
// The container ("dsh-panel") is contributed to contributes.viewsContainers.secondarySidebar in package.json,
// so opening it shows the DSH panel in the Secondary Side Bar.
const DSH_VIEW_CONTAINER_COMMAND = 'workbench.view.extension.dsh-panel';

/**
 * Automatically reveal the DSH view container on startup so the panel expands in the Secondary Side Bar
 * without the user clicking its icon first.
 *
 * The reveal is deferred a little because activation can run (onStartupFinished) while the workbench is still
 * restoring its layout and registering view-container commands; if the command is not available yet, a few
 * quiet retries follow. Failures never break activation.
 *
 * @param {{initialDelayMs?: number, retryDelayMs?: number, maxAttempts?: number}} [options]
 * @returns {{dispose: () => void}} Disposable cancelling pending timers.
 */
function revealDshViewOnStartup(options = {}) {
  const initialDelayMs = options.initialDelayMs !== undefined ? options.initialDelayMs : 300;
  const retryDelayMs = options.retryDelayMs !== undefined ? options.retryDelayMs : 400;
  const maxAttempts = options.maxAttempts !== undefined ? options.maxAttempts : 15;
  let disposed = false;
  let done = false;
  let attempt = 0;
  let timer = null;

  const tryReveal = () => {
    timer = null;
    if (disposed || done) return;
    attempt += 1;
    let result;
    try {
      const exec = vscode.commands && vscode.commands.executeCommand;
      result = typeof exec === 'function'
        ? exec.call(vscode.commands, DSH_VIEW_CONTAINER_COMMAND)
        : Promise.reject(new Error('vscode.commands.executeCommand is unavailable'));
    } catch (e) {
      result = Promise.reject(e);
    }
    Promise.resolve(result).then(
      () => { done = true; },
      (e) => {
        if (disposed || done) return;
        const message = e && e.message ? e.message : String(e);
        if (attempt < maxAttempts) {
          schedule(retryDelayMs);
        } else {
          console.warn('[DeepSeek Harness] Could not reveal the DSH view on startup: ' + message);
        }
      }
    );
  };

  const schedule = (delay) => {
    if (disposed || done) return;
    timer = setTimeout(tryReveal, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };

  schedule(initialDelayMs);
  return {
    dispose() {
      disposed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
  };
}

function activate(context) {
  gContext = context;
  registerDshModelProvider(context);
  // Active editor (file/cursor/selection/unsaved buffer) -> context channel of the DSH Host plugin.
  syncActiveEditorContext();
  if (typeof vscode.workspace.onDidChangeConfiguration === 'function') {
    const activeEditorCfgSub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e && typeof e.affectsConfiguration === 'function' && e.affectsConfiguration('dshPanel.activeEditorContext')) {
        syncActiveEditorContext();
      }
    });
    if (activeEditorCfgSub) context.subscriptions.push(activeEditorCfgSub);
  }

  const provider = {
    resolveWebviewView(view) {
      activeView = view;
      view.title = 'DeepSeek Harness';

      view.webview.options = {
        enableScripts: true
      };

      render(view);

      // When an external link is clicked inside the DSH page (iframe), the dsh-open-links plugin forwards it step by step via
      // postMessage to here, where it is opened in the system default browser.
      view.webview.onDidReceiveMessage((m) => handleWebviewMessage(m, view.webview));

      const cfgSub = vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('dshPanel')) {
          render(view);
        } else if (e.affectsConfiguration('editor.fontSize')) {
          // When only the font size changes, do not reload the iframe (to avoid interrupting the current conversation); push only the new scale value.
          view.webview.postMessage({ type: 'dsh-font-scale', scale: getFontScale() });
        }
      });

      view.onDidDispose(() => {
        cfgSub.dispose();
        if (activeView === view) {
          activeView = null;
        }
      });
    }
  };

  const viewSub = vscode.window.registerWebviewViewProvider(VIEW_ID, provider, {
    webviewOptions: { retainContextWhenHidden: true }
  });

  // Editor tab mode: open DSH as a tab in the editor area (maximizes page width and can be pinned via the context menu).
  // Reuses the sidebar's rendering and message logic; singleton: focus it if already open, create it if not.
  const openInTabCmd = vscode.commands.registerCommand('dshPanel.openInTab', async () => {
    if (activeTab) {
      activeTab.reveal();
      return;
    }
    // Open in the column of the currently active editor (do not create another column); use the first column when there is no active editor.
    const column = (vscode.window.activeTextEditor && vscode.window.activeTextEditor.viewColumn) || vscode.ViewColumn.One;
    const panel = vscode.window.createWebviewPanel(
      'dsh.tab',
      'DeepSeek Harness',
      column,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    activeTab = panel;
    // Tab takes over DSH: if the sidebar is already open, change it to a placeholder to avoid two webviews loading DSH simultaneously and excluding each other.
    if (activeView) {
      activeView.description = 'Open in a tab';
      activeView.webview.html = buildSuspendedHtml();
    }
    let disposed = false;
    const reloadTab = async () => {
      if (disposed) return;
      panel.webview.html = buildLoadingHtml();
      try {
        const r = await preparePanelHtml(true);
        if (disposed) return;
        panel.webview.html = r.ok ? r.html : buildErrorHtml(r.reason);
      } catch (e) {
        if (disposed) return;
        console.error('[DeepSeek Harness] 标签页渲染失败：', e);
        panel.webview.html = buildErrorHtml('标签页渲染失败：' + (e && e.message ? e.message : String(e)));
      }
    };
    tabReloadFn = reloadTab;

    const cfgSub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (disposed) return;
      if (e.affectsConfiguration('dshPanel')) {
        reloadTab();
      } else if (e.affectsConfiguration('editor.fontSize')) {
        // When only the font size changes, do not reload the iframe (to avoid interrupting the current conversation); push only the new scale value.
        panel.webview.postMessage({ type: 'dsh-font-scale', scale: getFontScale() });
      }
    });

    panel.onDidDispose(() => {
      disposed = true;
      cfgSub.dispose();
      if (activeTab === panel) activeTab = null;
      if (tabReloadFn === reloadTab) tabReloadFn = null;
      // After the tab closes, restore the sidebar (if it still exists).
      if (activeView) {
        render(activeView);
      }
    });
    panel.webview.onDidReceiveMessage((m) => handleWebviewMessage(m, panel.webview));

    await reloadTab();
  });

  const refreshCmd = vscode.commands.registerCommand('dshPanel.refresh', () => {
    if (activeView) {
      // Always reload the panel page: render rebuilds the iframe and reloads the DSH Web GUI;
      // when the service is online, ensureRunningOnce only reuses it without restarting, so the dsh web process and running tasks are unaffected.
      render(activeView);
    } else {
      vscode.window.showInformationMessage('DeepSeek Harness 面板尚未打开，请先点击侧边栏图标。');
    }
  });

  const openBrowserCmd = vscode.commands.registerCommand('dshPanel.openInBrowser', async () => {
    vscode.env.openExternal(vscode.Uri.parse(await resolveBrowserUrl()));
  });

  const restartCmd = vscode.commands.registerCommand('dshPanel.restart', async () => {
    if (!activeView) {
      vscode.window.showInformationMessage('DeepSeek Harness 面板尚未打开，请先点击侧边栏图标。');
      return;
    }
    const view = activeView;

    // When dsh is running and was not started by this window, restarting would interrupt other windows' tasks; ask for confirmation first.
    // When dsh is not running, or was started by this window, restart/start directly without confirmation.
    const running = await checkUrl(getUrl());
    if (running && !managedChild) {
      const choice = await vscode.window.showWarningMessage(
        'The current DSH web instance was not launched from this window; restarting it will interrupt all other windows and tasks currently using it. Are you sure you want to restart?',
        { modal: true },
        'Restart'
      );
      if (choice !== 'Restart') {
        return;
      }
    }

    view.description = 'Restarting';
    view.webview.html = buildLoadingHtml();

    const installed = await ensureDshInstalled();
    if (activeView !== view) return;
    if (!installed) {
      view.description = '未安装 dsh';
      view.webview.html = buildErrorHtml('DeepSeek Harness (dsh) not detected; unable to restart. Please install it and try again.');
      return;
    }

    const ok = await restartDsh();
    if (activeView !== view) return;
    if (ok) {
      registerWorkspace().catch(() => {});
      const target = await resolvePanelTarget(false);
      if (activeView !== view) return;
      if (target.unauthorized) {
        maybeGuideAuth(false);
        view.description = '等待认证';
        view.webview.html = buildErrorHtml('dsh web 需要浏览器认证，且当前实例无法静默认证。请查看通知提示完成接管或粘贴认证链接。');
        return;
      }
      if (target.forwardFailed) {
        view.description = '无法加载';
        view.webview.html = buildErrorHtml(target.reason);
        return;
      }
      view.description = dshConnectionHint(getUrl());
      try {
        view.webview.html = buildIframeHtml(target.displayUrl, getFontScale(), fileLinkAction());
      } catch (e) {
        view.description = '无法加载';
        view.webview.html = buildErrorHtml(e.message);
      }
    } else {
      view.description = '重启失败';
      view.webview.html = buildErrorHtml('If you are still unable to connect after restarting dsh web, please verify that the port is not already in use and that dsh can start up correctly.');
    }
  });

  // When VS Code switches workspaces (folders), register the new workspace in the DSH list as well.
  const wsSub = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    registerWorkspace().catch(() => {});
  });

  // Send selected content to the DSH dialog box
  const sendSelectionCmd = vscode.commands.registerCommand('dsh.sendSelection', async () => {
    const editor = vscode.window.activeTextEditor;
    // Send target: prefer the editor tab, then the sidebar panel.
    const target = activeTab || activeView;
    if (!editor || !target) {
      vscode.window.showWarningMessage('Please first open the DeepSeek Harness panel or tab and select the code.');
      return;
    }
    const selection = editor.selection;
    if (selection.isEmpty) {
      vscode.window.showWarningMessage('Please select a code snippet first.');
      return;
    }
    const document = editor.document;
    const selectedText = document.getText(selection);
    const filePath = document.uri.fsPath;
    const startLine = selection.start.line + 1;
    const endLine = selection.end.line + 1;
    
    const ok = await target.webview.postMessage({
      type: 'insert-selection',
      filePath: filePath,
      startLine: startLine,
      endLine: endLine,
      content: selectedText,
      language: document.languageId
    });

    if (ok) {
      vscode.window.showInformationMessage('已发送选中内容到 DSH，等待面板转发…');
    } else {
      vscode.window.showErrorMessage('发送失败：DSH 面板 webview 未就绪，请先打开面板并等待加载完成');
    }
  });

  const diagnoseModelsCmd = vscode.commands.registerCommand('dshPanel.diagnoseModels', () => {
    diagnoseModels().catch((e) => vscode.window.showErrorMessage('诊断失败：' + (e && e.message ? e.message : String(e))));
  });

  const diagnosePluginsCmd = vscode.commands.registerCommand('dshPanel.diagnoseBundledPlugins', () => {
    diagnoseBundledPlugins().catch((e) => vscode.window.showErrorMessage('DSH bundled plugin diagnostic failed: ' + (e && e.message ? e.message : String(e))));
  });

  const chatStatusCmd = vscode.commands.registerCommand('dshPanel.chatStatus', () => {
    showChatStatus().catch((e) => vscode.window.showErrorMessage('检查 DSH 状态失败：' + (e && e.message ? e.message : String(e))));
  });

  const resetChatCmd = vscode.commands.registerCommand('dshPanel.resetChatMapping', async () => {
    if (gContext) {
      await gContext.globalState.update(DSH_MODEL_MAP_KEY, {});
    }
    vscode.window.showInformationMessage('已重置 DSH 会话映射：下次提问将创建新的 DSH 会话。');
  });

  context.subscriptions.push(viewSub, openInTabCmd, refreshCmd, openBrowserCmd, restartCmd, wsSub, sendSelectionCmd, chatStatusCmd, diagnoseModelsCmd, diagnosePluginsCmd, resetChatCmd);
  // Expand the DSH panel in the Secondary Side Bar automatically on startup unless disabled in settings.
  if (cfg().get('dshPanel.openOnStartup', true)) {
    context.subscriptions.push(revealDshViewOnStartup());
  }
}

function deactivate() {
  stopActiveEditorContext();
  // When the extension is deactivated, decide according to configuration whether to end the dsh process started by this extension.
  const killOnDispose = cfg().get('dshPanel.killOnDispose', true);
  if (killOnDispose && managedChild) {
    killTree(managedChild);
    managedChild = null;
  }
  // Close the managed authentication proxy (the token is already cached in globalState and can be transparently reused on the next startup).
  if (authProxy) {
    const p = authProxy;
    authProxy = null;
    p.close().catch(() => {});
  }
}

module.exports = { activate, deactivate };

// For test hooks only (no effect on bundle size; runtime behavior is unchanged).
module.exports.__internals = {
  createAuthProxy,
  ensureAuthProxy,
  learnDshToken,
  extractTokenParam,
  apiBase,
  normAuthority,
  startDshAndWaitReady,
  clipboardPluginFiles,
  clipboardPluginVersion,
  ensureClipboardPlugin,
  CLIPBOARD_PLUGIN_NAME,
  CLIPBOARD_PLUGIN_SOURCE,
  fileLinkPluginFiles,
  fileLinkPluginVersion,
  ensureFileLinkPlugin,
  FILE_LINK_PLUGIN_NAME,
  fileLinkAction,
  openExternalPluginFiles,
  openExternalPluginVersion,
  ensureOpenExternalPlugin,
  OPEN_EXTERNAL_PLUGIN_NAME,
  OPEN_EXTERNAL_PLUGIN_SOURCE,
  activeEditorPluginFiles,
  activeEditorPluginVersion,
  ensureActiveEditorPlugin,
  ACTIVE_EDITOR_PLUGIN_NAME,
  sidebarVersionPluginFiles,
  sidebarVersionPluginVersion,
  ensureSidebarVersionPlugin,
  SIDEBAR_VERSION_PLUGIN_NAME,
  chatListRightPluginFiles,
  chatListRightPluginVersion,
  ensureChatListRightPlugin,
  CHAT_LIST_RIGHT_PLUGIN_NAME,
  readBundledPluginFiles,
  bundledPluginDefinitions,
  inspectBundledPluginCopy,
  profileDependencyPointsToVendor,
  collectBundledPluginReport,
  formatBundledPluginReport,
  diagnoseBundledPlugins,
  DSH_VIEW_CONTAINER_COMMAND,
  revealDshViewOnStartup,
  ACTIVE_EDITOR_SELECTED_TEXT_LIMIT,
  ACTIVE_EDITOR_BUFFER_TEXT_LIMIT,
  snapshotActiveEditor,
  buildActiveEditorState,
  activeEditorStateDir,
  activeEditorStateFile,
  activeEditorContextEnabled,
  startActiveEditorContext,
  stopActiveEditorContext,
  buildIframeHtml,
  handleWebviewMessage,
  resolveWorkspaceTarget,
  normalizeLinkPath,
  isInsideFolder,
  jsonForScript,
  DSH_MODEL_DEFS,
  fetchDshModelCatalog,
  resolveDshModelSelection,
  findMissingDshModels,
  checkDshModelDrift,
  registerDshModelProvider,
  dshRpc,
  httpPostJson,
  fetchSessionHistory,
  dshEventText,
  applyDshEvents,
  replayDshAnswer,
  lmImagesFromMessage,
  collectCurrentLmImages,
  lmImagesSignature,
  buildLmPromptContent,
  isMissingDshSessionError,
  isDshImageRejectedError,
  buildDshTaskText,
  lmMessageText,
  isDshProducedAnswer,
  DSH_ANSWER_MARKER,
  sanitizeCommand,
  getHost,
  getPort,
  getDshCommand,
  shellCommandText,
  parseRegInstallLocations,
  parseRegKeyPaths,
  parseRegSubkeyDirs,
  expandRegEnv,
  windowsDirname,
  pickDesktopCli,
  probeDesktopDshCli,
  findDesktopDshCli,
  resolveDshInvocation,
  runCommandOk,
  runCommandOutput,
  isLocalLoopbackTarget,
  needsPortForwarding,
  toClientUrl,
  authProxyWanted,
  resolvePanelTarget,
  resolveBrowserUrl,
  probeDirectIndexStatus,
  getUrl
};
