# Remote-first stand: staged rollout and retention

## Work on the Mac before host change

Use the configured, authenticated legacy SSH route. Queue state and bounded log reads do not need an updated host:

- `stand_jobs`: metadata only.
- `stand_wait id=…`: remote metadata; use `since` and the same job ID when a long poll expires.
- `stand_log id=… source=latest tail=80`: bounded remote read; no local archive.
- `stand_wait id=… resultMode=compact images=0`: explicit local receipt, RCON and scenario data.
- `resultMode=acceptance`: explicit check logs, requested PNGs, world; `addon_stand` needs it for judging.
- `resultMode=full`: only when an investigation really requires all bytes.
- For a server-hosted continuation, use `worldJob` and optionally `after` with its parent job ID; no need to download the world to the Mac. The bridge sender explicitly retrieves the source world only when its input-freezing contract needs it.

Do not consider the published 0.2.1 lock patched merely because a private candidate was installed elsewhere. A private, version-distinct local candidate can serve future MCP/CLI sessions through a separate installed prefix and the existing verified route; do not overwrite a site package or forge its npm lock. For Codex use a separate MCP with only the required tools and prefer it over old project launchers. Preserve the previous prefix/config for rollback; do not rewire running sessions. The host keeps the old installed runner until the release cutover below.

## Release gate

1. Merge the reviewed source through CI, then bump the package and root lock version to the next unused semver (e.g. 0.2.2); never replace an already published tarball. Run the normal component and paired consumer CI against the precise release head. It produces the tarball, `tfc-scripts-runtime-package.json`, `tfc-scripts-runtime-package-lock.json`, and `SHA256SUMS`. Publish those exact verified artifacts together, do not re-resolve them later.
2. Update the TFC Plans site dependency and lock to that canonical release in a separate reviewed change. Do not mix it with the legacy runtime host rotation. Wait for old consumer sessions to release their worktrees before changing their installations.
3. Stage the new host prefix in a separate directory, e.g. `/opt/tfc-scripts-0.2.2`, leaving the old root-owned `/opt/tfc-scripts-0.2.1` intact. Check the CI SHA256 sums against the exact release files. Copy the runtime manifest and lock as `package.json` and `package-lock.json` into the new prefix and run `npm ci --ignore-scripts --no-audit --no-fund` inside it with the normal verified Node. Validate:
   ```sh
   node /opt/tfc-scripts-0.2.2/node_modules/@tfc/scripts/stand-installed-release.mjs \
     /opt/tfc-scripts-0.2.2 /opt/tfc-scripts-0.2.2/node_modules/@tfc/scripts
   ```
   The validator requires the exact canonical public URL, semver and integrity in both installed consumer lock and manifest. A private prerelease/local tarball is not a suitable host runtime.

## Legacy host rotation (operator-controlled)

This operation is separate from looking at the queue or staging bytes. Do not interrupt a current stand job, a queued child, a live retry, or a worker-side collector.

1. Agree a maintenance boundary with all coordinating sessions: no new submissions; wait for every active/queued job and dependent continuation to settle. Verify the queue's actual state and current job, not just UI indicators. Keep all queue directories, including jobs, packs, inputs, current/worker state, stored worlds and evidence. Record current job IDs, current immutable profile and runtime identity; back up the legacy cron line and local target route configuration before switching.
2. Old legacy launcher uses a once-per-minute cron invoking `stand-queue.sh`; that shell takes `$TFC_STAND_QUEUE/lock` with `flock`, then starts the installed frontend. Identify the exact line and verify the live queue worker PID and command against `worker.json`. Disable only the relevant cron line; recheck no current/queued jobs, then stop only the verified idle legacy frontend process, wait for the flock to release. Never kill Java/SDK worker or bridge and never restart unrelated services. Preserve old prefix and cron backup. If state changes, abort and restore previous cron.
3. Install the new cron line, changing only `TFC_QUEUE_CODE_ROOT`, `TFC_QUEUE_SCRIPTS_DIR` and script executable to the new verified prefix; retain original environment file, profile, queue root, log path, user and schedule. Let cron launch it under the same queue lock. Check `worker.json`, release integrity, unchanged queue location/record IDs, idle/current status and runtime health before enabling submissions. Only then change legacyQueue repo/script route on the sender to the verified prefix; if the host environment already resolves it, still update the configured fallback route to avoid stale shortcuts. Confirm a known existing terminal receipt with metadata and one short remote log read; no rerun or hydration.
4. Rollback: quiesce new submissions, wait for active/dependent jobs to finish, restore the previous cron line and sender route after stopping the **verified idle** replacement frontend. This changes runtime only; do not replace the live queue tree with an older snapshot, which would discard jobs added meanwhile. Never automatically delete the old prefix.

## Retention policy

The count-only automatic deletion of legacy job directories is removed. An old world still needed by a later chain, a retry, an acceptance record or a unique artifact must remain reachable by job ID.

- Hot period: fourteen days, and keep at least forty recent job records' verbose files intact.
- Keep all job records, worlds, JARs, screenshots, manifests, receipts, and acceptance evidence. Retire only old ordinary verbose logs with separately archived, byte-for-byte identical copies and matching immutable result/passport. Archive should be a separate durable storage root, not a second alias of the live queue.
- For client/external result paths outside their job directory, unknown metadata, missing/wrong hashes, active/dependent/retry/world references, and pins, the plan refuses deletion. Add any known external acceptance references to prepared pin records in the queue's `addon-references/<name>/candidate.json` structure before planning. Preserve unique results.
- First copy/archive and independently verify the receipts and payload, including restoration in a disposable fixture. Run `retention-plan --archive <archive> --days 14 --keep 40` as a dry run. Report candidate paths, skipped reasons, bytes, and reference protection before any removal.
- Only a separately approved maintenance window, suspended cron/submissions and an acquired queue flock permits `retention-plan … --apply`; the command refuses active/queued jobs, rechecks references and archive bytes, and creates a restoration receipt before unlinking verified logs. Do not schedule destructive apply unattended. Restore with `retention-restore <id> --archive <archive>`; never overwrite conflicting local bytes. If archive durability or recovery is unclear, leave the original untouched and emit a storage-pressure report.

This release changes result transfer and the legacy queue policy, not the standalone Minecraft SDK or provider services. SDK/CAS retention is separate and must not be modified as a side effect of this rollout.
