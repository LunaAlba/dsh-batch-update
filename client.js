/**
 * dsh-batch-update — Client half.
 *
 * One Settings page (settings.section) that lists updatable bundles and
 * drives the Host-owned queue. It never runs the loop itself: closing the
 * page does not stop a check or an update.
 *
 * Everything optional is probed, never required: the restart button only
 * appears when dsh-restart-now answers, and settings/backups/history are plain
 * routes on our own Host half.
 */
window.__ModuleLoader__.load({
  id: 'dsh-batch-update',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useCallback = React.useCallback;
    const useMemo = React.useMemo;

    const NS = 'dsh-batch-update';
    const API = '/api/batch-update';
    // A restart is offered only through a plugin that exposes a same-origin restart
    // endpoint. Today that is dsh-restart-now; a different restart plugin can be
    // supported by appending its own {status, restart} pair here (any plugin that
    // answers GET status with 2xx and accepts POST restart will do).
    const RESTART_PROVIDERS = [
      { id: 'dsh-restart-now', status: '/plugins/dsh-restart-now/status', restart: '/plugins/dsh-restart-now/restart' },
    ];
    // The page copy always renders in Chinese: the operator reads Chinese even when
    // the shell auto-detected an English browser locale. English stays registered
    // for the shell namespace, not for this page.
    const PAGE_LANG = 'zh-CN';

    const zh = {
      'nav.label': '插件更新',
      intro: '统一检查所有可更新的插件，勾选后依次更新。关掉这个页面也不会中断，进度保存在后台。',
      check: '检查更新',
      recheck: '重新检查',
      update: '更新选中',
      cancel: '取消剩余更新',
      resume: '继续更新',
      selectAll: '全选',
      selected: '已选 {n} 项',
      lastCheck: '上次检查：{time}',
      never: '尚未检查过',
      updatable: '{n} 个插件可更新',
      uptodate: '全部已是最新版本',
      emptyHint: '点「检查更新」看看有没有新版本。',
      skippedTitle: '另有 {n} 个插件暂时不能在这里更新',
      checkRunning: '正在检查（{done}/{total}）…',
      updateRunning: '正在更新 {name}（{done}/{total}）',
      stepChecking: '校验版本',
      stepRemoving: '移除旧版本',
      stepInstalling: '安装新版本',
      stepRestoring: '回滚',
      stepOff: '正在停用插件',
      stepOn: '正在恢复插件',
      waiting: '等待',
      working: '更新中',
      doneOk: '已完成',
      tagRestart: '需重启',
      tagWarn: '已覆盖',
      tagFailed: '失败',
      summary: '成功 {ok} 个 · 需重启 {restart} 个 · 失败 {failed} 个',
      restartHint: '有插件需要重启 DSH 才能生效。',
      restartNow: '立即重启',
      restartUnavailable: '重启 DSH 即可生效（检测到能重启的插件时会直接给出按钮）',
      restarting: '正在重启…',
      interrupted: '{msg}',
      resumeHint: '还有 {n} 个插件没更新，可以接着更新。',
      checkFailed: '检查失败：{msg}',
      updateFailed: '操作失败：{msg}',
      version: '{from} → {to}',
      published: '发布于 {date}',
      upToDateCount: '已是最新：{n} 个',
      unfinishedTitle: '本轮未更新（{n} 个）',
      unfinishedAll: '这轮没更新成功的插件都在下面，重新检查后再选。',
      unfinishedReason: '这轮没更新成功',
      inUseTitle: '这些插件正在运行',
      inUseIntro: '它们正被 DSH 使用，更新前必须先停用，更新完再自动启用。停用期间它们的功能会暂时中断，更新完成后立即恢复。',
      inUseRemember: '以后都自动处理，不再询问',
      inUseCancel: '取消',
      inUseContinue: '停用并更新',
      autoDisableInUse: '遇到正在运行的插件时自动处理',
      autoDisableInUseHint: '开启后不再弹窗询问，更新前自动停用、更新后自动启用。',
      settingsTitle: '自动检查',
      settingsHint: '只做检查，不自动安装。检查在后台进行，不消耗模型调用。',
      checkOnStart: '启动 DSH 后自动检查一次',
      startupDelay: '启动后延迟（秒）',
      intervalHours: '定时检查间隔',
      intervalOff: '关闭',
      interval6: '每 6 小时',
      interval12: '每 12 小时',
      interval24: '每 24 小时',
      includePrereleases: '允许更新到预发布版本',
      includePrereleasesHint: '默认只更新正式版；开启后预发布版本也会出现在列表里。',
      saveFailed: '设置保存失败：{msg}',
      backupTitle: '更新前备份',
      backupHint: '每轮更新前保存 profile 的三份关键文件，更新中出问题时可以一键还原。',
      backupEmpty: '还没有备份。',
      backupReasonUpdate: '更新前',
      backupReasonRestore: '还原前',
      backupReasonFailed: '失败前',
      backupPinned: '已固定',
      backupPin: '固定',
      backupUnpin: '取消固定',
      backupRestore: '还原',
      backupDelete: '删除',
      backupRestoreConfirm: '把这个备份里的文件写回 profile？写回后需要重启 DSH 才会生效。',
      backupDeleteConfirm: '删除这个备份？（先进回收站，{days} 天后才真正删除）',
      backupTrashNote: '回收站里还有 {n} 个备份，{days} 天后自动删除。',
      backupRestored: '已还原 {n} 个文件，重启 DSH 后生效。',
      backupFailed: '备份失败：{msg}',
      recheckForBackup: '备份是上一次更新前的状态，还原后请重新检查更新。',
      backupKeep: '保留备份数',
      backupKeepHint: '0 表示不自动清理；固定和失败前的备份永远不会被清理。',
      trashDays: '删除后保留（天）',
      historyTitle: '更新历史',
      historyEmpty: '还没有更新记录。',
      historyClear: '清空历史',
      historyRound: '{time} · 成功 {ok} · 需重启 {restart} · 失败 {failed}',
      historyCancelled: '（已取消剩余项）',
      refresh: '刷新',
    };
    const en = {
      'nav.label': 'Plugin updates',
      intro: 'Check every updatable plugin at once, tick the ones you want, and update them one by one. Closing this page does not stop it — progress lives in the background.',
      check: 'Check for updates',
      recheck: 'Check again',
      update: 'Update selected',
      cancel: 'Cancel remaining',
      resume: 'Continue',
      selectAll: 'Select all',
      selected: '{n} selected',
      lastCheck: 'Last check: {time}',
      never: 'Not checked yet',
      updatable: '{n} plugin(s) can update',
      uptodate: 'Everything is up to date',
      emptyHint: 'Run a check to see whether newer versions exist.',
      skippedTitle: '{n} plugin(s) cannot be updated here',
      checkRunning: 'Checking ({done}/{total})…',
      updateRunning: 'Updating {name} ({done}/{total})',
      stepChecking: 'Verifying version',
      stepRemoving: 'Removing old version',
      stepInstalling: 'Installing new version',
      stepRestoring: 'Rolling back',
      stepOff: 'Pausing the plugin',
      stepOn: 'Bringing the plugin back',
      waiting: 'Waiting',
      working: 'Updating',
      doneOk: 'Done',
      tagRestart: 'Restart needed',
      tagWarn: 'Overridden',
      tagFailed: 'Failed',
      summary: '{ok} succeeded · {restart} need a restart · {failed} failed',
      restartHint: 'Some plugins need a DSH restart before their new version runs.',
      restartNow: 'Restart now',
      restartUnavailable: 'Restart DSH to apply (a restart button appears when a restart plugin is detected)',
      restarting: 'Restarting…',
      interrupted: '{msg}',
      resumeHint: '{n} plugin(s) are still pending; you can continue.',
      checkFailed: 'Check failed: {msg}',
      updateFailed: 'Action failed: {msg}',
      version: '{from} → {to}',
      published: 'Published {date}',
      upToDateCount: 'Up to date: {n}',
      unfinishedTitle: 'Not updated this round ({n})',
      unfinishedAll: 'The plugins this round could not finish are listed below; check again before picking them.',
      unfinishedReason: 'This round could not update it',
      inUseTitle: 'These plugins are running',
      inUseIntro: 'DSH is using them right now, so they have to be unplugged before the update and plugged back in afterwards. Their features pause during the swap and come back as soon as it is done.',
      inUseRemember: 'Always do this without asking',
      inUseCancel: 'Cancel',
      inUseContinue: 'Pause and update',
      autoDisableInUse: 'Handle running plugins automatically',
      autoDisableInUseHint: 'When on, no dialog appears: plugins are paused before the update and enabled again afterwards.',
      settingsTitle: 'Automatic checks',
      settingsHint: 'Checks only, never installs. They run in the background and cost no model calls.',
      checkOnStart: 'Check once after DSH starts',
      startupDelay: 'Startup delay (seconds)',
      intervalHours: 'Recurring check',
      intervalOff: 'Off',
      interval6: 'Every 6 hours',
      interval12: 'Every 12 hours',
      interval24: 'Every 24 hours',
      includePrereleases: 'Allow prerelease versions',
      includePrereleasesHint: 'Stable releases only by default; enable to list prereleases too.',
      saveFailed: 'Could not save settings: {msg}',
      backupTitle: 'Backups before updating',
      backupHint: 'Before each round the three profile files are saved so a bad update can be rolled back.',
      backupEmpty: 'No backups yet.',
      backupReasonUpdate: 'Before update',
      backupReasonRestore: 'Before restore',
      backupReasonFailed: 'Before failure',
      backupPinned: 'Pinned',
      backupPin: 'Pin',
      backupUnpin: 'Unpin',
      backupRestore: 'Restore',
      backupDelete: 'Delete',
      backupRestoreConfirm: 'Write this backup back into the profile? A DSH restart is needed afterwards.',
      backupDeleteConfirm: 'Delete this backup? (It goes to the trash and is really removed after {days} days.)',
      backupTrashNote: '{n} backup(s) sit in the trash and are removed after {days} days.',
      backupRestored: 'Restored {n} file(s); restart DSH to apply.',
      backupFailed: 'Backup failed: {msg}',
      recheckForBackup: 'A backup is the state before the last round; re-check for updates after restoring.',
      backupKeep: 'Keep backups',
      backupKeepHint: '0 keeps everything; pinned and pre-failure backups are never pruned.',
      trashDays: 'Keep deleted for (days)',
      historyTitle: 'Update history',
      historyEmpty: 'No update runs yet.',
      historyClear: 'Clear history',
      historyRound: '{time} · {ok} ok · {restart} need restart · {failed} failed',
      historyCancelled: ' (remaining cancelled)',
      refresh: 'Refresh',
    };

    const css = [
      '.uc_page{display:flex;flex-direction:column;gap:14px;max-width:760px;min-width:0;padding:2px 0;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}',
      '.uc_intro{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);max-width:60ch}',
      '.uc_bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.uc_spacer{flex:1 1 auto}',
      '.uc_btn{cursor:pointer;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:8px;height:28px;padding:0 12px;font-size:12px;line-height:26px;display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap;font-family:inherit}',
      '.uc_btn:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent)}',
      '.uc_btn:disabled{opacity:.45;cursor:default;background:transparent}',
      '.uc_btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.uc_primary{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 48%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 13%,transparent);font-weight:600}',
      '.uc_primary:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-brand-primary) 21%,transparent)}',
      '.uc_ghost{border-color:transparent;color:var(--dsw-alias-label-secondary);padding:0 6px}',
      '.uc_danger{color:var(--uc-bad);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,transparent)}',
      '.uc_meta{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
      '.uc_error{color:var(--uc-bad)}',
      '.uc_warn{color:var(--uc-warn)}',
      '.uc_ok{color:var(--uc-ok)}',
      '.uc_progress{display:flex;flex-direction:column;gap:6px}',
      '.uc_progressText{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.uc_track{height:4px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 12%,transparent);overflow:hidden}',
      '.uc_fill{height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary);transition:width 200ms ease}',
      '.uc_list{display:flex;flex-direction:column;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.uc_row{display:flex;align-items:flex-start;gap:10px;padding:10px 2px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.uc_row:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary) 3%,transparent)}',
      '.uc_box{flex:none;width:16px;height:16px;margin-top:2px;padding:0;border-radius:4px;border:1.5px solid var(--dsw-alias-border-l2);background:transparent;color:transparent;display:inline-flex;align-items:center;justify-content:center;cursor:pointer}',
      '.uc_box:hover{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 60%,var(--dsw-alias-border-l2))}',
      '.uc_box[aria-checked="true"]{border-color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 18%,transparent);color:var(--dsw-alias-brand-primary)}',
      '.uc_box:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.uc_main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}',
      '.uc_name{font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.uc_pkg{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.uc_note{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.uc_side{display:flex;align-items:center;gap:8px;flex:none;font-size:12px;padding-top:1px}',
      '.uc_ver{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.uc_ver b{color:var(--dsw-alias-label-primary);font-weight:600}',
      '.uc_tag{border-radius:999px;padding:1px 8px;font-size:11px;line-height:16px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.uc_tagOk{color:var(--uc-ok);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent)}',
      '.uc_tagFail{color:var(--uc-bad);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent)}',
      '.uc_tagWarn{color:var(--uc-warn);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 45%,transparent)}',
      '.uc_tagRun{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,transparent);color:var(--dsw-alias-brand-primary)}',
      '.uc_empty{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);padding:16px 0}',
      '.uc_footnote{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-height:22px}',
      '.uc_small{height:22px;font-size:11px;padding:0 6px}',
      '.uc_skipped{display:flex;flex-direction:column;gap:2px}',
      '.uc_skipRow{display:flex;align-items:baseline;gap:8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);padding:4px 2px}',
      '.uc_skipName{color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:40%}',
      '.uc_unfinished{display:flex;flex-direction:column;gap:2px;margin-top:10px;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.uc_unfinishedTitle{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);padding:2px 2px 4px}',
      '.uc_unfinished .uc_hint{flex:1 1 auto;min-width:0}',
      '.uc_foot{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding-top:2px}',
      '.uc_hint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.uc_section{display:flex;flex-direction:column;gap:8px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:12px}',
      '.uc_sectionTitle{font-size:12px;line-height:18px;font-weight:600;color:var(--dsw-alias-label-secondary);display:flex;align-items:center;gap:8px}',
      '.uc_field{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-height:26px}',
      '.uc_overlay{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-mask-1);padding:24px}',
      '.uc_modal{width:min(520px,100%);max-height:80vh;overflow:auto;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-line);border-radius:12px;padding:18px;display:flex;flex-direction:column;gap:10px}',
      '.uc_modalTitle{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.uc_modalText{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.uc_modalList{margin:0;padding-left:18px;font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary);max-height:30vh;overflow:auto}',
      '.uc_modalWho{margin-left:8px;color:var(--dsw-alias-label-tertiary);font-size:11px}',
      '.uc_check{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.uc_modalActions{display:flex;justify-content:flex-end;gap:8px;margin-top:4px}',
      '.uc_fieldLabel{font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);min-width:150px}',
      '.uc_input{height:24px;width:64px;padding:0 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;font-family:inherit}',
      '.uc_input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.uc_select{height:24px;padding:0 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;font-family:inherit}',
      '.uc_switch{width:30px;height:16px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:transparent;padding:1px;display:inline-flex;align-items:center;cursor:pointer;flex:none}',
      '.uc_switch[aria-checked="true"]{border-color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 24%,transparent)}',
      '.uc_knob{width:12px;height:12px;border-radius:50%;background:var(--dsw-alias-label-tertiary);transition:transform 120ms ease}',
      '.uc_switch[aria-checked="true"] .uc_knob{background:var(--dsw-alias-brand-primary);transform:translateX(14px)}',
      '.uc_switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.uc_itemRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:5px 2px;font-size:12px;line-height:18px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.uc_itemName{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:40%}',
      '.uc_grow{flex:1 1 auto;min-width:0}',
      '.uc_page{--uc-ok:color-mix(in srgb,var(--dsw-alias-state-success-primary) 62%,var(--dsw-alias-label-primary));--uc-bad:color-mix(in srgb,var(--dsw-alias-state-error-primary) 62%,var(--dsw-alias-label-primary));--uc-warn:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 62%,var(--dsw-alias-label-primary))}',
    ].join('');

    function installStyles() {
      const tagId = 'dsh-batch-update/batch-update.css';
      if (typeof document === 'undefined') return () => {};
      if (document.querySelector('style[data-plugin-css="' + tagId + '"]')) return () => {};
      const tag = document.createElement('style');
      tag.dataset.plugin = 'dsh-batch-update';
      tag.dataset.pluginCss = tagId;
      tag.textContent = css;
      document.head.appendChild(tag);
      return () => {
        try {
          tag.remove();
        } catch {
          /* ignore */
        }
      };
    }

    function formatText(template, params) {
      if (typeof template !== 'string') return '';
      return template.replace(/\{(\w+)\}/g, (whole, key) => (params && params[key] !== undefined ? String(params[key]) : whole));
    }

    /** The page renders from its own dictionaries, so text never depends on the shell's namespaces. */
    function dictionaryFor(lang) {
      return String(lang || '').toLowerCase().startsWith('zh') ? zh : en;
    }

    function translate(lang, key, params) {
      const dict = dictionaryFor(lang);
      const template = dict[key] ?? en[key] ?? key;
      return formatText(template, params);
    }

    /** A bundle title arrives as a string or a localized map. */
    function resolveText(value, locale) {
      if (!value) return '';
      if (typeof value === 'string') return value;
      if (typeof value !== 'object') return String(value);
      const tag = String(locale || 'en');
      const short = tag.split('-')[0];
      if (typeof value[tag] === 'string' && value[tag]) return value[tag];
      if (typeof value[short] === 'string' && value[short]) return value[short];
      if (typeof value['zh-CN'] === 'string' && value['zh-CN']) return value['zh-CN'];
      if (typeof value.zh === 'string' && value.zh) return value.zh;
      if (typeof value.en === 'string' && value.en) return value.en;
      const first = Object.values(value).find((item) => typeof item === 'string' && item);
      return typeof first === 'string' ? first : '';
    }

    function formatTime(iso, locale) {
      if (!iso) return '';
      try {
        const date = new Date(iso);
        if (Number.isNaN(date.getTime())) return '';
        return date.toLocaleString(String(locale || 'zh-CN').startsWith('zh') ? 'zh-CN' : 'en-US', {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        });
      } catch {
        return '';
      }
    }

    function formatBytes(bytes) {
      const value = Number(bytes) || 0;
      if (value <= 0) return '—';
      if (value < 1024) return value + ' B';
      if (value < 1024 * 1024) return (value / 1024).toFixed(0) + ' KB';
      return (value / 1024 / 1024).toFixed(1) + ' MB';
    }

    async function getJSON(url, init) {
      const response = await fetch(url, init);
      const body = await response.json().catch(() => null);
      if (!body || typeof body !== 'object') {
        return { ok: false, error: { code: 'bad-response', message: 'HTTP ' + response.status } };
      }
      if (body.ok) return body;
      return { ok: false, error: body.error ?? { code: 'unknown', message: 'HTTP ' + response.status } };
    }

    function postJSON(url, payload) {
      return getJSON(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
      });
    }

    function CheckBox(props) {
      return h(
        'button',
        {
          type: 'button',
          role: 'checkbox',
          'aria-checked': props.checked ? 'true' : 'false',
          'aria-label': props.label,
          className: 'uc_box',
          onClick: () => props.onChange(!props.checked),
          onKeyDown: (event) => {
            if (event.key === ' ' || event.key === 'Enter') {
              event.preventDefault();
              props.onChange(!props.checked);
            }
          },
        },
        h(
          'svg',
          { viewBox: '0 0 12 12', width: 10, height: 10, 'aria-hidden': true, focusable: 'false' },
          h('path', {
            d: 'M1.6 6.3 4.3 9 10.4 2.9',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.8,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          }),
        ),
      );
    }

    function Switch(props) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': props.checked ? 'true' : 'false',
          'aria-label': props.label,
          className: 'uc_switch',
          disabled: props.disabled === true,
          onClick: () => props.onChange(!props.checked),
        },
        h('span', { className: 'uc_knob' }),
      );
    }

    const STEP_KEY = {
      checking: 'stepChecking',
      removing: 'stepRemoving',
      installing: 'stepInstalling',
      restoring: 'stepRestoring',
      off: 'stepOff',
      on: 'stepOn',
    };

    const BACKUP_REASON_KEY = {
      'before-update': 'backupReasonUpdate',
      'before-restore': 'backupReasonRestore',
    };

    /** How a round outcome reads in a tag: label key and tag class, one source. */
    const RESULT_TAG = {
      ok: { label: 'doneOk', className: 'uc_tag uc_tagOk' },
      restart: { label: 'tagRestart', className: 'uc_tag uc_tagWarn' },
      warn: { label: 'tagWarn', className: 'uc_tag uc_tagWarn' },
      failed: { label: 'tagFailed', className: 'uc_tag uc_tagFail' },
    };

    function Row(props) {
      const { item, checked, disabled, onToggle, t, lang, live } = props;
      const title = resolveText(item.title, lang) || item.name;
      const side = [];
      if (live && live.phase === 'current') {
        side.push(h('span', { key: 'run', className: 'uc_tag uc_tagRun' }, (live.step && STEP_KEY[live.step] ? t(STEP_KEY[live.step]) : t('working'))));
      } else if (live && live.phase === 'waiting') {
        side.push(h('span', { key: 'wait', className: 'uc_tag' }, t('waiting')));
      } else if (live && live.result) {
        const tag = RESULT_TAG[live.result.status] ?? RESULT_TAG.failed;
        side.push(h('span', { key: 'res', className: tag.className }, t(tag.label)));
      } else {
        side.push(h('span', { key: 'ver', className: 'uc_ver' }, h('span', null, item.from), ' → ', h('b', null, item.to)));
      }

      let note = null;
      if (live && live.result && live.result.message) {
        const failed = live.result.status === 'failed';
        note = h('div', { className: 'uc_note ' + (failed ? 'uc_error' : 'uc_warn') }, live.result.message);
      } else if (live && live.phase === 'current' && live.step) {
        note = h('div', { className: 'uc_note' }, t(STEP_KEY[live.step] ?? 'working'));
      } else if (item.publishedAt) {
        note = h('div', { className: 'uc_note' }, t('published', { date: formatTime(item.publishedAt, lang) }));
      }

      return h(
        'div',
        { className: 'uc_row' },
        h(CheckBox, { checked, disabled, label: title, onChange: () => onToggle(item.name) }),
        h('div', { className: 'uc_main' }, h('div', { className: 'uc_name', title }, title), h('div', { className: 'uc_pkg' }, item.name), note),
        h('div', { className: 'uc_side' }, side),
      );
    }

    function Section(props) {
      return h(
        'div',
        { className: 'uc_section' },
        h('div', { className: 'uc_sectionTitle' }, props.title, props.actions ? h('span', { className: 'uc_spacer' }) : null, props.actions ?? null),
        props.children,
      );
    }

    function Page(props) {
      const lang =
        typeof props.lang === 'string' && props.lang.toLowerCase().startsWith('zh') ? props.lang : PAGE_LANG;
      const t = (key, params) => translate(lang, key, params);
      const [state, setState] = useState({ snap: null, error: null });
      const [selected, setSelected] = useState(() => new Set());
      const [action, setAction] = useState({ busy: null, error: null, notice: null });
      const [skippedOpen, setSkippedOpen] = useState(null);
      const [historyOpen, setHistoryOpen] = useState(false);
      const [restartProvider, setRestartProvider] = useState(null);
      const [restarting, setRestarting] = useState(false);
      /** Local copy of the editable settings so a save does not need a full reload. */
      const [form, setForm] = useState(null);
      /** A pending update that needs running plugins unplugged first. */
      const [pending, setPending] = useState(null);

      const load = useCallback(async () => {
        try {
          const answer = await getJSON(API + '/state', { method: 'GET' });
          if (answer.ok) setState({ snap: answer.data, error: null });
          else setState((prev) => ({ snap: prev.snap, error: answer.error?.message ?? 'state' }));
        } catch (error) {
          setState((prev) => ({ snap: prev.snap, error: String((error && error.message) || error) }));
        }
      }, []);

      useEffect(() => {
        void load();
      }, [load]);

      // The restart button appears only when a restart plugin answers its own status route.
      useEffect(() => {
        let alive = true;
        const probe = async () => {
          for (const provider of RESTART_PROVIDERS) {
            try {
              const response = await fetch(provider.status, { method: 'GET' });
              if (alive && response.ok) {
                setRestartProvider(provider);
                return;
              }
            } catch {
              /* try the next provider */
            }
          }
          if (alive) setRestartProvider(null);
        };
        void probe();
        return () => {
          alive = false;
        };
      }, []);

      const snap = state.snap;
      const check = snap?.check ?? { status: 'idle' };
      const update = snap?.update ?? { status: 'idle' };
      const items = useMemo(() => (Array.isArray(snap?.items) ? snap.items : []), [snap]);
      // Rows the last round could not finish: they leave the selectable list and show
      // up at the bottom with the reason. Pressing 检查 is what clears them.
      const unfinished = useMemo(() => {
        const list = snap?.lastRound && Array.isArray(snap.lastRound.results) ? snap.lastRound.results : [];
        return list.filter((entry) => entry && entry.name && entry.status && entry.status !== 'ok');
      }, [snap]);
      const unfinishedNames = useMemo(() => new Set(unfinished.map((entry) => entry.name)), [unfinished]);
      const selectable = useMemo(() => items.filter((item) => !unfinishedNames.has(item.name)), [items, unfinishedNames]);
      const freshResults = useMemo(() => {
        const since = snap?.check?.startedAt ? Date.parse(snap.check.startedAt) : 0;
        return (Array.isArray(snap?.results) ? snap.results : []).filter((result) => {
          if (!result || !result.name) return false;
          if (!since) return true;
          const at = result.at ? Date.parse(result.at) : 0;
          return !at || at >= since;
        });
      }, [snap]);
      const results = useMemo(() => {
        const map = new Map();
        for (const result of freshResults) map.set(result.name, result);
        return map;
      }, [freshResults]);
      /** The last finished round's outcomes by name; outlives the auto re-check. */
      const roundResults = useMemo(() => {
        const map = new Map();
        const list = snap?.lastRound && Array.isArray(snap.lastRound.results) ? snap.lastRound.results : [];
        for (const entry of list) if (entry && entry.name) map.set(entry.name, entry);
        return map;
      }, [snap]);
      const settings = form ?? snap?.settings ?? null;

      useEffect(() => {
        if (snap?.settings && form === null) setForm(snap.settings);
      }, [snap, form]);

      const busy = check.status === 'running' || update.status === 'running';

      useEffect(() => {
        if (!busy) return undefined;
        const timer = setInterval(() => {
          void load();
        }, 1000);
        return () => clearInterval(timer);
      }, [busy, load]);

      const chosen = useMemo(() => selectable.filter((item) => selected.has(item.name)), [selectable, selected]);
      const toggle = useCallback((name) => {
        setSelected((prev) => {
          const next = new Set(prev);
          if (next.has(name)) next.delete(name);
          else next.add(name);
          return next;
        });
      }, []);
      const allSelected = selectable.length > 0 && selectable.every((item) => selected.has(item.name));
      const toggleAll = useCallback(() => {
        setSelected((prev) => {
          const every = selectable.length > 0 && selectable.every((item) => prev.has(item.name));
          return every ? new Set() : new Set(selectable.map((item) => item.name));
        });
      }, [selectable]);

      const startCheck = useCallback(async () => {
        setAction({ busy: 'check', error: null, notice: null });
        try {
          const answer = await postJSON(API + '/check', {});
          if (!answer.ok) setAction({ busy: null, error: answer.error?.message ?? 'check', notice: null });
          else setAction({ busy: null, error: null, notice: null });
        } catch (error) {
          setAction({ busy: null, error: String((error && error.message) || error), notice: null });
        }
        await load();
      }, [load]);

      const sendUpdate = useCallback(
        async (names, options) => {
          const resume = options?.resume === true;
          const allowDisable = options?.allowDisable === true;
          setAction({ busy: 'update', error: null, notice: null });
          try {
            const body = resume
              ? { resume: true, allowDisable }
              : { names, allowDisable, remember: options?.remember === true };
            const answer = await postJSON(API + '/update', body);
            if (!answer.ok) setAction({ busy: null, error: answer.error?.message ?? 'update', notice: null });
            else setAction({ busy: null, error: null, notice: null });
          } catch (error) {
            setAction({ busy: null, error: String((error && error.message) || error), notice: null });
          }
          await load();
        },
        [load],
      );

      const startUpdate = useCallback(
        async (names, resume) => {
          if (resume) {
            await sendUpdate([], { resume: true, allowDisable: (snap?.settings?.autoDisableInUse ?? false) === true });
            return;
          }
          if ((snap?.settings?.autoDisableInUse ?? false) === true) {
            await sendUpdate(names, { allowDisable: true });
            return;
          }
          let inUse = [];
          try {
            const answer = await postJSON(API + '/preflight', { names });
            if (answer.ok && Array.isArray(answer.data?.inUse)) inUse = answer.data.inUse;
          } catch {
            /* when the probe fails, just update the way DSH does by itself */
          }
          if (inUse.length === 0) {
            await sendUpdate(names, {});
            return;
          }
          setPending({ names, inUse, remember: false });
        },
        [sendUpdate, snap],
      );

      const cancelUpdate = useCallback(async () => {
        try {
          await postJSON(API + '/cancel', {});
        } catch {
          /* the row state still tells the truth */
        }
        await load();
      }, [load]);

      const saveSettings = useCallback(
        async (patch) => {
          setForm((prev) => ({ ...(prev ?? snap?.settings ?? {}), ...patch }));
          try {
            const answer = await postJSON(API + '/settings', patch);
            if (answer.ok) {
              setForm(answer.data.settings);
              setState((prev) => (prev.snap ? { ...prev, snap: { ...prev.snap, settings: answer.data.settings } } : prev));
            } else {
              setAction({ busy: null, error: t('saveFailed', { msg: answer.error?.message ?? 'settings' }), notice: null });
            }
          } catch (error) {
            setAction({ busy: null, error: t('saveFailed', { msg: String((error && error.message) || error) }), notice: null });
          }
        },
        [snap, t],
      );

      const confirmPending = useCallback(async () => {
        const job = pending;
        if (!job) return;
        setPending(null);
        // The server turns "remember" on only after an unplug actually worked, so a
        // round that could not stop its plugins does not silence the next dialog.
        await sendUpdate(job.names, { allowDisable: true, remember: job.remember === true });
      }, [pending, sendUpdate]);

      const restoreBackup = useCallback(
        async (entry) => {
          const days = Number(settings?.backupTrashDays) || 7;
          if (!window.confirm(t('backupRestoreConfirm'))) return;
          try {
            const answer = await postJSON(API + '/backup/restore', { id: entry.id });
            if (!answer.ok) {
              setAction({ busy: null, error: t('backupFailed', { msg: answer.error?.message ?? 'restore' }), notice: null });
            } else {
              const restored = Array.isArray(answer.data?.restored) ? answer.data.restored.length : 0;
              setAction({ busy: null, error: null, notice: t('backupRestored', { n: restored }) + ' ' + t('recheckForBackup') });
            }
          } catch (error) {
            setAction({ busy: null, error: t('backupFailed', { msg: String((error && error.message) || error) }), notice: null });
          }
          await load();
          void days;
        },
        [load, settings, t],
      );

      const pinBackup = useCallback(
        async (entry, pinned) => {
          try {
            await postJSON(API + '/backup/pin', { id: entry.id, pinned });
          } catch {
            /* reload shows the durable state */
          }
          await load();
        },
        [load],
      );

      const deleteBackup = useCallback(
        async (entry) => {
          const days = Number(settings?.backupTrashDays) || 7;
          if (!window.confirm(t('backupDeleteConfirm', { days }))) return;
          try {
            await postJSON(API + '/backup/delete', { id: entry.id });
          } catch {
            /* reload shows the durable state */
          }
          await load();
        },
        [load, settings, t],
      );

      const restartNow = useCallback(async () => {
        if (!window.confirm(t('restartHint') + ' ' + t('restartNow') + '?')) return;
        if (!restartProvider) {
          setAction({ busy: null, error: null, notice: t('restartUnavailable') });
          return;
        }
        setRestarting(true);
        try {
          const response = await fetch(restartProvider.restart + '?force=1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
          if (!response.ok) {
            setRestarting(false);
            setAction({ busy: null, error: t('updateFailed', { msg: 'HTTP ' + response.status }), notice: null });
          }
        } catch (error) {
          setRestarting(false);
          setAction({ busy: null, error: t('updateFailed', { msg: String((error && error.message) || error) }), notice: null });
        }
      }, [restartProvider, t]);

      const clearHistory = useCallback(async () => {
        try {
          await postJSON(API + '/history/clear', {});
        } catch {
          /* ignore */
        }
        await load();
      }, [load]);

      // Drop selections that no longer exist after a re-check.
      useEffect(() => {
        if (!snap) return;
        setSelected((prev) => {
          const names = new Set(selectable.map((item) => item.name));
          let changed = false;
          const next = new Set();
          for (const name of prev) {
            if (names.has(name)) next.add(name);
            else changed = true;
          }
          return changed ? next : prev;
        });
      }, [snap, selectable]);

      const liveFor = (item) => {
        if (update.status === 'running') {
          if (update.current === item.name) return { phase: 'current', step: update.step };
          if (results.has(item.name)) return { phase: 'done', result: results.get(item.name) };
          if (Array.isArray(snap?.pending) && snap.pending.includes(item.name)) return { phase: 'waiting' };
          return { phase: 'idle' };
        }
        const result = results.get(item.name) ?? roundResults.get(item.name);
        return result ? { phase: 'done', result } : null;
      };

      const summary = useMemo(() => {
        if (!snap || update.status === 'running' || update.status === 'idle') return null;
        // After a round the auto re-check empties `results`, so the round's own counts
        // come from lastRound — otherwise the summary flickers away in the same second.
        const list = update.status === 'done' && roundResults.size > 0 ? [...roundResults.values()] : freshResults;
        if (list.length === 0) return null;
        const ok = list.filter((result) => result.status === 'ok').length;
        const restart = list.filter((result) => result.status === 'restart').length;
        const failed = list.filter((result) => result.status === 'failed' || result.status === 'warn').length;
        return { ok, restart, failed };
      }, [snap, update.status, freshResults, roundResults]);

      const headerMeta = snap?.lastCheckAt ? t('lastCheck', { time: formatTime(snap.lastCheckAt, lang) }) : t('never');
      const progressTotal = update.status === 'running' ? Math.max(update.total ?? 0, 1) : 1;
      const progressValue = update.status === 'running' ? (update.done ?? 0) / progressTotal : 0;
      const checkTotal = Math.max(check.total ?? 0, 1);
      const checkValue = check.status === 'running' ? (check.scanned ?? 0) / checkTotal : 0;

      const children = [];

      children.push(h('div', { key: 'intro', className: 'uc_intro' }, t('intro')));

      // toolbar
      const toolbar = [
        h(
          'button',
          {
            key: 'check',
            type: 'button',
            className: 'uc_btn uc_primary',
            disabled: busy || action.busy === 'check',
            onClick: () => void startCheck(),
          },
          check.status === 'idle' && !snap?.lastCheckAt ? t('check') : t('recheck'),
        ),
      ];
      if (update.status === 'running') {
        toolbar.push(
          h('button', { key: 'cancel', type: 'button', className: 'uc_btn', onClick: () => void cancelUpdate() }, t('cancel')),
        );
      } else if (snap?.canResume) {
        toolbar.push(
          h(
            'button',
            {
              key: 'resume',
              type: 'button',
              className: 'uc_btn uc_primary',
              disabled: busy,
              onClick: () => void startUpdate([], true),
            },
            t('resume'),
          ),
        );
      }
      toolbar.push(h('span', { key: 'spacer', className: 'uc_spacer' }));
      toolbar.push(h('span', { key: 'meta', className: 'uc_meta' }, headerMeta));
      if (snap) {
        toolbar.push(
          h('span', { key: 'count', className: 'uc_meta' }, check.status === 'running' ? '' : items.length > 0 ? t('updatable', { n: items.length }) : t('uptodate')),
        );
      }
      children.push(h('div', { key: 'toolbar', className: 'uc_bar' }, toolbar));

      // progress
      if (check.status === 'running') {
        children.push(
          h(
            'div',
            { key: 'checkProgress', className: 'uc_progress' },
            h('div', { className: 'uc_progressText' }, t('checkRunning', { done: check.scanned ?? 0, total: check.total ?? 0 })),
            h('div', { className: 'uc_track' }, h('div', { className: 'uc_fill', style: { width: Math.max(4, checkValue * 100) + '%' } })),
          ),
        );
      }
      if (update.status === 'running') {
        const currentTitle = resolveText((items.find((item) => item.name === update.current) || {}).title, lang) || update.current || '';
        children.push(
          h(
            'div',
            { key: 'updateProgress', className: 'uc_progress' },
            h(
              'div',
              { className: 'uc_progressText' },
              t('updateRunning', { name: currentTitle, done: update.done ?? 0, total: update.total ?? 0 }),
              update.step && STEP_KEY[update.step] ? h('span', { className: 'uc_meta' }, t(STEP_KEY[update.step])) : null,
            ),
            h('div', { className: 'uc_track' }, h('div', { className: 'uc_fill', style: { width: Math.max(4, progressValue * 100) + '%' } })),
          ),
        );
      }

      // errors and notices
      if (state.error) children.push(h('div', { key: 'loadError', className: 'uc_hint uc_error' }, state.error));
      if (action.error) children.push(h('div', { key: 'actionError', className: 'uc_hint uc_error' }, t('updateFailed', { msg: action.error })));
      if (action.notice) children.push(h('div', { key: 'notice', className: 'uc_hint uc_ok' }, action.notice));
      if (check.status === 'error' && check.error) children.push(h('div', { key: 'checkError', className: 'uc_hint uc_error' }, t('checkFailed', { msg: check.error })));
      if (update.status === 'interrupted' && update.interruptReason) {
        children.push(h('div', { key: 'interrupted', className: 'uc_hint uc_warn' }, t('interrupted', { msg: update.interruptReason })));
      }

      // list
      if (!snap) {
        children.push(h('div', { key: 'loading', className: 'uc_empty' }, '…'));
      } else if (items.length === 0) {
        children.push(h('div', { key: 'empty', className: 'uc_empty' }, check.status === 'done' ? t('uptodate') : t('emptyHint')));
      } else if (selectable.length === 0) {
        children.push(h('div', { key: 'empty', className: 'uc_empty' }, t('unfinishedAll')));
      } else {
        const rows = selectable.map((item) => {
          const live = liveFor(item);
          const done = live && live.result;
          const disabled = busy || (!!done && update.status !== 'running');
          return h(Row, {
            key: item.name,
            item,
            checked: selected.has(item.name),
            disabled,
            onToggle: (name) => (update.status === 'running' ? null : toggle(name)),
            t,
            lang,
            live,
          });
        });
        children.push(h('div', { key: 'list', className: 'uc_list' }, rows));
      }

      // What the last round could not finish: reason first, no checkbox, out of the way.
      if (snap && unfinished.length > 0) {
        children.push(
          h(
            'div',
            { key: 'unfinished', className: 'uc_unfinished' },
            h('div', { className: 'uc_unfinishedTitle' }, t('unfinishedTitle', { n: unfinished.length })),
            unfinished.map((entry) => {
              const tag = RESULT_TAG[entry.status] ?? RESULT_TAG.failed;
              const source = items.find((item) => item.name === entry.name);
              const title = resolveText(source && source.title, lang) || resolveText(entry.title, lang) || entry.name;
              const reason = entry.message || (entry.status === 'restart' ? t('restartHint') : t('unfinishedReason'));
              return h(
                'div',
                { key: entry.name, className: 'uc_skipRow' },
                h('span', { className: tag.className }, t(tag.label)),
                h('span', { className: 'uc_skipName', title }, title),
                h('span', { className: 'uc_hint' }, reason),
              );
            }),
          ),
        );
      }

      // footnotes: how many were already newest, plus what was skipped
      const skipped = snap && Array.isArray(snap.skipped) ? snap.skipped : [];
      const upToDateCount = snap && typeof snap.upToDate === 'number' ? snap.upToDate : 0;
      const openSkipped = skippedOpen === null ? skipped.length <= 3 : skippedOpen;
      if (snap && (upToDateCount > 0 || skipped.length > 0)) {
        const notes = [];
        if (upToDateCount > 0) {
          notes.push(h('span', { key: 'newest', className: 'uc_meta' }, t('upToDateCount', { n: upToDateCount })));
        }
        if (skipped.length > 0) {
          notes.push(
            h(
              'button',
              {
                key: 'toggle',
                type: 'button',
                className: 'uc_btn uc_ghost uc_small',
                'aria-expanded': openSkipped ? 'true' : 'false',
                onClick: () => setSkippedOpen(!openSkipped),
              },
              (openSkipped ? '▾ ' : '▸ ') + t('skippedTitle', { n: skipped.length }),
            ),
          );
        }
        children.push(h('div', { key: 'footnotes', className: 'uc_footnote' }, notes));
      }
      if (snap && skipped.length > 0 && openSkipped) {
        children.push(
          h(
            'div',
            { key: 'skipped', className: 'uc_skipped' },
            skipped.map((entry) =>
              h(
                'div',
                { key: entry.name, className: 'uc_skipRow' },
                h('span', { className: 'uc_skipName', title: entry.name }, resolveText(entry.title, lang) || entry.name),
                h('span', { className: 'uc_hint' }, entry.reason),
              ),
            ),
          ),
        );
      }

      // summary + footer
      if (summary) {
        children.push(
          h(
            'div',
            { key: 'summary', className: 'uc_hint' },
            t('summary', { ok: summary.ok, restart: summary.restart, failed: summary.failed }),
            summary.restart > 0 ? h('span', { className: 'uc_warn' }, ' · ' + t('restartHint')) : null,
            summary.restart > 0 && restartProvider && !restarting
              ? h('button', { key: 'restart', type: 'button', className: 'uc_btn uc_primary uc_small', style: { marginLeft: 8 }, onClick: () => void restartNow() }, t('restartNow'))
              : null,
            summary.restart > 0 && !restartProvider ? h('span', { key: 'restartHint', className: 'uc_meta' }, ' · ' + t('restartUnavailable')) : null,
            restarting ? h('span', { key: 'restarting', className: 'uc_meta' }, ' · ' + t('restarting')) : null,
          ),
        );
      }

      const footer = [
        h(CheckBox, {
          key: 'all',
          checked: allSelected,
          disabled: busy || items.length === 0,
          label: t('selectAll'),
          onChange: () => toggleAll(),
        }),
        h(
          'button',
          {
            key: 'allLabel',
            type: 'button',
            className: 'uc_btn uc_ghost',
            style: { height: 22, fontSize: 11 },
            disabled: busy || items.length === 0,
            onClick: () => toggleAll(),
          },
          t('selectAll'),
        ),
        h('span', { key: 'sel', className: 'uc_meta' }, t('selected', { n: chosen.length })),
        h('span', { key: 'spacer', className: 'uc_spacer' }),
        h(
          'button',
          {
            key: 'update',
            type: 'button',
            className: 'uc_btn uc_primary',
            disabled: busy || chosen.length === 0,
            onClick: () => void startUpdate(chosen.map((item) => item.name), false),
          },
          t('update'),
        ),
      ];
      children.push(h('div', { key: 'footer', className: 'uc_foot' }, footer));

      // ── backups ────────────────────────────────────────────────────────────
      const backups = snap && Array.isArray(snap.backups) ? snap.backups : [];
      const trashCount = snap && typeof snap.trashCount === 'number' ? snap.trashCount : 0;
      const trashDays = Number(settings?.backupTrashDays) || 7;
      const backupRows = backups.map((entry) => {
        const reasonKey = BACKUP_REASON_KEY[entry.reason] ?? null;
        const reasonText = entry.failed ? t('backupReasonFailed') : reasonKey ? t(reasonKey) : '';
        const tags = [
          reasonText ? h('span', { key: 'reason', className: 'uc_tag' }, reasonText) : null,
          entry.pinned ? h('span', { key: 'pin', className: 'uc_tag uc_tagRun' }, t('backupPinned')) : null,
        ].filter(Boolean);
        return h(
          'div',
          { key: entry.id, className: 'uc_itemRow' },
          h('span', { className: 'uc_meta', style: { whiteSpace: 'nowrap' } }, formatTime(entry.at, lang)),
          h('span', { className: 'uc_grow' }, tags),
          h('span', { className: 'uc_meta' }, formatBytes(entry.bytes)),
          h(
            'button',
            { type: 'button', className: 'uc_btn uc_ghost uc_small', onClick: () => void pinBackup(entry, !entry.pinned) },
            entry.pinned ? t('backupUnpin') : t('backupPin'),
          ),
          h('button', { type: 'button', className: 'uc_btn uc_small', disabled: busy, onClick: () => void restoreBackup(entry) }, t('backupRestore')),
          h('button', { type: 'button', className: 'uc_btn uc_small uc_danger', onClick: () => void deleteBackup(entry) }, t('backupDelete')),
        );
      });
      children.push(
        h(
          Section,
          { key: 'backups', title: t('backupTitle') },
          h('div', { className: 'uc_hint' }, t('backupHint')),
          backups.length === 0 ? h('div', { className: 'uc_hint' }, t('backupEmpty')) : h('div', null, backupRows),
          trashCount > 0 ? h('div', { className: 'uc_hint' }, t('backupTrashNote', { n: trashCount, days: trashDays })) : null,
        ),
      );

      // ── history ────────────────────────────────────────────────────────────
      const history = snap && Array.isArray(snap.history) ? snap.history : [];
      const historyBodies = history.map((round) => {
        const list = Array.isArray(round.items) ? round.items : [];
        const ok = list.filter((item) => item.status === 'ok').length;
        const restart = list.filter((item) => item.status === 'restart').length;
        const failed = list.filter((item) => item.status === 'failed' || item.status === 'warn').length;
        const rows = list.map((item) =>
          h(
            'div',
            { key: item.name, className: 'uc_itemRow' },
            h('span', { className: 'uc_itemName', title: item.name }, resolveText(item.title, lang) || item.name),
            h('span', { className: 'uc_ver' }, h('span', null, item.from), ' → ', h('b', null, item.to)),
            h('span', { className: 'uc_spacer' }),
            h(
              'span',
              {
                className:
                  'uc_tag ' +
                  (item.status === 'ok' ? 'uc_tagOk' : item.status === 'failed' ? 'uc_tagFail' : 'uc_tagWarn'),
              },
              item.status === 'ok' ? t('doneOk') : item.status === 'restart' ? t('tagRestart') : item.status === 'warn' ? t('tagWarn') : t('tagFailed'),
            ),
          ),
        );
        return h(
          'div',
          { key: round.id ?? round.startedAt, style: { display: 'flex', flexDirection: 'column' } },
          h(
            'div',
            { className: 'uc_itemRow' },
            h('span', { className: 'uc_meta' }, t('historyRound', { time: formatTime(round.startedAt, lang), ok, restart, failed })),
            round.cancelled ? h('span', { className: 'uc_hint' }, t('historyCancelled')) : null,
          ),
          rows,
        );
      });
      children.push(
        h(
          Section,
          {
            key: 'history',
            title: t('historyTitle'),
            actions: [
              history.length > 0
                ? h(
                    'button',
                    {
                      key: 'toggleHistory',
                      type: 'button',
                      className: 'uc_btn uc_ghost uc_small',
                      'aria-expanded': historyOpen ? 'true' : 'false',
                      onClick: () => setHistoryOpen(!historyOpen),
                    },
                    (historyOpen ? '▾ ' : '▸ ') + t('historyTitle'),
                  )
                : null,
              history.length > 0
                ? h('button', { key: 'clearHistory', type: 'button', className: 'uc_btn uc_ghost uc_small', onClick: () => void clearHistory() }, t('historyClear'))
                : null,
            ].filter(Boolean),
          },
          history.length === 0
            ? h('div', { className: 'uc_hint' }, t('historyEmpty'))
            : historyOpen
              ? h('div', null, historyBodies)
              : null,
        ),
      );

      // ── automatic checks + retention ───────────────────────────────────────
      if (settings) {
        const field = (label, control, hint) =>
          h(
            'div',
            { className: 'uc_field' },
            h('span', { className: 'uc_fieldLabel' }, label),
            control,
            hint ? h('span', { className: 'uc_hint', style: { flexBasis: '100%' } }, hint) : null,
          );
        const numberInput = (value, min, max, onCommit) =>
          h('input', {
            className: 'uc_input',
            type: 'number',
            min,
            max,
            value: String(value ?? ''),
            onChange: (event) => {
              const next = Number(event.target.value);
              if (Number.isFinite(next)) onCommit(next);
            },
          });
        children.push(
          h(
            Section,
            { key: 'settings', title: t('settingsTitle') },
            h('div', { className: 'uc_hint' }, t('settingsHint')),
            field(
              t('checkOnStart'),
              h(Switch, {
                checked: settings.checkOnStart === true,
                label: t('checkOnStart'),
                onChange: (next) => void saveSettings({ checkOnStart: next }),
              }),
            ),
            field(
              t('startupDelay'),
              numberInput(settings.startupDelaySeconds, 0, 600, (next) => void saveSettings({ startupDelaySeconds: next })),
            ),
            field(
              t('intervalHours'),
              h(
                'select',
                {
                  className: 'uc_select',
                  value: String(settings.intervalHours ?? 0),
                  onChange: (event) => void saveSettings({ intervalHours: Number(event.target.value) }),
                },
                h('option', { value: '0' }, t('intervalOff')),
                h('option', { value: '6' }, t('interval6')),
                h('option', { value: '12' }, t('interval12')),
                h('option', { value: '24' }, t('interval24')),
              ),
            ),
            field(
              t('includePrereleases'),
              h(Switch, {
                checked: settings.includePrereleases === true,
                label: t('includePrereleases'),
                onChange: (next) => void saveSettings({ includePrereleases: next }),
              }),
              t('includePrereleasesHint'),
            ),
            field(
              t('autoDisableInUse'),
              h(Switch, {
                checked: settings.autoDisableInUse === true,
                label: t('autoDisableInUse'),
                onChange: (next) => void saveSettings({ autoDisableInUse: next }),
              }),
              t('autoDisableInUseHint'),
            ),
            field(
              t('backupKeep'),
              numberInput(settings.backupKeep, 0, 200, (next) => void saveSettings({ backupKeep: next })),
              t('backupKeepHint'),
            ),
            field(t('trashDays'), numberInput(settings.backupTrashDays, 1, 365, (next) => void saveSettings({ backupTrashDays: next }))),
          ),
        );
      }

      if (pending) {
        children.push(
          h(
            'div',
            { key: 'in-use', className: 'uc_overlay' },
            h(
              'div',
              { className: 'uc_modal', role: 'dialog', 'aria-modal': 'true' },
              h('div', { className: 'uc_modalTitle' }, t('inUseTitle')),
              h('div', { className: 'uc_modalText' }, t('inUseIntro')),
              h(
                'ul',
                { className: 'uc_modalList' },
                ...pending.inUse.map((entry) =>
                  h('li', { key: entry.name }, h('strong', null, resolveText(entry.title, lang) || entry.name), h('span', { className: 'uc_modalWho' }, Array.isArray(entry.plugins) ? entry.plugins.join('、') : '')),
                ),
              ),
              h(
                'label',
                { className: 'uc_check' },
                h('input', {
                  type: 'checkbox',
                  checked: pending.remember === true,
                  onChange: (event) => {
                    const next = event.target.checked === true;
                    setPending((prev) => (prev ? { ...prev, remember: next } : prev));
                  },
                }),
                h('span', null, t('inUseRemember')),
              ),
              h(
                'div',
                { className: 'uc_modalActions' },
                h('button', { className: 'uc_btn', onClick: () => setPending(null) }, t('inUseCancel')),
                h('button', { className: 'uc_btn uc_btnPrimary', onClick: () => void confirmPending() }, t('inUseContinue')),
              ),
            ),
          ),
        );
      }

      return h('div', { className: 'uc_page', 'data-batch-update-page': true }, children);
    }

    let localeTag = 'zh-CN';
    try {
      if (typeof localStorage !== 'undefined' && localStorage.getItem('dsh-locale')) localeTag = String(localStorage.getItem('dsh-locale'));
    } catch {
      /* ignore */
    }

    const inject = ['locale', 'slots'];

    function apply(ctx) {
      let t = (key, params) => formatText((zh[key] ?? en[key] ?? key), params);
      /**
       * The active locale, in whatever shape the host hands it over.
       *
       * DSH 0.3.0 changed ctx.locale.getLocale() to return the whole snapshot
       * ({active, locales, revision}) instead of the bare tag, so a plain
       * String() would end up as "[object Object]". Older hosts only know
       * getLocale() -> string and getSnapshot() -> {locale}. Every shape is
       * probed; "" means "the host told us nothing".
       */
      const readLocaleTag = () => {
        const fromSnapshot = (snapshot) => {
          if (!snapshot || typeof snapshot !== 'object') return '';
          if (typeof snapshot.active === 'string' && snapshot.active) return snapshot.active;
          if (typeof snapshot.locale === 'string' && snapshot.locale) return snapshot.locale;
          return '';
        };
        try {
          if (typeof ctx.locale.getSnapshot === 'function') {
            const tag = fromSnapshot(ctx.locale.getSnapshot());
            if (tag) return tag;
          }
          if (typeof ctx.locale.getLocale === 'function') {
            const value = ctx.locale.getLocale();
            if (typeof value === 'string' && value) return value;
            const tag = fromSnapshot(value);
            if (tag) return tag;
          }
        } catch {
          /* fall through */
        }
        return '';
      };
      const liveLang = () => {
        return readLocaleTag() || localeTag;
      };
      /**
       * Registering the same namespace+locale twice throws on DSH 0.3.0
       * ("locale namespace ... already has locale ..."). That must not take
       * the live-locale subscription down with it, so the dictionary
       * registration and the subscription get their own try blocks.
       */
      try {
        ctx.effect(() => {
          try {
            const off = ctx.locale.register(NS, { zh, en });
            return typeof off === 'function' ? off : () => {};
          } catch (error) {
            // Already registered (a re-apply of this plugin): keep the
            // existing dictionaries and carry on.
            try {
              console.warn('[dsh-batch-update] locale register skipped: ' + String((error && error.message) || error));
            } catch {
              /* ignore */
            }
            return () => {};
          }
        }, 'dsh-batch-update: dictionaries');
        t = ctx.locale.bind(NS);
      } catch (error) {
        try {
          console.warn('[dsh-batch-update] locale degraded: ' + String((error && error.message) || error));
        } catch {
          /* ignore */
        }
      }
      try {
        const readLocale = () => {
          return readLocaleTag() || localeTag;
        };
        localeTag = readLocale();
        ctx.effect(
          () => {
            const off = ctx.locale.subscribe(() => {
              localeTag = readLocale();
            });
            return typeof off === 'function' ? off : () => {};
          },
          'dsh-batch-update: locale',
        );
      } catch (error) {
        try {
          console.warn('[dsh-batch-update] locale degraded: ' + String((error && error.message) || error));
        } catch {
          /* ignore */
        }
      }

      try {
        ctx.effect(() => installStyles(), 'dsh-batch-update: styles');
      } catch (error) {
        try {
          console.warn('[dsh-batch-update] styles degraded: ' + String((error && error.message) || error));
        } catch {
          /* ignore */
        }
      }

      try {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'dsh-batch-update',
              order: 40,
              label: () => translate(PAGE_LANG, 'nav.label'),
              locale: NS,
            },
            () => h(Page, {}),
          ),
        );
      } catch (error) {
        try {
          console.error('[dsh-batch-update] settings.section registration failed: ' + String((error && error.message) || error));
        } catch {
          /* ignore */
        }
      }
    }

    return { inject, apply };
  },
});
