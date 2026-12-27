# Porting the Fermi daemon to a Linux box

The goal: package everything under `~/fermi-daemon` as a self-contained agent box.
Today it runs on a Mac (dev/test); this maps every component to its Linux
equivalent and flags the Mac-only pieces.

## Architecture (what actually runs)

| Service (launchd label) | What it is | Portable? |
|---|---|---|
| `com.fermi.warm-worker` | `warm-worker.mjs` — persistent `claude -p` stream (hot MCP + Fermi connector). Drains the queue in ~11s/reply. Control endpoint on the unix socket `~/fermi-daemon/run/control.sock`, owner-only (`POST /abort` emergency stop, `GET/POST /model` model switch); Teams inbound webhook on `127.0.0.1:$WARM_TEAMS_PORT`. | ✅ pure Node |
| `com.fermi.heartbeat` | `poll.sh` every 60s — proactive check-ins + cold-spawn fallback when the warm worker is down. | ⚠️ zsh + BSD `stat` (see below) |
| `com.fermi.wa-bridge` | `wa-bridge/` — WhatsApp via baileys. Inbound text + media download (`media/`), outbox, emergency-stop detection (`isStopCommand` → warm-worker `/abort`). | ✅ pure Node/TS |
| `com.fermi.dc-bridge` | `dc-bridge/` — Discord bridge. | ✅ pure Node/TS |
| (spawned per turn) | `narrator.py` — tails a run log, posts per-tool progress to the chat via `/admin/narrate`; redacts secrets. | ✅ python3 + curl |
| (invoked by agent) | `tools/transcribe.sh` — local STT (whisper.cpp + ffmpeg, models auto-download to `models/`). | ✅ bash, env-overridable |

Server side (Cloudflare Worker at `FERMI_URL`) is unchanged by the port — the box
only needs outbound HTTPS to it.

## launchd → systemd

Each plist becomes a systemd **user** unit (or system unit with `User=`).
Key mappings:

| launchd | systemd |
|---|---|
| `KeepAlive` | `Restart=always` |
| `ThrottleInterval` | `RestartSec=` |
| `StartInterval: 60` (heartbeat) | prefer a systemd **timer**: `OnUnitActiveSec=60s` + oneshot service |
| `AbandonProcessGroup` (heartbeat) | `KillMode=process` on the oneshot (poll.sh nohup-detaches workers) |
| `StandardOutPath/StandardErrorPath` | `StandardOutput=append:…` or journald |
| `EnvironmentVariables.PATH` | `Environment=PATH=…` |

Sketch (`fermi-warm-worker.service`):
```ini
[Unit]
Description=Fermi warm worker
After=network-online.target
[Service]
ExecStart=/usr/bin/node %h/fermi-daemon/warm-worker.mjs
WorkingDirectory=%h/fermi-daemon
Restart=always
RestartSec=10
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
[Install]
WantedBy=default.target
```

## Dependencies to provision

- **Node ≥ 22** (type-stripping runs the TS bridges directly: `node src/index.ts`)
- **claude CLI** (`~/.local/bin/claude`) — logged in (Max plan OAuth) so the
  claude.ai Fermi connector works. This is the one *stateful* login besides WA.
- **ffmpeg**, **whisper.cpp** (`whisper-cli`) — for `tools/transcribe.sh`;
  models auto-download on first run
- **python3** (narrator), **curl**, **jq**-free (scripts use grep/sed only)
- npm deps: `wa-bridge/node_modules`, `dc-bridge/node_modules` (baileys, pino…)

## State to migrate (copy these, everything else is code)

- `.env` — FERMI_URL, FERMI_BEARER_TOKEN, WA_WEBHOOK_SECRET (+ optional overrides)
- `wa-auth/` — WhatsApp device session. **Copy it and the linked device moves
  with it** (don't run two boxes on the same session — WhatsApp will log both out).
  Fresh box alternative: re-pair (`npm run pair -- <E164>`; QR fallback in socket.ts).
- `warm-model` — persisted model choice (optional; defaults to sonnet)
- `prompts/local.json` — the drain prompt's private values (keys in `prompts/local.example.json`); required
- `models/` — whisper models (optional; auto-redownload)
- `prompts/`, `tools/`, `narrator.py`, `poll.sh`, `warm-worker.mjs` (+ `lib/`, `harness/`) — code
- claude CLI auth: `claude login` on the box (interactive, one-time)

## Mac-isms to fix in the port (the honest list)

1. **`poll.sh` is zsh** and uses BSD `stat -f %m` and zsh globs (`*(N/)`).
   Port: bash + `stat -c %Y` (GNU), replace `*(N/)` with `find`-based lane scan.
2. **Hardcoded paths**: launchd plists and `warm-worker.mjs` pin
   `~/.nvm/versions/node/v22.22.2/bin/node` and `~/.local/bin/claude`. Port:
   resolve from PATH (`/usr/bin/env node`), keep `CLAUDE` overridable via env.
3. **`--setting-sources project,local`** on the warm worker exists to dodge the
   Mac's global `~/.claude/settings.json` observability hooks + TCC. Harmless on
   Linux; keep it (a fresh box has no global hooks anyway).
4. **TCC/permissions**: gone on Linux (a plus — the Desktop-folder prompt and
   screen-lock automation limits don't exist there). Anything using
   `mac_*` Fermi tools (screenshots, AppleScript) obviously stays Mac-only —
   the drain agent's core loop doesn't depend on them.
5. **`say`** (used once to generate test audio) — dev-only, not shipped.

## Not ported (Mac-only conveniences)

- Fermi `mac_*` MCP tools (screenshot/AppleScript/clipboard) — server-side
  feature of the connector; on Linux the agent simply won't call them.
- WhatsApp **desktop app** testing flow — testing on the box happens via the
  webhook (`POST $FERMI_URL/wa/webhook` with `x-wa-bridge-secret`).

## Smoke test on a fresh box (in order)

1. `node warm-worker.mjs` by hand → log shows `starting warm claude` +
   `control endpoint on unix:…/run/control.sock`;
   `curl --unix-socket ~/fermi-daemon/run/control.sock http://localhost/model` answers.
2. `curl -X POST $FERMI_URL/wa/webhook …` a text task → reply lands, ~11s.
3. `tools/transcribe.sh <sample.m4a>` → transcript on stdout.
4. Send "stop" mid-task → `ABORT requested` in log, task failed "stopped by user".
5. Pair WhatsApp (`wa-bridge`, QR or code) → real message round-trip.
6. Enable the systemd units + timer; reboot; repeat 2.

## Cloud-box runner (Linux)

`box-runner.mjs` is the cloud counterpart of the Mac drain: one agent, one box,
one queue. It authenticates to the Fermi worker's `/box/*` gateway with the
per-box token from `/etc/fermi/box.env` (written by the provisioner's
user-data), polls `/box/poll` for its work task plus control messages
(follow-up / interrupt / stop), runs `claude -p --dangerously-skip-permissions`
on the task payload with the proof contract appended, reports via
`/box/complete`, and powers the machine off. A failed run's result says why:
`harness api_error <status>` when the API returned an error status, else
`harness api_error <kind>` for a spend cap, rate limit, auth or API error (all
match the worker's route-health regex `^harness api_error`), `harness <kind>`
for another error result (`context_overflow`, `unknown_error`), else
`harness exited <code>` with the stderr tail. A spend cap or rate limit also
names its kind and, if the error gives one, the reset time.

Unpushed work (issue #152): when a run with a `repo` fails, the runner itself
(no model call, no push) saves what the remote does not have to
`artifacts/unpushed-work.patch`: the unpushed commits, then the uncommitted and
new files as one last commit. Other local branches and stashes get
`unpushed-work-2.patch` and so on, at most five patches. The result names each
patch and its base commit (`unpushed work saved: unpushed-work.patch on commit
<sha> (git am --keep-cr)`). To continue the work in a fresh clone:
`git checkout -b <branch> <sha> && git am --keep-cr unpushed-work.patch`.
Commits that include a merge, or whose messages `git am` would misread, are
squashed into one. A clone with nothing unpushed adds no artifact.
- Other clones: linked worktrees, submodules and untracked clones inside the clone
  count as clones of their own, with their own patch. New files in a stash
  (`git stash -u`) are part of its patch.
- Time: at most 20 s to build the patches and 15 s to upload them, one attempt per
  patch, less when the time limit is near (half of `LIMIT_LEAD_MS` stays for
  `/box/complete`). What does not fit is named in the result; the task completes
  either way. A run whose harness succeeded has none of these bounds.
- Left out: files git ignores, credential files by name (`.env`, `.npmrc`,
  `*.pem`, `.mcp.json`, ...), and any file with a secret this box holds or a
  token-shaped string on any line of its diff: added, removed or context, also if
  the remote already has it. A commit message with one is replaced: the commits are
  squashed. Remote URLs are never written or logged, and a token in one counts as a
  secret. A secret inside a compressed or encoded file is not detected. The result
  counts the files left out. If such a file cannot be left out, the patch is not
  written or uploaded, and the result says so. A symlink in `WORKDIR` to a clone
  outside it is not followed.
- Size: patches keep to the 10 MB upload cap, commits first. Files over 10 MB are
  left out whatever the size of their diff, then the largest until the patch fits;
  the result counts them.
- Time limit: the runner stops the harness of a `repo` task `LIMIT_LEAD_MS`
  (default 90 s) before the agent's time limit or a scheduled `shutdown -h`,
  whichever is first, saves the work and completes the task as
  `box time limit: ...`. No limit is moved. A box stopped from outside before
  that still loses its unpushed work.

Time limit notice (issue #151): the agent's limit is the task's `created_at` (in
the `/box/poll` reply) plus `TTL_SECONDS` (in `box.env`). The gateway's clean-up
job ends the box at its first run after that, before the scheduled power-off.
`LIMIT_NOTICE_MS` (default 8 min, at most a quarter of `TTL_SECONDS`) before the
stop above, the runner tells the agent once to push, write its result file and
finish. `claude -p` (also on the codex and grok routes) takes no message during a
turn, so its turn is stopped and the same session resumed with the notice.
Antigravity gets `session/cancel` and then the notice as a new prompt in the same
session; if it ignores the cancel, only the stop is left. A successful result holds
the notice back for 10 s, so that the harness can exit; one still there then (it
waits for a background build, say) gets it. A harness started later than that has
the notice in its prompt. Without `created_at` or `TTL_SECONDS` there is no notice,
and only the scheduled power-off counts. A task without a `repo` gets the notice but
is not stopped, except to report an answer it has given.

Outcome of a run that got the notice, the same on all routes: its answer is the last
successful, non-empty result of any turn, also of a turn that is still alive at the
stop. If no work followed that answer, the run is done, however its process ended;
if work followed and failed or was stopped, the run is failed. `./artifacts` is
uploaded as it is on disk. If the notice turn did not end normally, the unpushed work
of a `repo` task is saved as above, whatever the status, and the result names it.

Final report (issue #163): while the gateway does not answer, answers 5xx, or answers
with something that is not JSON, the runner sends `/box/complete` again, with pauses
that grow from 1 s to 30 s, for `REPORT_RETRY_MS` (default 5 min) but never past the
time limit or a scheduled power-off. Heartbeats go on meanwhile; the box powers off
after that. Before a `done`, the proof file of an `artifact` contract is uploaded again
in the same way, within the same 5 minutes if it is one outage, and half of
`LIMIT_LEAD_MS` stays for the report. If it gets no answer, the other files are not
tried. Any other answer is final. A report that arrived although its answer was lost
does no harm: the gateway updates only a claimed task, so the second one gets
`409 not_found_or_not_claimed`, the first result stays, and the runner powers off.

Grok Build CLI (issue #166): the runner declares `harness:grok-build` on every poll. A
task on the `grok` route with `harness: "grok-build"` in its payload runs in the Grok
Build CLI over ACP; without it, or with `"claude-code"`, nothing changes. Another value,
or `grok-build` on another route, is refused with the reason.
- Binary: version 1.0.116 for Linux x86_64, downloaded (218 MB) when the first such task
  comes and run only if its sha256 is the pinned one. It goes to `GROK_BUILD_DIR` (default
  `grok-build/` beside `CPA_DIR`, which the runner must be able to write). A failed
  download, a wrong checksum or another CPU type fails the task; Claude Code does not run
  instead.
- Home: `GROK_HOME` is `~/.fermi-grok` (0700), written anew for each run. No updates, no
  telemetry, nothing of Claude or Cursor from HOME. Folder trust is off, because else the
  CLI does not read the rules files (`AGENTS.md`, `CLAUDE.md`) of a repository. It loads
  those of its working directory at the start; for a `repo` task the prompt says to read
  the ones of the clone.
- Login: a helper gives the CLI the access of the box's xAI login, never the refresh
  token. The on-box proxy is stopped first, so the access is not renewed: a run longer than
  the access lasts fails with `harness api_error 401`. A login the proxy had renewed until
  then is written back, on each heartbeat and at the end of the task until that succeeds
  once; nothing that changes later is.
  `XAI_API_KEY` and all other `XAI_*` and `GROK_*` variables are removed.
- Model and effort: the payload's `model`, else `grok-4.7` (`GROK_MODEL` is for Claude Code
  on this route only). `effort` low, medium or high is accepted. The session must
  confirm both: the CLI takes another model than an unknown one asked for, and the task then
  fails with the reason.
- One note per task says what ran: `harness=grok-build version=... model=... effort=...`,
  model and effort as the session reports them.
- `GROK_SIGN_IN_MS` (default 60 s) bounds the sign-in. The time limit notice works as on
  antigravity.

Bake into the AMI:
- Node 20+, git, the Claude Code CLI (plus `claude login` state or an
  inference-proxy route via `CPA_URL`/`CPA_TOKEN` in the environment)
- Playwright chromium with system deps, and Xvfb for headed runs
- this file at `/opt/fermi/box-runner.mjs`
- `systemd/fermi-runner.service.template` at
  `/etc/systemd/system/fermi-runner.service`, enabled
- a `fermi` system user (`useradd --system --no-create-home fermi`): the unit
  runs the runner as `fermi` with `NoNewPrivileges`, `PrivateTmp` and
  `ProtectSystem=strict`, writable only under `/var/fermi` (`work/` = WORKDIR,
  `home/` = HOME, `cli-proxy-api/` = CPA_DIR, `grok-build/` = the Grok
  Build CLI). Install what the agent needs system-wide, not under `/root` (e.g.
  Playwright browsers via
  `PLAYWRIGHT_BROWSERS_PATH`); the agent cannot `sudo` or `apt install`.

The runner execs git with argument arrays, refuses a task whose `branch` is not
`^[A-Za-z0-9._/-]+$` (or starts with `-`, or contains `..`), and runs a `test`
proof command without a shell: plain words only, split on spaces; anything
else (or an empty command) is left to the server-side check.

Push guard (issue #169): a push that updates or deletes `main` or `master` on github.com is
refused; open a pull request. Local folders and `file://` remotes are not affected. At start
the runner writes a small `git` to `~/.fermi-git/bin` and puts it first on `PATH` for the agent
and for a `test` proof command; a line in `~/.profile` (and in `~/.bash_profile` or
`~/.bash_login` if present) does the same for a login shell that resets `PATH`. It hands every
command to the real git, whose absolute path the runner looks up once at start and writes into
it; it never searches `PATH`. Only a `push` gets `core.hooksPath`, for that one call: our
`pre-push` refuses, or runs the repository's own. The runner's own git calls use the real git. If
there is no git (or no `/bin/bash`) at start, or the folder cannot be written, the run goes on
without the guard and a `push guard off: ...` note says why.

Git, hooks and aliases see the caller's environment, also names such as `x.y`. What remains comes
from bash itself: `_`, `SHLVL`, `PWD`, `OLDPWD`; exported variables whose names bash uses for
itself (`IFS`, `PS1`, `PPID`, `RANDOM`, `SHELLOPTS`, `BASH_VERSION` and the like) are reset or
dropped; and an `LC_ALL` that names a missing locale adds a bash warning on stderr.

The guard is against accidents, not against intent. Not covered:

- a push started by git itself, which puts its own folder first on `PATH`: from a hook of
  another command (a `pre-commit` that runs a test suite), `rebase --exec`, a `!` alias,
  `git subtree push` or `git submodule foreach 'git push ...'`; a push from the repository's own
  `pre-push` and one into a submodule are covered
- an alias for `push` (`alias.p=push`), an absolute path to git, a cleared `PATH`
- `--no-verify` and `-c core.hooksPath=...`

Shutdown is triple-redundant: the runner powers off after its task (or after
10 idle minutes), user-data schedules a TTL `shutdown -h`, and the worker-side
reaper terminates anything that outlives its lease, heartbeat, or budget.

Start-up (issue #172): while the gateway does not answer, answers 5xx, or answers with
something that is not JSON, the first heartbeat and `/box/inference-auth` are repeated for
`STARTUP_RETRY_MS` (default 2 min) in total. Each pause is a random time of at least
0.2 s, up to a ceiling that grows from 2 s to 20 s, so that many boxes do not call in
step; the pauses between polls are random too until the first poll is answered. After
that time, or at once on a 4xx, the runner exits 1, and the unit schedules a power-off in
2 minutes and starts the runner again. A task handed to a runner while a power-off is due
within `SHUTDOWN_ABORT_MS` (default 5 min) is not started, new or resumed: it is reported
as failed with that reason, and the box powers off.

Restarts (issue #7): if the runner process dies mid-task (observed: kernel
OOM-kill of `node` on a 2 GiB t3.small during CDK/TypeScript tooling) systemd
restarts it, and `/box/poll` hands back the task this box already holds with
`resumed: true`. The runner then reports `runner restarted; resuming <task>`
(with a `free -m` line) instead of `runner up`, and re-spawns the harness with a
resume preamble telling it to inspect `git status` / `git stash list` in
`WORKDIR` and continue. The harness also runs with
`NODE_OPTIONS=--max-old-space-size` at ~75% of box RAM (override with
`HEAP_LIMIT_MB`) so a heap blow-up becomes a reportable error rather than a
machine reset. Boxes that need the Node toolchain should launch with
`instance_type: "t3.medium"` (4 GiB) or larger.
