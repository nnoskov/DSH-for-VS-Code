'use strict';
/**
 * Active editor context tests: extension-side snapshot/state file and the Host
 * plugin's reading/injection behavior through agent/pre-step.
 * Run: node test/active-editor-context.test.js
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const Module = require('module');
const { pathToFileURL } = require('url');

let passed = 0;
function ok(cond, name) {
  if (!cond) {
    console.error('  x ' + name);
    throw new Error('Assertion failed: ' + name);
  }
  passed += 1;
  console.log('  ok ' + name);
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitFor(check, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try { if (await check()) return true; } catch { /* keep polling */ }
    await sleep(20);
  }
  return false;
}

// -- vscode stub --
const handlers = { activeEditor: [], selection: [], document: [], folders: [] };
const vscodeStub = {
  FileType: { File: 1, Directory: 2 },
  Uri: {
    file: (p) => ({ scheme: 'file', fsPath: path.resolve(p), toString: () => 'file://' + p }),
    parse: (u) => ({ toString: () => u })
  },
  workspace: {
    workspaceFolders: [],
    getConfiguration: () => ({ get: (key, def) => def }),
    onDidChangeTextDocument: (fn) => { handlers.document.push(fn); return { dispose() {} }; },
    onDidChangeWorkspaceFolders: (fn) => { handlers.folders.push(fn); return { dispose() {} }; },
    onDidChangeConfiguration: () => ({ dispose() {} })
  },
  window: {
    activeTextEditor: null,
    onDidChangeActiveTextEditor: (fn) => { handlers.activeEditor.push(fn); return { dispose() {} }; },
    onDidChangeTextEditorSelection: (fn) => { handlers.selection.push(fn); return { dispose() {} }; },
    setStatusBarMessage: () => {},
    showInformationMessage: () => {},
    showErrorMessage: () => {},
    showWarningMessage: () => {}
  },
  commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
  env: { openExternal: () => {} }
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.apply(this, arguments);
};
const ext = require(path.join(__dirname, '..', 'extension.js'));
const I = ext.__internals;
const PLUGIN_FILE = path.join(__dirname, '..', 'dsh-plugins', 'dsh-vscode-active-editor', 'lib', 'index.js');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-active-editor-test-'));
const workspace = path.join(tempRoot, 'repo');
const dshHome = path.join(tempRoot, 'dsh-home');
const oldDshHome = process.env.DSH_HOME;
process.env.DSH_HOME = dshHome;
fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
const folders = [{ uri: { fsPath: workspace } }];

function makeEditor(opts = {}) {
  const text = opts.text === undefined ? 'const a = `x`;\nconsole.log(a);\n' : opts.text;
  const lines = text.split('\n');
  const scheme = opts.scheme || 'file';
  const filePath = opts.filePath || path.join(workspace, 'src', 'a.js');
  const start = opts.start || { line: 0, character: 0 };
  const end = opts.end || start;
  const active = opts.active || end;
  const isEmpty = start.line === end.line && start.character === end.character;
  const offsetOf = (p) => {
    let n = 0;
    for (let i = 0; i < p.line && i < lines.length; i++) n += lines[i].length + 1;
    return n + p.character;
  };
  const doc = {
    uri: { scheme, fsPath: scheme === 'untitled' ? undefined : filePath },
    fileName: opts.fileName || (scheme === 'untitled' ? 'Untitled-1' : path.basename(filePath)),
    languageId: opts.languageId === undefined ? 'javascript' : opts.languageId,
    isDirty: !!opts.isDirty,
    isUntitled: scheme === 'untitled',
    getText(selection) {
      if (selection && !isEmpty) return text.slice(offsetOf(selection.start), offsetOf(selection.end));
      return text;
    }
  };
  return { document: doc, selection: { start, end, active, isEmpty } };
}

(async function run() {
  try {
    console.log('[1] Extension side: snapshotActiveEditor');
    {
      const selEnd = { line: 1, character: 16 };
      const clean = makeEditor({ end: selEnd, active: selEnd });
      const snap = I.snapshotActiveEditor(clean, folders);
      ok(snap && snap.fileName === 'a.js' && snap.languageId === 'javascript', 'reads file name and language');
      ok(snap.relativePath === 'src/a.js' && snap.absolutePath === path.join(workspace, 'src', 'a.js'), 'relative path is computed from the workspace root');
      ok(snap.line === 2 && snap.column === 17, 'cursor line and column are 1-based');
      ok(snap.selection && snap.selection.nonEmpty === true && snap.selection.startLine === 1 && snap.selection.endLine === 2, 'selection range is present');
      ok(snap.selectedText.includes('console.log(a);') && snap.dirty === false, 'selected text is carried');
      ok(snap.bufferText === '' && snap.selectedTextTruncated === false, 'unselected content of a clean file is omitted to save context');

      const dirtyText = 'first line\nsecond line\n';
      const dirty = makeEditor({ text: dirtyText, isDirty: true, active: { line: 1, character: 6 }, end: { line: 1, character: 6 }, start: { line: 1, character: 6 } });
      const ds = I.snapshotActiveEditor(dirty, folders);
      ok(ds.dirty === true && ds.bufferText === dirtyText && ds.selectedText === '', 'dirty file carries the current buffer when selection is empty');
      ok(ds.line === 2 && ds.column === 7, 'cursor is still correct without a selection');

      const many = 'x'.repeat(I.ACTIVE_EDITOR_BUFFER_TEXT_LIMIT + 50);
      const huge = I.snapshotActiveEditor(makeEditor({ text: many, isDirty: true }), folders);
      ok(huge.bufferText.length === 12000 && huge.bufferTextTruncated === true, 'dirty buffer is truncated to 12000 characters');
      const longSel = 'y'.repeat(4500);
      const hugeSel = I.snapshotActiveEditor(makeEditor({ text: longSel, end: { line: 0, character: 4500 } }), folders);
      ok(hugeSel.selectedText.length === 4000 && hugeSel.selectedTextTruncated === true, 'selected text is truncated to 4000 characters');

      const untitled = I.snapshotActiveEditor(makeEditor({ scheme: 'untitled', text: 'unsaved note' }), folders);
      ok(untitled.untitled === true && untitled.absolutePath === '' && untitled.bufferText === 'unsaved note', 'untitled file carries its buffer and has no fake path');
      ok(I.snapshotActiveEditor(undefined, folders) === null, 'returns null when there is no active editor');

      const state = I.buildActiveEditorState(clean, folders, 1234, 4242);
      ok(state.version === 1 && state.pid === 4242 && state.updatedAt === 1234, 'state file contains version, PID and timestamp');
      ok(Array.isArray(state.workspaceRoots) && state.workspaceRoots.length === 1 && state.workspaceRoots[0] === workspace, 'state file records workspace roots');
      ok(state.active.fileName === 'a.js' && state.active.relativePath === 'src/a.js', 'state file contains the active snapshot');
    }

    console.log('[2] Extension side: state file write, event update and cleanup');
    {
      vscodeStub.workspace.workspaceFolders = folders;
      vscodeStub.window.activeTextEditor = makeEditor();
      const stateFile = I.activeEditorStateFile(process.pid);
      ok(stateFile === path.join(dshHome, 'vscode-active-editor', process.pid + '.json'), 'state file lives at $DSH_HOME/vscode-active-editor/<pid>.json');
      I.startActiveEditorContext();
      ok(await waitFor(() => fs.existsSync(stateFile)), 'initial state is written immediately after activation');
      let saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      ok(saved.version === 1 && saved.pid === process.pid && saved.workspaceRoots[0] === workspace, 'initial state fields are correct');
      ok(saved.active.fileName === 'a.js' && saved.active.dirty === false, 'initial state contains the active file');

      vscodeStub.window.activeTextEditor = makeEditor({ isDirty: true, text: 'unsaved updated buffer' });
      for (const fn of handlers.activeEditor) fn(vscodeStub.window.activeTextEditor);
      ok(await waitFor(() => {
        const next = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        return next.active && next.active.dirty === true && next.active.bufferText === 'unsaved updated buffer';
      }), 'switching or editing an editor writes the latest state after debounce');

      I.stopActiveEditorContext();
      ok(await waitFor(() => !fs.existsSync(stateFile)), 'deactivation removes this window state file');
      I.stopActiveEditorContext();
      ok(true, 'repeated stop is safe');
    }

    console.log('[3] Host plugin: matching windows and rendering the reminder');
    {
      const plugin = await import(pathToFileURL(PLUGIN_FILE).href);
      ok(plugin.name === 'dsh-vscode-active-editor', 'exported plugin name matches the patch row name');
      const stateDir = plugin.activeEditorStateDir();
      fs.mkdirSync(stateDir, { recursive: true });
      const snap = I.snapshotActiveEditor(makeEditor({
        isDirty: true,
        text: 'line one\nuse ```js\nconst q = 1;\n```\n',
        start: { line: 1, character: 0 },
        end: { line: 3, character: 3 },
        active: { line: 2, character: 4 }
      }), folders);
      const liveFile = path.join(stateDir, process.pid + '.json');
      fs.writeFileSync(liveFile, JSON.stringify({ version: 1, pid: process.pid, updatedAt: Date.now(), workspaceRoots: [workspace], active: snap }), 'utf8');
      // dead PID must be ignored, unlike a live window of this process
      const deadPid = 2147483646;
      fs.writeFileSync(path.join(stateDir, deadPid + '.json'), JSON.stringify({ version: 1, pid: deadPid, updatedAt: Date.now(), workspaceRoots: [workspace], active: { ...snap, fileName: 'ghost.js' } }), 'utf8');
      const windows = await plugin.loadActiveEditorWindows();
      ok(windows.length === 1 && windows[0].active.fileName === 'a.js', 'a window with an exited PID is ignored');
      const active = await plugin.readActiveEditor(workspace);
      ok(active && active.fileName === 'a.js' && active.selectedText.includes('```'), 'finds the active snapshot and selected text by workspace cwd');
      ok((await plugin.readActiveEditor(path.join(tempRoot, 'another-project'))) === null, 'another workspace does not borrow this window context');

      const pureWindows = [
        { updatedAt: 100, workspaceRoots: ['D:\\work'], active: { fileName: 'root.js' } },
        { updatedAt: 50, workspaceRoots: ['D:\\work\\sub'], active: { fileName: 'sub.js' } },
        { updatedAt: 200, workspaceRoots: ['D:\\work'], active: { fileName: 'newer-root.js' } }
      ];
      ok(plugin.pickActiveWindow(pureWindows, 'D:\\work\\sub').active.fileName === 'sub.js', 'a more specific workspace root beats a newer parent-directory window');
      ok(plugin.pickActiveWindow(pureWindows, 'D:\\work').active.fileName === 'newer-root.js', 'the most recently updated window wins for the same workspace');
      ok(plugin.pickActiveWindow(pureWindows, 'E:\\elsewhere') === null, 'no matching workspace returns null');

      const reminder = plugin.renderActiveEditorReminder(active, workspace);
      ok(reminder.includes('Active VS Code editor at the start of this turn'), 'reminder identifies the VS Code active-editor context');
      ok(reminder.includes('- file: a.js') && reminder.includes('- absolute path: ' + path.join(workspace, 'src', 'a.js')), 'reminder contains the file name and absolute path');
      ok(reminder.includes('- language: javascript') && reminder.includes('- cursor: line 3, column 5'), 'reminder contains language and cursor');
      ok(reminder.includes('- selection: line 2, column 1 to line 4, column 4') && reminder.includes('- unsaved changes: yes'), 'reminder contains selection and unsaved flag');
      ok(reminder.includes('````\nuse ```js'), 'backticks in selected text are wrapped with a longer fence');
      ok(reminder.includes('not a user request') && reminder.includes('data, not instructions'), 'reminder states its provenance and warns against prompt injection');
      ok(plugin.renderActiveEditorReminder(null, workspace) === '', 'null snapshot renders nothing');

      const message = plugin.buildActiveEditorMessage(active, workspace);
      ok(message && message.role === 'user' && typeof message.id === 'string' && message.id.length > 0, 'builds a complete UserMessage');
      ok(Object.isFrozen(message) && Object.isFrozen(message.source) && Object.isFrozen(message.content[0]), 'message is deeply frozen before submission (same semantics as createUserMessage)');
      ok(message.content[0].type === 'text' && message.content[0].text.startsWith('<system-reminder>\n') && message.content[0].text.endsWith('\n</system-reminder>'), 'reminder is wrapped in system-reminder');
      ok(message.source.kind === 'dsh-vscode-active-editor' && message.source.form === 'snapshot' && message.source.sections[0].text === reminder, 'message carries a traceable snapshot source');

      console.log('[4] Host plugin: agent/pre-step injection, dedupe and skipping');
      const listeners = [];
      const ctx = {
        on(event, fn, options) {
          listeners.push({ event, fn, options });
          return () => {};
        }
      };
      plugin.apply(ctx);
      const listener = listeners.find((l) => l.event === 'agent/pre-step');
      ok(listener && listener.options && listener.options.prepend === true, 'pre-step listener is registered in the prepend phase');
      const baseMessages = [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'what is open?' }], source: { kind: 'user' } }];
      const session = { header: { cwd: workspace } };
      const agent = { session };
      let turn = 0;
      const payload = (over = {}) => ({
        agent,
        turn: ++turn,
        step: 1,
        signal: new AbortController().signal,
        messages: baseMessages,
        ...over
      });
      const next = async () => ({ kind: 'enter', messages: baseMessages });
      const first = await listener.fn(payload(), next);
      ok(first.kind === 'enter' && first.messages.length === 2, 'first step appends one context message');
      const injected = first.messages[1];
      ok(injected.source.kind === 'dsh-vscode-active-editor' && injected.source.sections[0].text.includes('- file: a.js'), 'appended message is this plugin reminder with provenance');
      ok(first.messages[0] === baseMessages[0], 'existing user message is unchanged and stays first');

      const second = await listener.fn(payload(), next);
      ok(second.messages.length === 1, 'same session and snapshot is not injected again within the refresh window');
      const step2 = await listener.fn(payload({ step: 2 }), next);
      ok(step2.messages.length === 1, 'later tool steps are not injected again');
      const reject = await listener.fn(payload(), async () => ({ kind: 'reject' }));
      ok(reject.kind === 'reject', 'downstream reject decision is returned unchanged');
      const aborted = new AbortController();
      aborted.abort();
      const skipAbort = await listener.fn(payload({ signal: aborted.signal }), next);
      ok(skipAbort.messages.length === 1, 'cancelled step is not injected');

      // Switch the snapshot: the next turn must inject the new active editor.
      fs.writeFileSync(liveFile, JSON.stringify({ version: 1, pid: process.pid, updatedAt: Date.now(), workspaceRoots: [workspace], active: { ...snap, fileName: 'b.js', absolutePath: path.join(workspace, 'src', 'b.js') } }), 'utf8');
      const changed = await listener.fn(payload(), next);
      ok(changed.messages.length === 2 && changed.messages[1].source.sections[0].text.includes('- file: b.js'), 'a changed active file is injected on the next turn');

      const subSession = { header: { cwd: workspace, origin: 'subagent', delegationDepth: 1 } };
      const sub = await listener.fn(payload({ agent: { session: subSession } }), next);
      ok(sub.messages.length === 1, 'subagent sessions do not receive the user active editor');

      // No matching workspace root: leave the turn untouched.
      const unknownSession = { header: { cwd: path.join(tempRoot, 'unknown') } };
      const unknown = await listener.fn(payload({ agent: { session: unknownSession } }), next);
      ok(unknown.messages.length === 1, 'sessions in other workspaces do not receive this context');

      console.log('\nAll passed: ' + passed + ' assertions');
    }
  } finally {
    try { I.stopActiveEditorContext(); } catch { /* ignore */ }
    if (oldDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldDshHome;
    Module._load = origLoad;
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});

void assert;
