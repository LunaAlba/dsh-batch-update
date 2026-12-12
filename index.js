/**
 * dsh-batch-update — Host half.
 *
 * Owns the check and update loop so it survives closing the Settings page:
 * the Client half only reads a persisted snapshot through HTTP routes.
 * All real work goes through the native Host `pluginManager` service
 * (`listBundles` / `listVersions` / `updateBundle`), which is exactly what
 * Plugins > versions uses.
 *
 * Optional integrations are all degradation-tolerant: nothing here depends on
 * another plugin being installed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const inject = ['pluginManager', 'webServer', 'profileContext'];

const ROUTE = '/api/batch-update';
const STATE_VERSION = 1;
const MAX_RESULTS = 100;
const HISTORY_MAX = 200;
/** Profile files worth keeping before an update: enough to put the profile back. */
const BACKUP_FILES = ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml', 'pnpm-workspace.yaml'];

const DEFAULT_SETTINGS = {
  // Off by default: a fresh install should never touch the network until the
  // user asks for it (matches how careful DSH plugins behave on open).
  checkOnStart: false,
  startupDelaySeconds: 30,
  intervalHours: 0,
  includePrereleases: false,
  // Asked every time by default; the dialog can remember the answer.
  autoDisableInUse: false,
  backupKeep: 10,
  backupTrashDays: 7,
};

/** Human, one line, no stack traces. */
const CODE_REASON = {
  'management-required': '这个插件由 DSH 自身安装管理，不能在这里更新',
  unaddressable: '这个插件的安装来源无法定位，需要手动更新',
  'unknown-plugin': '找不到这个插件',
  'invalid-spec': '安装信息不完整，无法更新',
  'not-bundle': '这个包不是插件包',
  'incompatible-version': '新版本要求的 DSH 版本和当前不符',
  'unsupported-platform': '新版本不支持当前系统',
  'unexpected-package': '装回来的是别的包，已自动回滚',
  'stop-profile': '更新前需要先停止当前 profile',
  'bundle-in-use': '插件正在被使用，暂时无法替换',
  'operation-error': '安装过程出错，已自动回滚',
  network: '连不上插件源（网络或代理问题）',
  'not-found': '插件源里找不到这个版本',
  'not-updatable': '插件源没有提供可更新版本',
};
const KIND_REASON = {
  'pnpm-missing': '找不到 pnpm',
  timeout: '安装超时',
  'not-found': '插件源里找不到这个版本',
  'no-matching-version': '没有匹配的版本',
  network: '连不上插件源',
  'disk-full': '磁盘空间不足',
  permission: '没有写入权限',
  'build-blocked': '构建脚本被拦截，需要手动批准',
  integrity: '包完整性校验失败',
  unknown: '安装失败',
};
/** Why a restart is still needed after the native enable/reload step. */
const RESTART_REASON = {
  'no-hmr': '当前 profile 没有启用 HMR',
  'module-comparison': '新代码没能换进运行中的进程',
  'package-moved': '插件包的位置变了',
  'host-module': '涉及 DSH 宿主模块',
  'unmanaged-plugin': '有未纳入管理的插件行',
};

function dshHome() {
  const fromEnv = process.env.DSH_HOME;
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), '.dsh');
}

function nowIso() {
  return new Date().toISOString();
}

function messageOf(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error;
  return String(error.message ?? error);
}

/**
 * Replace a file in one step: write a sibling temp file, then rename it over the
 * target. A power cut leaves either the old file or the new one, never a half.
 */
function writeFileAtomic(target, buffer) {
  const tmp = `${target}.batchupdate-${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* the write error is the one worth reporting */
    }
    throw error;
  }
}

const NETWORK_HINT = /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|network|socket hang up|getaddrinfo|timeout/i;

/** Turns a raw fetch/registry failure into one sentence a person can act on. */
function friendlyError(error) {
  const text = messageOf(error);
  if (NETWORK_HINT.test(text)) return '连不上插件源（网络不通或 npm 拒绝连接），稍后重试即可';
  return text;
}

function requirementsText(incompatible) {  const req = incompatible?.requirements;
  if (!req || typeof req !== 'object') return '';
  return Object.entries(req)
    .map(([name, range]) => `${name} ${range}`)
    .join(', ');
}

function restartText(result) {
  const reason = result?.restartReason;
  const why = reason ? RESTART_REASON[reason] : '';
  return why ? `新版本已安装，需要重启 DSH 才能生效（${why}）` : '新版本已安装，需要重启 DSH 才能生效';
}

/** One concise line describing a failed update result. */
function describeFailure(payload) {
  const result = payload?.result ?? {};
  const error = result.error ?? {};
  let text = CODE_REASON[error.code] ?? (error.code ? `更新失败（${error.code}）` : '更新失败');
  const kind = result.packageResult?.kind;
  if (kind && KIND_REASON[kind] && !text.includes(KIND_REASON[kind])) text += `：${KIND_REASON[kind]}`;
  const req = requirementsText(error.incompatible);
  if (req) text += `（需要 ${req}）`;
  if (payload?.restore) text += '，已自动回滚到原版本';
  return text;
}

function describeRefused(listed) {
  const problem = listed?.problem;
  let text = CODE_REASON[problem] ?? '暂时读不到可更新版本';
  if (problem === 'network') text += '，稍后重试即可';
  return text;
}

function titleOf(bundle) {
  const meta = bundle?.meta;
  const title = meta?.title;
  if (title && typeof title === 'object') return title;
  if (typeof title === 'string' && title) return title;
  return bundle?.name ?? '';
}

/**
 * Pick the version this page would install: newest usable, newest first.
 * @param versions Version list straight from `listVersions`.
 * @param allowPrerelease Honour prerelease tags when the setting is on.
 */
function pickCandidate(versions, { allowPrerelease = false } = {}) {
  const list = (Array.isArray(versions) ? versions : []).filter(Boolean);
  const usable = list.filter(
    (v) => v.bundle === true && !v.incompatible && !v.deprecated && (allowPrerelease || !v.prerelease),
  );
  if (usable.length > 0) return { version: usable[0] };
  if (list.length === 0) return { none: true };

  // A newer version exists but cannot run here: say which one and what it needs.
  // This comes first on purpose — turning the prerelease switch on changes
  // nothing when the prerelease itself is incompatible with this DSH build.
  const blocked = list.find((v) => v.bundle === true && !v.deprecated && v.incompatible);
  if (blocked) {
    const tag = blocked.prerelease ? '（预发布版）' : '';
    return {
      reason: `新版本 ${blocked.version}${tag} 需要 ${requirementsText(blocked.incompatible) || '更高的 DSH 版本'}，当前版本不满足，已跳过`,
      code: 'incompatible-version',
    };
  }

  const prereleases = list.filter((v) => v.prerelease && v.bundle === true && !v.deprecated);
  if (!allowPrerelease && prereleases.length > 0) {
    return {
      reason: `只有预发布版本（最新 ${prereleases[0].version}），已跳过；可在下方开启“允许预发布版本”`,
      code: 'prerelease',
    };
  }

  if (list.every((v) => v.deprecated)) return { reason: '新版本已被标记为废弃，已跳过', code: 'deprecated' };
  if (list.every((v) => v.bundle !== true)) return { reason: '插件源里的新版本不再是插件包', code: 'not-bundle' };
  return { reason: '没有可安装的新版本', code: 'no-candidate' };
}

/**
 * The profile directory that owns this installation.
 * `profileContext.dir` is the authoritative answer at runtime; the fallbacks
 * only exist so a stripped-down host (or a test stub) still resolves something
 * instead of throwing.
 */
function resolveProfileDir(ctx) {
  try {
    const dir = ctx?.profileContext?.dir;
    if (typeof dir === 'string' && dir) return dir;
  } catch {
    /* fall through */
  }
  const home = dshHome();
  const root = path.join(home, 'profiles');
  const named = process.env.DSH_PROFILE;
  if (named) return path.join(root, named);
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (fs.existsSync(path.join(root, entry.name, 'node_modules', 'dsh-batch-update'))) {
        return path.join(root, entry.name);
      }
    }
  } catch {
    /* ignore */
  }
  return path.join(root, 'desktop');
}

function backupStamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function sameFileSet(a, b) {
  const keys = Object.keys(a ?? {});
  if (keys.length === 0) return false;
  const other = b ?? {};
  if (keys.length !== Object.keys(other).length) return false;
  return keys.every((name) => a[name] && other[name] && a[name].sha256 === other[name].sha256);
}

class BatchUpdater {
  constructor(ctx) {
    this.ctx = ctx;
    this.dir = path.join(dshHome(), 'plugin-batch-update');
    this.file = path.join(this.dir, 'state.json');
    this.profileDir = resolveProfileDir(ctx);
    this.busyCheck = false;
    this.busyUpdate = false;
    this.currentRequestId = null;
    /** A round that was cut short: restored from its backup on the next boot. */
    this.recovery = null;
    /** Run ids whose crash was already rolled back automatically. */
    this.recoveredRuns = [];
    this.lastAutoRecover = null;
    /** Set by the plugin to re-arm the background schedule after settings change. */
    this.onSettings = null;

    this.settings = { ...DEFAULT_SETTINGS };
    this.check = { status: 'idle', startedAt: null, finishedAt: null, scanned: 0, total: 0, current: null, error: null };
    /** Updatable bundles: name, title (localized raw), from, to, publishedAt, description. */
    this.items = [];
    /** Bundles that have versions but cannot be updated here. */
    this.skipped = [];
    /** Bundles checked and already newest (count only). */
    this.upToDate = 0;
    this.update = {
      status: 'idle',
      startedAt: null,
      finishedAt: null,
      current: null,
      step: null,
      done: 0,
      total: 0,
      cancel: false,
      interruptReason: null,
      runId: null,
      backupId: null,
    };
    this.results = [];
    this.pending = [];
    this.lastCheckAt = null;
    /** Profile backups: id, at, reason, runId, files, bytes, pinned, failed. */
    this.backups = [];
    /** Moved-out backups waiting for their grace period. */
    this.trash = [];
    /** Finished update rounds, newest first. */
    this.history = [];
    this.lastRestore = null;
    /**
     * Outcome of the most recent finished round: {runId, finishedAt, interrupted,
     * results:[{name,title,status,message}]}. The page lists the plugins a round could
     * not finish at the bottom, so the outcome has to outlive `results` (which a check
     * clears). A manual check is what clears it.
     */
    this.lastRound = null;

    try {
      fs.mkdirSync(this.dir, { recursive: true });
    } catch {
      /* the routes still work in memory only */
    }
    this.load();
    try {
      this.purgeTrash();
    } catch {
      /* ignore */
    }
  }

  // ── persistence ────────────────────────────────────────────────────────────

  load() {
    let saved = null;
    try {
      saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      saved = null;
    }
    if (!saved || saved.version !== STATE_VERSION) return;
    if (saved.update && saved.update.status === 'running' && saved.update.runId && saved.update.backupId) {
      this.recovery = {
        runId: saved.update.runId,
        backupId: saved.update.backupId,
        startedAt: saved.update.startedAt ?? null,
        current: saved.update.current ?? null,
        at: nowIso(),
      };
    }
    if (Array.isArray(saved.recoveredRuns)) {
      this.recoveredRuns = saved.recoveredRuns.filter((id) => typeof id === 'string').slice(-50);
    }
    if (saved.settings && typeof saved.settings === 'object') {
      this.settings = { ...DEFAULT_SETTINGS, ...saved.settings };
    }
    if (saved.check && typeof saved.check === 'object') {
      this.check = { ...this.check, ...saved.check, status: saved.check.status === 'running' ? 'idle' : saved.check.status };
    }
    if (Array.isArray(saved.items)) this.items = saved.items.filter((i) => i && typeof i.name === 'string' && i.to);
    if (Array.isArray(saved.skipped)) this.skipped = saved.skipped;
    if (typeof saved.upToDate === 'number') this.upToDate = saved.upToDate;
    if (Array.isArray(saved.results)) this.results = saved.results.slice(-MAX_RESULTS);
    if (saved.update && typeof saved.update === 'object') {
      const running = saved.update.status === 'running';
      this.update = {
        ...this.update,
        ...saved.update,
        status: running ? 'interrupted' : saved.update.status,
        current: null,
        step: null,
        cancel: false,
        interruptReason: running ? '上次更新在结束前被中断' : saved.update.interruptReason ?? null,
      };
    }
    if (Array.isArray(saved.pending) && saved.pending.length > 0) this.pending = saved.pending.filter((n) => typeof n === 'string');
    if (saved.lastCheckAt) this.lastCheckAt = saved.lastCheckAt;
    if (Array.isArray(saved.backups)) this.backups = saved.backups.filter((b) => b && typeof b.id === 'string' && b.files);
    if (Array.isArray(saved.trash)) this.trash = saved.trash.filter((t) => t && typeof t.id === 'string' && t.deletedAt);
    if (Array.isArray(saved.history)) this.history = saved.history.filter((h) => h && Array.isArray(h.items)).slice(0, HISTORY_MAX);
    if (saved.lastRestore && typeof saved.lastRestore === 'object') this.lastRestore = saved.lastRestore;
    if (saved.lastRound && Array.isArray(saved.lastRound.results)) {
      this.lastRound = {
        runId: saved.lastRound.runId ?? null,
        finishedAt: saved.lastRound.finishedAt ?? null,
        interrupted: saved.lastRound.interrupted ?? null,
        results: saved.lastRound.results.filter((r) => r && typeof r.name === 'string' && r.status),
      };
    }
  }

  persist() {
    const payload = {
      version: STATE_VERSION,
      savedAt: nowIso(),
      settings: this.settings,
      check: { ...this.check, current: null },
      items: this.items,
      skipped: this.skipped,
      upToDate: this.upToDate,
      update: {
        ...this.update,
        current: this.update.status === 'running' ? this.update.current : null,
        step: this.update.status === 'running' ? this.update.step : null,
      },
      results: this.results.slice(-MAX_RESULTS),
      pending: this.pending,
      lastCheckAt: this.lastCheckAt,
      backups: this.backups,
      trash: this.trash,
      history: this.history.slice(0, HISTORY_MAX),
      lastRestore: this.lastRestore,
      lastRound: this.lastRound,
      recovery: this.recovery,
      recoveredRuns: this.recoveredRuns,
      lastAutoRecover: this.lastAutoRecover,
    };
    const tmp = `${this.file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  snapshot() {
    const running = this.update.status === 'running';
    return {
      version: STATE_VERSION,
      profile: path.basename(this.profileDir),
      settings: this.settings,
      check: this.check,
      items: this.items,
      skipped: this.skipped,
      upToDate: this.upToDate,
      update: this.update,
      results: this.results,
      lastRound: this.lastRound,
      pending: this.pending,
      lastCheckAt: this.lastCheckAt,
      canResume: !running && this.pending.length > 0,
      backups: this.backups.slice(0, 30),
      history: this.history.slice(0, 20),
      trashCount: this.trash.length,
      lastRestore: this.lastRestore,
      recovery: this.recovery,
      autoRecover: this.lastAutoRecover,
      serverNow: nowIso(),
    };
  }

  // ── settings ───────────────────────────────────────────────────────────────

  patchSettings(patch) {
    const clampInt = (value, min, max, fallback) => {
      const number = Math.round(Number(value));
      if (!Number.isFinite(number)) return fallback;
      return Math.min(max, Math.max(min, number));
    };
    const current = this.settings;
    if (patch && typeof patch === 'object') {
      if (typeof patch.checkOnStart === 'boolean') current.checkOnStart = patch.checkOnStart;
      if (patch.startupDelaySeconds !== undefined) {
        current.startupDelaySeconds = clampInt(patch.startupDelaySeconds, 0, 600, current.startupDelaySeconds);
      }
      if (patch.intervalHours !== undefined) {
        current.intervalHours = clampInt(patch.intervalHours, 0, 168, current.intervalHours);
      }
      if (typeof patch.includePrereleases === 'boolean') current.includePrereleases = patch.includePrereleases;
      if (typeof patch.autoDisableInUse === 'boolean') current.autoDisableInUse = patch.autoDisableInUse;
      if (patch.backupKeep !== undefined) {
        current.backupKeep = clampInt(patch.backupKeep, 0, 200, current.backupKeep);
      }
      if (patch.backupTrashDays !== undefined) {
        current.backupTrashDays = clampInt(patch.backupTrashDays, 1, 365, current.backupTrashDays);
      }
    }
    this.persist();
    if (typeof this.onSettings === 'function') {
      try {
        this.onSettings();
      } catch {
        /* the timer is best effort */
      }
    }
    return this.settings;
  }

  // ── backups ────────────────────────────────────────────────────────────────

  backupRoot() {
    return path.join(this.dir, 'backups');
  }

  trashRoot() {
    return path.join(this.dir, 'backups', '.trash');
  }

  backupDir(id) {
    return path.join(this.backupRoot(), id);
  }

  /** Hash the profile files an update could disturb; absent files are simply not recorded. */
  digestProfileFiles() {
    const files = {};
    for (const name of BACKUP_FILES) {
      const from = path.join(this.profileDir, name);
      try {
        const buffer = fs.readFileSync(from);
        files[name] = {
          sha256: createHash('sha256').update(buffer).digest('hex'),
          bytes: buffer.length,
        };
      } catch {
        /* this profile does not have that file */
      }
    }
    return files;
  }

  /**
   * Keep the current profile files before the first update of a round.
   * Identical files reuse the newest backup instead of piling up copies.
   */
  ensureBackup(reason, runId) {
    const files = this.digestProfileFiles();
    if (Object.keys(files).length === 0) return null;
    const latest = this.backups[0];
    if (latest && !latest.failed && sameFileSet(latest.files, files)) {
      latest.lastUsedAt = nowIso();
      latest.lastRunId = runId ?? null;
      this.persist();
      return latest;
    }
    const id = `${backupStamp()}-${Math.random().toString(36).slice(2, 6)}`;
    const dir = this.backupDir(id);
    try {
      fs.mkdirSync(dir, { recursive: true });
      for (const name of Object.keys(files)) {
        const to = path.join(dir, name);
        writeFileAtomic(to, fs.readFileSync(path.join(this.profileDir, name)));
        // A backup nobody verified is a backup that may be half there.
        const written = createHash('sha256').update(fs.readFileSync(to)).digest('hex');
        if (written !== files[name].sha256) throw new Error(`备份 ${name} 校验不一致`);
      }
    } catch (error) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      throw error;
    }
    const totalBytes = Object.values(files).reduce((sum, entry) => sum + (Number(entry.bytes) || 0), 0);
    const entry = { id, at: nowIso(), reason, runId: runId ?? null, files, bytes: totalBytes, pinned: false, failed: false };
    this.backups.unshift(entry);
    this.persist();
    this.pruneBackups();
    return entry;
  }

  /** Move one backup out of the list: kept in the trash for a grace period. */
  dropBackup(id) {
    const index = this.backups.findIndex((backup) => backup.id === id);
    if (index < 0) return false;
    const entry = this.backups[index];
    this.backups.splice(index, 1);
    const from = this.backupDir(id);
    const to = path.join(this.trashRoot(), `${id}-${Date.now()}`);
    let dir = null;
    try {
      fs.mkdirSync(this.trashRoot(), { recursive: true });
      fs.renameSync(from, to);
      dir = to;
    } catch {
      try {
        fs.rmSync(from, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    this.trash.unshift({ id, deletedAt: nowIso(), dir, backup: entry });
    this.persist();
    return true;
  }

  /** Keep the newest N removable backups; pinned and failed-round backups stay. */
  pruneBackups() {
    const keep = Number(this.settings.backupKeep) || 0;
    if (keep <= 0) return 0;
    const removable = this.backups.filter((backup) => !backup.pinned && !backup.failed);
    const excess = removable.slice(keep);
    for (const entry of excess) this.dropBackup(entry.id);
    return excess.length;
  }

  /** Physically delete trash older than the grace period. */
  purgeTrash() {
    const days = Math.max(1, Number(this.settings.backupTrashDays) || 7);
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const kept = [];
    let removed = 0;
    for (const item of this.trash) {
      const stamp = Date.parse(item.deletedAt);
      if (Number.isFinite(stamp) && stamp >= cutoff) {
        kept.push(item);
        continue;
      }
      removed += 1;
      const dir = item.dir || path.join(this.trashRoot(), item.id);
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* a locked directory is retried on the next sweep */
      }
    }
    if (kept.length !== this.trash.length) {
      this.trash = kept;
      this.persist();
    }
    return removed;
  }

  setPinned(id, pinned) {
    const entry = this.backups.find((backup) => backup.id === id);
    if (!entry) return null;
    entry.pinned = pinned === true;
    this.persist();
    return entry;
  }

  deleteBackup(id) {
    const entry = this.backups.find((backup) => backup.id === id);
    if (!entry) return false;
    return this.dropBackup(id);
  }

  /** Put one backup's files back into the profile. The caller restarts DSH to apply it. */
  restoreBackup(id) {
    if (this.busyUpdate || this.busyCheck) return { code: 'busy', message: '正在检查或更新插件，请等这轮结束再还原' };
    const entry = this.backups.find((backup) => backup.id === id);
    if (!entry) return { code: 'not-found', message: '这个备份已经不在了' };
    // The state we are about to leave is itself worth keeping.
    try {
      this.ensureBackup('before-restore', null);
    } catch {
      /* the restore itself is what the operator asked for */
    }
    const dir = this.backupDir(id);
    const { restored, missing } = this.copyFilesIntoProfile(dir, Object.keys(entry.files ?? {}));
    this.lastRestore = { at: nowIso(), backupId: id, restored, missing };
    this.persist();
    return { code: 'ok', restored, missing, restartRequired: true };
  }

  /** Can DSH still read the manifest on disk? The one file a half write kills. */
  verifyProfile() {
    const problems = [];
    const manifest = path.join(this.profileDir, 'package.json');
    try {
      const text = fs.readFileSync(manifest, 'utf8');
      if (!text.trim()) problems.push('package.json 是空的');
      else {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) problems.push('package.json 不是对象');
      }
    } catch (error) {
      // A profile without a manifest is not damage: there was nothing to corrupt.
      if (error?.code !== 'ENOENT') problems.push(`package.json 读不出来：${messageOf(error)}`);
    }
    return { ok: problems.length === 0, problems };
  }

  /** Copy names from one backup directory back into the profile, one atomic write each. */
  copyFilesIntoProfile(dir, names) {
    const restored = [];
    const missing = [];
    for (const name of names) {
      try {
        writeFileAtomic(path.join(this.profileDir, name), fs.readFileSync(path.join(dir, name)));
        restored.push(name);
      } catch {
        missing.push(name);
      }
    }
    return { restored, missing };
  }

  /**
   * The profile on disk stopped being readable: put this round's own backup
   * back right away, before the broken state can reach the next boot.
   * Returns the one-line message to show against the plugin that broke it.
   */
  repairProfile(reason) {
    const backup = this.update.backupId ? this.backups.find((entry) => entry.id === this.update.backupId) : null;
    if (!backup) return `${reason}；这一轮没有可用的更新前备份，请手动处理`;
    const { restored, missing } = this.copyFilesIntoProfile(this.backupDir(backup.id), Object.keys(backup.files ?? {}));
    this.lastRestore = { at: nowIso(), backupId: backup.id, restored, missing, auto: true, reason: 'profile-broken' };
    if (missing.length > 0) return `${reason}；自动还原时这些文件没写回去（${missing.join('、')}），请手动处理`;
    return `${reason}，已自动还原到本轮更新前`;
  }

  /**
   * A round that never reached its finally block means the host died mid-install.
   * Put the profile files back to the round's own backup so the next boot is the
   * state the user already had, then tell the page what happened.
   */
  autoRecover() {
    const recovery = this.recovery;
    if (!recovery) return null;
    if (this.recoveredRuns.includes(recovery.runId)) {
      this.recovery = null;
      this.persist();
      return null;
    }
    const backup = this.backups.find((entry) => entry.id === recovery.backupId);
    if (!backup) {
      this.recovery = null;
      this.update.status = 'interrupted';
      this.update.interruptReason = '上一轮更新被中断，但这一轮的更新前备份已经不在了，请在「更新前备份」里检查';
      this.lastAutoRecover = { code: 'no-backup', backupId: recovery.backupId, at: nowIso() };
      this.persist();
      return this.lastAutoRecover;
    }
    // No before-restore snapshot here: the state we leave behind is the crash itself.
    const when = recovery.startedAt ?? recovery.at;
    const where = recovery.current ? `更新「${recovery.current}」时` : '结束前';
    const health = this.verifyProfile();
    if (health.ok) {
      // The round stopped, the profile did not. Keep what did install; only say so.
      this.recoveredRuns = [...this.recoveredRuns, recovery.runId].slice(-50);
      this.update.status = 'interrupted';
      this.update.finishedAt = this.update.finishedAt ?? nowIso();
      this.update.interruptReason = `上一轮更新在 ${where}被中断（${when}）；检查过 profile，文件是好的，所以没有回退——已装好的插件保持原样，剩下的可以点「继续更新」补完`;
      this.lastAutoRecover = { code: 'kept', backupId: recovery.backupId, at: nowIso() };
      this.recovery = null;
      this.persist();
      return this.lastAutoRecover;
    }
    const { restored, missing } = this.copyFilesIntoProfile(this.backupDir(recovery.backupId), Object.keys(backup.files ?? {}));
    this.recoveredRuns = [...this.recoveredRuns, recovery.runId].slice(-50);
    this.update.status = 'interrupted';
    this.update.finishedAt = this.update.finishedAt ?? nowIso();
    this.update.interruptReason = `上一轮更新在 ${where}被中断（${when}），profile 文件已损坏（${health.problems.join('；')}），已自动回滚到更新前；可点「继续更新」重试`;
    this.lastRestore = { at: nowIso(), backupId: recovery.backupId, restored, missing, auto: true };
    this.lastAutoRecover = { code: missing.length > 0 ? 'partial' : 'ok', backupId: recovery.backupId, restored, missing, at: nowIso() };
    this.recovery = null;
    this.persist();
    return this.lastAutoRecover;
  }

  // ── history ────────────────────────────────────────────────────────────────

  pushHistory({ runId, startedAt, finishedAt, cancelled }) {
    const items = this.results.map((result) => ({
      name: result.name,
      title: result.title,
      from: result.from,
      to: result.to,
      status: result.status,
      message: result.message ?? null,
      at: result.at ?? null,
    }));
    this.history.unshift({ id: runId, startedAt, finishedAt, cancelled: cancelled === true, items });
    if (this.history.length > HISTORY_MAX) this.history.length = HISTORY_MAX;
  }

  clearHistory() {
    this.history = [];
    this.persist();
  }

  // ── check ──────────────────────────────────────────────────────────────────

  async runCheck(options = {}) {
    if (this.busyCheck) return false;
    if (this.busyUpdate) return false;
    const manager = this.ctx.pluginManager;
    if (!manager) {
      this.check = { ...this.check, status: 'error', error: 'pluginManager 服务不可用', finishedAt: nowIso() };
      this.persist();
      return false;
    }

    const reason = options.reason === 'auto' ? 'auto' : 'manual';
    // The page shows the previous round's unfinished rows at the bottom. Pressing
    // 检查 is the user asking for a clean answer, so it drops them; the re-check that
    // follows a round keeps them, because those rows are still the truth.
    if (reason === 'manual') this.lastRound = null;

    this.busyCheck = true;
    this.check = { status: 'running', startedAt: nowIso(), finishedAt: null, scanned: 0, total: 0, current: null, error: null };
    this.items = [];
    this.skipped = [];
    this.upToDate = 0;
    // A new check re-answers "what is outdated now", so the previous round's
    // per-plugin outcomes must not decorate the fresh list (they used to linger as
    // a stale 已完成 tag on a plugin that had just shown a new version). The round
    // itself stays in history, and the unfinished half of it stays in lastRound.
    this.results = [];
    this.persist();

    try {
      const bundles = await manager.listBundles();
      const candidates = (Array.isArray(bundles) ? bundles : []).filter(
        (bundle) => bundle && typeof bundle.name === 'string' && bundle.installed !== false && bundle.update === 'registry',
      );
      this.check.total = candidates.length;
      this.persist();

      for (const bundle of candidates) {
        this.check.current = bundle.name;
        this.persist();
        let listed;
        try {
          listed = await manager.listVersions(bundle.name, {});
        } catch (error) {
          this.skipped.push({ name: bundle.name, title: titleOf(bundle), reason: friendlyError(error), code: 'error' });
          this.check.scanned += 1;
          this.persist();
          continue;
        }

        if (!listed || listed.status !== 'listed') {
          this.skipped.push({ name: bundle.name, title: titleOf(bundle), reason: describeRefused(listed), code: listed?.problem ?? 'refused' });
          this.check.scanned += 1;
          this.persist();
          continue;
        }

        const candidate = pickCandidate(listed.versions, { allowPrerelease: this.settings.includePrereleases === true });
        if (candidate.version) {
          this.items.push({
            name: bundle.name,
            title: titleOf(bundle),
            from: listed.installed ?? bundle.version ?? '',
            to: candidate.version.version,
            publishedAt: candidate.version.publishedAt ?? null,
            prerelease: candidate.version.prerelease === true,
            description: bundle.meta?.description ?? bundle.description ?? null,
            rows: Array.isArray(bundle.rows) ? bundle.rows.map((row) => row.rowId).filter(Boolean) : [],
          });
        } else if (candidate.reason) {
          this.skipped.push({ name: bundle.name, title: titleOf(bundle), reason: candidate.reason, code: candidate.code });
        } else {
          this.upToDate += 1;
        }
        this.check.scanned += 1;
        this.persist();
      }

      // Every plugin failing with a raw error is almost always "the network is
      // gone", not "19 plugins are broken": say that once at the top instead of
      // making the user read 19 identical rows.
      const allErrored = this.check.scanned > 0 && this.skipped.length === this.check.scanned && this.skipped.every((entry) => entry.code === 'error');
      if (allErrored) {
        this.check.status = 'failed';
        this.check.error = `检查失败：连不上插件源（${this.check.scanned} 个插件都没查成），可能是网络断了，稍后重试即可`;
      } else {
        this.check.status = 'done';
      }
    } catch (error) {
      this.check.status = 'error';
      this.check.error = friendlyError(error);
    } finally {
      this.check.current = null;
      this.check.finishedAt = nowIso();
      this.lastCheckAt = this.check.finishedAt;
      this.busyCheck = false;
      // keep results of an earlier round visible; the list is what changed
      this.persist();
    }
    return true;
  }

  // ── update ─────────────────────────────────────────────────────────────────

  /**
   * Synchronous admission: validates the selection and opens the queue.
   * Returns the queued targets, or null when the request is rejected.
   */
  /**
   * Loader entries that are actually mounted right now, keyed the way the
   * manager keys its bundle rows. `null` means "cannot tell" — callers then
   * assume a row with an entry id is live, which is the conservative guess.
   */
  liveEntries() {
    let loader = null;
    try {
      loader = typeof this.ctx.get === 'function' ? this.ctx.get('loader') : null;
    } catch {
      loader = null;
    }
    if (!loader || typeof loader.entries !== 'function') return null;
    const ids = new Set();
    const names = new Set();
    try {
      for (const entry of loader.entries()) {
        const fiber = entry?.fiber;
        if (!fiber || fiber.uid == null) continue;
        // `entry.id` is the tree-qualified id the manager quotes back as
        // row.entryId (`include:<rowId>`), not the bare `options.id`.
        const id = entry.id;
        if (typeof id === 'string' && id !== '') ids.add(id);
        const name = entry?.options?.name;
        if (typeof name === 'string' && name !== '') names.add(name);
      }
    } catch {
      return null;
    }
    return { ids, names };
  }

  /**
   * Which of these bundles would have to be unplugged before they can be
   * replaced. Same condition that makes `updateBundle` refuse with
   * `bundle-in-use`: a row still carried by a mounted loader entry.
   */
  async runningPlugins(names) {
    const manager = this.ctx.pluginManager;
    const wanted = new Set(Array.isArray(names) ? names : []);
    if (wanted.size === 0 || !manager || typeof manager.listBundles !== 'function') return [];
    let bundles = [];
    try {
      bundles = await manager.listBundles();
    } catch {
      return [];
    }
    const live = this.liveEntries();
    const out = [];
    for (const bundle of Array.isArray(bundles) ? bundles : []) {
      if (!bundle || !wanted.has(bundle.name)) continue;
      const rows = Array.isArray(bundle.rows) ? bundle.rows.map(normaliseRow).filter(Boolean) : [];
      const hit = rows.filter((row) => rowIsLive(row, live));
      if (hit.length > 0) {
        out.push({
          name: bundle.name,
          title: titleOf(bundle),
          plugins: hit.map((row) => row.moduleName ?? row.entryId).filter(Boolean),
        });
      }
    }
    return out;
  }

  /**
   * The loader rows a bundle has mounted right now, each carrying the entry id the
   * per-plugin switch takes (`include:<rowId>`). Rows that are not mounted, or that
   * have no entry id, are dropped: they cannot be switched and do not block an update.
   */
  async mountedRows(name) {
    const manager = this.ctx.pluginManager;
    const live = this.liveEntries();
    const rows = [];
    const seen = new Set();
    let bundles = [];
    try {
      bundles = await manager.listBundles();
    } catch {
      return rows;
    }
    const bundle = (Array.isArray(bundles) ? bundles : []).find((item) => item && item.name === name);
    for (const row of Array.isArray(bundle?.rows) ? bundle.rows.map(normaliseRow).filter(Boolean) : []) {
      if (!row.entryId || seen.has(row.entryId) || !rowIsLive(row, live)) continue;
      seen.add(row.entryId);
      rows.push(row);
    }
    return rows;
  }

  /**
   * Switch one plugin entry on or off. The manager keys entries by the tree-qualified
   * id, so a host that only knows the bare row id is retried once without the prefix.
   */
  async switchEntry(manager, entryId, enabled) {
    const bare = typeof entryId === 'string' && entryId.includes(':') ? entryId.slice(entryId.indexOf(':') + 1) : null;
    const attempts = bare && bare !== entryId ? [entryId, bare] : [entryId];
    let last = null;
    for (const id of attempts) {
      try {
        return await manager.setPluginEnabled(id, enabled);
      } catch (error) {
        last = error;
        const code = String((error && error.code) || '');
        if (code === 'unknown-plugin') continue;
        throw error;
      }
    }
    throw last ?? new Error('插件的启用状态没能改过来');
  }

  /**
   * Stop everything a bundle has mounted before it is replaced.
   *
   * A bundle-level deselect only rewrites the profile manifest: with HMR mounted the
   * host answers `restart-required / package-moved` and returns before it applies the
   * generation, so every row keeps running and `updateBundle` then refuses with
   * `bundle-in-use`. Switching the rows off through the plugin entries is what the
   * Plugins page's own switch does, and that one applies live.
   * @returns the entries switched off, the bundles switched off, the ones still
   * running, and why.
   */
  async unplugForUpdate(name) {
    const manager = this.ctx.pluginManager;
    const entries = [];
    const bundles = [];
    const errors = [];
    let restartReason = null;
    if (manager && typeof manager.setPluginEnabled === 'function') {
      for (const row of await this.mountedRows(name)) {
        try {
          const outcome = await this.switchEntry(manager, row.entryId, false);
          if (outcome?.application === 'failed') errors.push(`${row.entryId}: 停用失败`);
          else {
            entries.push(row.entryId);
            if (outcome?.restartReason) restartReason = outcome.restartReason;
          }
        } catch (error) {
          errors.push(`${row.entryId}: ${messageOf(error)}`);
        }
      }
    }
    let left = await this.runningPlugins([name]);
    if (left.length > 0 && manager && typeof manager.setBundleEnabled === 'function') {
      // Last resort, and only when it is honest about it: this path cannot apply live.
      try {
        const outcome = await manager.setBundleEnabled(name, false);
        if (outcome?.application === 'failed') {
          errors.push(`bundle 停用失败（${outcome?.restartReason ?? outcome?.application}）`);
        } else {
          // `restart-required` still rewrites the profile manifest, so the bundle has
          // to be switched back on even when the rows kept running — otherwise the
          // round would leave a plugin that disappears on the next start.
          bundles.push(name);
          if (outcome?.application === 'restart-required' || outcome?.restartReason) {
            restartReason = outcome?.restartReason ?? outcome?.application;
            errors.push(`bundle 停用没有即时生效（${restartReason}）`);
          }
        }
      } catch (error) {
        errors.push(messageOf(error));
      }
      left = await this.runningPlugins([name]);
    }
    return { entries, bundles, left, errors, restartReason };
  }

  /**
   * Put back the plugins a past round unplugged for its update. A round that died
   * between the unplug and the re-enable leaves them switched off in the profile
   * manifest, and the next start would honour that.
   */
  reviveLeftovers() {
    const rows = Array.isArray(this.update?.disabledEntries) ? this.update.disabledEntries.slice() : [];
    const manager = this.ctx.pluginManager;
    if (rows.length === 0 || !manager || typeof manager.setPluginEnabled !== 'function') return Promise.resolve(0);
    return (async () => {
      let revived = 0;
      for (const row of rows) {
        try {
          await this.switchEntry(manager, row.entryId, true);
          revived += 1;
        } catch {
          /* a package that is gone answers `unknown-plugin`; nothing to switch back */
        }
        this.update.disabledEntries = (this.update.disabledEntries ?? []).filter((entry) => entry !== row);
      }
      if (!this.busyUpdate) {
        this.update.disabledNames = [];
        this.persist();
      }
      return revived;
    })();
  }

  beginUpdate(names, { resume = false, allowDisable = false, remember = false } = {}) {
    if (this.busyUpdate || this.busyCheck) return null;
    if (!this.ctx.pluginManager) return null;

    const selected = resume
      ? this.pending.slice()
      : Array.isArray(names)
        ? names.filter((name) => typeof name === 'string')
        : [];
    const targets = selected
      .map((name) => this.items.find((item) => item.name === name))
      .filter((item) => item && item.to);
    if (targets.length === 0) return null;

    this.busyUpdate = true;
    this.update = {
      status: 'running',
      startedAt: nowIso(),
      finishedAt: null,
      current: null,
      step: null,
      done: 0,
      total: targets.length,
      cancel: false,
      interruptReason: null,
      runId: randomUUID(),
      backupId: null,
      allowDisable: allowDisable === true,
      remember: remember === true,
      disabledNames: [],
      disabledEntries: [],
    };
    this.results = [];
    this.pending = targets.map((item) => item.name);
    this.persist();
    return targets;
  }

  /**
   * Retry the native enable/reload step: the same thing the Plugins page's 启用
   * does. It re-mounts the bundle with the code now on disk, which is enough for
   * most updated plugins and only falls back to a restart when it is not.
   */
  async tryReload(name) {
    const manager = this.ctx.pluginManager;
    if (!manager || typeof manager.setBundleEnabled !== 'function') return null;
    try {
      const again = await manager.setBundleEnabled(name, true);
      return again?.application ?? null;
    } catch {
      return null;
    }
  }

  /**
   * One update, through whatever native path this DSH version actually offers:
   *   1. `updateBundle` — the versioned entry the official Plugins page uses;
   *   2. `removeBundle` + `installBundle` — the same two steps that page falls
   *      back to, kept here so a host that drops updateBundle only costs a
   *      restart, not a broken button;
   *   3. neither exists — say so in plain words instead of throwing.
   */
  async nativeUpdate(manager, item) {
    if (typeof manager.updateBundle === 'function') {
      const payload = await manager.updateBundle(item.name, item.to, { requestId: this.update.requestId });
      return { mode: 'update', payload };
    }
    if (typeof manager.removeBundle === 'function' && typeof manager.installBundle === 'function') {
      const removed = await manager.removeBundle(item.name);
      if (removed && removed.application === 'failed') {
        return { mode: 'fallback', payload: { from: item.from, to: item.to, step: 'remove', result: removed } };
      }
      const installed = await manager.installBundle(`${item.name}@${item.to}`, {
        requestId: this.update.requestId,
        expected: { name: item.name, version: item.to }
      });
      return { mode: 'fallback', payload: { from: item.from, to: item.to, step: 'install', result: installed } };
    }
    throw new Error('当前 DSH 版本没有提供原生更新方法（updateBundle 与 installBundle 都不可用），请在插件页手动更新这一个');
  }

  /** Runs the queue one plugin at a time; the HTTP route never waits for it. */
  async runUpdate(targets) {
    const manager = this.ctx.pluginManager;
    if (!manager) {
      this.busyUpdate = false;
      this.update = { ...this.update, status: 'failed', finishedAt: nowIso(), interruptReason: 'pluginManager 服务不可用' };
      this.persist();
      return;
    }
    try {
      try {
        const backup = this.ensureBackup('before-update', this.update.runId);
        if (backup) this.update.backupId = backup.id;
        this.persist();
      } catch (error) {
        try {
          console.warn('[dsh-batch-update] backup failed, updating without it: ' + messageOf(error));
        } catch {
          /* ignore */
        }
      }
      for (const item of targets) {
        if (this.update.cancel) break;
        this.update.current = item.name;
        this.update.step = 'checking';
        this.update.requestId = randomUUID();
        this.currentRequestId = this.update.requestId;
        this.pending = this.pending.filter((name) => name !== item.name);
        this.persist();

        try {
          // A bundle that is running right now cannot be replaced. Either the
          // caller agreed to have it unplugged, or this one is skipped without
          // touching anything.
          const running = await this.runningPlugins([item.name]);
          if (running.length > 0) {
            if (!this.update.allowDisable) throw new NeedsOff(running[0]);
            this.update.step = 'off';
            this.persist();
            const unplugged = await this.unplugForUpdate(item.name);
            if (unplugged.entries.length > 0) {
              this.update.disabledEntries = (this.update.disabledEntries ?? []).concat(
                unplugged.entries.map((entryId) => ({ name: item.name, entryId })),
              );
            }
            if (unplugged.bundles?.length > 0) {
              this.update.disabledNames = (this.update.disabledNames ?? []).concat(unplugged.bundles);
            }
            if (unplugged.left.length > 0) {
              const hint = unplugged.restartReason ? '（需要重启 DSH 才能生效）' : '';
              const why = unplugged.errors.length > 0 ? `：${unplugged.errors.join('；')}` : '';
              throw new Error(`停用没生效${hint}，已跳过 ${unplugged.left[0]?.name ?? item.name}${why}`);
            }
            // "不再弹窗" is a promise about a working round, so it is recorded when the
            // round ends clean (see `finally`), not the moment an unplug succeeds.
            this.update.step = 'checking';
            this.persist();
          }
          const outcome = await this.nativeUpdate(manager, item);
          const payload = outcome?.payload;
          let application = payload?.result?.application ?? 'failed';
          let message = null;
          if (application === 'restart-required') {
            this.update.step = 'installing';
            this.persist();
            const reloaded = await this.tryReload(item.name);
            if (reloaded === 'applied') {
              application = 'applied';
              message = '已重新加载生效';
            } else if (typeof reloaded === 'string') {
              application = reloaded;
            }
          }
          if (outcome?.mode === 'fallback' && !message && application === 'applied') {
            message = '已更新（本 DSH 版本没有 updateBundle，走了等效的卸载 + 安装路径）';
          }
          const status =
            application === 'applied' ? 'ok' : application === 'restart-required' ? 'restart' : application === 'overridden' ? 'warn' : 'failed';
          // `updateBundle` writes the profile manifest itself, so the only defence
          // against a half-written one is to read it back now and repair on the spot.
          const health = status === 'failed' ? { ok: true, problems: [] } : this.verifyProfile();
          const healthFailure = health.ok ? null : this.repairProfile(`更新「${item.name}」后 profile 文件损坏（${health.problems.join('；')}）`);
          this.results.push({
            name: item.name,
            title: item.title,
            from: item.from,
            to: item.to,
            status: healthFailure ? 'failed' : status,
            application: healthFailure ? 'failed' : application,
            restartReason: payload?.result?.restartReason ?? null,
            message:
              healthFailure ??
              message ??
              (status === 'failed'
                ? describeFailure(payload)
                : status === 'warn'
                  ? '已安装，但有更高优先级的配置覆盖了它'
                  : status === 'restart'
                    ? restartText(payload?.result)
                    : null),
            at: nowIso(),
          });
          if (healthFailure) {
            this.update.interruptReason = healthFailure;
            this.update.done += 1;
            this.update.step = null;
            this.persist();
            break;
          }
        } catch (error) {
          this.results.push({
            name: item.name,
            title: item.title,
            from: item.from,
            to: item.to,
            status: 'failed',
            application: 'failed',
            message: messageOf(error),
            at: nowIso(),
          });
        }

        const switched = (this.update.disabledEntries ?? []).filter((row) => row.name === item.name);
        if (switched.length > 0) {
          this.update.step = 'on';
          this.persist();
          for (const row of switched) {
            try {
              await this.switchEntry(manager, row.entryId, true);
            } catch {
              /* the safety net in `finally` retries */
            }
            this.update.disabledEntries = (this.update.disabledEntries ?? []).filter((entry) => entry !== row);
          }
        }

        if (this.update.disabledNames.includes(item.name)) {
          this.update.step = 'on';
          this.persist();
          try {
            await manager.setBundleEnabled(item.name, true);
          } catch {
            /* the safety net in `finally` retries */
          }
          this.update.disabledNames = this.update.disabledNames.filter((name) => name !== item.name);
        }

        this.update.done += 1;
        this.update.step = null;
        this.persist();

        // The plugin that owns this page was just replaced on disk.
        if (item.name === 'dsh-batch-update') {
          this.update.interruptReason = '更新管理器自身已更新，需要重启 DSH 才能继续';
          break;
        }
      }
    } finally {
      // Whatever happened, nothing stays unplugged because of this round.
      for (const row of (this.update.disabledEntries ?? []).slice()) {
        try {
          await this.switchEntry(manager, row.entryId, true);
        } catch {
          /* the next start re-enables it from the profile manifest */
        }
      }
      this.update.disabledEntries = [];
      for (const name of this.update.disabledNames.slice()) {
        try {
          await manager.setBundleEnabled(name, true);
        } catch {
          /* the next start re-enables it from the profile manifest */
        }
      }
      this.update.disabledNames = [];
      const cancelled = this.update.cancel;
      this.update.status = cancelled ? 'cancelled' : 'done';
      this.update.finishedAt = nowIso();
      this.update.current = null;
      this.update.step = null;
      this.currentRequestId = null;
      this.busyUpdate = false;
      // Only a round that finished clean may keep the "do not ask again" promise:
      // a round that ran into a plugin it could not stop has to ask next time.
      const cleanRound = !cancelled && !this.results.some((result) => result.status === 'failed');
      if (this.update.remember === true && cleanRound && this.settings.autoDisableInUse !== true) {
        try {
          this.patchSettings({ autoDisableInUse: true });
        } catch {
          /* the setting is a convenience; the round's outcome does not depend on it */
        }
      }
      // Hold on to the outcome: the page lists the plugins this round could not
      // finish at the bottom, with the reason, and a manual check is what clears them.
      if (this.results.length > 0) {
        this.lastRound = {
          runId: this.update.runId,
          finishedAt: this.update.finishedAt,
          interrupted: this.update.interruptReason ?? null,
          results: this.results.map((result) => ({
            name: result.name,
            title: result.title ?? null,
            status: result.status,
            message: result.message ?? null,
          })),
        };
      }
      if (!cancelled && this.pending.length > 0) {
        this.update.interruptReason = this.update.interruptReason ?? '还有插件未更新';
      }
      // A round with a failure keeps its backup for good: that is the state to go back to.
      if (this.update.backupId && this.results.some((result) => result.status === 'failed')) {
        const backup = this.backups.find((entry) => entry.id === this.update.backupId);
        if (backup) {
          backup.failed = true;
          backup.lastRunId = this.update.runId;
        }
      }
      try {
        this.pushHistory({
          runId: this.update.runId,
          startedAt: this.update.startedAt,
          finishedAt: this.update.finishedAt,
          cancelled,
        });
      } catch {
        /* history is a convenience, never the outcome */
      }
      try {
        this.pruneBackups();
        this.purgeTrash();
      } catch {
        /* cleanup must never fail the round */
      }
      this.persist();
      // The list is stale the moment a round ends: the rows that just installed are
      // no longer candidates, and the user asked not to press 检查 again. A cancelled
      // round is left alone (it was stopped on purpose), and so is a round that
      // replaced this very plugin: nothing of the old process can drive a manager it
      // no longer owns.
      const selfUpdated = this.results.some((result) => result.name === 'dsh-batch-update');
      if (!cancelled && !selfUpdated) {
        void this.runCheck({ reason: 'auto' }).catch(() => {
          /* the round's own outcome is already on screen */
        });
      }
    }
    return true;
  }

  cancel() {
    if (this.update.status !== 'running') return false;
    this.update.cancel = true;
    this.persist();
    return true;
  }

  onProgress(progress) {
    if (!progress || this.update.status !== 'running') return;
    if (this.currentRequestId && progress.requestId !== this.currentRequestId) return;
    const step = progress.step;
    if (!step || step === this.update.step) return;
    this.update.step = step;
    this.persist();
  }
}

/** A bundle row, however this DSH version happens to shape it. */
function normaliseRow(row) {
  if (typeof row === 'string') return row === '' ? null : { rowId: row, moduleName: null, entryId: null };
  if (!row || typeof row !== 'object') return null;
  return {
    rowId: typeof row.rowId === 'string' ? row.rowId : null,
    moduleName: typeof row.moduleName === 'string' ? row.moduleName : typeof row.name === 'string' ? row.name : null,
    entryId: typeof row.entryId === 'string' && row.entryId !== '' ? row.entryId : null,
  };
}

/**
 * Is one row currently mounted?
 *
 * The engine fills `entryId` only when exactly one live entry carries the row,
 * and it writes the loader entry id itself (`include:<rowId>`). So the id is
 * the whole answer: a module name is shared by every bundle that mounts the
 * same package (agent presets, for one), and a row with no entry id is not
 * mounted at all. When the loader cannot be read, a row that owns an entry id
 * is assumed live — the conservative way round.
 */
function rowIsLive(row, live) {
  if (!row.entryId) return false;
  if (!live) return true;
  return live.ids.has(row.entryId);
}

/** Thrown when a running bundle needs to be unplugged and the caller did not agree to it. */
class NeedsOff extends Error {
  constructor(running) {
    super('插件正在运行，更新前需要先停用它');
    this.code = 'needs-off';
    this.running = running;
  }
}

function send(res, status, body) {
  try {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(text);
  } catch {
    try {
      res.destroy();
    } catch {
      /* ignore */
    }
  }
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

/** Cross-site POST carries an Origin that differs from Host; loopback scripts carry none. */
function crossOrigin(req) {
  const origin = req.headers?.origin;
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    const host = String(req.headers?.host ?? '');
    return !(parsed.host === host && (parsed.protocol === 'http:' || parsed.protocol === 'https:'));
  } catch {
    return true;
  }
}

export function apply(ctx) {
  const center = new BatchUpdater(ctx);
  if (center.recovery) {
    try {
      const outcome = center.autoRecover();
      if (outcome && (outcome.code === 'ok' || outcome.code === 'partial' || outcome.code === 'kept')) {
        console.warn('[dsh-batch-update] previous round was cut short; recovery outcome: ' + outcome.code);
        // The list on disk describes the round that just got rolled back; re-read it.
        const timer = setTimeout(() => {
          try {
            if (!center.busyUpdate && !center.busyCheck) void center.runCheck();
          } catch {
            /* a boot-time check must never break startup */
          }
        }, 3000);
        timer.unref?.();
      }
    } catch (error) {
      console.error('[dsh-batch-update] auto recover failed: ' + messageOf(error));
    }
  }

  // A round that was cut short may have left a plugin switched off; put it back.
  const revive = setTimeout(() => {
    try {
      if (!center.busyUpdate && !center.busyCheck) void center.reviveLeftovers();
    } catch {
      /* a boot-time repair must never break startup */
    }
  }, 2000);
  revive.unref?.();

  // Background schedule: silent registry checks only, never installs.
  let timers = [];
  const clearTimers = () => {
    for (const timer of timers) clearTimeout(timer);
    timers = [];
  };
  const armSchedule = () => {
    clearTimers();
    const settings = center.settings;
    const trigger = () => {
      if (center.busyCheck || center.busyUpdate) return;
      void center.runCheck();
    };
    if (settings.checkOnStart) {
      timers.push(setTimeout(trigger, Math.max(0, Number(settings.startupDelaySeconds) || 0) * 1000));
    }
    const hours = Number(settings.intervalHours) || 0;
    if (hours > 0) {
      timers.push(setInterval(trigger, hours * 60 * 60 * 1000));
    }
  };
  center.onSettings = armSchedule;
  ctx.effect(() => {
    armSchedule();
    return clearTimers;
  }, 'dsh-batch-update: background check schedule');

  ctx.on('plugin-manager/update-state', (progress) => {
    try {
      center.onProgress(progress);
    } catch {
      /* never let a progress notification break the update */
    }
  });

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: ROUTE,
        handler: async (req, res) => {
          try {
            const url = new URL(req.url ?? '/', 'http://dsh.local');
            const route = url.pathname;
            const method = String(req.method ?? 'GET').toUpperCase();

            if (method !== 'GET' && crossOrigin(req)) {
              return send(res, 403, { ok: false, error: { code: 'forbidden', message: 'cross-origin request rejected' } });
            }

            if (method === 'GET' && (route === ROUTE || route === `${ROUTE}/state`)) {
              return send(res, 200, { ok: true, data: center.snapshot() });
            }

            if (method === 'POST' && route === `${ROUTE}/check`) {
              if (center.busyCheck) return send(res, 200, { ok: true, data: { started: false, running: true } });
              if (center.busyUpdate) return send(res, 409, { ok: false, error: { code: 'busy', message: '正在更新插件，检查会稍后开始' } });
              void center.runCheck();
              return send(res, 200, { ok: true, data: { started: true } });
            }

            if (method === 'POST' && route === `${ROUTE}/preflight`) {
              const body = await readBody(req);
              const names = Array.isArray(body?.names) ? body.names.filter((name) => typeof name === 'string') : [];
              const inUse = await center.runningPlugins(names);
              return send(res, 200, {
                ok: true,
                data: { inUse, autoDisable: center.settings.autoDisableInUse === true },
              });
            }

            if (method === 'POST' && route === `${ROUTE}/update`) {
              const body = await readBody(req);
              if (center.busyUpdate) return send(res, 409, { ok: false, error: { code: 'busy', message: '已经有一轮更新在进行中' } });
              if (center.busyCheck) return send(res, 409, { ok: false, error: { code: 'busy', message: '正在检查更新，请稍等' } });
              const names = Array.isArray(body?.names) ? body.names : body?.resume === true ? [] : center.items.map((item) => item.name);
              if (body?.resume === true && center.pending.length === 0) {
                return send(res, 409, { ok: false, error: { code: 'nothing', message: '没有待继续的更新' } });
              }
              if (names.length === 0 && body?.resume !== true) {
                return send(res, 400, { ok: false, error: { code: 'nothing', message: '没有选中可更新的插件' } });
              }
              const targets = center.beginUpdate(names, {
                resume: body?.resume === true,
                allowDisable: body?.allowDisable === true,
                remember: body?.remember === true,
              });
              if (!targets) return send(res, 409, { ok: false, error: { code: 'nothing', message: '没有可更新的目标' } });
              void center.runUpdate(targets).catch((error) => {
                try {
                  console.error('[dsh-batch-update] update loop failed: ' + messageOf(error));
                } catch {
                  /* ignore */
                }
              });
              return send(res, 200, { ok: true, data: center.snapshot() });
            }

            if (method === 'POST' && route === `${ROUTE}/cancel`) {
              const cancelled = center.cancel();
              return send(res, 200, { ok: true, data: { cancelled, state: center.snapshot() } });
            }

            if (method === 'GET' && route === `${ROUTE}/diag`) {
              // Read-only: what the manager calls a row, and what the loader calls a live entry.
              let bundles = [];
              try {
                bundles = await center.ctx.pluginManager.listBundles();
              } catch {
                bundles = [];
              }
              const live = center.liveEntries();
              return send(res, 200, {
                ok: true,
                data: {
                  loaderReadable: live !== null,
                  liveEntryIds: live ? [...live.ids].slice(0, 400) : [],
                  liveNames: live ? [...live.names].slice(0, 400) : [],
                  bundles: (Array.isArray(bundles) ? bundles : []).slice(0, 400).map((bundle) => ({
                    name: bundle?.name,
                    enabled: bundle?.enabled,
                    rows: (Array.isArray(bundle?.rows) ? bundle.rows : []).slice(0, 12).map((row) => normaliseRow(row)),
                    rawRow: Array.isArray(bundle?.rows) ? bundle.rows.slice(0, 2) : [],
                  })),
                },
              });
            }

            if (method === 'POST' && route === `${ROUTE}/settings`) {
              const body = await readBody(req);
              const settings = center.patchSettings(body);
              return send(res, 200, { ok: true, data: { settings, state: center.snapshot() } });
            }

            if (method === 'POST' && route === `${ROUTE}/backup/restore`) {
              const body = await readBody(req);
              const id = typeof body?.id === 'string' ? body.id : '';
              const outcome = center.restoreBackup(id);
              if (outcome.code !== 'ok') return send(res, outcome.code === 'busy' ? 409 : 404, { ok: false, error: outcome });
              return send(res, 200, { ok: true, data: { ...outcome, state: center.snapshot() } });
            }

            if (method === 'POST' && route === `${ROUTE}/backup/pin`) {
              const body = await readBody(req);
              const entry = center.setPinned(typeof body?.id === 'string' ? body.id : '', body?.pinned === true);
              if (!entry) return send(res, 404, { ok: false, error: { code: 'not-found', message: '这个备份已经不在了' } });
              return send(res, 200, { ok: true, data: { backup: entry, state: center.snapshot() } });
            }

            if (method === 'POST' && route === `${ROUTE}/backup/delete`) {
              const body = await readBody(req);
              const removed = center.deleteBackup(typeof body?.id === 'string' ? body.id : '');
              if (!removed) return send(res, 404, { ok: false, error: { code: 'not-found', message: '这个备份已经不在了' } });
              return send(res, 200, { ok: true, data: { state: center.snapshot() } });
            }

            if (method === 'POST' && route === `${ROUTE}/history/clear`) {
              center.clearHistory();
              return send(res, 200, { ok: true, data: { state: center.snapshot() } });
            }

            return send(res, 404, { ok: false, error: { code: 'not-found', message: `unknown route ${method} ${route}` } });
          } catch (error) {
            return send(res, 500, { ok: false, error: { code: 'internal', message: messageOf(error) } });
          }
        },
      }),
    'dsh-batch-update: http routes',
  );
}
