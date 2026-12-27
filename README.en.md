# dsh-go-files

The native Workspace panel for the dsh-go phone app is available in the conversation's Plugins tab, the chat Plugins sheet and All features. This README describes the current source tree. For an installed npm version, see the documentation bundled with that version.

```sh
dsh plugin --profile web add dsh-go-files
```

## Browse and manage files

On clients with collapsible panels, open **Upload and refresh** for the location, file picker and folder refresh. **Up** sits beside the folder name when space allows. Tap a thumbnail or file row for the full filename, size and modification time. Long names can use two lines in the list with the middle shortened to fit.

The preview keeps **Back** and **Refresh** visible. Expand **File actions** to copy a path or text, move a file, or review the name before confirming deletion. Older clients display their actions directly. The app adapts the layout to screen width and text size.

- Folders come first. Browse and move pages each show up to 50 entries, with Previous and Next controls. Thumbnails and file rows share the same page. Long paths use short references scoped to the current page.
- Text previews show up to 6,000 characters within the client's component limit of 8,000 UTF-16 units for code blocks or 2,000 units for legacy text. Copy text includes up to 8,000 characters. For longer files, Copy part (Copy preview on older clients) copies the visible excerpt. The bridge normalizes line endings and removes unsupported controls. Empty content has no copy button. TypeScript opens as code. A `.ts` file with transport stream frames opens as video.
- The picker saves to `artifacts/uploads/<date>/` inside the workspace. Default limits are 4 files per selection, 8 MiB per file and 16 MiB total. Empty files and inconsistent byte counts are rejected. Filenames stay within 100 characters and 255 UTF-8 bytes, reserving space for common extensions and collision suffixes. Browsing never removes upload leftovers. Check ownership before manually removing any old `.upload-*.part` or `.dsh-go-files-*.part` files.
- Move a file from its detail page. Existing destinations are never overwritten. Deletion needs confirmation and folders must be empty, including hidden entries. Internal symlinks and paths through them are read-only. Links outside the workspace are refused. After an external edit, refresh before acting on the new version. Old controls expire when a different file opens in the same session.

## Workspace and storage

The `root` option takes precedence over `DSH_WORKSPACE_ROOT`. Otherwise the panel checks the session's membership in `$DSH_HOME/storages/workspace.json`, its session directory and, when needed, the engine's recorded working directory. Conflicting ownership or an unavailable registered root blocks the panel. All features and unmatched sessions fall back to the first registry entry, then the engine's current directory. Returning picker results are checked against the original session and workspace.

A move normally creates a hard link and then removes the original name. Across volumes or on filesystems without hard links it creates an exclusive copy, verifies the files, then removes the source. If both files remain, inspect them before deleting either. Interruptions can leave temporary files or partial copies. Separate filesystem calls leave a race window, particularly on shared volumes with coarse timestamps. Keep backups of important data.

The plugin checks parent directories before writing. Some SD-card and network filesystems lack POSIX permissions and receive a logged exception. `DSH_FILES_ALLOW_OPEN_ANCESTORS=1` relaxes the writable-parent check and should only be used on trusted storage.

## Previews and development

Small images can be read from their headers without external tools. Images that need resizing and video covers require `ffmpeg`. Install `ffprobe` for metadata. An image up to 1 MiB whose dimensions cannot be verified may be shown with a warning when conversion is unavailable. Video may include a silent clip if supported and within budget. Video above 1920×1080 pixels gets only a cover. Refresh to retry after tools become available.

Previews in `assets/preview/` are keyed by workspace, source version and output settings. Preview generation prunes artifacts older than seven days from creation and limits the cache to 64 files, protecting the current batch. There is no scheduled cleanup. Cached files stay out of Git and npm packages.

Run `npm install --include=dev`, `npm run check` and `npm test`. The test command includes reference and inode checks. Public CI runs rendered controls on Node 22, 24 and 26. Set `DSH_HOME` to an isolated test environment with the dsh-go-plugin kit and bridge. `npm run test:integration` also requires the media tools and fails on skipped or pending tests. Run `node "$DSH_HOME/skills/dsh-go-plugin/kit/bin/check.mjs" . --load` to check the native panel.

Restart the engine to load changes to `lib/`. Release preflight uses `node scripts/release.mjs <version> --dry-run`. A release updates package and market metadata together and uses the same changelog parser as the tag workflow.

MIT License.
