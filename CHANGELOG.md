# Changelog

## 1.7.14 - Checkbox rendering fix

- Fix checked boxes appearing twice in the import and export dialogs.

## 1.7.13 - Import and export dialogs

- Separate search, options, and results. Align previews and status badges and
  keep the action buttons visible while scrolling.
- Limit bulk selection to filter matches while counting all selected entries.
- Show `worlds/cyberpunk-red/custom/Items` as the asset path example and add a
  Foundry user-data folder picker to both import dialogs. Manual entry remains
  available.

## 1.7.12 - Security fix

- Replace the player-readable world-scoped GitHub PAT with a private,
  GM-browser-page-only credential. No new PAT is persisted or exposed through
  the module API. Reloading/leaving the page requires entering it again.
- Add a restricted settings menu with a masked input, set/replace/clear
  controls, configured/not-configured status, and on-demand prompting.
- Require GM authorization on public operations, callbacks, authenticated
  requests, and document/asset writes. No socket-based operation dispatch.
- Clear the legacy `git-object-sync.githubToken` setting on GM startup without
  reading or reusing its value. Fail closed if clearing fails. Other settings,
  documents, and repository contents are not changed by migration.
- Bind authenticated requests to the configured repository at the HTTPS
  GitHub API, prohibit redirects, and omit browser credentials. Do not expose
  raw API error bodies or transport exceptions.
- Add mock-only security regression tests alongside existing import/export
  tests. The fix has not been tested in a live Foundry 13.351 / Cyberpunk RED
  0.93.1 world.

**Action required:** Revoke any PAT previously entered into the old world
setting, then use a new least-privilege, expiring PAT. Clearing the setting does
not invalidate credentials already copied by players or retained in backups.
The new memory-only design cannot protect against malicious code/extensions
inside the GM browser or undo requests already received by GitHub.
