// box-runner.mjs end to end: the real runner against a fake Fermi /box gateway
// and a fake one-shot harness (test/fixtures/fake-claude-once.mjs).
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, chmodSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import http from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { ROOT, assertFakeHarness } from './run-worker.mjs'
import { classifyResult } from '../lib/turn-outcome.mjs'
import { sandboxBackend } from '../harness/sandbox.mjs'

const FAKE = join(ROOT, 'test/fixtures/fake-claude-once.mjs')

// Runs box-runner for one task; resolves with the gateway calls, the fake
// harness's spawn records and the runner's output once the runner exits.
// A `slow` harness stalls until the gateway gets a stuck note.
// `home` reuses an earlier run's home (a restarted runner), `onCall(call, child)`
// sees each gateway call, `gateway(url, res, polls, call)` may answer one itself (true).
async function runBox({ mode = 'success', env = {}, runner = join(ROOT, 'box-runner.mjs'), payload = { prompt: 'do it', proof_contract: 'free text' }, envelope, created_at, setup, resumed, home = realpathSync(mkdtempSync(join(tmpdir(), 'dmn8-'))), onCall, gateway } = {}) {
  const work = join(home, 'work')
  mkdirSync(work, { recursive: true })
  setup?.(work)
  const bin = join(home, 'claude')
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`)
  chmodSync(bin, 0o755)
  assertFakeHarness({ CLAUDE_BIN: bin, ...env }.CLAUDE_BIN) // box-runner falls back to `claude` on PATH
  const calls = []
  let polls = 0
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const json = req.headers['content-type'] === 'application/json'
      calls.push({ path: req.url, artifact: req.headers['x-artifact-name'], body: json ? JSON.parse(body) : body })
      if (calls.at(-1).body.note?.startsWith('⚠️ possibly stuck')) writeFileSync(join(home, 'stuck'), '')
      onCall?.(calls.at(-1), child)
      if (gateway?.(req.url, res, polls, calls.at(-1))) return void (req.url === '/box/poll' && polls++)
      const reply = (o) => res.end(JSON.stringify(o))
      if (req.url === '/box/inference-auth') return reply({ ok: true, secrets: { CLAUDE_CODE_OAUTH_TOKEN: 'tok', CPA_API_KEY: 'cpa', AGY_ACP_TOKEN: JSON.stringify({ token: { refresh_token: 'fake-agy-refresh' }, auth_method: 'oauth-personal' }) }, versions: { AGY_ACP_TOKEN: 7, CPA_AUTH_CODEX: 3 } })
      if (req.url === '/box/inference-auth/update') return reply({ ok: true, updated: Object.keys(calls.at(-1).body.secrets ?? {}), versions: { AGY_ACP_TOKEN: 8 } })
      if (req.url === '/box/poll')
        return reply(polls++ ? {} : { ...(resumed && { resumed }), task: { id: 't1', payload: JSON.stringify(payload), ...(envelope && { envelope }), ...(created_at && { created_at }) } })
      reply({ ok: true })
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const child = spawn(process.execPath, [runner], {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      FERMI_URL: `http://127.0.0.1:${server.address().port}`,
      FERMI_BOX_TOKEN: 'box-token',
      WORKDIR: work,
      CLAUDE_BIN: bin,
      FAKE_DIR: home,
      FAKE_ONCE: mode,
      FAKE_STALL_FILE: join(home, 'stuck'),
      POLL_MS: '50',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  const [code, signal] = await new Promise((r) => child.on('exit', (...a) => r(a)))
  server.close()
  server.closeAllConnections() // a call the gateway left unanswered
  const log = join(home, 'once.log')
  const spawns = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []
  const completes = calls.filter((c) => c.path === '/box/complete').map((c) => c.body)
  const notes = calls.filter((c) => c.path === '/box/report').map((c) => c.body.note)
  return { code, signal, out, home, work, bin, calls, spawns, completes, notes }
}

describe('AC1: exit reasons and results from the fake harness', () => {
  test('success → done with the RESULT: line and the cost', async () => {
    const r = await runBox()
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(r.completes, [{ task_id: 't1', status: 'done', result: 'shipped the fix', inference_cost_usd: 0.4321 }])
    assert.match(r.spawns[0].prompt, /^do it\n/)
    assert.match(r.spawns[0].prompt, /End your final message with a line "RESULT: <one-sentence outcome>"\./)
  })

  test('429 → failed with exit reason `harness api_error 429`, matching the route-health regex', async () => {
    const r = await runBox({ mode: '429' })
    assert.equal(r.code, 0, r.out)
    assert.equal(r.completes.length, 1, r.out)
    const { status, result, inference_cost_usd } = r.completes[0]
    assert.equal(status, 'failed')
    assert.match(result, /^harness api_error 429: API Error: 429 /)
    assert.match(result, /^harness api_error/)
    assert.equal(inference_cost_usd, 0)
  })

  test('spend limit with no status → `harness api_error spend_limit`', async () => {
    const r = await runBox({ mode: 'spend' })
    assert.equal(r.completes[0].status, 'failed', r.out)
    assert.match(r.completes[0].result, /^harness api_error spend_limit: You've hit your monthly spend limit/)
  })

  const failed = async (ev) => {
    const r = await runBox({ mode: 'result', env: { FAKE_ONCE_RESULT: JSON.stringify(ev) } })
    assert.equal(r.completes.length, 1, r.out)
    assert.equal(r.completes[0].status, 'failed', r.out)
    return r.completes[0].result
  }
  const errorResult = (result, extra = {}) => ({ type: 'result', subtype: 'success', is_error: true, api_error_status: null, result, ...extra })

  test('real spend cap blocking compaction (blocking-limit fixture) → `harness api_error spend_limit`', async () => {
    const ev = JSON.parse(readFileSync(join(ROOT, 'test/fixtures/blocking-limit-result.json'), 'utf8'))
    assert.match(await failed(ev), /^harness api_error spend_limit: Prompt is too long · automatic compaction failed/)
  })

  test('rate limit with no status → `harness api_error rate_limit`', async () => {
    assert.match(await failed(errorResult('Claude AI usage limit reached|1760000000')), /^harness api_error rate_limit: Claude AI usage limit reached/)
  })

  test('auth error with no status → `harness api_error auth`', async () => {
    assert.match(await failed(errorResult('Invalid API key · Please run /login')), /^harness api_error auth: Invalid API key/)
  })

  test('auth error with a status → `harness api_error 401`', async () => {
    assert.match(await failed(errorResult('API Error: 401 OAuth token has expired', { api_error_status: 401 })), /^harness api_error 401: API Error: 401/)
  })

  test('API error with no status → `harness api_error api_error`', async () => {
    assert.match(await failed(errorResult('API Error: Overloaded')), /^harness api_error api_error: API Error: Overloaded/)
  })

  test('context overflow is not a route error → `harness context_overflow`', async () => {
    const result = await failed(errorResult('Prompt is too long'))
    assert.match(result, /^harness context_overflow: Prompt is too long/)
    assert.doesNotMatch(result, /^harness api_error/)
  })

  test('crash → failed with `harness exited <code>` and the stderr tail', async () => {
    const r = await runBox({ mode: 'crash' })
    assert.equal(r.completes[0].status, 'failed', r.out)
    assert.equal(r.completes[0].result, 'harness exited 3: boom: harness crashed\n')
  })

  // The sandbox wrapper (sandbox-exec 71, bwrap 1) reports the failed exec instead of spawn's ENOENT.
  test('missing harness binary → `harness exited <code>` naming it, not a runner crash', async () => {
    const r = await runBox({ env: { CLAUDE_BIN: '/nonexistent/claude' } })
    assert.equal(r.code, 0, r.out)
    assert.equal(r.spawns.length, 0)
    assert.equal(r.completes[0].status, 'failed', r.out)
    assert.match(r.completes[0].result, /^harness exited \d+: [^]*\/nonexistent\/claude/)
  })
})

describe('AC2: argv and env for the claude route are unchanged', () => {
  test('claude route argv (origin/main @ 13dec96), CLAUDE_BIN, cwd and env', async () => {
    const r = await runBox()
    assert.equal(r.spawns.length, 1)
    assert.deepEqual(r.spawns[0].argv, [
      '-p',
      '--dangerously-skip-permissions',
      '--output-format',
      'stream-json',
      '--verbose',
      '--mcp-config',
      join(r.work, '.mcp.json'),
      '--strict-mcp-config',
    ])
    assert.equal(r.spawns[0].cwd, r.work)
    assert.deepEqual(r.spawns[0].env, { IS_SANDBOX: '1', CLAUDE_CODE_OAUTH_TOKEN: 'tok' })
  })

  test('proxy route: keys harnessEnv() deletes stay out of the harness env', async () => {
    const r = await runBox({ env: { ROUTE: 'codex', CPA_DIR: join(tmpdir(), 'dmn8-cpa'), CPA_BIN: '/usr/bin/true', CLAUDE_CODE_OAUTH_TOKEN: 'leak' } })
    assert.equal(r.completes[0].status, 'done', r.out)
    assert.deepEqual(r.spawns[0].env, {
      IS_SANDBOX: '1',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317',
      ANTHROPIC_MODEL: 'gpt-5.6-sol',
    })
  })
})

describe('progress and stuck notes', () => {
  test('`working:` notes count turns and name the last tool; a stall gets one stuck note', async () => {
    const r = await runBox({ mode: 'slow', env: { PROGRESS_MS: '100', STUCK_MS: '2000' } })
    assert.equal(r.completes[0].status, 'done', r.out)
    assert.ok(r.notes.includes('working: turns=2, last tool=Bash'), r.notes.join('\n'))
    const stuck = r.notes.filter((n) => n.startsWith('⚠️ possibly stuck'))
    assert.equal(stuck.length, 1, r.notes.join('\n'))
    assert.match(stuck[0], /^⚠️ possibly stuck: no harness output for \d+s \(turns=2, last tool=Bash\)$/)
  })
})

// Every `result` event the fixtures in test/fixtures/ hold or emit: JSON and
// JSONL files as stored, the fake harnesses by running each of their result paths.
function fixtureResults() {
  const dir = join(ROOT, 'test/fixtures')
  const found = []
  const collect = (v) => {
    if (Array.isArray(v)) v.forEach(collect)
    else if (v?.type === 'result') found.push(v)
  }
  const lines = (text) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l))
  for (const f of readdirSync(dir)) {
    if (f.endsWith('.json')) collect(JSON.parse(readFileSync(join(dir, f), 'utf8')))
    else if (f.endsWith('.jsonl')) collect(lines(readFileSync(join(dir, f), 'utf8')))
  }
  const run = (script, env, input = '') => {
    const fakeDir = mkdtempSync(join(tmpdir(), 'dmn8-fx-'))
    writeFileSync(join(fakeDir, 'turns.log'), '')
    const r = spawnSync(process.execPath, [join(dir, script)], { input, env: { PATH: process.env.PATH, FAKE_DIR: fakeDir, ...env } })
    collect(lines(String(r.stdout)))
  }
  for (const mode of ['success', '429', 'spend']) run('fake-claude-once.mjs', { FAKE_ONCE: mode })
  const drain = JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'pending tasks' }] } })
  const interrupt = JSON.stringify({ type: 'control_request', request_id: 'r1', request: { subtype: 'interrupt' } })
  const FAKE_RESULT = join(dir, 'blocking-limit-result.json')
  run('fake-claude.mjs', { FAKE_RESULT, FAKE_ERRORS: '0' }, `${drain}\n`)
  run('fake-claude.mjs', { FAKE_RESULT, FAKE_DELAY_MS: '60000' }, `${drain}\n${interrupt}\n`)
  return found
}

test("box-runner's inline classifyResult agrees with lib/turn-outcome.mjs on every result fixture", () => {
  const src = readFileSync(join(ROOT, 'box-runner.mjs'), 'utf8').match(/^function classifyResult\(ev\) \{\n[\s\S]*?\n\}$/m)
  assert.ok(src, 'box-runner.mjs defines function classifyResult(ev)')
  const inline = new Function(`${src[0]}\nreturn classifyResult`)()
  const results = fixtureResults()
  const kinds = new Set(results.map((ev) => classifyResult(ev).kind))
  assert.ok(results.length >= 7, `found ${results.length} result fixtures`)
  for (const k of ['ok', 'spend_limit', 'rate_limit', 'unknown_error']) assert.ok(kinds.has(k), `fixtures cover ${k}: ${[...kinds]}`)
  for (const ev of results) {
    const { retryAfterMs, ...lib } = classifyResult(ev)
    assert.deepEqual(inline(ev), lib, JSON.stringify(ev).slice(0, 300))
  }
})

// DMN-54: remote strings (branch, proof command) never reach a shell.
const inlineFn = (name) => {
  const src = readFileSync(join(ROOT, 'box-runner.mjs'), 'utf8').match(new RegExp(`^function ${name}\\(\\w+\\) \\{\\n[\\s\\S]*?\\n\\}$`, 'm'))
  assert.ok(src, `box-runner.mjs defines function ${name}`)
  return new Function(`${src[0]}\nreturn ${name}`)()
}

describe('DMN-54: ref validation, argv git and proof commands', () => {
  test('validRef: ref regex edges', () => {
    const validRef = inlineFn('validRef')
    for (const ok of ['main', 'feature/dmn-54', 'release/v1.2.3', 'user/a_b/c', 'HEAD', 'v1.0'])
      assert.equal(validRef(ok), true, ok)
    for (const bad of ['', '-x', '--upload-pack=touch /tmp/p', 'a..b', '..', 'main~1', 'main^', 'main@{1}', 'main; rm -rf /', 'a b', '$(id)', '`id`', 'a\nb', 'a|b', 'a&b', 'mäin', undefined, null, 1, ['main']])
      assert.equal(validRef(bad), false, JSON.stringify(bad))
  })

  test('proofArgv: plain words split to argv; empty or shell syntax → null', () => {
    const proofArgv = inlineFn('proofArgv')
    assert.deepEqual(proofArgv('npm test -- date.test.ts'), ['npm', 'test', '--', 'date.test.ts'])
    assert.deepEqual(proofArgv('npm run lint:readme'), ['npm', 'run', 'lint:readme'])
    for (const bad of ['', '   ', 'true; touch p', 'a && b', 'a | b', 'echo $HOME', 'echo `id`', 'a > f', "echo 'x'", 'a\nb', 'ls *.ts', undefined, ['npm', 'test']])
      assert.equal(proofArgv(bad), null, JSON.stringify(bad))
  })

  test("branch `main; rm -rf /` is rejected before any exec: no harness spawn, task failed", async () => {
    const r = await runBox({ payload: { prompt: 'do it', proof_contract: 'free text', repo: 'o/r', branch: 'main; rm -rf /' } })
    assert.equal(r.code, 0, r.out)
    assert.equal(r.spawns.length, 0)
    assert.equal(r.completes.length, 1, r.out)
    assert.equal(r.completes[0].status, 'failed')
    assert.match(r.completes[0].result, /^invalid branch "main; rm -rf \/"/)
  })

  test('edge: legit ref with slashes → out.diff generated against origin/<ref>', async () => {
    const branch = 'feature/dmn-54.v2'
    const r = await runBox({
      payload: { prompt: 'do it', proof_contract: 'free text', repo: 'o/r', branch },
      setup: (work) => {
        const repo = join(work, 'repo')
        mkdirSync(repo)
        const git = (...a) => {
          const g = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo })
          assert.equal(g.status, 0, String(g.stderr))
        }
        git('init', '-q')
        writeFileSync(join(repo, 'a.txt'), 'a\n')
        git('add', '.')
        git('commit', '-qm', 'a')
        git('update-ref', `refs/remotes/origin/${branch}`, 'HEAD')
        writeFileSync(join(repo, 'b.txt'), 'dmn54 change\n')
        git('add', '.')
        git('commit', '-qm', 'b')
      },
    })
    assert.equal(r.completes[0].status, 'done', r.out)
    const diff = readFileSync(join(r.work, 'artifacts', 'out.diff'), 'utf8')
    assert.match(diff, /^diff --git a\/b\.txt b\/b\.txt/)
    assert.match(diff, /\+dmn54 change/)
    assert.doesNotMatch(diff, /a\.txt/)
  })

  test('edge: empty proof command → not executed, no corrective rerun, task done', async () => {
    const r = await runBox({ payload: { prompt: 'do it', proof_contract: JSON.stringify({ kind: 'test', cmd: '' }) } })
    assert.equal(r.completes[0].status, 'done', r.out)
    assert.equal(r.spawns.length, 1)
    assert.match(r.out, /proof command "" is empty or not a plain argv/)
  })

  test('proof command with shell syntax never reaches a shell', async () => {
    const r = await runBox({ payload: { prompt: 'do it', proof_contract: JSON.stringify({ kind: 'test', cmd: 'true; touch pwned' }) } })
    assert.equal(r.completes[0].status, 'done', r.out)
    assert.equal(r.spawns.length, 1)
    assert.equal(existsSync(join(r.work, 'pwned')), false)
  })

  test('plain proof command runs via argv: `false` fails → one corrective rerun → failed', async () => {
    const r = await runBox({ payload: { prompt: 'do it', proof_contract: JSON.stringify({ kind: 'test', cmd: 'false' }) } })
    assert.equal(r.spawns.length, 2, r.out)
    assert.equal(r.completes[0].status, 'failed')
    assert.match(r.completes[0].result, /proof contract unsatisfied after corrective rerun: proof command 'false' failed/)
  })

  // bwrap bind-mounts WORKDIR, so the sandboxed agent cannot remove it (rmdir of a mount point is EBUSY).
  test('edge: workdir missing after the run → runner still completes instead of crashing', { skip: process.platform === 'linux' && sandboxBackend() === 'bwrap' && 'bwrap: WORKDIR is a mount point' }, async () => {
    const r = await runBox({ env: { FAKE_RM_CWD: '1' }, payload: { prompt: 'do it', proof_contract: 'free text', repo: 'o/r', branch: 'main' } })
    assert.equal(existsSync(r.work), false)
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(r.completes, [{ task_id: 't1', status: 'done', result: 'shipped the fix', inference_cost_usd: 0.4321 }])
  })
})

describe('DMN-50: the runner verifies the task envelope before the harness runs', () => {
  const KEY = 'ab'.repeat(32)
  test('a forged envelope is refused without spawning; an unsigned task runs with a grace warning', async () => {
    const forged = await runBox({ env: { FERMI_ENVELOPE_KEY: KEY }, envelope: { v: 1, nonce: `${Math.floor(Date.now() / 1000)}.${'0'.repeat(32)}`, sig: 'AAAA' } })
    assert.equal(forged.code, 0, forged.out)
    assert.equal(forged.spawns.length, 0)
    assert.deepEqual(forged.completes, [{ task_id: 't1', status: 'failed', result: 'refused: task envelope: bad signature', inference_cost_usd: 0 }])
    const unsigned = await runBox({ env: { FERMI_ENVELOPE_KEY: KEY } })
    assert.equal(unsigned.spawns.length, 1, unsigned.out)
    assert.ok(unsigned.notes.some((n) => /t1: UNSIGNED TASK ACCEPTED \(grace mode/.test(n)), unsigned.notes.join('\n'))
    assert.equal(unsigned.completes[0].status, 'done')
  })

  // The spawn record itself is written to HOME, so a recorded spawn proves HOME stays writable.
  test('the harness runs in the OS sandbox: it cannot write outside WORKDIR and HOME', { skip: !sandboxBackend() && 'no OS sandbox' }, async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'dmn50-out-')))
    try {
      const r = await runBox({ env: { FAKE_PROBE_WRITE: join(outside, 'x') } })
      assert.equal(r.spawns.length, 1, r.out)
      assert.equal(r.spawns[0].probe, process.platform === 'darwin' ? 'EPERM' : 'EROFS')
      assert.equal(existsSync(join(outside, 'x')), false)
      assert.equal(r.completes[0].status, 'done', r.out)
      assert.ok(!r.notes.some((n) => /UNSANDBOXED/i.test(n)), r.notes.join('\n'))
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('DMN-54: fermi-runner.service.template is unprivileged and sandboxed', () => {
  const unit = join(ROOT, 'systemd/fermi-runner.service.template')
  const service = () => {
    const text = readFileSync(unit, 'utf8')
    const body = text.split(/^\[Service\]$/m)[1].split(/^\[/m)[0]
    const kv = {}
    for (const line of body.split('\n')) {
      const m = line.match(/^([A-Za-z]+)=(.*)$/)
      if (m) (kv[m[1]] ??= []).push(m[2])
    }
    return kv
  }

  test('User=fermi, NoNewPrivileges, PrivateTmp, ProtectSystem=strict, one writable tree holding WORKDIR', () => {
    const s = service()
    assert.deepEqual(s.User, ['fermi'])
    assert.deepEqual(s.NoNewPrivileges, ['yes'])
    assert.deepEqual(s.PrivateTmp, ['yes'])
    assert.deepEqual(s.ProtectSystem, ['strict'])
    assert.deepEqual(s.ReadWritePaths, ['/var/fermi'])
    const env = Object.fromEntries(s.Environment.map((e) => e.split('=')))
    for (const k of ['WORKDIR', 'HOME', 'CPA_DIR']) assert.ok(env[k].startsWith('/var/fermi/'), `${k}=${env[k]}`)
    // Only the explicitly "+"-privileged helpers (mkdir, power-off) run as root.
    assert.ok(!s.ExecStart[0].startsWith('+'))
    assert.match(s.ExecStartPre[0], /^\+\/usr\/bin\/install -d -o fermi -g fermi .*\/var\/fermi\/work/)
    assert.match(s.ExecStopPost[0], /^\+\/bin\/sh -c /)
  })

  test('ExecStopPost: power off on exit 0, delayed power off on failure, nothing on SIGTERM stop', () => {
    const script = service().ExecStopPost[0].match(/^\+\/bin\/sh -c '(.*)'$/)[1]
    const dir = mkdtempSync(join(tmpdir(), 'dmn54-'))
    writeFileSync(join(dir, 'shutdown'), `#!/bin/sh\necho "$@" >> "${join(dir, 'calls')}"\n`)
    chmodSync(join(dir, 'shutdown'), 0o755)
    const run = (env) => {
      spawnSync('/bin/sh', ['-c', script], { env: { PATH: `${dir}:/usr/bin:/bin`, ...env } })
      const calls = join(dir, 'calls')
      const out = existsSync(calls) ? readFileSync(calls, 'utf8').trim() : ''
      writeFileSync(calls, '')
      return out
    }
    assert.equal(run({ SERVICE_RESULT: 'success', EXIT_CODE: 'exited', EXIT_STATUS: '0' }), '-h now')
    assert.equal(run({ SERVICE_RESULT: 'exit-code', EXIT_CODE: 'exited', EXIT_STATUS: '1' }), '-h +2')
    assert.equal(run({ SERVICE_RESULT: 'success', EXIT_CODE: 'killed', EXIT_STATUS: 'TERM' }), '')
  })

  test('systemd-analyze verify (when available)', (t) => {
    const probe = spawnSync('systemd-analyze', ['--version'])
    if (probe.error) return t.skip('systemd-analyze not installed')
    const dir = mkdtempSync(join(tmpdir(), 'dmn54-unit-'))
    const file = join(dir, 'fermi-runner.service')
    writeFileSync(file, readFileSync(unit))
    const r = spawnSync('systemd-analyze', ['verify', file], { encoding: 'utf8' })
    // Only syntax errors in our file count; missing binaries/users on a CI host do not.
    const ours = r.stderr.split('\n').filter((l) => l.includes(file) && !/not executable|No such file|Failed to resolve|Unknown user|Command .* is not/.test(l))
    assert.deepEqual(ours, [], r.stderr)
  })
})

describe('antigravity headless ACP route', () => {
  const FAKE_ACP = join(ROOT, 'test/fixtures/fake-agy-acp.mjs')

  async function runAgyBox({ mode = 'success', env = {}, payload = { prompt: 'spawn 3 subagents', proof_contract: 'free text' } } = {}) {
    const binDir = realpathSync(mkdtempSync(join(tmpdir(), 'dmn-agy-')))
    const acpBin = join(binDir, 'antigravity')
    writeFileSync(acpBin, '#!/bin/sh\nexec "' + process.execPath + '" "' + FAKE_ACP + '" "$@"\n')
    chmodSync(acpBin, 0o755)
    try {
      const r = await runBox({
        payload,
        env: {
          ROUTE: 'antigravity',
          AGY_BIN: acpBin,
          ANTIGRAVITY_MODEL: 'gemini-4-neon',
          FAKE_ACP: mode,
          CLAUDE_CODE_OAUTH_TOKEN: 'leak-claude',
          ANTHROPIC_API_KEY: 'leak-anthropic',
          ...env,
        },
      })
      const acpLog = join(r.home, 'acp.log')
      const acpRuns = existsSync(acpLog) ? readFileSync(acpLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []
      const callsLog = join(r.home, 'acp-calls.log')
      const acpCalls = existsSync(callsLog) ? readFileSync(callsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []
      return { ...r, acpRuns, acpCalls }
    } finally {
      rmSync(binDir, { recursive: true, force: true })
    }
  }

  test('success: seeds GEMINI_HOME, connects Fermi HTTP MCP, sets model, auto-approves permissions, extracts RESULT:', async () => {
    const r = await runAgyBox({ env: { FAKE_ACP_ROTATE: '1' } })
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(r.completes, [{ task_id: 't1', status: 'done', result: 'antigravity swarm ok', inference_cost_usd: 0 }])
    assert.equal(r.acpRuns.length, 1, r.out)
    const run = r.acpRuns[0]
    assert.deepEqual(run.argv, [
      'acp',
      '--gemini-dir',
      join(r.home, '.fermi-agy'),
      '--app-data-dir',
      'antigravity-acp',
      '--dangerously-skip-permissions',
    ])
    assert.equal(run.cwd, r.work)
    assert.equal(run.env.GEMINI_HOME, join(r.home, '.fermi-agy'))
    assert.equal(run.env.AGY_ACP_FORCE_FILE_STORAGE, '1')
    assert.equal(run.env.AGY_CLI_DISABLE_AUTO_UPDATE, '1')
    assert.ok(run.env.SSH_CONNECTION)
    assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in run.env, false)
    assert.equal('ANTHROPIC_API_KEY' in run.env, false)
    assert.deepEqual(JSON.parse(run.tokenFile), { token: { refresh_token: 'fake-agy-refresh' }, auth_method: 'oauth-personal' })
    assert.deepEqual(JSON.parse(run.settingsFile), { auth: { type: 'oauth-personal' } })
    assert.deepEqual(run.permissionChoice, { outcome: 'selected', optionId: 'opt-always' })

    const methods = run.calls.map((c) => c.method)
    assert.deepEqual(methods, [
      'initialize',
      'authenticate',
      'session/new',
      'session/set_config_option',
      'session/set_config_option',
      'session/prompt',
    ])
    const sessNew = run.calls.find((c) => c.method === 'session/new').params
    assert.equal(sessNew.mcpServers[0].type, 'http')
    assert.equal(sessNew.mcpServers[0].name, 'fermi')
    assert.match(sessNew.mcpServers[0].url, /\/box\/mcp$/)
    assert.deepEqual(sessNew.mcpServers[0].headers, [{ name: 'Authorization', value: 'Bearer box-token' }])

    const configCalls = run.calls.filter((c) => c.method === 'session/set_config_option').map((c) => c.params)
    assert.deepEqual(configCalls, [
      { sessionId: 'sess-fake-1', configId: 'mode', value: 'auto' },
      { sessionId: 'sess-fake-1', configId: 'model', value: 'gemini-4-neon' },
    ])

    // Rotated antigravity-oauth-token triggers CAS writeback with the served version.
    const updates = r.calls.filter((c) => c.path === '/box/inference-auth/update').map((c) => c.body)
    assert.deepEqual(updates, [
      {
        secrets: { AGY_ACP_TOKEN: JSON.stringify({ token: { refresh_token: 'rotated-local' }, auth_method: 'oauth-personal' }) },
        versions: { AGY_ACP_TOKEN: 7 },
      },
    ])
  })

  test('async subagent wakeup: waits past initial end_turn until RESULT: arrives via session/update', async () => {
    const r = await runAgyBox({ mode: 'async_sub', env: { ACP_ASYNC_SETTLE_MS: '100' } })
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(r.completes, [{ task_id: 't1', status: 'done', result: 'async swarm ok', inference_cost_usd: 0 }])
  })

  test('per-mission model overrides ANTIGRAVITY_MODEL', async () => {
    const r = await runAgyBox({
      payload: { prompt: 'hi', proof_contract: 'free text', model: 'gemini-4-carbon' },
    })
    assert.equal(r.completes[0].status, 'done', r.out)
    const setModel = r.acpRuns[0].calls.find((c) => c.method === 'session/set_config_option' && c.params.configId === 'model').params
    assert.equal(setModel.value, 'gemini-4-carbon')
  })

  test('OAuth URL line on stderr fails fast with harness api_error 401', async () => {
    const r = await runAgyBox({ mode: 'oauth_url' })
    assert.equal(r.code, 0, r.out)
    assert.equal(r.completes[0].status, 'failed', r.out)
    assert.match(r.completes[0].result, /^harness api_error 401: .*OAuth sign-in required/)
  })

  for (const mode of ['oauth_stdout', 'sign_in_error', 'auth_required']) {
    test(`ISSUE-168: a sign-in prompt of the CLI ends the run with the 401 (${mode})`, async () => {
      const r = await runAgyBox({ mode })
      assert.equal(r.completes[0].status, 'failed', r.out)
      assert.match(r.completes[0].result, /^harness api_error 401: API Error: 401 Antigravity OAuth sign-in required \(AGY_ACP_TOKEN expired or invalid\)/)
    })
  }

  test('ISSUE-168: the OAuth address in tool output and message text does not end the run', async () => {
    const r = await runAgyBox({ mode: 'oauth_quoted' })
    assert.deepEqual(r.completes, [{ task_id: 't1', status: 'done', result: 'quoted ok', inference_cost_usd: 0 }], r.out)
  })

  // Measured on main: each of these errors keeps its own reason when it quotes the sign-in's words.
  for (const [error, reason] of [
    [{ code: -32000, message: 'RESOURCE_EXHAUSTED: 429 quota exceeded', data: 'or run `agy acp --login`' }, /^harness api_error 429: RESOURCE_EXHAUSTED/],
    [{ code: -32603, message: '503 UNAVAILABLE', data: 'or run `agy acp --login`' }, /^harness api_error 503: 503 UNAVAILABLE/],
    [{ code: -32000, message: 'Tool failed: run `agy acp --login`' }, /^harness unknown_error: Tool failed/],
    [{ code: -32000, message: 'Authentication required by MCP server "github"' }, /^harness api_error auth: Authentication required by MCP/],
  ])
    test(`ISSUE-168: an error that only quotes the sign-in keeps its reason (${error.message})`, async () => {
      const r = await runAgyBox({ mode: 'sign_in_quoted', env: { FAKE_RPC_ERROR: JSON.stringify(error) } })
      assert.equal(r.completes[0].status, 'failed', r.out)
      assert.match(r.completes[0].result, reason)
    })

  test('RESOURCE_EXHAUSTED / 429 RPC error maps to harness api_error 429', async () => {
    const r = await runAgyBox({ mode: '429' })
    assert.equal(r.code, 0, r.out)
    assert.equal(r.completes[0].status, 'failed', r.out)
    assert.match(r.completes[0].result, /^harness api_error 429: RESOURCE_EXHAUSTED/)
  })

  test('progress and stuck notes track ACP tool_call turns and stalls', async () => {
    const r = await runAgyBox({ mode: 'slow', env: { PROGRESS_MS: '100', STUCK_MS: '1500' } })
    assert.equal(r.completes[0].status, 'done', r.out)
    assert.ok(r.notes.includes('working: turns=1, last tool=Run invoke_subagent'), r.notes.join('\n'))
    const stuck = r.notes.filter((n) => n.startsWith('⚠️ possibly stuck'))
    assert.equal(stuck.length, 1, r.notes.join('\n'))
  })

  test('crash before handshake fails with harness exited 3', async () => {
    const r = await runAgyBox({ mode: 'crash' })
    assert.equal(r.code, 0, r.out)
    assert.equal(r.completes[0].status, 'failed', r.out)
    assert.equal(r.completes[0].result, 'harness exited 3: boom: acp crashed\n')
  })

  describe('DMN-71: launch effort → thought_level', () => {
    const withEffort = (effort, level, extra = {}) =>
      runAgyBox({ payload: { prompt: 'hi', proof_contract: 'free text', effort, ...extra }, env: level ? { FAKE_ACP_LEVEL: level } : {} })
    const steps = (r) => r.acpCalls.map((c) => (c.method === 'session/set_config_option' ? `${c.params.configId}=${c.params.value}` : c.method))
    const HANDSHAKE = ['initialize', 'authenticate', 'session/new', 'mode=auto', 'model=gemini-4-neon']

    test('sets the id the session offers for that level, after the model and before the prompt; the note has the reported value', async () => {
      const r = await withEffort('high')
      assert.deepEqual(steps(r), [...HANDSHAKE, 'thought_level=tl-HIGH', 'session/prompt'], r.out)
      assert.equal(r.completes[0].status, 'done', r.out)
      assert.deepEqual(effortNotes(r), ['effort=tl-HIGH, set with antigravity thought_level'])
      assert.equal(r.out.split('\n').filter((l) => l.includes('effort=')).length, 1, r.out)
    })

    test('matches option ids and grouped options too', async () => {
      const ids = await withEffort('medium', 'ids')
      assert.deepEqual(steps(ids), [...HANDSHAKE, 'thought_level=medium', 'session/prompt'], ids.out)
      const grouped = await withEffort('low', 'grouped')
      assert.deepEqual(steps(grouped), [...HANDSHAKE, 'thought_level=tl-LOW', 'session/prompt'], grouped.out)
    })

    test('the corrective rerun sets the level again, with one note', async () => {
      const r = await withEffort('high', '', { proof_contract: JSON.stringify({ kind: 'test', cmd: 'false' }) })
      const once = [...HANDSHAKE, 'thought_level=tl-HIGH', 'session/prompt']
      assert.deepEqual(steps(r), [...once, ...once], r.out)
      assert.equal(effortNotes(r).length, 1, r.notes.join('\n'))
    })

    for (const [name, level, sent, reason] of [
      ['thought_level is not offered', 'absent', [], /the session does not offer thought_level/],
      ['the level is not offered', 'no_high', [], /thought_level offers only: tl-NONE, tl-LOW, tl-MEDIUM, tl-EXTRA, tl-MAX/],
      ['the call errors', 'error', ['thought_level=tl-HIGH'], /setting thought_level tl-HIGH failed: Invalid params: rejected thought_level tl-HIGH/],
      ['the session keeps another level', 'ignored', ['thought_level=tl-HIGH'], /the session reports thought_level initial-none after setting tl-HIGH/],
      ['the session does not confirm the level', 'stateless', ['thought_level=tl-HIGH'], /the session reports thought_level unknown after setting tl-HIGH/],
      ['the model cannot be set', 'model_error', [], /setting model gemini-4-neon failed: Invalid params: rejected model gemini-4-neon/],
    ]) {
      test(`${name} → failed with the reason, no prompt, no effort note`, async () => {
        const r = await withEffort('high', level)
        assert.equal(r.code, 0, r.out)
        assert.deepEqual(steps(r), [...HANDSHAKE, ...sent], r.out)
        assert.equal(r.completes.length, 1, r.out)
        assert.equal(r.completes[0].status, 'failed')
        assert.match(r.completes[0].result, /^harness unknown_error: effort high not applied: /)
        assert.match(r.completes[0].result, reason)
        assert.deepEqual(effortNotes(r), [])
      })
    }

    test('without effort: no thought_level call or note, and a model error is still only logged', async () => {
      const r = await withEffort(undefined, 'model_error')
      assert.deepEqual(steps(r), [...HANDSHAKE, 'session/prompt'], r.out)
      assert.equal(r.completes[0].status, 'done', r.out)
      assert.match(r.out, /antigravity set model failed: Invalid params\n/)
      assert.deepEqual(effortNotes(r), [])
    })
  })
})

const effortNotes = (r) => r.notes.filter((n) => /effort/i.test(n))

describe('DMN-71: launch effort on the claude route, refusals and the poll contract', () => {
  const BASE_ARGV = (r) => ['-p', '--dangerously-skip-permissions', '--output-format', 'stream-json', '--verbose', '--mcp-config', join(r.work, '.mcp.json'), '--strict-mcp-config']
  const payload = (extra) => ({ prompt: 'do it', proof_contract: 'free text', ...extra })
  const FAILS_PROOF = JSON.stringify({ kind: 'test', cmd: 'false' })

  test('--effort on the first start and the corrective rerun, CLAUDE_CODE_EFFORT_LEVEL dropped, one log line and one note', async () => {
    const r = await runBox({ payload: payload({ effort: 'medium', model: 'claude-opus-5-6', proof_contract: FAILS_PROOF }), env: { CLAUDE_CODE_EFFORT_LEVEL: 'max' } })
    assert.equal(r.spawns.length, 2, r.out)
    for (const s of r.spawns) {
      assert.deepEqual(s.argv, [...BASE_ARGV(r), '--effort', 'medium'])
      assert.deepEqual(s.env, { IS_SANDBOX: '1', CLAUDE_CODE_OAUTH_TOKEN: 'tok', ANTHROPIC_MODEL: 'claude-opus-5-6' })
    }
    assert.deepEqual(effortNotes(r), ['effort=medium, set with claude --effort'])
    assert.equal(r.out.split('\n').filter((l) => l.includes('effort=')).length, 1, r.out)
  })

  test('--effort together with --resume', async () => {
    const r = await runBox({
      resumed: true,
      payload: payload({ effort: 'high' }),
      env: { SYSTEMD_SHUTDOWN_FILE: '/nonexistent/scheduled' },
      setup: (work) => writeFileSync(join(work, '.fermi-claude-session'), 'sess-abc12345\n'),
    })
    assert.equal(r.spawns.length, 1, r.out)
    assert.deepEqual(r.spawns[0].argv, [...BASE_ARGV(r), '--resume', 'sess-abc12345', '--effort', 'high'])
  })

  test('without effort: argv as before, an inherited CLAUDE_CODE_EFFORT_LEVEL stays, no note', async () => {
    const r = await runBox({ payload: payload({ model: 'claude-opus-5-6' }), env: { CLAUDE_CODE_EFFORT_LEVEL: 'max' } })
    assert.deepEqual(r.spawns[0].argv, BASE_ARGV(r))
    assert.deepEqual(r.spawns[0].env, { IS_SANDBOX: '1', CLAUDE_CODE_OAUTH_TOKEN: 'tok', ANTHROPIC_MODEL: 'claude-opus-5-6', CLAUDE_CODE_EFFORT_LEVEL: 'max' })
    assert.deepEqual(effortNotes(r), [])
  })

  const refused = async (effort, result, env = {}) => {
    const r = await runBox({ payload: payload({ effort }), env })
    assert.equal(r.code, 0, r.out)
    assert.equal(r.spawns.length, 0, r.out)
    assert.deepEqual(r.completes, [{ task_id: 't1', status: 'failed', result, inference_cost_usd: 0 }])
    assert.deepEqual(effortNotes(r), [])
  }

  test('a payload effort that is not one of the three levels is refused before the harness starts', async () => {
    for (const bad of ['max', 'xhigh', 'High', '', 2, null, ['low']])
      await refused(bad, `refused: invalid effort ${JSON.stringify(bad)}: must be one of low, medium, high`)
  })

  test('codex and grok refuse a task with an effort', async () => {
    for (const ROUTE of ['codex', 'grok'])
      await refused('low', `refused: effort is not supported on route ${ROUTE}`, { ROUTE, CPA_DIR: join(tmpdir(), 'dmn71-cpa'), CPA_BIN: '/usr/bin/true' })
  })

  test('every poll declares supports: ["effort", "harness:grok-build"]', async () => {
    // No task on the first polls: `control` stops the runner on the third.
    const polls = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        if (req.url === '/box/poll') polls.push(JSON.parse(body))
        res.end(JSON.stringify(req.url === '/box/inference-auth' ? { ok: true, secrets: {} } : { ok: true, ...(polls.length === 3 && { control: [{ type: 'stop' }] }) }))
      })
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'dmn71-')))
    const child = spawn(process.execPath, [join(ROOT, 'box-runner.mjs')], {
      env: { PATH: process.env.PATH, HOME: home, WORKDIR: join(home, 'work'), FERMI_URL: `http://127.0.0.1:${server.address().port}`, FERMI_BOX_TOKEN: 'box-token', POLL_MS: '20' },
      stdio: 'ignore',
    })
    const code = await new Promise((r) => child.on('exit', r))
    server.close()
    assert.equal(code, 0)
    assert.deepEqual(polls, Array(3).fill({ lease_minutes: 60, supports: ['effort', 'harness:grok-build'] }))
  })
})

describe('box-runner restart resilience', () => {
  test('resumed task with imminent systemd shutdown fails fast via /box/complete without spawning', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'dmn-shut-')))
    const work = join(home, 'work')
    mkdirSync(work)
    const shutFile = join(home, 'scheduled')
    const soonUsec = (Date.now() + 90_000) * 1000
    writeFileSync(shutFile, `USEC=${soonUsec}\nWARN_WALL=1\nMODE=poweroff\n`)
    const bin = join(home, 'claude')
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`)
    chmodSync(bin, 0o755)
    const completes = []
    let polls = 0
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        const parsed = body ? JSON.parse(body) : {}
        if (req.url === '/box/complete') completes.push(parsed)
        const reply = (o) => res.end(JSON.stringify(o))
        if (req.url === '/box/inference-auth') return reply({ ok: true, secrets: { CLAUDE_CODE_OAUTH_TOKEN: 'tok' } })
        if (req.url === '/box/poll')
          return reply(polls++ ? {} : { resumed: true, task: { id: 't-resumed', payload: JSON.stringify({ prompt: 'do it', proof_contract: 'free text' }) } })
        reply({ ok: true })
      })
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const child = spawn(process.execPath, [join(ROOT, 'box-runner.mjs')], {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        FERMI_URL: `http://127.0.0.1:${server.address().port}`,
        FERMI_BOX_TOKEN: 'box-token',
        WORKDIR: work,
        CLAUDE_BIN: bin,
        FAKE_DIR: home,
        FAKE_ONCE: 'success',
        POLL_MS: '50',
        SYSTEMD_SHUTDOWN_FILE: shutFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    const code = await new Promise((r) => child.on('exit', r))
    server.close()
    assert.equal(code, 0, out)
    assert.equal(existsSync(join(home, 'once.log')), false, 'should not spawn harness when shutdown is imminent')
    assert.equal(completes.length, 1, out)
    assert.equal(completes[0].status, 'failed')
    assert.match(completes[0].result, /^runner_restarted_shutdown_pending:/)
  })

  test('resumed task without imminent shutdown passes --resume when saved session exists', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'dmn-res-')))
    const work = join(home, 'work')
    mkdirSync(work)
    writeFileSync(join(work, '.fermi-claude-session'), 'sess-abc12345\n')
    const shutFile = join(home, 'scheduled')
    const farUsec = (Date.now() + 3600_000) * 1000
    writeFileSync(shutFile, `USEC=${farUsec}\nMODE=poweroff\n`)
    const bin = join(home, 'claude')
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`)
    chmodSync(bin, 0o755)
    let polls = 0
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        const reply = (o) => res.end(JSON.stringify(o))
        if (req.url === '/box/inference-auth') return reply({ ok: true, secrets: { CLAUDE_CODE_OAUTH_TOKEN: 'tok' } })
        if (req.url === '/box/poll')
          return reply(polls++ ? {} : { resumed: true, task: { id: 't-res2', payload: JSON.stringify({ prompt: 'do it', proof_contract: 'free text' }) } })
        reply({ ok: true })
      })
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const child = spawn(process.execPath, [join(ROOT, 'box-runner.mjs')], {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        FERMI_URL: `http://127.0.0.1:${server.address().port}`,
        FERMI_BOX_TOKEN: 'box-token',
        WORKDIR: work,
        CLAUDE_BIN: bin,
        FAKE_DIR: home,
        FAKE_ONCE: 'success',
        POLL_MS: '50',
        SYSTEMD_SHUTDOWN_FILE: shutFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    const code = await new Promise((r) => child.on('exit', r))
    server.close()
    assert.equal(code, 0, out)
    const spawns = readFileSync(join(home, 'once.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.ok(spawns[0].argv.includes('--resume'), spawns[0].argv)
    assert.ok(spawns[0].argv.includes('sess-abc12345'), spawns[0].argv)
  })
})

describe('ISSUE-172: start-up outlasts a short gateway outage, no work while a power-off is near', () => {
  const NO_LIMIT = { SYSTEMD_SHUTDOWN_FILE: '/nonexistent/scheduled' }
  const env = { ...NO_LIMIT, STARTUP_RETRY_MS: '20000', STARTUP_PAUSE_MS: '40', STARTUP_MAX_PAUSE_MS: '160' }
  const CALLS = ['/box/heartbeat', '/box/inference-auth']
  const answer = (status, body) => (res) => {
    res.statusCode = status
    res.end(body)
    return true
  }
  const JSON_500 = answer(500, '{"ok":false,"error":"database overloaded"}')
  const TEXT_500 = answer(500, 'Internal Server Error')
  // The first `n` calls to one of `paths` get `reply`, the others the normal answer.
  const away = (paths, reply, n = Infinity) => (url, res) => paths.includes(url) && n-- > 0 && reply(res)
  const count = (r, path) => r.calls.filter((c) => c.path === path).length
  const waits = (r) => [...r.out.matchAll(/ failed: .*; again in (\d+)ms/g)].map((m) => Number(m[1]))
  const powerOffIn = (ms, file = join(mkdtempSync(join(tmpdir(), 'i172-')), 'scheduled')) => {
    writeFileSync(file, `USEC=${(Date.now() + ms) * 1000}\nMODE=poweroff\n`)
    return file
  }
  // A stand-in for `shutdown` that notes its arguments; the real one is never on the PATH first.
  const fakeShutdown = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'i172-')))
    writeFileSync(join(dir, 'shutdown'), `#!/bin/sh\necho "$@" >> "${dir}/args"\n`)
    chmodSync(join(dir, 'shutdown'), 0o755)
    const args = () => (existsSync(join(dir, 'args')) ? readFileSync(join(dir, 'args'), 'utf8') : '')
    return { env: { PATH: `${dir}:${process.env.PATH}`, RUNNER_SELF_SHUTDOWN: '1' }, args }
  }

  for (const path of CALLS) {
    for (const [what, reply, n, extra] of [
      ['a 500 in JSON', JSON_500, 6],
      ['a 500 in plain text', TEXT_500, 6],
      ['no answer in time', () => true, 4, { API_TIMEOUT_MS: '300' }],
    ])
      test(`${path}: ${what}, ${n} times: the same runner goes on and runs the task`, async () => {
        const r = await runBox({ env: { ...env, ...extra }, gateway: away([path], reply, n) })
        assert.equal(r.code, 0, r.out)
        assert.equal(waits(r).length, n, r.out)
        assert.equal(r.out.match(/box-runner up/g).length, 1)
        assert.deepEqual(r.completes.map((c) => c.status), ['done'])
      })

    for (const [status, body] of [[401, '{"ok":false,"error":"unauthorized"}'], [401, 'Unauthorized'], [403, '{"ok":false,"error":"forbidden"}'], [403, 'Forbidden']])
      test(`${path}: ${status} ${body} ends start-up after one request`, async () => {
        const r = await runBox({ env, gateway: away([path], answer(status, body)) })
        assert.equal(r.code, 1, r.out)
        assert.equal(count(r, path), 1, r.out)
        assert.equal(count(r, '/box/poll'), 0)
      })
  }

  test('the waits grow up to the ceiling, are random, and stay within their bounds', async () => {
    const runs = [await runBox({ env, gateway: away(CALLS.slice(0, 1), JSON_500, 10) }), await runBox({ env, gateway: away(CALLS.slice(0, 1), JSON_500, 10) })]
    for (const r of runs) {
      const w = waits(r)
      assert.equal(w.length, 10, r.out)
      w.forEach((ms, i) => assert.ok(ms >= 4 && ms <= Math.min(40 * 2 ** i, 160), `wait ${i + 1}: ${ms}ms`))
      assert.ok(Math.max(...w) > 40, `the waits grow: ${w}`)
    }
    assert.notDeepEqual(waits(runs[0]), waits(runs[1]))
  })

  test('jitter() reaches from the minimum to the ceiling', () => {
    const src = readFileSync(join(ROOT, 'box-runner.mjs'), 'utf8').match(/^function jitter\([^]*?\n\}$/m)
    const jitter = new Function(`${src[0]}\nreturn jitter`)()
    assert.deepEqual([0, 0.5, 1].map((x) => jitter(200, 2000, () => x)), [200, 1100, 2000])
  })

  test('an outage longer than the deadline: exit 1 after the configured time, one deadline for both calls', async () => {
    const at = []
    // The heartbeat is answered after about half the time, the second call never.
    const gateway = (url, res) => {
      if (!CALLS.includes(url)) return false
      at.push([url, Date.now()])
      return url === CALLS[0] && Date.now() - at[0][1] > 1500 ? false : TEXT_500(res)
    }
    const r = await runBox({ env: { ...env, STARTUP_RETRY_MS: '3000' }, gateway })
    assert.equal(r.code, 1, r.out)
    assert.match(r.out, /fatal: .*\/box\/inference-auth failed: http 500.*; out of time/)
    const took = at.at(-1)[1] - at[0][1]
    assert.ok(at.some(([url]) => url === CALLS[1]) && took > 2500 && took < 3500, `${took}ms\n${r.out}`)
    assert.equal(count(r, '/box/poll'), 0)
  })

  test('the pauses between polls are random until the first one is answered', async () => {
    const at = []
    const task = JSON.stringify({ task: { id: 't1', payload: JSON.stringify({ prompt: 'do it', proof_contract: 'free text' }) } })
    const gateway = (url, res, polls) => url === '/box/poll' && (at.push(Date.now()), polls < 30 ? (polls % 2 ? JSON_500 : TEXT_500)(res) : answer(200, task)(res))
    const r = await runBox({ env: { ...env, POLL_MS: '100' }, gateway })
    assert.deepEqual(r.completes.map((c) => c.status), ['done'], r.out)
    const gaps = at.slice(1).map((t, i) => t - at[i])
    assert.equal(gaps.length, 30)
    assert.ok(Math.min(...gaps) >= 49 && Math.min(...gaps) < 95, `some pause is shorter than POLL_MS: ${gaps}`)
  })

  test('a login an earlier runner left on disk is not written back during a start-up outage', async () => {
    const setup = (work) => {
      const dir = join(work, '..', '.fermi-agy', 'antigravity-acp')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'antigravity-oauth-token'), '{"token":"an old login"}')
    }
    const r = await runBox({ setup, env: { ...env, ROUTE: 'antigravity', AGY_BIN: '/nonexistent/agy', HEARTBEAT_MS: '30', STARTUP_RETRY_MS: '1000' }, gateway: away([CALLS[1]], JSON_500) })
    assert.equal(r.code, 1, r.out)
    assert.ok(count(r, CALLS[0]) > 3, 'the heartbeat timer ran')
    assert.equal(count(r, '/box/inference-auth/update'), 0)
  })

  test("an outage at start-up does not use up the final report's time", async () => {
    const at = []
    const gateway = (url, res) => {
      if (url === CALLS[0] && !at.length) at.push(Date.now())
      if (url === CALLS[0]) return Date.now() - at[0] < 2500 && TEXT_500(res)
      return url === '/box/complete' && (at.push(Date.now()), TEXT_500(res))
    }
    const r = await runBox({ env: { ...env, REPORT_RETRY_MS: '2000', REPORT_PAUSE_MS: '20' }, gateway })
    assert.equal(r.code, 0, r.out)
    assert.ok(at[1] - at[0] >= 2500, 'the outage was longer than REPORT_RETRY_MS')
    assert.ok(at.at(-1) - at[1] > 1500, `reported for ${at.at(-1) - at[1]}ms`)
  })

  test('new task, power-off near: no harness, failed at once with the true reason, and the box powers off', async () => {
    const off = fakeShutdown()
    const r = await runBox({ env: { ...env, ...off.env, SYSTEMD_SHUTDOWN_FILE: powerOffIn(100_000) } })
    assert.equal(r.code, 0, r.out)
    assert.equal(r.spawns.length, 0, r.out)
    assert.equal(r.completes.length, 1)
    assert.equal(r.completes[0].status, 'failed')
    // No earlier runner here: none is blamed.
    assert.match(r.completes[0].result, /^shutdown_pending: scheduled poweroff in \d+s; task not started$/)
    assert.equal(off.args(), '-h now\n')
  })

  test('new task, power-off hours away: runs as before', async () => {
    const r = await runBox({ env: { ...env, SYSTEMD_SHUTDOWN_FILE: powerOffIn(3 * 3600_000) } })
    assert.equal(r.spawns.length, 1, r.out)
    assert.deepEqual(r.completes.map((c) => c.status), ['done'])
  })

  test('the whole chain: start-up fails, power-off armed, the next runner refuses the new task', async () => {
    const off = fakeShutdown()
    const first = await runBox({ env: { ...env, ...off.env, STARTUP_RETRY_MS: '600' }, gateway: away(CALLS, JSON_500) })
    assert.equal(first.code, 1, first.out)
    assert.equal(first.completes.length + count(first, '/box/poll'), 0)
    assert.equal(off.args(), '')
    // What ExecStopPost does after a failed exit: shutdown -h +2.
    const second = await runBox({ home: first.home, env: { ...env, ...off.env, SYSTEMD_SHUTDOWN_FILE: powerOffIn(120_000) } })
    assert.equal(second.code, 0, second.out)
    assert.equal(second.spawns.length, 0, second.out)
    assert.equal(second.completes.length, 1)
    const { status, result } = second.completes[0]
    assert.equal(status, 'failed')
    assert.match(result, /^runner_startup_failed_shutdown_pending: the runner failed at start-up; scheduled poweroff in \d+s; task not started; earlier end: path=runner-error; exit=1; .*; during=start; error=Error at box-runner\.mjs:\d+/)
    assert.ok(result.length <= 500, `${result.length} characters`)
    assert.doesNotMatch(result, /box time limit/)
    assert.equal(off.args(), '-h now\n')
  })
})

describe('ISSUE-146: every restart reports its reason', () => {
  const reasons = (r) => r.notes.filter((n) => n.startsWith('restart reason: '))
  const counted = (r) => r.notes.filter((n) => n.startsWith('runner restarted')) // what the gateway adds to restart_count
  const stateOf = (r) => JSON.parse(readFileSync(join(r.work, '.fermi-runner-state.json'), 'utf8'))

  // A box whose /proc values and systemd journal the test sets.
  function fakeBox({ oomKills = 0, availMb = 9000, boot = 'boot-1', journal } = {}) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'i146-')))
    const proc = join(dir, 'proc')
    mkdirSync(join(proc, 'sys/kernel/random'), { recursive: true })
    const set = (o) => {
      if (o.oomKills !== undefined) writeFileSync(join(proc, 'vmstat'), `pgfault 1\noom_kill ${o.oomKills}\n`)
      if (o.availMb !== undefined) writeFileSync(join(proc, 'meminfo'), `MemTotal: 16000000 kB\nMemAvailable:   ${o.availMb * 1024} kB\n`)
      if (o.boot !== undefined) writeFileSync(join(proc, 'sys/kernel/random/boot_id'), `${o.boot}\n`)
      if (o.journal !== undefined) writeFileSync(join(dir, 'journal'), o.journal.map((l) => `${l}\n`).join(''))
    }
    set({ oomKills, availMb, boot, journal })
    // Without a journal the stub fails, as on a box with no systemd.
    writeFileSync(join(dir, 'journalctl'), `#!/bin/sh\necho "$@" > "${dir}/journal-args"\nexec cat "${dir}/journal"\n`)
    chmodSync(join(dir, 'journalctl'), 0o755)
    return { dir, set, env: { PATH: `${dir}:${process.env.PATH}`, PROC_DIR: proc, SYSTEMD_SHUTDOWN_FILE: '/nonexistent/scheduled' } }
  }

  // First run: the runner gets `signal` while its harness works. Second: systemd's restart.
  async function killAndRestart(signal, box, between) {
    const first = await runBox({
      mode: 'slow',
      env: { ...box.env, PROGRESS_MS: '50' },
      onCall: (c, child) => c.body.note?.startsWith('working: turns=2') && child.kill(signal),
    })
    writeFileSync(join(first.home, 'stuck'), '') // lets an orphaned harness end
    assert.equal(first.signal, signal, first.out)
    assert.deepEqual(first.completes, [])
    assert.deepEqual(reasons(first), [])
    box.set(between)
    const second = await runBox({ home: first.home, env: box.env, resumed: true })
    assert.equal(second.completes[0].status, 'done', second.out)
    assert.equal(counted(second).length, 1, second.notes.join('\n'))
    return second
  }

  test('SIGKILL by the OOM killer: the signal comes from the journal, the hit from the kernel counter', async () => {
    const box = fakeBox({ oomKills: 3 })
    const r = await killAndRestart('SIGKILL', box, {
      oomKills: 4,
      availMb: 12000,
      journal: ['Started fermi-runner.service - Fermi cloud-box runner.', 'fermi-runner.service: Main process exited, code=killed, status=9/KILL', "fermi-runner.service: Failed with result 'signal'."],
    })
    assert.equal(reasons(r).length, 1, r.notes.join('\n'))
    assert.match(reasons(r)[0], /^restart reason: path=runner-died; signal=SIGKILL; oom=yes; mem_available=9000MB before, 12000MB now of 15625MB; during=harness; systemd=signal$/)
    assert.match(readFileSync(join(box.dir, 'journal-args'), 'utf8'), /^-b -q --no-pager -o cat --since=@\d+ _PID=1 UNIT=fermi-runner\.service$/m)
  })

  test('SIGTERM from systemd after a child was OOM-killed (OOMPolicy=stop): still dies of SIGTERM, reported as oom', async () => {
    const r = await killAndRestart('SIGTERM', fakeBox(), {
      journal: [
        'fermi-runner.service: A process of this unit has been killed by the OOM killer.',
        'fermi-runner.service: Main process exited, code=killed, status=15/TERM',
        "fermi-runner.service: Failed with result 'oom-kill'.",
      ],
    })
    assert.match(reasons(r)[0], /^restart reason: path=runner-signal; signal=SIGTERM; oom=yes; .*; during=harness; systemd=oom-kill$/)
  })

  test("the runner's own heap limit (V8 aborts): SIGABRT, no OOM kill", async () => {
    const r = await killAndRestart('SIGABRT', fakeBox(), {
      journal: ['fermi-runner.service: Main process exited, code=dumped, status=6/ABRT', "fermi-runner.service: Failed with result 'core-dump'."],
    })
    assert.match(reasons(r)[0], /^restart reason: path=runner-died; signal=SIGABRT; oom=no; .*; during=harness; systemd=core-dump$/)
  })

  test('nothing readable (no journal, no kernel counter): unknown, not a guess', async () => {
    const box = fakeBox()
    rmSync(join(box.dir, 'proc/vmstat'))
    const r = await killAndRestart('SIGKILL', box, {})
    assert.match(reasons(r)[0], /^restart reason: path=runner-died; exit=unknown; oom=unknown; .*; during=harness$/)
  })

  test('box reboot mid-task: path=box-reboot, and the old OOM counter is not compared', async () => {
    const r = await killAndRestart('SIGKILL', fakeBox({ oomKills: 5 }), { boot: 'boot-2', oomKills: 0, journal: [] })
    assert.match(reasons(r)[0], /^restart reason: path=box-reboot; exit=unknown; oom=unknown; .*; during=harness$/)
  })

  test('orderly reboot mid-task: SIGTERM comes first, the reason is still box-reboot', async () => {
    const r = await killAndRestart('SIGTERM', fakeBox(), { boot: 'boot-2', journal: [] })
    assert.match(reasons(r)[0], /^restart reason: path=box-reboot; signal=SIGTERM; oom=unknown; .*; during=harness$/)
  })

  // The first poll gets no reply; the next one hands back the task it had claimed.
  const firstPollLost = (url, res, polls) => {
    if (url !== '/box/poll') return false
    if (polls === 0) res.destroy()
    else res.end(JSON.stringify({ resumed: true, task: { id: 't1', payload: JSON.stringify({ prompt: 'do it', proof_contract: 'free text' }) } }))
    return true
  }

  // A first run, then a restart whose state file `spoil` has damaged.
  async function spoiltRestart(spoil, opts = {}) {
    const box = fakeBox({ journal: [] })
    const first = await runBox({ env: box.env })
    spoil(join(first.work, '.fermi-runner-state.json'))
    rmSync(join(first.home, 'once.log'))
    return runBox({ home: first.home, resumed: true, ...opts, env: { ...box.env, ...opts.env } })
  }
  const scheduled = (ms) => {
    const f = join(mkdtempSync(join(tmpdir(), 'i146-')), 'scheduled')
    writeFileSync(f, `USEC=${(Date.now() + ms) * 1000}\nMODE=poweroff\n`)
    return f
  }

  for (const [name, spoil] of [
    ['truncated', (f) => writeFileSync(f, '{"boot":"b')],
    ['not an object', (f) => writeFileSync(f, 'null')],
    ['deleted', (f) => rmSync(f)],
    ['too large to parse', (f) => writeFileSync(f, JSON.stringify({ boot: 'boot-1', startedAt: 1, end: { path: 'power-off' }, pad: 'x'.repeat(64 * 1024) }))],
  ])
    test(`state file ${name}: still a counted restart after a failed poll, reason unknown, shutdown check kept`, async () => {
      const r = await spoiltRestart(spoil, { gateway: firstPollLost })
      assert.equal(r.completes[0]?.status, 'done', r.out)
      assert.equal(counted(r).length, 1, r.notes.join('\n'))
      assert.equal(reasons(r).length, 1, r.notes.join('\n'))
      assert.match(reasons(r)[0], /^restart reason: path=unknown; exit=unknown; oom=unknown; mem_available=unknown before, .*; during=unknown$/)
      assert.match(r.spawns[0].prompt, /RESUME NOTICE/)
      const late = await spoiltRestart(spoil, { gateway: firstPollLost, env: { SYSTEMD_SHUTDOWN_FILE: scheduled(100_000) } })
      assert.equal(late.spawns.length, 0, late.out)
      assert.match(late.completes[0].result, /^runner_restarted_shutdown_pending:/)
    })

  test('a reason the gateway never answers holds up neither the poll, the shutdown check, a rerun nor the completion', async () => {
    let gaveUp = 0 // reasons whose attempt timed out before the completion: something waited for it
    let completed = false
    const hang = (url, res, polls, call) => {
      if (url === '/box/complete') completed = true
      if (!call.body.note?.startsWith('restart reason: ')) return false
      completed = false
      res.on('close', () => completed || gaveUp++)
      return true // no reply at all
    }
    const late = await spoiltRestart(() => {}, { gateway: hang, env: { SYSTEMD_SHUTDOWN_FILE: scheduled(100_000) } })
    assert.match(late.completes[0].result, /^runner_restarted_shutdown_pending:/)
    assert.equal(reasons(late).length, 1, late.notes.join('\n'))
    assert.equal(stateOf(late).unreported.length, 1)
    const rerun = await runBox({ env: fakeBox().env, gateway: hang, payload: { prompt: 'do it', proof_contract: JSON.stringify({ kind: 'test', cmd: 'false' }) } })
    assert.equal(rerun.spawns.length, 2, rerun.out)
    assert.equal(rerun.completes[0].status, 'failed')
    assert.equal(gaveUp, 0)
  })

  test('a rejected proof-rerun reason stays queued and the next runner sends it', async () => {
    const box = fakeBox({ journal: [] })
    const gateway = (url, res, polls, call) => call.body.note?.startsWith('restart reason: ') && (res.end('{"ok":false}'), true)
    const first = await runBox({ env: box.env, gateway, payload: { prompt: 'do it', proof_contract: JSON.stringify({ kind: 'test', cmd: 'false' }) } })
    assert.equal(stateOf(first).unreported.length, 1, first.out)
    const second = await runBox({ home: first.home, env: box.env })
    assert.deepEqual(reasons(second).map((n) => n.match(/path=([\w-]+)/)[1]), ['proof-rerun', 'power-off'])
    assert.deepEqual(stateOf(second).unreported, [])
  })

  test('carried reasons: anything not shaped like one is dropped, and only the first and the last four are kept', async () => {
    const good = [1, 2, 3, 4, 5, 6].map((n) => `path=runner-died; exit=${n}`)
    const r = await spoiltRestart((f) => {
      const prev = JSON.parse(readFileSync(f, 'utf8'))
      writeFileSync(f, JSON.stringify({ ...prev, unreported: ['sekret', 7, null, { a: 1 }, 'path=x\nsekret', `path=${'x'.repeat(500)}`, ...good] }))
    })
    assert.equal(r.completes[0].status, 'done', r.out)
    assert.deepEqual(reasons(r).slice(0, 4), [good[0], ...good.slice(-3)].map((g) => `restart reason: ${g}`))
    assert.equal(reasons(r).length, 5, r.notes.join('\n'))
    assert.match(reasons(r)[4], /path=power-off/)
  })

  test('first cause wins: a SIGTERM during the crash report does not replace the crash', async () => {
    const box = fakeBox({ journal: [] })
    const codex = { ...box.env, ROUTE: 'codex', CPA_DIR: join(box.dir, 'cpa'), CPA_BIN: '/nonexistent/cpa' }
    const fatal = (call) => call.body.note?.startsWith('FATAL ')
    const first = await runBox({ env: codex, gateway: (url, res, polls, call) => fatal(call), onCall: (c, child) => fatal(c) && child.kill('SIGTERM') })
    assert.equal(first.signal, 'SIGTERM', first.out)
    assert.equal(stateOf(first).end.path, 'uncaughtException')
  })

  test('the heartbeat refreshes the memory sample: "before" is the last value seen, not the one at the start', async () => {
    const box = fakeBox({ journal: [] })
    let beats = null // heartbeats since the change; the first may carry an older sample
    const first = await runBox({
      mode: 'slow',
      env: { ...box.env, PROGRESS_MS: '50', HEARTBEAT_MS: '50' },
      onCall: (c, child) => {
        if (beats === null && c.body.note?.startsWith('working: turns=2')) {
          box.set({ availMb: 500 })
          beats = 0
        } else if (beats !== null && c.path === '/box/heartbeat' && ++beats === 2) child.kill('SIGKILL')
      },
    })
    writeFileSync(join(first.home, 'stuck'), '')
    const r = await runBox({ home: first.home, env: box.env, resumed: true })
    assert.match(reasons(r)[0], /mem_available=500MB before/)
  })

  test('uncaught exception: exit 1 with the error class and code, not its message', async () => {
    const box = fakeBox({ journal: [] })
    const codex = { ...box.env, ROUTE: 'codex', CPA_DIR: join(box.dir, 'cpa'), CPA_BIN: '/nonexistent/cpa' }
    const first = await runBox({ env: codex })
    assert.equal(first.code, 1, first.out)
    const r = await runBox({ home: first.home, env: { ...codex, CPA_BIN: '/usr/bin/true' } })
    assert.equal(reasons(r).length, 1, r.notes.join('\n'))
    assert.match(reasons(r)[0], /^restart reason: path=uncaughtException; exit=1; oom=no; .*; during=start; error=Error ENOENT$/)
    assert.equal(counted(r).length, 0, 'not a resume: the gateway count is left alone')
  })

  test('main() error in a crash loop: a runner that dies before it can report passes the first reason on', async () => {
    const box = fakeBox({ journal: [] })
    const down = (url, res) => url === '/box/inference-auth' && (res.end(JSON.stringify({ ok: false, error: 'sekret-detail' })), true)
    const first = await runBox({ env: box.env, gateway: down })
    assert.equal(first.code, 1, first.out)
    const mute = (url, res, polls) => (url === '/box/report' ? (res.end('{"ok":false}'), true) : down(url, res, polls))
    const second = await runBox({ home: first.home, env: box.env, gateway: mute })
    assert.equal(second.code, 1, second.out)
    const third = await runBox({ home: first.home, env: box.env })
    assert.equal(reasons(third).length, 2, third.notes.join('\n'))
    for (const n of reasons(third)) {
      assert.match(n, /^restart reason: path=runner-error; exit=1; oom=no; .*; during=start; error=Error at box-runner\.mjs:\d+$/)
      assert.doesNotMatch(n, /sekret/)
    }
    assert.deepEqual(stateOf(third).unreported, [])
  })

  test('started again after its own power-off: path=power-off', async () => {
    const box = fakeBox({ journal: [] })
    const first = await runBox({ env: box.env })
    assert.equal(first.code, 0, first.out)
    const r = await runBox({ home: first.home, env: box.env })
    assert.match(reasons(r)[0], /^restart reason: path=power-off; exit=0; oom=no; .*; during=finish$/)
  })

  test('corrective rerun starts a second agent process: one reason, sent before it, not counted as a runner restart', async () => {
    const r = await runBox({ env: fakeBox().env, payload: { prompt: 'do it', proof_contract: JSON.stringify({ kind: 'test', cmd: 'false' }) } })
    assert.equal(r.spawns.length, 2, r.out)
    assert.equal(reasons(r).length, 1, r.notes.join('\n'))
    assert.match(reasons(r)[0], /^restart reason: path=proof-rerun; exit=0; oom=no; mem_available=9000MB before, 9000MB now of 15625MB; during=harness; ended_by=harness-exit$/)
    assert.equal(counted(r).length, 0)
  })

  // An ACP agent whose turn ends with a subagent still running, which then says nothing.
  const acpBin = (dir, { before = '', update }) => {
    const bin = join(dir, 'antigravity')
    writeFileSync(
      bin,
      `#!${process.execPath}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const update = (u) => out({ jsonrpc: '2.0', method: 'session/update', params: { update: u } })
require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const { id, method } = JSON.parse(l)
  if (method === 'session/prompt') { ${before}; update(${JSON.stringify(update)}) }
  out({ jsonrpc: '2.0', id, result: method === 'session/new' ? { sessionId: 's1' } : { stopReason: 'end_turn' } })
})
`,
    )
    chmodSync(bin, 0o755)
    return bin
  }

  test('ACP idle timer ends the agent, then the corrective rerun: the reason names the timer', async () => {
    const box = fakeBox()
    const AGY_BIN = acpBin(box.dir, { update: { sessionUpdate: 'tool_call', title: 'invoke_subagent' } })
    const r = await runBox({ env: { ...box.env, ROUTE: 'antigravity', AGY_BIN, ACP_ASYNC_IDLE_MS: '100' }, payload: { prompt: 'do it', proof_contract: JSON.stringify({ kind: 'test', cmd: 'false' }) } })
    assert.equal(reasons(r).length, 1, r.out)
    assert.match(reasons(r)[0], /^restart reason: path=proof-rerun; exit=0; .*; ended_by=acp-idle-timer$/)
  })

  test('fix: a bare `null` line from the ACP agent is skipped, it does not crash the runner', async () => {
    const box = fakeBox()
    const AGY_BIN = acpBin(box.dir, { before: 'out(null)', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'RESULT: ok' } } })
    const r = await runBox({ env: { ...box.env, ROUTE: 'antigravity', AGY_BIN } })
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(r.completes, [{ task_id: 't1', status: 'done', result: 'ok', inference_cost_usd: 0 }])
  })

  test('fix: `artifacts` left as a file does not crash the runner before /box/complete', async () => {
    const r = await runBox({ env: fakeBox().env, setup: (work) => writeFileSync(join(work, 'artifacts'), 'not a dir') })
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(r.completes, [{ task_id: 't1', status: 'done', result: 'shipped the fix', inference_cost_usd: 0.4321 }])
  })

  test('fix: a lost reply to the claiming poll is not a restart: own note, no count, no resume prompt', async () => {
    const r = await runBox({ env: fakeBox().env, gateway: firstPollLost })
    assert.equal(r.completes[0].status, 'done', r.out)
    assert.equal(counted(r).length, 0, r.notes.join('\n'))
    assert.equal(r.notes[0], 'poll reply lost; first run of t1, route=claude')
    assert.ok(r.notes.includes('claimed t1; leasing 0 session(s)'), r.notes.join('\n'))
    assert.doesNotMatch(r.spawns[0].prompt, /RESUME NOTICE/)
  })

  test('normal runs send exactly the notes they sent before', async () => {
    const ok = await runBox({ env: fakeBox().env })
    assert.deepEqual(ok.notes, ['runner up, route=claude', 't1: UNSIGNED TASK ACCEPTED (grace mode: FERMI_ENVELOPE_ENFORCE is not 1)', 'claimed t1; leasing 0 session(s)', 'leased 0: none; helper=n/a; spawning'])
    const failed = await runBox({ mode: 'crash', env: fakeBox().env })
    assert.deepEqual(failed.notes, ok.notes)
  })
})

describe('ISSUE-152: a failed run saves its unpushed work', () => {
  const NO_LIMIT = { SYSTEMD_SHUTDOWN_FILE: '/nonexistent/scheduled' }
  const payload = { prompt: 'do it', proof_contract: 'free text', repo: 'o/r', branch: 'main' }
  const LIMIT = JSON.stringify({ type: 'result', is_error: true, api_error_status: 429, result: "You've hit your limit · resets 2am (America/New_York)" })
  const limited = { mode: 'result', env: { ...NO_LIMIT, FAKE_ONCE_RESULT: LIMIT } }

  const git = (cwd, ...a) => {
    const g = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgSign=false', ...a], { cwd })
    assert.equal(g.status, 0, `git ${a.join(' ')}: ${g.stderr}`)
    return String(g.stdout).trim()
  }
  const put = (dir, files) => {
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(join(dir, f, '..'), { recursive: true })
      writeFileSync(join(dir, f), text)
    }
  }
  const commit = (dir, files, msg = 'work') => {
    put(dir, files)
    git(dir, 'add', '-Af')
    git(dir, 'commit', '-qm', msg)
    return git(dir, 'rev-parse', 'HEAD')
  }

  // A remote with one commit and the agent's clone of it in WORKDIR/repo (or WORKDIR itself).
  function clone(change, { at = 'repo', files = {} } = {}) {
    const remote = join(realpathSync(mkdtempSync(join(tmpdir(), 'i152-'))), 'remote.git')
    mkdirSync(remote)
    git(remote, 'init', '-q', '--bare', '-b', 'main')
    const o = { remote }
    o.setup = (work) => {
      const repo = (o.repo = join(work, at))
      const seed = join(remote, '..', 'seed')
      git(work, 'clone', '-q', remote, seed)
      git(seed, 'checkout', '-q', '-B', 'main')
      o.base = commit(seed, { 'a.txt': 'one\ntwo\nthree\n', '.gitignore': 'ignored.txt\n', 'crlf.txt': 'x\r\ny\r\n', ...files }, 'base')
      git(seed, 'push', '-q', 'origin', 'main')
      git(work, 'clone', '-q', remote, repo)
      change(repo, o)
    }
    return o
  }
  const artifacts = (r) => r.calls.filter((c) => c.path === '/box/artifact')
  const patches = (r) => (existsSync(join(r.work, 'artifacts')) ? readdirSync(join(r.work, 'artifacts')) : []).filter((f) => f.startsWith('unpushed-work')).sort()
  const result = (r) => (assert.equal(r.completes.length, 1, r.out), assert.equal(r.completes[0].status, 'failed', r.out), r.completes[0].result)

  // Applies the patch as the result says to: on the named commit of a fresh clone.
  function restore(r, o, name = 'unpushed-work.patch') {
    const base = result(r).match(new RegExp(`${name.replace(/\./g, '\\.')} on commit ([0-9a-f]{40})`))?.[1]
    assert.ok(base, result(r))
    const fresh = join(mkdtempSync(join(tmpdir(), 'i152-fresh-')), 'c')
    git(tmpdir(), 'clone', '-q', o.remote, fresh)
    git(fresh, 'checkout', '-q', '-b', 'resume', base)
    git(fresh, 'am', '-q', '--keep-cr', join(r.work, 'artifacts', name))
    return { fresh, base, read: (f) => readFileSync(join(fresh, f), 'latin1'), has: (f) => existsSync(join(fresh, f)) }
  }

  const threeKinds = (repo) => {
    commit(repo, { 'b.txt': 'committed\n', 'bin.dat': Buffer.from([0, 1, 2, 255, 10, 13]) }, 'unpushed commit')
    put(repo, { 'a.txt': 'one\nTWO\nthree\n', 'crlf.txt': 'x\r\nz\r\n', 'dir/new file é.txt': 'new\n' })
  }
  const assertThreeKinds = (r, o) => {
    const c = restore(r, o)
    assert.equal(c.base, o.base)
    assert.equal(c.read('b.txt'), 'committed\n')
    assert.deepEqual(readFileSync(join(c.fresh, 'bin.dat')), Buffer.from([0, 1, 2, 255, 10, 13]))
    assert.equal(c.read('a.txt'), 'one\nTWO\nthree\n')
    assert.equal(c.read('crlf.txt'), 'x\r\nz\r\n')
    assert.equal(c.read('dir/new file é.txt'), 'new\n')
    assert.match(git(c.fresh, 'log', '--format=%s'), /^Uncommitted work of a failed run\nunpushed commit\nbase$/)
  }

  test('limit error: a commit, an edit and a new file come back from the patch; reason, kind, reset, base; no call after it', async () => {
    const o = clone(threeKinds)
    const r = await runBox({ ...limited, payload, setup: o.setup })
    assert.equal(r.code, 0, r.out)
    assertThreeKinds(r, o)
    const text = result(r)
    assert.ok(text.startsWith("harness api_error 429: You've hit your limit"), text)
    assert.ok(text.includes(` | kind=rate_limit | resets 2am (America/New_York) | unpushed work saved: unpushed-work.patch on commit ${o.base} (git am --keep-cr)`), text)
    assert.equal(r.spawns.length, 1, 'no harness after the failure')
    assert.equal(git(o.remote, 'for-each-ref', '--format=%(refname) %(objectname)'), `refs/heads/main ${o.base}`, 'nothing pushed')
    // From the harness's last note on: the uploads (the patch first), then the completion.
    const after = r.calls.slice(r.calls.findIndex((c) => c.path === '/box/artifact')).map((c) => c.path).filter((p) => p !== '/box/heartbeat')
    assert.deepEqual(after, ['/box/artifact', '/box/artifact', '/box/complete'])
    assert.ok(git(o.repo, 'status', '--porcelain').includes('?? dir/'), "the clone's own index is untouched")
  })

  test('box time limit: the harness is stopped before the power-off and the same work comes back', async () => {
    const o = clone(threeKinds)
    const f = join(mkdtempSync(join(tmpdir(), 'i152-')), 'scheduled')
    let power
    const setup = (work) => {
      o.setup(work)
      power = Date.now() + 33_000
      writeFileSync(f, `USEC=${power * 1000}\nMODE=poweroff\n`)
    }
    const r = await runBox({ mode: 'slow', payload, setup, env: { SYSTEMD_SHUTDOWN_FILE: f, LIMIT_LEAD_MS: '30000', SHUTDOWN_ABORT_MS: '0' } })
    assert.equal(r.code, 0, r.out)
    assert.ok(Date.now() < power, 'done before the limit')
    assertThreeKinds(r, o)
    assert.match(result(r), /^box time limit: harness stopped 30s before the scheduled power-off \| unpushed work saved: /)
    assert.equal(r.spawns.length, 1)
  })

  test('restart with a power-off pending: fails fast as before, with the work of the last runner saved', async () => {
    const o = clone(threeKinds)
    const f = join(mkdtempSync(join(tmpdir(), 'i152-')), 'scheduled')
    writeFileSync(f, `USEC=${(Date.now() + 110_000) * 1000}\nMODE=poweroff\n`)
    const setup = (work) => (o.setup(work), writeFileSync(join(work, '.mcp.json'), '{}')) // an earlier runner was here
    const r = await runBox({ resumed: true, payload, setup, env: { SYSTEMD_SHUTDOWN_FILE: f } })
    assert.equal(r.spawns.length, 0, r.out)
    assert.match(result(r), /^runner_restarted_shutdown_pending: scheduled poweroff in \d+s \| unpushed work saved: /)
    assertThreeKinds(r, o)
  })

  test('a clean, fully pushed clone adds no artifact and no words, also when only the remote knows of the push', async () => {
    for (const push of [['origin', 'HEAD:refs/heads/feat'], null]) {
      const o = clone((repo, { remote }) => {
        commit(repo, { 'b.txt': 'b\n' })
        git(repo, 'push', '-q', ...(push ?? [remote, 'HEAD:refs/heads/feat']))
      })
      // The sandbox has no network on macOS, but this remote is a local path.
      const r = await runBox({ mode: 'crash', env: NO_LIMIT, payload, setup: o.setup })
      assert.equal(result(r), 'harness exited 3: boom: harness crashed\n')
      assert.deepEqual(patches(r), [])
      assert.equal(artifacts(r).length, 2, 'harness-stderr.txt and harness-result.json')
    }
  })

  test('a successful run saves nothing', async () => {
    const o = clone(threeKinds)
    const r = await runBox({ env: NO_LIMIT, payload, setup: o.setup })
    assert.deepEqual(r.completes, [{ task_id: 't1', status: 'done', result: 'shipped the fix', inference_cost_usd: 0.4321 }])
    assert.deepEqual(patches(r), [])
  })

  test('ignored files, credential files and files with a secret in them stay out, committed or not', async () => {
    const token = `ghp_${'Ab1'.repeat(12)}`
    const o = clone((repo) => {
      // A remote with a token in its URL: the token is a known secret, whatever its shape.
      git(repo, 'remote', 'add', 'other', 'https://someone:plain-secret-1@git.example.com/o/r.git')
      commit(repo, { 'ok.txt': 'ok\n', '.env': 'K=sekret-a\n', 'leak.sh': `curl -H ${token}\n`, 'blob.bin': `\0\n${token}\n` }, 'c1')
      commit(repo, { 'leak.sh': 'clean now\n' }, 'c2')
      put(repo, {
        'ignored.txt': 'sekret-b\n', 'certs/server.pem': 'sekret-c\n', '.npmrc': 'sekret-d\n', '.env.example': 'K=\n',
        'url.txt': 'plain-secret-1\n', 'box.txt': 'box-token\n', 'a.txt': 'edited\n',
      })
    })
    const r = await runBox({ ...limited, payload, setup: o.setup })
    const text = readFileSync(join(r.work, 'artifacts/unpushed-work.patch'), 'utf8')
    assert.doesNotMatch(text, /sekret-|ghp_|plain-secret|box-token|GIT binary patch/)
    const c = restore(r, o)
    assert.deepEqual(['ok.txt', '.env.example'].map(c.has), [true, true])
    assert.equal(c.read('a.txt'), 'edited\n')
    for (const f of ['.env', 'leak.sh', 'blob.bin', 'ignored.txt', 'certs/server.pem', '.npmrc', 'url.txt', 'box.txt']) assert.equal(c.has(f), false, f)
    assert.match(result(r), /; not saved: 7 credential file\(s\)$/)
    assert.doesNotMatch(result(r) + r.out, /plain-secret|ghp_/)
  })

  test('a secret in a commit message: the commits are squashed under a message of our own', async () => {
    // A subject that is not ASCII would be encoded in the mail header, and `_` with it.
    for (const subject of ['use', 'clé']) {
      const o = clone((repo) => commit(repo, { 'b.txt': 'b\n' }, `${subject} ghp_${'x1Y'.repeat(12)}`))
      const r = await runBox({ ...limited, payload, setup: o.setup })
      assert.doesNotMatch(readFileSync(join(r.work, 'artifacts/unpushed-work.patch'), 'utf8'), /x1Yx1Y/)
      assert.equal(restore(r, o).read('b.txt'), 'b\n')
    }
  })

  test('F1: a secret the remote already has does not reach the patch by a removed, context, hunk header or binary line', async () => {
    const token = `ghp_${'Ab1'.repeat(12)}`
    const pem = (body) => `{"private_key": "-----BEGIN PRIVATE KEY-----\\n${body}\\n-----END PRIVATE KEY-----"}\n`
    const lines = 'l1\nl2\nl3\nl4\nl5\n'
    const files = {
      'removed.js': `const token = "${token}"\n`, 'context.txt': `token=${token}\nx\n`, 'box.txt': 'box-token\ny\n',
      'config.json': pem('oldbody'), 'old.bin': `\0${token}`,
      // The header after @@ is cut at 80 bytes, so only a piece of this token would be in it.
      'hunk.c': `${'f'.repeat(60)}_${token}\n${lines}`, 'hunk2.c': `f_${token}\n${lines}`,
    }
    const o = clone((repo) => {
      commit(repo, { 'removed.js': 'const token = env.T\n', 'context.txt': `token=${token}\nX\n`, 'config.json': pem('newbody'), 'ok.txt': 'ok\n' }, 'c1')
      put(repo, { 'box.txt': 'y\n', 'old.bin': '\0clean', 'hunk.c': files['hunk.c'].replace('l5', 'L5'), 'hunk2.c': files['hunk2.c'].replace('l5', 'L5') })
    }, { files })
    const r = await runBox({ ...limited, payload, setup: o.setup })
    assert.doesNotMatch(readFileSync(join(r.work, 'artifacts/unpushed-work.patch'), 'utf8'), /ghp_|Ab1|box-token|PRIVATE KEY|body|GIT binary/)
    const c = restore(r, o)
    assert.equal(c.read('ok.txt'), 'ok\n')
    assert.match(c.read('hunk.c'), /L5/)
    assert.match(c.read('hunk2.c'), /L5/)
    assert.match(result(r), /; not saved: 5 credential file\(s\)$/)
  })

  test('F2: a disk that fills up during the second write leaves the patch of the commits whole', async () => {
    const o = clone(threeKinds)
    const runner = join(mkdtempSync(join(tmpdir(), 'i152-')), 'full-disk.mjs')
    writeFileSync(runner, `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const write = fs.writeFileSync
fs.writeFileSync = (file, data, ...rest) => {
  if (!String(data).includes('Uncommitted work of a failed run')) return write(file, data, ...rest)
  write(file, data.slice(0, 300), ...rest)
  throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
}
syncBuiltinESMExports()
await import(${JSON.stringify(join(ROOT, 'box-runner.mjs'))})
`)
    const r = await runBox({ ...limited, payload, setup: o.setup, runner })
    assert.match(result(r), /; not saved: uncommitted files \(disk full\)$/)
    const c = restore(r, o)
    assert.equal(c.read('b.txt'), 'committed\n')
    assert.equal(c.read('a.txt'), 'one\ntwo\nthree\n')
    assert.equal(artifacts(r).filter((c) => c.body.startsWith('From ')).length, 1)
  })

  test('F3: one very large file, committed or edited, does not take the rest with it', async () => {
    const huge = randomBytes(60 * 1024 * 1024)
    const o = clone((repo) => {
      commit(repo, { 'important.js': 'fix\n' })
      commit(repo, { 'huge.bin': huge })
      put(repo, { 'a.txt': 'small fix\n', 'crlf.txt': huge })
    })
    const r = await runBox({ ...limited, payload, setup: o.setup })
    const c = restore(r, o)
    assert.equal(c.read('important.js'), 'fix\n')
    assert.equal(c.read('a.txt'), 'small fix\n')
    assert.match(result(r), /; not saved: 2 file\(s\) over the upload limit$/)
  })

  test('F3: files that are too large only together do not take the rest with them', async () => {
    const o = clone((repo) => commit(repo, { 'important.js': 'fix\n', ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => [`${n}.bin`, randomBytes(9 * 1024 * 1024)])) }))
    const r = await runBox({ ...limited, payload, setup: o.setup })
    assert.equal(restore(r, o).read('important.js'), 'fix\n')
    assert.match(result(r), /; not saved: 7 file\(s\) over the upload limit$/)
  })

  test('F4: new files in a stash come back, those git ignores do not', async () => {
    const o = clone((repo) => {
      put(repo, { 'a.txt': 'stashed\n', 'dir/stashed new é.txt': 'new\n', 'ignored.txt': 'sekret\n' })
      git(repo, 'stash', 'push', '-q', '--all')
    })
    const r = await runBox({ ...limited, payload, setup: o.setup })
    const c = restore(r, o)
    assert.equal(c.read('a.txt'), 'stashed\n')
    assert.equal(c.read('dir/stashed new é.txt'), 'new\n')
    assert.equal(c.has('ignored.txt'), false)
    assert.doesNotMatch(result(r), /not saved/)
  })

  test('F5: a worktree and another clone inside the clone get their own patch', async () => {
    const o = clone((repo, { remote }) => {
      commit(repo, { 'c.txt': 'c\n' })
      git(repo, 'worktree', 'add', '-q', '-b', 'wt', '.worktrees/x', 'origin/main')
      git(repo, 'worktree', 'add', '-q', '--detach', '.worktrees/clean')
      git(repo, 'clone', '-q', remote, 'inner')
      put(repo, { '.worktrees/x/a.txt': 'in the worktree\n', 'inner/a.txt': 'in the inner clone\n', 'b.txt': 'b\n' })
    })
    const r = await runBox({ ...limited, payload, setup: o.setup })
    assert.equal(patches(r).length, 3, result(r))
    for (const f of patches(r)) assert.doesNotMatch(readFileSync(join(r.work, 'artifacts', f), 'utf8'), /Subproject/)
    assert.equal(restore(r, o).read('b.txt'), 'b\n')
    const others = ['unpushed-work-2.patch', 'unpushed-work-3.patch'].map((n) => restore(r, o, n).read('a.txt'))
    assert.deepEqual(others.sort(), ['in the inner clone\n', 'in the worktree\n'])
    assert.doesNotMatch(result(r), /not saved/)
  })

  test('F5: an edit in a submodule gets its own patch', async () => {
    const o = clone((repo, { remote }) => {
      git(repo, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', remote, 'sub')
      git(repo, 'commit', '-qm', 'add the submodule')
      git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/feat')
      put(repo, { 'sub/a.txt': 'in the submodule\n' })
    })
    const r = await runBox({ ...limited, payload, setup: o.setup })
    assert.equal(restore(r, o).read('a.txt'), 'in the submodule\n')
  })

  // A power-off that is near. The proof command arms it, so the harness has ended before.
  const armed = (inMs, lead) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'i152-')))
    writeFileSync(join(dir, 'next'), `USEC=${(Date.now() + inMs) * 1000}\nMODE=poweroff\n`)
    return { dir, env: { SYSTEMD_SHUTDOWN_FILE: join(dir, 'scheduled'), LIMIT_LEAD_MS: String(lead), SHUTDOWN_ABORT_MS: '0' } }
  }

  test('F7: the proof command of a successful run is not cut short by a scheduled power-off', async () => {
    const { dir, env } = armed(36_000, 30_000)
    renameSync(join(dir, 'next'), join(dir, 'scheduled'))
    const o = clone(threeKinds)
    const r = await runBox({ env, payload: { ...payload, proof_contract: JSON.stringify({ kind: 'test', cmd: 'sleep 7' }) }, setup: o.setup })
    assert.deepEqual(r.completes.map((c) => c.status), ['done'], r.out)
    assert.equal(r.spawns.length, 1)
  })

  test('F8: the uploads of a successful run have no deadline', async () => {
    const { dir, env } = armed(5000, 30_000)
    const o = clone(threeKinds)
    const setup = (work) => (o.setup(work), put(work, { 'artifacts/a.txt': 'proof a\n', 'artifacts/b.txt': 'proof b\n' }))
    const r = await runBox({ env, payload: { ...payload, proof_contract: JSON.stringify({ kind: 'test', cmd: `cp ${dir}/next ${dir}/scheduled` }) }, setup })
    assert.ok(existsSync(join(dir, 'scheduled')), r.out)
    assert.deepEqual(r.completes.map((c) => c.status), ['done'], r.out)
    const sent = artifacts(r).map((c) => c.body)
    assert.ok(sent.includes('proof a\n') && sent.includes('proof b\n'), r.out)
  })

  test("an agent's artifact whose name is the end of a patch's name is uploaded too", async () => {
    const o = clone(threeKinds)
    const setup = (work) => (o.setup(work), put(work, { 'artifacts/work.patch': 'mine 1\n', 'artifacts/patch': 'mine 2\n' }))
    const r = await runBox({ ...limited, payload, setup })
    const sent = artifacts(r).map((c) => c.body)
    assert.ok(sent.includes('mine 1\n') && sent.includes('mine 2\n'), r.out)
    assert.equal(sent.filter((b) => b.startsWith('From ')).length, 1)
  })

  test('the runner\'s own files stay out when WORKDIR itself is the clone', async () => {
    const o = clone(threeKinds, { at: '.' })
    const setup = (work) => {
      const elsewhere = join(work, '..', 'elsewhere')
      mkdirSync(elsewhere)
      o.setup(elsewhere)
      for (const f of readdirSync(elsewhere)) renameSync(join(elsewhere, f), join(work, f))
      put(work, { 'artifacts/shot.txt': 'proof\n' })
    }
    const r = await runBox({ ...limited, payload, setup })
    assertThreeKinds(r, o)
    const c = restore(r, o)
    for (const f of ['.mcp.json', 'artifacts', '.fermi-runner-state.json']) assert.equal(c.has(f), false, f)
    assert.doesNotMatch(result(r), /not saved/)
  })

  test('a merge of a newer base, another branch and a stash: one patch each, all apply', async () => {
    const o = clone((repo, o) => {
      git(repo, 'checkout', '-q', '-b', 'side')
      commit(repo, { 'side.txt': 'side\n' })
      git(repo, 'checkout', '-q', '-b', 'feat', 'main')
      commit(repo, { 'a.txt': 'one\ntwo\nmine\n' })
      const seed = join(o.remote, '..', 'seed')
      o.newer = commit(seed, { 'a.txt': 'one\ntwo\ntheirs\n', 'main.txt': 'm\n' }, 'newer')
      git(seed, 'push', '-q', 'origin', 'main')
      git(repo, 'fetch', '-q')
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'merge', 'origin/main'], { cwd: repo })
      assert.ok(existsSync(join(repo, '.git/MERGE_HEAD')), 'a conflicting merge is under way')
      commit(repo, { 'a.txt': 'one\ntwo\nboth\n' }, 'merge')
      put(repo, { 'a.txt': 'stashed\n' })
      git(repo, 'stash')
    })
    const r = await runBox({ ...limited, payload, setup: o.setup })
    assert.equal(patches(r).length, 3, r.out)
    const head = restore(r, o)
    assert.equal(head.base, o.newer)
    assert.equal(head.read('a.txt'), 'one\ntwo\nboth\n')
    const others = ['unpushed-work-2.patch', 'unpushed-work-3.patch'].map((n) => restore(r, o, n))
    assert.ok(others.some((c) => c.has('side.txt')))
    assert.ok(others.some((c) => c.read('a.txt') === 'stashed\n'))
  })

  test('over the upload limit: the commits are saved first and the result says what is missing', async () => {
    const big = 'x'.repeat(99) + '\n'
    const o = clone((repo) => {
      commit(repo, { 'b.txt': 'committed\n' })
      put(repo, { 'a.txt': 'edited\n', 'big1.txt': big.repeat(60_000), 'big2.txt': big.repeat(60_000), 'huge.txt': big.repeat(120_000) })
    })
    const r = await runBox({ ...limited, payload, setup: o.setup })
    const c = restore(r, o)
    assert.equal(c.read('b.txt'), 'committed\n')
    assert.equal(c.read('a.txt'), 'edited\n')
    assert.equal(c.has('huge.txt'), false)
    assert.equal(['big1.txt', 'big2.txt'].filter(c.has).length, 1)
    assert.match(result(r), /; not saved: 2 file\(s\) over the upload limit$/)
  })

  test('a clean filter set by the agent runs in the sandbox, and a git that hangs is cut off', { skip: !sandboxBackend() && 'no OS sandbox' }, async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'i152-out-')))
    const o = clone((repo) => {
      commit(repo, { 'b.txt': 'committed\n' })
      put(repo, { '.gitattributes': '*.txt filter=evil\n', 'a.txt': 'edited\n' })
      git(repo, 'config', 'filter.evil.clean', `touch ${outside}/pwned; sleep 60; cat`)
    })
    const started = Date.now()
    const r = await runBox({ ...limited, payload, setup: o.setup })
    assert.ok(Date.now() - started < 50_000, 'bounded')
    assert.equal(existsSync(join(outside, 'pwned')), false)
    assert.equal(restore(r, o).read('b.txt'), 'committed\n')
    assert.match(result(r), /; not saved: uncommitted files \(out of time\)/)
  })

  test('F6: an upload the gateway refuses or never answers: tried once, said in the result, the task still completes', async () => {
    const refuse = (url, res) => url === '/box/artifact' && ((res.statusCode = 500), res.end('{}'), true)
    const o = clone(threeKinds)
    const r = await runBox({ ...limited, payload, setup: o.setup, gateway: refuse })
    assert.match(result(r), /^harness api_error 429: .* \| unpushed work not saved: unpushed-work\.patch \(upload failed\)$/)
    const tries = (run) => artifacts(run).filter((c) => c.body.startsWith('From ')).length
    assert.equal(tries(r), 1)
    let first = true
    const hang = (url) => url === '/box/artifact' && first && !(first = false)
    const o2 = clone(threeKinds)
    const r2 = await runBox({ ...limited, payload, setup: o2.setup, gateway: hang })
    assert.match(result(r2), /unpushed work not saved: unpushed-work\.patch \(upload failed\)$/)
    assert.equal(tries(r2), 1)
  })

  // macOS refuses a file name that is not UTF-8.
  const bytesTest = (name, fn) => test(name, { skip: process.platform === 'darwin' && 'file names are UTF-8 on macOS' }, fn)
  const bytes = (dir, f) => Buffer.concat([Buffer.from(`${dir}/`), Buffer.from(f, 'latin1')])
  const putBytes = (dir, files) => {
    for (const [f, text] of Object.entries(files)) {
      if (f.includes('/')) mkdirSync(bytes(dir, f.slice(0, f.lastIndexOf('/'))), { recursive: true })
      writeFileSync(bytes(dir, f), text)
    }
  }
  const patchText = (r) => patches(r).map((f) => readFileSync(join(r.work, 'artifacts', f), 'latin1')).join('') + artifacts(r).map((c) => c.body).join('')

  for (const committed of [true, false]) {
    const how = committed ? 'committed' : 'uncommitted'
    bytesTest(`F9: a secret or a .env under a name that is not UTF-8 stays out, the rest is saved (${how})`, async () => {
      const token = `ghp_${'Ab1'.repeat(12)}`
      const o = clone((repo) => {
        putBytes(repo, { 'caf\xe9.txt': `auth=${token}\n`, 'box\xe9.txt': 'auth=box-token\n', 'd\xe9/.env': 'K=sekret\n', 'd\xe9/ok.txt': 'ok in d\n', 'ok.txt': 'ok\n' })
        if (committed) commit(repo, {})
      })
      const r = await runBox({ ...limited, payload, setup: o.setup })
      assert.doesNotMatch(patchText(r), /ghp_|box-token|sekret|\.env/)
      const c = restore(r, o)
      assert.equal(c.read('ok.txt'), 'ok\n')
      assert.equal(readFileSync(bytes(c.fresh, 'd\xe9/ok.txt'), 'utf8'), 'ok in d\n')
      for (const f of ['caf\xe9.txt', 'box\xe9.txt', 'd\xe9/.env']) assert.equal(existsSync(bytes(c.fresh, f)), false, f)
      assert.match(result(r), /; not saved: 3 credential file\(s\)$/)
    })

    bytesTest(`F9: a 12 MB file whose name is not UTF-8 does not take the rest with it (${how})`, async () => {
      const o = clone((repo) => {
        putBytes(repo, { 'big\xe9.bin': randomBytes(12 * 1024 * 1024), 'ok.txt': 'ok\n' })
        if (committed) commit(repo, {})
      })
      const r = await runBox({ ...limited, payload, setup: o.setup })
      const c = restore(r, o)
      assert.equal(c.read('ok.txt'), 'ok\n')
      assert.equal(existsSync(bytes(c.fresh, 'big\xe9.bin')), false)
      assert.match(result(r), /; not saved: 1 file\(s\) over the upload limit$/)
    })
  }

  bytesTest('F9: no patch at all if a file with a secret has a name git cannot be told', async () => {
    // Git reads the names on its stdin line by line, so this one cannot be named there.
    for (const [f, text] of [['caf\xe9\n.txt', `auth=ghp_${'Ab1'.repeat(12)}\n`], ['d\xe9\n/.env', 'K=sekret\n']]) {
      const o = clone((repo) => {
        putBytes(repo, { [f]: text, 'ok.txt': 'ok\n' })
        commit(repo, {})
      })
      const r = await runBox({ ...limited, payload, setup: o.setup })
      assert.deepEqual(patches(r), [])
      assert.doesNotMatch(patchText(r), /ghp_|sekret/)
      assert.match(result(r), / \| unpushed work not saved: 1 commit\(s\) and any uncommitted files \(files could not be left out\), 1 credential file\(s\)$/)
    }
  })

  test('F9: the last check stops a patch that still has a secret or a credential file, whatever git left in', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'i152-git-'))
    // A git that ignores what it is told to leave out.
    writeFileSync(join(bin, 'git'), `#!/bin/bash
args=()
for a in "$@"; do case "$a" in ':(exclude'*) ;; *) args+=("$a") ;; esac; done
PATH='${process.env.PATH}' exec git "\${args[@]}"
`, { mode: 0o755 })
    for (const files of [{ 'leak.sh': `curl -H ghp_${'Ab1'.repeat(12)}\n` }, { '.env': 'K=sekret\n' }, { 'blob.bin': '\0box-token' }]) {
      const o = clone((repo) => commit(repo, { ...files, 'ok.txt': 'ok\n' }))
      const r = await runBox({ ...limited, env: { ...limited.env, PATH: `${bin}:${process.env.PATH}` }, payload, setup: o.setup })
      assert.deepEqual(patches(r), [])
      assert.equal(artifacts(r).filter((c) => c.body.startsWith('From ')).length, 0)
      assert.match(result(r), / \| unpushed work not saved: 1 commit\(s\) and any uncommitted files \(files could not be left out\), 1 credential file\(s\)$/)
    }
  })

  test('F10: files that git add cannot take are named in the result, the others are saved', async () => {
    // Git refuses the name git~1 for root too, who can read a file of mode 000.
    const unreadable = (repo) => (put(repo, { 'a.txt': 'edited\n', 'new.txt': 'new\n' }), chmodSync(join(repo, 'a.txt'), 0), chmodSync(join(repo, 'new.txt'), 0))
    for (const bad of [(repo) => put(repo, { 'git~1': 'x\n' }), ...(process.getuid() ? [unreadable] : [])]) {
      const o = clone((repo) => (put(repo, { 'ok.txt': 'ok\n' }), bad(repo)))
      const r = await runBox({ ...limited, payload, setup: o.setup })
      assert.equal(restore(r, o).read('ok.txt'), 'ok\n')
      assert.match(result(r), /; not saved: some uncommitted files \(git add failed\)$/)
    }
    const o = clone((repo) => put(repo, { 'git~1': 'x\n' }))
    const r = await runBox({ ...limited, payload, setup: o.setup })
    assert.match(result(r), / \| unpushed work not saved: some uncommitted files \(git add failed\)$/)
  })

  test('F11: a directory git cannot read is named in the result, the rest is saved', async () => {
    const locked = (repo) => (put(repo, { 'ok.txt': 'ok\n', 'locked/work.txt': 'w\n' }), chmodSync(join(repo, 'locked'), 0o300))
    const src = (repo) => (put(repo, { 'ok.txt': 'ok\n', 'src/one.txt': 'edited\n' }), chmodSync(join(repo, 'src'), 0))
    const staged = (repo) => (put(repo, { 'ok.txt': 'ok\n', 'build/keep.js': 'k\n' }), git(repo, 'add', '-f', 'build'), chmodSync(join(repo, 'build'), 0))
    // Root can read every directory: there, a git that prints the same warnings and exits 0.
    const warns = (kind, line) => {
      const bin = mkdtempSync(join(tmpdir(), 'i152-git-'))
      writeFileSync(join(bin, 'git'), `#!/bin/bash
case " $* " in *' ls-files ${kind} '*) echo "${line}" >&2 ;; esac
PATH='${process.env.PATH}' exec git "$@"
`, { mode: 0o755 })
      return { PATH: `${bin}:${process.env.PATH}` }
    }
    const ok = (repo) => put(repo, { 'ok.txt': 'ok\n' })
    const cases = process.getuid()
      ? [[locked, {}], [src, {}], [staged, {}]]
      : [[ok, warns('-o', "warning: could not open directory 'locked/': Permission denied")], [ok, warns('-m', "error: cannot lstat 'src/one.txt': Permission denied")]]
    for (const [change, env] of cases) {
      const o = clone(change, { files: { '.gitignore': 'build/\n', 'src/one.txt': '1\n' } })
      const r = await runBox({ ...limited, env: { ...limited.env, ...env }, payload, setup: o.setup })
      for (const d of ['locked', 'src', 'build']) if (existsSync(join(o.repo, d))) chmodSync(join(o.repo, d), 0o755)
      assert.equal(restore(r, o).read('ok.txt'), 'ok\n')
      assert.match(result(r), /; not saved: some uncommitted files \(could not be read\)$/)
    }
  })

  const ignoring = (more) => ({ files: { '.gitignore': 'ignored.txt\nbuild/\n', 'src/app.js': 'app\n', ...more } })

  test('F12: a file staged with git add -f comes back, also as the only change; what is only ignored does not', async () => {
    for (const alone of [false, true]) {
      const o = clone((repo) => {
        if (!alone) put(repo, { 'a.txt': 'edited\n' })
        put(repo, { 'build/keep.js': 'staged\n', 'build/out.js': 'output\n' })
        git(repo, 'add', '-f', 'build/keep.js')
        put(repo, { 'build/keep.js': 'edited since\n' })
      }, ignoring())
      const r = await runBox({ ...limited, payload, setup: o.setup })
      const c = restore(r, o)
      assert.equal(c.read('build/keep.js'), 'edited since\n')
      assert.equal(c.has('build/out.js'), false)
      if (!alone) assert.equal(c.read('a.txt'), 'edited\n')
      assert.doesNotMatch(result(r), /not saved/)
      assert.match(git(o.repo, 'status', '--porcelain'), /^AM build\/keep\.js$/m, "the clone's own index is untouched")
    }
  })

  test('F12: a file moved into an ignored directory with git mv comes back there', async () => {
    const o = clone((repo) => (mkdirSync(join(repo, 'build')), git(repo, 'mv', 'src/app.js', 'build/app.js')), ignoring())
    const r = await runBox({ ...limited, payload, setup: o.setup })
    const c = restore(r, o)
    assert.equal(c.read('build/app.js'), 'app\n')
    assert.equal(c.has('src/app.js'), false)
    assert.doesNotMatch(result(r), /not saved/)
  })

  test('F12: staged ignored files pass the same credential, size and secret filters', async () => {
    const o = clone((repo) => {
      put(repo, { 'build/keep.js': 'keep\n', 'build/.env': 'K=sekret\n', 'build/leak.sh': `curl -H ghp_${'Ab1'.repeat(12)}\n`, 'build/big.bin': randomBytes(11 * 1024 * 1024) })
      git(repo, 'add', '-f', 'build')
    }, ignoring())
    const r = await runBox({ ...limited, payload, setup: o.setup })
    assert.doesNotMatch(readFileSync(join(r.work, 'artifacts/unpushed-work.patch'), 'utf8'), /sekret|ghp_|\.env/)
    const c = restore(r, o)
    assert.equal(c.read('build/keep.js'), 'keep\n')
    for (const f of ['build/.env', 'build/leak.sh', 'build/big.bin']) assert.equal(c.has(f), false, f)
    assert.match(result(r), /; not saved: 1 file\(s\) over the upload limit, 2 credential file\(s\)$/)
  })

  test('an edited credential file below an ignored directory is only counted, not called a failed git add', async () => {
    for (const bad of [false, true]) {
      const o = clone((repo) => put(repo, { 'build/.env': 'K=sekret\n', 'ok.txt': 'ok\n', ...(bad && { 'git~1': 'x\n' }) }), ignoring({ 'build/.env': 'K=\n' }))
      const r = await runBox({ ...limited, payload, setup: o.setup })
      assert.equal(restore(r, o).read('ok.txt'), 'ok\n')
      assert.match(result(r), bad ? /; not saved: some uncommitted files \(git add failed\), 1 credential file\(s\)$/ : /; not saved: 1 credential file\(s\)$/)
    }
  })

  test('a symlink in WORKDIR to a clone outside it is not followed', async () => {
    const outside = clone(threeKinds)
    const o = clone(threeKinds)
    const setup = (work) => {
      const elsewhere = join(work, '..', 'elsewhere')
      mkdirSync(elsewhere)
      outside.setup(elsewhere)
      symlinkSync(outside.repo, join(work, 'a-link'))
      o.setup(work)
    }
    const r = await runBox({ ...limited, payload, setup })
    assert.deepEqual(patches(r), ['unpushed-work.patch'])
    assertThreeKinds(r, o)
    assert.doesNotMatch(result(r), /not saved/)
  })

  test('limit errors name the reset time in either form; a long stderr does not push the patch out of 500 chars', async () => {
    const epoch = await runBox({ mode: 'result', env: { ...NO_LIMIT, FAKE_ONCE_RESULT: JSON.stringify({ type: 'result', is_error: true, api_error_status: null, result: 'Claude AI usage limit reached|1760000000' }) } })
    assert.equal(result(epoch), 'harness api_error rate_limit: Claude AI usage limit reached|1760000000 | resets 2025-10-09T08:53:20.000Z')
    const o = clone(threeKinds)
    const r = await runBox({ mode: 'crash', env: { ...NO_LIMIT, CLAUDE_BIN: `/nonexistent/${'c'.repeat(200)}/${'c'.repeat(200)}` }, payload, setup: o.setup })
    assert.match(result(r), /^harness exited \d+: .* \| unpushed work saved: unpushed-work\.patch on commit [0-9a-f]{40} \(git am --keep-cr\)$/s)
    assert.ok(result(r).length <= 500, String(result(r).length))
  })

  test('a done the server refuses is a failed run too', async () => {
    let n = 0
    const o = clone(threeKinds)
    const gateway = (url, res) => url === '/box/complete' && !n++ && (res.end('{"ok":false,"error":"proof_unverified","detail":"target down"}'), true)
    const r = await runBox({ env: NO_LIMIT, payload, setup: o.setup, gateway })
    assert.equal(r.completes.length, 2, r.out)
    assert.match(r.completes[1].result, /^proof_unverified: target down \| unpushed work saved: /)
  })
})

describe("ISSUE-151: a notice before the agent's time limit", () => {
  const NO_POWER_OFF = '/nonexistent/scheduled'
  const RESULT = 'artifacts/result.md'
  const proof_contract = JSON.stringify({ kind: 'artifact', name: 'result.md' })
  const payload = { prompt: 'do it', proof_contract, repo: 'o/r', branch: 'main' }
  const NOTE = /^time limit notice sent to the agent, \d+s before its limit$/
  const notices = (r) => r.notes.filter((n) => NOTE.test(n))

  // Time limit in `left` ms: notice 20 s before it, stop 17 s before it.
  const limitIn = (left, env = {}) => ({
    created_at: Date.now() + left - 100_000,
    env: { TTL_SECONDS: '100', LIMIT_LEAD_MS: '17000', LIMIT_NOTICE_MS: '3000', SYSTEMD_SHUTDOWN_FILE: NO_POWER_OFF, ...env },
  })

  // Both stubs work until they get the notice, then obey it (`obey`) or work on.
  const stub = (name, code) => {
    const bin = join(realpathSync(mkdtempSync(join(tmpdir(), 'i151-'))), name)
    writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs')
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const log = (o) => fs.appendFileSync(process.env.FAKE_DIR + '/turns.log', JSON.stringify(o) + '\\n')
const writeResult = () => (fs.mkdirSync('artifacts', { recursive: true }), fs.writeFileSync('${RESULT}', 'done: a, open: b'))
setTimeout(() => process.exit(3), 30_000) // without a notice or a stop the test fails, not hangs
${code}`)
    chmodSync(bin, 0o755)
    return bin
  }
  const claude = (obey) => stub('claude', `
const prompt = fs.readFileSync(0, 'utf8')
log({ argv: process.argv.slice(2), prompt })
out({ type: 'system', subtype: 'init', session_id: 'session-151' })
if (${obey} && prompt.includes('TIME LIMIT NOTICE')) {
  writeResult()
  out({ type: 'result', subtype: 'success', is_error: false, result: 'RESULT: a done, b open', total_cost_usd: 0.1 })
  process.exitCode = 0
  setTimeout(() => process.exit(), 50)
}`)
  // `cancel`: how it answers the open prompt after session/cancel; 'async' ends its turn at
  // once with a subagent still running, so that no prompt is open.
  const acp = (cancel) => stub('antigravity', `
let open
require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const { id, method, params } = JSON.parse(l)
  const update = (update) => out({ jsonrpc: '2.0', method: 'session/update', params: { update } })
  const reply = (result) => out({ jsonrpc: '2.0', id, result })
  if (method === 'session/cancel') {
    log({ method, sessionId: params.sessionId })
    if ('${cancel}' === 'error') out({ jsonrpc: '2.0', id: open, error: { code: -32000, message: 'cancelled' } })
    if ('${cancel}' === 'cancelled') out({ jsonrpc: '2.0', id: open, result: { stopReason: 'cancelled' } })
    return
  }
  if (method !== 'session/prompt') return reply(method === 'session/new' ? { sessionId: 's1' } : {})
  log({ method, sessionId: params.sessionId, prompt: params.prompt[0].text })
  if (params.prompt[0].text.includes('TIME LIMIT NOTICE')) {
    writeResult()
    update({ sessionUpdate: 'agent_message_chunk', content: { text: 'RESULT: a done, b open' } })
    return reply({ stopReason: 'end_turn' })
  }
  open = id
  if ('${cancel}' === 'async') {
    update({ sessionUpdate: 'tool_call', title: 'invoke_subagent' })
    reply({ stopReason: 'end_turn' })
  }
})`)
  const run = async (o) => {
    const r = await runBox({ payload, ...o })
    const log = join(r.home, 'turns.log')
    return { ...r, turns: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [] }
  }
  const assertObeyed = (r) => {
    assert.equal(r.code, 0, r.out)
    assert.equal(r.completes.length, 1, r.out)
    assert.equal(r.completes[0].status, 'done', r.out)
    assert.equal(r.completes[0].result, 'a done, b open')
    assert.equal(r.calls.find((c) => c.artifact === 'result.md')?.body, 'done: a, open: b')
    assert.equal(notices(r).length, 1, r.notes.join('\n'))
    assert.equal(r.turns.filter((t) => t.prompt?.includes('TIME LIMIT NOTICE')).length, 1, 'the notice arrives once')
    for (const n of r.notes) assert.doesNotMatch(n, /^(runner restarted|restart reason:)/)
    assert.equal(r.notes.filter((n) => n.startsWith('runner up')).length, 1)
  }

  for (const [what, p] of [['repo task', payload], ['task without a repo', { prompt: 'do it', proof_contract }]])
    test(`claude, ${what}: the turn is stopped, the same session gets the notice once and ends as done`, async () => {
      const r = await run({ ...limitIn(23_000, { CLAUDE_BIN: claude(true) }), payload: p })
      assertObeyed(r)
      assert.equal(r.turns.length, 2)
      assert.equal(r.turns[0].argv.includes('--resume'), false)
      assert.deepEqual(r.turns[1].argv, [...r.turns[0].argv, '--resume', 'session-151'])
    })

  for (const cancel of ['cancelled', 'error', 'async'])
    test(`antigravity, turn ${cancel}: cancelled, then the notice once in the same session, ends as done`, async () => {
      const r = await run(limitIn(23_000, { ROUTE: 'antigravity', AGY_BIN: acp(cancel) }))
      assertObeyed(r)
      assert.deepEqual(r.turns.map((t) => [t.method, t.sessionId]), [['session/prompt', 's1'], ['session/cancel', 's1'], ['session/prompt', 's1']])
    })

  // A clone with an uncommitted file. The scheduled power-off is 5 minutes after the limit, as on AWS.
  const withWork = (limit) => {
    const scheduled = join(mkdtempSync(join(tmpdir(), 'i151-')), 'scheduled')
    writeFileSync(scheduled, `USEC=${(limit + 300_000) * 1000}\nMODE=poweroff\n`)
    const setup = (work) => {
      const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: join(work, 'repo') }).status, 0, a.join(' '))
      mkdirSync(join(work, 'repo'))
      git('init', '-q')
      git('commit', '-q', '--allow-empty', '-m', 'base')
      writeFileSync(join(work, 'repo', 'open.txt'), 'open work\n')
    }
    return { scheduled, setup }
  }

  // Delivers its result at once and exits (or, on antigravity, answers the prompt) `late` ms
  // after the start. A turn with the notice runs `onNotice`.
  const RESULT_IN = `fs.mkdirSync('artifacts', { recursive: true })
fs.writeFileSync('${RESULT}', 'original file')`
  const ANSWERS = `out({ type: 'result', subtype: 'success', is_error: false, result: 'RESULT: notice answer' }); process.exit(0)`
  const lateClaude = ({ late, after = '', onTerm = '', onNotice = 'process.exit(1)' }) => stub('claude', `
const prompt = fs.readFileSync(0, 'utf8')
log({ prompt })
const notice = prompt.includes('TIME LIMIT NOTICE')
const result = () => out({ type: 'result', subtype: 'success', is_error: false, result: 'RESULT: original answer' })
out({ type: 'system', subtype: 'init', session_id: 'session-151' })
if (notice) { ${onNotice} }
if (!notice) {
  ${RESULT_IN}
  ${onTerm || 'result()'}
  ${after}
  setTimeout(() => process.exit(0), ${late})
}`)
  const lateAcp = ({ late, after = '', onCancel = '', onNotice = 'process.exit(1)' }) => stub('antigravity', `
let open
require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const { id, method, params } = JSON.parse(l)
  const update = (update) => out({ jsonrpc: '2.0', method: 'session/update', params: { update } })
  const reply = (result) => out({ jsonrpc: '2.0', id, result })
  const result = () => update({ sessionUpdate: 'agent_message_chunk', content: { text: 'RESULT: original answer' } })
  if (method === 'session/cancel') {
    log({ method })
    ${onCancel}
    return
  }
  if (method !== 'session/prompt') return reply(method === 'session/new' ? { sessionId: 's1' } : {})
  log({ prompt: params.prompt[0].text })
  if (params.prompt[0].text.includes('TIME LIMIT NOTICE')) { ${onNotice}; return }
  ${RESULT_IN}
  open = id
  ${onCancel ? '' : 'result()'}
  ${after}
  setTimeout(() => reply({ stopReason: 'end_turn' }), ${late})
})`)
  const assertOriginal = (r, prompts = 1) => {
    assert.equal(r.completes.length, 1, r.out)
    assert.equal(r.completes[0].status, 'done', r.completes[0].result)
    assert.equal(r.completes[0].result, 'original answer')
    assert.equal(r.calls.find((c) => c.artifact === 'result.md')?.body, 'original file')
    assert.equal(r.turns.filter((t) => t.prompt).length, prompts)
  }
  // As the real CLI does when it ends a background shell before its exit.
  const BOOKKEEPING = `out({ type: 'system', subtype: 'task_notification', status: 'stopped' })`

  for (const [what, env] of [
    ['claude', () => ({ CLAUDE_BIN: lateClaude({ late: 5000, onNotice: ANSWERS }) })],
    ['claude, a resume would fail', () => ({ CLAUDE_BIN: lateClaude({ late: 5000 }) })],
    ['claude, system events after the result', () => ({ CLAUDE_BIN: lateClaude({ late: 5000, after: BOOKKEEPING }) })],
    ['antigravity', () => ({ ROUTE: 'antigravity', AGY_BIN: lateAcp({ late: 5000 }) })],
  ])
    test(`${what}: a turn that exits late after its successful result gets no notice and keeps its answer`, async () => {
      const r = await run(limitIn(23_000, env()))
      assertOriginal(r)
      assert.equal(notices(r).length, 0)
    })

  for (const [what, onNotice, answer] of [['its answer counts', ANSWERS, 'notice answer'], ['a failing resume leaves the flushed answer', 'process.exit(1)', 'original answer']])
    test(`claude: a result flushed at our SIGTERM, the session is resumed: ${what}`, async () => {
      const onTerm = `process.on('SIGTERM', () => (result(), setTimeout(() => process.exit(143), 100)))`
      // bwrap ends the harness before it sees the signal: this one only execs it.
      const bwrap = join(realpathSync(mkdtempSync(join(tmpdir(), 'i151-'))), 'bwrap')
      writeFileSync(bwrap, '#!/bin/sh\nwhile [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done\n[ $# -gt 0 ] || exit 0\nshift\nexec "$@"\n', { mode: 0o755 })
      const r = await run(limitIn(23_000, { PATH: `${dirname(bwrap)}:${process.env.PATH}`, CLAUDE_BIN: lateClaude({ late: 20_000, onTerm, onNotice }) }))
      assert.equal(r.completes[0].status, 'done', r.out)
      assert.equal(r.completes[0].result, answer)
      assert.equal(r.turns.length, 2)
      assert.equal(notices(r).length, 1)
    })

  test('antigravity: a cancel that meets the finished turn does not prompt again', async () => {
    const onCancel = `result(); out({ jsonrpc: '2.0', id: open, result: { stopReason: 'end_turn' } })`
    const r = await run(limitIn(23_000, { ROUTE: 'antigravity', AGY_BIN: lateAcp({ late: 20_000, onCancel }) }))
    assertOriginal(r)
    assert.equal(notices(r).length, 1)
  })

  for (const [what, after] of [
    ['a new init', `result(); out({ type: 'system', subtype: 'init', session_id: 'session-151' })`],
    ['a failed result', `out({ type: 'result', is_error: true, result: 'API Error' })`],
  ])
    test(`claude: a turn whose result is followed by ${what} still gets the notice`, async () => {
      const r = await run(limitIn(23_000, { CLAUDE_BIN: lateClaude({ late: 5000, after }) }))
      assert.equal(notices(r).length, 1)
      assert.equal(r.turns.length, 2)
    })

  test('antigravity: a turn that works on after its RESULT line still gets the notice', async () => {
    const after = `update({ sessionUpdate: 'tool_call', title: 'shell' })`
    const r = await run(limitIn(23_000, { ROUTE: 'antigravity', AGY_BIN: lateAcp({ late: 5000, after }) }))
    assert.equal(notices(r).length, 1)
    assert.equal(r.turns[1].method, 'session/cancel')
  })

  test('antigravity: an early RESULT line, then a tool call and more text, does not hold the notice back', async () => {
    const after = `result(); update({ sessionUpdate: 'tool_call', title: 'shell' }); update({ sessionUpdate: 'agent_message_chunk', content: { text: 'step 2 runs' } })`
    // The cancel is answered with end_turn: the early line does not make that a finished turn.
    const onCancel = `out({ jsonrpc: '2.0', id: open, result: { stopReason: 'end_turn' } })`
    const onNotice = `update({ sessionUpdate: 'agent_message_chunk', content: { text: 'RESULT: notice answer' } }); reply({ stopReason: 'end_turn' })`
    const r = await run(limitIn(23_000, { ROUTE: 'antigravity', AGY_BIN: lateAcp({ late: 20_000, after, onCancel, onNotice }) }))
    assert.equal(notices(r).length, 1)
    assert.equal(r.completes[0].status, 'done', r.out)
    assert.equal(r.completes[0].result, 'notice answer')
  })

  // Still alive 10 s after its successful result. The notice is due 6 s after the start, the stop 20 s later.
  describe('a harness that waits after its successful result', { concurrency: true }, () => {
    const waiting = async (env, p = payload) => {
      let resultAt
      let noticeAt
      const onCall = (c) => {
        if (c.body.note?.startsWith('leased')) resultAt = Date.now() // the harness starts right after this
        if (NOTE.test(c.body.note)) noticeAt = Date.now()
      }
      const r = await run({ ...limitIn(43_000, { LIMIT_NOTICE_MS: '20000', ...env }), payload: p, setup: withWork(0).setup, onCall })
      assert.equal(notices(r).length, 1, r.out)
      assert.ok(noticeAt - resultAt >= 10_000 && noticeAt - resultAt < 15_000, `notice after ${noticeAt - resultAt} ms`)
      return r
    }
    const late = 60_000
    const ANSWER_CANCEL = `out({ jsonrpc: '2.0', id: open, result: { stopReason: 'end_turn' } })`
    const SPOIL = `fs.writeFileSync('${RESULT}', 'x'); fs.writeFileSync('artifacts/half.txt', 'x')`
    const TEXT = `update({ sessionUpdate: 'agent_message_chunk', content: { text: 'RESULT: notice answer' } })`

    for (const [what, env] of [
      ['claude', () => ({ CLAUDE_BIN: lateClaude({ late, after: BOOKKEEPING, onNotice: ANSWERS }) })],
      ['antigravity', () => ({ ROUTE: 'antigravity', AGY_BIN: lateAcp({ late, onCancel: ANSWER_CANCEL, after: 'result()', onNotice: `${TEXT}; reply({ stopReason: 'end_turn' })` })})],
    ])
      test(`${what}: gets the notice about 10 s after the result, and its answer to it counts`, async () => {
        const r = await waiting(env())
        assert.equal(r.completes[0].status, 'done', r.out)
        assert.equal(r.completes[0].result, 'notice answer')
        assert.equal(r.calls.some((c) => c.artifact === 'unpushed-work.patch'), false)
      })

    // The files are the ones on disk; the clone's open work is saved, and the result says so.
    const assertSaved = (r, status, result, file) => {
      assert.equal(r.completes.length, 1, r.out)
      assert.equal(r.completes[0].status, status, r.completes[0].result)
      const [head, saved] = r.completes[0].result.split(' | unpushed work saved: unpushed-work.patch ')
      assert.match(head, result)
      assert.ok(saved, r.completes[0].result)
      assert.match(r.calls.find((c) => c.artifact === 'unpushed-work.patch').body, /\+open work/)
      assert.equal(r.calls.find((c) => c.artifact === 'result.md')?.body, file)
    }
    // As claude 2.1.332 resumes a session whose background shell was ended.
    const INIT = `out({ type: 'system', subtype: 'init', session_id: 'session-151' })`
    const RESUMED = `out({ type: 'result', subtype: 'success', is_error: false, result: '' }); ${INIT}`
    const API_ERROR = `out({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 429' }] } }); out({ type: 'result', is_error: true, api_error_status: 429, result: 'API Error: 429' }); process.exit(1)`

    for (const [what, env, p] of [
      ['claude, exit 1', () => ({ CLAUDE_BIN: lateClaude({ late, onNotice: `${SPOIL}; process.exit(1)` }) })],
      ['claude, exit 0 without a result', () => ({ CLAUDE_BIN: lateClaude({ late, onNotice: `${SPOIL}; process.exit(0)` }) })],
      ['claude, an API error', () => ({ CLAUDE_BIN: lateClaude({ late, onNotice: `${SPOIL}; ${RESUMED}; ${API_ERROR}` }) })],
      ['claude, stopped at the limit', () => ({ CLAUDE_BIN: lateClaude({ late, onNotice: SPOIL }) })],
      ['claude, no repo, stopped at the limit', () => ({ CLAUDE_BIN: lateClaude({ late, onNotice: SPOIL }) }), { prompt: 'do it', proof_contract }],
      ['antigravity, exit 1', () => ({ ROUTE: 'antigravity', AGY_BIN: lateAcp({ late, onCancel: ANSWER_CANCEL, after: 'result()', onNotice: `${SPOIL}; process.exit(1)` }) })],
    ])
      test(`${what}: a notice turn that fails before any work leaves the earlier answer`, async () => {
        const r = await waiting(env(), p)
        if (!p) return assertSaved(r, 'done', /^original answer$/, 'x')
        assert.deepEqual([r.completes[0].status, r.completes[0].result], ['done', 'original answer'])
      })

    const WORK = `fs.writeFileSync('${RESULT}', 'half'); out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } })`
    const ACP_WORK = `fs.writeFileSync('${RESULT}', 'half'); update({ sessionUpdate: 'tool_call', title: 'shell' })`
    const acpEnv = (onNotice) => ({ ROUTE: 'antigravity', AGY_BIN: lateAcp({ late, onCancel: ANSWER_CANCEL, after: 'result()', onNotice }) })
    const LIMIT = /^box time limit: harness stopped 17s before the agent's time limit$/
    for (const [what, env, result] of [
      ['claude, stopped at the limit', () => ({ CLAUDE_BIN: lateClaude({ late, onNotice: WORK }) }), LIMIT],
      ['claude, an API error', () => ({ CLAUDE_BIN: lateClaude({ late, onNotice: `${WORK}; ${API_ERROR}` }) }), /^harness api_error 429: /],
      ['claude, woken after its answer, exit 1', () => ({ CLAUDE_BIN: lateClaude({ late, onNotice: `fs.writeFileSync('${RESULT}', 'half'); result(); ${INIT}; console.error('boom'); process.exitCode = 1; setTimeout(() => process.exit(), 50)` }) }), /^harness exited 1: boom$/],
      ['antigravity, stopped at the limit', () => acpEnv(ACP_WORK), LIMIT],
    ])
      test(`${what}: a notice turn that worked on and then failed makes the run failed, its work saved`, async () => {
        assertSaved(await waiting(env()), 'failed', result, 'half')
      })

    const FINAL = `fs.writeFileSync('${RESULT}', 'final file')`
    for (const [what, env] of [
      ['claude', () => ({ CLAUDE_BIN: lateClaude({ late, onNotice: `${WORK}; ${FINAL}; out({ type: 'result', subtype: 'success', is_error: false, result: 'RESULT: notice answer' })` }) })],
      ['antigravity', () => acpEnv(`${ACP_WORK}; ${FINAL}; ${TEXT}`)],
    ])
      test(`${what}: a notice turn that answers but stays alive until the stop is done, with its own answer and files`, async () => {
        assertSaved(await waiting(env()), 'done', /^notice answer$/, 'final file')
      })
  })

  test('claude: told mid-command, a turn that answers and leaves a background command running is done', async () => {
    const onNotice = `fs.mkdirSync('artifacts', { recursive: true }); fs.writeFileSync('${RESULT}', 'final file'); out({ type: 'result', subtype: 'success', is_error: false, result: 'RESULT: notice answer' })`
    const r = await run(limitIn(23_000, { CLAUDE_BIN: lateClaude({ late: 60_000, onTerm: ';', onNotice }) }))
    assert.deepEqual([r.completes[0].status, r.completes[0].result], ['done', 'notice answer'], r.out)
    assert.equal(r.calls.find((c) => c.artifact === 'result.md')?.body, 'final file')
    assert.equal(notices(r).length, 1)
  })

  test('a run stopped at the limit whose answer misses its proof is failed, without a rerun', async () => {
    const onNotice = `fs.rmSync('${RESULT}'); out({ type: 'result', subtype: 'success', is_error: false, result: 'RESULT: notice answer' })`
    const r = await run(limitIn(23_000, { CLAUDE_BIN: lateClaude({ late: 60_000, onTerm: ';', onNotice }) }))
    assert.equal(r.completes[0].status, 'failed')
    assert.match(r.completes[0].result, /^box time limit: /)
    assert.equal(r.turns.length, 2)
  })

  for (const [route, env] of [['claude', () => ({ CLAUDE_BIN: claude(false) })], ['antigravity', () => ({ ROUTE: 'antigravity', AGY_BIN: acp('ignored') })]])
    test(`${route} ignores the notice: stopped, its work saved and completed before the agent's limit, not the power-off`, async () => {
      const o = limitIn(24_000, env())
      const limit = o.created_at + 100_000
      const { scheduled, setup } = withWork(limit)
      let completedAt
      const r = await run({ ...o, env: { ...o.env, SYSTEMD_SHUTDOWN_FILE: scheduled }, setup, onCall: (c) => c.path === '/box/complete' && (completedAt = Date.now()) })
      assert.equal(r.completes.length, 1, r.out)
      assert.equal(r.completes[0].status, 'failed')
      assert.match(r.completes[0].result, /^box time limit: harness stopped 17s before the agent's time limit \| unpushed work saved: unpushed-work\.patch /)
      assert.match(r.calls.find((c) => c.artifact === 'unpushed-work.patch').body, /\+open work/)
      assert.ok(completedAt < limit, 'done before the clean-up job can act')
      assert.equal(notices(r).length, 1, r.notes.join('\n'))
    })

  test('a run that ends before the notice makes the same calls as without a limit, done or failed', async () => {
    const calls = (r) => r.calls.filter((c) => c.path !== '/box/heartbeat').map((c) => [c.path, c.artifact, c.body])
    const free = { prompt: 'do it', proof_contract: 'free text', repo: 'o/r' }
    for (const mode of ['success', 'crash']) {
      const limited = await run({ mode, payload: free, created_at: Date.now(), env: { TTL_SECONDS: '3600', SYSTEMD_SHUTDOWN_FILE: NO_POWER_OFF } })
      const plain = await run({ mode, payload: free, env: { SYSTEMD_SHUTDOWN_FILE: NO_POWER_OFF } })
      assert.deepEqual(calls(limited), calls(plain))
      assert.deepEqual(limited.spawns.map((s) => [s.argv.length, s.prompt.includes('TIME LIMIT NOTICE')]), [[plain.spawns[0].argv.length, false]])
    }
  })

  test('a harness started after the notice was due has it in its prompt and is not stopped for it', async () => {
    const r = await run(limitIn(19_500, { CLAUDE_BIN: claude(true) }))
    assert.equal(r.completes[0].status, 'done', r.out)
    assert.equal(r.turns.length, 1)
    assert.match(r.turns[0].prompt, /^do it[^]*TIME LIMIT NOTICE/)
    assert.equal(notices(r).length, 0)
  })
})

describe('ISSUE-169: a box refuses pushes to main and master on GitHub', () => {
  const REFUSED = /^Push refused: .* open a pull request\.$/m
  const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'i169-')))
  const script = (file, text) => (mkdirSync(dirname(file), { recursive: true }), writeFileSync(file, `#!/bin/sh\n${text}\n`), chmodSync(file, 0o755), file)

  // Runs a box whose harness first runs `cmd`, and keeps the environment it had.
  async function box(cmd = '', opts = {}) {
    const agy = opts.env?.ROUTE === 'antigravity'
    const bin = script(
      join(tmp(), 'claude'),
      `"${process.execPath}" -e 'require("fs").writeFileSync(process.env.HOME + "/env.json", JSON.stringify(process.env))'\n${cmd}\nexec "${process.execPath}" "${agy ? join(ROOT, 'test/fixtures/fake-agy-acp.mjs') : FAKE}" "$@"`,
    )
    const r = await runBox({ ...opts, env: { [agy ? 'AGY_BIN' : 'CLAUDE_BIN']: bin, ...opts.env } })
    return { ...r, env: JSON.parse(readFileSync(join(r.home, 'env.json'), 'utf8')) }
  }
  let shared
  const agentEnv = async () => (await (shared ??= box())).env
  const guard = (env, ...path) => join(env.HOME, '.fermi-git', ...path)
  const withoutConfig = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('GIT_CONFIG_')))
  const withoutGuard = (env) => ({ ...env, PATH: process.env.PATH })

  // A clone whose `github` remote is a github.com ssh address. A fake ssh serves it from a local
  // folder, so the hook sees the real URL and nothing leaves the machine.
  async function scratch() {
    const dir = tmp()
    const remote = join(dir, 'remote.git')
    const repo = join(dir, 'repo')
    const env = {
      ...(await agentEnv()),
      GIT_SSH_COMMAND: script(join(dir, 'ssh'), `exec git-receive-pack '${remote}'`),
      GIT_SSH_VARIANT: 'simple',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    }
    const run = (args, o = {}) => {
      const g = spawnSync(o.cmd ?? 'git', args, { cwd: repo, env, encoding: 'utf8', timeout: 20_000, ...o })
      return { status: g.status, out: g.stdout + g.stderr }
    }
    const git = (...args) => {
      const g = run(args)
      assert.equal(g.status, 0, `git ${args.join(' ')}: ${g.out}`)
      return g.out.trim()
    }
    mkdirSync(repo)
    git('init', '-q', '--bare', '-b', 'main', remote)
    git('init', '-q', '-b', 'main')
    git('commit', '-q', '--allow-empty', '-m', 'one')
    git('remote', 'add', 'local', remote)
    git('remote', 'add', 'github', 'git@GitHub.com:o/r.git')
    const refs = () => git('ls-remote', remote).split('\n').filter(Boolean).map((l) => l.split('\t')[1]).filter((n) => n !== 'HEAD')
    const refused = (args, o) => {
      const before = git('ls-remote', remote)
      const g = run(args, o)
      assert.notEqual(g.status, 0, g.out)
      assert.match(g.out, REFUSED)
      assert.equal(git('ls-remote', remote), before, 'the remote is unchanged')
    }
    return { dir, remote, repo, env, run, git, refs, refused }
  }
  const MAIN = ['push', 'github', 'HEAD:main']

  test('the URL match', async () => {
    const env = await agentEnv()
    const push = (url, ref = 'refs/heads/main') =>
      spawnSync(guard(env, 'push/pre-push'), ['origin', url], { cwd: tmp(), env, encoding: 'utf8', input: `refs/heads/x ${'1'.repeat(40)} ${ref} ${'0'.repeat(40)}\n` })
    for (const url of [
      'https://github.com/o/r.git', 'http://github.com/o/r', 'HTTPS://GitHub.COM/o/r', 'https://x-access-token:tok@github.com/o/r', 'https://user@github.com:443/o/r',
      'ssh://git@github.com/o/r.git', 'ssh://git@github.com:22/o/r.git', 'ssh://git@ssh.github.com:443/o/r.git', 'git@github.com:o/r.git', 'github.com:o/r', 'git@GITHUB.com:/o/r',
      'https://github.com./o/r', 'git@github.com.:o/r', '[git@github.com]:o/r', '[git@github.com:22]:o/r', 'ssh://git@[github.com]/o/r',
    ]) {
      const r = push(url)
      assert.equal(r.status, 1, url)
      assert.match(r.stderr, REFUSED)
      assert.equal(r.stderr.trim().split('\n').length, 1)
      assert.equal(push(url, 'refs/heads/master').status, 1, url)
      for (const ref of ['refs/heads/feat/main', 'refs/heads/main2', 'refs/tags/main']) assert.equal(push(url, ref).status, 0, `${url} ${ref}`)
    }
    for (const url of [
      '/srv/github.com/o/r', 'github.com', '../github.com', '/srv/x@github.com:o/r', 'file:///srv/github.com/r', 'file://github.com/o/r', 'https://github.com.example.com/o/r',
      'https://notgithub.com/o/r', 'https://example.com/github.com/r', 'https://example.com/x@github.com/r', 'git@example.com:github.com/r', 'https://github.com@example.com/r',
    ])
      assert.equal(push(url).status, 0, url)
  })

  test('update, delete and one refused ref of several are refused; other branches, tags and local remotes work', async () => {
    const { git, refs, refused, remote } = await scratch()
    git('push', '-q', 'local', 'main', 'main:master')
    git('push', '-q', `file://${remote}`, '--delete', 'master')
    git('push', '-q', `file://${remote}`, 'main:master')
    git('commit', '-q', '--allow-empty', '-m', 'two')
    refused(MAIN)
    refused(['push', 'github', 'HEAD^{/two}:refs/heads/master'])
    refused(['push', 'github', '--delete', 'main'])
    refused(['push', 'github', 'HEAD:feat/a', 'HEAD:main'])
    git('tag', 'v1')
    git('push', '-q', 'github', 'HEAD:feat/a', 'v1')
    git('push', '-q', 'local', 'main')
    assert.deepEqual(refs(), ['refs/heads/feat/a', 'refs/heads/main', 'refs/heads/master', 'refs/tags/v1'])
  })

  test('refused after global options, with a local core.hooksPath, with GIT_DIR from another folder, in a linked worktree and without GIT_CONFIG_*', async () => {
    const { dir, repo, env, git, refused } = await scratch()
    const elsewhere = { cwd: tmp() }
    const gitDir = { ...elsewhere, env: { ...env, GIT_DIR: join(repo, '.git') } }
    refused(['-C', repo, ...MAIN], elsewhere)
    refused(['--no-pager', '-c', 'user.name=push', '--git-dir', join(repo, '.git'), '--work-tree', repo, ...MAIN], elsewhere)
    refused([`--git-dir=${repo}/.git`, ...MAIN], elsewhere)
    refused(MAIN, gitDir)
    git('worktree', 'add', '-q', join(dir, 'tree'))
    refused(MAIN, { cwd: join(dir, 'tree') })
    for (const path of ['.husky/_', '.githooks']) {
      git('config', 'core.hooksPath', path)
      script(join(repo, path, 'pre-push'), 'exit 0')
      refused(MAIN)
      refused(MAIN, { env: withoutConfig(env) })
      refused(MAIN, gitDir)
    }
  })

  // The files husky 9 writes: .husky/_/<hook> sources .husky/_/h, which runs .husky/<hook> with `sh -e`.
  const husky = (repo) => {
    for (const h of ['pre-commit', 'commit-msg', 'pre-push']) script(join(repo, '.husky/_', h), '. "$(dirname "$0")/h"')
    script(join(repo, '.husky/_/h'), 'n=$(basename "$0")\ns=$(dirname "$(dirname "$0")")/$n\n[ ! -f "$s" ] && exit 0\nexport PATH="node_modules/.bin:$PATH"\nsh -e "$s" "$@"\nc=$?\n[ $c != 0 ] && echo "husky - $n script failed (code $c)"\nexit $c')
    return '.husky'
  }
  for (const [name, layout] of [
    ['husky', (repo, git) => (git('config', 'core.hooksPath', '.husky/_'), husky(repo))],
    ['.git/hooks', () => '.git/hooks'],
  ])
    test(`${name}: the repository's hooks run with their arguments and stdin, and can refuse`, async () => {
      const { repo, run, git, refs } = await scratch()
      const at = layout(repo, git)
      const hook = (h, text) => script(join(repo, at, h), text)
      const said = (f) => readFileSync(join(repo, f), 'utf8')
      hook('pre-commit', 'echo ran >> pre-commit.log')
      hook('commit-msg', 'cat "$1" > msg.log')
      hook('pre-push', 'echo "$1 $2" > push.log; cat >> push.log')
      git('commit', '-q', '--allow-empty', '-m', 'a message')
      assert.equal(said('pre-commit.log'), 'ran\n')
      assert.equal(said('msg.log'), 'a message\n')
      const sha = git('rev-parse', 'HEAD')
      git('push', '-q', 'github', 'HEAD:feat/a')
      assert.equal(said('push.log'), `github git@GitHub.com:o/r.git\nHEAD ${sha} refs/heads/feat/a ${'0'.repeat(40)}\n`)
      hook('pre-push', 'exit 3') // reads no stdin
      assert.notEqual(run(['push', 'github', 'HEAD:feat/b']).status, 0)
      assert.deepEqual(refs(), ['refs/heads/feat/a'])
      hook('commit-msg', 'exit 1')
      assert.notEqual(run(['commit', '--allow-empty', '-m', 'x']).status, 0)
      hook('commit-msg', 'exit 0')
      hook('pre-commit', 'exit 1')
      assert.notEqual(run(['commit', '--allow-empty', '-m', 'x']).status, 0)
      assert.equal(git('rev-parse', 'HEAD'), sha)
    })

  test("a pre-push hook of the repository sees no trace of the guard's setting, and a push it starts is refused too", async () => {
    const { dir, repo, env, git, run, refs } = await scratch()
    script(join(repo, '.git/hooks/pre-push'), `env | grep ^GIT_CONFIG_ | sort > '${dir}/config'; git rev-parse --git-path hooks >> '${dir}/config'; git push --quiet github HEAD:main 2> '${dir}/nested'; exit 0`)
    const entry = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'kept' }
    git('push', '-q', 'github', 'HEAD:feat/a')
    assert.equal(readFileSync(join(dir, 'config'), 'utf8'), '.git/hooks\n')
    assert.match(readFileSync(join(dir, 'nested'), 'utf8'), REFUSED)
    assert.equal(run(['push', 'github', 'HEAD:feat/b'], { env: { ...env, ...entry } }).status, 0)
    assert.equal(readFileSync(join(dir, 'config'), 'utf8'), 'GIT_CONFIG_COUNT=1\nGIT_CONFIG_KEY_0=user.name\nGIT_CONFIG_VALUE_0=kept\n.git/hooks\n')
    assert.deepEqual(refs(), ['refs/heads/feat/a', 'refs/heads/feat/b'])
  })

  test('outside a push nothing is set and git gets the same arguments, stdin and exit code, with no extra git process', async () => {
    const { dir, git, run, env: { HOME } } = await scratch()
    assert.equal(run(['config', 'core.hooksPath']).status, 1)
    assert.equal(git('rev-parse', '--git-path', 'hooks'), '.git/hooks')
    assert.equal(existsSync(join(HOME, '.gitconfig')) && /hooksPath/i.test(readFileSync(join(HOME, '.gitconfig'), 'utf8')), false)
    // A stand-in for the real git, first on the runner's PATH, shows what the wrapper hands over.
    const bin = join(dir, 'bin')
    script(join(bin, 'git'), `echo call >> '${dir}/calls'; for a; do printf '<%s>' "$a"; done; echo " $GIT_CONFIG_COUNT"; cat; exit 7`)
    const { env } = await box('', { env: { PATH: `${bin}:${process.env.PATH}` } })
    const seen = (...args) => {
      rmSync(join(dir, 'calls'), { force: true })
      const g = run(args, { env, input: 'in\n\n' })
      assert.equal(g.status, 7)
      return [g.out, readFileSync(join(dir, 'calls'), 'utf8').split('\n').length - 1]
    }
    assert.deepEqual(seen('-c', 'a.b=push', 'commit', '-m', 'push it\n', '', '*'), ['<-c><a.b=push><commit><-m><push it\n><><*> \nin\n\n', 1])
    assert.deepEqual(seen('-C', 'push', 'stash', 'push'), ['<-C><push><stash><push> \nin\n\n', 1])
    assert.deepEqual(seen(), [' \nin\n\n', 1])
    assert.equal(seen('-C', 'a b', 'push', '', '*')[0], '<-C><a b><push><><*> 1\nin\n\n')
  })

  test("reference-transaction: the repository's own runs during a push as without the guard; without one, none is started", async () => {
    const { dir, repo, env, git, run } = await scratch()
    const trace = join(dir, 'trace')
    const push = (branch, e) => assert.equal(run(['-C', 'sub', 'push', '-q', 'local', `HEAD:${branch}`], { env: { ...e, GIT_TRACE2_EVENT: trace } }).status, 0)
    mkdirSync(join(repo, 'sub'))
    push('a', env)
    const hooks = readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).hook_name).filter(Boolean)
    assert.deepEqual(hooks, ['pre-push'])
    for (const [path, at] of [['', '.git/hooks'], ['.githooks', '.githooks']]) {
      if (path) git('config', 'core.hooksPath', path)
      script(join(repo, at, 'reference-transaction'), `{ echo "$1"; sed 's/.* //'; } >> '${dir}/seen'`)
      const seen = (branch, e) => {
        rmSync(join(dir, 'seen'), { force: true })
        push(branch, e)
        return readFileSync(join(dir, 'seen'), 'utf8').replaceAll(branch, 'B')
      }
      const own = seen(`with${path.length}`, env)
      assert.match(own, /committed\nrefs\/remotes\/local\/B/)
      assert.equal(own, seen(`plain${path.length}`, withoutGuard(env)))
    }
  })

  // What the installers do: lefthook and git-lfs write where git says the hooks are, pre-commit
  // refuses when core.hooksPath is set. Each hook must then run, and the guard must stay.
  test('tools that install hooks write into the repository; their hooks run and main stays refused there and elsewhere', async () => {
    const { repo, git, run, refused, refs } = await scratch()
    const other = await scratch()
    const install = script(
      join(repo, 'install'),
      '[ -z "$(git config core.hooksPath)" ] || { echo "Cowardly refusing"; exit 1; }\nd=$(git rev-parse --git-path hooks)\nfor h in pre-commit pre-push; do [ ! -e "$d/$h" ] || mv "$d/$h" "$d/$h.old"; printf "#!/bin/sh\\necho $h >> ran.log\\n" > "$d/$h"; chmod +x "$d/$h"; done',
    )
    assert.deepEqual(run([], { cmd: install }), { status: 0, out: '' })
    git('commit', '-q', '--allow-empty', '-m', 'two')
    git('push', '-q', 'github', 'HEAD:feat/a')
    assert.equal(readFileSync(join(repo, 'ran.log'), 'utf8'), 'pre-commit\npre-push\n')
    refused(MAIN)
    other.refused(MAIN)
    other.git('commit', '-q', '--allow-empty', '-m', 'two')
    assert.equal(existsSync(join(other.repo, 'ran.log')), false)
    assert.deepEqual(refs(), ['refs/heads/feat/a'])
  })

  test('a hook that is not executable is skipped; a hooks path that is a guard folder, and a second guard on PATH, end', async () => {
    const { repo, env, git, run, dir, refused } = await scratch()
    writeFileSync(join(repo, '.git/hooks/pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o644 })
    git('push', '-q', 'github', 'HEAD:feat/a')
    const second = (await box('', { env: { PATH: env.PATH } })).env // its runner finds the first guard before the real git
    symlinkSync(guard(env, 'push-ref'), join(dir, 'link'))
    for (const path of [guard(env, 'push'), join(dir, 'link'), guard(second, 'push-ref')]) {
      git('config', 'core.hooksPath', path)
      git('push', '-q', 'github', '--force', 'HEAD:feat/a')
      git('commit', '-q', '--allow-empty', '-m', 'x')
      git('push', '-q', 'github', 'HEAD:feat/a')
    }
    refused(MAIN, { env: { ...env, PATH: `${guard(second, 'bin')}:${env.PATH}` } })
    const alone = { env: { ...env, PATH: guard(env, 'bin') } }
    assert.match(run(['--version'], alone).out, /^git version /)
    refused(MAIN, { env: { ...alone.env, GIT_SSH_COMMAND: `PATH='${process.env.PATH}' ${env.GIT_SSH_COMMAND}` } })
  })

  // `command -v git` names the wrapper, so what a test suite builds from it leads back to the wrapper.
  for (const [name, build, stub] of [
    ['a stub that execs the git it captured', (f, git, log) => script(f, `echo x >> '${log}'; [ "$(wc -l < '${log}')" -lt 20 ] || exit 99; exec '${git}' "$@"`), true],
    ['a stub that calls the git it captured', (f, git, log) => script(f, `echo x >> '${log}'; [ "$(wc -l < '${log}')" -lt 20 ] || exit 99; '${git}' "$@"`), true],
    ['a symlink to the wrapper', (f, git) => (mkdirSync(dirname(f)), symlinkSync(git, f))],
    ['a copy of the wrapper', (f, git) => (mkdirSync(dirname(f)), writeFileSync(f, readFileSync(git), { mode: 0o755 }))],
    ['a wrapper that runs the next git on PATH', (f) => script(f, `exec "$(bash -c 'type -aP git' | grep -vxF '${f}' | head -n 1)" "$@"`)],
  ])
    test(`${name}, first on PATH: git returns after one round, and a push to main is refused`, async () => {
      const { dir, env, run, refused } = await scratch()
      const bin = join(dir, 'front')
      const log = join(dir, 'calls')
      const captured = spawnSync('sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).stdout.trim()
      assert.equal(captured, guard(env, 'bin/git'))
      build(join(bin, 'git'), captured, log)
      const front = { env: { ...env, PATH: `${bin}:${env.PATH}` }, timeout: 5000 }
      const calls = () => (stub ? readFileSync(log, 'utf8').length / 2 : 1)
      const g = run(['--version'], front)
      assert.equal(g.status, 0, g.out)
      assert.match(g.out, /^git version /)
      assert.equal(calls(), 1)
      if (stub) rmSync(log)
      refused(MAIN, front)
      assert.equal(calls(), 1)
    })

  test("git, an alias and the repository's hooks see the caller's environment", async () => {
    const { dir, repo, env, run } = await scratch()
    const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
    // Every name the scripts use or used, names a shell cannot hold, an exported function and a BASH_ENV.
    const names = ['a', 'c', 'd', 'git', 'n', 'push', 'skip', 'hooks', 'hook', 'name', 'refs', 'url', 'host', 'x.y', 'npm_config_//host/:k', 'x-y']
    const extra = {
      ...Object.fromEntries(names.map((n) => [n, `own ${n}\n`])),
      'BASH_FUNC_f%%': '() {  echo f\n}',
      BASH_ENV: script(join(dir, 'bash-env'), `echo ran >> '${dir}/bash-env.log'`),
    }
    const dump = join(dir, 'dump')
    writeFileSync(dump, `#!${process.execPath}\nrequire('fs').writeFileSync('${dir}/seen.json', JSON.stringify(process.env))\n`, { mode: 0o755 })
    // `_` to `OLDPWD`: what any shell sets.
    const seen = (cmd, args, drop = []) => {
      rmSync(join(dir, 'seen.json'), { force: true })
      const g = run(args, { cmd, env: { ...env, ...extra } })
      assert.equal(g.status, 0, g.out)
      const e = JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8'))
      for (const [k, v] of Object.entries(extra)) assert.equal(e[k], v, k)
      return Object.fromEntries(Object.entries(e).filter(([k]) => !['_', 'SHLVL', 'PWD', 'OLDPWD', ...drop].includes(k)))
    }
    const alias = ['-c', `alias.e=!${dump}`, 'e']
    assert.deepEqual(seen('git', alias), seen(real, alias))
    for (const hook of ['pre-push', 'reference-transaction']) {
      symlinkSync(dump, join(repo, '.git/hooks', hook))
      // For a push started by the repository's hook the guard comes before the folder that git puts first.
      assert.deepEqual(seen('git', ['push', '-q', 'local', `HEAD:${hook}-1`], ['PATH']), seen(real, ['push', '-q', 'local', `HEAD:${hook}-2`], ['PATH']))
      rmSync(join(repo, '.git/hooks', hook))
    }
    assert.equal(existsSync(join(dir, 'bash-env.log')), false)
  })

  test('without a git on PATH the run goes on without the guard and a note says why', async () => {
    const PATH = tmp()
    // Everything else stays: the runner needs the tools of its sandbox.
    for (const d of new Set(process.env.PATH.split(':').filter((d) => existsSync(d)).reverse()))
      for (const f of readdirSync(d).filter((f) => f !== 'git')) {
        rmSync(join(PATH, f), { force: true })
        symlinkSync(join(d, f), join(PATH, f))
      }
    const r = await box('', { env: { PATH } })
    assert.equal(r.completes[0]?.status, 'done', r.out)
    assert.equal(r.notes.filter((n) => n === 'push guard off: no git on PATH').length, 1, r.out)
    assert.equal(r.env.PATH, PATH)
    assert.equal(existsSync(join(r.home, '.fermi-git')), false)
  })

  const routes = [{}, { ROUTE: 'codex', CPA_DIR: join(tmp(), 'cpa'), CPA_BIN: '/usr/bin/true' }, { ROUTE: 'grok', CPA_DIR: join(tmp(), 'cpa'), CPA_BIN: '/usr/bin/true' }, { ROUTE: 'antigravity' }]
  for (const route of routes)
    test(`route ${route.ROUTE ?? 'claude'}: the agent finds the guard, and GIT_CONFIG_COUNT that is already set keeps its entries`, async () => {
      const { repo, env, refused } = await scratch()
      const r = await box('', { env: { ...route, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'kept' } })
      assert.equal(r.completes[0]?.status, 'done', r.out)
      const agent = { ...r.env, GIT_SSH_COMMAND: env.GIT_SSH_COMMAND, GIT_SSH_VARIANT: 'simple' }
      assert.equal(agent.GIT_CONFIG_COUNT, '1')
      refused(MAIN, { env: agent })
      const push = spawnSync('git', ['-c', 'alias.x=!git config user.name; git config core.hooksPath', 'x'], { cwd: repo, env: agent, encoding: 'utf8' })
      assert.equal(push.stdout, 'kept\n')
    })

  test('login shells whose profile resets PATH find the guard; a git that a test put first stays first', async () => {
    const { repo, env, dir, refused } = await scratch()
    const home = tmp()
    // As Debian's /etc/profile does; each file is one that bash or sh reads.
    for (const f of ['.profile', '.bash_profile']) writeFileSync(join(home, f), `PATH=${process.env.PATH}`)
    const agent = async () => ({ ...(await box('', { home })).env, GIT_SSH_COMMAND: env.GIT_SSH_COMMAND, GIT_SSH_VARIANT: 'simple' })
    await agent()
    const e = await agent()
    for (const f of ['.profile', '.bash_profile']) assert.equal(readFileSync(join(home, f), 'utf8').split('push guard').length, 2, `${f}: one line after two starts`)
    assert.equal(existsSync(join(home, '.bash_login')), false)
    for (const cmd of ['bash', 'sh']) refused(['-lc', `cd '${repo}' && git push github HEAD:main`], { cmd, env: e })
    script(join(dir, 'stub/git'), 'echo stub')
    writeFileSync(join(home, '.bash_profile'), readFileSync(join(home, '.bash_profile'), 'utf8').replace('PATH=', `PATH=${dir}/stub:`))
    assert.equal(spawnSync('bash', ['-lc', 'git'], { env: e, encoding: 'utf8' }).stdout, 'stub\n')
  })

  for (const proc of ['', 'bind'])
    test(`the guard works inside the sandbox${proc && ' of a Colab box (host /proc)'}`, { skip: !sandboxBackend() && 'no OS sandbox' }, async () => {
      const { repo, env } = await scratch()
      const cmd = `git -C '${repo}' push github HEAD:main`
      const { out, home } = await box(`{ ${cmd}; echo "exit $?"; bash -lc "${cmd}"; echo "exit $?"; } > "$HOME/push.txt" 2>&1`, { env: { GIT_SSH_COMMAND: env.GIT_SSH_COMMAND, GIT_SSH_VARIANT: 'simple', FERMI_SANDBOX_PROC: proc } })
      const said = readFileSync(join(home, 'push.txt'), 'utf8')
      assert.equal(said.match(new RegExp(REFUSED, 'gm'))?.length, 2, said + out)
      assert.equal(said.match(/^exit 1$/gm)?.length, 2, said)
    })

  for (const layout of ['plain', 'husky'])
    test(`a proof command that pushes with GIT_DIR is refused in a ${layout} repository`, async () => {
      const { repo, env, git, refs } = await scratch()
      if (layout === 'husky') {
        git('config', 'core.hooksPath', '.husky/_')
        husky(repo)
      }
      const setup = (work) => script(join(work, 'suite.sh'), `GIT_DIR='${repo}/.git' git push github HEAD:main 2> said; GIT_DIR='${repo}/.git' git push -q github HEAD:feat/a`)
      const r = await runBox({ setup, payload: { prompt: 'do it', proof_contract: JSON.stringify({ kind: 'test', cmd: 'sh suite.sh' }) }, env: { GIT_SSH_COMMAND: env.GIT_SSH_COMMAND, GIT_SSH_VARIANT: 'simple' } })
      assert.equal(r.completes[0]?.status, 'done', r.out)
      assert.match(readFileSync(join(r.work, 'said'), 'utf8'), REFUSED)
      assert.deepEqual(refs(), ['refs/heads/feat/a'])
    })

  test("the runner's own git runs no hook of the repository and not the wrapper while it saves unpushed work", async () => {
    const repoIn = (work) => {
      const repo = join(work, 'repo')
      const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: repo }).status, 0)
      mkdirSync(repo)
      git('init', '-q', '-b', 'main')
      git('commit', '-q', '--allow-empty', '-m', 'one')
      writeFileSync(join(repo, 'new.txt'), 'new\n')
      for (const h of ['post-index-change', 'reference-transaction']) script(join(repo, '.git/hooks', h), `echo ran >> '${work}/hooks.log'`)
    }
    // From here on the wrapper only leaves a mark.
    const cmd = `printf '#!/bin/sh\\necho ran >> "$HOME/wrapper.log"\\n' > "$HOME/.fermi-git/bin/git"; git`
    const r = await box(cmd, { mode: 'crash', payload: { prompt: 'do it', proof_contract: 'x', repo: 'o/r' }, setup: repoIn, env: { SYSTEMD_SHUTDOWN_FILE: '/nonexistent/scheduled' } })
    assert.match(r.completes[0].result, /unpushed work saved: /, r.out)
    assert.equal(existsSync(join(r.work, 'hooks.log')), false)
    assert.equal(readFileSync(join(r.home, 'wrapper.log'), 'utf8').trim(), 'ran\n'.repeat(r.spawns.length).trim(), 'only the calls of the harness')
  })

  test('a guard folder that cannot be written: the run goes on without the guard and a note says why', async () => {
    const home = tmp()
    // Only this folder's writes fail; permissions would not stop a test that runs as root.
    const preload = join(home, 'no-space.mjs')
    writeFileSync(
      preload,
      `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const write = fs.writeFileSync
fs.writeFileSync = (f, ...a) => {
  if (String(f).includes('.fermi-git/')) throw new Error('ENOSPC: no space left on device')
  return write(f, ...a)
}
syncBuiltinESMExports()`,
    )
    const r = await box('', { home, env: { NODE_OPTIONS: `--import=${preload}` } })
    assert.equal(r.completes[0]?.status, 'done', r.out)
    assert.equal(r.notes.filter((n) => n === 'push guard off: ENOSPC: no space left on device').length, 1, r.out)
    assert.equal(r.env.PATH, process.env.PATH)
    assert.equal(existsSync(join(home, '.profile')), false)
  })
})

describe('ISSUE-157: the proof file and the runner\'s own files are uploaded first', () => {
  const RESULT = { prompt: 'do it', proof_contract: JSON.stringify({ kind: 'artifact', name: 'result.md', min_bytes: 20 }) }
  const env = { SYSTEMD_SHUTDOWN_FILE: '/nonexistent/scheduled' }
  const shots = (n) => Array.from({ length: n }, (_, i) => `Shot-${String(i).padStart(2, '0')}.png`)
  const fill = (work, names) => {
    mkdirSync(join(work, 'artifacts'), { recursive: true })
    for (const name of names) writeFileSync(join(work, 'artifacts', name), `the content of ${name}\n`)
  }
  const sent = (r) => r.calls.filter((c) => c.path === '/box/artifact').map((c) => c.artifact)
  const leftOut = (r) => r.notes.filter((n) => n.startsWith('artifacts: '))
  // Like the real gateway: `done` is refused while the contract's file has not arrived.
  const checksProof = () => {
    let arrived = false
    return (url, res, polls, call) => {
      if (call.artifact === 'result.md') arrived = true
      if (url !== '/box/complete' || call.body.status !== 'done' || arrived) return false
      res.end(JSON.stringify({ error: 'proof_unverified', detail: 'artifact_missing: result.md' }))
      return true
    }
  }

  test('60 files that sort before result.md: it is uploaded first, the run is done, one note counts the rest', async () => {
    const r = await runBox({ env, payload: RESULT, setup: (work) => fill(work, [...shots(60), 'result.md']), gateway: checksProof() })
    assert.deepEqual(r.completes.map((c) => c.status), ['done'], r.out)
    assert.deepEqual(sent(r), ['result.md', ...shots(49)])
    assert.deepEqual(leftOut(r), ['artifacts: 11 file(s) left out, over the limit of 50'])
    assert.ok(r.out.includes(leftOut(r)[0]), r.out)
  })

  test('a failed run with 60 files: the patch, the proof file, out.diff and the diagnostics arrive', async () => {
    const setup = (work) => {
      fill(work, [...shots(60), 'result.md', 'out.diff'])
      const repo = join(work, 'repo')
      mkdirSync(repo)
      assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0)
      writeFileSync(join(repo, 'a.txt'), 'unpushed\n')
    }
    const r = await runBox({ mode: 'crash', env, payload: { ...RESULT, repo: 'o/r', branch: 'main' }, setup })
    assert.equal(r.completes[0].status, 'failed', r.out)
    assert.match(r.completes[0].result, /unpushed work saved: unpushed-work\.patch/)
    assert.deepEqual(sent(r), ['unpushed-work.patch', 'result.md', 'out.diff', 'harness-stderr.txt', 'harness-result.json', ...shots(46)])
    assert.deepEqual(leftOut(r), ['artifacts: 14 file(s) left out, over the limit of 50'])
  })

  test('50 files and a folder: all uploaded, no note', async () => {
    const setup = (work) => (fill(work, [...shots(49), 'result.md']), mkdirSync(join(work, 'artifacts', 'A-folder')))
    const r = await runBox({ env, payload: RESULT, setup })
    assert.deepEqual(r.completes.map((c) => c.status), ['done'], r.out)
    assert.deepEqual(sent(r), ['result.md', ...shots(49)])
    assert.deepEqual(leftOut(r), [])
    assert.doesNotMatch(r.out, /left out/)
  })

  test('51 files under a free-text contract: name order, one left out', async () => {
    const r = await runBox({ env, setup: (work) => fill(work, shots(51)) })
    assert.deepEqual(sent(r), shots(50))
    assert.deepEqual(leftOut(r), ['artifacts: 1 file(s) left out, over the limit of 50'])
  })
})

describe('ISSUE-163: the final report outlasts a gateway that is away', () => {
  const NO_LIMIT = { SYSTEMD_SHUTDOWN_FILE: '/nonexistent/scheduled' }
  const env = { ...NO_LIMIT, REPORT_PAUSE_MS: '20' }
  const RESULT = { prompt: 'do it', proof_contract: JSON.stringify({ kind: 'artifact', name: 'result.md' }) }
  const withResult = (work) => {
    mkdirSync(join(work, 'artifacts'))
    for (const name of ['a.txt', 'result.md']) writeFileSync(join(work, 'artifacts', name), 'the proof\n')
  }
  const answer = (status, body) => (res) => {
    res.statusCode = status
    res.end(typeof body === 'string' ? body : JSON.stringify(body))
    return true
  }
  const AWAY = answer(503, { ok: false, error: 'unavailable' })
  // The calls to `path` get these answers in turn, the last one again and again; null: accepted.
  const script = (path, ...answers) => (url, res) => {
    if (url !== path) return false
    return (answers.length > 1 ? answers.shift() : answers[0])?.(res) ?? false
  }
  const five = (a) => [a, a, a, a, a] // more than the three attempts there used to be
  // Runs one box and records when each call came: `at(path)` in epoch ms.
  const run = async (o) => {
    const times = []
    const r = await runBox({ env, ...o, onCall: (c) => times.push([c.path, Date.now()]) })
    assert.equal(r.code, 0, r.out)
    return { ...r, ended: Date.now(), at: (path) => times.filter((t) => t[0] === path).map((t) => t[1]) }
  }
  const sent = (r) => r.calls.filter((c) => c.path === '/box/artifact').map((c) => c.artifact)

  for (const [what, away, extra] of [
    ['answers 5xx', AWAY],
    ['answers 5xx in plain text', answer(502, 'bad gateway')],
    ['answers 200 with a page', answer(200, '<html>one moment</html>')],
    ['answers 200 with nothing', answer(200, '')],
    ['closes the connection', (res) => (res.destroy(), true)],
    ['does not answer', () => true, { API_TIMEOUT_MS: '200' }],
  ])
    test(`a gateway that ${what}: the same report is sent again until it is accepted`, async () => {
      const r = await run({ env: { ...env, ...extra }, gateway: script('/box/complete', ...five(away), null) })
      assert.equal(r.completes.length, 6, r.out)
      for (const c of r.completes) assert.deepEqual(c, { task_id: 't1', status: 'done', result: 'shipped the fix', inference_cost_usd: 0.4321 })
      assert.match(r.out, /complete: http 200\n/)
    })

  test('the pauses grow, and heartbeats go on during them', async () => {
    const r = await run({ env: { ...env, REPORT_PAUSE_MS: '50', HEARTBEAT_MS: '50' }, gateway: script('/box/complete', ...five(AWAY), null) })
    const at = r.at('/box/complete')
    assert.equal(at.length, 6, r.out)
    at.slice(1).forEach((t, i) => assert.ok(t - at[i] >= 50 * 2 ** i - 5, `pause ${i + 1}: ${t - at[i]}ms`))
    const beats = r.at('/box/heartbeat').filter((t) => t > at[4] && t < at[5])
    assert.ok(beats.length >= 3, `${beats.length} heartbeats in the last pause`)
  })

  test('a gateway that stays away: given up after REPORT_RETRY_MS, only then the box ends', async () => {
    const r = await run({ env: { ...env, REPORT_RETRY_MS: '5000' }, gateway: script('/box/complete', AWAY) })
    const at = r.at('/box/complete')
    assert.ok(at.length > 5, r.out)
    assert.ok(at.at(-1) - at[0] > 4500 && at.at(-1) - at[0] <= 5000, `${at.at(-1) - at[0]}ms`)
    assert.ok(r.ended >= at.at(-1))
    assert.match(r.out, /complete failed: http 503; out of time/)
  })

  for (const what of ["agent's time limit", 'scheduled power-off'])
    test(`never sent again past the ${what}`, async () => {
      const limit = Date.now() + 7000
      const scheduled = join(mkdtempSync(join(tmpdir(), 'i163-')), 'scheduled')
      writeFileSync(scheduled, `USEC=${limit * 1000}\nMODE=poweroff\n`)
      const agent = what.startsWith('agent')
      const r = await run({
        ...(agent && { created_at: limit - 100_000 }),
        env: { ...env, ...(agent ? { TTL_SECONDS: '100' } : { SYSTEMD_SHUTDOWN_FILE: scheduled, SHUTDOWN_ABORT_MS: '0' }) },
        gateway: script('/box/complete', AWAY),
      })
      const at = r.at('/box/complete')
      assert.ok(at.length > 5, r.out)
      assert.ok(at.at(-1) < limit && at.at(-1) > limit - 1000, `last attempt ${limit - at.at(-1)}ms before the limit`)
      assert.ok(r.ended < limit + 500)
    })

  test('the proof file is uploaded again before `done`, then the other files', async () => {
    const r = await run({ payload: RESULT, setup: withResult, gateway: script('/box/artifact', ...five(AWAY), null) })
    assert.deepEqual(sent(r), [...Array(6).fill('result.md'), 'a.txt'], r.out)
    assert.equal(r.calls.filter((c) => c.artifact === 'result.md').at(-1).body, 'the proof\n')
    assert.deepEqual(r.completes.map((c) => c.status), ['done'])
  })

  test('one outage has one deadline: proof file and report together', async () => {
    const r = await run({ payload: RESULT, setup: withResult, env: { ...env, REPORT_RETRY_MS: '2000' }, gateway: (url, res) => ['/box/artifact', '/box/complete'].includes(url) && AWAY(res) })
    assert.ok(sent(r).length > 3 && sent(r).every((n) => n === 'result.md'), r.out)
    assert.equal(r.completes.length, 1)
    assert.ok(r.at('/box/complete')[0] - r.at('/box/artifact')[0] < 2500)
  })

  test('the proof file leaves the report its time before the limit', async () => {
    const limit = Date.now() + 9000
    const r = await run({ payload: RESULT, setup: withResult, created_at: limit - 100_000, env: { ...env, TTL_SECONDS: '100', LIMIT_LEAD_MS: '6000' }, gateway: script('/box/artifact', AWAY) })
    assert.ok(sent(r).length > 3, r.out)
    assert.ok(r.at('/box/artifact').at(-1) < limit - 3000)
    assert.equal(r.completes.length, 1)
  })

  test('a file the gateway refuses is not sent again, nor the proof file of a failed run', async () => {
    const refused = await run({ payload: RESULT, setup: withResult, gateway: script('/box/artifact', AWAY, answer(413, { ok: false, error: 'artifact_too_large_or_empty' }), null) })
    assert.deepEqual(sent(refused), ['result.md', 'result.md', 'a.txt'], refused.out)
    const failed = await run({ mode: 'crash', payload: RESULT, setup: withResult, gateway: script('/box/artifact', AWAY) })
    assert.deepEqual(sent(failed), ['result.md', 'harness-stderr.txt', 'harness-result.json', 'a.txt'], failed.out)
  })

  for (const [status, body] of [[401, 'Unauthorized'], [409, { ok: false, error: 'not_found_or_not_claimed' }]])
    test(`a ${status} ends the retries`, async () => {
      const r = await run({ gateway: script('/box/complete', ...five(AWAY), answer(status, body)) })
      assert.equal(r.completes.length, 6, r.out)
      assert.match(r.out, new RegExp(`complete: http ${status}`))
    })

  test('422 proof_unverified: one failed report, which outlasts an outage too', async () => {
    const refusal = answer(422, { ok: false, error: 'proof_unverified', detail: 'target down' })
    const r = await run({ gateway: script('/box/complete', refusal, ...five(AWAY), null) })
    assert.deepEqual(r.completes.map((c) => c.status), ['done', ...Array(6).fill('failed')], r.out)
    assert.equal(r.completes.at(-1).result, 'proof_unverified: target down')
  })

  // Like completeTask in the real gateway: only a claimed task is updated, else 409.
  test('a report that arrived although its answer was lost: the second one changes nothing and ends the run', async () => {
    const stored = []
    let n = 0
    const gateway = (url, res, polls, call) => {
      if (url !== '/box/complete') return false
      if (n++ === 0) return stored.push(call.body), res.destroy(), true
      return n <= 5 ? AWAY(res) : answer(409, { ok: false, error: 'not_found_or_not_claimed' })(res)
    }
    const r = await run({ gateway })
    assert.equal(r.completes.length, 6, r.out)
    assert.deepEqual(stored.map((c) => c.status), ['done'])
    assert.match(r.out, /complete: http 409 not_found_or_not_claimed\n/)
  })

  test('an early `failed` report is sent again too', async () => {
    const payload = { prompt: 'do it', proof_contract: 'free text', repo: 'o/r', branch: '-x' }
    const r = await run({ payload, gateway: script('/box/complete', ...five(AWAY), null) })
    assert.equal(r.completes.length, 6, r.out)
    assert.match(r.completes[5].result, /^invalid branch/)
  })

  test('a first report that is accepted: one call and no pause', async () => {
    const r = await run({ payload: RESULT, setup: withResult, env: { ...env, REPORT_PAUSE_MS: '20000' } })
    assert.deepEqual(sent(r), ['result.md', 'a.txt'])
    assert.equal(r.completes.length, 1)
    assert.ok(r.ended - r.at('/box/artifact')[0] < 5000, r.out)
    assert.doesNotMatch(r.out, /again in/)
  })
})

describe('#166: the Grok Build CLI on the grok route', { concurrency: 4 }, () => {
  const FAKE_GROK = join(ROOT, 'test/fixtures/fake-grok-acp.mjs')
  const jwt = (o) => ['e30', Buffer.from(JSON.stringify(o)).toString('base64url'), 'signature'].join('.')
  const REFRESH = 'fake-xai-refresh-token'
  const login = (o = {}) => ({ type: 'xai', access_token: 'fake-xai-access-token', refresh_token: REFRESH, expired: new Date(Date.now() + 3600_000).toISOString(), email: 'owner@example.com', ...o })
  const script = (file, code) => (writeFileSync(file, code), chmodSync(file, 0o755), file)
  const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])

  // The runner with the pin of a small fake CLI: version, source, size and hash are constants.
  const pinned = (dir, pin) => {
    let src = readFileSync(join(ROOT, 'box-runner.mjs'), 'utf8').replaceAll("from './lib/", `from '${pathToFileURL(ROOT)}/lib/`)
    for (const [k, v] of Object.entries(pin)) {
      const line = new RegExp(`^\t${k}: .*,$`, 'm')
      assert.match(src, line)
      src = src.replace(line, () => `\t${k}: ${JSON.stringify(v)},`)
    }
    const file = join(dir, 'box-runner.mjs')
    writeFileSync(file, src)
    return file
  }

  /** One run. `serve(res, binary)` answers the download, `pin` overrides the pinned values. */
  async function runGrok({ mode = 'success', payload = {}, env = {}, pin = {}, xai = login(), serve = (res, binary) => res.end(binary), installed, onNote, onUpdate, ...rest } = {}) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'i166-')))
    const home = join(dir, 'home')
    mkdirSync(home)
    const events = join(home, 'events.log')
    const binary = `#!/bin/sh\nexec "${process.execPath}" "${FAKE_GROK}" "$@"\n`
    const downloads = []
    const server = http.createServer((req, res) => (downloads.push(req.url), serve(res, binary)))
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    // A proxy that takes a moment to end, as a real one does.
    const proxy = script(join(dir, 'proxy'), `#!${process.execPath}
const log = (event) => require('node:fs').appendFileSync(${JSON.stringify(events)}, JSON.stringify({ event }) + '\\n')
log('proxy up')
if (process.env.PROXY_RENEWS) require('node:fs').writeFileSync(process.env.CPA_DIR + '/xai.json', process.env.PROXY_RENEWS)
process.on('SIGTERM', () => setTimeout(() => {
  if (process.env.PROXY_RENEWS_LAST) require('node:fs').writeFileSync(process.env.CPA_DIR + '/xai.json', process.env.PROXY_RENEWS_LAST)
  log('proxy end')
  process.exit()
}, 300))
// A refused task leaves it to the shutdown of the box: here it ends with its runner.
const runner = process.ppid
setInterval(() => process.ppid === runner || process.exit(), 100)
`)
    const grokDir = join(dir, 'grok-build')
    if (installed !== undefined) (mkdirSync(grokDir), script(join(grokDir, 'grok-1.0.116'), installed))
    const runner = pinned(dir, { cpu: `${process.platform}-${process.arch}`, url: `http://127.0.0.1:${server.address().port}/grok`, bytes: binary.length, sha256: createHash('sha256').update(binary).digest('hex'), ...pin })
    const r = await runBox({
      home,
      runner,
      payload: { prompt: 'do it', proof_contract: 'free text', harness: 'grok-build', ...payload },
      env: { ROUTE: 'grok', CPA_DIR: join(dir, 'cpa'), CPA_BIN: proxy, GROK_BUILD_DIR: grokDir, FAKE_GROK: mode, XAI_API_KEY: 'fake-pay-per-token-key', GROK_COMPAT_CLAUDE_HOOKS: 'true', ANTHROPIC_API_KEY: 'leak', ...env },
      gateway: (url, res) => (url === '/box/inference-auth/update' && onUpdate?.(res)) || url === '/box/inference-auth' && (res.end(JSON.stringify({ ok: true, secrets: { CPA_API_KEY: 'cpa', ...(xai && { CPA_AUTH_XAI: JSON.stringify(xai) }) }, versions: { CPA_AUTH_XAI: 4 } })), true),
      onCall: (call) => call.body.note?.startsWith('harness=') && onNote?.(dir),
      ...rest,
    })
    server.close()
    server.closeAllConnections()
    return { ...r, dir, grokDir, downloads, events: lines(events).map((e) => e.event), runs: lines(join(home, 'grok.log')), rpc: lines(join(home, 'grok-calls.log')) }
  }
  const harnessNotes = (r) => r.notes.filter((n) => n.startsWith('harness='))
  const assertFailed = (r, result) => {
    assert.equal(r.code, 0, r.out)
    assert.equal(r.completes.length, 1, r.out)
    assert.equal(r.completes[0].status, 'failed', r.out)
    assert.match(r.completes[0].result, result)
    assert.equal(r.spawns.length, 0, 'Claude Code does not run instead')
  }
  const prompts = (r) => r.rpc.filter((c) => c.method === 'session/prompt')
  // Nothing of the login but the reason of a failure is in the logs, notes and results.
  const assertNoSecret = (r) => {
    const seen = r.out + JSON.stringify(r.calls)
    for (const s of ['fake-xai-access-token', REFRESH, 'owner@example.com', 'team-of-the-account']) assert.equal(seen.includes(s), false, s)
  }

  test('a full run: argv, handshake, MCP bearer header, result and one harness note', async () => {
    const r = await runGrok({ payload: { effort: 'high' } })
    assert.deepEqual(r.completes, [{ task_id: 't1', status: 'done', result: 'grok build ok', inference_cost_usd: 0 }], r.out)
    assert.equal(r.spawns.length, 0)
    assert.equal(r.runs.length, 1)
    assert.deepEqual(r.runs[0].argv, ['agent', '-m', 'grok-4.7', '--reasoning-effort', 'high', '--always-approve', 'stdio'])
    assert.equal(r.runs[0].cwd, r.work)
    assert.deepEqual(r.rpc.map((c) => c.method), ['initialize', 'authenticate', 'session/new', 'session/prompt'])
    assert.deepEqual(r.rpc[1].params, { methodId: 'grok.com' })
    const { cwd, mcpServers } = r.rpc[2].params
    assert.equal(cwd, r.work)
    assert.equal(mcpServers.length, 1)
    assert.match(mcpServers[0].url, /\/box\/mcp$/)
    assert.deepEqual({ ...mcpServers[0], url: '' }, { type: 'http', name: 'fermi', url: '', headers: [{ name: 'Authorization', value: 'Bearer box-token' }] })
    assert.match(r.rpc[3].params.prompt[0].text, /^do it\n/)
    assert.deepEqual(harnessNotes(r), ['harness=grok-build version=1.0.116 model=grok-4.7 effort=high'])
    assertNoSecret(r)
  })

  test('the payload names the model; without an effort there is no flag, and the note has what the session reports', async () => {
    const r = await runGrok({ payload: { model: 'grok-9' }, env: { GROK_MODEL: 'grok-4.6' } })
    assert.equal(r.completes[0].status, 'done', r.out)
    assert.deepEqual(r.runs[0].argv, ['agent', '-m', 'grok-9', '--always-approve', 'stdio'])
    assert.deepEqual(harnessNotes(r), ['harness=grok-build version=1.0.116 model=grok-9 effort=medium'])
  })

  test('a private home with the config; no refresh token in it or from the helper; no API key or override in the environment', async () => {
    const r = await runGrok({ env: { GROK_CLAUDE_HOOKS_ENABLED: 'true' } })
    const { env, home, helper } = r.runs[0]
    assert.equal(env.GROK_HOME, join(r.home, '.fermi-grok'))
    assert.deepEqual(Object.keys(env).filter((k) => /^(XAI|GROK|ANTHROPIC|CLAUDE)_/.test(k)).sort(), ['GROK_AUTH_EARLY_INVALIDATION_SECS', 'GROK_HOME'])
    assert.equal(home.mode, 0o700)
    assert.deepEqual(home.files.map((f) => [f.name, f.mode]), [['auth-helper.mjs', 0o600], ['config.toml', 0o600]])
    const config = home.files[1].text
    const cells = 'skills = false\nrules = false\nagents = false\nmcps = false\nhooks = false\nsessions = false\n'
    for (const part of ['[cli]\nauto_update = false\n', '[features]\ntelemetry = false\n', '[telemetry]\ntrace_upload = false\n', `[compat.claude]\n${cells}`, `[compat.cursor]\n${cells}`, '[folder_trust]\nenabled = false\n'])
      assert.ok(config.includes(part), config)
    assert.equal(helper.code, 0)
    const { expires_in, ...rest } = JSON.parse(helper.stdout)
    assert.deepEqual(rest, { access_token: 'fake-xai-access-token' })
    assert.ok(expires_in > 3500 && expires_in <= 3600, String(expires_in))
    assert.equal(JSON.stringify(r.runs).includes(REFRESH), false)
  })

  test('the helper takes the end of the access from the token if the login has none', async () => {
    const access_token = jwt({ exp: Math.floor(Date.now() / 1000) + 600 })
    const r = await runGrok({ xai: login({ expired: undefined, access_token }) })
    assert.equal(r.completes[0].status, 'done', r.out)
    const got = JSON.parse(r.runs[0].helper.stdout)
    assert.equal(got.access_token, access_token)
    assert.ok(got.expires_in > 500 && got.expires_in <= 600, String(got.expires_in))
  })

  test('the proxy has ended before the CLI starts, and this harness writes no login back', async () => {
    // The login file changes during the run: no heartbeat and no end of the task may push it.
    const r = await runGrok({ mode: 'slow', env: { HEARTBEAT_MS: '100', PROGRESS_MS: '100', STUCK_MS: '1000' }, onNote: (dir) => writeFileSync(join(dir, 'cpa', 'xai.json'), '{}') })
    assert.equal(r.completes[0].status, 'done', r.out)
    assert.deepEqual(r.events, ['proxy up', 'proxy end', 'cli start'])
    assert.equal(readFileSync(join(r.dir, 'cpa', 'xai.json'), 'utf8'), '{}')
    assert.deepEqual(r.calls.filter((c) => c.path === '/box/inference-auth/update'), [])
  })

  test('a login the proxy itself renewed before it was stopped is pushed once, before the CLI starts', async () => {
    const renewed = JSON.stringify(login({ access_token: 'fake-renewed-access-token' }))
    const r = await runGrok({ env: { PROXY_RENEWS: renewed } })
    assert.equal(r.completes[0].status, 'done', r.out)
    const paths = r.calls.map((c) => (c.body.note?.startsWith('harness=') ? 'cli' : c.path)).filter((p) => p === 'cli' || p === '/box/inference-auth/update')
    assert.deepEqual(paths, ['/box/inference-auth/update', 'cli'])
    assert.deepEqual(r.calls.find((c) => c.path === '/box/inference-auth/update').body, { secrets: { CPA_AUTH_XAI: renewed }, versions: { CPA_AUTH_XAI: 4 } })
    assert.equal(JSON.parse(r.runs[0].helper.stdout).access_token, 'fake-renewed-access-token')
  })

  // Each entry answers one push; the ones after them succeed.
  const pushes = async (answers, o) => {
    const renewed = JSON.stringify(login({ access_token: 'fake-renewed-access-token', refresh_token: 'fake-renewed-refresh-token' }))
    const r = await runGrok({ ...o, env: { PROXY_RENEWS_LAST: renewed, ...o?.env }, onUpdate: (res) => answers.length > 0 && (answers.shift()(res), true) })
    assert.equal(r.completes[0].status, 'done', r.out)
    const sent = r.calls.filter((c) => c.path === '/box/inference-auth/update').map((c) => c.body)
    for (const body of sent) assert.deepEqual(body, { secrets: { CPA_AUTH_XAI: renewed }, versions: { CPA_AUTH_XAI: 4 } })
    for (const s of ['fake-renewed-access-token', 'fake-renewed-refresh-token']) assert.equal(r.out.includes(s), false, s)
    return sent.length
  }
  const oops = (res) => ((res.statusCode = 500), res.end('oops'))
  const oopsJson = (res) => ((res.statusCode = 500), res.end('{"error":"internal"}'))
  // A run with heartbeats, in which the login file changes after the CLI has started.
  const beating = { mode: 'slow', env: { HEARTBEAT_MS: '100', PROGRESS_MS: '100', STUCK_MS: '1500' }, onNote: (dir) => writeFileSync(join(dir, 'cpa', 'xai.json'), '{}') }

  test('a failed push of the renewed login is retried on the heartbeat until it succeeds once, with that login only', async () => {
    assert.equal(await pushes([oops, (res) => res.destroy(), oopsJson], beating), 4)
  })

  test('a failed push of the renewed login is retried at the end of the task', async () => {
    assert.equal(await pushes([oops, oops, oopsJson]), 4)
  })

  test('a version conflict ends the retries: the secret has changed since', async () => {
    assert.equal(await pushes([(res) => res.end('{"ok":false,"error":"version_conflict","current_version":5}')], beating), 1)
  })

  for (const [name, xai, why] of [
    ['has ended', login({ expired: '2026-01-01T00:00:00Z' }), 'the xAI access of this box has ended'],
    ['has no known end', login({ expired: undefined }), 'the xAI login of this box does not say when its access ends'],
    ['is missing', null, 'this box has no readable xAI login'],
  ])
    test(`access that ${name} → api_error 401 with the cause, and the CLI does not start`, async () => {
      const r = await runGrok({ xai })
      assertFailed(r, new RegExp(`^harness api_error 401: xAI sign-in failed: ${why}$`))
      assert.equal(r.runs.length, 0)
      assertNoSecret(r)
    })

  for (const [mode, result, env] of [
    ['browser', /^harness api_error 401: xAI sign-in failed: the CLI did not accept the access of this box/],
    ['auth_error', /^harness api_error 401: xAI sign-in failed: the CLI answered with error -32000/],
    ['auth_hang', /^harness api_error 401: xAI sign-in failed: no answer \| stderr: signed in as \[email\] with \[token\]$/, { GROK_SIGN_IN_MS: '300' }],
  ])
    test(`sign-in failure (${mode}) → api_error 401, no prompt, nothing of the account in the logs`, async () => {
      const r = await runGrok({ mode, env })
      assertFailed(r, result)
      assert.equal(prompts(r).length, 0)
      assertNoSecret(r)
    })

  for (const [mode, result] of [
    ['401', /^harness api_error 401: Unauthorized \(401\)/],
    ['402', /^harness api_error 402: API error \(status 402 Payment Required\)/],
    ['429', /^harness api_error 429: Rate limited: API error \(status 429 Too Many Requests\)/],
  ])
    test(`${mode} on the prompt → the exit reason has the status`, async () => {
      const r = await runGrok({ mode })
      assertFailed(r, result)
      assertNoSecret(r)
    })

  for (const [mode, stderr] of [
    ['token_split', 'request failed: bearer [token] of [email]'],
    ['token_cut', 'request failed: bearer [cut]'],
  ])
    test(`stderr with a secret in parts (${mode}) → none of it in the exit reason, the log and the artifact`, async () => {
      const r = await runGrok({ mode })
      assertFailed(r, /^harness api_error 500: boom/)
      const artifact = r.calls.find((c) => c.artifact === 'harness-stderr.txt')
      for (const text of [r.completes[0].result, r.out, String(artifact.body)]) {
        assert.ok(text.includes(stderr), text)
        assert.equal(/fake-xai-acc|ess-token|owner@|ple\.com/.test(text), false, text)
      }
      assertNoSecret(r)
    })

  test('a long unfinished stderr line does not hold up the runner', async () => {
    const start = Date.now()
    const r = await runGrok({ mode: 'token_blob' })
    assertFailed(r, /^harness api_error 500: boom/)
    assert.ok(Date.now() - start < 20_000, `took ${Date.now() - start} ms`) // over a minute with a quadratic pattern
    const artifact = String(r.calls.find((c) => c.artifact === 'harness-stderr.txt').body)
    assert.ok(artifact.endsWith('x [cut]'), artifact.slice(-80))
  })

  for (const [payload, env, reason] of [
    [{ model: 'no-such-model' }, {}, 'model no-such-model not applied: the session reports model grok-4.7'],
    [{}, { FAKE_GROK_MODEL: 'grok-4.6' }, 'model grok-4.7 not applied: the session reports model grok-4.6'],
  ])
    test(`${reason} → failed with that cause, no prompt, no note`, async () => {
      const r = await runGrok({ mode: 'model_ignored', payload, env: { FAKE_GROK_MODEL: 'grok-4.7', ...env } })
      assertFailed(r, new RegExp(`^harness unknown_error: ${reason}`))
      assert.equal(prompts(r).length, 0)
      assert.deepEqual(harnessNotes(r), [])
    })

  test('an effort the session does not confirm → failed with the cause, no prompt, no note', async () => {
    const r = await runGrok({ mode: 'effort_ignored', payload: { effort: 'low' } })
    assertFailed(r, /^harness unknown_error: effort low not applied: the session reports reasoning_effort medium/)
    assert.equal(prompts(r).length, 0)
    assert.deepEqual(harnessNotes(r), [])
  })

  test('the corrective rerun starts the CLI again, with one harness note', async () => {
    const r = await runGrok({ payload: { proof_contract: JSON.stringify({ kind: 'test', cmd: 'false' }) } })
    assert.equal(r.runs.length, 2, r.out)
    assert.equal(harnessNotes(r).length, 1)
    assert.equal(r.downloads.length, 1)
  })

  test('progress and stuck notes, as on antigravity', async () => {
    const r = await runGrok({ mode: 'slow', env: { PROGRESS_MS: '100', STUCK_MS: '1500' } })
    assert.equal(r.completes[0].status, 'done', r.out)
    assert.ok(r.notes.includes('working: turns=1, last tool=run_terminal_command'), r.notes.join('\n'))
    assert.equal(r.notes.filter((n) => n.startsWith('⚠️ possibly stuck')).length, 1, r.notes.join('\n'))
  })

  test('time limit notice: the turn is cancelled and the same session gets the notice once', async () => {
    // 20 s of limit, a stop 2 s before it and the notice 8 s before that; the proxy start takes 3 s.
    const r = await runGrok({ mode: 'until_notice', env: { TTL_SECONDS: '60', LIMIT_LEAD_MS: '2000', LIMIT_NOTICE_MS: '8000' }, created_at: Date.now() - 40_000 })
    assert.equal(r.completes[0].status, 'done', r.out)
    assert.deepEqual(r.rpc.slice(3).map((c) => c.method), ['session/prompt', 'session/cancel', 'session/prompt'], r.out)
    assert.match(prompts(r)[1].params.prompt[0].text, /TIME LIMIT NOTICE/)
  })

  test('a repo task is told to read the rules files of its clone', async () => {
    const r = await runGrok({ payload: { repo: 'o/r', branch: 'main' } })
    assert.match(prompts(r)[0].params.prompt[0].text, /After the clone, read the AGENTS\.md and CLAUDE\.md files at its root/)
  })

  describe('the binary', { concurrency: 4 }, () => {
    test('downloaded once, executable only after the check; an installed one is checked and used', async () => {
      const r = await runGrok()
      assert.deepEqual(r.downloads, ['/grok'])
      assert.deepEqual(readdirSync(r.grokDir), ['grok-1.0.116'])
      const again = await runGrok({ installed: readFileSync(join(r.grokDir, 'grok-1.0.116'), 'utf8') })
      assert.equal(again.completes[0].status, 'done', again.out)
      assert.deepEqual(again.downloads, [])
    })

    test('an installed file with another checksum is replaced, never run', async () => {
      const r = await runGrok({ installed: '#!/bin/sh\ntouch "$FAKE_DIR/other-ran"\n' })
      assert.equal(r.completes[0].status, 'done', r.out)
      assert.deepEqual(r.downloads, ['/grok'])
      assert.equal(existsSync(join(r.home, 'other-ran')), false)
    })

    for (const [name, o, result] of [
      ['wrong checksum', { serve: (res, binary) => res.end(binary.replace('exec', 'EXEC')) }, /^refused: harness grok-build: wrong checksum: the download has sha256 [0-9a-f]{64}, version 1\.0\.116 has [0-9a-f]{64}$/],
      ['more bytes than the pinned size', { serve: (res, binary) => res.end(`${binary}#`) }, /^refused: harness grok-build: download failed: more than the expected \d+ bytes$/],
      ['HTTP error', { serve: (res) => ((res.statusCode = 404), res.end('gone')) }, /^refused: harness grok-build: download failed: HTTP 404$/],
      ['connection cut', { serve: (res) => (res.writeHead(200, { 'content-length': '100' }), res.write('#!/bin/sh'), setTimeout(() => res.destroy(), 50)) }, /^refused: harness grok-build: download failed: ./],
      ['wrong CPU type', { pin: { cpu: 'linux-other' } }, /^refused: harness grok-build: no binary for \S+: version 1\.0\.116 is pinned for linux-other only$/],
    ])
      test(`${name} → failed with the cause, nothing installed`, async () => {
        const r = await runGrok(o)
        assertFailed(r, result)
        assert.equal(r.runs.length, 0)
        assert.deepEqual(existsSync(r.grokDir) ? readdirSync(r.grokDir) : [], [])
      })

    test('a binary that reports another version is not started as the agent', async () => {
      const r = await runGrok({ env: { FAKE_GROK_VERSION: '1.0.117' } })
      assertFailed(r, /^harness unknown_error: grok --version says 1\.0\.117, not 1\.0\.116/)
      assert.equal(r.runs.length, 0)
    })
  })

  test('the pin is version 1.0.116 with the size and hash of #166', () => {
    const src = readFileSync(join(ROOT, 'box-runner.mjs'), 'utf8')
    for (const s of ["version: '1.0.116'", "cpu: 'linux-x64'", "url: 'https://x.ai/cli/grok-1.0.116-linux-x86_64'", 'bytes: 217_900_104', "sha256: '96b7d436d7405eb8b4da5ad5fd9f97c900b8d63175682aa41db119a5ec1c29c0'"]) assert.ok(src.includes(s), s)
  })

  test('an unknown harness, and grok-build on another route, are refused with the reason', async () => {
    const refused = async (harness, reason, env) => {
      const r = await runBox({ payload: { prompt: 'do it', proof_contract: 'free text', harness, effort: 'high' }, env })
      assert.deepEqual(r.completes, [{ task_id: 't1', status: 'failed', result: reason, inference_cost_usd: 0 }], r.out)
      assert.equal(r.spawns.length, 0)
    }
    await refused('grok-buidl', 'refused: unknown harness "grok-buidl": must be one of claude-code, grok-build')
    await refused(null, 'refused: unknown harness null: must be one of claude-code, grok-build')
    const cpa = { CPA_DIR: join(tmpdir(), 'i166-cpa'), CPA_BIN: '/usr/bin/true' }
    for (const ROUTE of ['claude', 'codex', 'antigravity']) await refused('grok-build', `refused: harness grok-build is not supported on route ${ROUTE}`, { ROUTE, ...cpa })
    await refused('claude-code', 'refused: effort is not supported on route grok', { ROUTE: 'grok', ...cpa })
  })

  // Command and environment of each route as on origin/main @ 0ad7d16.
  describe('without grok-build every route runs as before', { concurrency: 4 }, () => {
    const claudeArgv = (work) => ['-p', '--dangerously-skip-permissions', '--output-format', 'stream-json', '--verbose', '--mcp-config', join(work, '.mcp.json'), '--strict-mcp-config']
    const proxyEnv = (model) => ({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317',
      ANTHROPIC_AUTH_TOKEN: 'cpa',
      ...Object.fromEntries(['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL'].map((k) => [k, model])),
      CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: '1',
    })
    const routes = {
      claude: { argv: claudeArgv, env: () => ({ CLAUDE_CODE_OAUTH_TOKEN: 'tok' }) },
      codex: { argv: claudeArgv, env: () => proxyEnv('gpt-5.6-sol') },
      grok: { argv: claudeArgv, env: () => proxyEnv('grok-4.6') },
      antigravity: {
        argv: (work, home) => ['acp', '--gemini-dir', join(home, '.fermi-agy'), '--app-data-dir', 'antigravity-acp', '--dangerously-skip-permissions'],
        env: (home) => ({ GEMINI_HOME: join(home, '.fermi-agy'), AGY_ACP_FORCE_FILE_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: '1', SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0' }),
      },
    }
    for (const [ROUTE, want] of Object.entries(routes))
      for (const harness of [undefined, 'claude-code'])
        test(`${ROUTE}, harness ${harness ?? 'absent'}`, async () => {
          const dir = realpathSync(mkdtempSync(join(tmpdir(), 'i166-')))
          // Records its argv and environment, then answers as its CLI does.
          const bin = script(join(dir, 'claude'), `#!${process.execPath}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
require('node:fs').writeFileSync(process.env.FAKE_DIR + '/seen.json', JSON.stringify({ argv: process.argv.slice(2), env: process.env }))
if (process.argv[2] !== 'acp') out({ type: 'result', subtype: 'success', is_error: false, result: 'RESULT: same', total_cost_usd: 0.5 })
else
  require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
    const { id, method } = JSON.parse(l)
    if (method === 'session/prompt') out({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'RESULT: same' } } } })
    out({ jsonrpc: '2.0', id, result: { sessionId: 's1', stopReason: 'end_turn' } })
  })
`)
          // Empty: box.env may set a model on a box that runs these tests.
          const given = { ROUTE, CLAUDE_MODEL: '', CLAUDE_BIN: bin, AGY_BIN: bin, CPA_DIR: join(dir, 'cpa'), CPA_BIN: '/usr/bin/true', HEAP_LIMIT_MB: '1000', XAI_API_KEY: 'kept', SSL_CERT_FILE: '/none' }
          const r = await runBox({ env: given, payload: { prompt: 'do it', proof_contract: 'free text', ...(harness && { harness }) } })
          assert.deepEqual(r.completes, [{ task_id: 't1', status: 'done', result: 'same', inference_cost_usd: ROUTE === 'antigravity' ? 0 : 0.5 }], r.out)
          const seen = JSON.parse(readFileSync(join(r.home, 'seen.json'), 'utf8'))
          assert.deepEqual(seen.argv, want.argv(r.work, r.home))
          assert.equal(seen.env.XAI_API_KEY, 'kept')
          const inherited = ['PATH', 'HOME', 'FERMI_URL', 'FERMI_BOX_TOKEN', 'WORKDIR', 'FAKE_DIR', 'FAKE_ONCE', 'FAKE_STALL_FILE', 'POLL_MS', ...Object.keys(given)]
          const system = ['TMPDIR', 'PWD', '__CF_USER_TEXT_ENCODING'] // of the sandbox and the OS
          const added = Object.fromEntries(Object.entries(seen.env).filter(([k]) => ![...inherited, ...system].includes(k)))
          assert.deepEqual(added, {
            NODE_OPTIONS: '--max-old-space-size=1000',
            IS_SANDBOX: '1',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            DISABLE_TELEMETRY: '1',
            DISABLE_AUTOUPDATER: '1',
            DISABLE_ERROR_REPORTING: '1',
            ...want.env(r.home),
          })
          assert.equal(r.notes.some((n) => n.startsWith('harness=')), false)
        })
  })
})
