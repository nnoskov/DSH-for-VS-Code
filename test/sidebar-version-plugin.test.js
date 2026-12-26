'use strict';
/**
 * dsh-sidebar-version browser-half regression test.
 * Run: node test/sidebar-version-plugin.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0;
function ok(cond, name) {
  if (!cond) {
    console.error('  ✗ ' + name);
    throw new Error('Assertion failed: ' + name);
  }
  passed += 1;
  console.log('  ✓ ' + name);
}

const PLUGIN_DIR = path.join(__dirname, '..', 'dsh-plugins', 'dsh-sidebar-version');
const CLIENT_FILE = path.join(PLUGIN_DIR, 'client.js');
const source = fs.readFileSync(CLIENT_FILE, 'utf8');
const CURRENCY_KEY = 'dsh.sidebar-version.balance-currency';

function loadBundledPlugin(storage = {}, options = {}) {
  let definition;
  let brandComponent;
  const localStorage = {
    getItem(key) {
      if (options.throwStorage) throw new Error('storage disabled');
      return Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : null;
    },
    setItem(key, value) {
      storage[key] = String(value);
    },
  };
  const sandbox = {
    window: {
      __ModuleLoader__: { load(value) { definition = value; } },
      __DSH_BOOT__: { release: { version: '0.4.0-alpha.1' } },
      localStorage,
    },
  };
  vm.runInNewContext(source, sandbox, { filename: CLIENT_FILE });
  ok(definition !== undefined, 'client bundle registers with ModuleLoader');
  ok(definition.id === '@local/dsh-sidebar-version', 'client bundle id matches package name');

  const react = {
    createElement(type, props, ...children) {
      const node = { type, props: props || {}, children };
      if (node.props.ref && typeof node.props.ref === 'object') node.props.ref.current = node;
      return node;
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot();
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}];
    },
    useRef(initial) {
      return { current: initial };
    },
    useEffect() {},
  };
  const plugin = definition.factory((id) => {
    if (id === 'react') return react;
    throw new Error('unexpected require: ' + id);
  });
  plugin.apply({
    effect() {},
    slots: {
      inject(_name, callback) { callback(); },
      register(_options, component) { brandComponent = component; return () => {}; },
    },
  });
  ok(typeof brandComponent === 'function', 'plugin registers the sidebar brand component');

  const root = brandComponent();
  ok(root.type === 'span' && root.props['data-dsh-sidebar-version'] === '', 'brand renders the plugin root marker');
  const wordmark = root.children[0];
  const stack = root.children[1];
  const balanceComponent = root.children[2];
  ok(typeof balanceComponent.type === 'function', 'brand includes the balance component');
  const balance = balanceComponent.type();
  return { root, wordmark, stack, balance };
}

(function run() {
  console.log('[1] USD (dollar) is the default balance currency');
  const empty = loadBundledPlugin();
  ok(empty.balance.children[0] === '$…', 'no saved preference renders USD');
  ok(empty.balance.props['data-dsh-sidebar-balance'] === 'USD', 'balance data attribute is USD');
  ok(empty.balance.props.title.includes('switch to ¥'), 'first click switches from USD to CNY');

  const savedUsd = loadBundledPlugin({ [CURRENCY_KEY]: 'USD' });
  ok(savedUsd.balance.children[0] === '$…', 'saved USD is kept');

  const savedCny = loadBundledPlugin({ [CURRENCY_KEY]: 'CNY' });
  ok(savedCny.balance.children[0] === '¥…', 'explicitly selected CNY is respected');
  ok(savedCny.balance.props.title.includes('switch to $'), 'first click from CNY switches to USD');

  const invalid = loadBundledPlugin({ [CURRENCY_KEY]: 'EUR' });
  ok(invalid.balance.children[0] === '$…', 'unknown saved currency falls back to USD');

  const blocked = loadBundledPlugin({}, { throwStorage: true });
  ok(blocked.balance.children[0] === '$…', 'unavailable storage still defaults to USD');

  console.log('[2] Narrow sidebar keeps the balance in the flex row');
  const { root, wordmark, stack, balance } = empty;
  ok(root.props.style.gap === '4px', 'brand uses compact flex gaps');
  ok(root.props.style.flex === '0 1 auto' && root.props.style.minWidth === 0 && root.props.style.maxWidth === '100%', 'brand row can shrink within its slot');
  ok(wordmark.props['data-dsh-sidebar-wordmark'] === '', 'wordmark has a dedicated shrink target');
  ok(wordmark.props.style.width === '96px' && wordmark.props.style.minWidth === 0 && wordmark.props.style.flex === '0 1 auto', 'wordmark can shrink below its natural 96px width');
  ok(wordmark.props.style.overflow === 'hidden', 'shrunken wordmark is clipped to its flex box');
  ok(stack.props.style.minWidth === '52px' && stack.props.style.width === undefined, 'badge/version stack sizes to the full version text');
  ok(balance.props.style.flex === '0 0 auto' && balance.props.style.minWidth === 0, 'balance stays in normal flex flow at its intrinsic width');
  ok(balance.props.style.position === undefined && balance.props.style.right === undefined, 'balance is not absolutely positioned over other content');
  ok(balance.props.style.overflow === 'hidden' && balance.props.style.textOverflow === 'ellipsis', 'balance degrades with ellipsis rather than overflowing');
  ok(source.includes('[data-dsh-sidebar-wordmark] svg { display: block; width: 100%; height: auto; }'), 'wordmark SVG scales with its flex wrapper');

  console.log('[3] Plugin version is bumped for profile auto-update');
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8'));
  ok(pkg.version === '1.2.1', 'version bumped to 1.2.1 so the extension replaces stale copies');

  console.log('\nAll passed: ' + passed + ' assertions ✓');
})();
