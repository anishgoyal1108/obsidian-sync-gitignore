# Sync Gitignore

An Obsidian plugin that keeps Obsidian Sync from uploading what git ignores.

I keep code repositories inside my vault, next to the notes about them. Sync then tried to send every `node_modules`, virtual environment, build folder and multi-gigabyte data dump to all my devices, the iPad included. Sync has an "Excluded folders" list for this, but you fill it in by hand on each device, and it is out of date the moment a repository changes.

This plugin reads the ignore rules of every git repository nested in the vault and keeps that list in step with them.

<!-- screenshot: the plugin's settings tab showing "Folders excluded for git (N)" with a few folders listed -->

## How it works

- A folder git ignores is added to Sync's excluded folders on this device, through the same setter Sync's own settings tab uses. It is not uploaded, downloaded or deleted remotely, and nothing on disk is touched.
- Folders you excluded yourself are left alone. The plugin remembers which entries are its own and only adds or removes those.
- A folder git tracks but whose files are almost all ignored (a data folder behind a `*.npz` rule, say) can be excluded too: by default, one over 50 MB with at least 90% of it ignored.
- Single ignored files cannot go in Sync's list, which only takes folders. For those the plugin wraps the one function Sync asks before each upload, download and remote delete. That function is private to Sync: if a future Obsidian renames it, this part switches itself off and those files sync again. The folder exclusions are not affected.
- It rescans every ten minutes, and checks a new or renamed file against git right away. "Rescan repositories now" in the command palette does it on demand.

## Settings

| Setting | What it does |
|---|---|
| Apply to Sync | Off: the folders are worked out and listed, but Sync's exclusions are left alone. Good for a first look |
| Exclude folders that are almost entirely ignored | The mostly-ignored rule above |
| Also exclude single ignored files | The private-function wrap above |
| Treat the vault itself as a repository | Also apply the vault root's own `.gitignore`. Off by default |
| Never exclude | Folders that keep syncing whatever git says |

## Install

Copy `main.js` and `manifest.json` into `<vault>/.obsidian/plugins/sync-gitignore/` and enable Sync Gitignore under Community plugins.

Desktop only. It runs `git`, and `.gitignore` files do not reach mobile through Sync anyway. It needs Obsidian 1.5 or later with Obsidian Sync turned on.
