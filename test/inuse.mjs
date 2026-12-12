/**
 * Offline check for the "unplug the running plugin first" path.
 *
 * Real DSH refuses `updateBundle` with `bundle-in-use` while a bundle's row is
 * still carried by a mounted loader entry. That refusal is the exact thing this
 * test stubs: `alpha` and `beta` are marked live, `delta` is not.
 *
 * Run: node test/inuse.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-inuse-'));
process.env.DSH_HOME = home;

const { apply } = await import(new URL('../index.js', import.meta.url).href);

const bundles = [
  {
    name: 'alpha',
    installed: true,
    update: 'registry',
    version: '1.0.0',
    enabled: true,
    meta: { title: '阿尔法' },
    rows: [{ rowId: 'alpha#0', moduleName: 'alpha', entryId: 'include:alpha#0' }],
  },
  {
    name: 'beta',
    installed: true,
    update: 'registry',
    version: '1.0.0',
    enabled: true,
    meta: { title: '贝塔' },
    rows: [{ rowId: 'beta#0', moduleName: 'beta', entryId: 'include:beta#0' }],
  },
  {
    name: 'delta',
    installed: true,
    update: 'registry',
    version: '1.0.0',
    enabled: true,
    meta: { title: '德尔塔' },
    rows: [{ rowId: 'delta#0', moduleName: 'delta' }],
  },
];

const versionsFor = {
  alpha: [{ version: '1.1.0', bundle: true, tags: ['latest'] }],
  beta: [{ version: '1.1.0', bundle: true, tags: ['latest'] }],
  delta: [{ version: '1.1.0', bundle: true, tags: ['latest'] }],
};

/** Every call the plugin makes, in order — that order is half the contract. */
const calls = [];
let progressListener = null;
/** Which loader entries exist; `beta`'s entry exists but has no mounted fiber. */
let loaderEntries = [
  { id: 'include:alpha#0', options: { name: 'alpha' }, fiber: { uid: 1 } },
  { id: 'include:beta#0', options: { name: 'beta' }, fiber: null },
];

const pluginManager = {
  async listBundles() {
    calls.push(['listBundles']);
    return bundles;
  },
  async listVersions(name) {
    const versions = versionsFor[name] ?? [];
    return { status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org', attempts: [], versions, omitted: 0 };
  },
  async updateBundle(name, version, options) {
    calls.push(['updateBundle', name, version]);
    // The real refusal depends on the row still being mounted — the stub keeps
    // that truth in the loader list, so switching it off is what unblocks it.
    if (!loaderEntries.some((entry) => entry.options.name === name && entry.fiber)) {
      /* nothing is mounted: the replace is allowed */
    } else {
      const error = new Error('bundle-in-use: ' + name + ' is still mounted');
      error.code = 'bundle-in-use';
      throw error;
    }
    if (progressListener) progressListener({ requestId: options.requestId, step: 'installing' });
    return { from: '1.0.0', to: version, step: 'install', result: { changed: true, application: 'applied', stage: 'install', target: name } };
  },
  async setBundleEnabled(name, enabled) {
    calls.push(['setBundleEnabled', name, enabled]);
    // The real call rewrites the profile manifest first, so the bundle's own
    // `enabled` flag changes even on the paths that do not apply live.
    const bundle = bundles.find((item) => item.name === name);
    if (bundle) bundle.enabled = enabled;
    const entry = loaderEntries.find((item) => item.options.name === name);
    if (entry) entry.fiber = enabled ? { uid: 1 } : null;
    return { application: 'applied', changed: true };
  },
  /** Entry-level switch: what the Plugins page's own toggle calls. */
  async setPluginEnabled(entryId, enabled) {
    calls.push(['setPluginEnabled', ...(Array.isArray(entryId) ? entryId : [entryId]), enabled]);
    const ids = Array.isArray(entryId) ? entryId : [entryId];
    for (const id of ids) {
      const entry = loaderEntries.find((item) => item.id === id);
      if (!entry) continue;
      entry.fiber = enabled ? { uid: 1 } : null;
    }
    return { application: 'applied', changed: true };
  },
};

let registered = null;
const ctx = {
  pluginManager,
  webServer: {
    register(options) {
      registered = options;
      return () => {
        registered = null;
      };
    },
  },
  get(name) {
    if (name !== 'loader') return undefined;
    return { entries: () => loaderEntries };
  },
  on(event, listener) {
    if (event === 'plugin-manager/update-state') progressListener = listener;
    return () => {};
  },
  effect(fn) {
    const dispose = fn();
    return typeof dispose === 'function' ? dispose : () => {};
  },
};

apply(ctx);
if (!registered) throw new Error('webServer.register was not called');

function fakeRes() {
  const out = { status: 0, body: null };
  const res = {
    writeHead(status) {
      out.status = status;
    },
    end(text) {
      out.body = JSON.parse(text);
    },
    destroy() {},
  };
  return { res, out };
}

async function call(method, url, body) {
  const { res, out } = fakeRes();
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:58204' },
    on(event, listener) {
      if (event === 'data' && body !== undefined) listener(Buffer.from(JSON.stringify(body)));
      if (event === 'end') listener();
      return this;
    },
    destroy() {},
  };
  await registered.handler(req, res);
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function state() {
  const answer = await call('GET', '/api/batch-update/state');
  return answer.body.data;
}
async function waitIdle(label, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const snap = await state();
    if (snap.update.status !== 'running') return snap;
    await sleep(25);
  }
  throw new Error('timeout waiting for ' + label);
}

// The round re-checks by itself and empties ; the outcome lives in lastRound.
const resultsOf = (state) => (state.lastRound?.results ?? []).concat(state.results);
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + detail : ''));
}

// 1. a check fills the list
await call('POST', '/api/batch-update/check', {});
let started = Date.now();
while (Date.now() - started < 8000) {
  const snap = await state();
  if (snap.check.status !== 'running') break;
  await sleep(25);
}
let snap = await state();
check('check listed three', snap.items.length === 3, snap.items.map((i) => i.name).join(','));
check('autoDisable defaults off', snap.settings.autoDisableInUse === false);

// 2. preflight names only what is actually mounted (alpha), not the idle row (beta)
let answer = await call('POST', '/api/batch-update/preflight', { names: ['alpha', 'beta', 'delta'] });
check('preflight 200', answer.status === 200);
const inUse = answer.body.data.inUse.map((entry) => entry.name);
check('preflight finds the mounted bundle only', inUse.join(',') === 'alpha', inUse.join(','));
check('preflight carries plugin names', (answer.body.data.inUse[0]?.plugins ?? []).includes('alpha'));

// 3. without allowDisable a running bundle is skipped, and nothing is switched off
calls.length = 0;
await call('POST', '/api/batch-update/update', { names: ['alpha'] });
snap = await waitIdle('skip round');
const skip = resultsOf(snap).find((result) => result.name === 'alpha');
check('running bundle skipped', skip?.status === 'failed', JSON.stringify(skip));
check('skip explains itself', /正在运行/.test(skip?.message ?? ''), skip?.message);
const switchCalls = (list) => list.filter((c) => c[0] === 'setPluginEnabled' || c[0] === 'setBundleEnabled');
check('skip touches no switch', switchCalls(calls).length === 0, JSON.stringify(calls));

// 4. with allowDisable: off → update → on, in that order, through the entry
calls.length = 0;
await call('POST', '/api/batch-update/update', { names: ['alpha'], allowDisable: true });
snap = await waitIdle('allowed round');
const done = resultsOf(snap).find((result) => result.name === 'alpha');
const order = calls.filter((c) => c[0] === 'setPluginEnabled' || c[0] === 'updateBundle');
check('allowed update succeeded', done?.status === 'ok', JSON.stringify(done));
check(
  'entry switched off, updated, switched back on in order',
  order.map((c) => (c[0] === 'updateBundle' ? 'update' : String(c[2]))).join('>') === 'false>update>true',
  JSON.stringify(order),
);
check('the unplug went through the entry, not the bundle', switchCalls(calls).every((c) => c[0] === 'setPluginEnabled'), JSON.stringify(calls));
check('nothing left disabled', snap.update.disabledNames.length === 0 && snap.update.disabledEntries.length === 0);
check('all bundles enabled afterwards', bundles.every((bundle) => bundle.enabled !== false), JSON.stringify(bundles.map((b) => [b.name, b.enabled])));
check('the row that was switched off is mounted again', (loaderEntries.find((entry) => entry.id === 'include:alpha#0')?.fiber ?? null) !== null);

// 5. an idle bundle never triggers the off/on dance
calls.length = 0;
await call('POST', '/api/batch-update/update', { names: ['delta'], allowDisable: true });
snap = await waitIdle('idle round');
check('idle bundle updated without switching', switchCalls(calls).length === 0, JSON.stringify(calls));
check('idle bundle result ok', resultsOf(snap).find((r) => r.name === 'delta')?.status === 'ok');

// 6. if the update itself fails, the plugin still comes back on
loaderEntries = [{ id: 'include:beta#0', options: { name: 'beta' }, fiber: { uid: 2 } }];
const failing = pluginManager.updateBundle;
pluginManager.updateBundle = async (name, version, options) => {
  calls.push(['updateBundle', name, version]);
  throw new Error('安装过程出错，已自动回滚');
};
calls.length = 0;
await call('POST', '/api/batch-update/update', { names: ['beta'], allowDisable: true });
snap = await waitIdle('failing round');
pluginManager.updateBundle = failing;
const failedOrder = calls.filter((c) => c[0] === 'setPluginEnabled' || c[0] === 'updateBundle');
check('failed update re-enabled the plugin', failedOrder.map((c) => (c[0] === 'updateBundle' ? 'update' : String(c[2]))).join('>') === 'false>update>true', JSON.stringify(failedOrder));
check('failed round reports failure', resultsOf(snap).find((r) => r.name === 'beta')?.status === 'failed');
check('failed round cleared the disabled list', snap.update.disabledNames.length === 0 && snap.update.disabledEntries.length === 0);

// 6b. a host without the entry switch falls back to the bundle switch, and still
// switches it back on — even though that path only rewrites the manifest.
const entrySwitch = pluginManager.setPluginEnabled;
delete pluginManager.setPluginEnabled;
loaderEntries = [{ id: 'include:alpha#0', options: { name: 'alpha' }, fiber: { uid: 3 } }];
bundles[0].enabled = true;
calls.length = 0;
await call('POST', '/api/batch-update/update', { names: ['alpha'], allowDisable: true });
snap = await waitIdle('fallback round');
pluginManager.setPluginEnabled = entrySwitch;
const fallbackOrder = calls.filter((c) => c[0] === 'setBundleEnabled' || c[0] === 'updateBundle');
check(
  'no entry switch: bundle off, update, bundle on',
  fallbackOrder.map((c) => (c[0] === 'updateBundle' ? 'update' : String(c[2]))).join('>') === 'false>update>true',
  JSON.stringify(fallbackOrder),
);
check('fallback round left the bundle enabled', bundles[0].enabled === true);
check('fallback round cleared the disabled list', snap.update.disabledNames.length === 0);

// 6c. a fallback switch that refuses to apply still gets written back: the manifest
// was already rewritten, so leaving it off would hide the plugin on the next start.
delete pluginManager.setPluginEnabled;
const bundleSwitch = pluginManager.setBundleEnabled;
pluginManager.setBundleEnabled = async (name, enabled) => {
  calls.push(['setBundleEnabled', name, enabled]);
  if (!enabled) return { application: 'restart-required', changed: true, restartReason: 'package-moved' };
  bundles[0].enabled = true;
  return { application: 'applied', changed: true };
};
calls.length = 0;
await call('POST', '/api/batch-update/update', { names: ['alpha'], allowDisable: true });
snap = await waitIdle('restart-required round');
pluginManager.setBundleEnabled = bundleSwitch;
pluginManager.setPluginEnabled = entrySwitch;
const stuck = resultsOf(snap).find((r) => r.name === 'alpha');
check('restart-required fallback skips instead of crashing', stuck?.status === 'failed', JSON.stringify(stuck));
check('restart-required fallback says a restart is needed', /重启/.test(stuck?.message ?? ''), stuck?.message);
check('restart-required fallback switched the bundle back on', bundles[0].enabled === true);
check('restart-required fallback cleared the disabled list', snap.update.disabledNames.length === 0, JSON.stringify(snap.update.disabledNames));

// 7. the remembered answer is a persisted setting
answer = await call('POST', '/api/batch-update/settings', { autoDisableInUse: true });
// 8. the id alone is enough: a mounted entry whose name differs still blocks
loaderEntries = [{ id: 'include:delta#0', options: { name: 'delta-alias' }, fiber: { uid: 7 } }];
bundles[2].rows = [{ rowId: 'delta#0', moduleName: 'delta', entryId: 'include:delta#0' }];
answer = await call('POST', '/api/batch-update/preflight', { names: ['delta'] });
check('entry id alone marks a row live', answer.body.data.inUse.map((e) => e.name).join(',') === 'delta', JSON.stringify(answer.body.data));

// 9. rows shaped as plain strings must not crash the probe, and must not claim to be live
loaderEntries = [];
answer = await call('POST', '/api/batch-update/preflight', { names: ['alpha', 'beta', 'delta'] });
check('string rows are harmless', answer.status === 200 && answer.body.data.inUse.length === 0, JSON.stringify(answer.body.data));

// 10. the read-only diag route explains what the host sees
const diag = await call('GET', '/api/batch-update/diag');
check('diag reports loader readability', diag.body.data.loaderReadable === true);
check('diag lists rows with entry ids', JSON.stringify(diag.body.data.bundles.find((b) => b.name === 'alpha')?.rows ?? []).includes('include:alpha#0'));

const saved = await call('POST', '/api/batch-update/settings', { autoDisableInUse: true });
check('remember answer persists', saved.body.data.settings.autoDisableInUse === true);
answer = await call('POST', '/api/batch-update/settings', { autoDisableInUse: 'yes' });
check('non-boolean refused', answer.body.data.settings.autoDisableInUse === true);

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} in-use checks passed`);
if (failed.length > 0) {
  console.log('FAILED: ' + failed.map((result) => result.name).join('; '));
  process.exitCode = 1;
}
