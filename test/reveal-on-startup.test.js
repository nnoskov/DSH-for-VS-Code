'use strict';
/**
 * Tests for the automatic reveal of the DSH view container on startup.
 * Run: node test/reveal-on-startup.test.js
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const Module = require('module');

let passed = 0;
function ok(cond, name) {
  if (!cond) {
    console.error('  ✗ ' + name);
    throw new Error('assertion failed: ' + name);
  }
  passed += 1;
  console.log('  ✓ ' + name);
}
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── vscode stub ──
const calls = [];
let behavior = () => Promise.resolve();
const configValues = {};
const vscodeStub = {
  workspace: {
    getConfiguration: () => ({
      get: (k, d) => (Object.prototype.hasOwnProperty.call(configValues, k) ? configValues[k] : d)
    }),
    workspaceFolders: []
  },
  env: {},
  window: { showWarningMessage() {}, showInformationMessage() {}, showErrorMessage() {} },
  commands: {
    executeCommand: (cmd, ...rest) => {
      calls.push({ cmd, rest });
      return behavior(cmd, ...rest);
    },
    registerCommand: () => ({ dispose() {} })
  },
  Uri: { parse: (u) => ({ toString: () => u }) }
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};
const ext = require(path.join(__dirname, '..', 'extension.js'));
const I = ext.__internals;

(async function run() {
  const originalWarn = console.warn;
  const capturedWarnings = [];
  console.warn = (...args) => { capturedWarnings.push(args.join(' ')); };
  try {
    console.log('[1] reveals the DSH view container after the initial delay');
    calls.length = 0;
    behavior = () => Promise.resolve();
    let sub = I.revealDshViewOnStartup({ initialDelayMs: 1, retryDelayMs: 5, maxAttempts: 3 });
    await wait(30);
    ok(calls.length === 1, 'exactly one reveal command is executed');
    ok(calls[0].cmd === 'workbench.view.extension.dsh-panel', 'the dsh-panel view container command is used');
    ok(I.DSH_VIEW_CONTAINER_COMMAND === 'workbench.view.extension.dsh-panel', 'exported container command matches the package.json container id');
    sub.dispose();
    await wait(20);
    ok(calls.length === 1, 'no further attempts after success');

    console.log('[2] retries quietly while the workbench registers the command');
    calls.length = 0;
    capturedWarnings.length = 0;
    let remainingFailures = 2;
    behavior = () => {
      if (remainingFailures > 0) {
        remainingFailures -= 1;
        return Promise.reject(new Error('command not found: workbench.view.extension.dsh-panel'));
      }
      return Promise.resolve();
    };
    sub = I.revealDshViewOnStartup({ initialDelayMs: 1, retryDelayMs: 5, maxAttempts: 5 });
    await wait(60);
    ok(calls.length === 3, 'two failed attempts are followed by one successful attempt');
    ok(capturedWarnings.length === 0, 'transient failures are retried without warnings');
    sub.dispose();
    await wait(30);
    ok(calls.length === 3, 'no more attempts after the retry succeeds');

    console.log('[3] gives up after maxAttempts and logs once');
    calls.length = 0;
    capturedWarnings.length = 0;
    behavior = () => Promise.reject(new Error('command not found'));
    sub = I.revealDshViewOnStartup({ initialDelayMs: 1, retryDelayMs: 3, maxAttempts: 3 });
    await wait(60);
    ok(calls.length === 3, 'attempts are capped at maxAttempts');
    ok(capturedWarnings.length === 1, 'a single warning is logged when giving up');
    ok(capturedWarnings[0].includes('Could not reveal the DSH view on startup'), 'warning explains the failure');
    sub.dispose();

    console.log('[4] a synchronous throw from executeCommand is handled as a failed attempt');
    calls.length = 0;
    capturedWarnings.length = 0;
    behavior = () => { throw new Error('boom'); };
    sub = I.revealDshViewOnStartup({ initialDelayMs: 1, retryDelayMs: 3, maxAttempts: 2 });
    await wait(40);
    ok(calls.length === 2, 'synchronous throw is retried like a rejected promise');
    ok(capturedWarnings.length === 1 && capturedWarnings[0].includes('boom'), 'final warning includes the thrown message');
    sub.dispose();

    console.log('[5] dispose cancels a pending reveal');
    calls.length = 0;
    capturedWarnings.length = 0;
    behavior = () => Promise.resolve();
    sub = I.revealDshViewOnStartup({ initialDelayMs: 50, retryDelayMs: 5, maxAttempts: 3 });
    sub.dispose();
    await wait(80);
    ok(calls.length === 0, 'no reveal command is executed after dispose');

    console.log('[6] activate registers the startup reveal in its subscriptions');
    // Lightweight activate() check: stub the services activate() touches and verify a timer-backed disposable is added.
    const registered = [];
    const subscriptions = [];
    const origGetExtension = vscodeStub.extensions;
    vscodeStub.extensions = { getExtension: () => undefined };
    vscodeStub.lm = undefined;
    vscodeStub.window.registerWebviewViewProvider = () => ({ dispose() {} });
    vscodeStub.commands.registerCommand = (id) => { registered.push(id); return { dispose() {} }; };
    vscodeStub.commands.executeCommand = (cmd) => { calls.push({ cmd, rest: [] }); return Promise.resolve(); };
    vscodeStub.workspace.onDidChangeConfiguration = () => ({ dispose() {} });
    vscodeStub.workspace.onDidChangeWorkspaceFolders = () => ({ dispose() {} });
    calls.length = 0;
    capturedWarnings.length = 0;
    const prevHome = process.env.DSH_HOME;
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-reveal-'));
    process.env.DSH_HOME = tempHome;
    try {
      ext.activate({ subscriptions });
      ok(registered.includes('dshPanel.diagnoseBundledPlugins'), 'activate registers the bundled plugin diagnostic command');
      ok(subscriptions.length >= 2, 'activate adds its disposables to context.subscriptions');
      await wait(450);
      ok(calls.some((c) => c.cmd === 'workbench.view.extension.dsh-panel'), 'activate reveals the DSH view container on startup');
      ok(subscriptions.some((d) => d && typeof d.dispose === 'function' && d.dispose !== undefined), 'startup reveal disposable is registered');
    } finally {
      for (const d of subscriptions) { try { d.dispose && d.dispose(); } catch { /* ignore */ } }
      I.stopActiveEditorContext();
      if (prevHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevHome;
      await wait(20);
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
    delete vscodeStub.extensions;
    delete vscodeStub.lm;
    delete vscodeStub.window.registerWebviewViewProvider;
    if (origGetExtension !== undefined) vscodeStub.extensions = origGetExtension;

    console.log('[7] dshPanel.openOnStartup=false suppresses the automatic reveal');
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    const prop = manifest.contributes.configuration.properties['dshPanel.openOnStartup'];
    ok(!!prop && prop.type === 'boolean', 'manifest declares dshPanel.openOnStartup as a boolean (checkbox) setting');
    ok(prop.default === true, 'openOnStartup defaults to true');
    configValues['dshPanel.openOnStartup'] = false;
    vscodeStub.window.registerWebviewViewProvider = () => ({ dispose() {} });
    calls.length = 0;
    capturedWarnings.length = 0;
    const subscriptionsOff = [];
    const prevHomeOff = process.env.DSH_HOME;
    const tempHomeOff = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-reveal-off-'));
    process.env.DSH_HOME = tempHomeOff;
    try {
      ext.activate({ subscriptions: subscriptionsOff });
      await wait(450);
      ok(!calls.some((c) => c.cmd === 'workbench.view.extension.dsh-panel'), 'disabled setting does not reveal the DSH view on startup');
    } finally {
      for (const d of subscriptionsOff) { try { d.dispose && d.dispose(); } catch { /* ignore */ } }
      I.stopActiveEditorContext();
      if (prevHomeOff === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevHomeOff;
      delete configValues['dshPanel.openOnStartup'];
      await wait(20);
      fs.rmSync(tempHomeOff, { recursive: true, force: true });
    }

    console.log('\nAll passed: ' + passed + ' assertions ✓');
  } finally {
    console.warn = originalWarn;
  }
  process.exit(0);
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
