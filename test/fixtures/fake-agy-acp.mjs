// Fake headless Antigravity CLI (`antigravity acp`, v1.5.14+) for box-runner tests.
// Speaks NDJSON JSON-RPC 2.0 over stdio and records spawn metadata + RPC calls to
// $FAKE_DIR/acp.log. Modes via FAKE_ACP:
//   success       full handshake, permission round-trip, tool_call, message chunk, end_turn
//   async_sub     spawns invoke_subagent, returns end_turn while waiting, then wakes via session/update with RESULT:
//   oauth_url     prints a Google OAuth URL line on stderr during authenticate and waits
//   oauth_stdout  the same on stdout, in the words of `antigravity acp --login` 1.5.14
//   sign_in_error answers authenticate with the RPC error of 1.5.14 without a valid login
//   auth_required answers session/new with the RPC error of 1.5.14 without a valid login
//   oauth_quoted  success, with the OAuth URL in the tool call, its output and the message text
//   sign_in_quoted answers session/prompt with the RPC error in FAKE_RPC_ERROR
//   429           returns a JSON-RPC RESOURCE_EXHAUSTED / 429 error on session/prompt
//   slow          emits tool_call, stalls until FAKE_STALL_FILE appears, then finishes
//   crash         writes to stderr and exits 3
// Each RPC method and its params is also appended to $FAKE_DIR/acp-calls.log on receipt, so a
// run that never reaches session/prompt still leaves its calls.
// session/new and session/set_config_option return `configOptions`, as ACP does. The
// thought_level values depend on the model: before one is set only the decoy `initial-*` ids
// are offered. FAKE_ACP_LEVEL changes the option handling:
//   ids           offers lower-case ids with names that match no level (default: opaque ids, names match)
//   grouped       offers the levels inside an option group
//   absent        no thought_level option
//   no_high       thought_level without High
//   error         set_config_option thought_level returns an RPC error
//   ignored       accepts the call, currentValue stays
//   stateless     accepts the call, returns no configOptions
//   model_error   set_config_option model returns an RPC error
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const mode = process.env.FAKE_ACP ?? 'success'
const levelMode = process.env.FAKE_ACP_LEVEL ?? ''
const ENV_KEYS = [
  'GEMINI_HOME',
  'AGY_ACP_FORCE_FILE_STORAGE',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
  'SSH_CONNECTION',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
]

if (mode === 'crash') {
  process.stderr.write('boom: acp crashed\n')
  process.exit(3)
}

const OAUTH_URL = 'https://accounts.google.com/o/oauth2/auth?client_id=test'
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')
const geminiHome = process.env.GEMINI_HOME ?? ''
const tokenPath = join(geminiHome, 'antigravity-acp', 'antigravity-oauth-token')
const settingsPath = join(geminiHome, 'antigravity-acp', 'settings.json')

const record = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: Object.fromEntries(ENV_KEYS.filter((k) => k in process.env).map((k) => [k, process.env[k]])),
  tokenFile: existsSync(tokenPath) ? readFileSync(tokenPath, 'utf8') : null,
  settingsFile: existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : null,
  calls: [],
  permissionChoice: null,
}

const flushRecord = () => {
  if (process.env.FAKE_DIR) {
    appendFileSync(join(process.env.FAKE_DIR, 'acp.log'), JSON.stringify(record) + '\n')
  }
}

const current = { mode: 'default', model: 'initial-model', thought_level: 'initial-none' }
const configOptions = () => {
  const names = ['None', 'Low', 'Medium', 'High', 'Extra', 'Max'].filter((n) => levelMode !== 'no_high' || n !== 'High')
  let levels = names.map((name, i) => {
    if (current.model === 'initial-model') return { value: `initial-${name.toLowerCase()}`, name }
    return levelMode === 'ids' ? { value: name.toLowerCase(), name: `Level ${i}` } : { value: `tl-${name.toUpperCase()}`, name }
  })
  if (levelMode === 'grouped') levels = [{ group: 'all', name: 'All', options: levels }]
  return [
    { id: 'mode', type: 'select', currentValue: current.mode, options: [{ value: 'default', name: 'Default' }, { value: 'auto', name: 'Auto' }] },
    { id: 'model', type: 'select', currentValue: current.model, options: [] },
    ...(levelMode === 'absent' ? [] : [{ id: 'thought_level', type: 'select', currentValue: current.thought_level, options: levels }]),
  ]
}

let pendingPerm = null
let buf = ''

async function handle(msg) {
  if (msg.id != null && !msg.method) {
    if (pendingPerm && msg.id === pendingPerm.id) {
      record.permissionChoice = msg.result?.outcome ?? null
      const resolve = pendingPerm.resolve
      pendingPerm = null
      resolve()
    }
    return
  }
  record.calls.push({ method: msg.method, params: msg.params })
  if (process.env.FAKE_DIR) appendFileSync(join(process.env.FAKE_DIR, 'acp-calls.log'), JSON.stringify({ method: msg.method, params: msg.params }) + '\n')
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
  }
  if (msg.method === 'authenticate') {
    if (mode === 'oauth_url') {
      flushRecord()
      process.stderr.write(`Please sign in at ${OAUTH_URL}\n`)
      return
    }
    if (mode === 'oauth_stdout') {
      process.stdout.write(`Open this link in a browser to log in with Google:\n\n  ${OAUTH_URL}\n\n`)
      return
    }
    if (mode === 'sign_in_error') {
      const message = "No browser is available here (this is a remote (SSH) session, so the browser's sign-in redirect can't reach this machine). Run `agy acp --login` in a terminal on this machine, then retry; or use a Gemini API key."
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message } })
    }
    return send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
  if (msg.method === 'session/new') {
    if (mode === 'auth_required') return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } })
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-fake-1', configOptions: configOptions() } })
  }
  if (msg.method === 'session/set_mode') {
    return send({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
  if (msg.method === 'session/set_config_option') {
    const { configId, value } = msg.params
    const isLevel = configId === 'thought_level'
    if ((levelMode === 'error' && isLevel) || (levelMode === 'model_error' && configId === 'model')) {
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Invalid params', data: `rejected ${configId} ${value}` } })
    }
    if (!(levelMode === 'ignored' && isLevel)) current[configId] = value
    return send({ jsonrpc: '2.0', id: msg.id, result: levelMode === 'stateless' && isLevel ? {} : { configOptions: configOptions() } })
  }
  if (msg.method === 'session/prompt') {
    if (mode === '429') {
      flushRecord()
      return send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: 'RESOURCE_EXHAUSTED: 429 quota exceeded' },
      })
    }
    if (mode === 'sign_in_quoted')
      return send({ jsonrpc: '2.0', id: msg.id, error: JSON.parse(process.env.FAKE_RPC_ERROR) })
    if (mode === 'oauth_quoted') {
      const update = (u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-fake-1', update: u } })
      update({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: `grep ${OAUTH_URL}`, kind: 'execute' })
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: OAUTH_URL } }] })
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `The file has ${OAUTH_URL.replace('/auth?', '/v2/auth?')}\nRESULT: quoted ok` } })
      return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
    }
    if (mode === 'async_sub') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-fake-1',
          update: { sessionUpdate: 'tool_call', title: 'Run invoke_subagent', kind: 'other' },
        },
      })
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-fake-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Spawned subagents. Waiting for them to finish.' },
          },
        },
      })
      flushRecord()
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-fake-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '\n\nAll subagents done.\nRESULT: async swarm ok' },
            },
          },
        })
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-fake-1',
            update: { sessionUpdate: 'usage_update', used: 1000, size: 1000000 },
          },
        })
      }, 150)
      return
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-fake-1',
        update: { sessionUpdate: 'tool_call', title: 'Run invoke_subagent', kind: 'other' },
      },
    })
    await new Promise((resolve) => {
      pendingPerm = { id: 9001, resolve }
      send({
        jsonrpc: '2.0',
        id: 9001,
        method: 'session/request_permission',
        params: {
          sessionId: 'sess-fake-1',
          options: [
            { optionId: 'opt-once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'opt-always', kind: 'allow_always', name: 'Always allow' },
          ],
        },
      })
    })
    if (mode === 'slow' && process.env.FAKE_STALL_FILE) {
      while (!existsSync(process.env.FAKE_STALL_FILE)) await new Promise((r) => setTimeout(r, 20))
    }
    if (process.env.FAKE_ACP_ROTATE === '1' && existsSync(tokenPath)) {
      writeFileSync(tokenPath, JSON.stringify({ token: { refresh_token: 'rotated-local' }, auth_method: 'oauth-personal' }))
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-fake-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'All subagents completed.\nRESULT: antigravity swarm ok' },
        },
      },
    })
    flushRecord()
    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `unknown ${msg.method}` } })
}

process.stdin.on('data', (d) => {
  buf += d
  let nl
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (!line) continue
    handle(JSON.parse(line)).catch((e) => {
      process.stderr.write(String(e) + '\n')
      process.exit(1)
    })
  }
})
