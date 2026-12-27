'use strict';
/**
 * Tests for the "DSH: Diagnose Bundled Plugins" command and its report builder.
 * Run: node test/diagnose-bundled-plugins.test.js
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

// ── vscode stub ──
const configValues = {};
const infos = [];
const warnings = [];
const errors = [];
const outputChannels = [];
const vscodeStub = {
  workspace: {
    getConfiguration: () => ({
      get: (key, def) => (Object.prototype.hasOwnProperty.call(configValues, key) ? configValues[key] : def)
    }),
    workspaceFolders: []
  },
  env: {},
  window: {
    showWarningMessage: (m) => { warnings.push(m); return Promise.resolve(undefined); },
    showInformationMessage: (m) => { infos.push(m); return Promise.resolve(undefined); },
    showErrorMessage: (m) => { errors.push(m); return Promise.resolve(undefined); },
    createOutputChannel: (name) => {
      const channel = {
        name,
        content: '',
        cleared: 0,
        shown: 0,
        clear() { this.content = ''; this.cleared += 1; },
        appendLine(text) { this.content += text + '\n'; },
        show() { this.shown += 1; },
        dispose() {}
      };
      outputChannels.push(channel);
      return channel;
    }
  },
  commands: { registerCommand: () => ({ dispose() {} }) },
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-diag-'));
  const profileDir = path.join(root, 'profiles', 'web');
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  try {
    const ensureByName = {
      [I.CLIPBOARD_PLUGIN_NAME]: (d) => I.ensureClipboardPlugin(d),
      [I.FILE_LINK_PLUGIN_NAME]: (d) => I.ensureFileLinkPlugin(d),
      [I.OPEN_EXTERNAL_PLUGIN_NAME]: (d) => I.ensureOpenExternalPlugin(d),
      [I.ACTIVE_EDITOR_PLUGIN_NAME]: (d) => I.ensureActiveEditorPlugin(d),
      [I.SIDEBAR_VERSION_PLUGIN_NAME]: (d) => I.ensureSidebarVersionPlugin(d),
      [I.CHAT_LIST_RIGHT_PLUGIN_NAME]: (d) => I.ensureChatListRightPlugin(d)
    };
    for (const def of I.bundledPluginDefinitions()) {
      ok((await ensureByName[def.name](profileDir)) === true, def.name + ': installed into the temp profile');
    }

    console.log('[1] clean profile → all OK');
    let report = await I.collectBundledPluginReport();
    ok(report.profileDir === profileDir, 'report uses DSH_HOME/profiles/web');
    ok(report.summary.total === 6, 'all 6 bundled plugins are inspected');
    ok(report.summary.problems === 0, 'no problems in the clean profile');
    ok(report.summary.ok === 6 && report.summary.disabled === 0, '6 OK, 0 skipped');
    ok(report.results.every((r) => r.vendor.installed && r.nodeModules.installed), 'vendor and node_modules copies detected');
    ok(report.results.every((r) => r.vendor.missing.length === 0 && r.vendor.different.length === 0), 'vendor files match the bundled source');
    ok(report.results.every((r) => r.nodeModules.missing.length === 0 && r.nodeModules.different.length === 0), 'node_modules files match the bundled source');
    ok(report.results.every((r) => r.depOk && r.listedInBundles), 'dependencies point to vendor and bundles are listed');
    let text = I.formatBundledPluginReport(report, { reachable: false, url: 'http://127.0.0.1:3080' });
    ok(text.includes('[OK] dsh-webview-clipboard ' + I.clipboardPluginVersion()), 'formatted report lists the clipboard plugin as OK');
    ok(text.includes('Summary: 6 bundled plugin(s), 6 OK, 0 problem(s), 0 skipped by settings'), 'formatted summary is correct');
    ok(text.includes('installed and match the files shipped with this extension'), 'clean-profile verdict is present');
    ok(!text.includes('[PROBLEM]') && !text.includes('dsh web: reachable'), 'no problem markers; service status rendered from the provided info');

    console.log('[2] CRLF/LF differences are not drift');
    const clipboardVendor = path.join(profileDir, 'vendor', I.CLIPBOARD_PLUGIN_NAME);
    const hostEntry = path.join(clipboardVendor, 'lib', 'index.js');
    const originalHost = fs.readFileSync(hostEntry, 'utf8');
    fs.writeFileSync(hostEntry, originalHost.replace(/\r?\n/g, '\r\n'), 'utf8');
    report = await I.collectBundledPluginReport();
    const clipboardRow = report.results.find((r) => r.name === I.CLIPBOARD_PLUGIN_NAME);
    ok(clipboardRow.status === 'ok' && clipboardRow.vendor.different.length === 0, 'CRLF-only difference keeps the plugin OK');
    fs.writeFileSync(hostEntry, originalHost, 'utf8');

    console.log('[3] stale content with an unchanged version is reported');
    fs.writeFileSync(hostEntry, originalHost + '\n// stale local edit\n', 'utf8');
    report = await I.collectBundledPluginReport();
    let row = report.results.find((r) => r.name === I.CLIPBOARD_PLUGIN_NAME);
    ok(row.status === 'problem', 'plugin with stale vendor content is marked as a problem');
    ok(row.flags.contentMismatch === true && row.flags.versionMismatch === false, 'content mismatch flagged while version matches');
    ok(row.vendor.different.includes('lib/index.js'), 'the differing file is named');
    ok(row.issues.some((i) => i.includes('out of date')), 'issue explains the copy is out of date');
    ok(report.summary.problems === 1 && report.summary.ok === 5, 'summary counts exactly one problem');
    text = I.formatBundledPluginReport(report, { reachable: true, url: 'http://127.0.0.1:3080' });
    ok(text.includes('[PROBLEM] ' + I.CLIPBOARD_PLUGIN_NAME), 'formatted report marks the plugin as PROBLEM');
    ok(text.includes('only rewrites copies when the version changes'), 'report hints at the version-only refresh condition');
    ok(text.includes('dsh web: reachable at http://127.0.0.1:3080'), 'service reachability is included');
    ok((await I.ensureClipboardPlugin(profileDir)) === false, 'installer is a no-op while the version is unchanged (documented caveat)');
    ok((await I.collectBundledPluginReport()).summary.problems === 1, 'stale content stays reported after a no-op ensure');
    fs.rmSync(clipboardVendor, { recursive: true, force: true });
    fs.rmSync(path.join(profileDir, 'node_modules', I.CLIPBOARD_PLUGIN_NAME), { recursive: true, force: true });
    ok((await I.ensureClipboardPlugin(profileDir)) === true, 'removing the copies forces the installer to rewrite them');
    report = await I.collectBundledPluginReport();
    ok(report.summary.problems === 0, 'forced reinstall repairs the stale copy');
    ok(fs.readFileSync(hostEntry, 'utf8').replace(/\r\n/g, '\n') === originalHost.replace(/\r\n/g, '\n'), 'repaired file matches the bundled source');

    console.log('[4] missing node_modules copy is reported');
    const openExternalNm = path.join(profileDir, 'node_modules', I.OPEN_EXTERNAL_PLUGIN_NAME);
    fs.rmSync(openExternalNm, { recursive: true, force: true });
    report = await I.collectBundledPluginReport();
    row = report.results.find((r) => r.name === I.OPEN_EXTERNAL_PLUGIN_NAME);
    ok(row.status === 'problem' && row.flags.missingCopy === true, 'missing node_modules copy is a problem');
    ok(row.nodeModules.installed === false, 'missing copy is reflected in the report data');
    text = I.formatBundledPluginReport(report, null);
    ok(text.includes('node_modules/' + I.OPEN_EXTERNAL_PLUGIN_NAME + ': MISSING'), 'formatted report shows MISSING');
    ok(text.includes('Open the DSH panel once'), 'report hints to open the panel for installation/repair');
    ok(text.includes('restart dsh web'), 'report mentions restarting dsh web');
    await I.ensureOpenExternalPlugin(profileDir);
    ok((await I.collectBundledPluginReport()).summary.problems === 0, 'installer restores the missing copy');

    console.log('[5] profile declaration problems are reported');
    const pkgFile = path.join(profileDir, 'package.json');
    const savedPkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    const mutated = JSON.parse(JSON.stringify(savedPkg));
    mutated.dsh.profile.bundles = mutated.dsh.profile.bundles.filter((b) => b !== I.SIDEBAR_VERSION_PLUGIN_NAME);
    delete mutated.dependencies[I.CHAT_LIST_RIGHT_PLUGIN_NAME];
    fs.writeFileSync(pkgFile, JSON.stringify(mutated, null, 2) + '\n', 'utf8');
    report = await I.collectBundledPluginReport();
    row = report.results.find((r) => r.name === I.SIDEBAR_VERSION_PLUGIN_NAME);
    ok(row.status === 'problem' && row.flags.declaration === true && row.listedInBundles === false, 'missing bundle registration is a problem');
    const chatRow = report.results.find((r) => r.name === I.CHAT_LIST_RIGHT_PLUGIN_NAME);
    ok(chatRow.status === 'problem' && chatRow.depSpec === null && chatRow.depOk === false, 'missing dependency declaration is a problem');
    ok(I.profileDependencyPointsToVendor('file:./vendor/dsh-sidebar-version', 'dsh-sidebar-version') === true, 'canonical file: vendor spec accepted');
    ok(I.profileDependencyPointsToVendor('link:C:/Users/x/.dsh/profiles/web/vendor/dsh-sidebar-version', 'dsh-sidebar-version') === true, 'pnpm-normalized link: spec pointing at vendor accepted');
    ok(I.profileDependencyPointsToVendor('^1.2.1', 'dsh-sidebar-version') === false, 'registry version spec rejected');
    ok(I.profileDependencyPointsToVendor('link:C:/Users/x/other/dsh-sidebar-version', 'dsh-sidebar-version') === false, 'link spec outside vendor rejected');
    fs.writeFileSync(pkgFile, JSON.stringify(savedPkg, null, 2) + '\n', 'utf8');
    ok((await I.collectBundledPluginReport()).summary.problems === 0, 'restoring package.json clears declaration problems');

    console.log('[6] plugins disabled by settings are skipped, not counted as problems');
    configValues['dshPanel.installClipboardPlugin'] = false;
    const clipboardVendorDir = path.join(profileDir, 'vendor', I.CLIPBOARD_PLUGIN_NAME);
    const clipboardSaved = fs.readFileSync(path.join(clipboardVendorDir, 'lib', 'index.js'), 'utf8');
    fs.rmSync(clipboardVendorDir, { recursive: true, force: true });
    report = await I.collectBundledPluginReport();
    row = report.results.find((r) => r.name === I.CLIPBOARD_PLUGIN_NAME);
    ok(row.status === 'disabled' && row.enabled === false, 'disabled plugin is marked disabled');
    ok(row.setting === 'dshPanel.installClipboardPlugin', 'the controlling setting is named');
    ok(report.summary.problems === 0 && report.summary.disabled === 1 && report.summary.ok === 5, 'disabled plugin excluded from problems and OK counts');
    text = I.formatBundledPluginReport(report, null);
    ok(text.includes('[SKIPPED] ' + I.CLIPBOARD_PLUGIN_NAME), 'formatted report marks the plugin as SKIPPED');
    ok(text.includes('disabled by dshPanel.installClipboardPlugin'), 'formatted report names the disabling setting');
    ok(text.includes('may still be loaded by DSH'), 'report notes that an existing profile copy can still be loaded');
    delete configValues['dshPanel.installClipboardPlugin'];
    fs.mkdirSync(path.join(clipboardVendorDir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(clipboardVendorDir, 'lib', 'index.js'), clipboardSaved, 'utf8');
    await I.ensureClipboardPlugin(profileDir);
    configValues['dshPanel.workspaceFileLinkAction'] = 'off';
    report = await I.collectBundledPluginReport();
    row = report.results.find((r) => r.name === I.FILE_LINK_PLUGIN_NAME);
    ok(row.status === 'disabled' && row.setting === 'dshPanel.workspaceFileLinkAction', 'workspaceFileLinkAction=off disables the file-links plugin');
    delete configValues['dshPanel.workspaceFileLinkAction'];

    console.log('[7] command handler writes the report to the output channel');
    fs.writeFileSync(hostEntry, originalHost + '\n// stale local edit\n', 'utf8');
    infos.length = 0;
    warnings.length = 0;
    report = await I.diagnoseBundledPlugins();
    ok(outputChannels.length === 1 && outputChannels[0].name === 'DSH Bundled Plugins', 'output channel "DSH Bundled Plugins" is created');
    ok(outputChannels[0].content.includes('DSH Bundled Plugins Diagnostic'), 'channel contains the diagnostic header');
    ok(outputChannels[0].content.includes('[PROBLEM] ' + I.CLIPBOARD_PLUGIN_NAME), 'channel contains the problem entry');
    ok(outputChannels[0].shown === 1 && outputChannels[0].cleared === 1, 'channel is cleared and revealed');
    ok(warnings.length === 1 && warnings[0].includes('1 problem(s) found in 6 plugin(s)'), 'warning notification summarizes the problems');
    ok(report.summary.problems === 1, 'command returns the collected report');
    fs.rmSync(clipboardVendor, { recursive: true, force: true });
    fs.rmSync(path.join(profileDir, 'node_modules', I.CLIPBOARD_PLUGIN_NAME), { recursive: true, force: true });
    await I.ensureClipboardPlugin(profileDir);
    report = await I.diagnoseBundledPlugins();
    ok(report.summary.problems === 0, 'after repair the command reports no problems');
    ok(infos.some((m) => m.includes('all 6 enabled plugin(s) are installed and up to date')), 'info notification summarizes the clean state');
    ok(outputChannels[0].content.includes('All enabled bundled plugins are installed and match the files shipped with this extension.'), 'channel shows the clean verdict');

    console.log('\nAll passed: ' + passed + ' assertions ✓');
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
  process.exit(0);
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
