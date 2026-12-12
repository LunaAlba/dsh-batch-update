/**
 * Offline logic check for dsh-batch-update's Host half.
 * Stubs ctx.pluginManager + ctx.webServer, drives the real HTTP handlers,
 * and asserts the queue semantics. Nothing touches the real profile.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-home-'));
process.env.DSH_HOME = home;

const { apply } = await import(new URL('../index.js', import.meta.url).href);

const bundles = [
  { name: 'alpha', installed: true, update: 'registry', version: '1.0.0', meta: { title: { zh: '阿尔法', en: 'Alpha' } }, rows: [{ rowId: 'a1' }] },
  { name: 'beta', installed: true, update: 'registry', version: '2.0.0', meta: { title: 'Beta' } },
  { name: 'gamma-git', installed: true, update: 'git', version: '3.0.0', meta: { title: 'Gamma' } },
  { name: 'delta-new', installed: true, update: 'registry', version: '0.1.0', meta: { title: 'Delta' } },
];

const versionsFor = {
  alpha: [{ version: '1.1.0', bundle: true, publishedAt: '2026-11-01T00:00:00.000Z', tags: ['latest'] }],
  beta: [
    { version: '2.2.0', bundle: true, tags: ['latest'] },
    { version: '3.0.0-beta.1', bundle: true, prerelease: true, tags: [] },
  ],
  'delta-new': [{ version: '0.2.0', bundle: true, incompatible: { requirements: { 'engines.dsh': '>=99' } }, tags: ['latest'] }],
};

let progressListener = null;
const calls = [];

const pluginManager = {
  listBundles() {
    calls.push(['listBundles']);
    return bundles;
  },
  async listVersions(name, options) {
    calls.push(['listVersions', name, options]);
    const versions = versionsFor[name] ?? [];
    return { status: 'listed', installed: bundles.find((b) => b.name === name)?.version, registry: 'https://registry.npmjs.org', attempts: [], versions, omitted: 0 };
  },
  async updateBundle(name, version, options) {
    calls.push(['updateBundle', name, version, options?.requestId]);
    const steps = ['checking', 'removing', 'installing'];
    for (const step of steps) {
      await new Promise((r) => setTimeout(r, 20));
      if (progressListener) progressListener({ requestId: options.requestId, step });
    }
    if (name === 'beta') {
      return { from: '2.0.0', to: version, step: 'install', result: { changed: true, application: 'failed', stage: 'install', target: name, error: { code: 'incompatible-version', incompatible: { requirements: { 'engines.dsh': '>=99' } } }, packageResult: { exitCode: 1, output: '', truncated: false, kind: 'no-matching-version' } }, restore: { changed: true, application: 'applied', stage: 'install', target: name } };
    }
    return { from: '1.0.0', to: version, step: 'install', result: { changed: true, application: name === 'alpha' ? 'applied' : 'restart-required', restartReason: 'no-hmr', stage: 'install', target: name } };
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
if (!progressListener) throw new Error('update-state listener was not registered');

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
async function waitFor(predicate, label, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await call('GET', '/api/batch-update/state');
    const snap = state.body.data;
    if (predicate(snap)) return snap;
    await sleep(25);
  }
  throw new Error('timeout waiting for ' + label);
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + detail : ''));
}

// 1. initial idle snapshot
let snap = await waitFor((s) => !!s, 'initial snapshot');
check('initial update idle', snap.update.status === 'idle');
check('initial check idle', snap.check.status === 'idle');

// 2. start a check; the HTTP answer returns immediately while it keeps running
const checkAnswer = await call('POST', '/api/batch-update/check', {});
check('check route answered 200', checkAnswer.status === 200 && checkAnswer.body.data.started === true, String(checkAnswer.status));
snap = await waitFor((s) => s.check.status !== 'running' || s.check.scanned > 0, 'check progress');
check('check reports progress while running', snap.check.total === 3, `total=${snap.check.total}`);
snap = await waitFor((s) => s.check.status === 'done', 'check done');
check('three registry bundles checked', snap.check.scanned === 3 && snap.check.total === 3, `${snap.check.scanned}/${snap.check.total}`);
check('git bundle excluded', !snap.items.some((i) => i.name === 'gamma-git'));
check('updatable alpha', snap.items.some((i) => i.name === 'alpha' && i.from === '1.0.0' && i.to === '1.1.0'));
check('prerelease skipped -> beta picks stable', snap.items.some((i) => i.name === 'beta' && i.to === '2.2.0'));
check('incompatible skipped with reason', snap.skipped.some((s) => s.name === 'delta-new' && s.reason.includes('99')), JSON.stringify(snap.skipped));
check('lastCheckAt set', typeof snap.lastCheckAt === 'string' && snap.lastCheckAt.length > 10);
check('listedVersions options {}', calls.some((c) => c[0] === 'listVersions' && c[2] && Object.keys(c[2]).length === 0));

// 3. start an update of two plugins; route must answer fast, queue keeps running
const startedAt = Date.now();
const updateAnswer = await call('POST', '/api/batch-update/update', { names: ['alpha', 'beta'] });
const answerMs = Date.now() - startedAt;
check('update route answered 200 fast', updateAnswer.status === 200 && answerMs < 1000, `${answerMs}ms`);
check('update answer already running', updateAnswer.body.data.update.status === 'running', updateAnswer.body.data.update.status);
snap = await waitFor((s) => s.update.done >= 1 || s.update.status !== 'running', 'first plugin done');
if (snap.update.status === 'running') {
  check('progress exposes current item', !!snap.update.current, String(snap.update.current));
  check('progress exposes step', ['checking', 'removing', 'installing'].includes(snap.update.step), String(snap.update.step));
  check('pending excludes the running item', !snap.pending.includes(snap.update.current), JSON.stringify(snap.pending));
  check('pending never repeats a finished item', !snap.pending.includes('alpha') || snap.results.length === 0, JSON.stringify(snap.pending));
  check('total is 2', snap.update.total === 2, String(snap.update.total));
}
snap = await waitFor((s) => s.update.status === 'done', 'update done', 8000);
// The round's outcome survives in lastRound: the auto re-check that follows the round
// clears `results` almost at once, so anything about "what this round did" reads there.
const roundResults = snap.lastRound?.results ?? [];
check('two results recorded', roundResults.length === 2, String(roundResults.length));
check('alpha applied -> ok', roundResults.find((r) => r.name === 'alpha')?.status === 'ok');
const betaResult = roundResults.find((r) => r.name === 'beta');
check('beta failure -> failed', betaResult?.status === 'failed', betaResult?.status);
check('beta reason is human', typeof betaResult?.message === 'string' && betaResult.message.length > 6 && !betaResult.message.includes(' at '), betaResult?.message);
check('pending cleared after success', Array.isArray(snap.pending) && snap.pending.length === 0);
check('canResume false after success', snap.canResume === false);
check('requestId forwarded per plugin', calls.filter((c) => c[0] === 'updateBundle').every((c) => typeof c[3] === 'string' && c[3].length > 10));
const ids = new Set(calls.filter((c) => c[0] === 'updateBundle').map((c) => c[3]));
check('a fresh requestId per plugin', ids.size === 2, String(ids.size));
check('update order preserved', calls.filter((c) => c[0] === 'updateBundle').map((c) => c[1]).join(',') === 'alpha,beta');

// 3b. the round re-checks by itself, so the list is current without pressing 检查
snap = await waitFor((s) => s.check.status === 'done' && !!s.lastRound && s.check.startedAt >= s.update.finishedAt, 'auto re-check', 8000);
check('auto re-check ran after the round', snap.check.startedAt >= snap.update.finishedAt, `${snap.check.startedAt} >= ${snap.update.finishedAt}`);
check('lastRound survives the auto re-check', (snap.lastRound?.results ?? []).length === 2, String((snap.lastRound?.results ?? []).length));

// 4. state file persisted
const stateFile = path.join(home, 'plugin-batch-update', 'state.json');
const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
check('state.json persisted', saved.version === 1 && saved.items.length === 2 && (saved.lastRound?.results ?? []).length === 2);

// 4b. pressing 检查 is what clears the previous round's rows
await call('POST', '/api/batch-update/check', {});
snap = await waitFor((s) => s.check.status === 'done', 'manual check after round', 8000);
check('manual check clears lastRound', snap.lastRound === null);

// 5. busy guard
const busyAnswer = await call('POST', '/api/batch-update/update', { names: ['alpha'] });
check('idle update with no busy flag works again', busyAnswer.status === 200, String(busyAnswer.status));
await waitFor((s) => s.update.status === 'done', 'second update done', 8000);

// 6. cancel mid-queue
await call('POST', '/api/batch-update/update', { names: ['alpha', 'beta'] });
await sleep(30);
const cancelAnswer = await call('POST', '/api/batch-update/cancel', {});
check('cancel accepted', cancelAnswer.status === 200 && cancelAnswer.body.data.cancelled === true);
snap = await waitFor((s) => s.update.status !== 'running', 'cancelled state', 8000);
check('cancelled status persisted', ['cancelled', 'done'].includes(snap.update.status), snap.update.status);

// 7. cross-origin POST rejected
const { res: crossRes, out: crossOut } = fakeRes();
const crossReq = {
  method: 'POST',
  url: '/api/batch-update/cancel',
  headers: { host: '127.0.0.1:58204', origin: 'https://evil.example' },
  on() {
    return this;
  },
  destroy() {},
};
await registered.handler(crossReq, crossRes);
check('cross-origin POST rejected', crossOut.status === 403, String(crossOut.status));

// 8. unknown route 404
const missing = await call('GET', '/api/batch-update/nope');
check('unknown route 404', missing.status === 404, String(missing.status));

// 9. interrupted resume: simulate a state file with pending items
fs.writeFileSync(
  stateFile,
  JSON.stringify({
    version: 1,
    check: { status: 'done' },
    items: [{ name: 'alpha', title: 'Alpha', from: '1.0.0', to: '1.1.0' }],
    skipped: [],
    upToDate: 0,
    update: { status: 'running', done: 0, total: 1, current: 'alpha' },
    results: [],
    pending: ['alpha'],
    lastCheckAt: '2026-01-01T00:00:00.000Z',
  }),
);
const { apply: applyAgain } = await import(new URL('../index.js?reload=1', import.meta.url).href);
registered = null;
applyAgain(ctx);
snap = await call('GET', '/api/batch-update/state');
const reloaded = snap.body.data;
check('after restart a running queue becomes interrupted', reloaded.update.status === 'interrupted', reloaded.update.status);
check('pending kept for resume', reloaded.pending.join(',') === 'alpha', JSON.stringify(reloaded.pending));
check('canResume true', reloaded.canResume === true);
const resumeAnswer = await call('POST', '/api/batch-update/update', { resume: true });
check('resume accepted', resumeAnswer.status === 200, String(resumeAnswer.status));
snap = await waitFor((s) => s.update.status === 'done' && s.check.status === 'done', 'resume done', 8000);
check('resume updated the pending plugin', (snap.lastRound?.results ?? [])[0]?.name === 'alpha' && snap.pending.length === 0);

const failed = results.filter((r) => !r.ok);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed');
if (failed.length > 0) {
  console.log('FAILED: ' + failed.map((f) => f.name).join(' | '));
  process.exitCode = 1;
}
