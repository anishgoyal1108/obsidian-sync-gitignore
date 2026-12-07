'use strict';

/*
 * Sync Gitignore
 *
 * Keeps Obsidian Sync's "Excluded folders" in step with the ignore rules of every git repository nested in the
 * vault: a folder git ignores is excluded from Sync, on this device, through Sync's own exclusion list.
 *
 * Folders go through Sync's own setter (the one the settings tab uses), so an excluded folder is neither uploaded,
 * downloaded nor deleted remotely, and nothing on disk is touched. Folders you excluded by hand are left alone:
 * the plugin remembers which entries are its own (per device) and only adds or removes those.
 *
 * Single ignored files (a `*.npz` rule in a folder git otherwise tracks) cannot go in that list, which only takes
 * folders. For those the plugin wraps the one function Sync asks before every upload, download and remote delete
 * (`filter._allowSyncFile`) and answers "no". That function is private to Sync: if a future Obsidian renames it,
 * this part switches itself off and those files simply sync again; the folder exclusions are not affected.
 *
 * Desktop only: it runs `git`, and `.gitignore` files do not reach mobile through Sync anyway.
 */

const { Plugin, PluginSettingTab, Setting, Notice } = require('obsidian');
const { execFile, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const DEFAULT_SETTINGS = {
  // false = work out the list and show it, but leave Sync's exclusions alone
  apply: true,
  intervalMinutes: 10,
  // also exclude a folder whose own files are almost all ignored (e.g. a data folder ignored through `*.npz`)
  mostlyIgnored: true,
  mostlyIgnoredMinMB: 50,
  mostlyIgnoredRatio: 0.9,
  // also keep single git-ignored files out of Sync (wraps a private Sync function, see the header)
  files: true,
  // the vault itself being a repository says little about what should sync, so it is off by default
  includeVaultRoot: false,
  // folders (one per line) this plugin never excludes, whatever git says
  keep: ''
};

const MANAGED_KEY = 'sync-gitignore-managed';
const FILES_KEY = 'sync-gitignore-files';
const FILES_KEY_MAX_CHARS = 1500000;
const SKIP_WALK = new Set(['node_modules']);
const EVENT_DELAY_MS = 400;
const EVENT_MIN_GAP_MS = 5000;
// at most this many immediate (blocking) git checks per window; beyond it the regular scan takes over
const INSTANT_CHECKS = 20;
const INSTANT_WINDOW_MS = 2000;

function isHidden(rel) {
  return rel.split('/').some((segment) => segment.startsWith('.'));
}

function isUnder(rel, folders) {
  for (const folder of folders) {
    if (rel === folder || rel.startsWith(folder + '/')) return true;
  }
  return false;
}

/** Drops every folder that lies inside another folder of the list. */
function denest(folders) {
  const kept = [];
  for (const folder of [...new Set(folders)].sort((a, b) => a.length - b.length)) {
    if (!isUnder(folder, kept)) kept.push(folder);
  }
  return kept.sort();
}

function sameSet(a, b) {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((x) => set.has(x));
}

function git(repoAbs, args) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['--no-optional-locks', '-C', repoAbs, ...args],
      { maxBuffer: 512 * 1024 * 1024, timeout: 120000, encoding: 'utf8' },
      (error, stdout) => (error ? reject(error) : resolve(stdout))
    );
  });
}

module.exports = class SyncGitignorePlugin extends Plugin {
  async onload() {
    // The file check goes in before anything is awaited, with last session's list, so that it is already there when
    // Sync starts its first pass.
    this.settings = Object.assign({}, DEFAULT_SETTINGS);
    const storedFiles = this.app.loadLocalStorage(FILES_KEY);
    this.ignoredFiles = new Set(Array.isArray(storedFiles) ? storedFiles : []);
    this.fileMode = false;
    this.installFileCheck();

    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.base = this.app.vault.adapter.getBasePath();
    this.byRepo = new Map(); // repo (vault-relative) -> folders it ignores
    this.filesByRepo = new Map(); // repo -> single ignored files outside those folders
    this.guess = new Map(); // "folder|.ext" -> whether a new file there was ignored, until the next scan
    this.repos = new Set();
    this.repoLookup = new Map(); // folder -> nearest repo or null
    this.running = false;
    this.queued = null;
    this.lastRun = 0;
    this.eventTimer = null;
    this.instantChecks = [];
    this.status = 'Not scanned yet.';
    this.last = null;

    this.addSettingTab(new SyncGitignoreSettingTab(this.app, this));
    this.addCommand({
      id: 'rescan',
      name: 'Rescan repositories now',
      callback: async () => {
        await this.rescan();
        new Notice('Sync Gitignore: ' + this.status);
      }
    });

    this.app.workspace.onLayoutReady(() => {
      // registered only now: while the vault loads, `create` fires for every existing file
      this.registerEvent(this.app.vault.on('create', (file) => this.onCreate(file)));
      this.registerEvent(this.app.vault.on('rename', (file) => this.onCreate(file)));
      this.rescan();
    });
    this.registerInterval(
      window.setInterval(() => this.rescan(), Math.max(1, this.settings.intervalMinutes) * 60 * 1000)
    );
  }

  onunload() {
    window.clearTimeout(this.eventTimer);
    // Folder exclusions stay as they are: lifting them here would start uploading everything on every reload.
    // The file check is removed (see installFileCheck), so single ignored files sync again while this is off.
  }

  syncCore() {
    const plugins = this.app.internalPlugins && this.app.internalPlugins.plugins;
    return (plugins && plugins.sync) || null;
  }

  /**
   * Runs `change` (something that alters what the file check answers) the way Sync changes its own filter: its
   * cached answers are dropped, and server files that become allowed are queued again.
   */
  withFilterChange(change) {
    const core = this.syncCore();
    const sync = core && core.instance;
    if (sync && sync.dataLoaded && typeof sync.changeFilter === 'function') {
      sync.changeFilter(() => change());
      if (core.enabled && typeof sync.requestSync === 'function') sync.requestSync();
    } else {
      change();
      if (sync && sync.filter && typeof sync.filter.clearCache === 'function') sync.filter.clearCache();
    }
  }

  /** Wraps Sync's per-path check so that the files in `ignoredFiles` are refused. Undone when the plugin unloads. */
  installFileCheck() {
    const core = this.syncCore();
    const filter = core && core.instance && core.instance.filter;
    if (!filter || typeof filter._allowSyncFile !== 'function' || typeof filter.allowSyncFile !== 'function') return;
    const plugin = this;
    const original = filter._allowSyncFile;
    const hadOwn = Object.prototype.hasOwnProperty.call(filter, '_allowSyncFile');
    const wrapped = function (rel, isFolder) {
      if (!isFolder && plugin.settings.files && plugin.settings.apply && plugin.ignoredFiles.has(rel)) return false;
      return original.call(this, rel, isFolder);
    };
    this.withFilterChange(() => {
      filter._allowSyncFile = wrapped;
    });
    this.fileMode = true;
    this.register(() => {
      this.fileMode = false;
      this.withFilterChange(() => {
        if (filter._allowSyncFile !== wrapped) return; // someone else wrapped it after us: leave theirs
        if (hadOwn) filter._allowSyncFile = original;
        else delete filter._allowSyncFile;
      });
    });
  }

  filesActive() {
    return this.fileMode && this.settings.files && this.settings.apply;
  }

  storeFiles() {
    const list = [...this.ignoredFiles];
    this.app.saveLocalStorage(FILES_KEY, JSON.stringify(list).length <= FILES_KEY_MAX_CHARS ? list : []);
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  /** Sync's instance, or null when Sync is off, not set up, or not shaped the way this plugin expects. */
  syncInstance() {
    const core = this.app.internalPlugins && this.app.internalPlugins.plugins && this.app.internalPlugins.plugins.sync;
    if (!core || !core.enabled) return null;
    const sync = core.instance;
    if (!sync || !sync.vaultId || !sync.dataLoaded) return null;
    if (typeof sync.setIgnoreFolders !== 'function' || !sync.filter || !Array.isArray(sync.filter.ignoreFolders)) {
      return null;
    }
    return sync;
  }

  loadManaged() {
    const stored = this.app.loadLocalStorage(MANAGED_KEY);
    return Array.isArray(stored) ? stored : [];
  }

  keepList() {
    return String(this.settings.keep || '')
      .split('\n')
      .map((line) => line.trim().replace(/^\/+|\/+$/g, ''))
      .filter(Boolean);
  }

  /**
   * Something appeared: if it is inside a repository and not excluded yet, look at that repository again.
   * A new folder is checked on the spot, so that it is excluded before Sync's next pass picks up what is in it.
   */
  onCreate(file) {
    const rel = file.path;
    if (isHidden(rel)) return;
    const sync = this.syncInstance();
    if (!sync || isUnder(rel, sync.filter.ignoreFolders)) return;
    const repo = this.repoOf(rel);
    if (repo === null) return;
    if (this.settings.apply && (file.children || this.filesActive())) this.excludeNow(sync, repo, rel, !!file.children);
    this.queued = this.queued === null || this.queued === repo ? repo : '*';
    if (this.eventTimer) return;
    const wait = Math.max(EVENT_DELAY_MS, this.lastRun + EVENT_MIN_GAP_MS - Date.now());
    this.eventTimer = window.setTimeout(() => {
      this.eventTimer = null;
      const target = this.queued;
      this.queued = null;
      this.rescan(target === '*' ? undefined : target);
    }, wait);
  }

  /**
   * Asks git, synchronously, whether the new `rel` (or a folder above it) is ignored, and excludes it at once.
   * Blocking on purpose: Sync decides what to upload on its next pass, and the exclusion has to be there by then.
   * For files, the answer is remembered per folder and extension until the next scan, so a run that writes a
   * thousand `.npz` files into one folder asks git once.
   */
  excludeNow(sync, repo, rel, isFolder) {
    let guessKey = null;
    if (!isFolder) {
      guessKey = path.posix.dirname(rel) + '|' + path.posix.extname(rel);
      const guessed = this.guess.get(guessKey);
      if (guessed === true) this.excludeFileNow(sync, rel);
      if (guessed !== undefined) return;
    }
    const now = Date.now();
    this.instantChecks = this.instantChecks.filter((time) => now - time < INSTANT_WINDOW_MS);
    if (this.instantChecks.length >= INSTANT_CHECKS) return; // a clone or checkout: leave it to the scan
    this.instantChecks.push(now);

    const parts = rel.slice(repo.length + 1).split('/');
    const candidates = parts.map((_, index) => parts.slice(0, index + 1).join('/'));
    let output;
    try {
      output = execFileSync(
        'git',
        ['--no-optional-locks', '-C', path.join(this.base, repo), 'check-ignore', '--stdin', '-z'],
        { input: candidates.join('\0') + '\0', encoding: 'utf8', timeout: 3000, stdio: ['pipe', 'pipe', 'ignore'] }
      );
    } catch (error) {
      // exit status 1 means "not ignored"; anything else is left to the scan
      if (guessKey !== null && error && error.status === 1) this.guess.set(guessKey, false);
      return;
    }
    const ignored = output.split('\0').filter(Boolean).sort((a, b) => a.length - b.length)[0];
    if (!ignored) return;
    if (!isFolder && repo + '/' + ignored === rel) {
      // the file itself is ignored, none of its folders are
      this.guess.set(guessKey, true);
      this.excludeFileNow(sync, rel);
      return;
    }
    const folder = repo + '/' + ignored;
    const current = sync.filter.ignoreFolders.slice();
    if (isUnder(folder, current) || isUnder(folder, this.keepList())) return;
    sync.setIgnoreFolders(current.concat([folder]));
    this.app.saveLocalStorage(MANAGED_KEY, denest(this.loadManaged().concat([folder])));
    this.byRepo.set(repo, (this.byRepo.get(repo) || []).concat([folder]));
  }

  excludeFileNow(sync, rel) {
    if (isUnder(rel, this.keepList()) || this.ignoredFiles.has(rel)) return;
    this.ignoredFiles.add(rel);
    if (sync.filter.filterCache) delete sync.filter.filterCache[rel];
  }

  /** The nearest repository containing `rel`, or null. Cached per folder until the next full scan. */
  repoOf(rel) {
    let dir = path.posix.dirname(rel);
    const visited = [];
    let found = null;
    while (dir && dir !== '.') {
      if (this.repoLookup.has(dir)) {
        found = this.repoLookup.get(dir);
        break;
      }
      visited.push(dir);
      if (this.repos.has(dir) || fs.existsSync(path.join(this.base, dir, '.git'))) {
        found = dir;
        break;
      }
      dir = path.posix.dirname(dir);
    }
    for (const folder of visited) this.repoLookup.set(folder, found);
    return found;
  }

  /** Every folder with a `.git` entry, skipping hidden folders, node_modules and folders excluded by hand. */
  async findRepos(manual) {
    const repos = [];
    const stack = [''];
    while (stack.length) {
      const rel = stack.pop();
      if (rel && isUnder(rel, manual)) continue;
      let entries;
      try {
        entries = await fs.promises.readdir(path.join(this.base, rel), { withFileTypes: true });
      } catch (error) {
        if (!rel) throw error;
        continue;
      }
      let isRepo = false;
      for (const entry of entries) {
        if (entry.name === '.git') {
          isRepo = true;
        } else if (entry.isDirectory() && !entry.name.startsWith('.') && !SKIP_WALK.has(entry.name)) {
          stack.push(rel ? rel + '/' + entry.name : entry.name);
        }
      }
      if (isRepo && (rel || this.settings.includeVaultRoot)) repos.push(rel);
    }
    return repos;
  }

  /** The vault-relative folders one repository ignores, and its ignored files outside those folders. */
  async scanRepo(repo) {
    const repoAbs = path.join(this.base, repo);
    const output = await git(repoAbs, ['status', '--porcelain=v1', '--ignored', '-z']);
    const folders = new Set();
    const loose = [];
    const looseBytes = new Map(); // folder -> bytes of ignored files directly inside it
    for (const entry of output.split('\0')) {
      if (!entry.startsWith('!! ')) continue;
      let inRepo = entry.slice(3);
      const isFolder = inRepo.endsWith('/');
      if (isFolder) inRepo = inRepo.slice(0, -1);
      if (!inRepo) continue;
      const rel = repo ? repo + '/' + inRepo : inRepo;
      if (isHidden(rel)) continue;
      if (isFolder) {
        folders.add(rel);
        continue;
      }
      loose.push(rel);
      if (this.settings.mostlyIgnored) {
        const parent = path.posix.dirname(rel);
        if (parent === '.' || parent === repo) continue; // never the vault root or a whole repository
        try {
          const stat = await fs.promises.stat(path.join(this.base, rel));
          looseBytes.set(parent, (looseBytes.get(parent) || 0) + stat.size);
        } catch (error) {
          // gone since git listed it
        }
      }
    }
    const minBytes = this.settings.mostlyIgnoredMinMB * 1024 * 1024;
    for (const [folder, ignoredBytes] of looseBytes) {
      if (ignoredBytes < minBytes || isUnder(folder, folders)) continue;
      let total = 0;
      try {
        for (const entry of await fs.promises.readdir(path.join(this.base, folder), { withFileTypes: true })) {
          if (!entry.isFile() || entry.name.startsWith('.')) continue;
          total += (await fs.promises.stat(path.join(this.base, folder, entry.name))).size;
        }
      } catch (error) {
        continue;
      }
      if (total > 0 && ignoredBytes / total >= this.settings.mostlyIgnoredRatio) folders.add(folder);
    }
    return { folders: [...folders], files: loose.filter((rel) => !isUnder(rel, folders)) };
  }

  /**
   * Works out the folders to exclude and, when `apply` is on, sets them.
   *
   * @param onlyRepo - Rescan this one repository and reuse the last result for the others.
   */
  async rescan(onlyRepo) {
    if (this.running) {
      this.queued = '*';
      return;
    }
    const sync = this.syncInstance();
    if (!sync) {
      this.status = 'Sync is off, not set up, or still loading; nothing changed.';
      if (!this.retryTimer) {
        this.retryTimer = window.setTimeout(() => {
          this.retryTimer = null;
          this.rescan();
        }, 15000);
        this.register(() => window.clearTimeout(this.retryTimer));
      }
      return;
    }
    this.running = true;
    try {
      const current = sync.filter.ignoreFolders.slice();
      const oldManaged = this.loadManaged();
      const manual = current.filter((folder) => !oldManaged.includes(folder));
      const failed = [];

      let repos;
      if (onlyRepo !== undefined && this.repos.has(onlyRepo)) {
        repos = [onlyRepo];
      } else {
        repos = await this.findRepos(manual);
        this.repos = new Set(repos);
        this.repoLookup = new Map();
        this.guess = new Map();
        for (const known of [...this.byRepo.keys()]) {
          if (!this.repos.has(known)) {
            this.byRepo.delete(known);
            this.filesByRepo.delete(known);
          }
        }
        onlyRepo = undefined;
      }
      if (onlyRepo !== undefined) this.repos.add(onlyRepo);

      for (const repo of repos) {
        try {
          const found = await this.scanRepo(repo);
          this.byRepo.set(repo, found.folders);
          this.filesByRepo.set(repo, found.files);
        } catch (error) {
          failed.push(repo);
          if (!this.byRepo.has(repo)) {
            // keep what this repository had excluded before rather than start uploading it
            this.byRepo.set(repo, oldManaged.filter((folder) => !repo || isUnder(folder, [repo])));
            this.filesByRepo.set(repo, [...this.ignoredFiles].filter((rel) => !repo || isUnder(rel, [repo])));
          }
          console.error('Sync Gitignore: could not read ' + (repo || '(vault root)'), error);
        }
      }

      const keep = this.keepList();
      const managed = denest([].concat(...this.byRepo.values())).filter(
        (folder) => folder && !isUnder(folder, manual) && !isUnder(folder, keep)
      );
      const next = manual.concat(managed);
      const added = managed.filter((folder) => !current.includes(folder));
      const removed = oldManaged.filter((folder) => current.includes(folder) && !managed.includes(folder));
      const changed = !sameSet(next, current);

      // single files: everything git ignores that the folder list does not already cover
      const files = this.settings.files
        ? [...new Set([].concat(...this.filesByRepo.values()))].filter(
          (rel) => !isUnder(rel, next) && !isUnder(rel, keep)
        ).sort()
        : [];
      const filesChanged = !sameSet(files, [...this.ignoredFiles]);

      this.last = {
        managed, manual, added, removed, failed, files, repos: this.repos.size, applied: false, at: Date.now()
      };
      if (filesChanged && this.settings.apply && this.fileMode) {
        this.withFilterChange(() => {
          this.ignoredFiles = new Set(files);
        });
        this.storeFiles();
      }
      if (changed && this.settings.apply) {
        // re-read: only act if Sync's list is still the one this run started from
        if (sameSet(sync.filter.ignoreFolders, current)) {
          sync.setIgnoreFolders(next);
          this.app.saveLocalStorage(MANAGED_KEY, managed);
          this.last.applied = true;
          if (added.length) {
            new Notice(
              'Sync Gitignore: excluded ' + added.length + ' git-ignored folder' + (added.length === 1 ? '' : 's') +
              ' from Sync' + (added.length <= 3 ? ':\n' + added.join('\n') : '.')
            );
          }
        }
      } else if (this.settings.apply) {
        this.app.saveLocalStorage(MANAGED_KEY, managed);
      }
      this.status =
        this.repos.size + ' repositories: ' + managed.length + ' folders' +
        (this.settings.files ? ' and ' + files.length + ' single files' : '') + ' excluded for them' +
        (this.settings.apply ? '' : ' (not applied: applying is off)') +
        (this.settings.files && !this.fileMode ? '; single files are not available with this Obsidian version' : '') +
        (failed.length ? '; ' + failed.length + ' could not be read' : '') + '.';
    } catch (error) {
      this.status = 'Scan failed; nothing changed. ' + (error && error.message ? error.message : error);
      console.error('Sync Gitignore: scan failed', error);
    } finally {
      this.lastRun = Date.now();
      this.running = false;
      if (this.queued !== null && !this.eventTimer) {
        const target = this.queued;
        this.queued = null;
        window.setTimeout(() => this.rescan(target === '*' ? undefined : target), EVENT_DELAY_MS);
      }
    }
  }
};

class SyncGitignoreSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl, plugin } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName('Status')
      .setDesc(plugin.status)
      .addButton((button) =>
        button.setButtonText('Rescan now').onClick(async () => {
          await plugin.rescan();
          this.display();
        })
      );

    new Setting(containerEl)
      .setName('Apply to Sync')
      .setDesc('Off: the folders are worked out and listed below, but Sync\'s excluded folders are left alone.')
      .addToggle((toggle) =>
        toggle.setValue(plugin.settings.apply).onChange(async (value) => {
          plugin.settings.apply = value;
          await plugin.saveSettings();
          await plugin.rescan();
          this.display();
        })
      );

    new Setting(containerEl)
      .setName('Exclude folders that are almost entirely ignored')
      .setDesc(
        'A folder git does not ignore as a whole, but whose own files are at least ' +
        Math.round(plugin.settings.mostlyIgnoredRatio * 100) + '% ignored by size and add up to ' +
        plugin.settings.mostlyIgnoredMinMB + ' MB or more. Its few tracked files stop syncing too.'
      )
      .addToggle((toggle) =>
        toggle.setValue(plugin.settings.mostlyIgnored).onChange(async (value) => {
          plugin.settings.mostlyIgnored = value;
          await plugin.saveSettings();
          await plugin.rescan();
          this.display();
        })
      );

    new Setting(containerEl)
      .setName('Also exclude single ignored files')
      .setDesc(
        'Files git ignores inside folders it otherwise tracks, such as a *.npz rule. Sync\'s own list only takes ' +
        'folders, so this wraps the check Sync runs before every transfer. These files sync again whenever this ' +
        'plugin is off.' + (plugin.fileMode ? '' : ' Not available with this Obsidian version.')
      )
      .addToggle((toggle) =>
        toggle.setValue(plugin.settings.files).onChange(async (value) => {
          plugin.settings.files = value;
          await plugin.saveSettings();
          await plugin.rescan();
          this.display();
        })
      );

    new Setting(containerEl)
      .setName('Treat the vault itself as a repository')
      .setDesc('When the vault root has a .git, also exclude what its own .gitignore ignores.')
      .addToggle((toggle) =>
        toggle.setValue(plugin.settings.includeVaultRoot).onChange(async (value) => {
          plugin.settings.includeVaultRoot = value;
          await plugin.saveSettings();
          await plugin.rescan();
          this.display();
        })
      );

    new Setting(containerEl)
      .setName('Never exclude')
      .setDesc('Folders, one per line, relative to the vault. A folder listed here, and anything inside it, keeps syncing even when git ignores it.')
      .addTextArea((area) => {
        area.setValue(plugin.settings.keep).onChange(async (value) => {
          plugin.settings.keep = value;
          await plugin.saveSettings();
        });
        area.inputEl.rows = 4;
        area.inputEl.style.width = '100%';
        area.inputEl.addEventListener('blur', async () => {
          await plugin.rescan();
          this.display();
        });
      });

    const managed = plugin.last ? plugin.last.managed : plugin.loadManaged();
    new Setting(containerEl)
      .setName('Folders excluded for git (' + managed.length + ')')
      .setDesc('Kept by this plugin, on this device. Folders you excluded yourself in Sync\'s settings are not listed and never changed.');
    const list = containerEl.createEl('pre');
    list.setText(managed.join('\n') || '(none)');
    list.style.maxHeight = '24em';
    list.style.overflow = 'auto';
    list.style.fontSize = 'var(--font-ui-smaller)';

    const files = plugin.last ? plugin.last.files : [...plugin.ignoredFiles];
    new Setting(containerEl)
      .setName('Single files excluded for git (' + files.length + ')')
      .setDesc('Not shown in Sync\'s own settings.' + (files.length > 500 ? ' First 500 listed.' : ''));
    const fileList = containerEl.createEl('pre');
    fileList.setText(files.slice(0, 500).join('\n') || '(none)');
    fileList.style.maxHeight = '24em';
    fileList.style.overflow = 'auto';
    fileList.style.fontSize = 'var(--font-ui-smaller)';
  }
}
