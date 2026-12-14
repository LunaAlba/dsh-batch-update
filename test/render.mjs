/**
 * Offline render check for dsh-batch-update's Client half.
 * A tiny hook-capable renderer + fake DOM/locale/slots mounts the Settings
 * page with real snapshots, so render-time errors surface before a human opens it.
 */
import fs from 'node:fs';

let captured = null;
globalThis.window = { __ModuleLoader__: { load: (definition) => { captured = definition; } } };

// ── minimal hooks runtime (one hook store per component type) ──────────────
let frame = null;
const isElement = (node) => !!node && typeof node === 'object' && (typeof node.type === 'string' || typeof node.type === 'function') && !!node.props;
const React = {
  createElement: (type, props, ...children) => {
    const flat = children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false);
    for (const child of flat) {
      // React throws when a plain object lands in a child slot (a localized title
      // map, for instance) and the host then blanks the whole slot, so the probe
      // has to fail the same way instead of quietly accepting it.
      if (typeof child === 'object' && !isElement(child)) {
        throw new Error('Objects are not valid as a React child (found: object with keys {' + Object.keys(child ?? {}).join(', ') + '})');
      }
    }
    return { type, props: { ...(props ?? {}), children: flat } };
  },
  useState: (initial) => {
    const store = frame;
    const slot = store.hooks[store.index] ?? (store.hooks[store.index] = { value: typeof initial === 'function' ? initial() : initial });
    store.index += 1;
    const set = (next) => {
      const value = typeof next === 'function' ? next(slot.value) : next;
      if (!Object.is(value, slot.value)) {
        slot.value = value;
        store.dirty = true;
      }
    };
    return [slot.value, set];
  },
  useEffect: (effect, deps) => {
    const position = frame.index++;
    const previous = frame.effects[position];
    const same = previous && Array.isArray(deps) && Array.isArray(previous.deps) && deps.length === previous.deps.length && deps.every((value, i) => Object.is(value, previous.deps[i]));
    if (same) return;
    frame.effects[position] = { deps, run: effect };
    frame.pending.push(effect);
  },
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
  useRef: (value) => {
    const slot = frame.refs[frame.index] ?? (frame.refs[frame.index] = { current: value });
    frame.index += 1;
    return slot;
  },
};

const styleTags = [];
globalThis.document = {
  querySelector: (selector) => styleTags.find((tag) => `style[data-plugin-css="${tag.dataset.pluginCss}"]` === selector) ?? null,
  createElement: () => {
    const tag = { dataset: {}, textContent: '', remove() {} };
    styleTags.push(tag);
    return tag;
  },
  head: { appendChild: () => {} },
};

let snapshotBody = { ok: true, data: null };
let fetchCount = 0;
let fetchLog = [];
let restartAvailable = false;
/** Answer for POST /preflight; null keeps the default snapshot answer. */
let preflightBody = null;
globalThis.window.confirm = () => true;
globalThis.fetch = async (url, init) => {
  fetchCount += 1;
  fetchLog.push({ url: String(url), method: (init && init.method) || 'GET', body: init && init.body });
  if (String(url).includes('/plugins/dsh-restart-now/status')) {
    return { ok: restartAvailable, json: async () => ({ ok: restartAvailable }) };
  }
  if (preflightBody && String(url).includes('/preflight')) {
    return { ok: true, json: async () => preflightBody };
  }
  return { ok: true, json: async () => snapshotBody };
};

const code = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
new Function('window', code)(globalThis.window);
if (!captured || captured.id !== 'dsh-batch-update') throw new Error('client bundle did not register its factory');

const moduleExports = captured.factory((name) => {
  if (name === 'react') return React;
  throw new Error('unexpected require: ' + name);
});

const registrations = [];
let activeLocale = 'zh-CN';
let localeSnapshotShape = 'snapshot';
let registerThrows = false;
const warnings = [];
const originalWarn = console.warn;
console.warn = (...args) => {
  warnings.push(args.map(String).join(' '));
  originalWarn(...args);
};

/**
 * A fake locale service.
 *
 * DSH 0.3.0 hands out the whole snapshot ({active, locales, revision}) from
 * getLocale()/getSnapshot(), while older hosts hand out the bare tag. The
 * register() call throws when the namespace already owns that locale, so the
 * fake can reproduce that too.
 */
function makeLocaleService() {
  const calls = { register: 0, bind: 0, subscribe: 0, getLocale: 0, getSnapshot: 0 };
  const snapshot = () =>
    localeSnapshotShape === 'snapshot' ? { active: activeLocale, locales: ['zh', 'en'], revision: 1 } : { locale: activeLocale };
  return {
    calls,
    service: {
      register: () => {
        calls.register += 1;
        if (registerThrows) throw new Error('locale namespace "dsh-batch-update" already has locale "zh"');
        return () => {};
      },
      bind: () => {
        calls.bind += 1;
        return (key) => key;
      },
      getLocale: () => {
        calls.getLocale += 1;
        return localeSnapshotShape === 'snapshot' ? snapshot() : activeLocale;
      },
      subscribe: () => {
        calls.subscribe += 1;
        return () => {};
      },
      getSnapshot: () => {
        calls.getSnapshot += 1;
        // Older hosts only hand out a bare tag through getLocale(); no snapshot there.
        return localeSnapshotShape === 'snapshot' ? snapshot() : undefined;
      },
    },
  };
}

function makeCtx(localeService) {
  return {
    locale: localeService,
    slots: {
      inject: (key, factory) => {
        if (key !== 'settings.section') throw new Error('unexpected inject: ' + key);
        factory();
      },
      register: (options, component) => {
        registrations.push({ options, component });
        return () => {};
      },
    },
    effect: (fn) => {
      const dispose = fn();
      return typeof dispose === 'function' ? dispose : () => {};
    },
  };
}

const locale = makeLocaleService();
const ctx = makeCtx(locale.service);

const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + detail : ''));
};

check('inject list unchanged', JSON.stringify(moduleExports.inject) === JSON.stringify(['locale', 'slots']));
moduleExports.apply(ctx);
check('registers a settings section', registrations.length === 1 && registrations[0].options.name === 'settings.section');
const { options, component } = registrations[0] ?? {};
check('fresh section id', options?.id === 'dsh-batch-update');
check('ordered after undo', options?.order === 40);
check('nav label is a thunk', typeof options?.label === 'function');
check('locale namespace declared', options?.locale === 'dsh-batch-update');
check('no literal color in injected css', !/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(styleTags[0]?.textContent ?? ''), 'tokens only');

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

let stores = new Map();
const pendingEffects = [];

/** Expand function components through their per-type hook store. */
function expand(node) {
  if (node === null || node === undefined || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(expand);
  const { type, props } = node;
  if (typeof type === 'function') {
    const store = stores.get(type) ?? { hooks: [], effects: [], refs: [], index: 0, dirty: false, pending: [] };
    stores.set(type, store);
    store.index = 0;
    const previous = frame;
    frame = store;
    let rendered;
    try {
      rendered = type(props);
    } finally {
      frame = previous;
    }
    return expand(rendered);
  }
  return { ...node, props: { ...props, children: expand(props.children) } };
}

/** Render the registered page component and let effects/state settle. */
async function renderPage(props, rounds = 6, keep = false) {
  // keep=true reuses the hook stores, so a click made after the previous render
  // still shows up in this one (the in-use dialog needs that).
  if (!keep) {
    stores = new Map();
    pendingEffects.length = 0;
  }
  let tree = null;
  for (let round = 0; round < rounds; round += 1) {
    const fetchesBefore = fetchCount;
    tree = expand(component(props, {}));
    const queued = [];
    for (const store of stores.values()) {
      queued.push(...store.pending);
      store.pending = [];
    }
    let dirty = false;
    for (const store of stores.values()) {
      if (store.dirty) {
        dirty = true;
        store.dirty = false;
      }
    }
    if (queued.length === 0 && !dirty && round > 0 && fetchCount === fetchesBefore) break;
    for (const effect of queued) {
      try {
        const cleanup = effect();
        if (cleanup && typeof cleanup.then === 'function') await cleanup;
      } catch (error) {
        throw new Error('effect threw: ' + (error && error.message));
      }
    }
    await settle();
  }
  return tree;
}

function text(tree) {
  const out = [];
  const walk = (node) => {
    if (node === null || node === undefined || node === false || node === true) return;
    if (typeof node === 'string' || typeof node === 'number') {
      out.push(String(node));
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (typeof node === 'function') {
      walk(node({}));
      return;
    }
    if (node && node.props) walk(node.props.children);
  };
  walk(tree);
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

function collect(tree, predicate, found = []) {
  if (!tree || typeof tree !== 'object') return found;
  if (Array.isArray(tree)) {
    tree.forEach((node) => collect(node, predicate, found));
    return found;
  }
  if (typeof tree.type === 'function') {
    collect(tree.type(tree.props), predicate, found);
    return found;
  }
  if (predicate(tree)) found.push(tree);
  collect(tree.props?.children, predicate, found);
  return found;
}

// ── 1. offline snapshot: page still renders, with an error line ─────────────
snapshotBody = { ok: false, error: { code: 'not-ready', message: 'offline' } };
let view = await renderPage({ t: (key) => key, close: () => {} });
let body = text(view);
check('renders the page root', !!view && view.props.className === 'uc_page');
check('page declares no opaque background', !view.props.style, 'wallpaper stays visible');
check('page fetched its snapshot', fetchCount > 0, 'fetches=' + fetchCount);
check('surfaces a load failure instead of crashing', body.includes('offline'), body.slice(0, 60));

// ── 2. finished check with four updatable plugins ───────────────────────────
const items = [
  { name: 'dsh-orb', title: 'dsh-orb', from: '0.2.0', to: '0.3.1', publishedAt: '2026-11-23T09:48:18.974Z' },
  { name: 'dsh-ppt', title: 'dsh-ppt', from: '0.13.0', to: '1.1.5', publishedAt: '2026-12-03T04:58:32.956Z' },
  { name: 'dsh-qq-plugin', title: 'dsh-qq-plugin', from: '1.0.2', to: '1.0.5', publishedAt: null },
  { name: 'dsh-slidestudio', title: { zh: 'DSH SlideStudio', en: 'DSH SlideStudio' }, from: '0.2.8', to: '0.3.5', publishedAt: null },
];
const base = {
  version: 1,
  check: { status: 'done', scanned: 19, total: 19, error: null },
  items,
  skipped: [{ name: 'dsh-better-sidebar', title: { zh: 'Better Sidebar', en: 'Better Sidebar' }, reason: '新版本 0.34.0-alpha.2 需要 engines.dsh >=0.2.3-alpha.3 <0.3.0' }],
  upToDate: 14,
  update: { status: 'idle', done: 0, total: 0, current: null, step: null },
  results: [],
  pending: [],
  lastCheckAt: '2026-12-03T09:06:30.000Z',
  canResume: false,
};
snapshotBody = { ok: true, data: base };
view = await renderPage({ t: (key) => key, close: () => {} });
body = text(view);
check('lists all four updatable plugins', items.every((item) => body.includes(item.name)), body.slice(0, 120));
check('shows version transitions', body.includes('0.2.0') && body.includes('0.3.1') && body.includes('→'));
check('localized title object resolved', body.includes('DSH SlideStudio'));
check('one checkbox per row plus select-all', collect(view, (node) => node.props?.role === 'checkbox').length === 5, String(collect(view, (node) => node.props?.role === 'checkbox').length));
check('checkbox exposes aria-checked', collect(view, (node) => node.props?.role === 'checkbox').every((node) => node.props['aria-checked'] === 'true' || node.props['aria-checked'] === 'false'));
check('select-all present', body.includes('全选'));
check('update button present', body.includes('更新选中'));
check('skipped reason shown as one line', body.includes('engines.dsh >=0.2.3-alpha.3 <0.3.0'));
check('up-to-date count surfaced', body.includes('已是最新'));
check('last check time rendered', body.includes('上次检查'), body.slice(0, 60));
check('published date shown for a row', /11\/2[0-9]|11-2[0-9]|发布于/.test(body));

// ── 3. update running, one done, one current, two waiting ──────────────────
snapshotBody = {
  ok: true,
  data: {
    ...base,
    update: { status: 'running', done: 1, total: 4, current: 'dsh-ppt', step: 'removing' },
    results: [{ name: 'dsh-orb', title: 'dsh-orb', from: '0.2.0', to: '0.3.1', status: 'ok', message: null }],
    pending: ['dsh-qq-plugin', 'dsh-slidestudio'],
  },
};
view = await renderPage({ t: (key) => key, close: () => {} });
body = text(view);
check('running progress names the current plugin', body.includes('正在更新') && body.includes('dsh-ppt'), body.slice(0, 80));
check('step label translated', body.includes('移除旧版本'));
check('finished row shows 已完成', body.includes('已完成'));
check('waiting rows labelled', body.includes('等待'));
check('cancel button appears while running', body.includes('取消剩余更新'));
check('progress counter shown', body.includes('1/4'), body.slice(0, 80));

// ── 4. restart + failure outcome ────────────────────────────────────────────
snapshotBody = {
  ok: true,
  data: {
    ...base,
    update: { status: 'done', done: 2, total: 2, current: null, step: null },
    results: [
      { name: 'dsh-orb', title: 'dsh-orb', from: '0.2.0', to: '0.3.1', status: 'restart', message: null },
      { name: 'dsh-ppt', title: 'dsh-ppt', from: '0.13.0', to: '1.1.5', status: 'failed', message: '新版本要求的 DSH 版本和当前不符（需要 engines.dsh >=99），已自动回滚到原版本' },
    ],
  },
};
view = await renderPage({ t: (key) => key, close: () => {} });
body = text(view);
check('restart outcome labelled', body.includes('需重启'));
check('failure reason printed under the row', body.includes('已自动回滚到原版本'));
check('summary line present', body.includes('成功') && body.includes('失败'));

// ── 4b. last round's outcome must not decorate a fresh list (regression) ────
// Reported symptom: a plugin that had already been updated kept a stale 已完成
// tag on its row even after a new check found a newer version for it.
snapshotBody = {
  ok: true,
  data: {
    ...base,
    check: { status: 'done', startedAt: '2026-12-07T05:05:00.000Z', finishedAt: '2026-12-07T05:05:30.000Z', scanned: 19, total: 19, error: null },
    update: { status: 'done', done: 1, total: 1, current: null, step: null, runId: 'run-old' },
    results: [{ name: 'dsh-orb', title: 'dsh-orb', from: '0.2.0', to: '0.3.1', status: 'ok', at: '2026-12-07T04:00:00.000Z', message: null }],
  },
};
view = await renderPage({ t: (key) => key, close: () => {} });
body = text(view);
check('stale result does not replace the version arrow', body.includes('0.3.1') && body.includes('→') && !body.includes('已完成'), body.slice(0, 120));

// ── 4c. a finished round: unfinished rows leave the list, keep their reason ──
// The round re-checks by itself, which empties `results`; the page still has to show
// what the round did and why the rest is not pickable.
snapshotBody = {
  ok: true,
  data: {
    ...base,
    items: [
      { name: 'dsh-qq-plugin', title: 'dsh-qq-plugin', from: '1.0.2', to: '1.0.5', publishedAt: null },
      { name: 'dsh-slidestudio', title: { zh: 'DSH SlideStudio', en: 'DSH SlideStudio' }, from: '0.2.8', to: '0.3.5', publishedAt: null },
    ],
    update: { status: 'done', done: 3, total: 3, current: null, step: null },
    results: [],
    lastRound: {
      runId: 'run-now',
      finishedAt: '2026-12-10T13:00:05.000Z',
      interrupted: null,
      results: [
        { name: 'dsh-orb', title: 'dsh-orb', status: 'ok', message: null },
        { name: 'dsh-slidestudio', title: { zh: 'DSH SlideStudio', en: 'DSH SlideStudio' }, status: 'restart', message: null },
        { name: 'dsh-ppt', title: 'dsh-ppt', status: 'failed', message: '插件正在被使用，暂时无法替换' },
      ],
    },
  },
};
view = await renderPage({ t: (key) => key, close: () => {} });
body = text(view);
check('unfinished rows leave the pickable list', collect(view, (node) => node.props?.className === 'uc_row').length === 1, String(collect(view, (node) => node.props?.className === 'uc_row').length));
check('one checkbox per remaining row plus select-all', collect(view, (node) => node.props?.role === 'checkbox').length === 2, String(collect(view, (node) => node.props?.role === 'checkbox').length));
check('unfinished group titled with its count', body.includes('本轮未更新（2 个）'), body.slice(0, 80));
check('unfinished group keeps the failure reason', body.includes('插件正在被使用，暂时无法替换'));
check('restart row explains what is left', body.includes('需重启') && body.includes('重启 DSH'));
check('summary counts the round after the re-check', body.includes('成功 1') && body.includes('需重启 1') && body.includes('失败 1'), body.slice(-160));

// ── 5. interrupted queue offers resume ──────────────────────────────────────
snapshotBody = {
  ok: true,
  data: {
    ...base,
    update: { status: 'interrupted', done: 1, total: 4, current: null, step: null, interruptReason: '上次更新在结束前被中断' },
    pending: ['dsh-ppt', 'dsh-qq-plugin'],
    canResume: true,
  },
};
view = await renderPage({ t: (key) => key, close: () => {} });
body = text(view);
check('resume button offered', body.includes('继续更新'));
check('interrupt reason surfaced', body.includes('上次更新在结束前被中断'));

// ── 6. shell locale must not leak english into the page ───────────────────
activeLocale = 'en-US';
view = await renderPage({ t: (key) => key, close: () => {} });
body = text(view);
check('page copy stays chinese under an english shell locale', body.includes('重新检查') && body.includes('继续更新') && !body.includes('Check again'), body.slice(0, 90));
check('nav label is chinese', registrations[0].options.label() === '插件更新', registrations[0].options.label());
activeLocale = 'zh-CN';

// ── 7. settings, backups and history sections ──────────────────────────────
const settings = {
  checkOnStart: true,
  startupDelaySeconds: 30,
  intervalHours: 24,
  includePrereleases: false,
  backupKeep: 10,
  backupTrashDays: 7,
};
const backups = [
  { id: '20261203-171000-abcd', at: '2026-12-03T09:10:00.000Z', reason: 'before-update', bytes: 213000, pinned: false, failed: false, files: { 'package.json': {} } },
  { id: '20261203-160000-wxyz', at: '2026-12-03T08:00:00.000Z', reason: 'before-update', bytes: 208000, pinned: true, failed: true, files: { 'package.json': {} } },
];
const history = [
  {
    id: 'run-1',
    startedAt: '2026-12-03T09:12:00.000Z',
    finishedAt: '2026-12-03T09:20:00.000Z',
    cancelled: false,
    items: [
      { name: 'dsh-orb', title: 'dsh-orb', from: '0.2.0', to: '0.3.1', status: 'ok', message: null },
      { name: 'dsh-ppt', title: 'dsh-ppt', from: '0.13.0', to: '1.1.5', status: 'failed', message: 'x' },
    ],
  },
];
snapshotBody = { ok: true, data: { ...base, settings, backups, history, trashCount: 2, lastRestore: null } };
view = await renderPage({ t: (key) => key, close: () => {} });
body = text(view);
check('settings section rendered', body.includes('自动检查') && body.includes('启动 DSH 后自动检查一次'), body.slice(0, 100));
check('prerelease switch rendered', collect(view, (node) => node.props?.role === 'switch').length >= 2, String(collect(view, (node) => node.props?.role === 'switch').length));
check('backup section rendered', body.includes('更新前备份') && body.includes('保留备份数'));
check('backup rows with pin/restore/delete', body.includes('还原') && body.includes('删除') && body.includes('已固定'));
check('failed-round backup labelled', body.includes('失败前'));
check('trash note rendered', body.includes('回收站里还有'), body.slice(-120));
check('history section rendered collapsed', body.includes('更新历史') && body.includes('清空历史'));

// clicking the history toggle expands the round; restore/delete/pin/settings hit routes
const historyToggle = collect(view, (node) => node.props?.type === 'button' && String(node.props?.children ?? '').includes('更新历史')).find((node) => node.props['aria-expanded'] === 'false');
if (historyToggle) historyToggle.props.onClick();
view = await renderPage({ t: (key) => key, close: () => {} });
body = text(view);
const buttonByText = (label) =>
  collect(view, (node) => node.type === 'button' && Array.isArray(node.props?.children) && node.props.children.length === 1 && node.props.children[0] === label)[0];
const restoreButton = buttonByText('还原');
const pinButton = buttonByText('固定') ?? buttonByText('取消固定');
const deleteButton = buttonByText('删除');
fetchLog = [];
if (restoreButton) restoreButton.props.onClick();
if (pinButton) pinButton.props.onClick();
if (deleteButton) deleteButton.props.onClick();
await settle();
const posted = (path) => fetchLog.some((entry) => entry.method === 'POST' && entry.url.includes(path));
check('restore posts to backup/restore', posted('/backup/restore'), JSON.stringify(fetchLog.map((e) => e.url)));
check('pin posts to backup/pin', posted('/backup/pin'));
check('delete posts to backup/delete', posted('/backup/delete'));

const prereleaseSwitch = collect(view, (node) => node.props?.role === 'switch')[1];
fetchLog = [];
if (prereleaseSwitch) prereleaseSwitch.props.onClick();
await settle();
check('switch posts settings', posted('/settings') && fetchLog.some((entry) => entry.body && entry.body.includes('includePrereleases')), JSON.stringify(fetchLog.map((e) => e.body)));

// ── 8. restart button appears only when restart-now answers ────────────────
snapshotBody = {
  ok: true,
  data: {
    ...base,
    settings,
    backups: [],
    history: [],
    update: { status: 'done', done: 1, total: 1, current: null, step: null },
    results: [{ name: 'dsh-orb', title: 'dsh-orb', from: '0.2.0', to: '0.3.1', status: 'restart', message: '新版本已安装，需要重启 DSH 才能生效（当前 profile 没有启用 HMR）' }],
  },
};
restartAvailable = false;
view = await renderPage({ t: (key) => key, close: () => {} });
body = text(view);
check('no restart button without restart-now', !body.includes('立即重启') && body.includes('重启 DSH 即可生效'), body.slice(-80));
check('restart reason printed', body.includes('没有启用 HMR'));
restartAvailable = true;
view = await renderPage({ t: (key) => key, close: () => {} });
body = text(view);
check('restart button when restart-now answers', body.includes('立即重启'));


// ── 9. in-use dialog with localized titles (regression) ────────────────────
// Reported symptom: pressing 更新选中 while a plugin was running blanked the
// pane, because the dialog rendered a localized title map as a React child.
let rendererRejectsObjects = false;
try {
  React.createElement('strong', null, { en: 'x', zh: 'y' });
} catch {
  rendererRejectsObjects = true;
}
check('probe renderer rejects object children like React does', rendererRejectsObjects);

const pageProps = { t: (key) => key, close: () => {} };
const inUse = [
  { name: 'dsh-context', title: { en: 'Context', zh: '上下文洞察', 'zh-CN': '上下文洞察' }, plugins: ['dsh-context'] },
  { name: 'dsh-mnemon', title: { en: 'Mnemon', zh: '可组合记忆' }, plugins: ['dsh-mnemon'] },
];
snapshotBody = { ok: true, data: { ...base, settings: { ...settings, autoDisableInUse: false } } };
preflightBody = { ok: true, data: { inUse } };

let dialogError = null;
try {
  view = await renderPage(pageProps);
  const firstRowBox = collect(view, (node) => node.props?.role === 'checkbox')[0];
  if (firstRowBox) firstRowBox.props.onClick();
  view = await renderPage(pageProps, 6, true);
  body = text(view);
  check('one row selected before updating', body.includes('已选 1 项'), body.slice(0, 120));

  fetchLog = [];
  const updateSelected = buttonByText('更新选中');
  if (updateSelected) updateSelected.props.onClick();
  await settle();
  view = await renderPage(pageProps, 6, true);
  body = text(view);
  check('in-use dialog opens', collect(view, (node) => node.props?.role === 'dialog').length === 1, body.slice(0, 160));
  check('dialog resolves localized titles', body.includes('上下文洞察') && body.includes('可组合记忆'), body.slice(0, 200));
  check('dialog names the running plugins', body.includes('dsh-context') && body.includes('dsh-mnemon'));
  check('nothing is updated before confirming', !fetchLog.some((entry) => entry.method === 'POST' && entry.url.includes('/update')), JSON.stringify(fetchLog.map((entry) => entry.url)));

  const cancelDialog = buttonByText('取消');
  if (cancelDialog) cancelDialog.props.onClick();
  view = await renderPage(pageProps, 6, true);
  check('cancel closes the dialog', collect(view, (node) => node.props?.role === 'dialog').length === 0);
  check('cancel starts no update', !fetchLog.some((entry) => entry.method === 'POST' && entry.url.includes('/update')));

  const updateAgain = buttonByText('更新选中');
  if (updateAgain) updateAgain.props.onClick();
  await settle();
  view = await renderPage(pageProps, 6, true);
  fetchLog = [];
  const confirmDialog = buttonByText('停用并更新');
  if (confirmDialog) confirmDialog.props.onClick();
  await settle();
  view = await renderPage(pageProps, 6, true);
  check(
    'confirming sends the update with allowDisable',
    fetchLog.some((entry) => entry.method === 'POST' && entry.url.includes('/update') && String(entry.body).includes('"allowDisable":true')),
    JSON.stringify(fetchLog.map((entry) => entry.url + ' ' + entry.body)),
  );
} catch (error) {
  dialogError = String((error && error.message) || error);
  check('in-use dialog flow renders without crashing', false, dialogError);
}
preflightBody = null;

// ── locale service tolerance (DSH 0.3.0 snapshot shape, duplicate register) ──
{
  const snapshotLocale = makeLocaleService();
  let snapshotError = null;
  try {
    moduleExports.apply(makeCtx(snapshotLocale.service));
  } catch (error) {
    snapshotError = String((error && error.message) || error);
  }
  check(
    'applies on the DSH 0.3.0 snapshot locale shape',
    snapshotError === null && snapshotLocale.calls.register === 1 && snapshotLocale.calls.subscribe === 1,
    snapshotError || JSON.stringify(snapshotLocale.calls),
  );

  localeSnapshotShape = 'bare';
  const bareLocale = makeLocaleService();
  let bareError = null;
  try {
    moduleExports.apply(makeCtx(bareLocale.service));
  } catch (error) {
    bareError = String((error && error.message) || error);
  }
  localeSnapshotShape = 'snapshot';
  check(
    'still applies when the host hands out a bare locale tag',
    bareError === null && bareLocale.calls.subscribe === 1,
    bareError || JSON.stringify(bareLocale.calls),
  );

  registerThrows = true;
  warnings.length = 0;
  const duplicateLocale = makeLocaleService();
  let duplicateError = null;
  try {
    moduleExports.apply(makeCtx(duplicateLocale.service));
  } catch (error) {
    duplicateError = String((error && error.message) || error);
  }
  registerThrows = false;
  check(
    'a duplicate locale registration still leaves the locale subscription alive',
    duplicateError === null &&
      duplicateLocale.calls.register === 1 &&
      duplicateLocale.calls.subscribe === 1 &&
      warnings.some((line) => line.includes('locale register skipped')),
    duplicateError || JSON.stringify(duplicateLocale.calls),
  );
}

const failed = checks.filter((entry) => !entry.ok);
console.log('\n' + (checks.length - failed.length) + '/' + checks.length + ' render checks passed');
if (failed.length) {
  console.log('FAILED: ' + failed.map((entry) => entry.name).join(' | '));
}
// The page keeps a polling interval alive while a queue runs; end the probe explicitly.
process.exit(failed.length ? 1 : 0);
