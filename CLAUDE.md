# vast-personal

Personal CLI + Ink TUI that rents an ephemeral Vast.ai **KVM VM** (Ubuntu desktop), joins it to Tailscale, streams it with Moonlight/Sunshine, and keeps the user's home dir in a restic repo on Cloudflare R2 so every new VM restores the previous state.

## Commands

- `bun run start` (or `bun src/index.tsx [cmd]`): run the CLI; no args opens the TUI.
- `bun test`: one suite, `tests/vast-personal.test.ts`. Needs `python3` and `bash` on PATH (it compiles and runs `vm_helper.py` and the generated onstart script).
- `bun run typecheck`: `tsc --noEmit`.

Bun only (uses `Bun.spawn`, `Bun.TOML`, `Bun.S3Client`, `import ... with { type: "text" }`). Imports keep their `.ts`/`.tsx` extension.

## Layout

- `src/index.tsx`: CLI entry and command dispatch (`up`, `down`, `backup`, `connect`, `status`, `web`, `logs`, `recent`, `instances`, `stop/start/destroy <id>`, `doctor`, `init`, `tui`).
- `src/lifecycle.ts`: core logic used by both CLI and TUI: rent + boot (`provisionAndBoot`), boot polling (`waitForVmReady`), resume (`resumeStoppedVm`, `inspectExistingSession`), host resolution (`resolveVmHost`), backup/destroy (`downActiveVm`, `destroyInstanceById`), status (`getActiveStatus`), init wizard.
- `src/api/`: `vast.ts` (Vast REST client, offer search, continent to country expansion), `agent.ts` (client for the VM's HTTP agent), `tailscale.ts` (local `tailscale status --json`, peer matching, TCP probe), `moonlight.ts`, `assets.ts` (uploads `vm_helper.py` to the R2 bucket, returns a 7-day presigned URL).
- `src/scripts/onstart.ts`: generates the bash onstart script that runs on the VM. `vm_helper.py`: Python 3 stdlib-only VM agent (HTTP status API/page, `/backup`, periodic restic sync, CLI).
- `src/config/`: zod schemas, `store.ts` (config/secrets/state files, `debugLog`), `recents.ts` (recently rented machines).
- `src/billing.ts`, `src/search.ts` (near-miss offer ranking), `src/syncView.ts` (sync history formatting), `src/doctor.ts` (read-only health checks), `src/platform.ts` (config dir, Moonlight/Tailscale binary lookup, `openUrl`).
- `src/tui/`: Ink views. `App.tsx` owns tabs ([1] Recent, [2] Search, [3] Active VM, [4] Account) and overlays (confirm, boot, streaming, teardown, destroying).

## Local files (not in the repo)

Config dir: `$VAST_PERSONAL_CONFIG_DIR`, else `$XDG_CONFIG_HOME/vast-personal` (`~/.config/vast-personal`), `%APPDATA%\vast-personal` on Windows.

- `config.toml`: filters, disk size, hostname, agent port, binary paths. Written by a hand-rolled serializer in `store.ts`: a new config field must be added there as well as to `ConfigSchema`.
- `.env` (0600): `VAST_API_KEY`, `TS_AUTHKEY`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `RESTIC_REPOSITORY`, `RESTIC_PASSWORD`. Process env overrides the file.
- `state.json` (0600): the tracked session: `instance_id`, `agent_token`, cached `agent_host`, `provisioned`, `credit_at_start`.
- `recent-machines.json`, `debug.log` (JSON lines; first place to look when a boot misbehaves).

## How a session works

1. `provisionAndBoot`: refuses if `state.json` points at a live instance, checks local Tailscale, uploads the helper, generates a random agent token, rents with `env` (secrets + token) and the onstart script, saves `state.json`.
2. On the VM, onstart: installs the helper as systemd `vast-personal-agent.service` (port 47999, Bearer token) → apt basics → `tailscale up` as `cfg.hostname` → restic 0.17.3 → `restic init`, or `restore latest --host vast-vm --target /` (once per disk, guarded by `/var/lib/vast-personal/disk-restored`) → enables `vast-personal-sync.timer` → Nix (reinstalls `~/.local/state/vast-personal/nix-packages.saved`, which the helper writes from the Nix profile before each backup, + optional `~/nix-packages.txt`; once per disk after full success, guarded by `nix-restored`) → Sunshine → stage `ready`. Stage is written to `/tmp/vast-personal-stage`; errors as `error:<msg>` and `[vast-personal] ERROR:` in the console log.
3. `waitForVmReady` polls Vast until `running`, then probes candidate hosts (host_override, cached host, online Tailscale peers named `hostname(-N)`) until one accepts this VM's token, then waits for `stage=ready` + Sunshine TCP 47989.
4. Moonlight runs `stream <host> Desktop --quit-after`. After a real session (exit 0, ≥3 s) a countdown offers backup + destroy.

Restic backs up the VM home dir every 5 min (`vm_helper.py sync`), keeping `--keep-last 5`, hourly for 12h, daily for 7d; prunes at most hourly. Snapshots use the fixed host `vast-vm`. Paths that are never backed up are the excludes list written in `onstart.ts` (`~/.cache`, `~/.nv`, `~/.config/restic`, X/dbus auth files, Trash, `~/.local/share/Steam/steamapps/common`, `~/Games`).

## Invariants (break these and the user loses data or money)

- Never overwrite or clear `state.json` for a different instance: use `clearSessionStateFor` / `patchSessionStateFor`. Losing the agent token means the VM can't be backed up.
- Treat an instance as gone only after `MISSING_CONFIRMATIONS` consecutive `null`s; Vast returns `instances: null` transiently. `getInstance` throws on API errors and must not be read as "gone" (that would rent a second VM).
- Auto-destroy only VMs that never reached `provisioned`. Timeouts and mid-provision failures leave the VM alone and say so.
- `down`/destroy of the tracked VM backs up first and aborts on backup failure unless `--force`. A stopped VM can't be backed up.
- The VM must never sync before the initial restore (would make an empty home the newest snapshot): the helper checks the `disk-restored` flag.
- Onstart payload must stay under Vast's 16 KB limit: it's gzip+base64 wrapped and must start with `#!/bin/bash`. The helper is fetched by URL and verified by SHA-256, not inlined.
- `vm_helper.py` must stay stdlib-only Python 3 (no pip on the VM). Inside the onstart template literal, `$` and `\` for bash need escaping.
- Renting/starting is blocked when `TS_AUTHKEY` is set and this machine's Tailscale isn't `Running`.
- Sync timestamps come from the VM clock; convert with the agent's `now` (`vmToLocalMs`), never compare against the local clock directly.

## Tests

Each test sets `VAST_PERSONAL_CONFIG_DIR` to a temp dir; never let a test touch the real config dir. Vast is faked with `fakeVast({...})` (or a swapped `globalThis.fetch`), the agent with `Bun.serve` or the real `vm_helper.py serve`; nothing rents. Add a test next to the matching `describe` block in the single test file.
