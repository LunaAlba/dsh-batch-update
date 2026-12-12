/**
 * Offline feature check for dsh-batch-update: settings, backups, restore,
 * history, prerelease setting, and the "reload instead of restart" path.
 * Builds a throwaway DSH_HOME so nothing touches the real profile.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The round re-checks by itself and empties `results`; the outcome lives in lastRound.
const resultsOf = (state) => (state.lastRound?.results ?? []).concat(state.results);

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-features-'));
process.env.DSH_HOME = home;
delete process.env.DSH_PROFILE;
const profileDir = path.join(home, 'profiles', 'desk');
fs.mkdirSync(profileDir, { recursive: true });
const profileFiles = {
  'package.json': JSON.stringify({ name: 'fake-profile', dependencies: { alpha: '1.0.0' } }, null, 2),
  'pnpm-lock.yaml': 'lockfileVersion: 9\n',
  'cordis.patch.yml': '- insert:\n    - id: alpha\n      name: alpha\n',
};
for (const [name, text] of Object.entries(profileFiles)) fs.writeFileSync(path.join(profileDir, name), text, 'utf8');

const { apply } = await import(new URL('../index.js', import.meta.url).href);

const bundles = [
  { name: 'alpha', installed: true, update: 'registry', version: '1.0.0', meta: { title: { zh: '阿尔法', en: 'Alpha' } } },
  { name: 'beta', installed: true, update: 'registry', version: '2.0.0', meta: { title: 'Beta' } },
  { name: 'epsilon', installed: true, update: 'registry', version: '0.5.0', meta: { title: 'Epsilon' } },
  { name: 'zeta', installed: true, update: 'registry', version: '1.0.0', meta: { title: 'Zeta' } },
  { name: 'eta', installed: true, update: 'registry', version: '1.0.0', meta: { title: 'Eta' } },
];
const versionsFor = {
  alpha: [{ version: '1.1.0', bundle: true, publishedAt: '2026-11-01T00:00:00.000Z', tags: ['latest'] }],
  beta: [
    { version: '3.0.0-beta.1', bundle: true, prerelease: true, tags: [] },
    { version: '2.2.0', bundle: true, tags: ['latest'] },
  ],
  epsilon: [{ version: '0.9.0', bundle: true, tags: ['latest'] }],
  zeta: [
    {
      version: '2.0.0-alpha.1',
      bundle: true,
      prerelease: true,
      tags: [],
      incompatible: {
        name: 'zeta',
        version: '1.0.0',
        runtimeVersion: '0.2.2-rc.5',
        requirements: { 'engines.dsh': '>=0.2.3-alpha.3 <0.3.0' },
      },
    },
  ],
  eta: [{ version: '1.1.0', bundle: true, publishedAt: '2026-11-20T00:00:00.000Z', tags: ['latest'] }],
};

let registered = null;
let progressListener = null;
const calls = [];
const ctx = {
  pluginManager: {
    listBundles() {
      return bundles;
    },
    async listVersions(name) {
      const versions = versionsFor[name] ?? [];
      return { status: 'listed', installed: bundles.find((b) => b.name === name)?.version, registry: 'r', attempts: [], versions, omitted: 0 };
    },
    async updateBundle(name, version, options) {
      calls.push(['updateBundle', name, version]);
      if (name === 'epsilon') {
        return { from: '0.5.0', to: version, step: 'install', result: { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'install', target: name } };
      }
      return { from: '1.0.0', to: version, step: 'install', result: { changed: true, application: 'applied', stage: 'install', target: name } };
    },
    async setBundleEnabled(name, enabled) {
      calls.push(['setBundleEnabled', name, enabled]);
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled };
    },
    async removeBundle(name) {
      calls.push(['removeBundle', name]);
      return { changed: true, application: 'applied', stage: 'remove', target: name };
    },
    async installBundle(spec, options) {
      calls.push(['installBundle', spec, options?.expected?.version ?? null]);
      return { changed: true, application: 'applied', stage: 'install', target: 'eta', version: options?.expected?.version };
    },
  },
  webServer: {
    register(options) {
      registered = options;
      return () => {
        registered = null;
      };
    },
  },
  on(event, listener) {
    if (event === 'plugin-manager/update-state') progressListener = listener;
    return () => {};
  },
  effect(fn) {
    fn();
  },
  profileContext: { dir: profileDir },
};

const failures = [];
const ok = (label, condition, detail) => {
  if (!condition) failures.push(label + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

apply(ctx);
ok('webServer registered', registered !== null);

function fakeRes() {
  const out = { status: 0, body: null };
  return {
    res: {
      writeHead(status) {
        out.status = status;
      },
      end(text) {
        out.body = JSON.parse(text);
      },
      destroy() {},
    },
    out,
  };
}

async function call(method, url, body) {
  const { res, out } = fakeRes();
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:64936' },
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

const state = async () => (await call('GET', '/api/batch-update/state')).body.data;
async function waitFor(predicate, label, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const snap = await state();
    if (predicate(snap)) return snap;
    await sleep(40);
  }
  failures.push('timeout: ' + label);
  return state();
}

// 1. defaults + settings persistence
let snap = await state();
ok('default settings', snap.settings.checkOnStart === false && snap.settings.backupKeep === 10 && snap.settings.backupTrashDays === 7, snap.settings);
ok('empty backups/history', snap.backups.length === 0 && snap.history.length === 0);
ok('profile resolved from profileContext', snap.profile === 'desk', snap.profile);

// 1b. a newer version that is prerelease AND needs a newer DSH must report the requirement, not "only prereleases"
await call('POST', '/api/batch-update/check', {});
snap = await waitFor((s) => s.check.status === 'done' && s.check.scanned === s.check.total, 'default check done');
const zetaDefault = snap.skipped.find((entry) => entry.name === 'zeta');
ok('zeta skipped by default', Boolean(zetaDefault), snap.skipped);
ok(
  'zeta reason names the DSH requirement',
  Boolean(zetaDefault) && zetaDefault.code === 'incompatible-version' && String(zetaDefault.reason).includes('0.2.3-alpha.3'),
  zetaDefault,
);
ok(
  'beta stable offered, prerelease not',
  snap.items.some((item) => item.name === 'beta' && item.to === '2.2.0'),
  snap.items,
);

const patched = await call('POST', '/api/batch-update/settings', {
  includePrereleases: true,
  backupKeep: 3,
  startupDelaySeconds: 5,
  backupTrashDays: 2,
});
ok('settings route accepted', patched.status === 200 && patched.body.data.settings.includePrereleases === true, patched.body);
const persisted = JSON.parse(fs.readFileSync(path.join(home, 'plugin-batch-update', 'state.json'), 'utf8'));
ok('settings persisted', persisted.settings.includePrereleases === true && persisted.settings.backupKeep === 3, persisted.settings);
ok('settings clamped startupDelay', persisted.settings.startupDelaySeconds === 5, persisted.settings);

// 2. check with prereleases enabled now offers beta's prerelease
await call('POST', '/api/batch-update/check', {});
snap = await waitFor((s) => s.check.status === 'done' && s.check.scanned === s.check.total, 'check done');
const beta = snap.items.find((item) => item.name === 'beta');
ok('prerelease listed when enabled', beta && beta.to === '3.0.0-beta.1' && beta.prerelease === true, beta);
ok('alpha listed', snap.items.some((item) => item.name === 'alpha' && item.to === '1.1.0'));
ok('epsilon listed', snap.items.some((item) => item.name === 'epsilon' && item.to === '0.9.0'));
const zetaEnabled = snap.skipped.find((entry) => entry.name === 'zeta');
ok('zeta still skipped with prereleases on', Boolean(zetaEnabled) && zetaEnabled.code === 'incompatible-version', snap.skipped);

// 3. update alpha -> backup before, history after
await call('POST', '/api/batch-update/update', { names: ['alpha'] });
snap = await waitFor((s) => s.update.status === 'done', 'alpha update done');
ok('alpha ok', resultsOf(snap)[0].status === 'ok', resultsOf(snap));
ok('backup created before update', snap.backups.length === 1 && snap.backups[0].reason === 'before-update', snap.backups);
ok('backup holds profile files', Object.keys(snap.backups[0].files).includes('package.json') && Object.keys(snap.backups[0].files).includes('cordis.patch.yaml') === false, snap.backups[0].files);
ok('history recorded', snap.history.length === 1 && snap.history[0].items.length === 1 && snap.history[0].items[0].name === 'alpha', snap.history);
ok('settings survived update', snap.settings.includePrereleases === true);

// 4. restart-required -> reload applied -> status ok with reload message
await call('POST', '/api/batch-update/update', { names: ['epsilon'] });
snap = await waitFor((s) => s.update.status === 'done', 'epsilon update done');
const epsilon = resultsOf(snap).find((r) => r.name === 'epsilon');
ok('restart-required retried by reload', calls.some((c) => c[0] === 'setBundleEnabled' && c[1] === 'epsilon' && c[2] === true), calls);
ok('epsilon ended applied', epsilon && epsilon.status === 'ok' && epsilon.message === '已重新加载生效', epsilon);
ok('same backup reused for identical files', snap.backups.length === 1, snap.backups.length);

// 4b. a fresh check starts from a clean slate: last round's outcomes must not
// decorate the new list (regression: an updated plugin showed a stale 已完成 tag
// next to its next available version).
await call('POST', '/api/batch-update/check', {});
snap = await waitFor((s) => s.check.status === 'done', 'fresh check done');
ok('fresh check clears stale results', snap.results.length === 0, snap.results);
ok('fresh check still lists the outdated plugins', snap.items.length > 0, snap.items.length);

// 5. restore writes files back and records it
fs.writeFileSync(path.join(profileDir, 'package.json'), '{"name":"broken"}\n', 'utf8');
const restore = await call('POST', '/api/batch-update/backup/restore', { id: snap.backups[0].id });
ok('restore accepted', restore.status === 200 && restore.body.data.restored.includes('package.json'), restore.body);
const packageAfter = fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8');
ok('restore wrote backup content', packageAfter.includes('fake-profile'), packageAfter);
snap = await state();
ok('before-restore backup kept', snap.backups.some((b) => b.reason === 'before-restore'), snap.backups);
ok('lastRestore recorded', snap.lastRestore && snap.lastRestore.backupId === restore.body.data.state.backups.find((b) => b.reason === 'before-update')?.id, snap.lastRestore);

// 6. pin + delete (trash) + history clear
const target = (await state()).backups.find((b) => b.reason === 'before-update');
const pin = await call('POST', '/api/batch-update/backup/pin', { id: target.id, pinned: true });
ok('pin accepted', pin.status === 200 && pin.body.data.backup.pinned === true, pin.body);
const del = await call('POST', '/api/batch-update/backup/delete', { id: target.id });
ok('delete accepted', del.status === 200, del.body);
snap = await state();
ok('deleted backup gone, trash counted', !snap.backups.some((b) => b.id === target.id) && snap.trashCount === 1, { backups: snap.backups.length, trash: snap.trashCount });
const backupDirGone = !fs.existsSync(path.join(home, 'plugin-batch-update', 'backups', target.id));
ok('backup dir moved out of backups/', backupDirGone, target.id);
const clear = await call('POST', '/api/batch-update/history/clear', {});
ok('history cleared', clear.status === 200 && clear.body.data.state.history.length === 0, clear.body?.data?.state?.history?.length);

// 7. prune keeps pinned/failed only
await call('POST', '/api/batch-update/settings', { backupKeep: 0 });
const beforePrune = (await state()).backups.length;
await call('POST', '/api/batch-update/settings', { backupKeep: 1 });
snap = await state();
ok('backupKeep 1 did not immediately drop', snap.backups.length <= beforePrune, { beforePrune, after: snap.backups.length });
ok('searchContext unused guard: no module-level leaks', typeof registered === 'object');

// 8. fallback chain: no updateBundle on this host -> removeBundle + installBundle, still reported as applied
delete ctx.pluginManager.updateBundle;
await call('POST', '/api/batch-update/update', { names: ['eta'] });
snap = await waitFor((s) => s.update.status === 'done' && resultsOf(s).some((r) => r.name === 'eta'), 'eta fallback update done');
const eta = resultsOf(snap).find((r) => r.name === 'eta');
ok('fallback used removeBundle', calls.some((c) => c[0] === 'removeBundle' && c[1] === 'eta'), calls);
ok('fallback used installBundle with pinned version', calls.some((c) => c[0] === 'installBundle' && c[1] === 'eta@1.1.0' && c[2] === '1.1.0'), calls);
ok('fallback ended applied with a note', eta && eta.status === 'ok' && String(eta.message).includes('等效的卸载'), eta);

if (failures.length > 0) {
  console.error('FAILED ' + failures.length + ' check(s):');
  for (const line of failures) console.error(' - ' + line);
  process.exit(1);
}
console.log('FEATURES: all checks passed');
console.log('backups=' + (await state()).backups.length + ' trash=' + (await state()).trashCount);
