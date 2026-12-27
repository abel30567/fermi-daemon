// Fake Grok Build CLI (`grok agent … stdio`, 1.0.116) for box-runner tests. Speaks NDJSON
// JSON-RPC 2.0 over stdio, in the shapes the real CLI answers with. Records to $FAKE_DIR:
//   grok.log         one line per start: argv, cwd, env, GROK_HOME, what the auth helper gave
//   grok-calls.log   each RPC method with its params, on receipt
//   events.log       `cli start`, after what the fake proxy wrote there
// Modes via FAKE_GROK:
//   success          full handshake, permission round-trip, tool call, answer, end_turn
//   browser          the sign-in falls back to the browser, as when the helper fails, and waits
//   auth_error       `authenticate` returns an error that names the account
//   auth_hang        `authenticate` gets no answer
//   401, 402, 429    session/prompt returns that API error
//   token_split      session/prompt prints the access and an address in two parts each, then an API error
//   token_cut        the same, but only the first part of the access, with no newline
//   token_blob       the same, but one unfinished line: 128 KB without a space, then a word
//   model_ignored    the session has FAKE_GROK_MODEL, whatever model was asked for
//   effort_ignored   the session keeps another reasoning_effort
//   slow             stalls after the tool call until FAKE_STALL_FILE appears
//   until_notice     works until session/cancel, then answers the time limit notice
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const mode = process.env.FAKE_GROK ?? 'success'
const argv = process.argv.slice(2)
if (argv[0] === '--version') {
  console.log(`grok ${process.env.FAKE_GROK_VERSION ?? '1.0.116'} (d45bc0d81417)`)
  process.exit()
}

const record = (file, o) => appendFileSync(join(process.env.FAKE_DIR, file), JSON.stringify(o) + '\n')
record('events.log', { event: 'cli start' })
const dir = process.env.GROK_HOME
const files = readdirSync(dir).sort().map((name) => ({ name, mode: statSync(join(dir, name)).mode & 0o777, text: readFileSync(join(dir, name), 'utf8') }))
const start = { argv, cwd: process.cwd(), env: process.env, home: { mode: statSync(dir).mode & 0o777, files } }

const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n')
const update = (u) => send({ method: 'session/update', params: { sessionId: 'grok-1', update: u } })
const say = (text) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined)
const API_ERRORS = {
  401: { code: -32603, message: 'Internal error', data: { message: 'Unauthorized (401) from the API for owner@example.com', http_status: 401 } },
  402: { code: -32603, message: 'Internal error', data: { message: 'API error (status 402 Payment Required): no credits', http_status: 402 } },
  token_split: { code: -32603, message: 'Internal error', data: { message: 'boom', http_status: 500 } },
  429: { code: -32003, message: 'Rate limited', data: 'API error (status 429 Too Many Requests): slow down' },
}
API_ERRORS.token_cut = API_ERRORS.token_blob = API_ERRORS.token_split

let openPrompt = null
let permission = null
let access = ''

async function handle({ id, method, params }) {
  if (!method) return permission?.()
  record('grok-calls.log', { method, params })
  const reply = (result) => send({ id, result })
  if (method === 'initialize') return reply({ protocolVersion: 1, authMethods: [{ id: 'grok.com', name: 'Grok' }] })
  if (method === 'authenticate') {
    const command = JSON.parse(start.home.files.find((f) => f.name === 'config.toml').text.match(/^auth_provider_command = (.*)$/m)[1])
    const { status, stdout } = spawnSync('sh', ['-c', command], { encoding: 'utf8' })
    record('grok.log', { ...start, helper: { code: status, stdout } })
    access = JSON.parse(stdout).access_token
    process.stderr.write(`signed in as owner@example.com with ${access}\n`)
    if (mode === 'browser') return process.stderr.write('Signing in with browser instead...\n')
    if (mode === 'auth_hang') return
    if (mode === 'auth_error') return send({ id, error: { code: -32000, message: 'owner@example.com of team-of-the-account may not sign in' } })
    return reply({ _meta: { email: 'owner@example.com', auth_mode: 'External', team_name: 'team-of-the-account' } })
  }
  if (method === 'session/new') {
    const effort = mode === 'effort_ignored' ? 'medium' : (flag('--reasoning-effort') ?? 'medium')
    const options = ['low', 'medium', 'high', 'xhigh'].map((value) => ({ value, name: value }))
    return reply({
      sessionId: 'grok-1',
      configOptions: [
        { id: 'model', category: 'model', type: 'select', currentValue: mode === 'model_ignored' ? process.env.FAKE_GROK_MODEL : flag('-m'), options: [] },
        { id: 'reasoning_effort', category: 'thought_level', type: 'select', currentValue: effort, options },
      ],
    })
  }
  if (method === 'session/cancel') return send({ id: openPrompt, result: { stopReason: 'cancelled' } })
  if (method !== 'session/prompt') return send({ id, error: { code: -32601, message: `unknown ${method}` } })
  if (mode.startsWith('token_')) {
    const parts = [`request failed: bearer ${access.slice(0, 12)}`, `${access.slice(12)} of owner@exam`, 'ple.com\n']
    for (const part of mode === 'token_blob' ? ['x'.repeat(131072) + ' tail'] : mode === 'token_cut' ? parts.slice(0, 1) : parts) {
      process.stderr.write(part)
      await new Promise((r) => setTimeout(r, 150))
    }
  }
  if (API_ERRORS[mode]) return send({ id, error: API_ERRORS[mode] })
  update({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'run_terminal_command' })
  if (mode === 'until_notice' && !params.prompt[0].text.includes('TIME LIMIT NOTICE')) return (openPrompt = id)
  await new Promise((resolve) => {
    permission = resolve
    send({ id: 'p1', method: 'session/request_permission', params: { options: [{ optionId: 'yes', kind: 'allow_once' }] } })
  })
  while (mode === 'slow' && !existsSync(process.env.FAKE_STALL_FILE)) await new Promise((r) => setTimeout(r, 20))
  say('All done.\nRESULT: grok build ok')
  reply({ stopReason: 'end_turn' })
}

createInterface({ input: process.stdin }).on('line', (l) => handle(JSON.parse(l)))
