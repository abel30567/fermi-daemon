#!/usr/bin/env node
// Cloud-box runner: claims work from its Fermi /box gateway queue, runs a
// headless Claude Code harness on it, streams control messages, reports
// completion, then powers the machine off.
//
// Configuration comes from /etc/fermi/box.env (written by the provisioner's
// user-data) or the process environment. Required: FERMI_URL, FERMI_BOX_TOKEN.
// Optional: ROUTE (claude|codex|grok|antigravity), CPA_URL + CPA_TOKEN for proxy routes,
// CODEX_MODEL / GROK_MODEL / ANTIGRAVITY_MODEL overrides, AGY_BIN, WORKDIR, RUNNER_SELF_SHUTDOWN=1,
// GROK_BUILD_DIR (where the Grok Build CLI is installed), GROK_SIGN_IN_MS,
// FERMI_ENVELOPE_* (task signatures, lib/task-envelope.mjs) and
// FERMI_ALLOW_UNSANDBOXED (lib/run-policy.mjs).

import { spawn, execFile, execSync, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, mkdirSync, writeFileSync, readdirSync, renameSync, statSync, lstatSync, copyFileSync, mkdtempSync, realpathSync, rmSync, utimesSync, chmodSync, createReadStream, createWriteStream, openSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createVerifier, envelopeConfig } from './lib/task-envelope.mjs'
import { runPolicy } from './lib/run-policy.mjs'

function loadEnvFile(path) {
	if (!existsSync(path)) return {}
	const out = {}
	for (const line of readFileSync(path, 'utf8').split('\n')) {
		const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/)
		if (m) out[m[1]] = m[2]
	}
	return out
}

const cfg = { ...loadEnvFile('/etc/fermi/box.env'), ...process.env }
const FERMI_URL = (cfg.FERMI_URL ?? '').replace(/\/$/, '')
const TOKEN = cfg.FERMI_BOX_TOKEN
const ROUTE = cfg.ROUTE ?? 'claude'
const WORKDIR = cfg.WORKDIR ?? '/var/fermi/work'
const POLL_MS = Number(cfg.POLL_MS ?? 5000)
const HEARTBEAT_MS = Number(cfg.HEARTBEAT_MS ?? 60_000)

if (!FERMI_URL || !TOKEN) {
	console.error('box-runner: FERMI_URL and FERMI_BOX_TOKEN are required')
	process.exit(1)
}

const log = (...args) => console.log(new Date().toISOString(), ...args)

let verifyTask
try {
	verifyTask = createVerifier(envelopeConfig(cfg))
} catch (e) {
	console.error(`box-runner: ${e.message}`)
	process.exit(1)
}

const API_TIMEOUT_MS = Number(cfg.API_TIMEOUT_MS ?? 30_000)
const MAX_ERR_BYTES = 512 * 1024
const SHUTDOWN_ABORT_MS = Number(cfg.SHUTDOWN_ABORT_MS ?? 5 * 60_000)
const SHUTDOWN_FILE = cfg.SYSTEMD_SHUTDOWN_FILE ?? '/run/systemd/shutdown/scheduled'
const SESSION_FILE = join(WORKDIR, '.fermi-claude-session')

function appendCapped(cur, chunk, max = MAX_ERR_BYTES) {
	const next = cur + chunk
	return next.length > max ? next.slice(-max) : next
}

/** Remaining ms until a systemd scheduled shutdown, or null if none is armed. */
function pendingShutdownRemainingMs(file = SHUTDOWN_FILE) {
	try {
		if (!existsSync(file)) return null
		const m = readFileSync(file, 'utf8').match(/^USEC=(\d+)/m)
		if (!m) return null
		return Math.floor(Number(m[1]) / 1000) - Date.now()
	} catch {
		return null
	}
}

function readSavedSessionId() {
	try {
		if (!existsSync(SESSION_FILE)) return null
		const id = readFileSync(SESSION_FILE, 'utf8').trim()
		return /^[A-Za-z0-9._-]{8,128}$/.test(id) ? id : null
	} catch {
		return null
	}
}

function saveSessionId(id) {
	if (typeof id !== 'string' || !/^[A-Za-z0-9._-]{8,128}$/.test(id)) return
	try {
		writeFileSync(SESSION_FILE, id + '\n', { mode: 0o600 })
	} catch {}
}

async function api(path, body = {}, retries = 0, timeoutMs = API_TIMEOUT_MS) {
	let lastErr
	for (let attempt = 0; attempt <= retries; attempt++) {
		try {
			const res = await fetch(`${FERMI_URL}${path}`, {
				method: 'POST',
				headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs),
			})
			if (res.status === 401) throw new Error('revoked')
			const text = await res.text()
			let parsed = null
			try {
				parsed = text ? JSON.parse(text) : {}
			} catch {
				if (!res.ok) throw new Error(`http ${res.status}: ${text.slice(0, 160)}`)
				throw new Error(`invalid json from ${path} (${res.status}): ${text.slice(0, 160)}`)
			}
			if (res.status >= 500 && attempt < retries) {
				lastErr = new Error(`http ${res.status}: ${text.slice(0, 160)}`)
				await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)))
				continue
			}
			return parsed
		} catch (e) {
			if (String(e?.message) === 'revoked') throw e
			lastErr = e
			if (attempt < retries) await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)))
		}
	}
	throw lastErr
}

// ---- Restart reasons (#146) ---------------------------------------------------
// The runner keeps a small state file; the runner that comes up after it reads the
// file and reports why the last one ended. An end the runner sees itself (crash,
// signal, power-off) is recorded there; a SIGKILL or a V8 abort leaves none, and
// systemd's journal lines for the unit fill in the exit code or signal if readable.
// Reasons hold fixed words, numbers and error class names only: never an error
// message, command output or prompt text.
const STATE_FILE = join(WORKDIR, '.fermi-runner-state.json')
const PROC_DIR = cfg.PROC_DIR ?? '/proc'
const STATE_MAX_BYTES = 64 * 1024 // the agent can write to WORKDIR; the runner's own file stays far below this
const REASON_TIMEOUT_MS = 5000
const RUNNER_UNIT = 'fermi-runner.service'

function procNumber(file, re) {
	try {
		const m = readFileSync(join(PROC_DIR, file), 'utf8').match(re)
		return m ? Number(m[1]) : null
	} catch {
		return null
	}
}

function bootId() {
	try {
		return readFileSync(join(PROC_DIR, 'sys/kernel/random/boot_id'), 'utf8').trim()
	} catch {
		return null
	}
}

/** The kernel's OOM kill count since boot and the available RAM, now. */
function memSample() {
	const kb = procNumber('meminfo', /^MemAvailable:\s+(\d+) kB/m)
	return { oomKills: procNumber('vmstat', /^oom_kill (\d+)$/m), availMb: kb === null ? null : Math.floor(kb / 1024) }
}

const oomHit = (before, now) => (Number.isFinite(before) && Number.isFinite(now) ? (now > before ? 'yes' : 'no') : 'unknown')
const fmtMb = (n) => (Number.isFinite(n) ? `${n}MB` : 'unknown')
const word = (v, re = /^[A-Za-z0-9_-]{1,40}$/) => (typeof v === 'string' && re.test(v) ? v : null)

let state = null // this process's record, null until initRunnerState
let previousRunner = false // an earlier runner process left files in WORKDIR
let lastEnd = null // how that runner ended: { startUp, reason }, null if unknown

function saveState(patch) {
	if (!state) return
	Object.assign(state, patch)
	try {
		writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(state), { mode: 0o600 })
		renameSync(`${STATE_FILE}.tmp`, STATE_FILE)
	} catch {}
}

/** Record why this process ends. The first cause wins: later ones follow from it. */
function recordEnd(end) {
	if (state && !state.end) saveState({ end: { ...end, availMb: memSample().availMb } })
}

/** An error as its class, code and line in this file: its message may quote output. */
function errorEnd(path, e) {
	const at = String(e?.stack ?? '').match(/box-runner\.mjs:(\d+)/)
	return { path, exit: 1, error: word(e?.name), errno: word(e?.code), line: at ? Number(at[1]) : null }
}

/** How systemd saw the runner exit since `sinceMs`, from PID 1's own journal lines. */
function systemdExit(sinceMs) {
	try {
		const text = execFileSync(
			'journalctl',
			['-b', '-q', '--no-pager', '-o', 'cat', `--since=@${Math.floor(sinceMs / 1000)}`, '_PID=1', `UNIT=${RUNNER_UNIT}`],
			{ timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] },
		).toString()
		const main = [...text.matchAll(/Main process exited, code=(exited|killed|dumped), status=(\d+)\/([A-Z0-9_]+)/g)].at(-1)
		return {
			exit: main?.[1] === 'exited' ? Number(main[2]) : null,
			signal: main && main[1] !== 'exited' ? `SIG${main[3]}` : null,
			result: [...text.matchAll(/Failed with result '([a-z-]+)'/g)].at(-1)?.[1] ?? null,
			oom: /killed by the OOM killer/.test(text),
		}
	} catch {
		return { exit: null, signal: null, result: null, oom: false }
	}
}

function formatReason({ path, exit, signal, oom, before, now, during, extra = [] }) {
	const how = signal ? `signal=${signal}` : `exit=${Number.isInteger(exit) ? exit : 'unknown'}`
	return [`path=${path}`, how, `oom=${oom}`, `mem_available=${fmtMb(before)} before, ${fmtMb(now)} now of ${fmtMb(memTotalMb())}`, `during=${during}`, ...extra].join('; ')
}

/** Why the runner that wrote `prev` ended. `prev` is a file: every field is checked. */
function describeEnd(prev) {
	const end = prev.end ?? {}
	const now = memSample()
	const boot = bootId()
	const sameBoot = !!prev.boot && prev.boot === boot
	const rebooted = !!prev.boot && !!boot && prev.boot !== boot
	// An orderly reboot stops the runner with SIGTERM first, so that end is the reboot's.
	const seen = rebooted && end.path === 'runner-signal' ? null : word(end.path)
	const sys = sameBoot && Number.isFinite(prev.startedAt) ? systemdExit(prev.startedAt) : null
	const extra = []
	if (word(end.error)) extra.push(`error=${[end.error, word(end.errno)].filter(Boolean).join(' ')}${Number.isInteger(end.line) ? ` at box-runner.mjs:${end.line}` : ''}`)
	if (sys?.result) extra.push(`systemd=${sys.result}`)
	return formatReason({
		path: seen ?? (rebooted ? 'box-reboot' : Number.isFinite(prev.startedAt) ? 'runner-died' : 'unknown'),
		exit: end.exit ?? sys?.exit,
		signal: word(end.signal) ?? sys?.signal,
		oom: sys?.oom || sys?.result === 'oom-kill' ? 'yes' : sameBoot ? oomHit(prev.oomKills, now.oomKills) : 'unknown',
		before: end.availMb ?? prev.availMb,
		now: now.availMb,
		during: word(prev.phase) ?? 'unknown',
		extra,
	})
}

/** The last runner's record; {} if it is missing or unusable. */
function readState() {
	try {
		const st = statSync(STATE_FILE)
		const prev = st.isFile() && st.size <= STATE_MAX_BYTES ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : null
		return prev !== null && typeof prev === 'object' ? prev : {}
	} catch {
		return {}
	}
}

// A crash loop keeps the first reason, which started it, and the last four.
const capReasons = (list) => (list.length > 5 ? [list[0], ...list.slice(-4)] : list)

function initRunnerState() {
	// Every runner writes .mcp.json at start, so a lost or corrupt state file does not
	// turn a restart into a first run; its reason is then `path=unknown`.
	previousRunner = [STATE_FILE, SESSION_FILE, join(WORKDIR, '.mcp.json')].some((f) => existsSync(f))
	let unreported = []
	if (previousRunner) {
		const prev = readState()
		// Reasons a runner could not deliver (it died before the gateway answered) are passed on.
		const carried = (Array.isArray(prev.unreported) ? prev.unreported : []).filter((r) => typeof r === 'string' && /^path=[\w=;:,. -]{1,400}$/.test(r))
		const reason = describeEnd(prev)
		if (prev.phase) lastEnd = { startUp: prev.phase === 'start', reason }
		unreported = capReasons([...carried, reason])
	}
	state = { boot: bootId(), startedAt: Date.now(), phase: 'start', ...memSample(), end: null, unreported }
	saveState()
}

let delivering = false

/** Send the queued reasons, one short attempt each. Never await this: the task goes
 *  first. What the gateway does not accept stays queued for the next call or runner. */
async function deliverReasons() {
	if (delivering) return
	delivering = true
	while (state.unreported.length) {
		// Not `runner restarted…`: the gateway adds one to restart_count for each note that
		// starts with that, and the resume announcement in main() already does.
		const note = `restart reason: ${state.unreported[0]}`
		log(note)
		const ok = await api('/box/report', { note }, 0, REASON_TIMEOUT_MS).then((r) => r?.ok === true, () => false)
		if (!ok) break
		saveState({ unreported: state.unreported.slice(1) })
	}
	delivering = false
}

// `once` puts the default action back, so the runner still dies of the signal and
// systemd sees the same exit as without the handler.
process.once('SIGTERM', () => {
	recordEnd({ path: 'runner-signal', signal: 'SIGTERM' })
	process.kill(process.pid, 'SIGTERM')
})

// Crashes before the harness runs were invisible (box died silently after
// "runner up", agent spun to TTL, 2026-09-08). Surface any fatal error to the
// orchestrator via /box/report, best-effort, before the process exits.
for (const sig of ['unhandledRejection', 'uncaughtException']) {
	process.on(sig, async (err) => {
		recordEnd(errorEnd(sig, err))
		const msg = `FATAL ${sig}: ${String(err?.stack || err?.message || err).slice(0, 400)}`
		try {
			await fetch(`${FERMI_URL}/box/report`, {
				method: 'POST',
				headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
				body: JSON.stringify({ note: msg }),
			})
		} catch {}
		console.error(msg)
		process.exit(1)
	})
}

// ---- Start-up outlasts a short gateway outage (#172) -----------------------------
// The calls before the first poll are repeated until STARTUP_RETRY_MS after the first one,
// all together. Not sendUntilAnswered: its deadline belongs to the final report, its pauses
// are not random, and it takes a 403 in plain text for an outage.
const STARTUP_RETRY_MS = Number(cfg.STARTUP_RETRY_MS ?? 2 * 60_000)
const STARTUP_PAUSE_MS = Number(cfg.STARTUP_PAUSE_MS ?? 2000) // the first pause is at most this long; the ceiling doubles
const STARTUP_MAX_PAUSE_MS = Number(cfg.STARTUP_MAX_PAUSE_MS ?? 20_000)
const STARTUP_MIN_PAUSE_MS = STARTUP_PAUSE_MS / 10
let startUntil = null

/** A random time from `min` to `max`, so that boxes started together do not call in step. */
function jitter(min, max, random = Math.random) {
	return min + random() * (max - min)
}

/** Repeat a start-up call while the gateway is away: 5xx, no answer, or a page instead of
 *  JSON. → its answer. Throws at once on a 4xx, and when the time is up. */
async function startupCall(path) {
	startUntil ??= Date.now() + STARTUP_RETRY_MS
	const left = () => startUntil - Date.now()
	for (let ceiling = STARTUP_PAUSE_MS; ; ceiling = Math.min(ceiling * 2, STARTUP_MAX_PAUSE_MS)) {
		let why
		let refused = false
		try {
			const res = await fetch(`${FERMI_URL}${path}`, {
				method: 'POST',
				headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
				body: '{}',
				signal: AbortSignal.timeout(Math.floor(Math.min(API_TIMEOUT_MS, Math.max(REASON_TIMEOUT_MS, left())))),
			})
			why = `http ${res.status}`
			refused = res.status >= 400 && res.status < 500
			const text = await res.text()
			if (res.ok) return text ? JSON.parse(text) : {}
			why += `: ${text.slice(0, 160)}`
		} catch (e) {
			why = [why, String(e?.name ?? e), e?.cause?.code].filter(Boolean).join(' ')
		}
		if (refused) throw new Error(`${path} refused: ${why}`)
		const max = Math.min(ceiling, left())
		if (max < STARTUP_MIN_PAUSE_MS) throw new Error(`${path} failed: ${why}; out of time`)
		const wait = Math.ceil(jitter(STARTUP_MIN_PAUSE_MS, max))
		log(`${path} failed: ${why}; again in ${wait}ms`)
		await new Promise((r) => setTimeout(r, wait))
	}
}

// Inference bootstrap: credentials come from Fermi secrets via the box
// gateway. claude → a dedicated long-lived OAuth token (claude setup-token).
// antigravity → a Google OAuth token seeded into GEMINI_HOME for headless
// `antigravity acp` (Antigravity CLI v1.5.14+, no CLIProxyAPI).
// codex/grok → a CLIProxyAPI OAuth bundle; the proxy runs ON THIS BOX,
// bound to localhost, talking directly to the provider. No shared proxy host.
const CPA_DIR = cfg.CPA_DIR ?? '/etc/fermi/cli-proxy-api'
const CPA_AUTH_FILES = { CPA_AUTH_CODEX: 'codex.json', CPA_AUTH_XAI: 'xai.json' }
const AGY_BIN = cfg.AGY_BIN ?? cfg.AGY_ACP_BIN ?? '/opt/fermi/antigravity/antigravity'
const agyHome = () => join(cfg.HOME ?? process.env.HOME ?? '/root', '.fermi-agy')
const agyTokenPath = () => join(agyHome(), 'antigravity-acp', 'antigravity-oauth-token')
const agyLegacyTokenPath = () => join(agyHome(), 'antigravity-acp', 'acp_token.json')
const inference = { claudeToken: null, cpaKey: null, cpaProc: null, renewed: null, seeded: {}, versions: {}, githubToken: null }

async function bootstrapInference() {
	const res = await startupCall('/box/inference-auth')
	if (!res.ok) throw new Error(`inference auth: ${res.error} missing=${res.missing ?? ''}`)
	inference.versions = { ...(res.versions ?? {}) }
	// Repo missions receive GITHUB_TOKEN; wire git so clone/push just work.
	if (res.secrets.GITHUB_TOKEN) {
		inference.githubToken = res.secrets.GITHUB_TOKEN
		const home = cfg.HOME ?? process.env.HOME ?? '/root'
		writeFileSync(join(home, '.git-credentials'), `https://x-access-token:${inference.githubToken}@github.com\n`, { mode: 0o600 })
		try {
			// Pass the SAME HOME the harness uses (harnessEnv), or the --global
			// config lands in a different .gitconfig than the harness's git reads
			// and commits fall back to root@hostname. Identity is also enforced via
			// GIT_* env vars in harnessEnv() as the authoritative override.
			for (const [key, value] of [
				['credential.helper', 'store'],
				['user.email', '326217896+fermi-neutrino@users.noreply.github.com'],
				['user.name', 'fermi-neutrino'],
			])
				execFileSync('git', ['config', '--global', key, value], { env: { ...process.env, HOME: home } })
		} catch (e) {
			log('git config failed:', String(e))
		}
	}
	if (ROUTE === 'claude') {
		inference.claudeToken = res.secrets.CLAUDE_CODE_OAUTH_TOKEN
		return
	}
	if (ROUTE === 'antigravity') {
		const tokenJson = res.secrets.AGY_ACP_TOKEN
		if (!tokenJson) throw new Error('inference auth: missing AGY_ACP_TOKEN')
		const acpDir = join(agyHome(), 'antigravity-acp')
		mkdirSync(acpDir, { recursive: true, mode: 0o700 })
		// Antigravity CLI 1.5+ reads `antigravity-oauth-token` ({token, auth_method});
		// legacy 1.3 tokens ({client_id, refresh_token}) go to `acp_token.json`.
		let parsed = null
		try { parsed = JSON.parse(tokenJson) } catch {}
		const target = parsed && 'client_id' in parsed && !('token' in parsed) ? agyLegacyTokenPath() : agyTokenPath()
		writeFileSync(target, tokenJson, { mode: 0o600 })
		writeFileSync(join(acpDir, 'settings.json'), JSON.stringify({ auth: { type: 'oauth-personal' } }) + '\n', { mode: 0o600 })
		inference.seeded.AGY_ACP_TOKEN = tokenJson
		return
	}
	mkdirSync(CPA_DIR, { recursive: true, mode: 0o700 })
	inference.cpaKey = res.secrets.CPA_API_KEY
	for (const [secretName, file] of Object.entries(CPA_AUTH_FILES)) {
		if (res.secrets[secretName]) {
			writeFileSync(join(CPA_DIR, file), res.secrets[secretName], { mode: 0o600 })
			inference.seeded[secretName] = res.secrets[secretName]
		}
	}
	writeFileSync(
		join(CPA_DIR, 'config.yaml'),
		[
			'host: "127.0.0.1"',
			'port: 8317',
			`auth-dir: "${CPA_DIR}"`,
			'api-keys:',
			`  - "${inference.cpaKey}"`,
		].join('\n'),
	)
	inference.cpaProc = spawn(cfg.CPA_BIN ?? '/opt/fermi/cliproxyapi', ['-config', join(CPA_DIR, 'config.yaml')], {
		stdio: ['ignore', 'ignore', 'inherit'],
	})
	await new Promise((r) => setTimeout(r, 3000))
}

/** The logins in the proxy's directory, by secret name. */
function readProxyLogins() {
	const logins = {}
	for (const [secretName, file] of Object.entries(CPA_AUTH_FILES)) {
		const path = join(CPA_DIR, file)
		if (existsSync(path)) logins[secretName] = readFileSync(path, 'utf8')
	}
	return logins
}

/** Push rotated OAuth bundles back to Fermi secrets (CAS-versioned) so the next
 *  box gets fresh credentials. Applies to CLIProxyAPI routes and antigravity. */
async function writebackInferenceAuth(retries = 0) {
	if (ROUTE === 'claude') return
	const secrets = {}
	if (ROUTE === 'antigravity') {
		const path = existsSync(agyTokenPath()) ? agyTokenPath() : agyLegacyTokenPath()
		if (existsSync(path)) {
			const current = readFileSync(path, 'utf8')
			if (current !== inference.seeded.AGY_ACP_TOKEN) secrets.AGY_ACP_TOKEN = current
		}
	} else {
		for (const [secretName, current] of Object.entries(inference.renewed ?? readProxyLogins())) {
			if (current !== inference.seeded[secretName]) secrets[secretName] = current
		}
	}
	for (const [name, value] of Object.entries(secrets)) {
		const version = inference.versions[name]
		const body = { secrets: { [name]: value }, ...(Number.isSafeInteger(version) ? { versions: { [name]: version } } : {}) }
		try {
			const res = await api('/box/inference-auth/update', body, retries)
			if (res?.ok) {
				inference.seeded[name] = value
				if (Number.isSafeInteger(res.versions?.[name])) inference.versions[name] = res.versions[name]
			} else {
				log(`auth writeback rejected for ${name}:`, res?.error ?? 'unknown')
				if (Number.isSafeInteger(res?.current_version)) inference.versions[name] = res.current_version
				// Once the proxy is stopped nothing newer follows, so only a version conflict
				// (the secret has changed since, maybe by this push) ends the retries.
				else if (inference.renewed) continue
				inference.seeded[name] = value
			}
		} catch (e) {
			log('auth writeback failed:', String(e))
		}
	}
}

/** End the on-box proxy, so that nothing on this box can renew the login any more. What the
 *  proxy renewed before that is still pushed, by the heartbeat and the end of the task too if
 *  need be: the login it replaced no longer works. Later changes of the files are not. */
async function stopProxy() {
	const proc = inference.cpaProc
	if (!proc) return
	if (proc.exitCode === null && proc.signalCode === null) {
		const ended = new Promise((r) => proc.once('exit', r))
		proc.kill('SIGTERM')
		const hard = setTimeout(() => proc.kill('SIGKILL'), 5000)
		await ended
		clearTimeout(hard)
	}
	inference.cpaProc = null
	inference.renewed = readProxyLogins()
	await writebackInferenceAuth()
}

/** Box RAM in MiB from /proc/meminfo (null off-Linux). */
function memTotalMb() {
	try {
		const m = readFileSync(join(PROC_DIR, 'meminfo'), 'utf8').match(/^MemTotal:\s+(\d+) kB/m)
		return m ? Math.floor(Number(m[1]) / 1024) : null
	} catch {
		return null
	}
}

/** One-line memory summary for restart events (`free -m` row). */
function memSummary() {
	try {
		const line = execSync('free -m', { stdio: 'pipe' }).toString().split('\n').find((l) => l.startsWith('Mem:'))
		return line ? line.replace(/\s+/g, ' ').trim() : 'free -m unavailable'
	} catch {
		return 'free -m unavailable'
	}
}

// Push guard (#169): refuses a push to main or master on GitHub, against accidents (a test
// suite's push that reaches the real repository), not against intent. A `git` first on PATH
// hands every command to the real git; only a push gets our hooks folder, for that one call,
// so tools that install or list hooks see the repository's own.
const GUARD_MARK = '.fermi-push-guard' // tells our folders (also another runner's) from others
const NO_TRACE = 'GIT_TRACE=0 GIT_TRACE2=0 GIT_TRACE2_EVENT=0 GIT_TRACE2_PERF=0' // our own git calls stay out of a caller's trace
const shQuote = (s) => `'${s.replaceAll("'", `'\\''`)}'`

// Both scripts: git, its hooks and its aliases must see the caller's environment. So they set no
// variable outside a subshell, and they are bash: dash drops names such as `x.y`. With -p, bash
// runs no BASH_ENV and hands exported functions on without importing them.
const guardWrapper = (dir, git) => `#!/bin/bash -p
# Written by box-runner.mjs: runs the real git, and a push with the hooks of the push guard. It sets no variable of its own.
# Prints how many arguments there are from \`push\` on; fails for any other command.
from_push() {
	while [ $# -gt 0 ]; do
		case $1 in
			-C | -c | --git-dir | --work-tree | --namespace | --config-env | --attr-source | --super-prefix | --shallow-file) shift $(($# > 1)) ;;
			-*) ;;
			push) echo $#; return 0 ;;
			*) return 1 ;;
		esac
		shift
	done
	return 1
}
case \${GIT_CONFIG_COUNT:-0} in *[!0-9]*) exec ${shQuote(git)} "$@" ;; esac # git itself reports it
from_push "$@" >/dev/null || exec ${shQuote(git)} "$@"
# The repository's own reference-transaction, asked with git's options before \`push\`; $1: what from_push printed.
own_hook() {
	${NO_TRACE} ${shQuote(git)} "\${@:2:$# - 1 - $1}" rev-parse --path-format=absolute --git-path hooks/reference-transaction </dev/null 2>/dev/null
}
# It runs for every ref of a push, so ours is there only if the repository has one.
if [ -x "$(own_hook "$(from_push "$@")" "$@")" ]; then
	export "GIT_CONFIG_VALUE_\${GIT_CONFIG_COUNT:-0}="${shQuote(join(dir, 'push-ref'))}
else
	export "GIT_CONFIG_VALUE_\${GIT_CONFIG_COUNT:-0}="${shQuote(join(dir, 'push'))}
fi
export "GIT_CONFIG_KEY_\${GIT_CONFIG_COUNT:-0}=core.hooksPath"
export GIT_CONFIG_COUNT=$((\${GIT_CONFIG_COUNT:-0} + 1))
exec ${shQuote(git)} "$@"
`

const guardHook = (dir) => `#!/bin/bash -p
# Written by box-runner.mjs: refuses a push to main or master on GitHub, then runs the repository's own hook.
# It sets no variable of its own outside a subshell.
check() ( # $1: the refs, $2: the URL
	PATH=$PATH:/usr/bin:/bin
	url=$(printf %s "$2" | tr '[:upper:]' '[:lower:]' | tr -d '[]')
	case $url in
		file://*) host= ;;
		*://*) host=\${url#*://}; host=\${host%%/*} ;;
		*:*) host=\${url%%:*} ;;
		*) host= ;;
	esac
	case $host in */*) host= ;; esac # a local path with a colon
	host=\${host##*@}
	host=\${host%%:*}
	case \${host%.} in github.com | www.github.com | ssh.github.com)
		case $1 in *' refs/heads/main '* | *' refs/heads/master '*)
			echo 'Push refused: this box must not push to main or master on GitHub. Push another branch and open a pull request.' >&2
			exit 1
		esac
	esac
)
if [ "\${0##*/}" = pre-push ]; then
	set -- "$(PATH=$PATH:/usr/bin:/bin; cat; echo x)" "$@" # the x keeps the last newline
	check "$1" "$3" || exit 1
else
	set -- '' "$@"
fi
# Without our setting (the last one), git names the repository's own hook, and that hook's own git calls run as usual.
drop() { # $1: the number of the last setting, $2: the name of its value
	[ -e "\${!2}/${GUARD_MARK}" ] || return 0
	unset "GIT_CONFIG_KEY_$1" "$2"
	if [ "$1" = 0 ]; then unset GIT_CONFIG_COUNT; else export GIT_CONFIG_COUNT="$1"; fi
}
[ "\${GIT_CONFIG_COUNT:-0}" = 0 ] || drop $((GIT_CONFIG_COUNT - 1)) "GIT_CONFIG_VALUE_$((GIT_CONFIG_COUNT - 1))"
set -- "$(${NO_TRACE} git rev-parse --git-path "hooks/\${0##*/}" </dev/null 2>/dev/null)" "$@"
# From here $1 is that hook, $2 the refs, and git's arguments follow.
if [ ! -x "$1" ] || [ -e "\${1%/*}/${GUARD_MARK}" ]; then exit 0; fi
export PATH=${shQuote(join(dir, 'bin'))}:"$PATH" # git put its own folder first; a push of this hook needs the guard too
[ "\${0##*/}" = pre-push ] || exec "$1" "\${@:3}"
printf %s "\${2%x}" 2>/dev/null | "$1" "\${@:3}"
`
let guardBin = null // the folder of our `git`; null: no guard

/** The git the wrapper starts: the first on PATH that is not a guard's own (also another runner's, or a link to one). */
function realGit() {
	for (const dir of (process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(':').filter((d) => d.startsWith('/'))) {
		const file = join(dir, 'git')
		try {
			const s = statSync(file)
			if (s.isFile() && s.mode & 0o111 && !existsSync(join(realpathSync(file), '..', GUARD_MARK))) return file
		} catch {} // not there: the next folder
	}
	throw new Error('no git on PATH')
}

async function installPushGuard() {
	const { HOME } = harnessEnv()
	const dir = join(HOME, '.fermi-git')
	try {
		rmSync(dir, { recursive: true, force: true })
		const git = realGit()
		if (!existsSync('/bin/bash')) throw new Error('no /bin/bash')
		for (const [folder, names, text] of [
			['push', ['pre-push'], guardHook(dir)],
			['push-ref', ['pre-push', 'reference-transaction'], guardHook(dir)],
			['bin', ['git'], guardWrapper(dir, git)],
		]) {
			mkdirSync(join(dir, folder), { recursive: true })
			writeFileSync(join(dir, folder, GUARD_MARK), '')
			for (const name of names) writeFileSync(join(dir, folder, name), text, { mode: 0o755 })
		}
		guardBin = join(dir, 'bin')
		// A login shell may reset PATH (/etc/profile on Debian). Only a system git gives way, not one a test put first.
		const line = `case $(command -v git) in /usr/* | /bin/* | /opt/*) export PATH=${shQuote(guardBin)}:"$PATH" ;; esac # box-runner.mjs: push guard`
		for (const name of ['.profile', '.bash_profile', '.bash_login']) {
			const file = join(HOME, name)
			const had = existsSync(file) ? readFileSync(file, 'utf8') : name === '.profile' ? '' : null
			if (had !== null && !had.includes(line)) writeFileSync(file, `${had && !had.endsWith('\n') ? '\n' : ''}${line}\n`, { flag: 'a' })
		}
	} catch (e) {
		const note = `push guard ${guardBin ? 'not in every login shell' : 'off'}: ${String(e.message ?? e).slice(0, 300)}`
		log(note)
		await api('/box/report', { note }).catch(() => {})
	}
}

/** PATH for a process that runs the repository's code. The runner's own git calls keep process.env.PATH. */
const guardedPath = () => (guardBin ? { PATH: `${guardBin}:${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}` } : {})

/** Model routing, mirroring the cpa-env pattern: proxy routes pin every
 *  model tier so subagents cannot silently fall back to a billed account. */
function harnessEnv() {
	const env = { ...process.env, ...guardedPath(), HOME: cfg.HOME ?? process.env.HOME ?? '/root' }
	// Heap guard (fermi-daemon#7): on 2026-10-06 the kernel OOM-killed `node`
	// mid-task on t3.small boxes, systemd restarted the runner, and the agent
	// idled until TTL. Capping V8's old space at ~75% of RAM turns that into an
	// in-process heap error the harness (and its tsc/jest children, which
	// inherit NODE_OPTIONS) can see and report, instead of a silent box reset.
	if (!/max-old-space-size/.test(env.NODE_OPTIONS ?? '')) {
		// Cap V8 old-space at <=40% RAM (max 2048 MiB) so build/test tools (pytest,
		// terraform, trivy) keep ample headroom and the kernel stops OOM-killing box-runner.
		const totalMb = memTotalMb()
		const mb = Number(cfg.HEAP_LIMIT_MB) || (totalMb ? Math.min(2048, Math.floor(totalMb * 0.4)) : 0)
		if (mb > 0) env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ''} --max-old-space-size=${mb}`.trim()
	}
	// The box is a disposable sandbox; this lets the harness accept
	// --dangerously-skip-permissions under the systemd unit.
	env.IS_SANDBOX = '1'
	// Headless box: kill telemetry, auto-update, and the session-title sidecar
	// call (the last one hard-fails on proxy models like gpt-5.6-sol/gpt-6-astra
	// with unrecognized_model and exits the whole harness 1).
	env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
	env.DISABLE_TELEMETRY = '1'
	env.DISABLE_AUTOUPDATER = '1'
	env.DISABLE_ERROR_REPORTING = '1'
	if (inference.githubToken) {
		env.GITHUB_TOKEN = inference.githubToken
		env.GH_TOKEN = inference.githubToken
		// Authoritative commit identity: GIT_* env vars override any gitconfig, so
		// commits are attributed to the fleet bot regardless of HOME/.gitconfig
		// state (otherwise git falls back to root@<ec2-hostname>).
		env.GIT_AUTHOR_NAME = 'fermi-neutrino'
		env.GIT_AUTHOR_EMAIL = '326217896+fermi-neutrino@users.noreply.github.com'
		env.GIT_COMMITTER_NAME = 'fermi-neutrino'
		env.GIT_COMMITTER_EMAIL = '326217896+fermi-neutrino@users.noreply.github.com'
	}
	if (ROUTE === 'claude') {
		if (inference.claudeToken) env.CLAUDE_CODE_OAUTH_TOKEN = inference.claudeToken
		if (missionEffort) delete env.CLAUDE_CODE_EFFORT_LEVEL // it overrides --effort
		// Model selection: per-mission `model` override > box CLAUDE_MODEL default >
		// Claude Code's own subscription default. Opus by default (workers get the
		// strong model); a mission can opt DOWN to sonnet for cheap high-fan-out.
		const claudeModel = missionModel ?? cfg.CLAUDE_MODEL
		if (claudeModel) {
			env.ANTHROPIC_MODEL = claudeModel
			env.ANTHROPIC_DEFAULT_OPUS_MODEL = claudeModel
			env.ANTHROPIC_DEFAULT_SONNET_MODEL = claudeModel
			env.CLAUDE_CODE_SUBAGENT_MODEL = claudeModel
		}
		return env
	}
	if (ROUTE === 'antigravity') {
		env.GEMINI_HOME = agyHome()
		env.AGY_ACP_FORCE_FILE_STORAGE = '1'
		env.AGY_CLI_DISABLE_AUTO_UPDATE = '1'
		if (!env.SSH_CONNECTION) env.SSH_CONNECTION = '127.0.0.1 0 127.0.0.1 0'
		if (process.platform === 'linux' && !env.SSL_CERT_FILE) {
			for (const ca of ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/cert.pem']) {
				if (existsSync(ca)) { env.SSL_CERT_FILE = ca; break }
			}
		}
		delete env.CLAUDE_CODE_OAUTH_TOKEN
		delete env.ANTHROPIC_API_KEY
		delete env.ANTHROPIC_AUTH_TOKEN
		delete env.ANTHROPIC_BASE_URL
		return env
	}
	if (grokBuild) {
		// No key for pay-per-token billing, and no variable that overrides the config.toml.
		for (const k of Object.keys(env)) if (/^(XAI|GROK|CLAUDE|ANTHROPIC)_/.test(k)) delete env[k]
		env.GROK_HOME = grokHome()
		// The access cannot be renewed here, so it is used to its end: by default the CLI runs
		// the helper again before every request in the last 300 s.
		env.GROK_AUTH_EARLY_INVALIDATION_SECS = '0'
		return env
	}
	const model = missionModel ?? (ROUTE === 'codex' ? (cfg.CODEX_MODEL ?? 'gpt-5.6-sol') : (cfg.GROK_MODEL ?? 'grok-4.6'))
	env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:8317'
	env.ANTHROPIC_AUTH_TOKEN = inference.cpaKey
	env.ANTHROPIC_MODEL = model
	env.ANTHROPIC_DEFAULT_HAIKU_MODEL = model
	env.ANTHROPIC_DEFAULT_SONNET_MODEL = model
	env.ANTHROPIC_DEFAULT_OPUS_MODEL = model
	env.CLAUDE_CODE_SUBAGENT_MODEL = model
	env.CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT = '1'
	delete env.CLAUDE_CODE_OAUTH_TOKEN
	delete env.ANTHROPIC_API_KEY
	return env
}

let child = null
let stopping = false
let missionModel = null // per-mission model override from the task payload
let missionEffort = null // per-mission effort level from the task payload
let effortReported = false // reruns apply the same level: one note is enough
let grokBuild = false // the task runs in the Grok Build CLI (payload `harness`), not in Claude Code
let policy = null // the OS sandbox the harness runs in (runPolicy), set per task
let turn = null // the running harness turn: { notify(text) → false if it cannot take a notice yet }

// The `effort` contract with the worker (fermi-mcp#104), declared on every poll.
const EFFORT_LEVELS = ['low', 'medium', 'high']
const EFFORT_ROUTES = ['claude', 'antigravity']

// The `harness` contract (#166), declared the same way. Absent means claude-code.
const HARNESSES = ['claude-code', 'grok-build']

/** Why this box must not run a payload with this `harness`, or null. */
function harnessRefusal(harness) {
	if (harness === undefined || harness === 'claude-code') return null
	if (!HARNESSES.includes(harness)) return `unknown harness ${JSON.stringify(harness)}: must be one of ${HARNESSES.join(', ')}`
	if (ROUTE !== 'grok') return `harness ${harness} is not supported on route ${ROUTE}`
	return null
}

/** Why this box must not run a payload with this `effort`, or null (absent = none). */
function effortRefusal(effort, harness) {
	if (effort === undefined) return null
	if (!EFFORT_LEVELS.includes(effort)) return `invalid effort ${JSON.stringify(effort)}: must be one of ${EFFORT_LEVELS.join(', ')}`
	if (!EFFORT_ROUTES.includes(ROUTE) && harness !== 'grok-build') return `effort is not supported on route ${ROUTE}`
	return null
}

async function reportEffort(level, how) {
	if (effortReported) return
	effortReported = true
	const note = `effort=${level}, set with ${how}`
	log(note)
	await api('/box/report', { note }).catch(() => {})
}

// The harness reaches Fermi MCP tools through the box-token-authenticated
// /box/mcp endpoint — no interactive OAuth, which a headless box cannot do.
function writeMcpConfig() {
	const path = join(WORKDIR, '.mcp.json')
	writeFileSync(
		path,
		JSON.stringify({
			mcpServers: {
				fermi: {
					type: 'http',
					url: `${FERMI_URL}/box/mcp`,
					headers: { Authorization: `Bearer ${TOKEN}` },
				},
			},
		}),
	)
	return path
}

const PROGRESS_MS = Number(cfg.PROGRESS_MS ?? 30_000) // cadence of progress notes
const STUCK_MS = Number(cfg.STUCK_MS ?? 180_000) // no harness output this long → flag stuck

// Runs the harness in stream-json mode, tails each event to (a) post periodic
// progress notes via /box/report so an orchestrator can watch a run, and
// (b) emit an explicit "possibly stuck" note when output stalls, so a hung
// agent is visible long before its TTL instead of a 60-min black box.
function acpErrorStatus(text) {
	if (/\b401\b|unauthenticated|invalid_grant|oauth|sign[- ]in required/i.test(text)) return 401
	if (/\b403\b|permission_denied/i.test(text)) return 403
	if (/\b429\b|resource_exhausted|quota|rate.?limit|too many requests/i.test(text)) return 429
	const m = text.match(/\b(50[0234])\b/)
	if (m) return Number(m[1])
	if (/unavailable|overloaded/i.test(text)) return 503
	return null
}

function acpErrorDetail(e) {
	const detail = [
		typeof e?.message === 'string' ? e.message : String(e),
		e?.data != null ? (typeof e.data === 'string' ? e.data : JSON.stringify(e.data)) : '',
	]
		.filter(Boolean)
		.join(': ')
	// The two RPC errors with which the Antigravity CLI (1.5.14) asks for a sign-in. Other errors can quote their words.
	const signIn = (e?.code === -32000 && e.message === 'Authentication required') || (e?.code === -32603 && /^No browser is available here\b/.test(e.message))
	if (ROUTE === 'antigravity' && signIn)
		return `API Error: 401 Antigravity OAuth sign-in required (AGY_ACP_TOKEN expired or invalid): ${detail}`
	return detail
}

/** The `thought_level` entry of an ACP `configOptions` list. */
function thoughtLevelOption(configOptions) {
	return Array.isArray(configOptions) ? configOptions.find((o) => o?.id === 'thought_level') : undefined
}

const ACP_ASYNC_IDLE_MS = Number(cfg.ACP_ASYNC_IDLE_MS ?? 180_000)
const ACP_ASYNC_SETTLE_MS = Number(cfg.ACP_ASYNC_SETTLE_MS ?? 3_000)

// Drives an ACP agent headlessly over stdio JSON-RPC 2.0, with the Fermi /box/mcp server.
// `spec` holds what differs between the CLIs:
//   name, bin, args   the command
//   methodId          the `authenticate` method; signInMs bounds it, signInFailed(e) words its error
//   signInNeeded      (output, prompted) → the result text if the CLI wants an interactive sign-in
//   asyncTool         titles of the tool calls that can outlive the turn
//   configure         ({ session, setOption }) sets or checks the session's options before the prompt
//   errorDetail, errorStatus          how an error is reported
//   scrub             takes secrets out of the stderr, which is then passed on by whole lines
function runAcp(prompt, spec) {
	return new Promise((resolvePromise) => {
		const env = harnessEnv()
		if (policy.sandboxed) mkdirSync((env.TMPDIR = join(env.HOME, '.tmp')), { recursive: true })
		const [cmd, argv] = policy.wrap(spec.bin, spec.args)
		child = spawn(cmd, argv, {
			cwd: WORKDIR,
			env,
			stdio: ['pipe', 'pipe', 'pipe'],
		})
		const proc = child
		proc.stdin.on('error', () => {})
		let err = ''
		let errLine = '' // with spec.scrub: the stderr after its last newline, not scrubbed yet
		let buf = ''
		let assistantText = ''
		let turns = 0
		let lastTool = 'starting'
		let lastActivity = Date.now()
		let stuckNoted = false
		let nextId = 0
		let settled = false
		let sawAsyncTool = false
		let lastAsyncIdx = 0
		let waitingAsync = false
		let asyncDoneTimer = null
		let asyncIdleTimer = null
		let asyncStopReason = 'end_turn'
		let sessionId = null
		let prompted = false
		let notice = null
		let resultAt = 0 // when the RESULT: line came, 0 if a tool call or thought came after it
		let recent = '\n' // the end of the text since then: enough to find a RESULT: line split over chunks
		let said = '' // all of the text since then
		const pending = new Map()

		const reporter = setInterval(() => {
			const idle = Math.round((Date.now() - lastActivity) / 1000)
			if (idle * 1000 >= STUCK_MS) {
				if (stuckNoted) return
				stuckNoted = true
				api('/box/report', {
					note: `⚠️ possibly stuck: no harness output for ${idle}s (turns=${turns}, last tool=${lastTool})`,
				}).catch(() => {})
			} else {
				api('/box/report', { note: `working: turns=${turns}, last tool=${lastTool}` }).catch(() => {})
			}
		}, PROGRESS_MS)

		const killProc = () => {
			try { proc.stdin.end() } catch {}
			if (proc.exitCode == null && !proc.killed) {
				try { proc.kill('SIGTERM') } catch {}
				setTimeout(() => {
					if (proc.exitCode == null) {
						try { proc.kill('SIGKILL') } catch {}
					}
				}, 2000).unref()
			}
		}

		// The last word of an unfinished line can be a part of a secret, which no scrub finds.
		const unfinishedErr = () => spec.scrub(errLine).replace(/(?<!\S)\S+$/, '[cut]') // the lookbehind keeps a long word from taking quadratic time

		const finish = (payload) => {
			if (settled) return
			settled = true
			if (spec.scrub) payload.err = spec.scrub(payload.err + unfinishedErr())
			clearInterval(reporter)
			if (asyncDoneTimer) clearTimeout(asyncDoneTimer)
			if (asyncIdleTimer) clearTimeout(asyncIdleTimer)
			for (const [, p] of pending) p.reject(new Error('acp closed'))
			pending.clear()
			killProc()
			if (child === proc) child = null
			resolvePromise(payload)
		}

		const finishSuccess = (stopReason, endedBy = 'harness-exit') => {
			const ok = stopReason === 'end_turn' || stopReason === 'stop_sequence'
			const resultEvent = {
				type: 'result',
				subtype: ok ? 'success' : 'error',
				is_error: !ok,
				api_error_status: null,
				result: assistantText.trim() || (ok ? '' : `${spec.name} stopped: ${stopReason}`),
				total_cost_usd: 0,
				stop_reason: stopReason,
			}
			if (!resultAt) noteResult(resultEvent) // an answer without a RESULT: line
			finish({ code: ok ? 0 : 1, resultEvent, err, endedBy })
		}

		const hasResultSinceAsync = () => /(?:^|\n)RESULT:\s*\S/.test(assistantText.slice(lastAsyncIdx))

		const nextStep = () => {
			resultAt = 0
			recent = '\n'
			said = ''
		}

		const armAsyncTimers = (immediateSettle = false) => {
			if (!waitingAsync || settled) return
			if (asyncIdleTimer) clearTimeout(asyncIdleTimer)
			asyncIdleTimer = setTimeout(() => finishSuccess(asyncStopReason, 'acp-idle-timer'), ACP_ASYNC_IDLE_MS)
			if (hasResultSinceAsync()) {
				if (asyncDoneTimer) clearTimeout(asyncDoneTimer)
				asyncDoneTimer = setTimeout(
					() => finishSuccess(asyncStopReason),
					immediateSettle ? Math.min(500, ACP_ASYNC_SETTLE_MS) : ACP_ASYNC_SETTLE_MS,
				)
			} else if (asyncDoneTimer) {
				clearTimeout(asyncDoneTimer)
				asyncDoneTimer = null
			}
		}

		const send = (obj) => {
			if (!settled && proc.stdin.writable) proc.stdin.write(JSON.stringify(obj) + '\n')
		}

		const rpc = (method, params) =>
			new Promise((resolve, reject) => {
				if (settled) return reject(new Error('acp closed'))
				const id = ++nextId
				pending.set(id, { resolve, reject })
				send({ jsonrpc: '2.0', id, method, params })
			})

		const checkSignIn = (text) => {
			const result = spec.signInNeeded(text, prompted)
			if (!result) return false
			finish({
				code: 1,
				resultEvent: {
					type: 'result',
					subtype: 'error',
					is_error: true,
					api_error_status: 401,
					result,
				},
				err,
			})
			return true
		}

		proc.stdout.on('data', (d) => {
			buf += d
			let nl
			// biome-ignore lint/suspicious/noAssignInExpressions: line splitter
			while ((nl = buf.indexOf('\n')) >= 0) {
				const raw = buf.slice(0, nl).trim()
				buf = buf.slice(nl + 1)
				if (!raw) continue
				// An ACP message can quote a sign-in address (tool output, model text): only plain text is a prompt.
				const line = raw.startsWith('{') ? '' : raw
				lastActivity = Date.now()
				stuckNoted = false
				if (checkSignIn(line)) return
				let msg
				try {
					msg = JSON.parse(raw)
				} catch {
					continue
				}
				// `null` is valid JSON: reading a field of it here would crash the runner.
				if (msg === null || typeof msg !== 'object') continue
				if (msg.id != null && !msg.method) {
					const wait = pending.get(msg.id)
					if (wait) {
						pending.delete(msg.id)
						if (msg.error) wait.reject(msg.error)
						else wait.resolve(msg.result)
					}
					continue
				}
				if (msg.id != null && msg.method) {
					if (msg.method === 'session/request_permission') {
						const opts = msg.params?.options ?? []
						const chosen =
							opts.find((o) => o.kind === 'allow_always') ??
							opts.find((o) => o.kind === 'allow_once') ??
							opts[0]
						send({
							jsonrpc: '2.0',
							id: msg.id,
							result: {
								outcome: chosen
									? { outcome: 'selected', optionId: chosen.optionId }
									: { outcome: 'cancelled' },
							},
						})
					} else {
						send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unsupported client method: ${msg.method}` } })
					}
					continue
				}
				if (msg.method === 'session/update') {
					const u = msg.params?.update ?? {}
					if (u.sessionUpdate === 'agent_message_chunk') {
						const chunk = typeof u.content?.text === 'string' ? u.content.text : (typeof u.text === 'string' ? u.text : '')
						if (chunk) assistantText += chunk
						said += chunk
						recent += chunk
						if (!resultAt && recent.includes('\nRESULT:')) resultAt = Date.now()
						if (resultAt) {
							answer = { type: 'result', subtype: 'success', is_error: false, result: said, total_cost_usd: 0 }
							worked = false
						} else if (chunk) worked = true
						recent = recent.slice(-7)
						if (waitingAsync) armAsyncTimers(false)
					} else if (u.sessionUpdate === 'tool_call') {
						turns++
						lastTool = u.title || u.toolCall?.title || u.kind || lastTool
						if (spec.asyncTool.test(String(lastTool))) {
							sawAsyncTool = true
							lastAsyncIdx = assistantText.length
						}
						nextStep()
						worked = true
						if (waitingAsync) armAsyncTimers(false)
					} else if (u.sessionUpdate === 'tool_call_update') {
						lastTool = u.title || u.toolCall?.title || lastTool
						if (waitingAsync) armAsyncTimers(false)
					} else if (u.sessionUpdate === 'agent_thought_chunk') {
						if (turns === 0) lastTool = 'thinking'
						nextStep()
						worked = true
						if (waitingAsync) armAsyncTimers(false)
					} else if (u.sessionUpdate === 'usage_update') {
						if (waitingAsync) armAsyncTimers(true)
					}
				}
			}
		})

		proc.stderr.on('data', (d) => {
			let text = d
			if (spec.scrub) {
				errLine += d
				const end = errLine.lastIndexOf('\n') + 1
				text = spec.scrub(errLine.slice(0, end))
				errLine = errLine.slice(end)
				if (errLine.length > MAX_ERR_BYTES) errLine = appendCapped('', spec.scrub(errLine), MAX_ERR_BYTES / 2) // half: not again for each chunk
			}
			err = appendCapped(err, text)
			process.stderr.write(text)
			checkSignIn(String(d))
		})
		if (spec.scrub) proc.stderr.on('end', () => process.stderr.write(unfinishedErr()))
		proc.on('error', (e) => finish({ code: 127, resultEvent: null, err: String(e) }))
		proc.on('close', (code) => {
			if (!settled) finish({ code: code ?? 1, resultEvent: null, err })
		})

		const failAcp = (e) => {
			if (settled) return
			const detail = (spec.errorDetail ?? acpErrorDetail)(e)
			finish({
				code: 1,
				resultEvent: {
					type: 'result',
					subtype: 'error',
					is_error: true,
					api_error_status: spec.errorStatus ? spec.errorStatus(e, detail) : acpErrorStatus(detail),
					result: detail,
				},
				err,
			})
		}

		const ask = async (text) => {
			prompted = true
			const promptRes = await rpc('session/prompt', {
				sessionId,
				prompt: [{ type: 'text', text }],
			}).catch((e) => {
				// An agent may answer session/cancel with an error on the cancelled prompt.
				if (!notice || text === notice) throw e
				return { stopReason: 'cancelled' }
			})
			const stopReason = promptRes?.stopReason ?? 'end_turn'
			const ok = stopReason === 'end_turn' || stopReason === 'stop_sequence'
			// Cancelled for the notice, unless the agent finished as the cancel was sent.
			if (notice && text !== notice && !(ok && resultAt)) return askNotice()
			// Antigravity 1.5+ runs invoke_subagent asynchronously: the initial
			// session/prompt returns end_turn while subagents are still running,
			// then auto-wakes the parent turn via session/update as they finish.
			// Stay alive until a RESULT: line arrives after the last subagent call.
			if (ok && sawAsyncTool && !hasResultSinceAsync()) {
				waitingAsync = true
				asyncStopReason = stopReason
				armAsyncTimers(false)
				return
			}
			finishSuccess(stopReason)
		}

		const askNotice = () => {
			waitingAsync = false
			clearTimeout(asyncDoneTimer)
			clearTimeout(asyncIdleTimer)
			sawAsyncTool = false
			lastAsyncIdx = 0
			assistantText = ''
			nextStep()
			return ask(notice)
		}

		// ACP takes one prompt at a time: cancel the turn, then prompt the same session.
		turn = {
			notify: (text) => {
				if (!prompted || settled || Date.now() - resultAt < RESULT_EXIT_MS) return false
				notice = text
				nextStep() // only a RESULT: line after the cancel says that the turn finished
				send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
				if (waitingAsync) askNotice().catch(failAcp) // no prompt is open that would answer
				return true
			},
		}

		;(async () => {
			try {
				await rpc('initialize', {
					protocolVersion: 1,
					clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
					clientInfo: { name: 'fermi-box-runner', version: '1.0.0' },
				})
				let signInTimer
				const signInLate = new Promise((_, reject) => {
					if (spec.signInMs) signInTimer = setTimeout(() => reject(new Error('no answer')), spec.signInMs)
				})
				await Promise.race([rpc('authenticate', { methodId: spec.methodId }), signInLate])
					.catch((e) => {
						throw spec.signInFailed ? spec.signInFailed(e) : e
					})
					.finally(() => clearTimeout(signInTimer))
				const sess = await rpc('session/new', {
					cwd: WORKDIR,
					mcpServers: [
						{
							type: 'http',
							name: 'fermi',
							url: `${FERMI_URL}/box/mcp`,
							headers: [{ name: 'Authorization', value: `Bearer ${TOKEN}` }],
						},
					],
				})
				sessionId = sess?.sessionId
				if (!sessionId) throw new Error('session/new returned no sessionId')
				await spec.configure({
					session: sess,
					setOption: (configId, value) => rpc('session/set_config_option', { sessionId, configId, value }),
				})
				await ask(prompt)
			} catch (e) {
				failAcp(e)
			}
		})()
	})
}

// The native Antigravity CLI (`antigravity acp`, v1.5.14+), with its native nested subagents.
function runAntigravityAcp(prompt) {
	return runAcp(prompt, {
		name: 'antigravity',
		bin: AGY_BIN,
		args: [
			'acp',
			'--gemini-dir',
			agyHome(),
			'--app-data-dir',
			'antigravity-acp',
			'--dangerously-skip-permissions',
		],
		methodId: 'oauth-personal',
		signInNeeded: (text) =>
			/https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth/.test(text)
				? 'API Error: 401 Antigravity OAuth sign-in required (AGY_ACP_TOKEN expired or invalid)'
				: null,
		asyncTool: /invoke_subagent|start_subagent|run_workflow/i,
		configure: async ({ session, setOption: set }) => {
			let configOptions = session.configOptions
			const setOption = async (configId, value) => {
				const res = await set(configId, value)
				configOptions = res?.configOptions ?? configOptions
				return res
			}
			await setOption('mode', 'auto').catch(() => {})
			const model = missionModel ?? cfg.ANTIGRAVITY_MODEL
			if (model) {
				await setOption('model', model).catch((e) => {
					if (missionEffort) throw new Error(`effort ${missionEffort} not applied: setting model ${model} failed: ${acpErrorDetail(e)}`)
					log('antigravity set model failed:', String(e?.message ?? e))
				})
			}
			// `agy acp` has no --effort flag. The level is a session option whose
			// values depend on the model, so it is matched against what the session
			// offers now. No prompt is sent unless the session confirms the level.
			if (missionEffort) {
				const fail = (why) => {
					throw new Error(`effort ${missionEffort} not applied: ${why}`)
				}
				const option = thoughtLevelOption(configOptions)
				if (!option) fail('the session does not offer thought_level')
				// ACP select options are flat or grouped, and carry their id in `value`.
				const offered = (option.options ?? []).flatMap((o) => o?.options ?? [o]).map((o) => ({ id: o?.value ?? o?.id, name: o?.name }))
				const matches = (s) => String(s ?? '').trim().toLowerCase() === missionEffort
				const level = offered.find((o) => matches(o.id)) ?? offered.find((o) => matches(o.name))
				if (level?.id == null) fail(`thought_level offers only: ${offered.map((o) => o.id).join(', ') || 'nothing'}`)
				const res = await setOption('thought_level', level.id).catch((e) => fail(`setting thought_level ${level.id} failed: ${acpErrorDetail(e)}`))
				const current = thoughtLevelOption(res?.configOptions)?.currentValue
				if (current !== level.id) fail(`the session reports thought_level ${current ?? 'unknown'} after setting ${level.id}`)
				await reportEffort(current, 'antigravity thought_level')
			}
		},
	})
}

// ---- Grok Build CLI (#166) ------------------------------------------------------
// The grok route's second harness, on request only. The runner installs this one version,
// checked by its hash, and runs no other.
const GROK_BUILD = {
	version: '1.0.116',
	cpu: 'linux-x64',
	url: 'https://x.ai/cli/grok-1.0.116-linux-x86_64',
	bytes: 217_900_104,
	sha256: '96b7d436d7405eb8b4da5ad5fd9f97c900b8d63175682aa41db119a5ec1c29c0',
}
const GROK_BUILD_MODEL = 'grok-4.7'
// Beside CPA_DIR: the unit lets the runner write there, and the agent's sandbox does not.
const GROK_BUILD_DIR = cfg.GROK_BUILD_DIR ?? resolve(CPA_DIR, '..', 'grok-build')
const GROK_DOWNLOAD_MS = 10 * 60_000
const GROK_SIGN_IN_MS = Number(cfg.GROK_SIGN_IN_MS ?? 60_000)
const grokBin = () => join(GROK_BUILD_DIR, `grok-${GROK_BUILD.version}`)
const grokHome = () => join(cfg.HOME ?? process.env.HOME ?? '/root', '.fermi-grok')

/** Put the pinned CLI in place, or throw the cause. An installed one is checked again. */
async function installGrokBuild() {
	const cpu = `${process.platform}-${process.arch}`
	if (cpu !== GROK_BUILD.cpu) throw new Error(`no binary for ${cpu}: version ${GROK_BUILD.version} is pinned for ${GROK_BUILD.cpu} only`)
	const bin = grokBin()
	if (existsSync(bin)) {
		const hash = createHash('sha256')
		for await (const chunk of createReadStream(bin)) hash.update(chunk)
		if (hash.digest('hex') === GROK_BUILD.sha256) return
		rmSync(bin)
	}
	const part = `${bin}.part`
	try {
		const hash = createHash('sha256')
		try {
			mkdirSync(GROK_BUILD_DIR, { recursive: true })
			const res = await fetch(GROK_BUILD.url, { signal: AbortSignal.timeout(GROK_DOWNLOAD_MS) })
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			let size = 0
			const check = async function* (chunks) {
				for await (const chunk of chunks) {
					size += chunk.length
					if (size > GROK_BUILD.bytes) throw new Error(`more than the expected ${GROK_BUILD.bytes} bytes`)
					hash.update(chunk)
					yield chunk
				}
			}
			await pipeline(res.body, check, createWriteStream(part, { fd: openSync(part, 'w', 0o600) }))
		} catch (e) {
			throw new Error(`download failed: ${e?.cause?.message ?? e?.message ?? e}`)
		}
		const sum = hash.digest('hex')
		if (sum !== GROK_BUILD.sha256) throw new Error(`wrong checksum: the download has sha256 ${sum}, version ${GROK_BUILD.version} has ${GROK_BUILD.sha256}`)
		chmodSync(part, 0o755)
		renameSync(part, bin)
	} finally {
		rmSync(part, { force: true })
	}
}

// The CLI's `auth_provider_command`: prints the access of the box's xAI login, never the
// refresh token. The CLI quotes its stderr in errors, so that has the reason only.
const grokAuthHelper = (loginFile) => `// Written by box-runner.mjs for the Grok Build CLI.
import { readFileSync } from 'node:fs'
const fail = (why) => {
	console.error(why)
	process.exit(1)
}
let login
try {
	login = JSON.parse(readFileSync(${JSON.stringify(loginFile)}, 'utf8'))
} catch {
	fail('this box has no readable xAI login')
}
const token = login?.access_token
if (typeof token !== 'string' || !token) fail('the xAI login of this box has no access token')
let ends = Date.parse(login.expired)
if (Number.isNaN(ends)) {
	try {
		ends = JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).exp * 1000
	} catch {}
}
if (!Number.isFinite(ends)) fail('the xAI login of this box does not say when its access ends')
const left = Math.floor((ends - Date.now()) / 1000)
if (left <= 0) fail('the xAI access of this box has ended')
console.log(JSON.stringify({ access_token: token, expires_in: left }))
`

/** A fresh private home for the CLI. By default it also loads the hooks, MCP servers and
 *  skills of Claude and Cursor from HOME; and it reads the rules files (AGENTS.md, CLAUDE.md)
 *  of a repository only if it trusts the folder. Returns the path of the auth helper. */
function writeGrokHome() {
	const home = grokHome()
	rmSync(home, { recursive: true, force: true })
	mkdirSync(home, { recursive: true, mode: 0o700 })
	const helper = join(home, 'auth-helper.mjs')
	writeFileSync(helper, grokAuthHelper(resolve(CPA_DIR, CPA_AUTH_FILES.CPA_AUTH_XAI)), { mode: 0o600 })
	const sh = (s) => `'${s.replaceAll("'", `'\\''`)}'` // the CLI runs the command with sh -c
	const cells = ['skills', 'rules', 'agents', 'mcps', 'hooks', 'sessions'].map((c) => `${c} = false`)
	writeFileSync(
		join(home, 'config.toml'),
		[
			'[cli]',
			'auto_update = false',
			'[features]',
			'telemetry = false',
			'[telemetry]',
			'trace_upload = false',
			'[compat.claude]',
			...cells,
			'[compat.cursor]',
			...cells,
			'[folder_trust]',
			'enabled = false',
			'[auth]',
			`auth_provider_command = ${JSON.stringify(`${sh(process.execPath)} ${sh(helper)}`)}`,
			'',
		].join('\n'),
		{ mode: 0o600 },
	)
	return helper
}

function grokErrorDetail(e) {
	return typeof e?.data?.message === 'string' ? e.data.message : acpErrorDetail(e)
}

function grokErrorStatus(e, detail) {
	const status = Number(e?.data?.http_status ?? detail.match(/\bstatus (\d{3})\b/)?.[1])
	return status || (/\b402\b|payment required/i.test(detail) ? 402 : acpErrorStatus(detail))
}

let grokReported = false // a rerun has the same version, model and effort: one note per task

function runGrokBuild(prompt) {
	const failed = (status, result) =>
		Promise.resolve({ code: 1, resultEvent: { type: 'result', subtype: 'error', is_error: true, api_error_status: status, result }, err: '' })
	const signInError = (why) => `xAI sign-in failed: ${why}`
	const env = harnessEnv()
	const helper = writeGrokHome()
	// Asked before the CLI is: when its helper fails, the CLI starts a browser sign-in.
	let access
	try {
		access = JSON.parse(execFileSync(process.execPath, [helper], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 })).access_token
	} catch (e) {
		return failed(401, signInError(String(e?.stderr ?? '').trim() || 'the auth helper failed'))
	}
	let version
	try {
		const [cmd, argv] = policy.wrap(grokBin(), ['--version'])
		version = String(execFileSync(cmd, argv, { cwd: WORKDIR, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 })).match(/\d+\.\d+\.\d+\S*/)?.[0]
	} catch (e) {
		return failed(null, `grok --version failed: ${String(e?.stderr ?? '').trim() || e?.message}`)
	}
	if (version !== GROK_BUILD.version) return failed(null, `grok --version says ${version ?? 'nothing'}, not ${GROK_BUILD.version}`)
	const scrub = (s) => s.replaceAll(access, '[token]').replace(/[\w.+-]{1,64}@[\w-]+(\.[\w-]+)+/g, '[email]')
	const model = missionModel ?? GROK_BUILD_MODEL
	return runAcp(prompt, {
		name: 'grok-build',
		bin: grokBin(),
		args: ['agent', '-m', model, ...(missionEffort ? ['--reasoning-effort', missionEffort] : []), '--always-approve', 'stdio'],
		methodId: 'grok.com',
		signInMs: GROK_SIGN_IN_MS,
		// The error can name the account, so only its status or code is reported.
		signInFailed: (e) =>
			Object.assign(new Error(signInError(e instanceof Error ? e.message : `the CLI answered with error ${e?.code ?? 'unknown'}`)), {
				data: { http_status: e?.data?.http_status ?? 401 },
			}),
		// After the start this text can be part of the agent's work.
		signInNeeded: (text, prompted) => (!prompted && /signing in with browser/i.test(text) ? signInError('the CLI did not accept the access of this box') : null),
		asyncTool: /spawn_subagent/i,
		errorDetail: (e) => scrub(e instanceof Error ? e.message : grokErrorDetail(e)),
		errorStatus: grokErrorStatus,
		scrub,
		configure: async ({ session }) => {
			const current = (id) => (Array.isArray(session.configOptions) ? session.configOptions : []).find((o) => o?.id === id)?.currentValue
			// The CLI takes another model than an unknown one asked for, without an error.
			if (current('model') !== model) throw new Error(`model ${model} not applied: the session reports model ${current('model') ?? 'unknown'}`)
			const effort = current('reasoning_effort')
			if (missionEffort && effort !== missionEffort) throw new Error(`effort ${missionEffort} not applied: the session reports reasoning_effort ${effort ?? 'unknown'}`)
			if (grokReported) return
			grokReported = true
			const note = `harness=grok-build version=${version} model=${model} effort=${effort ?? 'unknown'}`
			log(note)
			await api('/box/report', { note }).catch(() => {})
		},
	})
}

function runHarness(prompt, resumeSessionId = null) {
	if (ROUTE === 'antigravity') return runAntigravityAcp(prompt)
	if (grokBuild) return runGrokBuild(prompt)
	return new Promise((resolvePromise) => {
		const args = [
			'-p',
			'--dangerously-skip-permissions',
			'--output-format',
			'stream-json',
			'--verbose',
			'--mcp-config',
			join(WORKDIR, '.mcp.json'),
			'--strict-mcp-config',
		]
		if (resumeSessionId) args.push('--resume', resumeSessionId)
		if (missionEffort) args.push('--effort', missionEffort)
		const env = harnessEnv()
		// The default TMPDIR is outside the sandbox's write dirs.
		if (policy.sandboxed) mkdirSync((env.TMPDIR = join(env.HOME, '.tmp')), { recursive: true })
		const [cmd, argv] = policy.wrap(cfg.CLAUDE_BIN ?? 'claude', args)
		child = spawn(cmd, argv, {
			cwd: WORKDIR,
			env,
			stdio: ['pipe', 'pipe', 'pipe'],
		})
		const proc = child
		child.stdin.on('error', () => {})
		let err = ''
		let buf = ''
		let resultEvent = null
		let turns = 0
		let lastTool = 'starting'
		let lastActivity = Date.now()
		let stuckNoted = false
		let sessionSaved = false
		let resultAt = 0 // when the last successful result came, 0 if the turn worked on after it
		let notice = null // { text, sessionId } once this turn is stopped to give it a notice
		let finished = false

		child.stdout.on('data', (d) => {
			buf += d
			let nl
			// biome-ignore lint/suspicious/noAssignInExpressions: line splitter
			while ((nl = buf.indexOf('\n')) >= 0) {
				const line = buf.slice(0, nl).trim()
				buf = buf.slice(nl + 1)
				if (!line) continue
				lastActivity = Date.now()
				stuckNoted = false
				try {
					const ev = JSON.parse(line)
					if (!sessionSaved && ev.session_id) {
						sessionSaved = true
						saveSessionId(ev.session_id)
					}
					if (ev.type === 'assistant' || ev.type === 'user') turns++
					const tool = ev.message?.content?.find?.((c) => c.type === 'tool_use')?.name
					if (tool) lastTool = tool
					// A turn that works on after a result starts with `init`; other system events
					// are bookkeeping, e.g. of the background shells ended at the exit.
					if (ev.type === 'assistant' || ev.type === 'user' || ev.subtype === 'init') resultAt = 0
					// No work: an API error, which the CLI words as a `<synthetic>` message, and an `init`
					// before this process gave an answer. A resumed session with ended background shells
					// starts with `init`, an empty result and `init` again.
					if ((ev.type === 'assistant' && ev.message?.model !== '<synthetic>') || ev.type === 'user' || (ev.subtype === 'init' && resultEvent && resultEvent === answer))
						worked = true
					if (ev.type === 'result') {
						noteResult(ev)
						resultEvent = ev
						resultAt = classifyResult(ev).ok ? Date.now() : 0
					}
				} catch {}
			}
		})
		child.stderr.on('data', (d) => {
			err = appendCapped(err, d)
			process.stderr.write(d)
		})

		// Progress / stuck reporter — best-effort, never blocks the run.
		const reporter = setInterval(() => {
			const idle = Math.round((Date.now() - lastActivity) / 1000)
			if (idle * 1000 >= STUCK_MS) {
				if (stuckNoted) return // one stuck note per stall, not every tick
				stuckNoted = true
				api('/box/report', {
					note: `⚠️ possibly stuck: no harness output for ${idle}s (turns=${turns}, last tool=${lastTool})`,
				}).catch(() => {})
			} else {
				api('/box/report', { note: `working: turns=${turns}, last tool=${lastTool}` }).catch(() => {})
			}
		}, PROGRESS_MS)

		const finish = (payload) => {
			if (finished) return
			finished = true
			clearInterval(reporter)
			child = null
			// Stopped for the notice, unless the limit came first. A result that came after our
			// signal does not change that: the CLI then flushes the one of a turn still at work.
			resolvePromise(notice && turn === self ? runHarness(notice.text, notice.sessionId) : payload)
		}
		// `claude -p` reads its prompt until stdin closes and takes nothing after that:
		// stop the turn, then resume the same session with the notice as its prompt.
		const self = (turn = {
			notify: (text) => {
				const sessionId = sessionSaved ? readSavedSessionId() : null
				if (finished || !sessionId || Date.now() - resultAt < RESULT_EXIT_MS) return false
				notice = { text, sessionId }
				stopChild(proc, () => finish({ code: null, resultEvent, err }))
				return true
			},
		})
		child.on('error', (e) => finish({ code: 127, resultEvent: null, err: String(e) }))
		child.on('close', (code) => finish({ code, resultEvent, err }))
		child.stdin.write(prompt)
		child.stdin.end()
	})
}

// Lease any web sessions the mission named; write each storageState to a file
// the harness can pass to Playwright's browser.newContext({ storageState }).
async function leaseSessions(payload) {
	const leased = []
	for (const name of payload.sessions ?? []) {
		try {
			const res = await api('/box/session-lease', { name, lease_seconds: 7200 })
			if (!res.ok) {
				log(`session lease ${name} failed: ${res.error}`)
				continue
			}
			// Broker mode (#32): the box receives a handle, not cookies. Cookies
			// stay in the control plane; the box drives the session by RPC through
			// the ./fermi-browser helper written below.
			leased.push({ name, site: res.site, lease_id: res.lease_id, mode: res.mode ?? 'broker' })
		} catch (e) {
			log(`session lease ${name} error:`, String(e))
		}
	}
	if (leased.length) writeBrowserHelper()
	return leased
}

// A tiny CLI the agent shells out to for leased-session browsing. It never sees
// cookies: it POSTs an op to /box/browser-rpc and polls /box/browser-rpc/wait;
// the Mac executor runs the actual Playwright against the real session.
function writeBrowserHelper() {
	// Wrapped in an async IIFE: this file has NO extension, so node parses it as
	// CommonJS where top-level await is a SyntaxError (that bug made every call
	// fail silently and agents spin to TTL, 2026-09-08). Flags pass through as
	// strings; the executor coerces (--wait_ms 8000, --enter true).
	const helper = `#!/usr/bin/env node
// Usage: fermi-browser <session> <goto|click|fill|extract|screenshot> [--url U] [--selector S] [--value V] [--enter true] [--wait_ms N]
;(async () => {
  const [session, op, ...rest] = process.argv.slice(2)
  const flags = {}
  for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) flags[rest[i].slice(2)] = rest[++i]
  const URL = ${JSON.stringify(FERMI_URL)}, TOKEN = ${JSON.stringify(TOKEN)}
  const post = (p, b) => fetch(URL + p, { method: 'POST', headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.json())
  try {
    const sub = await post('/box/browser-rpc', { session, op, args: flags })
    if (!sub.ok) { console.error(JSON.stringify(sub)); process.exit(1) }
    const res = await post('/box/browser-rpc/wait', { op_id: sub.op_id, timeout_seconds: 120 })
    console.log(JSON.stringify(res))
    process.exit(res.ok ? 0 : 1)
  } catch (e) { console.error(JSON.stringify({ ok: false, error: String(e) })); process.exit(1) }
})()
`
	const file = join(WORKDIR, 'fermi-browser')
	writeFileSync(file, helper, { mode: 0o755 })
}

function buildPrompt(payload, followups, sessions = [], resumed = false) {
	const parts = [payload.prompt]
	if (resumed) {
		parts.push(
			`\nRESUME NOTICE: a previous attempt at this task on this machine was interrupted (the runner process restarted, most likely out of memory). The working directory ${WORKDIR} may already contain a clone, commits, stashes or uncommitted edits from that attempt. Before doing anything else, inspect it (\`git status\`, \`git log --oneline -10\`, \`git stash list\`, \`ls\`) and CONTINUE from where it left off rather than starting over. Keep memory-heavy steps (type-aware lint, full test suites, CDK synth) sequential, not parallel. Push work-in-progress to your branch at least every 15 minutes.`,
		)
	}
	if (sessions.length) {
		parts.push(
			`\nLeased logged-in web sessions. You do NOT have the cookies and cannot log in yourself — drive each session through the ./fermi-browser helper, which runs the browser on the trusted control plane:\n` +
				sessions.map((s) => `- ${s.name} → ${s.site}`).join('\n') +
				`\nExamples: ./fermi-browser <session> goto --url <url-on-that-site> ; ./fermi-browser <session> extract --url <url> --selector <css> ; ./fermi-browser <session> click --selector <css>. Each prints JSON {ok,status,result}. Navigation is restricted to the session's own site.`,
		)
	}
	if (payload.repo) parts.push(`\nRepository: ${payload.repo} (base branch: ${payload.branch ?? 'default'}). Clone it into the working directory, work on your own branch, and push a PR when done.`)
	// Its session starts above the clone, so the CLI has not loaded the clone's rules files.
	if (payload.repo && grokBuild) parts.push('After the clone, read the AGENTS.md and CLAUDE.md files at its root, if it has them, and follow them.')
	if (payload.skills?.length) parts.push(`\nLoad these Fermi skills before starting: ${payload.skills.join(', ')}.`)
	parts.push(`\nPROOF CONTRACT (JSON, checked MECHANICALLY — completion is refused if it fails; text claims count for nothing): ${payload.proof_contract}`)
	parts.push('\nSave any proof files (screenshots, logs, diffs) into the ./artifacts/ directory — they are uploaded automatically when you finish.')
	parts.push('\nEnd your final message with a line "RESULT: <one-sentence outcome>".')
	for (const f of followups) parts.push(`\nFOLLOW-UP FROM ORCHESTRATOR: ${f}`)
	return parts.join('\n')
}

/**
 * Pre-submit self-check of the structured proof contract (#36): same semantics
 * as the worker's checker at /box/complete, evaluated locally so an honest
 * agent gets one corrective rerun instead of a server-side refusal. Returns
 * null when the contract passes or is not checkable here.
 */
/**
 * Repo missions: generate artifacts/out.diff mechanically instead of trusting
 * the agent to remember. In the 100-agent run (2026-09-07) 4 of 6 failures
 * were green code that skipped this one step — the runner can just do it.
 * No-op if the agent already produced a non-empty out.diff.
 */
function ensureRepoDiffArtifact(payload) {
	if (!payload.repo) return
	const artifact = join(WORKDIR, 'artifacts', 'out.diff')
	try {
		if (existsSync(artifact) && statSync(artifact).size > 0) return
	} catch {}
	// The agent clones wherever it likes: WORKDIR itself or a child directory.
	let repoDir = existsSync(join(WORKDIR, '.git')) ? WORKDIR : null
	if (!repoDir && existsSync(WORKDIR)) {
		for (const d of readdirSync(WORKDIR)) {
			try {
				const p = join(WORKDIR, d)
				if (statSync(p).isDirectory() && existsSync(join(p, '.git'))) { repoDir = p; break }
			} catch {}
		}
	}
	if (!repoDir) return
	const base = payload.branch ?? 'main'
	try {
		const diff = execFileSync('git', ['diff', `origin/${base}...HEAD`, '--'], {
			cwd: repoDir,
			maxBuffer: 32 * 1024 * 1024,
			env: { ...harnessEnv(), PATH: process.env.PATH },
		})
		if (diff.length > 0) {
			mkdirSync(join(WORKDIR, 'artifacts'), { recursive: true })
			writeFileSync(artifact, diff)
			log(`auto-generated out.diff (${diff.length} bytes)`)
		}
	} catch (e) {
		log('auto out.diff failed:', String(e.message ?? e).slice(0, 120))
	}
}

// A branch/ref from the task payload, safe to hand to git as one argv element:
// no option injection (leading '-'), no range or ancestry syntax ('..', '~').
function validRef(ref) {
	return typeof ref === 'string' && /^[A-Za-z0-9._/-]+$/.test(ref) && !ref.startsWith('-') && !ref.includes('..') && !ref.includes('~')
}

// A `test` proof command runs without a shell: split on whitespace into argv,
// and only plain words are allowed, so no metacharacter can reach a shell.
function proofArgv(cmd) {
	if (typeof cmd !== 'string' || !/^[A-Za-z0-9_./:=@%+, -]*$/.test(cmd)) return null
	const argv = cmd.trim().split(/ +/).filter(Boolean)
	return argv.length ? argv : null
}

function localProofFailure(payload, timeout = 10 * 60_000) {
	let contract
	try {
		contract = JSON.parse(payload.proof_contract)
	} catch {
		return null // legacy free-text contract — server grandfathers it
	}
	if (contract?.kind === 'artifact') {
		const file = join(WORKDIR, 'artifacts', contract.name)
		if (!existsSync(file)) return `required artifact ./artifacts/${contract.name} is missing`
		const size = statSync(file).size
		if (size === 0) return `required artifact ./artifacts/${contract.name} is empty`
		if (contract.min_bytes && size < contract.min_bytes)
			return `artifact ./artifacts/${contract.name} is ${size} bytes; contract requires >= ${contract.min_bytes}`
	}
	if (contract?.kind === 'test') {
		const argv = proofArgv(contract.cmd)
		if (!argv) {
			log(`proof command ${JSON.stringify(contract.cmd)} is empty or not a plain argv; left to the server`)
			return null
		}
		try {
			execFileSync(argv[0], argv.slice(1), { cwd: WORKDIR, timeout, stdio: 'pipe', env: { ...process.env, ...guardedPath() } })
			if ((contract.expect_exit ?? 0) !== 0) return `'${contract.cmd}' exited 0, contract expects ${contract.expect_exit}`
		} catch (e) {
			if ((contract.expect_exit ?? 0) === 0)
				return `proof command '${contract.cmd}' failed: ${String(e.message ?? e).slice(0, 300)}`
		}
	}
	return null // http checked by the worker; dom replays via fleetctl
}

// Inline copy of lib/turn-outcome.mjs classifyResult without the reset-time
// parsing: box-runner.mjs must stay one self-contained file (fermi-mcp's
// runner-pin ships only this file to boxes). test/box-runner.test.mjs asserts
// the two agree on every result fixture.
function classifyResult(ev) {
	const text = typeof ev?.result === 'string' ? ev.result : ''
	const status = ev?.api_error_status ?? null
	const detail =
		text.replace(/\s+/g, ' ').trim().slice(0, 200) || [ev?.subtype, ev?.terminal_reason].filter(Boolean).join('/')
	if (ev?.is_error !== true && status == null) return { ok: true, kind: 'ok', detail }
	let kind = 'unknown_error'
	if (status === 401 || status === 403 || /authentication|unauthori[sz]ed|invalid api key|\/login|oauth token/i.test(text))
		kind = 'auth'
	else if (/spend(ing)? limit|credit balance|billing/i.test(text)) kind = 'spend_limit'
	else if (status === 429 || /rate.?limit|usage limit|limit reached|too many requests/i.test(text)) kind = 'rate_limit'
	else if (ev?.terminal_reason === 'blocking_limit' || /prompt is too long|context (window|length)|maximum context/i.test(text))
		kind = 'context_overflow'
	else if (status != null || /api error|overloaded|internal server error/i.test(text)) kind = 'api_error'
	return { ok: false, kind, detail }
}

// exit_reason for a failed run. Route errors match the worker's route-health
// regex `^harness api_error`: `harness api_error <status>` when the API gave a
// status, else `harness api_error <kind>` (spend_limit, rate_limit, auth,
// api_error). Other error results are `harness <kind>` (context_overflow,
// unknown_error); no error result is `harness exited <code>` with the stderr tail.
const ROUTE_ERROR_KINDS = new Set(['spend_limit', 'rate_limit', 'auth', 'api_error'])
// A limit error also names its kind and reset time. `saved` (what became of unpushed
// work) comes before the stderr tail, which is cut to keep the whole near 500 chars.
function limitWords(kind, status, text) {
	if (kind !== 'spend_limit' && kind !== 'rate_limit') return []
	const epoch = text.match(/limit reached\|(\d{10})\b/)
	const reset = epoch
		? new Date(Number(epoch[1]) * 1000).toISOString()
		: text.match(/\bresets?\s+(?:at\s+|on\s+)?((?=[^·|\n]{0,24}\d)[A-Za-z0-9:, +-]{1,40}(?:\([A-Za-z0-9_/+ -]{1,40}\))?)/i)?.[1].trim()
	return [...(status != null ? [`kind=${kind}`] : []), ...(reset ? [`resets ${reset}`] : [])]
}

function harnessFailureDetail(code, resultEvent, err, saved = '') {
	const outcome = resultEvent ? classifyResult(resultEvent) : null
	if (outcome && !outcome.ok) {
		const status = resultEvent.api_error_status
		const reason =
			status != null ? `api_error ${status}` : ROUTE_ERROR_KINDS.has(outcome.kind) ? `api_error ${outcome.kind}` : outcome.kind
		const head = [`harness ${reason}: ${outcome.detail || 'no result text'}`, ...limitWords(outcome.kind, status, String(resultEvent.result ?? '')), ...(saved ? [saved] : [])].join(' | ')
		const room = saved ? Math.max(0, Math.min(200, 487 - head.length)) : 200
		const tail = err && room ? ` | stderr: ${err.replace(/\s+/g, ' ').trim().slice(-room)}` : ''
		return `${head}${tail}`
	}
	if (saved) {
		const room = Math.max(80, 470 - saved.length)
		return `harness exited ${code}: ${err ? `${err.trim().slice(-room)} | ` : ''}${saved}`
	}
	return `harness exited ${code}${err ? `: ${err.slice(-500)}` : ''}`
}

function extractResult(resultEvent) {
	const text = resultEvent?.result ?? ''
	const line = String(text).match(/RESULT:\s*(.+)/)
	return (line ? line[1] : String(text)).slice(0, 2000)
}

// ---- The final report outlasts a gateway that is away (#163) --------------------
// The run's result, and the proof file a `done` needs, are sent until the gateway gives a
// definite answer: for REPORT_RETRY_MS, never past the time limit (timeLeftMs). Heartbeats
// go on meanwhile. Sending a report twice is safe: a task that is already completed keeps
// its result, and the gateway answers 409 `not_found_or_not_claimed`, a definite answer.
const REPORT_RETRY_MS = Number(cfg.REPORT_RETRY_MS ?? 5 * 60_000)
const REPORT_PAUSE_MS = Number(cfg.REPORT_PAUSE_MS ?? 1000) // the first pause; each one doubles
const REPORT_MAX_PAUSE_MS = 30_000
let retryUntil = null // one outage has one deadline, also if it spans the proof file and the report

/** Repeat `send(signal)` until it gets a definite answer: JSON below 500, or the 400 and 401
 *  the gateway sends as plain text. → that answer, null when the time is up. At least one
 *  attempt is made; `reserveMs` before the time limit are left alone. */
async function sendUntilAnswered(what, send, { attemptMs = API_TIMEOUT_MS, reserveMs = 0 } = {}) {
	retryUntil ??= Date.now() + REPORT_RETRY_MS
	const left = () => Math.min(retryUntil - Date.now(), (timeLeftMs() ?? Infinity) - reserveMs)
	const lastMs = 2 * REPORT_PAUSE_MS // the last pause ends this long before the deadline
	let minMs = REASON_TIMEOUT_MS // the first attempt gets this long even if the time is up
	for (let pause = REPORT_PAUSE_MS; ; pause = Math.min(pause * 2, REPORT_MAX_PAUSE_MS)) {
		let why
		try {
			const res = await send(AbortSignal.timeout(Math.floor(Math.max(minMs, Math.min(attemptMs, left())))))
			const text = await res.text()
			why = `http ${res.status}`
			const plain = res.status === 400 || res.status === 401
			const answer = plain ? { ok: false, error: why } : res.status < 500 ? JSON.parse(text) : null
			if (answer !== null && typeof answer === 'object') {
				log(`${what}: ${why}${answer.error ? ` ${answer.error}` : ''}`)
				retryUntil = null
				return answer
			}
		} catch (e) {
			why = [why, String(e?.name ?? e), e?.cause?.code].filter(Boolean).join(' ')
		}
		const rem = left() - lastMs
		if (rem <= 0) {
			log(`${what} failed: ${why}; out of time`)
			return null
		}
		const wait = Math.min(pause, rem)
		log(`${what} failed: ${why}; again in ${Math.round(wait)}ms`)
		await new Promise((r) => setTimeout(r, wait))
		minMs = 1
	}
}

/** Report the task's result. → the gateway's answer, null if none came. */
function reportResult(body) {
	const request = { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }
	return sendUntilAnswered('complete', (signal) => fetch(`${FERMI_URL}/box/complete`, { ...request, signal }))
}

/** Upload one file of WORKDIR/artifacts/ (10MB cap), or `body` under its name. → true if
 *  the gateway took it. `retry`: repeat it like the final report, → null if no answer came. */
async function uploadArtifact(name, until = Infinity, body = null, retry = false) {
	const path = join(WORKDIR, 'artifacts', name)
	try {
		const st = body ? { size: body.length } : statSync(path)
		if ((!body && !st.isFile()) || st.size === 0 || st.size > UPLOAD_MAX_BYTES) return false
		const request = {
			method: 'POST',
			headers: {
				authorization: `Bearer ${TOKEN}`,
				'x-artifact-name': name,
				'content-length': String(st.size),
			},
			body: body ?? readFileSync(path),
		}
		if (retry) {
			const answer = await sendUntilAnswered(`artifact ${name}`, (signal) => fetch(`${FERMI_URL}/box/artifact`, { ...request, signal }), { attemptMs: 2 * API_TIMEOUT_MS, reserveMs: LIMIT_RESERVE_MS })
			return answer && answer.ok === true
		}
		const res = await fetch(`${FERMI_URL}/box/artifact`, {
			...request,
			...(until !== Infinity && { signal: AbortSignal.timeout(Math.max(1, Math.floor(until - Date.now()))) }),
		})
		log(`artifact ${name}: ${res.status}`)
		return res.ok
	} catch (e) {
		log(`artifact ${name} failed:`, String(e))
		return false
	}
}

const sentPatches = new Set() // names saveUnpushedWork tried to upload: one attempt each

const MAX_UPLOADS = 50 // files of one uploadArtifacts pass
const RUNNER_FILES = ['out.diff', 'harness-stderr.txt', 'harness-result.json']

/** The file name an `artifact` proof contract asks for, else null. */
function proofFileName(payload) {
	try {
		const contract = JSON.parse(payload.proof_contract)
		return contract?.kind === 'artifact' ? contract.name : null
	} catch {
		return null // legacy free-text contract
	}
}

/** Ship what the agent left in WORKDIR/artifacts/ up to R2, at most MAX_UPLOADS files:
 *  `proofFile` first, then the runner's own files, then the rest by name (#157). A `done`
 *  needs its proof file: with `retryProof` it is repeated while the gateway is away (#163). */
async function uploadArtifacts(proofFile, until = Infinity, retryProof = false) {
	const dir = join(WORKDIR, 'artifacts')
	if (!existsSync(dir)) return
	let names
	try {
		names = readdirSync(dir, { withFileTypes: true }).filter((e) => !e.isDirectory() && !sentPatches.has(e.name)).map((e) => e.name).sort()
	} catch (e) {
		// `artifacts` can be a file or unreadable. Throwing here ended the runner before
		// /box/complete, so systemd restarted it and the whole task ran again.
		log('artifacts not readable:', String(e?.code ?? e))
		return
	}
	const first = [proofFile, ...RUNNER_FILES].filter((name) => names.includes(name))
	names = [...new Set([...first, ...names])]
	const leftOut = names.length - MAX_UPLOADS
	let noted
	if (leftOut > 0) {
		const note = `artifacts: ${leftOut} file(s) left out, over the limit of ${MAX_UPLOADS}`
		log(note)
		// Sent next to the uploads: a gateway slow to take it does not hold them up.
		noted = api('/box/report', { note }, 0, REASON_TIMEOUT_MS).catch(() => {})
	}
	for (const name of names.slice(0, MAX_UPLOADS)) {
		if (Date.now() >= until) {
			log('artifacts: out of time, the rest is not uploaded')
			break
		}
		if ((await uploadArtifact(name, until, null, retryProof && name === proofFile)) === null) {
			log('artifacts: the gateway is away, the rest is not uploaded')
			break
		}
	}
	await noted
}

// ---- Unpushed work of a failed run (#152) --------------------------------------
// Before a failed run is reported, the commits no remote has and the uncommitted and
// new files are written to ./artifacts as `git am` patches. No model call, no push.
// Bounds: SAVE_WORK_MS to build the patches and SAVE_UPLOAD_MS to upload them, less when
// the box's power-off is near. Any failure here ends as words in the result.
const SAVE_WORK_MS = 20_000
const SAVE_UPLOAD_MS = 15_000
const LIMIT_LEAD_MS = Number(cfg.LIMIT_LEAD_MS ?? 90_000) // stop the harness this long before the time limit (timeLeftMs)
const LIMIT_RESERVE_MS = LIMIT_LEAD_MS / 2 // of that, kept for /box/complete
// The agent gets a notice this long before that stop, less for an agent with a short limit (#151).
const TTL_MS = Number(cfg.TTL_SECONDS) * 1000 || 0
const LIMIT_NOTICE_MS = Math.min(Number(cfg.LIMIT_NOTICE_MS ?? 8 * 60_000), TTL_MS / 4)
const UPLOAD_MAX_BYTES = 10 * 1024 * 1024
const GIT_MAX_BYTES = 64 * 1024 * 1024 // of one git command's output
const PATCH_NAME = 'unpushed-work'
const MAX_PATCHES = 5
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

// Credential files by path: never in a patch, committed or not. .mcp.json and
// fermi-browser are the runner's own and hold the box token.
const CREDENTIAL_FILE =
	/(^|\/)(\.env(\.(?!(example|sample|template|dist)$)[^/]*)?|\.envrc|\.netrc|_netrc|\.git-credentials|\.npmrc|\.yarnrc\.yml|\.pypirc|\.pgpass|\.htpasswd|\.mcp\.json|fermi-browser|\.fermi-[^/]*|id_(rsa|dsa|ecdsa|ed25519)[^/]*|\.?credentials(\.(json|toml|ya?ml|ini))?|(client_secret|service[-_]?account)[^/]*\.json|(auth|acp_token|secrets?)\.json|antigravity-oauth-token|[^/]*\.(pem|key|p12|pfx|jks|keystore|ppk|tfstate|tfvars)|[^/]*\.tfstate\.backup)$|(^|\/)(\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.claude\/\.credentials)(\/|$)/i
// The same shapes as scripts/scan-secrets.mjs, plus a password in a git URL.
const SECRET_SHAPE =
	/sk-ant-[A-Za-z0-9_-]{8,}|\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}|-----(?:BEGIN|END) [A-Z ]*PRIVATE KEY-----|\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|\bBearer\s+[A-Za-z0-9._~+/-]{20,}|:\/\/(?:x-access-token|oauth2|git):[^\s/@]{8,}@/

let agentLimit = null // when the agent's time limit ends (epoch ms), null if unknown
let noticed = false // the agent was told that its time is nearly up
let answer = null // the last successful, non-empty result event of the run, from any of its turns
let worked = true // there is no answer yet, or the agent worked on after it

// After a successful result the harness gets this long to exit before the notice. One that
// is still there then waits, e.g. for a background build, and will work again.
const RESULT_EXIT_MS = 10_000

function noteResult(ev) {
	if (!classifyResult(ev).ok || !String(ev.result ?? '').trim()) return
	answer = ev
	worked = false
}

/** The outcome of a run. Once the agent got the notice, the order of its events decides, not
 *  how its process ended: an answer with no work after it stands. `unfinished`: the notice
 *  turn did not end normally, so its unpushed work is saved whatever the status. */
function settleRun(r) {
	const code = r.timeLimit ? r.code || 1 : r.code // stopped by us, whatever its exit code
	if (!noticed) return { ...r, code }
	const failed = code !== 0 || (r.resultEvent && !classifyResult(r.resultEvent).ok)
	const unfinished = failed || worked || !r.resultEvent
	if (failed && worked) return { ...r, code: code || 1, unfinished }
	return { ...r, code: 0, resultEvent: answer ?? r.resultEvent, unfinished }
}

/** The gateway's clean-up job ends the agent and its box at its first run after the agent's
 *  created_at + TTL_SECONDS, minutes before the scheduled power-off. The gateway creates the
 *  task just before the agent, so counting from the task ends a moment early, never late. */
const agentLimitOf = (task) => (TTL_MS > 0 && Number.isFinite(task.created_at) ? task.created_at + TTL_MS : null)
const agentTimeLeftMs = () => (agentLimit === null ? null : agentLimit - Date.now())

/** Remaining ms until the agent's time limit or a scheduled power-off, whichever is first;
 *  null if neither is known. */
function timeLeftMs() {
	const known = [agentTimeLeftMs(), pendingShutdownRemainingMs()].filter((ms) => ms !== null)
	return known.length ? Math.min(...known) : null
}

const limitNotice = (left) =>
	`TIME LIMIT NOTICE: your time is nearly up, you will be stopped in about ${Math.max(1, Math.floor((left - LIMIT_LEAD_MS) / 60_000))} minute(s). If you were in the middle of a turn, it was stopped to tell you this, and commands it was running may have ended. Start no new work. Now: 1) commit and push the work in progress to your branch, 2) write the required result file (see the proof contract) with what is done and what is still open, 3) finish, and end your final message with a line "RESULT: <one-sentence outcome>".`

/** An Error whose message is safe to report: fixed words, no command output. */
const saveError = (why) => Object.assign(new Error(why), { safe: true })
const saveReason = (e) => (e?.safe ? e.message : e?.code === 'ENOSPC' ? 'disk full' : 'unexpected error')
const utf8 = (latin1) => Buffer.from(latin1, 'latin1').toString('utf8')

/** Pathspecs that leave out `paths` (latin1, one char per byte). A path that is not UTF-8
 *  cannot be an argument of a process Node starts: it goes to git's stdin, one per line. */
function excluding(paths) {
	const args = []
	let input = ''
	for (const p of paths) {
		const text = utf8(p)
		if (Buffer.from(text, 'utf8').toString('latin1') === p) args.push(`:(exclude,top,literal)${text}`)
		else if (/[\r\n]/.test(p)) throw saveError('files could not be left out')
		else input += `:(exclude,top,literal)${p}\n`
	}
	return { args, input }
}

/** Run git in `dir`, in the harness's OS sandbox: the agent controls that repository's
 *  config, and filters set there would otherwise run outside it. Output is latin1, so
 *  one char is one byte. stderr goes to `warn` only, never into a result or a log: it can
 *  quote a remote URL with a token. */
function saveGit(dir, deadline, args, { input = '', env = {}, capMs = Infinity, okCodes = [0], warn = () => {} } = {}) {
	return new Promise((resolvePromise, reject) => {
		const ms = Math.min(deadline - Date.now(), capMs)
		if (ms <= 0) return reject(saveError('out of time'))
		const base = harnessEnv()
		const [cmd, argv] = policy.wrap('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false', '-c', 'commit.gpgSign=false', '-C', dir, ...args])
		const proc = execFile(
			cmd,
			argv,
			{
				cwd: WORKDIR,
				encoding: 'latin1',
				maxBuffer: GIT_MAX_BYTES,
				env: {
					GIT_AUTHOR_NAME: 'fermi-box-runner',
					GIT_AUTHOR_EMAIL: 'box-runner@example.invalid',
					GIT_COMMITTER_NAME: 'fermi-box-runner',
					GIT_COMMITTER_EMAIL: 'box-runner@example.invalid',
					GIT_SSH_COMMAND: 'ssh -oBatchMode=yes',
					...base,
					PATH: process.env.PATH,
					GIT_TERMINAL_PROMPT: '0',
					...env,
				},
			},
			(e, stdout, stderr) => {
				clearTimeout(timer)
				warn(stderr)
				if (!e || okCodes.includes(e.code)) return resolvePromise(stdout)
				reject(Object.assign(saveError(e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'too large' : `git ${args[0]} failed`), { code: e.code }))
			},
		)
		// Not execFile's own timeout: that waits for every process that holds the pipes.
		const timer = setTimeout(() => {
			proc.kill('SIGKILL')
			reject(saveError('out of time'))
		}, ms)
		proc.stdin.on('error', () => {})
		proc.stdin.end(input, 'latin1')
	})
}

/** The clones in WORKDIR: itself, or its direct children (linked worktrees too). A symlink
 *  to a clone outside WORKDIR is not followed. */
function findRepos() {
	const has = (p) => existsSync(join(p, '.git'))
	if (has(WORKDIR)) return [WORKDIR]
	try {
		const root = join(realpathSync(WORKDIR), '/')
		return readdirSync(WORKDIR).map((d) => join(WORKDIR, d)).filter((p) => has(p) && realpathSync(p).startsWith(root))
	} catch {
		return []
	}
}

/** Secrets this box knows by value: its own, and those in the repository's remote URLs. */
function knownSecrets(gitConfig) {
	const found = [TOKEN, inference.claudeToken, inference.githubToken, inference.cpaKey]
	for (const [k, v] of Object.entries(cfg)) if (/TOKEN|SECRET|PASSWORD|KEY/i.test(k)) found.push(v)
	const leaves = (v) => (v && typeof v === 'object' ? Object.values(v).forEach(leaves) : typeof v === 'string' && v.length >= 20 && found.push(v))
	for (const v of Object.values(inference.seeded)) {
		try {
			leaves(JSON.parse(v))
		} catch {
			found.push(v)
		}
	}
	for (const m of gitConfig.matchAll(/:\/\/([^\s/@]+)@/g)) found.push(m[1].split(':').at(-1))
	for (const m of gitConfig.matchAll(/authorization:\s*\w+\s+(\S+)/gi)) found.push(m[1])
	const decoded = found.map((s) => {
		try {
			return decodeURIComponent(s)
		} catch {
			return s
		}
	})
	// Line by line: in a patch, each line of a key has a prefix.
	const lines = [...found, ...decoded].flatMap((s) => (typeof s === 'string' ? s.split(/\s*\n\s*/) : []))
	return [...new Set(lines)].filter((s) => s.length >= 8 && s !== 'x-access-token')
}

function unquotePath(p) {
	if (!p.startsWith('"')) return p
	const esc = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' }
	return p.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, c) => (c.length === 3 ? String.fromCharCode(parseInt(c, 8)) : (esc[c] ?? c)))
}

/** Split a format-patch text into its mail headers and one section per changed file. The
 *  words git adds after a hunk's `@@` go: they can be a cut-off piece of a secret. */
function patchSections(patch) {
	const sections = []
	let mail = ''
	let cur = null
	const lines = patch.split('\n')
	for (const [i, line] of lines.entries()) {
		if (line.startsWith('diff --git ')) {
			// Renames are off, so the line is `a/P b/P` with the same P (or both quoted).
			const names = line.slice(11)
			cur = { path: unquotePath(names.slice(0, (names.length - 1) / 2)).slice(2), size: 0, lines: [], blobs: [], binary: false }
			sections.push(cur)
		} else if (/^From [0-9a-f]{40} Mon Sep 17 00:00:00 2001$/.test(line)) cur = null
		if (!cur) {
			mail += `${line}\n`
			continue
		}
		if (line.startsWith('@@ ')) lines[i] = line.replace(/^(@@ [-+,\d ]+ @@)[^]*/, '$1')
		else if (line.startsWith('index ')) cur.blobs = line.match(/[0-9a-f]{40}/g) ?? []
		else if (line === 'GIT binary patch') cur.binary = true
		cur.size += lines[i].length + 1
		// Binary data is scanned as the blobs it stands for.
		if (!cur.binary) cur.lines.push(lines[i])
	}
	return { text: lines.join('\n'), mail, sections }
}

/** One repository's clone, seen through `git` calls that share a deadline. */
async function openRepo(dir, deadline) {
	const git = (args, opts) => saveGit(dir, deadline, args, opts)
	const config = await git(['config', '--get-regexp', '^(remote|url|http)\\.'], { okCodes: [0, 1] })
	const secrets = knownSecrets(config).map((s) => Buffer.from(s, 'utf8').toString('latin1'))
	const head = (await git(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { okCodes: [0, 1] })).trim() || null
	const remote = (await git(['for-each-ref', '--format=%(objectname)', 'refs/remotes'])).split('\n').filter(Boolean)
	return { dir, git, secrets, head, remote, asked: false }
}

/** The commits of `tip` that neither a remote nor `covered` has, newest first. */
const missingCommits = async (repo, tip, covered = []) =>
	(await repo.git(['rev-list', '--topo-order', '--ignore-missing', '--stdin'], { input: [tip, ...[...repo.remote, ...covered].map((s) => `^${s}`), ''].join('\n') })).split('\n').filter(Boolean)

/** As missingCommits, but asks the remote once before it says something is unpushed: a push
 *  to a URL, or from a single-branch clone, leaves no remote-tracking ref. */
async function unpushedCommits(repo, tip, covered) {
	const list = await missingCommits(repo, tip, covered)
	if (!list.length || repo.asked) return list
	repo.asked = true
	const refs = await repo.git(['ls-remote', '--heads', 'origin'], { capMs: 5000 }).catch(() => '')
	repo.remote.push(...[...refs.matchAll(/^([0-9a-f]{40})\t/gm)].map((m) => m[1]))
	return missingCommits(repo, tip, covered)
}

/** The remote commit the patch of `tip` starts from (null: none, an empty repository),
 *  and whether its commits can go in one by one (no merge, no message git am misreads). */
async function patchBase(repo, tip, commits) {
	if (!commits.length) return { base: tip, linear: true }
	const input = [tip, ...repo.remote.map((s) => `^${s}`), ''].join('\n')
	const parents = (await repo.git(['rev-list', '--boundary', '--parents', '--ignore-missing', '--stdin'], { input })).split('\n').filter(Boolean)
	const boundary = parents.filter((l) => l[0] === '-').map((l) => l.slice(1, 41))
	const merges = parents.some((l) => l[0] !== '-' && l.split(' ').length > 2)
	if (!merges) {
		const messages = (await repo.git(['log', '-z', '--format=%B', '--ignore-missing', '--stdin'], { input })).split('\0').slice(0, commits.length)
		return { base: boundary[0] ?? null, linear: messages.every((m) => m.trim() && !/^(diff -|Index: |---|From )/m.test(m)) }
	}
	// Several remote commits were merged: start from the one that leaves the fewest changed files.
	let best = { base: null, files: Infinity }
	for (const base of boundary.slice(0, 4)) {
		const files = (await repo.git(['diff', '--name-only', '--no-renames', base, tip])).split('\n').length
		if (files < best.files) best = { base, files }
	}
	return { base: best.base, linear: false }
}

/** The files `range` changes: path → { largest, total } size of their old and new versions.
 *  Paths stay latin1 here and below, so that no byte of a name is lost. */
async function changedFiles(repo, range) {
	const raw = await repo.git(['log', '--format=', '--raw', '-z', '--no-abbrev', '--no-renames', ...range, '--'])
	const changes = [...raw.matchAll(/:\d{6} \d{6} ([0-9a-f]{40}) ([0-9a-f]{40}) [A-Z]\0([^\0]+)/g)]
	const sizes = (await repo.git(['cat-file', '--batch-check=%(objectsize)'], { input: changes.map((m) => `${m[1]}\n${m[2]}\n`).join('') })).split('\n')
	const files = new Map()
	changes.forEach((m, i) => {
		const two = [sizes[2 * i], sizes[2 * i + 1]].map((n) => Number(n) || 0) // no number: no such version
		const f = files.get(m[3]) ?? { largest: 0, total: 0 }
		files.set(m[3], { largest: Math.max(f.largest, ...two), total: f.total + two[0] + two[1] })
	})
	return files
}

/** Add the contents of the binary files (old and new: the patch holds both) to their sections. */
async function readBinaries(repo, sections) {
	const wanted = sections.filter((s) => s.binary).flatMap((s) => s.blobs.filter((b) => !/^0+$/.test(b)).map((blob) => ({ s, blob })))
	if (!wanted.length) return
	const out = await repo.git(['cat-file', '--batch'], { input: wanted.map((w) => `${w.blob}\n`).join('') })
	let at = 0
	for (const { s } of wanted) {
		const nl = out.indexOf('\n', at)
		const size = Number(out.slice(at, nl).split(' ')[2])
		if (!Number.isInteger(size)) throw saveError('git cat-file failed')
		s.lines.push(out.slice(nl + 1, nl + 1 + size))
		at = nl + size + 2
	}
}

const hasSecret = (repo, s) => SECRET_SHAPE.test(s) || repo.secrets.some((x) => s.includes(x))

/** The last check, on the finished text: throws if a credential file or a secret is in it. */
async function checkPatch(repo, text) {
	const { mail, sections } = patchSections(text)
	await readBinaries(repo, sections)
	if (hasSecret(repo, mail) || sections.some((s) => CREDENTIAL_FILE.test(s.path) || hasSecret(repo, s.lines.join('\n'))))
		throw saveError('files could not be left out')
}

/** The patch text of `range`, without the paths in `skip`. Adds to `skip` (path → why) the
 *  credential files, files with a secret on any line of the patch, and files too large. */
async function buildPatch(repo, range, skip, max) {
	const files = await changedFiles(repo, range)
	for (const [path, { largest }] of files) {
		if (skip.has(path)) continue
		if (CREDENTIAL_FILE.test(path)) skip.set(path, 'credential')
		else if (largest > UPLOAD_MAX_BYTES) skip.set(path, 'too large')
	}
	// Leaves out the largest of `list` ([path, size]) until the rest is at most `limit`.
	const shrink = (list, size, limit) => {
		for (const [path, n] of list.sort((a, b) => b[1] - a[1])) {
			if (size <= limit) break
			if (!skip.has(path)) skip.set(path, 'too large')
			size -= n
		}
	}
	for (let round = 0; round < 6; round++) {
		const before = skip.size
		const out = excluding(skip.keys())
		let patch
		try {
			patch = patchSections(await repo.git([
				'format-patch', '--stdout', '-p', '--binary', '--full-index', '--no-renames', '--no-signature', '--no-attach', '--no-thread', '--no-cover-letter',
				'--no-encode-email-headers', '--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short', '--unified=3', '--src-prefix=a/', '--dst-prefix=b/',
				...(out.input ? ['--stdin'] : []), ...range, '--', '.', ...out.args,
			], { input: out.input && `--\n${out.input}` }))
			await readBinaries(repo, patch.sections)
		} catch (e) {
			// More than git's output may be: keep files whose diff fits even in the worst case.
			const left = [...files].filter(([path]) => !skip.has(path)).map(([path, f]) => [path, f.total])
			if (e?.message === 'too large') shrink(left, left.reduce((n, f) => n + f[1], 0), GIT_MAX_BYTES / 2.2)
			if (skip.size === before) throw e
			continue
		}
		const { text, mail, sections } = patch
		// git am would put a secret of a commit message back: the caller squashes instead.
		if (hasSecret(repo, mail)) throw saveError('secret in a commit message')
		for (const s of sections) if (hasSecret(repo, s.lines.join('\n'))) skip.set(s.path, 'credential')
		if (skip.size === before) shrink(sections.map((s) => [s.path, s.size]), text.length, max)
		if (skip.size > before) continue
		if (text.length > max) throw saveError('too large')
		return sections.length ? text : ''
	}
	throw saveError('files could not be left out')
}

/** A commit object (no ref points to it) of HEAD plus the uncommitted and new files,
 *  or null if there are none. The repository's own index is not touched. Adds words to
 *  `lost` for files git cannot read. */
async function snapshotWorktree(repo, tmp, skip, lost) {
	const index = join(tmp, 'index')
	const env = { GIT_INDEX_FILE: index, LC_ALL: 'C' } // C: the words of git's warnings are read below
	try {
		// A copy keeps the file times, so unchanged files are not read again.
		const own = resolve(repo.dir, (await repo.git(['rev-parse', '--git-path', 'index'])).trim())
		copyFileSync(own, index)
		// Git reads a file again if it is not older than the index: with a newer index it
		// would miss an edit of the same size made in the second the index was written.
		const written = Math.floor(statSync(own).mtimeMs / 1000)
		utimesSync(index, written, written)
	} catch (e) {
		if (e?.safe) throw e
	}
	// What the agent staged stays its work if .gitignore matches it (`git add -f`, `git mv`
	// into an ignored directory), but `add -A` does not take it back after the reset.
	const staged = new Set((await repo.git(['diff-index', '--cached', '--ita-visible-in-index', '--name-only', '--no-renames', '--diff-filter=AU', '-z', repo.head ?? EMPTY_TREE], { env })).split('\0').filter(Boolean))
	await repo.git(repo.head ? ['read-tree', '--reset', repo.head] : ['read-tree', '--empty'], { env })
	// For a directory or file it cannot read, git only warns and exits 0.
	let unreadable = false
	const warn = (stderr) => { unreadable ||= /^(warning: could not open directory|error: cannot lstat) /m.test(stderr) }
	const list = async (kind) => (await repo.git(['ls-files', kind, '--exclude-standard', '-z'], { env, warn })).split('\0').filter(Boolean)
	const force = []
	const fresh = [...staged, ...(await list('-o'))].map((path) => ({ path, own: repo.dir === WORKDIR && path.match(/^(artifacts\/[^]*|\.fermi-[^/]*|\.mcp\.json|fermi-browser)(\/|$)/) }))
	for (const { path, own } of [...fresh, ...(await list('-m')).map((path) => ({ path }))]) {
		if (own) skip.set(own[1], 'runner')
		else if (path.endsWith('/')) skip.set(path.slice(0, -1), 'own patch') // a clone in the clone: innerClones
		else if (CREDENTIAL_FILE.test(path)) skip.set(path, 'credential')
		else {
			try {
				const st = lstatSync(Buffer.concat([Buffer.from(`${repo.dir}/`), Buffer.from(path, 'latin1')]))
				if (st.size > UPLOAD_MAX_BYTES) skip.set(path, 'too large')
				else if (staged.delete(path) && !st.isDirectory()) force.push(path)
			} catch (e) {
				if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') unreadable = true
			}
		}
	}
	let failed = false
	const add = async (flag, specs) => {
		let said = ''
		const input = [...specs, ''].join('\0')
		await repo.git(['add', flag, '--ignore-errors', '--pathspec-from-file=-', '--pathspec-file-nul'], { env, input, warn: (stderr) => (warn(stderr), (said = stderr)) }).catch((e) => {
			if (e.code !== 1 && !(flag === '-f' && e.code === 128)) throw e
			// Exit 1 is also git's answer to an excluded path below an ignored directory: no file is lost by that.
			const excluded = (line) => [...skip.keys()].some((p) => `${p}/`.startsWith(`${line}/`))
			const [first, ...rest] = said.split('\n').filter((line) => line && !/^(hint|warning): /.test(line))
			if (!first?.startsWith('The following paths are ignored by ') || !rest.every(excluded)) failed = true // the others were added
		})
	}
	await add('-A', ['.', ...[...skip.keys()].map((p) => `:(exclude,top,literal)${p}`)])
	if (force.length) await add('-f', force.map((p) => `:(top,literal)${p}`))
	if (failed) lost.push('some uncommitted files (git add failed)')
	else if (unreadable) lost.push('some uncommitted files (could not be read)')
	const tree = (await repo.git(['write-tree'], { env })).trim()
	const old = repo.head ? (await repo.git(['rev-parse', `${repo.head}^{tree}`])).trim() : EMPTY_TREE
	return tree === old ? null : commitTree(repo, tree, repo.head, 'Uncommitted work of a failed run')
}

const commitTree = async (repo, tree, parent, message) => (await repo.git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message])).trim()
const commitRange = (sha, parent) => (parent ? [`${parent}..${sha}`] : ['--root', sha])

/** The other clones that belong to `repo`: its worktrees, its submodules, and clones git
 *  does not track inside it. A patch of `repo` holds nothing of their files. */
async function innerClones(repo) {
	const worktrees = [...(await repo.git(['worktree', 'list', '--porcelain'])).matchAll(/^worktree (.+)$/gm)].map((m) => m[1])
	const submodules = [...(await repo.git(['ls-files', '-s', '-z'])).matchAll(/(?:^|\0)160000 [^\t]*\t([^\0]+)/g)].map((m) => m[1])
	const nested = (await repo.git(['ls-files', '-o', '--exclude-standard', '-z'])).split('\0').filter((p) => p.endsWith('/'))
	return [...worktrees, ...submodules, ...nested].map((p) => resolve(repo.dir, utf8(p))).filter((p) => existsSync(join(p, '.git')))
}

/** A stash as one commit on its base. New files (`git stash -u`) are in a third parent
 *  that a diff of the stash leaves out; those git ignores (`git stash -a`) stay out. */
async function stashCommit(repo, stash, base, untracked, tmp) {
	const env = { GIT_INDEX_FILE: join(mkdtempSync(join(tmp, 'stash-')), 'index') }
	await repo.git(['read-tree', stash], { env })
	const entries = (await repo.git(['ls-tree', '-r', '-z', '--full-tree', untracked])).split('\0').filter(Boolean)
	const pathOf = (entry) => entry.slice(entry.indexOf('\t') + 1)
	const ignored = new Set((await repo.git(['check-ignore', '--no-index', '-z', '--stdin'], { input: entries.map((e) => `${pathOf(e)}\0`).join(''), okCodes: [0, 1] })).split('\0'))
	await repo.git(['update-index', '--add', '--replace', '-z', '--index-info'], { env, input: entries.filter((e) => !ignored.has(pathOf(e))).map((e) => `${e}\0`).join('') })
	const tree = (await repo.git(['write-tree'], { env })).trim()
	return commitTree(repo, tree, base, utf8(await repo.git(['log', '-1', '--format=%B', stash])))
}

/** Write the patch of `tip` (with `worktree`, also of the files in it) to `file`, or only
 *  build it if there is no `file`. → { base, skip, lost, text }: `text` is what was written. */
async function savePatch(repo, tip, { file, tmp, worktree, covered }) {
	const r = { base: tip, skip: new Map(), lost: [], text: '' }
	// Renamed into place: a write that fails leaves the patch before it whole.
	const write = async (text) => {
		await checkPatch(repo, text)
		if (file) {
			mkdirSync(join(WORKDIR, 'artifacts'), { recursive: true })
			writeFileSync(join(tmp, 'patch'), text, 'latin1')
			renameSync(join(tmp, 'patch'), file)
		}
		r.text = text
	}
	const snapshot = () => snapshotWorktree(repo, mkdtempSync(join(tmp, 'wt-')), r.skip, r.lost)
	const commits = tip ? await unpushedCommits(repo, tip, covered) : []
	let snap
	try {
		// Without commits of its own, a clean worktree needs no patch.
		if (!commits.length && (!worktree || !(snap = await snapshot()))) return r
	} catch (e) {
		r.lost.push(`uncommitted files (${saveReason(e)})`)
		return r
	}
	const all = covered.length && tip ? await missingCommits(repo, tip) : commits
	if (all.length) {
		const from = await patchBase(repo, tip, all)
		r.base = from.base
		const squash = async () => commitRange(await commitTree(repo, `${tip}^{tree}`, r.base, `Unpushed commits of a failed run (${all.length}, squashed)`), r.base)
		try {
			let text
			try {
				text = await buildPatch(repo, from.linear ? commitRange(tip, r.base) : await squash(), r.skip, UPLOAD_MAX_BYTES)
			} catch (e) {
				if (e?.message !== 'secret in a commit message') throw e
				text = await buildPatch(repo, await squash(), r.skip, UPLOAD_MAX_BYTES)
			}
			if (text) await write(text) // the commits are safe even if the rest runs out of time
		} catch (e) {
			// Uncommitted edits alone would not apply to `base`.
			r.lost.push(`${all.length} commit(s)${worktree ? ' and any uncommitted files' : ''} (${saveReason(e)})`)
			return r
		}
	}
	if (worktree) {
		try {
			snap ??= await snapshot()
			const text = snap && (await buildPatch(repo, commitRange(snap, repo.head), r.skip, UPLOAD_MAX_BYTES - r.text.length))
			if (text) await write(r.text + text)
		} catch (e) {
			r.lost.push(`uncommitted files (${saveReason(e)})`)
		}
	}
	return r
}

/** Save the unpushed work of every clone. → { patches: [{ name, base, text }], missing: [words] } */
async function collectUnpushedWork(deadline) {
	const patches = []
	const missing = []
	const tmp = mkdtempSync(join(WORKDIR, '.fermi-save-'))
	const covered = []
	const counts = { credential: 0, 'too large': 0 }
	let more = 0
	const save = async (repo, tip, worktree) => {
		const name = `${PATCH_NAME}${patches.length ? `-${patches.length + 1}` : ''}.patch`
		const full = patches.length >= MAX_PATCHES
		const r = await savePatch(repo, tip, { file: full ? null : join(WORKDIR, 'artifacts', name), tmp, worktree, covered })
		if (tip) covered.push(tip)
		if (r.text && full) more++
		else if (r.text) patches.push({ name, base: r.base, text: r.text })
		missing.push(...r.lost)
		for (const why of r.skip.values()) if (why in counts) counts[why]++
	}
	try {
		const repos = new Map()
		const dirs = findRepos()
		for (const dir of dirs) {
			try {
				const path = realpathSync(dir)
				if (repos.has(path)) continue
				repos.set(path, null)
				const repo = await openRepo(dir, deadline)
				repos.set(path, repo)
				dirs.push(...(await innerClones(repo))) // this loop comes to them too
				await save(repo, repo.head, true)
			} catch (e) {
				missing.push(`a clone (${saveReason(e)})`)
			}
		}
		// Then what is on no HEAD: other branches and stashes. Worktrees share them.
		const seen = new Set()
		for (const repo of [...repos.values()].filter(Boolean)) {
			try {
				const branches = await repo.git(['for-each-ref', '--sort=-committerdate', '--format=%(objectname)', 'refs/heads'])
				const stashes = await repo.git(['stash', 'list', '--format=%H %P'])
				for (const line of `${branches}${stashes}`.split('\n').filter(Boolean)) {
					const [ref, base, , untracked] = line.split(' ')
					if (seen.has(ref) || covered.includes(ref)) continue
					seen.add(ref)
					const tip = untracked ? await stashCommit(repo, ref, base, untracked, tmp) : ref
					await save(repo, tip, false)
				}
			} catch (e) {
				missing.push(`other branches or stashes (${saveReason(e)})`)
			}
		}
	} finally {
		rmSync(tmp, { recursive: true, force: true })
	}
	if (more) missing.push(`${more} more branch(es), stash(es) or worktree(s)`)
	if (counts['too large']) missing.push(`${counts['too large']} file(s) over the upload limit`)
	if (counts.credential) missing.push(`${counts.credential} credential file(s)`)
	return { patches, missing }
}

/** Save and upload the unpushed work of a failed run. → the words for the run's result,
 *  '' if there is nothing to say. Never throws. */
async function saveUnpushedWork(payload) {
	if (!payload.repo) return ''
	try {
		const rem = timeLeftMs()
		const until = rem === null ? Infinity : Date.now() + rem - LIMIT_RESERVE_MS
		if (until - Date.now() < 2000) return findRepos().length ? 'unpushed work not saved: out of time' : ''
		// With little time left, a third of it stays for the upload.
		const { patches, missing } = await collectUnpushedWork(Date.now() + Math.min(SAVE_WORK_MS, ((until - Date.now()) * 2) / 3))
		const uploadUntil = Math.min(until, Date.now() + SAVE_UPLOAD_MS)
		const saved = []
		for (const p of patches) {
			sentPatches.add(p.name)
			if (await uploadArtifact(p.name, uploadUntil, Buffer.from(p.text, 'latin1'))) saved.push(p)
			else missing.push(`${p.name} (upload failed)`)
		}
		const lost = missing.length ? `not saved: ${missing.join(', ')}` : ''
		if (!saved.length) return lost && `unpushed work ${lost}`
		const names = saved.map((p) => `${p.name} on ${p.base ? `commit ${p.base}` : 'an empty repository'}`)
		return `unpushed work saved: ${names.join(', ')} (git am --keep-cr)${lost && `; ${lost}`}`
	} catch (e) {
		log('saving unpushed work failed:', saveReason(e))
		return `unpushed work not saved: ${saveReason(e)}`
	}
}

/** End a harness process. One it left behind can hold its pipes open, so its `close` may
 *  never come: `giveUp` runs after 5 s in any case. */
function stopChild(proc, giveUp) {
	proc?.kill('SIGTERM')
	setTimeout(() => proc?.kill('SIGKILL'), 3000).unref()
	setTimeout(giveUp, 5000).unref()
}

/** runHarness with an eye on the time limit: one notice to the agent LIMIT_NOTICE_MS before
 *  the stop, and the stop itself, LIMIT_LEAD_MS before the limit, for a repo task or to report
 *  an answer given before that. After the limit the box is ended from outside, and a run still
 *  going then loses its work. */
function runHarnessUntilLimit(payload, prompt, ...args) {
	const noticeDue = (left) => left !== null && left <= LIMIT_LEAD_MS + LIMIT_NOTICE_MS
	const atStart = agentTimeLeftMs()
	if (noticeDue(atStart)) {
		// A rerun or a restarted runner this late: the new turn starts with the notice.
		noticed = true
		prompt += `\n\n${limitNotice(atStart)}`
	}
	answer = null
	worked = true
	const run = runHarness(prompt, ...args)
	if (!payload.repo && agentLimit === null) return run
	return new Promise((resolvePromise, reject) => {
		let timeLimit = null // which limit the harness was stopped for
		const timer = setInterval(() => {
			const rem = payload.repo || (noticed && answer) ? timeLeftMs() : null
			const left = agentTimeLeftMs()
			if (!noticed && noticeDue(left) && left > LIMIT_LEAD_MS && turn.notify(limitNotice(left))) {
				noticed = true
				const note = `time limit notice sent to the agent, ${Math.round(left / 1000)}s before its limit`
				log(note)
				api('/box/report', { note }).catch(() => {})
			}
			if (rem === null || rem > LIMIT_LEAD_MS) return
			clearInterval(timer)
			timeLimit = left !== null && left <= rem ? "agent's time limit" : 'scheduled power-off'
			log(`box time limit in ${Math.round(rem / 1000)}s: stopping the harness`)
			turn = null // a turn that is being stopped for the notice is not resumed
			stopChild(child, () => resolvePromise(settleRun({ code: null, resultEvent: null, err: '', timeLimit })))
		}, 1000)
		run.then((r) => (clearInterval(timer), resolvePromise(settleRun({ ...r, timeLimit }))), reject)
	})
}

function powerOff() {
	recordEnd({ path: 'power-off', exit: 0 })
	if (cfg.RUNNER_SELF_SHUTDOWN === '1') {
		log('powering off')
		try {
			execSync('shutdown -h now')
		} catch (e) {
			log('shutdown failed:', String(e))
		}
	}
	process.exit(0)
}

async function main() {
	mkdirSync(WORKDIR, { recursive: true })
	initRunnerState()
	writeMcpConfig()
	log(`box-runner up route=${ROUTE} fermi=${FERMI_URL}`)

	let hbInFlight = false
	setInterval(() => {
		saveState(memSample())
		if (!hbInFlight) {
			hbInFlight = true
			api('/box/heartbeat')
				.catch((e) => log('heartbeat failed:', String(e)))
				.finally(() => { hbInFlight = false })
		}
		// Before the bootstrap, a login on disk is an earlier runner's: it could replace a newer one.
		if (state.phase !== 'start') writebackInferenceAuth().catch((e) => log('auth writeback failed:', String(e)))
	}, HEARTBEAT_MS)
	await startupCall('/box/heartbeat')
	deliverReasons()
	await bootstrapInference()
	await installPushGuard()
	saveState({ phase: 'poll' })

	const pendingFollowups = []
	let idlePolls = 0
	// The boot announcement waits for the first poll: if the worker hands back
	// a task this box already held, this process is a restart mid-task and says
	// so explicitly (fermi-daemon#7) — the worker counts it, and does not mistake
	// it for a fresh boot that abandoned work (fermi#42).
	let announced = false
	let ranTask = false // an interrupt rerun re-polls its own task: that is not a restart
	let pollFailed = false // a poll of this process got no usable reply
	let pollAnswered = false // until then the pauses are random: many boxes may be starting (#172)
	const pollPause = () => new Promise((r) => setTimeout(r, pollAnswered ? POLL_MS : jitter(POLL_MS / 2, POLL_MS * 1.5)))
	let verified = null // the task this process already verified: its re-poll reuses the nonce

	for (;;) {
		let poll
		try {
			poll = await api('/box/poll', { lease_minutes: 60, supports: ['effort', 'harness:grok-build'] })
		} catch (e) {
			if (String(e.message) === 'revoked') powerOff()
			pollFailed = true
			log('poll failed:', String(e))
			await pollPause()
			continue
		}
		if (poll.ok !== false) pollAnswered = true // api() returns a 5xx in JSON like an answer

		for (const c of poll.control ?? []) {
			if (c.type === 'stop') {
				stopping = true
				if (child) child.kill('SIGTERM')
			} else if (c.type === 'interrupt') {
				if (child) child.kill('SIGTERM')
				pendingFollowups.push(c.message)
			} else if (c.type === 'followup') {
				pendingFollowups.push(c.message)
			}
		}
		if (stopping) {
			log('stop requested')
			powerOff()
		}
		// `resumed` says this box already holds the task. With no earlier runner here, it
		// is this process that holds it: the poll that claimed it lost its reply. That is
		// not a restart, so it must not be counted or resumed as one.
		const lostReply = poll.resumed === true && !ranTask && pollFailed && !previousRunner
		if (lostReply) {
			announced = true
			const note = `poll reply lost; first run of ${poll.task?.id}, route=${ROUTE}`
			log(note)
			await api('/box/report', { note }).catch(() => {})
		}
		if (!announced) {
			announced = true
			const note = poll.resumed
				? `runner restarted; resuming ${poll.task?.id}, route=${ROUTE}; ${memSummary()}`
				: `runner up, route=${ROUTE}`
			log(note)
			await api('/box/report', { note }).catch(() => {})
		}

		if (poll.task) {
			idlePolls = 0
			agentLimit = agentLimitOf(poll.task)
			const refuse = async (why) => {
				log(`task ${poll.task.id} refused: ${why}`)
				await reportResult({ task_id: poll.task.id, status: 'failed', result: `refused: ${why}`.slice(0, 500), inference_cost_usd: 0 })
				powerOff()
			}
			if (verified?.id !== poll.task.id || verified.payload !== poll.task.payload) {
				const v = verifyTask(poll.task)
				if (!v.ok) await refuse(`task envelope: ${v.reason}`)
				if (v.warning) {
					log(`task ${poll.task.id}: ${v.warning}`)
					await api('/box/report', { note: `${poll.task.id}: ${v.warning}` }).catch(() => {})
				}
				verified = poll.task
			}
			try {
				policy = runPolicy({ workdir: WORKDIR, writable: [harnessEnv().HOME], allowPorts: [8317], env: cfg })
			} catch (e) {
				await refuse(e.message)
			}
			if (policy.banner) {
				log(policy.banner)
				await api('/box/report', { note: policy.banner }).catch(() => {})
			}
			const payload = JSON.parse(poll.task.payload)
			const badLaunch = harnessRefusal(payload.harness) ?? effortRefusal(payload.effort, payload.harness)
			if (badLaunch) await refuse(badLaunch)
			missionModel = payload.model || null
			missionEffort = payload.effort ?? null
			const followups = pendingFollowups.splice(0)
			const resumed = poll.resumed === true && !ranTask && !lostReply
			const handedOver = !ranTask // not an interrupt rerun of the task this process runs
			ranTask = true
			// On AMIs whose fermi-runner.service ExecStopPost arms `shutdown -h +2` on
			// failure, a restarted runner has <2 min before the kernel halts the box.
			// Fail fast via /box/complete so the slot releases in seconds instead of
			// wasting 2 min of turns + 10 min of reaper wait. That holds for a new task too,
			// which the poll has claimed for this runner (#172).
			if (handedOver) {
				const remMs = pendingShutdownRemainingMs()
				if (remMs !== null && remMs < SHUTDOWN_ABORT_MS) {
					const powerOffIn = `scheduled poweroff in ${Math.max(0, Math.round(remMs / 1000))}s`
					const why = resumed
						? `runner_restarted_shutdown_pending: ${powerOffIn}`
						: [
								lastEnd?.startUp ? `runner_startup_failed_shutdown_pending: the runner failed at start-up; ${powerOffIn}` : `shutdown_pending: ${powerOffIn}`,
								'task not started',
								...(lastEnd ? [`earlier end: ${lastEnd.reason}`] : []),
							].join('; ')
					log(why)
					await api('/box/report', { note: why }).catch(() => {})
					const work = resumed ? await saveUnpushedWork(payload) : ''
					await reportResult({
						task_id: poll.task.id,
						status: 'failed',
						result: work ? `${why} | ${work}` : why,
						inference_cost_usd: 0,
					})
					powerOff()
				}
			}
			if (payload.branch != null && !validRef(payload.branch)) {
				log(`task ${poll.task.id} rejected: invalid branch`)
				await reportResult({
					task_id: poll.task.id,
					status: 'failed',
					result: `invalid branch ${JSON.stringify(String(payload.branch)).slice(0, 200)}: must match ^[A-Za-z0-9._/-]+$, no leading '-', no '..'`,
					inference_cost_usd: 0,
				})
				powerOff()
			}
			if (payload.harness === 'grok-build') {
				await installGrokBuild().catch((e) => refuse(`harness grok-build: ${e.message}`))
				await stopProxy()
				grokBuild = true
			}
			await api('/box/report', { note: `${resumed ? 'resumed' : 'claimed'} ${poll.task.id}; leasing ${(payload.sessions ?? []).length} session(s)` }).catch(() => {})
			const sessions = await leaseSessions(payload)
			await api('/box/report', { note: `leased ${sessions.length}: ${sessions.map((s) => s.name).join(',') || 'none'}; helper=${sessions.length ? existsSync(join(WORKDIR, 'fermi-browser')) : 'n/a'}; spawning` }).catch(() => {})
			log(`running task ${poll.task.id}${sessions.length ? ` (${sessions.length} session(s) leased)` : ''}`)
			const resumeSid = resumed && ROUTE === 'claude' ? readSavedSessionId() : null
			// antigravity reports the level its session confirms (runAntigravityAcp), grok-build in its own note (runGrokBuild).
			if (missionEffort && ROUTE === 'claude') await reportEffort(missionEffort, 'claude --effort')
			saveState({ phase: 'harness', ...memSample() })
			let { code, resultEvent, err, endedBy = 'harness-exit', timeLimit, unfinished } = await runHarnessUntilLimit(payload, buildPrompt(payload, followups, sessions, resumed), resumeSid)
			// One corrective rerun when the harness claims success but the proof
			// contract mechanically fails locally — honest agents self-correct
			// here instead of being refused at /box/complete.
			if (code === 0) {
				ensureRepoDiffArtifact(payload)
				// Stopped at the limit: a proof command must leave time to save, and none is left for a rerun.
				const proofFail = localProofFailure(payload, timeLimit ? LIMIT_LEAD_MS / 6 : undefined)
				if (proofFail && timeLimit) code = 1
				else if (proofFail) {
					log(`proof self-check failed (${proofFail}); corrective rerun`)
					const now = memSample()
					const reason = formatReason({ path: 'proof-rerun', exit: code, oom: oomHit(state.oomKills, now.oomKills), before: state.availMb, now: now.availMb, during: 'harness', extra: [`ended_by=${endedBy}`] })
					saveState({ unreported: capReasons([...state.unreported, reason]) })
					deliverReasons()
					const rerun = await runHarnessUntilLimit(
						payload,
						buildPrompt(payload, [...followups, `Your previous attempt did not satisfy the proof contract: ${proofFail}. Fix the work so the contract passes, then finish.`], sessions, resumed),
					)
					code = rerun.code
					resultEvent = rerun.resultEvent
					err = rerun.err
					timeLimit = rerun.timeLimit
					unfinished = rerun.unfinished
					if (code === 0) ensureRepoDiffArtifact(payload)
					const stillFailing = code === 0 ? localProofFailure(payload) : null
					if (stillFailing) {
						code = 1
						err = `proof contract unsatisfied after corrective rerun: ${stillFailing}`
					}
				}
			}
			if (pendingFollowups.length > 0 && !stopping) {
				// Interrupted mid-run: keep the lease, rerun with the follow-up folded in.
				log('interrupted; rerunning with follow-up')
				continue
			}
			if (code !== 0 && (err || resultEvent)) {
				// Failure diagnostics: full stderr + final result event as artifacts,
				// since the completion result only carries 500 chars.
				try {
					mkdirSync(join(WORKDIR, 'artifacts'), { recursive: true })
					writeFileSync(join(WORKDIR, 'artifacts', 'harness-stderr.txt'), err.slice(-500000))
					writeFileSync(
						join(WORKDIR, 'artifacts', 'harness-result.json'),
						JSON.stringify(resultEvent ?? {}, null, 2),
					)
				} catch {}
			}
			saveState({ phase: 'finish' })
			const saved = code === 0 && !unfinished ? '' : await saveUnpushedWork(payload)
			const rem = (code !== 0 || noticed) && payload.repo ? timeLeftMs() : null
			await uploadArtifacts(proofFileName(payload), rem === null ? Infinity : Date.now() + rem - LIMIT_RESERVE_MS, code === 0)
			// Inference cost from the stream-json result event (total_cost_usd).
			const inferenceCost = Number(resultEvent?.total_cost_usd) || 0
			const status = code === 0 ? 'done' : 'failed'
			// On failure, surface the stderr tail so orchestrators can debug remotely.
			// An API error (spend cap, 429, auth) is reported first and verbatim so
			// exit_reason says *why* instead of a bare "harness exited 1" (fermi#47).
			let failDetail = harnessFailureDetail(code, resultEvent, err, saved)
			if (timeLimit && !failDetail.startsWith('harness api_error'))
				failDetail = [`box time limit: harness stopped ${Math.round(LIMIT_LEAD_MS / 1000)}s before the ${timeLimit}`, ...(saved ? [saved] : [])].join(' | ')
			let doneText = extractResult(resultEvent)
			if (doneText && saved) doneText = `${doneText.slice(0, Math.max(100, 497 - saved.length))} | ${saved}`
			const completion = await reportResult({
				task_id: poll.task.id,
				status,
				result: code === 0 ? doneText || failDetail : failDetail,
				inference_cost_usd: inferenceCost,
			})
			if (completion?.error === 'proof_unverified') {
				// The worker's mechanical check refused our `done` (e.g. an http
				// contract target is down). We already had our corrective rerun —
				// fail honestly rather than looping until TTL.
				log(`server refused done: ${completion.detail ?? 'proof_unverified'}`)
				const work = await saveUnpushedWork(payload)
				await reportResult({
					task_id: poll.task.id,
					status: 'failed',
					result: `proof_unverified: ${completion.detail ?? ''}`.slice(0, work ? Math.max(100, 497 - work.length) : 500) + (work && ` | ${work}`),
					inference_cost_usd: 0,
				})
			}
			await writebackInferenceAuth(inference.renewed ? 2 : 0)
			log(`task ${poll.task.id} ${status}`)
			// One agent, one box: after the main task resolves, we are done.
			powerOff()
		} else {
			idlePolls++
			// Nothing to do for 10 minutes → the queue is empty and nobody is
			// coming; do not sit there billing.
			if (idlePolls * POLL_MS > 10 * 60_000) powerOff()
			await pollPause()
		}
	}
}

main().catch((e) => {
	recordEnd(errorEnd('runner-error', e))
	log('fatal:', String(e))
	process.exit(1)
})
