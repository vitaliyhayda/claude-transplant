#!/usr/bin/env node
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn, spawnSync } from 'node:child_process'
import { createDecipheriv, createHash, pbkdf2Sync, randomUUID } from 'node:crypto'
import { constants, createReadStream, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { copyFile, link, lstat, mkdir, mkdtemp, open, readdir, readFile as readBytes, readlink, realpath, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { getHeapStatistics } from 'node:v8'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const VERSION = JSON.parse(readFileSync(path.join(HERE, 'package.json'), 'utf8')).version
const OLDER_MOVE = 'An older version started this move. Finish it with npx claude-transplant@4.1.6 finish'
const TYPES = new Set(['user', 'assistant', 'attachment', 'system', 'progress'])
const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const UUID = new RegExp(`^${UUID_PATTERN}$`, 'i')
const UUIDS = new RegExp(UUID_PATTERN, 'gi')
const LOCAL_RECORD = new RegExp(`^local_${UUID_PATTERN}$`, 'i')
const RECEIPT_FILE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}\.json$/
const NOTE = 'restart Claude Desktop to see them'
const WORKER_OWNS = 'running worker owns the session'
const SCHEDULER_OWNS = 'Desktop scheduler requires an approved restart'
const TASK_STATE_KEYS = ['recordedSkips', 'runRetries']
const PARENT_MISSING = 'parent Desktop record is absent from the target and move'
const TASK_FAMILY_BLOCKED = 'scheduled task family blocked by'
const desktopExecutable = (file) => typeof file === 'string' && file.endsWith('/Claude.app/Contents/MacOS/Claude')
const SHUTDOWN_WAIT = 30_000
const SIDECARS_CHANGED = 'sidecars changed while reading'
const REOPEN_RESERVE = 8_000
const STALL_WAIT = 60_000
const localActivity = new AsyncLocalStorage()
const productive = () => localActivity.getStore()?.progress()
const readFile = async (...args) => { const data = await readBytes(...args); productive(); return data }
const LABEL = 'io.github.vitaliyhayda.claude-transplant'
const SEMANTIC_VERSION = 3
const CACHE_VERSION = 14
const ARTIFACT_BYTES = 512 * 1024 * 1024
const ARTIFACT_LINE_BYTES = 16 * 1024 * 1024
export const TORN_RECORD_LIMIT = Object.freeze({ pieces: 8192, bytes: 16 * 1024 * 1024 })
const RESTART_LOG_BYTES = 1024 * 1024
const RUNTIME_KEYS = ['slug', 'promptId', 'parentUuid', 'version', 'cwd', 'gitBranch']
const MESSAGE_RUNTIME_KEYS = ['id', 'usage', 'diagnostics', 'stop_reason', 'stop_sequence', 'stop_details']
const ACCOUNT_ERROR_KEYS = ['error', 'errorAt', 'priorErrorMark']
const RECORD_RUNTIME_KEYS = ['lastActivityAt', 'lastFocusedAt', 'completedTurns', ...ACCOUNT_ERROR_KEYS, 'lastSpawnRootDetected', 'promptAppendSnapshot', 'reportFindingsCard', 'scratchPromptRecents', 'writtenBranches', 'prs']
const DURABLE_RECORD_KEYS = ['title', 'isArchived', 'isStarred']
const recordSnapshot = record => Object.fromEntries(['sessionId', 'cliSessionId', 'cwd', 'originCwd', ...DURABLE_RECORD_KEYS].filter(key => Object.hasOwn(record, key)).map(key => [key, record[key]]))
const REMOTE_TAGS = new Set(['remote-control-sdk', 'remote-control-repl'])
const HELP = `claude-transplant   move Claude Code history between accounts

  claude-transplant             pick from → to, move, retire the source entries, print receipt
  claude-transplant --dry-run   plan only, write nothing, refuses while a move or recovery is pending
  claude-transplant undo        restore source entries and task registrations, with restart approval if needed
  claude-transplant finish      recover interrupted transfers, finish held records or active-source cloud work
  claude-transplant keep-local  cancel held work and cloud checks, keep completed moves
  claude-transplant accounts    list accounts, may read identity and memberships from claude.ai
  claude-transplant phone-names restore generated Remote Control names after a move, --dry-run previews the count
  claude-transplant restart     plan an explicit Desktop restart
  claude-transplant sweep       verify placed metadata and retry the active pending source
  claude-transplant menubar     install the menubar app, --snapshot <png>, --remove uninstalls

  --from <match> --to <match>   skip the picker, match on email, org name, or uuid prefix
  --cloud                       reconcile active source, queue remaining local work and known source mirrors
  --move-only                   move eligible records without restarting Desktop
  --restart-approved <token>    execute the exact restart plan previously displayed
  --json                        machine-readable output
  --version

  Local CLI moves need no network or Keychain unless recovering pending cloud work.
  accounts may use Desktop's cookie database and Safe Storage in Keychain to read
  identity and memberships from claude.ai.
  --cloud checks source Remote Control copies and archives only verified copies.
  If a move stops, keep-local keeps completed moves and leaves unmoved sessions in their
  sources. undo reverses the move. finish continues held work and source cloud checks.
`

const sha = (data) => createHash('sha256').update(data).digest('hex')
const memoryTarget = total => Math.floor(total * 0.2)
export const menubarHeapMiB = (total = os.totalmem(), heap = getHeapStatistics().heap_size_limit) => Math.max(Math.ceil(heap / 1024 / 1024), Math.floor(memoryTarget(total) * 0.65 / 1024 / 1024))
const memoryErrorCode = error => error.code === 'ERR_STRING_TOO_LONG' || error instanceof RangeError && error.message === 'Invalid string length' ? 'CLOUD_PARSER_LIMIT' : error.code
export function memoryBudget(io = {}) {
  const limit = memoryTarget(io.total ?? os.totalmem())
  const heap = io.heap ?? getHeapStatistics().heap_size_limit
  const usage = io.usage ?? (() => process.memoryUsage())
  const available = io.available ?? (() => process.availableMemory?.() ?? os.freemem())
  const platform = io.platform ?? process.platform, now = io.now ?? Date.now
  const probe = io.pressure ?? (() => {
    const result = spawnSync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { encoding: 'utf8', timeout: 1000, maxBuffer: 1024 })
    return result.status === 0 ? Number(result.stdout.trim()) : null
  })
  let sampledAt = -Infinity, level = null
  const pressure = () => {
    if (platform !== 'darwin') return null
    const at = now()
    if (at < sampledAt || at - sampledAt >= 1000) {
      sampledAt = at
      try { const value = probe(); level = [1, 2, 4].includes(value) ? value : null } catch { level = null }
      sampledAt = now()
    }
    return level
  }
  let reserved = 0
  const remaining = () => {
    const { rss, heapUsed } = usage()
    return Math.max(0, Math.min(limit - rss, heap - heapUsed) * 0.8 - reserved)
  }
  const check = (bytes = 0) => {
    const level = pressure()
    if (level === 4 || level === null && bytes >= Math.max(0, available() * 0.8 - reserved)) throw Object.assign(new Error('Waiting for memory to verify history'), { code: 'CLOUD_MEMORY_PRESSURE' })
    const room = remaining()
    if (bytes > room || room === 0) throw Object.assign(new Error('This operation exceeded its memory budget'), { code: 'CLOUD_MEMORY_BUDGET' })
  }
  return {
    limit, heap, signature: `${limit}:${heap}:${process.versions.node}`, check,
    parallel: () => {
      const { rss, heapUsed } = usage()
      const level = pressure(), used = Math.max((rss + reserved) / limit, (heapUsed + reserved) / heap)
      if (level === 2 || level === 4 || platform === 'darwin' && level === null) return 1
      return used < 0.5 && (level === 1 || available() > Math.min(512 * 1024 * 1024, limit / 4)) ? 8 : used < 0.75 ? 2 : 1
    },
    read: async response => {
      const chunks = []
      let bytes = 0
      try {
        check()
        if (response.body) for await (const chunk of response.body) {
          check(chunk.byteLength * 4)
          reserved += chunk.byteLength * 4
          bytes += chunk.byteLength
          chunks.push(chunk)
        }
        const text = Buffer.concat(chunks, bytes).toString('utf8')
        const value = text ? JSON.parse(text) : null
        check()
        return value
      } catch (error) {
        if (memoryErrorCode(error) === 'CLOUD_PARSER_LIMIT') error.code = 'CLOUD_PARSER_LIMIT'
        throw error
      } finally { reserved -= bytes * 4 }
    }
  }
}
let sharedMemory
const operationMemory = () => sharedMemory ??= memoryBudget()
const selectedMemory = options => options.memory ?? options.cloud?.memory ?? operationMemory()
const memorySignature = memory => memory.signature ?? `${memory.limit ?? operationMemory().limit}:${memory.heap ?? operationMemory().heap}:${process.versions.node}`
let artifactEngineHash
const artifactEngine = () => artifactEngineHash ??= sha(readFileSync(fileURLToPath(import.meta.url)))
const sortKeys = (v) => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v
const stable = (v) => JSON.stringify(sortKeys(v))
const jsonText = (value, spacing = 2) => `${JSON.stringify(value, null, spacing || undefined)}\n`
const short = (id) => id.slice(0, 8)
const count = (v) => v.toLocaleString('en-US')
const quantity = (value, singular, plural = `${singular}s`) => `${count(value)} ${value === 1 ? singular : plural}`
const exists = (p) => stat(p).then(() => true, () => false)
const readJson = async (p) => JSON.parse(await readFile(p, 'utf8'))
const stamp = () => new Date().toISOString().slice(0, 23).replace(/[:.]/g, '-')
const accountRef = ({ account, org, label }) => ({ account, org, label })
const sameAccount = (a, b) => Boolean(a && b && a.account === b.account && a.org === b.org)
const sameLogin = (a, b) => Boolean(a?.account && a.account === b?.account && (b.state == null || b.state === 'known'))
const localCloudPending = (account, retiring = new Set()) => Boolean(account && (account.unreadable.length || account.sessions.some((session) => !session.archived && !retiring.has(session.file))))
const accountLabel = (row) => row.accountLabel ?? row.label ?? `${short(row.account)} · ${short(row.org)}`
const sourceProgress = source => source ? { sourceId: `${source.account}/${source.org}`, sourceLabel: accountLabel(source) } : {}
const retryableCode = code => ['RESTART_PLAN_CHANGED', 'RESTART_APPROVAL_CHANGED', 'QUIT_UNCONFIRMED', 'REOPEN_FAILED'].includes(code)
const loginLabel = (row) => accountLabel(row).split(' · ')[0]
const openCloudChecks = (receipt) => (receipt.cloudChecks ?? []).filter((check) => !['complete', 'cancelled', 'blocked-local'].includes(check.status))
const actionableCloudFailure = (receipt, row) => row.cloudAccount && !keptCopy(receipt)(row) && !row.blockedByLocal?.length && receiptCloudCheck(receipt, { account: row.cloudAccount, org: row.cloudOrg })?.status !== 'cancelled'
const cloudCheckLabels = (receipt) => [...new Set(openCloudChecks(receipt).map((check) => check.label))]
const waitingSessions = (receipt) => [...new Map([
  ...(receipt.held ?? []).map(row => ({ id: row.id, title: row.title, localId: row.id, recordId: row.recordId })),
  ...openCloudChecks(receipt).flatMap(check => check.waiting ?? [])
].map(row => [row.localId ?? remoteId(row.id) ?? row.id, row])).values()]
const heldCount = (held = []) => new Set(held.flatMap(row => row.sources?.map(source => source.file ?? `${source.account}/${source.org}/${source.id}`) ?? [row.id])).size
const cloudCancelToken = (file, check) => sha(stable({ file, account: check.account, org: check.org, sessionIds: check.sessionIds ? [...new Set(check.sessionIds)].sort() : null }))

export function pendingPresentation(receipt, source, account, mode, table = [], scheduler = false, timeouts = new Map(), identity = null) {
  const empty = { pendingState: null, pendingAction: null, pendingCount: null, pendingAutomatic: false }
  if (!source) return empty
  if (mode === 'partial') return { ...empty, pendingState: 'partial', pendingAction: 'blocked', pendingCount: receiptSummary(receipt).notMoved.filter(row => sameAccount(row, source)).length }
  if (mode === 'recovery') return { ...empty, pendingState: 'interrupted', pendingAction: 'finish' }
  if (mode === 'undo') return { ...empty, pendingState: receipt.remoteUndoing?.length ? 'undo-login' : 'undo', pendingAction: receipt.remoteUndoing?.length && !account.signedIn ? 'sign-in' : 'finish', pendingPartial: (receipt.remoteUndoing?.length ?? 0) < (receipt.remote?.length ?? 0) }
  if (mode === 'local') {
    const held = (receipt.held ?? []).filter(row => row.sources.some(member => sameAccount(member, source)))
    const owned = table.filter(worker => worker.worker && worker.pid !== worker.desktopPid && held.some(row => ownsWorker(new Set(worker.ids), row.id, row.recordId)))
    const external = owned.some(worker => !worker.desktopPid)
    const automatic = held.length > 0 && held.every(row => row.release === 'worker') && !scheduler && !external
    const open = held.filter(row => owned.some(worker => ownsWorker(new Set(worker.ids), row.id, row.recordId)))
    const seconds = new Set(open.map(row => timeouts.get(row.recordId?.toLowerCase())))
    return { ...empty, pendingState: external ? 'external' : automatic && owned.length ? 'open' : 'held', pendingCount: held.length ? heldCount(held) : null, pendingAutomatic: automatic,
      pendingOpenCount: new Set(open.map(row => row.id)).size,
      pendingIdleSeconds: automatic && open.length === held.length && seconds.size === 1 ? [...seconds][0] ?? null : null,
      pendingAction: external ? 'wait' : owned.length || scheduler ? 'restart' : 'finish' }
  }
  const failures = source.failures ?? [], waiting = source.waiting ?? []
  const pending = [...failures, ...waiting]
  const ids = [...new Set(pending.map(row => row.id).filter(Boolean))]
  const archived = new Set((receipt.remote ?? []).filter(row => sameAccount(row, source)).map(row => remoteId(row.id)))
  const count = failures.some(row => !row.id) ? null : ids.length || (source.sessionIds ? source.sessionIds.filter(id => !archived.has(remoteId(id))).length : null)
  const blocked = historyLimited(source)
  const state = blocked ? failures.some(row => row.code === 'CLOUD_BUDGET_LIMIT') ? 'budget-limit' : failures.some(row => row.code === 'CLOUD_PARSER_LIMIT') ? 'parser-limit' : 'limit'
    : failures.length && failures.every(row => row.code === 'CLOUD_AUTH_PENDING') ? 'login'
    : failures.length && failures.every(row => row.code === 'CLOUD_MEMORY_PRESSURE') ? 'memory'
    : failures.length || waiting.some(row => row.code === 'CLOUD_MEMORY_DEFERRED') ? 'waiting' : waiting.length ? 'cloud-open' : 'cleanup'
  const action = blocked ? 'blocked' : !account.signedIn ? 'sign-in' : waiting.length && canRestartWaiting({ cloudChecks: [source] }, table) ? 'restart' : 'wait'
  return { pendingState: state, pendingAction: action, pendingCount: count, pendingAutomatic: !blocked,
    pendingRetryAt: account.signedIn && !blocked && state !== 'cloud-open' ? cloudRetryAt(receipt, source, identity) : null }
}
const needsRecovery = (receipt) => Boolean(receipt.pending || receipt.retiring || receipt.finalizing || receipt.undoing || receipt.remotePending || receipt.remoteUndoing?.length)
const recoveryFamilies = (receipt) => {
  const transfers = receipt.taskTransfers ?? [], checkpoint = receipt.appendCheckpoint
  if (!checkpoint) return transfers
  if (['sessions', 'superseded'].some(key => !Number.isSafeInteger(checkpoint[key]) || checkpoint[key] < 0 || checkpoint[key] > (receipt[key]?.length ?? 0)) || !Array.isArray(checkpoint.held)) throw new Error('invalid append checkpoint')
  if (receipt.undoing) return transfers
  const offset = checkpoint.taskTransfers
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > transfers.length) throw new Error('invalid append checkpoint')
  const committed = (receipt.sessions ?? []).slice(0, checkpoint.sessions).filter(row => row.taskFamily).map(row => [row.taskFamily, row.targetRecordId])
  const expected = transfers.slice(0, offset).flatMap(family => family.recordIds.map(id => [family.key, id]))
  const retired = new Set((receipt.superseded ?? []).slice(0, checkpoint.superseded).filter(row => row.source).flatMap(row => row.moved.map(([file]) => file)))
  if (stable(committed.sort()) !== stable(expected.sort()) || transfers.some((family, index) => family.files.some(file => retired.has(file) !== (index < offset)))) throw new Error('invalid append checkpoint')
  return transfers.slice(offset)
}
const inspector = (paths, options) => options.inspect ?? options.io?.inspect ?? (() => options.processes ?? processTable(paths.claudeApp))
const keptCopy = receipt => {
  const linked = new Set((receipt.failed ?? []).filter(row => !row.cloudAccount).flatMap(row => (row.sources ?? []).flatMap(source => source.remoteIds ?? [])))
  return row => row.code === 'CLOUD_UNPROVEN' && !row.blockedByLocal?.length && !linked.has(remoteId(row.id))
}
const receiptOkay = (receipt) => receipt.verification?.ok !== false && (receipt.failed ?? []).every(keptCopy(receipt))
const finishOkay = (receipt) => receipt.verification?.ok !== false && !receipt.verification?.problems?.length &&
  !(receipt.failed ?? []).some(row => actionableCloudFailure(receipt, row)) && !(receipt.cloudError && openCloudChecks(receipt).length)
const stoppedWithWork = receipt => Boolean(receipt?.localStopped && !receipt.localCancelledAt && receipt.failed?.some(row => !row.cloudAccount &&
  row.sources?.some(source => !Array.isArray(receipt.localStoppedKeys) || receipt.localStoppedKeys.includes(localFailureKey(source)))))
const localComplete = receipt => !receipt.held?.length && !stoppedWithWork(receipt)
const problemText = (problem) => `${problem.title ?? problem.id} | ${problem.check} verification failed`
const cancelCloudChecks = (receipt, checks = openCloudChecks(receipt)) => {
  for (const check of checks) {
    check.status = (receipt.failed ?? []).some(row => cloudTagged(row, check) && row.blockedByLocal?.length) ? 'blocked-local' : 'cancelled'
    if (check.status === 'blocked-local' && check.waiting?.length) { check.cancelledWaiting = check.waiting; delete check.waiting }
    check.cancelledAt = new Date().toISOString()
  }
}
const milliseconds = (value) => {
  const raw = typeof value === 'number' ? value : Date.parse(value ?? '')
  return Number.isFinite(raw) ? (raw < 1e12 ? raw * 1000 : raw) : -1
}
const typed = (e) => e && typeof e === 'object' && TYPES.has(e.type) && typeof e.uuid === 'string' && !e.isSidechain
const message = (e) => typed(e) && e.type !== 'progress'

export function parseProcesses(processes, commands, app = '/Applications/Claude.app', registrations = []) {
  const pattern = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.+)$/
  const identities = new Map(commands.split('\n').filter((line) => line.trim()).map((line) => {
    const match = line.match(pattern)
    if (!match) throw new Error('cannot parse worker command identity')
    return [`${match[1]}/${match[3]}`, (match[4].match(UUIDS) ?? []).map((id) => id.toLowerCase())]
  }))
  const rows = processes.split('\n').filter((line) => line.trim()).map((line) => {
    const match = line.match(pattern)
    if (!match) throw new Error('cannot parse worker process identity')
    const executable = match[4].trim()
    return { pid: Number(match[1]), ppid: Number(match[2]), started: match[3], executable,
      worker: path.basename(executable).toLowerCase() === 'claude' || executable.endsWith('/Claude.app/Contents/Helpers/disclaimer') || executable === path.join(app, 'Contents/Helpers/disclaimer'),
      ids: identities.get(`${match[1]}/${match[3]}`) ?? [] }
  })
  for (const row of rows) {
    const registered = registrations.find(item => item.pid === row.pid && item.pidDomain === 'darwin' &&
      Number.isFinite(Date.parse(row.started)) && Date.parse(`${item.procStart} UTC`) === Date.parse(row.started) && UUID.test(item.sessionId ?? ''))
    if (registered && row.worker) {
      row.ids = [...new Set([...row.ids, registered.sessionId.toLowerCase()])]
      row.cwd = typeof registered.cwd === 'string' ? registered.cwd : null
      row.sessionName = typeof registered.name === 'string' ? registered.name : null
    }
  }
  const byPid = new Map(rows.map((row) => [row.pid, row]))
  for (const row of rows) {
    const visited = new Set()
    let parent = row
    row.desktopPid = null
    while (parent && !visited.has(parent.pid)) {
      visited.add(parent.pid)
      if (desktopExecutable(parent.executable) || parent.executable === path.join(app, 'Contents/MacOS/Claude')) { row.desktopPid = parent.pid; break }
      parent = byPid.get(parent.ppid)
    }
  }
  return rows
}

const processTable = (app, retry = true) => {
  const options = { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: retry ? 2000 : 10000, env: { ...process.env, LC_ALL: 'C' } }
  const processes = spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,lstart=,comm='], options)
  const commands = spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,lstart=,command='], options)
  const failed = [processes, commands].find(result => result.error || result.status !== 0)
  if (retry && ['ETIMEDOUT', 'EINTR', 'EAGAIN'].includes(failed?.error?.code)) return processTable(app, false)
  if (failed) throw new Error(`cannot inspect running workers (ps ${failed === processes ? 'comm' : 'command'}, ${failed.error?.code ?? failed.signal ?? failed.status})`)
  const directory = path.join(os.homedir(), '.claude/sessions')
  let registrations = []
  try {
    registrations = readdirSync(directory).filter(name => /^\d+\.json$/.test(name)).flatMap(name => {
      try {
        const row = JSON.parse(readFileSync(path.join(directory, name), 'utf8'))
        return row.pid === Number(name.slice(0, -5)) ? [row] : []
      } catch { return [] }
    })
  } catch {}
  return parseProcesses(processes.stdout, commands.stdout, app, registrations)
}
const workers = (rows = processTable()) => Object.assign(new Set(rows.filter((row) => row.worker && row.pid !== row.desktopPid).flatMap((row) => row.ids)), { rows })
const ownsWorker = (live, id, recordId) => Boolean(live?.has(id?.toLowerCase()) || live?.has(recordId?.replace(/^local_/, '').toLowerCase()))
const processIdentity = (row) => `${row.pid}/${row.started}`
const restartFingerprint = (desktop, rows) => sha(stable({ desktop: { pid: desktop.pid, started: desktop.started },
  workers: rows.filter((row) => row.worker && row.desktopPid === desktop.pid && row.pid !== desktop.pid)
    .map(({ pid, started, ids }) => ({ pid, started, ids })).sort((a, b) => a.pid - b.pid) }))
const processOwns = (worker, row) => {
  const record = desktopRecordOf(row)
  return ownsWorker(new Set(worker.ids), row.id, record.sessionId)
}

const workerGroups = (table) => {
  const byPid = new Map(table.map(row => [row.pid, row])), groups = new Map()
  for (const worker of table.filter(row => row.worker && row.desktopPid && row.pid !== row.desktopPid)) {
    let root = worker, parent = byPid.get(worker.ppid)
    const seen = new Set([worker.pid])
    while (parent && parent.pid !== worker.desktopPid && !seen.has(parent.pid)) {
      seen.add(parent.pid)
      if (parent.worker) root = parent
      parent = byPid.get(parent.ppid)
    }
    const key = processIdentity(root)
    const group = groups.get(key) ?? { ...root, ids: [], workers: [] }
    group.ids = [...new Set([...group.ids, ...worker.ids])]
    group.workers.push(worker)
    groups.set(key, group)
  }
  return [...groups.values()]
}

const canRestartWaiting = (receipt, table) => waitingSessions(receipt).some(row => {
  const owns = worker => ownsWorker(new Set(worker.ids), row.localId, row.recordId)
  return workerGroups(table).some(owns) && !table.some(worker => worker.worker && !worker.desktopPid && owns(worker))
})

export async function restartPlan(inv, paths, table = processTable(paths.claudeApp)) {
  const apps = table.filter((row) => desktopExecutable(row.executable) || row.executable === path.join(paths.claudeApp, 'Contents/MacOS/Claude'))
  if (apps.length !== 1) return null
  const desktop = apps[0]
  const all = await accounts(paths)
  const owned = workerGroups(table).filter(row => row.desktopPid === desktop.pid)
  const matching = (row) => table.filter((worker) => worker.worker && worker.pid !== desktop.pid && (row.members ?? [row]).some((member) => processOwns(worker, member)))
  const stoppable = (rows) => rows.length && rows.every((row) => row.desktopPid === desktop.pid)
  const release = (row) => ({ ...row, schedulerBusy: false, worker: stoppable(matching(row)) ? false : row.worker,
    ...(row.members ? { members: row.members.map((member) => ({ ...member, worker: stoppable(matching(member)) ? false : member.worker })) } : {}) })
  const target = inv && all.find((account) => sameAccount(account, inv.toAccount))
  const released = target ? localPlan([...inv.move, ...inv.blocked].map(release), target).move : []
  const candidates = inv ? [
    ...inv.rejected.filter(row => !row.target && row.error === SIDECARS_CHANGED && validDesktopRecord(row)).map(row => ({ row, source: row })),
    ...released.filter((row) => inv.blocked.some((source) => source.file === row.file)).map((row) => ({ row, source: row })),
    ...inv.there.flatMap((source) => {
      const target = inv.targets.find((row) => row.id === source.cloudTargetId)
      return target && !retirementOwnership(inv, release(source), { history: target })
        ? [...(source.members ?? [source]), target].filter((row) => row.worker && !rehomeOwnership(release(row))).map((row) => ({ row, source })) : []
    }),
    ...inv.move.flatMap((source) => inv.targets.filter((row) => row.worker && included(row, source) && !ownership(release(row))).map((row) => ({ row, source })))
  ] : []
  const held = []
  const add = (row, source, matches) => {
    const record = desktopRecordOf(row), file = desktopFileOf(row)
    if (held.some((item) => item.record === file && item.sources.some((member) => member.file === source.file))) return false
    held.push({ id: row.id, record: file, recordId: record.sessionId, title: record.title || row.title || 'Untitled',
      account: row.account.account, org: row.account.org, cwd: record.cwd,
      release: source.taskFamily || source.taskOwned || record.scheduledTaskId || record.notifySessionId ? 'scheduler' : matches.length ? 'worker' : 'unknown',
      sources: (source.members ?? [source]).map((item) => ({ id: item.id, file: item.file, account: item.account.account, org: item.account.org })),
      workers: matches.map(({ pid, started, desktopPid }) => ({ pid, started, desktopPid })) })
    return true
  }
  for (const { row, source } of candidates) {
    const matches = matching(row)
    if (stoppable(matches) || inv.blocked.some(item => item.file === source.file && item.schedulerBusy) && !matches.some(worker => worker.desktopPid !== desktop.pid)) add(row, source, matches)
  }
  let added = true
  while (added && inv) {
    added = false
    for (const source of [...released, ...inv.there]) {
      const related = held.find((item) => item.sources.some((member) => {
        const current = inv.sources.find((row) => row.file === member.file)
        return current && (source.members ?? [source]).some((row) => sameAccount(row.account, current.account) &&
          (row.taskFamily && row.taskFamily === current.taskFamily || row.record.forkedFromSessionId === current.record.sessionId || current.record.forkedFromSessionId === row.record.sessionId))
      }))
      if (related) added = add(source, source, related.workers) || added
    }
  }
  if (inv && !held.length) return null
  const known = all.flatMap((account) => account.sessions.map((session) => ({ ...session, account })))
  const current = await signedIn(paths, table)
  const affected = owned.map((worker) => {
    let matches = known.filter((row) => processOwns(worker, row))
    const direct = matches.filter(row => worker.ids.includes(row.record.sessionId?.replace(/^local_/, '')))
    if (direct.length) matches = direct
    const scoped = matches.filter(row => sameAccount(row.account, current))
    if (scoped.length) matches = scoped
    const match = matches.length === 1 || new Set(matches.map(row => row.title)).size === 1 ? matches[0] : null
    return { pid: worker.pid, started: worker.started, desktopPid: desktop.pid,
      id: match?.id ?? null, recordId: match?.record.sessionId ?? null, title: match?.title || worker.workers.find(row => row.sessionName)?.sessionName || 'Another open Claude session', cwd: match?.cwd ?? worker.workers.find(row => row.cwd)?.cwd ?? null,
      pids: worker.workers.map(row => row.pid) }
  })
  const selected = new Set(held.flatMap((row) => row.workers.map(processIdentity)))
  const members = table.filter((row) => row.desktopPid === desktop.pid).map(({ pid, started }) => ({ pid, started }))
  return { app: path.resolve(desktop.executable, '../../..'), desktop: { pid: desktop.pid, started: desktop.started }, members, held, affected,
    interrupts: affected.filter((row, index) => !owned[index].workers.some(worker => selected.has(processIdentity(worker)))), fingerprint: restartFingerprint(desktop, table) }
}

const waitFor = async (predicate, deadline, now = () => performance.now(), wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))) => {
  do {
    if (await predicate()) return true
    if (now() >= deadline) return false
    await wait(Math.min(250, deadline - now()))
  } while (true)
}
const appProcess = (paths, table = processTable(paths.claudeApp)) => table.find((row) => row.executable === path.join(paths.claudeApp, 'Contents/MacOS/Claude'))
const command = (file, args, timeout) => new Promise((resolve) => {
  if (timeout <= 0) return resolve({ status: null, timedOut: true })
  const child = spawn(file, args, { stdio: 'ignore' })
  let settled = false
  const finish = (result) => { if (!settled) { settled = true; clearTimeout(timer); resolve(result) } }
  const timer = setTimeout(() => { child.kill('SIGTERM'); finish({ status: null, timedOut: true }) }, timeout)
  child.once('error', () => finish({ status: null, timedOut: false }))
  child.once('exit', (status) => finish({ status, timedOut: false }))
})

const restartReceiptId = (paths, file) => typeof file === 'string' && path.dirname(file) === paths.state && RECEIPT_FILE.test(path.basename(file)) ? path.basename(file) : null

async function appendRestartEvent(paths, event) {
  try {
    const file = path.join(paths.state, 'restart-events.jsonl')
    const detail = await lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error })
    if (detail && !detail.isFile()) return
    const text = jsonText(event, 0)
    if (Buffer.byteLength(text) > 4096) return
    if (detail && detail.size + Buffer.byteLength(text) > RESTART_LOG_BYTES) {
      await rm(`${file}.1`, { force: true })
      await rename(file, `${file}.1`)
    }
    const handle = await open(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
    try { await handle.chmod(0o600); await handle.writeFile(text) } finally { await handle.close() }
  } catch {}
}

async function foldRestartHistory(paths, file, receipt) {
  if (needsRecovery(receipt) || receipt.restartHistory !== undefined && (!Array.isArray(receipt.restartHistory) || receipt.restartHistory.some(row => !row || typeof row !== 'object'))) return
  const receiptId = restartReceiptId(paths, file)
  if (!receiptId) return
  const outcomes = new Map((receipt.restartHistory ?? []).map(row => [row.attemptId, row]))
  for (const name of ['restart-events.jsonl.1', 'restart-events.jsonl']) {
    let handle
    try {
      handle = await open(path.join(paths.state, name), constants.O_RDONLY | constants.O_NOFOLLOW)
      const detail = await handle.stat()
      if (!detail.isFile() || detail.size > RESTART_LOG_BYTES) continue
      const text = await handle.readFile('utf8')
      for (const line of text.split('\n').slice(0, -1)) {
        let row
        try { row = JSON.parse(line) } catch { continue }
        if (row?.event === 'outcome' && row.receiptId === receiptId && UUID.test(row.attemptId ?? '') && !outcomes.has(row.attemptId)) outcomes.set(row.attemptId, row)
      }
    } catch {} finally { await handle?.close().catch(() => {}) }
  }
  if (outcomes.size) receipt.restartHistory = [...outcomes.values()]
}

async function updateRestartReceipt(paths, file, update) {
  if (!restartReceiptId(paths, file)) return null
  const snapshot = () => Promise.all([file, `${file}.journal`].map(async name => {
    const detail = await lstat(name, { bigint: true }).catch(error => { if (error.code === 'ENOENT') return null; throw error })
    if (detail && !detail.isFile()) throw new Error('Restart receipt is not a regular file')
    return detail ? statIdentity(detail) : null
  }))
  let before, receipt
  try {
    before = await snapshot()
    if (!before[0]) return null
    receipt = await readReceipt(file)
    if (needsRecovery(receipt)) return null
  } catch { return null }
  await update(receipt)
  await saveText(file, jsonText(receipt), async () => {
    if (stable(await snapshot()) !== stable(before)) throw new Error('Restart receipt changed before saving')
  })
  return receipt
}

export async function withDesktopRestart(plan, paths, work, report = () => {}, io = {}) {
  paths = { ...paths, claudeApp: plan.app ?? paths.claudeApp }
  const now = io.now ?? (() => performance.now())
  const wait = io.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const inspect = io.inspect ?? (() => processTable(paths.claudeApp))
  const safeInspect = () => { try { return inspect() } catch { return null } }
  const run = io.command ?? command
  const reserve = io.reserve ?? REOPEN_RESERVE
  const started = now()
  let lastProgress = now()
  const activity = { progress: () => { lastProgress = now() } }
  const shutdownWait = io.shutdownWait ?? SHUTDOWN_WAIT
  const file = path.join(paths.state, 'restart.json')
  const state = { at: stamp(), attemptId: randomUUID(), requestedAt: new Date().toISOString(), app: paths.claudeApp, desktop: plan.desktop, held: plan.held,
    outcome: 'checking' }
  const origin = plan.receiptFile ?? (plan.selection ? path.join(paths.state, `${state.at}.json`) : null)
  const kind = plan.kind === 'undo' ? 'undo' : plan.resume || ['finish', 'recover'].includes(plan.kind) ? 'finish' : plan.kind === 'move' ? 'move' : 'restart'
  const diagnostic = (event, extra = {}) => appendRestartEvent(paths, { event, kind, attemptId: state.attemptId, at: new Date().toISOString(),
    receiptId: restartReceiptId(paths, origin), planNonce: UUID.test(plan.nonce ?? '') ? plan.nonce : null,
    selectionId: plan.selection ? sha(stable(plan.selection)) : null, elapsedMs: Math.max(0, Math.round(now() - started)),
    held: plan.held.length, affected: plan.affected?.length ?? 0, ...extra })
  const save = () => saveJson(file, state)
  let nextInspection = -Infinity
  const check = (force = false) => {
    if (now() - lastProgress >= (io.stallWait ?? STALL_WAIT)) throw Object.assign(new Error('The move stopped making progress'), { code: 'MOVE_STALLED' })
    if (!force && now() < nextInspection) return
    const possible = io.inspect || spawnSync('/usr/bin/pgrep', ['-x', 'Claude'], { stdio: 'ignore' }).status !== 1
    if (possible && appProcess(paths, inspect())) throw Object.assign(new Error('Claude Desktop reopened before the held move finished. Retry the move.'), { code: 'RESTART_REOPENED' })
    nextInspection = now() + 100
    if (now() - lastProgress >= (io.stallWait ?? STALL_WAIT)) throw Object.assign(new Error('The move stopped making progress'), { code: 'MOVE_STALLED' })
  }
  await mkdir(paths.state, { recursive: true, mode: 0o700 })
  await diagnostic('start')
  let result, failure, stopCode
  try {
    const live = inspect()
    const desktop = appProcess(paths, live)
    if (!desktop || restartFingerprint(desktop, live) !== plan.fingerprint) throw Object.assign(new Error('Open Claude sessions changed. Review the restart plan again.'), { code: 'RESTART_PLAN_CHANGED' })
    if (plan.held.some((held) => live.some((row) => row.worker && row.desktopPid !== desktop.pid && ownsWorker(new Set(row.ids), held.id, held.recordId)))) throw Object.assign(new Error('An external worker now owns a held session. No restart was started.'), { code: 'RESTART_EXTERNAL_WORKER' })
    report('desktop', 'Closing Claude Desktop', { live: true })
    await saveJson(file, { ...state, outcome: 'closing' })
    state.outcome = 'closing'
    const shutdownDeadline = now() + shutdownWait
    const quit = await run('/usr/bin/osascript', ['-e', `tell application ${JSON.stringify(paths.claudeApp)} to quit`], Math.max(0, shutdownDeadline - now()))
    const gone = quit.status === 0 && await waitFor(() => !inspect().some((row) => plan.members.some((prior) => processIdentity(prior) === processIdentity(row))), shutdownDeadline, now, wait)
    if (!gone || quit.status !== 0) {
      state.outcome = quit.timedOut ? 'quit-timeout' : 'quit-not-confirmed'
      state.error = 'Claude Desktop did not confirm shutdown. Answer any native quit dialog yourself. Held records were not moved.'
    } else {
      activity.progress()
      state.exitedAt = new Date().toISOString()
      state.outcome = 'moving'
      await save()
      await diagnostic('exited')
      check(true)
      result = await localActivity.run(activity, () => work({ at: state.at, restart: state, check, progress: activity.progress }))
    }
  } catch (error) {
    failure = error
    state.error = error.message
    state.outcome = state.outcome === 'checking' ? 'check-failed' : state.outcome === 'closing' ? 'quit-failed' : 'move-failed'
  } finally {
    const remaining = safeInspect()
    if (state.outcome !== 'check-failed' && (!remaining || !appProcess(paths, remaining))) {
      state.outcomeBeforeReopen = state.outcome
      state.outcome = 'reopening'
      const reopenDeadline = now() + reserve
      const remaining = reopenDeadline - now()
      const opening = (async () => run('/usr/bin/open', ['-g', '-a', paths.claudeApp], Math.max(1, remaining)))()
      try { report('reopen', 'Opening Claude Desktop', { live: true }) } catch {}
      const opened = await opening.catch(() => ({ status: null }))
      const present = await waitFor(() => { const rows = safeInspect(); return rows && Boolean(appProcess(paths, rows)) }, reopenDeadline, now, wait)
      state.outcome = opened.status === 0 && present ? 'reopened' : 'reopen-failed'
      if (state.outcome === 'reopened') state.reopenedAt = new Date().toISOString()
      else state.error = 'Could not confirm Claude Desktop reopened. Reopen it manually.'
    }
    try {
      await save()
      if (!failure && result?.file && result.receipt) {
        const receipt = await updateRestartReceipt(paths, result.file, receipt => { receipt.restart = { ...state } })
        if (receipt) Object.assign(result.receipt, receipt)
      }
    } catch (error) {
      state.error = `Restart journal could not be saved: ${error.message}`
      failure ??= error
    }
    const codes = new Set(['MOVE_STALLED', 'RESTART_REOPENED', 'RESTART_PLAN_CHANGED', 'RESTART_EXTERNAL_WORKER'])
    stopCode = failure ? codes.has(failure.code) ? failure.code : 'WORK_FAILED'
      : state.outcome === 'reopen-failed' ? 'REOPEN_FAILED' : (state.outcomeBeforeReopen ?? state.outcome).startsWith('quit-') ? 'QUIT_UNCONFIRMED'
        : state.error ? 'WORK_FAILED' : result?.ok === false ? 'WORK_REFUSED' : result ? 'COMPLETE' : 'NO_WORK'
    await diagnostic('outcome', { receiptId: restartReceiptId(paths, origin ?? result?.file), outcome: state.outcome, stopCode,
      receiptCounts: result?.receipt ? { sessions: result.receipt.sessions?.length ?? null, failed: result.receipt.failed?.length ?? null, remote: result.receipt.remote?.length ?? null } : null })
    if (!failure) {
      try {
        const receiptFile = result && Object.hasOwn(result, 'file') ? result.file : origin
        const receipt = await updateRestartReceipt(paths, receiptFile, receipt => foldRestartHistory(paths, receiptFile, receipt))
        if (receipt && result?.receipt) Object.assign(result.receipt, receipt)
      } catch {}
    }
  }
  return { result, restart: state, code: stopCode, error: failure?.message ?? state.error, ok: state.outcome === 'reopened' && !state.error && result?.ok !== false }
}

export function layout(home = os.homedir()) {
  const support = path.join(home, 'Library/Application Support')
  return {
    home,
    records: path.join(support, 'Claude/claude-code-sessions'),
    agentSessions: path.join(support, 'Claude/local-agent-mode-sessions'),
    desktop: path.join(support, 'Claude/config.json'),
    logs: path.join(home, 'Library/Logs/Claude'),
    cookies: path.join(support, 'Claude/Cookies'),
    claudeApp: '/Applications/Claude.app',
    pool: path.join(home, '.claude/projects'),
    login: path.join(home, '.claude.json'),
    backups: path.join(home, '.claude/backups'),
    switchAccounts: path.join(home, '.claude-switch/accounts'),
    state: path.join(support, 'claude-transplant')
  }
}

async function dirs(root) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  return entries.filter((e) => e.isDirectory() && UUID.test(e.name)).map((e) => e.name).sort()
}

const mappedPath = async file => path.join(await realpath(path.dirname(file)), path.basename(file))
const sameTree = (expected, current) => Boolean(current) && expected.fingerprint === current.fingerprint && (!expected.canonicalRoot || expected.canonicalRoot === current.canonicalRoot)

async function tree(root, canonicalRoot) {
  const out = []
  const walk = async (dir) => {
    const before = await lstat(dir, { bigint: true })
    if (!before.isDirectory() || await realpath(dir) !== path.resolve(dir)) throw new Error(`unsupported entry ${path.join(root, path.relative(canonicalRoot, dir))}`)
    for (const e of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) await walk(p)
      else if (e.isFile() || e.isSymbolicLink()) out.push(p)
      else throw new Error(`unsupported entry ${p}`)
    }
    if (statIdentity(await lstat(dir, { bigint: true })) !== statIdentity(before) || await realpath(dir) !== path.resolve(dir)) throw new Error(SIDECARS_CHANGED)
  }
  const detail = await lstat(canonicalRoot).catch(error => { if (error.code === 'ENOENT') return null; throw error })
  if (detail) await walk(canonicalRoot)
  if (await mappedPath(root) !== canonicalRoot) throw new Error('sidecar root mapping changed while reading')
  return out
}

async function treeFingerprint(root) {
  const canonicalRoot = await mappedPath(root)
  const files = await tree(root, canonicalRoot)
  const signatures = new Map()
  const dependencies = await Promise.all(files.map(async (file) => {
    const detail = await lstat(file, { bigint: true })
    if (!detail.isFile() && !detail.isSymbolicLink()) throw new Error(`unsupported entry ${file}`)
    const identity = statIdentity(detail)
    signatures.set(file, identity)
    const fingerprint = detail.isSymbolicLink() ? `link:${identity}:${sha(await readlink(file, { encoding: 'buffer' }))}` : identity
    if (statIdentity(await lstat(file, { bigint: true })) !== identity) throw new Error(SIDECARS_CHANGED)
    return { rel: path.relative(canonicalRoot, file), fingerprint }
  }))
  if (await mappedPath(root) !== canonicalRoot) throw new Error('sidecar root mapping changed while reading')
  return { files, signatures, fingerprint: sha(stable(dependencies)), canonicalRoot }
}

async function manifest(root, cache = null) {
  const before = await treeFingerprint(root)
  const { files } = before
  const signature = sha(stable([before.fingerprint, before.canonicalRoot]))
  const prior = cache ? cacheLookup(cache, 'manifests', root, signature) : null
  const rows = prior?.rows ?? []
  if (!prior) for (const file of files) {
    const detail = await lstat(file, { bigint: true })
    if (statIdentity(detail) !== before.signatures.get(file)) throw new Error(SIDECARS_CHANGED)
    const rel = path.relative(before.canonicalRoot, file)
    if (detail.isSymbolicLink()) {
      const data = await readlink(file, { encoding: 'buffer' })
      rows.push({ rel, bytes: data.length, sha: sha(data), type: 'symlink', resolved: path.resolve(path.dirname(file), data.toString('utf8')) })
    } else {
      const data = await readRegular(file, before.signatures.get(file))
      rows.push({ rel, bytes: data.length, sha: sha(data) })
    }
  }
  if (!sameTree(before, await treeFingerprint(root))) throw new Error(SIDECARS_CHANGED)
  if (cache && !prior) cacheStore(cache, 'manifests', root, signature, { rows })
  return manifestOf(rows, before.fingerprint, before.canonicalRoot)
}

const sidecarIdentity = row => row.type === 'symlink' ? `link:${row.sha}:${row.resolved}` : row.sha

function manifestOf(rows, fingerprint = null, canonicalRoot = null) {
  return {
    set: new Set(rows.map((row) => `${row.rel}:${sidecarIdentity(row)}`)),
    rows,
    count: rows.length,
    bytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    sha: sha(stable(rows)),
    fingerprint,
    canonicalRoot
  }
}

const emptyCache = () => ({ version: CACHE_VERSION, semanticVersion: SEMANTIC_VERSION, histories: {}, manifests: {}, remote: {} })

async function openAnalysisCache(paths, writable) {
  const file = path.join(paths.state, 'cache.json')
  const stored = await readJson(file).catch(() => null)
  const valid = stored?.version === CACHE_VERSION && stored?.semanticVersion === SEMANTIC_VERSION &&
    ['histories', 'manifests', 'remote'].every((key) => stored[key] && typeof stored[key] === 'object' && !Array.isArray(stored[key]))
  return {
    file,
    writable,
    data: valid ? stored : emptyCache(),
    dirty: !valid,
    used: { histories: new Set(), manifests: new Set(), remote: new Set() },
    fingerprints: new Map(),
    stats: { historyHits: 0, historyMisses: 0, manifestHits: 0, manifestMisses: 0, remoteHits: 0, remoteMisses: 0 }
  }
}

async function fingerprint(file, cache = null) {
  if (cache?.fingerprints.has(file)) return cache.fingerprints.get(file)
  const detail = await stat(file, { bigint: true })
  const value = statIdentity(detail)
  cache?.fingerprints.set(file, value)
  return value
}

const cacheNames = {
  histories: ['historyHits', 'historyMisses'],
  manifests: ['manifestHits', 'manifestMisses'],
  remote: ['remoteHits', 'remoteMisses']
}

function cacheLookup(cache, bucket, key, signature) {
  cache.used[bucket].add(key)
  const item = cache.data[bucket][key]
  if (item?.signature === signature) {
    cache.stats[cacheNames[bucket][0]]++
    return item.value
  }
  cache.stats[cacheNames[bucket][1]]++
  return null
}

function cacheStore(cache, bucket, key, signature, value) {
  cache.used[bucket].add(key)
  cache.dirty = true
  cache.data[bucket][key] = { signature, value }
}

async function saveAnalysisCache(cache) {
  if (!cache.writable || !cache.dirty && Object.keys(cacheNames).every(bucket => Object.keys(cache.data[bucket]).every(key => cache.used[bucket].has(key)))) return
  const kept = (bucket) => Object.fromEntries([...cache.used[bucket]].flatMap((key) => cache.data[bucket][key] ? [[key, cache.data[bucket][key]]] : []))
  await mkdir(path.dirname(cache.file), { recursive: true })
  await saveJson(cache.file, {
    version: CACHE_VERSION,
    semanticVersion: SEMANTIC_VERSION,
    histories: kept('histories'),
    manifests: kept('manifests'),
    remote: kept('remote')
  }, 0)
}

export async function writeNew(file, text, created = () => {}) {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`)
  const handle = await open(temp, 'wx', 0o600)
  try {
    await handle.writeFile(text)
    await created(await handle.stat())
    await link(temp, file)
    productive()
  } finally {
    await handle.close()
    await unlink(temp).catch(() => {})
  }
}

async function quarantine(items, dest, before = () => {}) {
  for (const p of items) {
    if (!(await exists(p))) continue
    await mkdir(dest, { recursive: true })
    before()
    await rename(p, path.join(dest, path.basename(p)))
    productive()
  }
}

async function locked(paths, work) {
  await mkdir(paths.state, { recursive: true })
  const lockFile = path.join(paths.state, 'lock')
  const command = await exists('/usr/bin/lockf')
    ? ['/usr/bin/lockf', '-k', '-s', '-w', '-t', '0', lockFile, '/bin/sh', '-c', 'printf ready; cat >/dev/null']
    : ['/usr/bin/perl', '-MFcntl=:flock', '-e', 'open(my $lock, ">>", $ARGV[0]) or exit 73; flock($lock, LOCK_EX | LOCK_NB) or exit($!{EWOULDBLOCK} ? 75 : 73); $| = 1; print "ready"; 1 while <STDIN>;', lockFile]
  const guard = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] })
  await new Promise((resolve, reject) => {
    let ready = false
    guard.stdout.once('data', () => { ready = true; resolve() })
    guard.once('error', reject)
    guard.once('exit', (code) => {
      if (!ready) reject(Object.assign(new Error(code === 75 ? 'another run holds the lock' : `lock helper failed, exit ${code ?? 'unknown'}`), { code: code === 75 ? 'LOCK_BUSY' : 'LOCK_FAILED' }))
    })
  })
  try {
    return await work()
  } finally {
    guard.stdin.end()
    if (guard.exitCode === null) await new Promise((resolve) => guard.once('exit', resolve))
  }
}

const recordFiles = async (dir) => (await readdir(dir)).filter(name => name.startsWith('local_') && name.endsWith('.json')).sort().map(name => path.join(dir, name))

async function folderRecords(dir, snapshots = null, check = () => {}) {
  const before = snapshots ? await fingerprint(dir) : null
  const previous = snapshots?.get(dir)
  const files = previous?.signature === before ? [...previous.records.keys()] : await recordFiles(dir)
  const records = new Map()
  for (const file of files) {
    check()
    const signature = snapshots ? await fingerprint(file) : null
    const cached = previous?.records.get(file)
    const record = cached?.signature === signature ? cached.record : await readJson(file).catch(() => null)
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error(`unreadable Desktop record: ${file}`)
    if (snapshots && await fingerprint(file) !== signature) throw new Error(`Desktop record changed while reading: ${file}`)
    records.set(file, { signature, record })
    productive()
  }
  if (snapshots && await fingerprint(dir) !== before) throw new Error(`Desktop folder changed while reading: ${dir}`)
  snapshots?.set(dir, { signature: before, records })
  return [...records].map(([file, { record }]) => ({ file, record }))
}

async function records(root) {
  const out = []
  for (const account of await dirs(root)) {
    for (const org of await dirs(path.join(root, account))) {
      const dir = path.join(root, account, org)
      out.push({ account, org, dir, files: await recordFiles(dir).catch(() => []) })
    }
  }
  return out
}

async function taskSessions(file) {
  let data
  try {
    data = await readJson(file)
  } catch (error) {
    if (error.code === 'ENOENT') return Object.assign(new Set(), { registry: null })
    throw new Error(`unreadable scheduled task registry ${file}`)
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`invalid scheduled task registry ${file}`)
  if (data.scheduledTasks !== undefined && !Array.isArray(data.scheduledTasks)) throw new Error(`invalid scheduled task registry ${file}`)
  if (TASK_STATE_KEYS.some(key => data[key] !== undefined && (!data[key] || typeof data[key] !== 'object' || Array.isArray(data[key])))) throw new Error(`invalid scheduled task state ${file}`)
  const tasks = data.scheduledTasks ?? []
  if (tasks.some(task => !task || typeof task !== 'object' || Array.isArray(task) || typeof task.id !== 'string' || !task.id ||
    (task.notifySessionId !== undefined && task.notifySessionId !== null && !LOCAL_RECORD.test(task.notifySessionId)))) throw new Error(`invalid scheduled task registry ${file}`)
  if (new Set(tasks.map(task => task.id)).size !== tasks.length) throw new Error(`scheduled task id collision in ${file}`)
  return Object.assign(new Set(tasks.map(task => task.notifySessionId).filter(Boolean)), { registry: data })
}

const taskState = (registry, ids) => Object.fromEntries(TASK_STATE_KEYS.map(key => [key, Object.fromEntries(Object.entries(registry?.[key] ?? {}).filter(([id]) => ids.includes(id)))]))
const taskStateConflict = (source, target) => TASK_STATE_KEYS.some(key => Object.entries(target[key]).some(([id, value]) => !Object.hasOwn(source[key], id) || stable(source[key][id]) !== stable(value)))
const sortedTasks = tasks => stable(tasks.toSorted((a, b) => a.id.localeCompare(b.id)))
const staleTaskProblem = (source, twin, registry, records, unreadable) => {
  const ignored = ['enabled', 'lastRunAt', 'lastScheduledFor', 'notifySessionId']
  const different = [...new Set([...Object.keys(source), ...Object.keys(twin)])].sort().find(key => !ignored.includes(key) && stable(source[key]) !== stable(twin[key]))
  if (different) return `destination task differs: ${different}`
  if (twin.enabled !== false) return 'destination task enabled'
  if (unreadable) return 'destination task records unreadable'
  if (twin.notifySessionId && records.some(record => record.sessionId === twin.notifySessionId)) return 'destination task notification record exists'
  if (records.some(record => record.scheduledTaskId === twin.id || record.notifySessionId && [source.notifySessionId, twin.notifySessionId].includes(record.notifySessionId))) return 'destination task record dependency'
  for (const key of TASK_STATE_KEYS) if (Object.hasOwn(registry.target?.[key] ?? {}, twin.id) &&
    (!Object.hasOwn(registry.source?.[key] ?? {}, twin.id) || stable(registry.target[key][twin.id]) !== stable(registry.source[key][twin.id]))) return `destination task state differs: ${key}`
  return null
}
const taskRegistrationKind = (family, registry, target, sourcePresent = false) => {
  const tasks = registry?.scheduledTasks ?? []
  const owned = tasks.filter(task => family.ids.includes(task.id))
  const twin = target && family.replaced?.length && sortedTasks(owned) === sortedTasks(family.replaced.map(row => row.task))
  if (twin && (sourcePresent || stable(taskState(registry, family.ids)) !== stable(family.state))) return 'twin'
  if (owned.length && sortedTasks(owned) === sortedTasks(family.tasks)) return 'published'
  if (twin) return 'twin'
  if (!owned.length && !(target && family.replaced?.length)) return 'absent'
  throw new Error('scheduled task registrations changed')
}

async function schedulerBusy(paths, namespaces, table = processTable(paths.claudeApp)) {
  if (!table.some(row => desktopExecutable(row.executable))) return false
  const current = await signedIn(paths, table)
  return current.state !== 'known' || namespaces.some(row => sameAccount(row, current))
}

const coldBlocked = (record, owners) => owners.some(owner => owner.taskSessions.has(record.sessionId) || owner.taskSessions.registry?.scheduledTasks?.some(task => task.id === record.scheduledTaskId) ||
  TASK_STATE_KEYS.some(key => Object.hasOwn(owner.taskSessions.registry?.[key] ?? {}, record.scheduledTaskId)))
function taskFamilies(from, to, found) {
  const families = []
  for (const account of from) {
    const tasks = account.taskSessions.registry?.scheduledTasks ?? []
    const records = account.allSessions ?? account.sessions
    const graph = new Map(), seeds = new Set()
    const connect = (a, b) => {
      if (!graph.has(a)) graph.set(a, new Set())
      if (!graph.has(b)) graph.set(b, new Set())
      graph.get(a).add(b)
      graph.get(b).add(a)
    }
    for (const task of tasks) {
      seeds.add(`task:${task.id}`)
      connect(`task:${task.id}`, task.notifySessionId ? `record:${task.notifySessionId}` : `task:${task.id}`)
    }
    const coldRun = row => row.deletedTask && row.record.isArchived === true && !row.record.notifySessionId && !row.record.forkedFromSessionId &&
      !records.some(other => [other.record.forkedFromSessionId, other.record.notifySessionId].includes(row.record.sessionId)) && !coldBlocked(row.record, [account, to])
    for (const row of found) if (sameAccount(row.account, account)) row.coldRun = coldRun(row)
    for (const row of records) {
      const { record } = row, key = `record:${record.sessionId}`
      if (record.scheduledTaskId && !coldRun(row)) { seeds.add(key); connect(key, `task:${record.scheduledTaskId}`) }
      if (record.notifySessionId) { seeds.add(key); connect(key, `record:${record.notifySessionId}`) }
      if (record.forkedFromSessionId) connect(key, `record:${record.forkedFromSessionId}`)
    }
    const visited = new Set()
    for (const seed of seeds) {
      if (visited.has(seed)) continue
      const keys = new Set([seed])
      for (const key of keys) { visited.add(key); for (const next of graph.get(key) ?? []) keys.add(next) }
      const ids = [...keys].filter(key => key.startsWith('task:')).map(key => key.slice(5))
      const recordIds = [...keys].filter(key => key.startsWith('record:')).map(key => key.slice(7))
      const members = found.filter(row => sameAccount(row.account, account) && recordIds.includes(row.record.sessionId))
      if (!members.length) continue
      const family = { key: `${account.account}/${account.org}/${seed}`, from: accountRef(account), to: accountRef(to),
        sourceFile: account.taskFile, targetFile: to.taskFile, ids, recordIds, files: members.map(row => row.file), links: members.map(row => taskLinks(row.record)),
        routes: tasks.filter(task => ids.includes(task.id)).map(task => [task.id, task.notifySessionId ?? null]) }
      const historical = !family.routes.length && members.every(row => row.record.isArchived === true && row.record.scheduledTaskId && !row.record.notifySessionId) &&
        TASK_STATE_KEYS.every(key => ids.every(id => !Object.hasOwn(account.taskSessions.registry?.[key] ?? {}, id) && !Object.hasOwn(to.taskSessions.registry?.[key] ?? {}, id)))
      const twins = (to.taskSessions.registry?.scheduledTasks ?? []).filter(task => ids.includes(task.id))
      const twinProblem = twins.map(twin => {
        const source = tasks.find(task => task.id === twin.id)
        return source ? staleTaskProblem(source, twin, { source: account.taskSessions.registry, target: to.taskSessions.registry }, (to.allSessions ?? to.sessions).map(row => row.record), to.unreadable.length) : 'target scheduled task collision'
      }).find(Boolean)
      family.error = account.taskError ?? to.taskError ?? (account.unreadable.length ? 'unreadable scheduled task family member' :
        (!historical && ids.some(id => !tasks.some(task => task.id === id))) || recordIds.length !== members.length ? 'scheduled task family member missing' :
        twinProblem ?? ((to.taskSessions.registry?.scheduledTasks ?? []).some(task => !ids.includes(task.id) && recordIds.includes(task.notifySessionId)) ? 'target scheduled task collision' :
        taskStateConflict(taskState(account.taskSessions.registry, ids), taskState(to.taskSessions.registry, ids)) ? 'target scheduled task state collision' : null))
      for (const row of members) Object.assign(row, { taskFamily: family, coldRun: false })
      families.push(family)
    }
  }
  for (const family of families) if (families.some(other => other !== family && other.ids.some(id => family.ids.includes(id)))) family.error = 'source scheduled task id collision'
  return families
}

async function logins(paths) {
  const emails = new Map()
  const orgs = new Map()
  const pairs = new Map()
  const confirmed = new Set()
  const take = async (file) => {
    const a = (await readJson(file).catch(() => ({}))).oauthAccount
    if (a?.accountUuid && a.emailAddress) emails.set(a.accountUuid, a.emailAddress)
    if (a?.organizationUuid && a.organizationName) orgs.set(a.organizationUuid, a.organizationType && !/team|enterprise/.test(a.organizationType) ? 'Personal' : a.organizationName)
    if (UUID.test(a?.accountUuid ?? '') && UUID.test(a?.organizationUuid ?? '')) {
      pairs.set(`${a.accountUuid}/${a.organizationUuid}`, { account: a.accountUuid, org: a.organizationUuid })
      confirmed.add(`${a.accountUuid}/${a.organizationUuid}`.toLowerCase())
    }
  }
  for (const e of await readdir(paths.home, { withFileTypes: true }).catch(() => [])) {
    if (e.name.startsWith('.claude')) await take(e.isDirectory() ? path.join(paths.home, e.name, '.claude.json') : path.join(paths.home, e.name))
  }
  for (const e of await readdir(paths.switchAccounts, { withFileTypes: true }).catch(() => [])) {
    if (e.isDirectory()) await take(path.join(paths.switchAccounts, e.name, '.claude.json'))
  }
  for (const f of await readdir(paths.backups).catch(() => [])) if (f.startsWith('.claude.json.backup')) await take(path.join(paths.backups, f))
  await take(paths.login)
  for (const { account, org, files } of await records(paths.agentSessions)) {
    if (UUID.test(account) && UUID.test(org)) pairs.set(`${account}/${org}`, { account, org })
    for (const file of files) {
      if (emails.has(account)) break
      const r = await readJson(file).catch(() => ({}))
      if (r.emailAddress) emails.set(account, r.emailAddress)
    }
  }
  const learned = await learnedLogins(paths)
  for (const [account, email] of Object.entries(learned.emails)) if (!emails.has(account)) emails.set(account, email)
  for (const [org, name] of Object.entries(learned.orgs)) if (!orgs.has(org)) orgs.set(org, name)
  const members = new Map(Object.entries(learned.members).map(([account, { orgs }]) => [account, new Set(orgs)]))
  return { emails, orgs, pairs, confirmed, members }
}

// On an account switch Desktop opens the new organization a second or two before it changes the account, and that
// moment leaves a folder for the old account inside the new organization. Desktop never shows sessions there.
function strayFolders({ orgs, confirmed, members }, current) {
  const owners = new Map()
  const own = (account, org) => owners.set(org, new Set([...(owners.get(org) ?? []), account]))
  for (const [account, list] of members) for (const org of list) own(account, org)
  for (const pair of confirmed) own(...pair.split('/'))
  return (account, org) => {
    if (confirmed.has(`${account}/${org}`) || (current.state === 'known' && current.account === account && current.org === org)) return false
    if (members.has(account)) return !members.get(account).has(org)
    return orgs.get(org) === 'Personal' && [...(owners.get(org) ?? [])].some(other => other !== account)
  }
}

const idleStray = row => row.stray && !row.sessions.length && !row.unreadable.length && !(row.taskSessions.registry?.scheduledTasks ?? []).length
const STRAY_TARGET = 'is a folder Claude Desktop left behind during a sign-in switch, and Desktop never shows sessions there. Pick another destination'

const loginFile = paths => path.join(paths.state, 'logins.json')
const learnedLogins = async paths => {
  const value = await readJson(loginFile(paths)).catch(() => null)
  const valid = (object, check) => Object.fromEntries(Object.entries(object ?? {}).filter(([id, item]) => UUID.test(id) && check(item)))
  return { emails: valid(value?.emails, item => typeof item === 'string' && item.includes('@')), orgs: valid(value?.orgs, item => typeof item === 'string' && item.length > 0), tried: valid(value?.tried, Number.isFinite),
    members: valid(value?.members, item => Array.isArray(item?.orgs) && item.orgs.every(org => UUID.test(org)) && Number.isFinite(item.at)) }
}

export async function learnDesktopLogin(paths, io = {}) {
  const account = String((await readJson(paths.desktop).catch(() => ({}))).lastKnownAccountUuid ?? '').toLowerCase()
  const store = await learnedLogins(paths), cookies = (await stat(paths.cookies).catch(() => null))?.mtimeMs
  if (!UUID.test(account) || cookies === undefined || store.tried[account] === cookies) return null
  const known = await logins(paths)
  const folders = await dirs(path.join(paths.records, account))
  const unnamed = folders.filter(org => !known.orgs.has(org))
  const learnedAt = store.members[account]?.at ?? 0, unconfirmed = []
  let observedAt = learnedAt
  for (const org of folders) {
    if (known.confirmed.has(`${account}/${org}`) || store.members[account]?.orgs.includes(org)) continue
    const folder = await stat(path.join(paths.records, account, org)).catch(() => null)
    if (folder && (folder.birthtimeMs || folder.mtimeMs) > learnedAt) {
      unconfirmed.push(org)
      observedAt = Math.max(observedAt, folder.birthtimeMs || folder.mtimeMs)
    }
  }
  if (known.emails.has(account) && !unnamed.length && !unconfirmed.length) return null
  let email = null, membership = false
  try {
    const { headers } = await desktopHeaders(paths, io)
    const response = await fetch('https://claude.ai/api/account', { headers, redirect: 'error', signal: AbortSignal.timeout(10_000) })
    const body = response.ok ? await response.json() : null
    if (String(body?.uuid ?? '').toLowerCase() === account) {
      if (/^[^\s@]+@[^\s@]+$/.test(body.email_address ?? '')) email = store.emails[account] = body.email_address
      const orgs = []
      for (const { organization: org } of Array.isArray(body.memberships) ? body.memberships : []) {
        if (!UUID.test(org?.uuid ?? '')) continue
        orgs.push(org.uuid.toLowerCase())
        if (typeof org.name !== 'string' || !org.name) continue
        store.orgs[org.uuid.toLowerCase()] = /team|enterprise/.test(org.raven_type ?? '') || org.capabilities?.includes?.('raven') ? org.name : 'Personal'
      }
      if (orgs.length) { store.members[account] = { orgs, at: Math.max(Date.now(), observedAt) }; membership = true }
    }
  } catch {}
  if ((email || known.emails.has(account)) && unnamed.every(org => store.orgs[org]) && (!unconfirmed.length || membership)) delete store.tried[account]
  else store.tried[account] = cookies
  await mkdir(paths.state, { recursive: true }).then(() => saveJson(loginFile(paths), store)).catch(() => {})
  return email
}

function ago(ms) {
  if (!ms) return '-'
  const s = Math.max(0, Date.now() - ms) / 1000
  const [n, unit] = s < 3600 ? [s / 60, 'm'] : s < 86400 ? [s / 3600, 'h'] : s < 86400 * 30 ? [s / 86400, 'd'] : [s / 86400 / 30, 'mo']
  return `${Math.max(1, Math.round(n))}${unit} ago`
}

function mode(values) {
  const tally = new Map()
  for (const v of values) if (v) tally.set(v, (tally.get(v) ?? 0) + 1)
  return [...tally].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '-'
}

const desktopLaunch = (paths, table) => {
  const apps = table.filter(row => desktopExecutable(row.executable) || row.executable === path.join(paths.claudeApp, 'Contents/MacOS/Claude'))
  const started = apps.length === 1 ? Date.parse(apps[0].started) : NaN
  return Number.isFinite(started) && started <= Date.now() ? { pid: apps[0].pid, started } : null
}

export async function idleTimeouts(paths, table) {
  const launch = desktopLaunch(paths, table), result = new Map()
  if (!launch) return result
  let handle
  try {
    handle = await open(path.join(paths.logs, 'main.log'), constants.O_RDONLY | constants.O_NOFOLLOW)
    const before = await handle.stat()
    if (!before.isFile()) return result
    const size = Math.min(before.size, 4 * 1024 * 1024), buffer = Buffer.alloc(size)
    const { bytesRead } = await handle.read(buffer, 0, size, before.size - size)
    if (bytesRead !== size) return result
    const rows = buffer.subarray(0, bytesRead).toString('utf8').split('\n')
    const recordPattern = new RegExp(`\\[WarmLifecycle:session\\] Starting idle timeout for (local_${UUID_PATTERN}):`, 'i')
    if (size < before.size) rows.shift()
    for (const [index, line] of rows.entries()) {
      const record = line.match(recordPattern)?.[1]?.toLowerCase()
      if (!record) continue
      const entry = line.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,3})?) \[info\] \[WarmLifecycle:session\] Starting idle timeout for local_[0-9a-f-]+: ([1-9]\d*)s$/i)
      const time = entry ? Date.parse(entry[1].replace(' ', 'T')) : NaN
      if (Number.isFinite(time) && time < launch.started) continue
      const seconds = entry && index < rows.length - 1 && time <= Date.now() && Number.isSafeInteger(Number(entry[2])) ? Number(entry[2]) : null
      result.set(record, !result.has(record) || result.get(record) === seconds ? seconds : null)
    }
    const after = await handle.stat()
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) return new Map()
  } catch { return new Map() }
  finally { await handle?.close().catch(() => {}) }
  return result
}

export async function signedIn(paths, table = null) {
  const unknown = (state = 'unknown', time = null) => ({ account: null, org: null, state, source: time === null ? 'unknown' : 'log', at: time === null ? null : new Date(time).toISOString() })
  try {
    if (table === null) {
      const result = spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,lstart=,comm='], { encoding: 'utf8', timeout: 2000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } })
      if (result.error || result.status !== 0) return unknown()
      table = parseProcesses(result.stdout, '', paths.claudeApp)
    }
    const launch = desktopLaunch(paths, table)
    if (!launch) return unknown()
    const { started } = launch
    const desktop = await readJson(paths.desktop).catch(() => ({}))
    const files = (await readdir(paths.logs)).filter((name) => /^main(?:[1-9]\d*)?\.log$/.test(name))
      .sort((a, b) => Number(a.slice(4, -4)) - Number(b.slice(4, -4)))
    for (const file of files) {
      const lines = (await readFile(path.join(paths.logs, file), 'utf8')).split('\n')
      for (let index = lines.length - 1; index >= 0; index--) {
        const line = lines[index]
        const local = line.includes('[LocalSessionManager]')
        const login = line.includes('[account] Login-state transition')
        if (!login && !(local && /Initialization succeeded|Org changed|Account logged out|Cannot initialize sessions|loadSessions failed/.test(line))) continue
        const entry = line.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,3})?) \[\w+\] (.*)$/)
        const time = entry ? Date.parse(entry[1].replace(' ', 'T')) : NaN
        if (index === lines.length - 1 || !Number.isFinite(time) || time < started || time > Date.now()) return unknown()
        const body = entry[2]
        if (login || body.includes('Account logged out')) return unknown(/loggedOut: .*?(?:\u2192|->) true(?:,|\))|Account logged out/.test(body) ? 'logged-out' : 'unknown', time)
        const match = body.match(/^\[LocalSessionManager\] Initialization succeeded\b.*?accountId=([^,\s]+), orgId=([^,\s]+)/)
        if (!match || !UUID.test(match[1]) || !UUID.test(match[2])) return unknown('unknown', time)
        const account = match[1].toLowerCase(), org = match[2].toLowerCase()
        if (desktop.lastKnownAccountUuid && desktop.lastKnownAccountUuid.toLowerCase() !== account) return unknown('unknown', time)
        return { account, org, state: 'known', source: 'log', at: new Date(time).toISOString() }
      }
    }
  } catch {}
  return unknown()
}

const plistValue = (file, key) => {
  const result = spawnSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, file], { encoding: 'utf8', timeout: 10_000 })
  if (result.error || result.status !== 0 || !result.stdout.trim()) throw new Error(`cannot read ${path.basename(file)}`)
  return result.stdout.trim()
}

async function binaryMatch(file, pattern) {
  let carry = ''
  for await (const chunk of createReadStream(file)) {
    productive()
    const text = carry + chunk.toString('latin1')
    const match = text.match(pattern)
    if (match) return match[1]
    carry = text.slice(-128)
  }
  return null
}

async function desktopUserAgent(paths) {
  const appInfo = path.join(paths.claudeApp, 'Contents/Info.plist')
  const framework = path.join(paths.claudeApp, 'Contents/Frameworks/Electron Framework.framework/Versions/A')
  const claude = plistValue(appInfo, 'CFBundleShortVersionString')
  const electron = plistValue(path.join(framework, 'Resources/Info.plist'), 'CFBundleVersion')
  const chrome = await binaryMatch(path.join(framework, 'Electron Framework'), /Chrome\/(\d+\.\d+\.\d+\.\d+)/)
  if (!chrome) throw new Error('cannot determine Claude Desktop browser version')
  return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Claude/${claude} Chrome/${chrome} Electron/${electron} Safari/537.36`
}

function decryptCookie(host, encrypted, key, version) {
  if (!encrypted.length || !['v10', 'v11'].includes(encrypted.subarray(0, 3).toString())) throw new Error('unsupported Claude cookie encryption')
  const decipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
  const plain = Buffer.concat([decipher.update(encrypted.subarray(3)), decipher.final()])
  if (version < 24) return plain.toString('utf8')
  const digest = createHash('sha256').update(host).digest()
  if (!plain.subarray(0, digest.length).equals(digest)) throw new Error('Claude cookie host verification failed')
  return plain.subarray(digest.length).toString('utf8')
}

function desktopCookies(paths) {
  const options = { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 10_000 }
  const versionResult = spawnSync('/usr/bin/sqlite3', ['-readonly', paths.cookies, "SELECT value FROM meta WHERE key='version';"], options)
  const rowsResult = spawnSync('/usr/bin/sqlite3', ['-readonly', '-separator', '\t', paths.cookies, "SELECT host_key,name,hex(CAST(value AS BLOB)),hex(encrypted_value) FROM cookies WHERE host_key IN ('.claude.ai','claude.ai') ORDER BY length(path) DESC,creation_utc;"], options)
  const secretResult = spawnSync('/usr/bin/security', ['find-generic-password', '-w', '-s', 'Claude Safe Storage'], options)
  if ([versionResult, rowsResult, secretResult].some((result) => result.error || result.status !== 0)) throw new Error('cannot read Claude Desktop login')
  const version = Number(versionResult.stdout.trim())
  const password = secretResult.stdout.trimEnd()
  const key = pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1')
  const values = new Map()
  for (const line of rowsResult.stdout.split('\n').filter(Boolean)) {
    const [host, name, plainHex, encryptedHex] = line.split('\t')
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name ?? '')) continue
    const value = plainHex ? Buffer.from(plainHex, 'hex').toString('utf8') : decryptCookie(host, Buffer.from(encryptedHex, 'hex'), key, version)
    if (value && !/[;\r\n]/.test(value)) values.set(name, value)
  }
  if (!values.has('sessionKey')) throw Object.assign(new Error('Claude Desktop login is still updating'), { code: 'CLOUD_AUTH_PENDING' })
  return values
}

const wireRemoteId = (id) => {
  if (!/^(?:cse|session)_[A-Za-z0-9_-]+$/.test(id ?? '')) throw new Error('invalid Remote Control session id')
  return id.replace(/^cse_/, 'session_')
}

const remoteId = (id) => {
  try { return wireRemoteId(id) } catch { return null }
}

async function desktopHeaders(paths, io = {}) {
  const cookies = io.cookies ?? desktopCookies(paths)
  return {
    cookies,
    headers: {
      accept: 'application/json',
      cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
      origin: 'https://claude.ai',
      referer: 'https://claude.ai/',
      'user-agent': io.userAgent ?? await desktopUserAgent(paths),
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'oauth-2025-04-20'
    }
  }
}

export async function cloudClient(paths, expected = null, io = {}) {
  const memory = io.memory ?? operationMemory()
  const current = io.active ?? await signedIn(paths)
  if (current.state === 'logged-out') throw new Error('Claude Desktop is signed out')
  if (expected && current.state === 'known' && !sameLogin(expected, current)) throw new Error(`sign Claude Desktop into ${loginLabel(expected)}`)
  const selected = expected ?? (current.state === 'known' ? current : null)
  const { cookies, headers: baseHeaders } = await desktopHeaders(paths, io)
  const raw = async (endpoint, options = {}, org = null) => {
    memory.check()
    const response = await fetch(`https://claude.ai${endpoint}`, {
      ...options,
      headers: { ...baseHeaders, ...(org ? { 'x-organization-uuid': org } : {}), ...(options.headers ?? {}) },
      redirect: 'error',
      signal: options.signal ?? AbortSignal.timeout(15_000)
    })
    if (!response.ok) throw Object.assign(new Error(`Claude ${endpoint.split('?')[0]} returned ${response.status}`), { code: response.status === 401 ? 'CLOUD_AUTH_PENDING' : 'CLOUD_HTTP_ERROR' })
    if (org && endpoint.startsWith('/v1/code/')) {
      const responseOrg = response.headers.get('anthropic-organization-id')
      if (responseOrg !== org) throw new Error('Claude Remote Control organization changed')
    }
    if (response.status === 204) return null
    return memory.read(response)
  }
  const account = await raw('/api/account')
  if (!UUID.test(account?.uuid ?? '')) throw new Error('Claude Desktop account could not be verified')
  if (selected?.account && account.uuid !== selected.account) throw Object.assign(new Error(expected && !sameLogin(selected, current) ? `sign Claude Desktop into ${loginLabel(expected)}` : 'Claude Desktop login is still updating. Try again in a moment.'), { code: sameLogin(selected, current) ? 'CLOUD_AUTH_PENDING' : 'CLOUD_ACCOUNT_MISMATCH' })
  const organizations = await raw('/api/organizations')
  const preferredOrg = selected?.org ?? cookies.get('lastActiveOrg')
  const organization = Array.isArray(organizations) ? organizations.find((item) => item.uuid === preferredOrg) : null
  if (!organization) throw new Error('Claude Desktop organization could not be verified')
  const org = organization.uuid
  const request = (endpoint, options) => raw(endpoint, options, org)
  const session = async (id) => {
    const body = await request(`/v1/code/sessions/${wireRemoteId(id)}`)
    const value = body?.response_shape ?? body
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Remote Control session response changed')
    return value
  }
  const eventRows = async (id) => {
    const out = []
    let cursor = null
    let lastSequence = null
    const seen = new Set()
    for (let page = 0; page <= 2000; page++) {
      const query = new URLSearchParams({ limit: '500', sort_order: 'asc' })
      if (cursor) query.set('cursor', cursor)
      const body = await request(`/v1/code/sessions/${wireRemoteId(id)}/events?${query}`)
      if (!Array.isArray(body?.data) || body.data.length > 500) throw new Error('Remote Control history response changed')
      const data = body.data
      if (out.length + data.length > 1_000_000) throw Object.assign(new Error('Remote Control history exceeded 1,000,000 events'), { code: 'CLOUD_HISTORY_LIMIT' })
      if (data.some((event) => !event || typeof event !== 'object' || typeof event.event_type !== 'string' || !event.payload || typeof event.payload !== 'object')) throw new Error('Remote Control event response changed')
      for (const event of data) {
        const sequence = typeof event.sequence_num === 'number' && Number.isSafeInteger(event.sequence_num) && event.sequence_num >= 0
          ? BigInt(event.sequence_num)
          : typeof event.sequence_num === 'string' && /^\d+$/.test(event.sequence_num) ? BigInt(event.sequence_num) : null
        if (sequence === null || (lastSequence !== null && sequence <= lastSequence)) throw new Error('Remote Control event sequence changed')
        lastSequence = sequence
      }
      out.push(...data)
      if (data.length < 500) return out
      cursor = body?.resume_cursor
      if (!cursor || seen.has(cursor)) throw new Error('Remote Control history cursor did not advance')
      seen.add(cursor)
    }
    throw Object.assign(new Error('Remote Control history exceeded 1,000,000 events'), { code: 'CLOUD_HISTORY_LIMIT' })
  }
  return {
    memory,
    account: account.uuid,
    org,
    list: async () => {
      const query = new URLSearchParams({ statuses: 'active', limit: '100' })
      query.append('statuses', 'paused')
      const body = await request(`/v1/code/sessions?${query}`)
      if (!Array.isArray(body?.data)) throw new Error('Remote Control session list response changed')
      if (body.data.length >= 100) throw new Error('Remote Control session list reached its safety limit')
      return body.data
    },
    eventRows,
    session,
    rename: (id, title) => request(`/v1/code/sessions/${wireRemoteId(id)}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title }) }),
    archive: (id) => request(`/v1/code/sessions/${wireRemoteId(id)}/archive`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
    unarchive: (id) => request(`/v1/code/sessions/${wireRemoteId(id)}/unarchive`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  }
}

const priorSessions = record => Array.isArray(record.priorCliSessionIds) ? record.priorCliSessionIds : []
const desktopSession = (file, record) => ({
  file,
  id: UUID.test(record.cliSessionId ?? '') ? record.cliSessionId : null,
  cwd: record.cwd ?? '',
  title: record.title ?? '',
  archived: record.isArchived === true,
  createdAt: record.createdAt ?? 0,
  activeAt: record.lastActivityAt ?? 0,
  focusedAt: record.lastFocusedAt ?? 0,
  record
})

export async function accounts(paths, processes = null) {
  const identities = await logins(paths), { emails, orgs, pairs } = identities
  const cur = await signedIn(paths, processes)
  const stray = strayFolders(identities, cur)
  const out = []
  const stored = await records(paths.records)
  const known = [...pairs.values()].filter((pair) => !stored.some((row) => sameAccount(row, pair))).map(({ account, org }) => ({ account, org, dir: path.join(paths.records, account, org), files: [] }))
  for (const { account, org, dir, files } of [...stored, ...known]) {
    const sessions = []
    const unreadable = []
    for (const file of files) {
      const r = await readJson(file).catch(() => null)
      if (!r) { unreadable.push(file); continue }
      sessions.push(desktopSession(file, r))
    }
    const activeAt = Math.max(0, ...sessions.map((s) => s.activeAt))
    const email = emails.get(account) ?? null
    const orgName = orgs.get(org) ?? null
    const taskFile = path.join(dir, 'scheduled-tasks.json')
    let scheduled = new Set()
    let taskError = null
    try { scheduled = await taskSessions(taskFile) } catch (error) { taskError = error.message }
    const leftover = stray(account, org)
    const label = `${email ?? short(account)} · ${orgName ?? short(org)}${leftover ? ' (stray)' : ''}`
    const base = sessions.length ? `${sessions.length} | ${ago(activeAt)} | ${mode(sessions.map((s) => path.basename(s.cwd)))}` : '0 | -'
    const stats = `${base}${unreadable.length ? ` | ${unreadable.length} unreadable` : ''}${taskError ? ' | task registry unreadable' : ''}`
    out.push({ account, org, dir, email, orgName, sessions, allSessions: sessions, unreadable, taskFile, taskSessions: scheduled, taskError, activeAt, focusedAt: Math.max(0, ...sessions.map((s) => s.focusedAt)), label, stats, active: false, signedIn: sameLogin({ account }, cur), identityState: cur.state, stray: leftover })
  }
  const sessions = out.flatMap(account => account.sessions)
  const claims = Map.groupBy(sessions.flatMap(session => [...new Set([session.id, ...priorSessions(session.record)])]), id => id)
  const parents = new Set(sessions.map(session => session.record.forkedFromSessionId))
  const tasks = out.some(account => account.taskError) ? null : new Set(out.flatMap(account => (account.taskSessions.registry?.scheduledTasks ?? []).map(task => task.id)))
  for (const session of sessions) Object.assign(session, { shared: claims.get(session.id).length > 1 || parents.has(session.record.sessionId),
    deletedTask: Boolean(tasks && typeof session.record.scheduledTaskId === 'string' && !tasks.has(session.record.scheduledTaskId)) })
  const mine = out.filter((a) => a.account === cur.account)
  const chosen = mine.find((a) => a.org === cur.org)
  if (chosen) Object.assign(chosen, { active: true, stats: `${chosen.stats} | active` })
  return out.sort((a, b) => b.activeAt - a.activeAt)
}

async function index(pool) {
  const map = new Map()
  for (const dir of await readdir(pool).catch(() => [])) {
    const full = path.join(pool, dir)
    for (const name of await readdir(full).catch(() => [])) {
      const id = name.slice(0, -6)
      if (name.endsWith('.jsonl') && UUID.test(id)) map.set(id, [...(map.get(id) ?? []), path.join(full, name)])
    }
  }
  return map
}

const locate = (index, id, cwd = '') => {
  const paths = index.get(id) ?? []
  return paths.length === 1 ? paths[0] : paths.find((p) => path.basename(path.dirname(p)) === cwd.replace(/[^A-Za-z0-9]/g, '-')) ?? null
}

export function transcriptRecords(consume, reject = () => {}, check = () => {}) {
  let lines = [], next = 0, bytes = 0
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  const openString = (text, quoted = false) => {
    let escaped = false
    for (const character of text) {
      if (escaped) escaped = false
      else if (quoted && character === '\\') escaped = true
      else if (character === '"') quoted = !quoted
    }
    return quoted && !escaped
  }
  const drain = (final = false) => {
    let first = 0
    const discard = () => { reject(lines[first].text, lines[first].end); next = ++first; bytes = 0 }
    while (first < lines.length) {
      const start = lines[first]
      if (next === first) {
        if (!start.trimmed || start.valid) {
          if (start.valid) consume(start.value, start.end)
          next = ++first
          continue
        }
        if (!start.trimmed.startsWith('{') || start.bytes > TORN_RECORD_LIMIT.bytes || !openString(start.text)) { discard(); continue }
        bytes = start.bytes
        next++
      }
      if (next === lines.length) {
        if (!final) break
        discard()
        continue
      }
      const piece = lines[next]
      if (piece.boundary || next - first >= TORN_RECORD_LIMIT.pieces || bytes + 3 + piece.bytes > TORN_RECORD_LIMIT.bytes) { discard(); continue }
      bytes += 3 + piece.bytes
      next++
      if (piece.trimmed.endsWith('}')) {
        check(bytes)
        let value
        try { value = JSON.parse(lines.slice(first, next).map(line => line.text).join('\u2028')) } catch {}
        if (object(value)) { consume(value, piece.end); first = next; bytes = 0; continue }
      }
      if (!openString(piece.text, true)) discard()
    }
    if (first) { lines = lines.slice(first); next -= first }
  }
  return {
    write(text, end) {
      text = text.replace(/\r$/, '')
      const trimmed = text.trim()
      let value, valid = false
      if (trimmed) { try { value = JSON.parse(trimmed); valid = true } catch {} }
      lines.push({ text, trimmed, value, valid, end, bytes: Buffer.byteLength(text), boundary: valid && object(value) && Object.keys(value).length > 0 })
      drain()
    },
    end: () => drain(true)
  }
}

export async function scan(file, entries = null) {
  const raw = await readFile(file, 'utf8')
  const ids = []
  const forked = new Map()
  let invalid = 0
  const records = transcriptRecords(e => {
    if (entries && e && typeof e === 'object' && !Array.isArray(e)) entries.push(e)
    if (!message(e)) return
    ids.push(e.uuid)
    if (typeof e.forkedFrom?.messageUuid === 'string') forked.set(e.uuid, e.forkedFrom)
  }, () => { invalid++ })
  for (const line of raw.split('\n')) { productive(); records.write(line) }
  records.end()
  return { file, sha: sha(raw), ids, forked, invalid }
}

async function load(file, scans = null) {
  const entries = []
  const result = await scan(file, entries)
  scans?.set(file, result)
  return { sha: result.sha, entries, invalid: result.invalid }
}

const without = (entry, keys) => {
  const copy = structuredClone(entry)
  for (const key of keys) delete copy[key]
  return copy
}

const recordSemantic = (record) => sha(stable(without(record, RECORD_RUNTIME_KEYS)))

const semanticShape = (entry) => stable(without(entry, RUNTIME_KEYS))

const OUTPUT_KEYS = ['stdout', 'stderr', 'fileContent', 'fileBase64']
const toolOutput = (entry) => ({ stdout: entry.toolUseResult?.stdout, stderr: entry.toolUseResult?.stderr, fileContent: entry.toolUseResult?.file?.content, fileBase64: entry.toolUseResult?.file?.base64 })

const stripToolOutput = (entry) => {
  const result = entry.toolUseResult
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    delete result.stdout
    delete result.stderr
    if (typeof result.file?.content === 'string') delete result.file.content
    if (typeof result.file?.base64 === 'string') delete result.file.base64
  }
  return entry
}

const replayShape = (entry) => {
  const copy = stripToolOutput(without(entry, RUNTIME_KEYS))
  if (copy.type === 'attachment' && copy.attachment?.type === 'edited_text_file') delete copy.attachment.displayPath
  return stable(copy)
}
const richness = (entry) => Object.values(toolOutput(entry)).reduce((n, value) => n + (typeof value === 'string' ? Buffer.byteLength(value) : 0), 0)

function survivor(rows, ids) {
  if (new Set(rows.map((r) => replayShape(r.entry))).size !== 1) return null
  if (rows.some((r) => r.entry.parentUuid && !ids.has(r.entry.parentUuid))) return null
  const keep = {}
  for (const k of OUTPUT_KEYS) {
    const values = new Set(rows.map((r) => toolOutput(r.entry)[k]).filter((v) => typeof v === 'string' && v.length))
    if (values.size > 1) return null
    keep[k] = [...values][0] ?? ''
  }
  const ranked = rows.toSorted((a, b) => richness(b.entry) - richness(a.entry) || a.line - b.line)
  return ranked.find((r) => OUTPUT_KEYS.every((k) => !keep[k] || toolOutput(r.entry)[k] === keep[k]))?.line ?? null
}

const toolDetails = (value, segments = [], detail = {}) => {
  if (value === undefined || value === null || value === '' || typeof value === 'object' && !Object.keys(value).length) return detail
  if (typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) toolDetails(child, [...segments, key], detail)
  } else detail[JSON.stringify(segments)] = sha(stable({ type: Array.isArray(value) ? 'array' : typeof value, value }))
  return detail
}
const detailIncluded = (a, b) => Object.entries(a).every(([key, value]) => b[key] === value)
const replayDetails = (entry) => toolDetails({ toolUseResult: entry.toolUseResult, origin: { producer: entry.origin?.producer } })
const stripReplayMetadata = (copy) => {
  if (copy.message && typeof copy.message === 'object' && !Array.isArray(copy.message)) delete copy.message.usage
  if (copy.origin && typeof copy.origin === 'object' && !Array.isArray(copy.origin)) {
    delete copy.origin.producer
    if (!Object.keys(copy.origin).length) delete copy.origin
  }
  return copy
}
const omissionShape = (entry, metadata = false) => {
  const copy = without(entry, [...RUNTIME_KEYS, 'toolUseResult'])
  if (metadata) stripReplayMetadata(copy)
  if (copy.type === 'attachment' && copy.attachment?.type === 'edited_text_file') delete copy.attachment.displayPath
  return stable(copy)
}
const omissionSurvivor = (rows, ids, metadata = false) => {
  if (rows.some(row => row.entry.parentUuid && !ids.has(row.entry.parentUuid)) || new Set(rows.map(row => omissionShape(row.entry, metadata))).size !== 1) return null
  const candidates = rows.map(row => ({ ...row, detail: metadata ? replayDetails(row.entry) : toolDetails(row.entry.toolUseResult), size: Buffer.byteLength(JSON.stringify(row.entry)) }))
  return candidates.toSorted((a, b) => b.size - a.size || a.line - b.line)
    .find(row => candidates.every(other => detailIncluded(other.detail, row.detail)))?.line ?? null
}

export function normalize(entries, omissions = true) {
  const rows = entries.map((entry, line) => ({ entry, line })).filter(({ entry }) => typed(entry))
  const groups = Map.groupBy(rows, (r) => r.entry.uuid)
  const ids = new Set(groups.keys())
  const drop = new Set()
  let replays = 0
  let conflicts = 0
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const line = survivor(group, ids) ?? (omissions ? omissionSurvivor(group, ids) ?? omissionSurvivor(group, ids, true) : null)
    if (line === null) { conflicts++; continue }
    replays++
    for (const r of group) if (r.line !== line) drop.add(r.line)
  }
  return { entries: entries.filter((_, line) => !drop.has(line)), replays, conflicts }
}

function sessionState(entries, sessionId, origin = new Map()) {
  const replacements = []
  let relocated = null
  for (const e of entries) {
    if (e.type === 'content-replacement' && e.sessionId === sessionId && Array.isArray(e.replacements)) {
      for (const replacement of e.replacements) {
        const copy = structuredClone(replacement)
        if (typeof copy.uuid === 'string') copy.uuid = origin.get(copy.uuid) ?? copy.uuid
        replacements.push(copy)
      }
    } else if (e.type === 'relocated' && e.sessionId === sessionId && typeof e.relocatedCwd === 'string' && e.relocatedCwd) relocated = e.relocatedCwd
  }
  return { replacements, suppressed: entries.some((e) => e.type === 'history-suppression'), relocated }
}

export function semantic(entries, sessionId, invalid = 0) {
  const normalized = normalize(entries, false)
  const rows = normalized.entries.filter(message).map((e) => sha(semanticShape(e)))
  return sha(stable({ rows, state: sessionState(entries, sessionId), invalid, conflicts: normalized.conflicts }))
}

const scanLineage = (ctx, transcript) => {
  const forked = ctx.scans.get(transcript)?.forked ?? new Map()
  return { forks: forked.size, lineage: [...new Set([...forked.values()].map(from => from.sessionId))] }
}

async function scanned(id, ctx, cwd = '', dependencies = null) {
  const file = locate(ctx.index, id, cwd)
  if (!file) return null
  dependencies?.add(file)
  if (!ctx.scans.has(file)) ctx.scans.set(file, await scan(file))
  return ctx.scans.get(file)
}

async function sidecars(transcript, id, cache = null) {
  const root = path.join(path.dirname(transcript), id)
  return manifest(root, cache)
}

const sidecarsAgree = (a, b) => {
  const files = new Map(a.rows.map((row) => [row.rel, sidecarIdentity(row)]))
  return b.rows.every((row) => !files.has(row.rel) || files.get(row.rel) === sidecarIdentity(row))
}

async function origins(id, ctx, cwd = '') {
  const out = new Map()
  const dependencies = new Set()
  const own = await scanned(id, ctx, cwd, dependencies)
  for (const uuid of new Set(own?.ids ?? [])) {
    let cursor = uuid
    let session = own
    const seen = new Set()
    while (session && !seen.has(cursor)) {
      seen.add(cursor)
      const from = session.forked.get(cursor)
      if (!from) break
      cursor = from.messageUuid
      session = await scanned(from.sessionId, ctx, '', dependencies)
    }
    out.set(uuid, cursor)
  }
  return { origin: out, dependencies }
}

const lineageEvent = (entry) => {
  const c = stripReplayMetadata(without(entry, RUNTIME_KEYS))
  const detail = replayDetails(entry)
  const ignored = [
    'uuid', 'logicalParentUuid', 'sessionId', 'timestamp',
    'forkedFrom', 'teamName', 'agentName', 'sessionKind', 'sourceToolAssistantUUID', 'neutralizedByFork'
  ]
  for (const k of ignored) delete c[k]
  delete c.toolUseResult
  return { base: sha(stable(c)), detail }
}

const eventIncluded = (a, b) => Boolean(b) && a.base === b.base && detailIncluded(a.detail, b.detail)

const messageHash = (type, value) => sha(stable({ type, message: without(value, MESSAGE_RUNTIME_KEYS) }))
const queuedContent = (content, hash = messageHash('user', { role: 'user', content })) => {
  if (typeof content === 'string') return { hash, textHash: hash }
  if (Array.isArray(content) && content.length > 1 && content.every(block => block?.type === 'image' && block.source && typeof block.source === 'object' && !Array.isArray(block.source) ||
    block?.type === 'text' && typeof block.text === 'string' && Object.keys(block).every(key => ['type', 'text'].includes(key)))) {
    const text = content.filter(block => block.type === 'text')
    if (text.length === 1) return { hash, textHash: messageHash('user', { role: 'user', content: text[0].text }), richHash: hash }
  }
  return { hash }
}
const queuedContentAgrees = (a, b) => (!a.hash || !b.hash || a.hash === b.hash || a.textHash && a.textHash === b.textHash) && (!a.richHash || !b.richHash || a.richHash === b.richHash)
const uniqueBridgeOwners = owners => [...new Map(owners.map(owner => [stable(owner), owner])).values()]

export function conversation(entries, sessionId = null) {
  const aliases = new Map(), output = [], unidentified = new Set(), consumedHashes = new Set()
  const identity = value => typeof value === 'string' && value.length ? value : null
  const root = node => {
    let found = node
    while (found.parent) found = found.parent
    while (node.parent) { const next = node.parent; node.parent = found; node = next }
    return found
  }
  const merge = (a, b) => {
    if (a === b) return a
    b.parent = a
    a.bad ||= b.bad || !queuedContentAgrees(a, b) || Boolean(a.userHash && b.userHash && a.userHash !== b.userHash) || Boolean(a.consumedHash && b.consumedHash && a.consumedHash !== b.consumedHash) || Boolean(a.command && b.command && a.command !== b.command) || Boolean(a.delivery && b.delivery && a.delivery !== b.delivery)
    a.mixed ||= b.mixed || Boolean(a.hash && b.hash && a.hash !== b.hash)
    a.textHash ??= b.textHash
    a.richHash ??= b.richHash
    a.userHash ??= b.userHash
    a.userFirst = Math.min(a.userFirst, b.userFirst)
    a.consumedHash ??= b.consumedHash
    a.hash ??= b.hash
    a.command ??= b.command
    a.delivery ??= b.delivery
    a.first = Math.min(a.first, b.first)
    return a
  }
  for (const entry of entries) {
    let hash = null, command = null, delivery = null, eligible = false, bad = false, consumed = false, shape = {}
    if (entry && ['user', 'assistant'].includes(entry.type) && entry.message) {
      hash = messageHash(entry.type, entry.message)
      eligible = true
      if (entry.type === 'user') {
        command = identity(entry.commandUuid) ?? identity(entry.uuid)
        delivery = identity(entry.deliveryId)
        if (entry.message.role === 'user' && Object.keys(entry.message).every(key => ['role', 'content', ...MESSAGE_RUNTIME_KEYS].includes(key))) shape = queuedContent(entry.message.content, hash)
      }
    } else if (entry?.type === 'attachment' && (typeof entry.attachment?.prompt === 'string' || sessionId && entry.attachment?.type === 'queued_command')) {
      const prompt = entry.attachment.prompt
      if (typeof prompt === 'string' || Array.isArray(prompt)) { shape = queuedContent(prompt); hash = shape.hash }
      command = identity(entry.attachment.commandUuid) ?? identity(entry.attachment.source_uuid)
      delivery = identity(entry.attachment.delivery_id)
      eligible = typeof prompt === 'string'
      bad = !hash
    } else if (sessionId && entry?.type === 'queue-operation' && entry.sessionId === sessionId) {
      command = identity(entry.commandUuid)
      delivery = identity(entry.deliveryId)
      consumed = entry.operation === 'remove' && entry.reason === 'absorbed_mid_turn'
      if (typeof entry.content === 'string' || Array.isArray(entry.content)) { shape = queuedContent(entry.content); hash = shape.hash }
      eligible = consumed && Boolean(hash) && Boolean(command || delivery)
      if (eligible) consumedHashes.add(hash)
      bad = consumed && Object.hasOwn(entry, 'content') && !hash || entry.operation === 'remove' && !consumed || ['cancel', 'dequeue'].includes(entry.operation)
    } else continue
    const own = entry.sessionId ?? sessionId
    if (!sessionId || !command && !delivery) {
      if (eligible) {
        if (sessionId && own === sessionId && entry.type !== 'assistant') unidentified.add(output.length)
        output.push(hash)
      }
      continue
    }
    const keys = [command && stable([own, 'command', command]), delivery && stable([own, 'delivery', delivery])].filter(Boolean)
    let node = { ...shape, hash, command, delivery, bad, userHash: entry.type === 'user' ? hash : null, userFirst: entry.type === 'user' ? output.length : Infinity,
      consumedHash: consumed && eligible ? hash : null, first: eligible ? output.length : Infinity }
    for (const key of keys) if (aliases.has(key)) node = merge(root(aliases.get(key)), node)
    for (const key of keys) aliases.set(key, node)
    output.push(node)
  }
  return output.flatMap((item, at) => {
    if (typeof item === 'string') return unidentified.has(at) && consumedHashes.has(item) ? [] : [item]
    const group = root(item)
    return !group.bad && (!group.mixed || group.userHash || group.consumedHash) && (group.userHash ? group.userFirst : group.first) === at ? [group.userHash ?? group.consumedHash ?? group.hash] : []
  })
}

const conversationFromRows = (rows) => {
  const messages = rows.filter((row) => ['user', 'assistant'].includes(row.event_type))
  if (messages.some((row) => row.payload?.type !== row.event_type || !row.payload.message || typeof row.payload.message !== 'object' || Array.isArray(row.payload.message))) throw Object.assign(new Error('Remote Control message payload is unreadable'), { code: 'CLOUD_HISTORY_UNREADABLE' })
  return conversation(messages.map((row) => row.payload))
}

const orderedConversation = (source, target) => {
  if (!Array.isArray(source) || !Array.isArray(target) || !source.length) return false
  let at = 0
  for (const event of target) if (source[at] === event) at++
  return at === source.length
}

const multisetConversation = (source, target) => {
  const available = new Map()
  for (const event of target) available.set(event, (available.get(event) ?? 0) + 1)
  for (const event of source) {
    const count = available.get(event) ?? 0
    if (!count) return false
    available.set(event, count - 1)
  }
  return true
}

const nearOrderedConversation = (source, target, tolerance) => {
  const positions = new Map()
  for (let at = 0; at < target.length; at++) {
    if (!positions.has(target[at])) positions.set(target[at], [])
    positions.get(target[at]).push(at)
  }
  const frontier = Array(tolerance + 1).fill(Infinity)
  frontier[0] = 0
  for (const event of source) {
    const matches = positions.get(event) ?? []
    for (let skipped = tolerance; skipped >= 0; skipped--) {
      const start = frontier[skipped]
      let low = 0, high = matches.length
      while (low < high) {
        const mid = Math.floor((low + high) / 2)
        if (matches[mid] < start) low = mid + 1
        else high = mid
      }
      frontier[skipped] = Math.min(low < matches.length ? matches[low] + 1 : Infinity, skipped ? frontier[skipped - 1] : Infinity)
    }
    if (frontier.every(value => value === Infinity)) return false
  }
  return frontier.some(value => value !== Infinity)
}

const conversationAnchored = (source, target, needed) => {
  if (source.length < needed || target.length < needed) return false
  outer: for (let start = target.indexOf(source[0]); start >= 0; start = target.indexOf(source[0], start + 1)) {
    for (let at = 1; at < needed; at++) if (source[at] !== target[start + at]) continue outer
    return true
  }
  return false
}

export const conversationMatch = (source, target) => {
  if (!Array.isArray(source) || !Array.isArray(target) || !source.length) return null
  if (orderedConversation(source, target)) return 'ordered'
  const tolerance = Math.min(8, Math.floor(source.length / 100))
  if (!tolerance || !multisetConversation(source, target)) return null
  return nearOrderedConversation(source, target, tolerance) ? 'equivalent' : null
}

const artifactError = (text, code = 'CLOUD_ARTIFACT_UNCERTAIN') => Object.assign(new Error(`Supplemental cloud coverage is uncertain: ${text}`), { code })
const artifactBudget = (limit) => ({ limit: Number.isSafeInteger(limit) && limit >= 0 ? Math.min(ARTIFACT_BYTES, limit) : ARTIFACT_BYTES, used: 0, indexes: new Map() })
const eventDescriptor = (entry) => ({ uuid: entry.uuid, type: entry.type, role: entry.message.role, hash: messageHash(entry.type, entry.message), timestamp: entry.timestamp,
  ...(entry.agentId !== undefined ? { agentId: entry.agentId } : {}), ...(entry.isSidechain !== undefined ? { isSidechain: entry.isSidechain } : {}) })
const remoteEvents = (rows) => rows.filter(row => ['user', 'assistant'].includes(row.event_type)).map(row => {
  const event = eventDescriptor({ ...row.payload, timestamp: row.payload.timestamp ?? row.created_at })
  for (const key of ['agentId', 'isSidechain']) if (row[key] !== undefined) event[key] = event[key] !== undefined && event[key] !== row[key] ? null : row[key]
  return event
})
const eventAgrees = (a, b) => a.uuid === b.uuid && a.type === b.type && a.role === b.role && a.hash === b.hash
const agentName = (value) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value)
const statIdentity = (detail) => [detail.dev, detail.ino, detail.size, detail.mtimeNs, detail.ctimeNs].join(':')

async function readRegular(file, signature = null) {
  const before = await lstat(file, { bigint: true })
  if (!before.isFile() || signature && statIdentity(before) !== signature) throw new Error(`regular file changed before reading: ${file}`)
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (statIdentity(await handle.stat({ bigint: true })) !== statIdentity(before)) throw new Error(`regular file changed before reading: ${file}`)
    const data = await handle.readFile()
    if (statIdentity(await handle.stat({ bigint: true })) !== statIdentity(before) || statIdentity(await lstat(file, { bigint: true })) !== statIdentity(before)) throw new Error(`regular file changed while reading: ${file}`)
    return data
  } finally { await handle.close() }
}

async function artifactStat(file) {
  const detail = await lstat(file, { bigint: true })
  if (!detail.isFile() || await realpath(file) !== file) throw artifactError('artifact is not a regular file within its session root')
  return { detail, signature: statIdentity(detail) }
}

async function artifactInputs(row) {
  if (!UUID.test(row.id) || path.basename(row.transcript) !== `${row.id}.jsonl` || desktopRecordOf(row).cliSessionId !== row.id) throw artifactError('the linked parent identity is not established')
  const project = await realpath(path.dirname(row.transcript)), transcript = path.join(project, `${row.id}.jsonl`)
  if (row.sidecar?.canonicalRoot && path.join(project, row.id) !== row.sidecar.canonicalRoot) throw artifactError('session root mapping changed')
  const { signature } = await artifactStat(transcript), root = path.join(project, row.id), directory = path.join(root, 'subagents')
  const fingerprints = [[transcript, signature]], files = []
  for (const dir of [root, directory]) {
    const detail = await lstat(dir, { bigint: true }).catch(error => { if (error.code === 'ENOENT') return null; throw error })
    fingerprints.push([dir, detail ? statIdentity(detail) : null])
    if (!detail) break
    if (!detail.isDirectory() || await realpath(dir) !== dir) throw artifactError('subagent root is not a real session directory')
    if (dir === directory) for (const file of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!/^agent-.+\.jsonl$/.test(file.name)) continue
      const agent = file.name.slice(6, -6), name = path.join(dir, file.name)
      if (!file.isFile() || !agentName(agent)) throw artifactError('subagent entry is not a regular owned file')
      const current = await artifactStat(name)
      fingerprints.push([name, current.signature])
      files.push({ file: name, agent, modified: Number(current.detail.mtimeNs / 1000000n) })
    }
  }
  return { transcript, fingerprints, files }
}

async function artifactIndex(file, kind, budget) {
  const { detail, signature } = await artifactStat(file)
  const key = `${file}/${signature}/${kind}`
  if (budget.indexes.has(key)) return budget.indexes.get(key)
  const reading = (async () => {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      if (statIdentity(await handle.stat({ bigint: true })) !== signature) throw artifactError('artifact changed before reading')
      const read = async (length, position) => {
        if (budget.used + length > budget.limit) throw artifactError('the shared read budget was exhausted', 'CLOUD_ARTIFACT_BUDGET')
        budget.used += length
        const buffer = Buffer.alloc(length)
        const { bytesRead } = await handle.read(buffer, 0, length, position)
        if (bytesRead !== length) throw artifactError('artifact changed while reading')
        return buffer
      }
      const result = { main: [], events: [], queued: [], operations: [] }
      if (kind === 'header') {
        const data = await read(Math.min(Number(detail.size), 4096), 0)
        const first = data.subarray(0, data.indexOf(10) < 0 ? data.length : data.indexOf(10)).toString('utf8')
        result.timestamp = milliseconds(first.match(/"timestamp"\s*:\s*"([^"]{1,64})"/)?.[1])
      } else {
        let parts = [], length = 0, skip = false, classified = false, irrelevant = false
        const relevant = kind === 'agent' ? ['user', 'assistant'] : ['user', 'assistant', 'attachment', 'queue-operation']
        const records = transcriptRecords(row => {
          if (!row || !relevant.includes(row.type)) return
          if (['user', 'assistant'].includes(row.type) && row.message && typeof row.message === 'object' && !Array.isArray(row.message)) {
            const event = { ...eventDescriptor(row), sessionId: row.sessionId }
            if (kind === 'agent') result.events.push(event)
            else if (!row.isSidechain) result.main.push(event)
          } else if (row.type === 'attachment' && row.attachment?.type === 'queued_command') {
            const item = row.attachment, prompt = item.prompt
            result.queued.push({ uuid: item.source_uuid, delivery: item.delivery_id, type: 'user', role: 'user', sessionId: row.sessionId, isSidechain: row.isSidechain,
              ...(typeof prompt === 'string' || Array.isArray(prompt) ? queuedContent(prompt) : { hash: null }) })
          } else if (row.type === 'queue-operation') {
            const consumed = row.operation === 'remove' && row.reason === 'absorbed_mid_turn'
            result.operations.push({ uuid: row.commandUuid, delivery: row.deliveryId, sessionId: row.sessionId, consumed,
              cancelled: row.operation === 'remove' && !consumed || ['cancel', 'dequeue'].includes(row.operation), hasContent: Object.hasOwn(row, 'content'),
              ...(typeof row.content === 'string' || Array.isArray(row.content) ? queuedContent(row.content) : { hash: null }) })
          } else if (['user', 'assistant'].includes(row.type)) throw artifactError('artifact message is unreadable')
        }, text => {
          const type = text.match(/^\s*\{\s*"type"\s*:\s*"([^"]+)"/)?.[1]
          if (!type || relevant.includes(type)) throw artifactError('artifact contains an unreadable relevant line')
        })
        const consume = () => {
          if (skip) records.end()
          else records.write(Buffer.concat(parts, length).toString('utf8'))
        }
        for (let position = 0; position < Number(detail.size);) {
          const chunk = await read(Math.min(64 * 1024, Number(detail.size) - position), position)
          position += chunk.length
          for (let start = 0; start < chunk.length;) {
            const newline = chunk.indexOf(10, start), end = newline < 0 ? chunk.length : newline
            const part = chunk.subarray(start, end)
            if (!skip) {
              parts.push(part)
              length += part.length
              const type = classified ? null : Buffer.concat(parts, length).subarray(0, 4096).toString('utf8').match(/^\s*\{\s*"type"\s*:\s*"([^"]+)"/)?.[1]
              classified ||= Boolean(type) || length >= 4096
              irrelevant ||= Boolean(type) && !relevant.includes(type)
              if (length > ARTIFACT_LINE_BYTES) {
                if (irrelevant) { skip = true; parts = [] }
                else throw artifactError('a relevant line exceeds 16 MiB', 'CLOUD_ARTIFACT_LINE_LIMIT')
              }
            }
            if (newline >= 0) { consume(); parts = []; length = 0; skip = false; classified = false; irrelevant = false }
            start = newline < 0 ? chunk.length : newline + 1
          }
        }
        consume()
        records.end()
      }
      if ((await artifactStat(file)).signature !== signature) throw artifactError('artifact changed while reading')
      return result
    } finally { await handle.close() }
  })()
  budget.indexes.set(key, reading)
  try { return await reading } catch (error) { budget.indexes.delete(key); throw error }
}

async function supplementalCoverage(events, row, budget, inputs = null) {
  if (!events.length) return null
  if (events.some(event => !UUID.test(event.uuid ?? '') || event.role !== event.type || event.agentId !== undefined && !agentName(event.agentId) || event.isSidechain !== undefined && typeof event.isSidechain !== 'boolean')) throw artifactError('remote event identity is incomplete')
  inputs ??= await artifactInputs(row)
  const local = await artifactIndex(inputs.transcript, 'main', budget)
  const main = Map.groupBy(local.main, event => event.uuid)
  const commands = Map.groupBy(local.operations, item => item.uuid), deliveries = Map.groupBy(local.operations, item => item.delivery)
  const queues = new Map()
  for (const item of local.queued) {
    const prior = queues.get(item.uuid)
    if (!UUID.test(item.uuid ?? '') || typeof item.delivery !== 'string' || !item.delivery || !item.hash || item.sessionId !== row.id || item.isSidechain || prior && (!eventAgrees(prior, item) || prior.delivery !== item.delivery)) throw artifactError('queued prompt identity or replay copies disagree')
    queues.set(item.uuid, item)
  }
  const remainder = [], pending = [], queuedIds = [], counts = { main: 0, subagent: 0, queued: 0 }, consumed = new Set()
  for (const event of events) {
    if (main.has(event.uuid)) {
      const copies = main.get(event.uuid)
      if (event.isSidechain === true || event.agentId !== undefined || copies.some(copy => !eventAgrees(copy, event)) || consumed.has(event.uuid)) throw artifactError('main event identity or multiplicity disagrees')
      consumed.add(event.uuid)
      remainder.push(event.hash)
      counts.main++
    } else if (queues.has(event.uuid)) {
      const item = queues.get(event.uuid)
      const copies = [...new Set([...(commands.get(item.uuid) ?? []), ...(deliveries.get(item.delivery) ?? [])])]
      const delivered = copies.filter(copy => copy.consumed && copy.hasContent)
      if (copies.some(copy => copy.cancelled || copy.sessionId !== row.id || copy.uuid !== undefined && copy.uuid !== item.uuid || copy.delivery !== undefined && copy.delivery !== item.delivery || copy.hasContent && (!copy.hash || !queuedContentAgrees(copy, item))) ||
        new Set(delivered.map(copy => copy.hash)).size > 1 || new Set([item, ...copies].map(copy => copy.richHash).filter(Boolean)).size > 1) throw artifactError('queued prompt operation copies disagree')
      const witness = { ...item, hash: delivered[0]?.hash ?? item.hash }
      if (!eventAgrees(witness, event) || event.isSidechain === true || event.agentId !== undefined || consumed.has(event.uuid) || !copies.some(copy => copy.consumed && copy.uuid === item.uuid && copy.delivery === item.delivery && copy.sessionId === row.id)) throw artifactError('queued prompt delivery is not proven')
      consumed.add(event.uuid)
      queuedIds.push(event.uuid)
      counts.queued++
    } else pending.push(event)
  }
  if (queuedIds.length && !orderedConversation(queuedIds, [...queues.keys()])) throw artifactError('queued prompt order disagrees')
  if (remainder.length && !conversationMatch(remainder, row.conversation)) throw artifactError('remaining main history does not match')
  let files = inputs.files
  if (pending.length) {
    const hinted = new Set(pending.flatMap(event => event.agentId === undefined ? [] : [event.agentId]))
    if (pending.every(event => event.agentId !== undefined)) files = files.filter(file => hinted.has(file.agent))
    const times = pending.map(event => milliseconds(event.timestamp)).filter(time => time >= 0)
    const earliest = times.reduce((a, b) => Math.min(a, b), Infinity), latest = times.reduce((a, b) => Math.max(a, b), -Infinity)
    for (const file of files) {
      const { timestamp } = await artifactIndex(file.file, 'header', budget)
      file.priority = hinted.has(file.agent) ? 0 : !times.length || timestamp < 0 || file.modified < timestamp ? 1 : timestamp <= latest && file.modified >= earliest ? 0 : 2
    }
    const found = new Map(), owners = new Map()
    for (const file of files.toSorted((a, b) => a.priority - b.priority || a.file.localeCompare(b.file))) {
      const localEvents = (await artifactIndex(file.file, 'agent', budget)).events
      const needed = pending.filter(event => event.agentId === undefined || event.agentId === file.agent)
      const ids = new Set(needed.map(event => event.uuid))
      const selected = localEvents.filter(event => ids.has(event.uuid))
      const byId = Map.groupBy(selected, event => event.uuid)
      for (const event of selected) {
        if (event.sessionId !== row.id || event.agentId !== file.agent || event.isSidechain !== true || main.has(event.uuid) || queues.has(event.uuid) || owners.has(event.uuid) && owners.get(event.uuid) !== file.agent) throw artifactError('subagent ownership or stream assignment disagrees')
        owners.set(event.uuid, file.agent)
      }
      for (const copies of byId.values()) if (copies.some(event => !eventAgrees(copies[0], event))) throw artifactError('subagent payload, order or multiplicity disagrees')
      const stream = needed.filter(event => byId.has(event.uuid))
      let at = 0
      for (const event of stream) {
        if (event.isSidechain === false) throw artifactError('remote sidechain identity disagrees')
        while (at < selected.length && !eventAgrees(selected[at], event)) at++
        if (at === selected.length) throw artifactError('subagent payload, order or multiplicity disagrees')
        at++
      }
      for (const event of stream) found.set(event, file.agent)
      if (found.size === pending.length) { counts.subagent = pending.length; break }
    }
  }
  for (const [file, signature] of inputs.fingerprints) {
    const current = await lstat(file, { bigint: true }).catch(error => { if (error.code === 'ENOENT') return null; throw error })
    if ((current ? statIdentity(current) : null) !== signature || current && await realpath(file) !== file) throw artifactError('session artifacts changed during coverage analysis')
  }
  if (await mappedPath(row.transcript) !== inputs.transcript) throw artifactError('session root mapping changed during coverage analysis')
  if (counts.subagent !== pending.length) return null
  return { matchMode: 'artifacts', artifactCounts: counts, artifactSignature: sha(stable(events)) }
}

async function sameTranscriptBytes(transcript, before, current, contentSha) {
  if (!before || !current || !contentSha) return false
  const [dev, ino, size] = before.split(':')
  if (!current.startsWith(`${dev}:${ino}:${size}:`)) return false
  const plan = { transcript, canonical: await mappedPath(transcript), dev, ino }
  const state = await bridgeFile(plan, false, handle => bridgeRead(plan, handle, false))
  return state.fingerprint === current && state.sha === contentSha
}

async function priorHistory(cache, key, transcript) {
  cache.used.histories.add(key)
  const item = cache.data.histories[key]
  const dependencies = item?.value?.dependencies
  const encoded = item?.value?.result
  if (Array.isArray(dependencies) && encoded && Array.isArray(encoded.events) && Array.isArray(encoded.bridgeOwners) && typeof encoded.contentSha === 'string') {
    try {
      const current = await Promise.all(dependencies.map(async ([file]) => [file, await fingerprint(file, cache)]))
      const signature = sha(stable(current))
      if (signature !== item.signature) {
        const changed = dependencies.filter(([, prior], i) => prior !== current[i][1])
        if (changed.length !== 1 || changed[0][0] !== transcript || sha(stable(dependencies)) !== item.signature ||
            !await sameTranscriptBytes(transcript, changed[0][1], cache.fingerprints.get(transcript), encoded.contentSha)) {
          cache.stats.historyMisses++
          return null
        }
        cacheStore(cache, 'histories', key, signature, { dependencies: current, result: encoded })
      }
      const events = new Map(encoded.events)
      cache.stats.historyHits++
      return { ...encoded, bridgeOwners: uniqueBridgeOwners(encoded.bridgeOwners), events, roots: new Set(events.keys()) }
    } catch {}
  }
  cache.stats.historyMisses++
  return null
}

async function history(id, transcript, ctx, cwd = '') {
  const cacheKey = ctx.cache ? sha(stable({ version: CACHE_VERSION, semanticVersion: SEMANTIC_VERSION, id, transcript, cwd })) : null
  if (ctx.cache) {
    const prior = await priorHistory(ctx.cache, cacheKey, transcript)
    if (prior) return prior
  }
  await fingerprint(transcript, ctx.cache)
  const data = await load(transcript, ctx.scans)
  const lineage = await origins(id, ctx, cwd)
  const dependencyRows = ctx.cache
    ? await Promise.all([...lineage.dependencies].sort().map(async (file) => [file, await fingerprint(file, ctx.cache)]))
    : []
  const normalized = normalize(data.entries)
  const origin = lineage.origin
  const events = new Map(), seen = new Set()
  let conflicts = normalized.conflicts
  for (const e of normalized.entries.filter(message)) {
    const root = origin.get(e.uuid) ?? e.uuid
    const shape = lineageEvent(e)
    const prior = events.get(root)
    if (!prior || eventIncluded(prior, shape)) events.set(root, shape)
    else if (!eventIncluded(shape, prior) && !seen.has(e.uuid)) conflicts++
    seen.add(e.uuid)
  }
  const roots = new Set(events.keys())
  const state = sha(stable(sessionState(data.entries, id, origin)))
  const comparable = data.invalid === 0 && conflicts === 0 && roots.size > 0
  const bridges = data.entries.filter((entry) => entry.type === 'bridge-session')
  const bridgeIds = [...new Set(bridges.map((entry) => entry.bridgeSessionId ?? entry.bridge_session_id).filter((value) => typeof value === 'string'))]
  const bridgeOwners = uniqueBridgeOwners(bridges.map(entry => ({ id: remoteId(entry.bridgeSessionId ?? entry.bridge_session_id), sessionId: entry.sessionId ?? null, account: entry.ownerAccountUuid ?? null, org: entry.ownerOrganizationUuid ?? null })))
  const result = { roots, events, conversation: conversation(normalized.entries, id), ...scanLineage(ctx, transcript), state, bridge: bridges.length > 0, bridgeIds, bridgeOwners, invalid: data.invalid, conflicts, comparable, snapshot: semantic(data.entries, id, data.invalid), contentSha: data.sha }
  if (ctx.cache) {
    const encoded = { ...result, roots: undefined, events: [...events] }
    cacheStore(ctx.cache, 'histories', cacheKey, sha(stable(dependencyRows)), { dependencies: dependencyRows, result: encoded })
  }
  return result
}

const sameEvents = (a, b) => {
  for (const [id, event] of a.events) if (!eventIncluded(event, b.events.get(id))) return false
  return true
}
const historyIncluded = (a, b) => !a.sole && !b.sole && a.comparable && b.comparable && a.roots.isSubsetOf(b.roots) && a.state === b.state && sameEvents(a, b)
const carries = (a, b) => Boolean(a.sidecar && b.sidecar && a.sidecar.set.isSubsetOf(b.sidecar.set))
const desktopRecordOf = (row) => row.session?.record ?? row.record ?? {}
const canShareRecord = (a, b, requiredParents) => {
  const first = desktopRecordOf(a), second = desktopRecordOf(b)
  if (a.taskFamily || b.taskFamily) return a.taskFamily === b.taskFamily && first.sessionId === second.sessionId && sameAccount(a.account, b.account)
  if (first.sessionId !== second.sessionId && (requiredParents?.has(first.sessionId) || requiredParents?.has(second.sessionId))) return false
  return a.transcript === b.transcript || !(first.forkedFromSessionId || second.forkedFromSessionId)
}
const included = (a, b) => canShareRecord(a, b) && historyIncluded(a, b) && carries(a, b)
const progress = (report, stage, completed, total, extra = {}) => report(stage, `${completed}/${total}`, { live: true, completed, total, ...extra })
const desktopFileOf = (row) => typeof row === 'string' ? row : row.session?.file ?? row.file
const taskLinks = (record) => [record.sessionId, record.cliSessionId, record.scheduledTaskId ?? null, record.notifySessionId ?? null, record.forkedFromSessionId ?? null, record.cwd ?? null, record.originCwd ?? null]
const bridgeIdsOf = (row) => [row, ...(row.members ?? [])].flatMap((member) => {
  const record = desktopRecordOf(member)
  return [...(member.bridgeIds ?? []), ...(record.bridgeSessionIds ?? [])]
})
const remoteIdsOf = (row) => [...new Set(bridgeIdsOf(row).map(remoteId).filter(Boolean))]
const sourceCloudLinks = (sources) => sources.flatMap(source => (source.members ?? [source]).flatMap(member => {
  const bridgeIds = remoteIdsOf(member).filter(id => (member.bridgeOwners ?? []).every(owner => owner.id !== id ||
    sameAccount({ account: owner.account ?? member.account.account, org: owner.org ?? member.account.org }, member.account)))
  return bridgeIds.length ? [{ ...accountRef(member.account), targetId: source.cloudTargetId ?? source.id, bridgeIds }] : []
}))
const linkedCloudIds = (links, account) => [...new Set(links.filter(row => sameAccount(row, account)).flatMap(row => row.bridgeIds).map(remoteId).filter(Boolean))]
const retainedCloudChecks = (receipt, inv, current) => receipt.cloudChecks.flatMap(check => {
  if (inv.cloud?.checked && sameAccount(check, inv.cloud) || inv.deferredCloudSources?.some(source => sameAccount(check, source)) || localCloudPending(current.find(account => sameAccount(account, check)))) return [check]
  const sessionIds = linkedCloudIds(receipt.cloudLinks, check)
  return sessionIds.length ? [{ ...check, sessionIds }] : []
})
const validDesktopRecord = (row) => {
  const record = desktopRecordOf(row)
  const file = desktopFileOf(row)
  return LOCAL_RECORD.test(record.sessionId ?? '') && typeof file === 'string' && path.basename(file) === `${record.sessionId}.json`
}

const remoteBridge = session => session?.environment_kind === 'bridge' && Array.isArray(session.tags) &&
  session.tags.some(tag => REMOTE_TAGS.has(tag)) && REMOTE_OPEN.has(session.status)

async function cloudInventory(cloud, from, targets, move, cache, report, cutoff = null, liveSources = [], sessionIds = null, excludedIds = new Set(), options = {}) {
  if (!cloud) return { checked: false, matches: [], blocked: [], waiting: [], later: [], client: null }
  const account = from.find((candidate) => sameAccount(candidate, cloud))
  if (!account) return { checked: false, matches: [], blocked: [], waiting: [], later: [], client: cloud }
  const candidate = (kind, row, title) => {
    const remoteIds = new Set(remoteIdsOf(row))
    return { kind, id: row.id, title, conversation: row.conversation, remoteIds, row }
  }
  const candidates = [
    ...targets.map((target) => candidate('existing', target, target.session.title)),
    ...move.map((source) => candidate('move', source, source.title))
  ]
  const waitingCandidates = [...candidates, ...liveSources.map(row => candidate('source', row, row.title))]
  let listed
  try {
    listed = await cloud.list()
  } catch (error) {
    return {
      checked: true,
      matches: [],
      blocked: [{ id: null, title: 'Remote Control', account, error: `cloud check failed: ${error.message}`, code: memoryErrorCode(error) }],
      later: [],
      client: cloud,
      account: cloud.account,
      org: cloud.org,
      source: account,
      serial: Boolean(options.serial),
      isolatedId: options.budgetRetry ? null : undefined,
      memory: selectedMemory({ ...options, cloud })
    }
  }
  const blocked = []
  const waiting = []
  const later = []
  const cutoffTime = cutoff ? milliseconds(cutoff) : null
  if (cutoff && cutoffTime < 0) throw new Error('pending move creation time is invalid')
  const deferredOrder = id => {
    const value = cache.data.remote[id]?.value?.artifactDeferred
    return Number.isSafeInteger(value) && value > 0 ? value : Infinity
  }
  const priority = new Map((options.budgetRetry ?? []).map((id, index) => [id, index]))
  const retryOrder = id => priority.get(remoteId(id)) ?? Infinity
  const eligibleSessions = listed.filter((session) =>
    !excludedIds.has(remoteId(session?.id)) &&
    (!sessionIds || sessionIds.has(remoteId(session?.id))) &&
    remoteBridge(session)
  ).filter((session) => {
    if (cutoffTime === null) return true
    const createdAt = milliseconds(session.created_at)
    if (createdAt > cutoffTime) {
      later.push({ id: session.id ?? null, title: session.title ?? 'Remote Control', createdAt: session.created_at })
      return false
    }
    if (createdAt >= 0) return true
    blocked.push({ id: session.id ?? null, title: session.title ?? 'Remote Control', account, error: 'Remote Control creation time is missing, check refused to widen the original move' })
    return false
  }).sort((a, b) => retryOrder(a.id) - retryOrder(b.id) || deferredOrder(a.id) - deferredOrder(b.id))
  const sessions = options.budgetRetry ? eligibleSessions.slice(0, 1) : eligibleSessions
  if (options.budgetRetry) for (const session of eligibleSessions.slice(1)) waiting.push({ id: session.id, title: session.title || 'Untitled session', localId: null, code: 'CLOUD_MEMORY_DEFERRED' })
  const matches = []
  const artifacts = artifactBudget(options.artifactLimit)
  let completed = 0
  let deferralSequence = sessions.reduce((maximum, session) => Math.max(maximum, Number.isFinite(deferredOrder(session.id)) ? deferredOrder(session.id) : 0), 0)
  let artifactTurn = Promise.resolve()
  if (sessions.length) progress(report, 'cloud scan', completed, sessions.length)
  const analyze = async (session) => {
    const preceding = artifactTurn
    let release
    const done = new Promise(resolve => { release = resolve })
    artifactTurn = preceding.then(() => done)
    try {
      const sessionId = wireRemoteId(session.id)
      const named = candidates.filter((candidate) => candidate.title === session.title)
      const linked = candidates.filter((candidate) => candidate.remoteIds.has(sessionId))
      const detail = await cloud.session(session.id)
      if (REMOTE_OPEN.has(detail?.status) && remoteOpen(detail)) {
        const local = waitingCandidates.filter(row => row.remoteIds.has(sessionId))
        const same = new Set(local.map(row => row.id)).size === 1 ? local[0] : null
        return { waiting: { id: session.id, title: session.title || 'Untitled session', localId: same?.id ?? null, recordId: same ? desktopRecordOf(same.row).sessionId : null } }
      }
      if (linked.length > 1) return { blocked: { id: session.id, title: session.title, account, error: 'multiple local targets carry the Remote Control id' } }
      assertRemoteIdle(detail)
      const signature = sha(stable({ id: session.id, updatedAt: session.updated_at, lastEventAt: detail.last_event_at, status: detail.status }))
      let remote = cacheLookup(cache, 'remote', session.id, signature)
      let remoteConversation = remote?.conversation
      const refresh = async () => {
        const { rows } = await stableRemoteRows(cloud, session.id)
        const current = conversationFromRows(rows)
        if (remoteConversation && sha(stable(current)) !== sha(stable(remoteConversation))) throw new Error('Remote Control history changed since cached analysis')
        remoteConversation = current
        remote = { conversation: current, events: remoteEvents(rows) }
        cacheStore(cache, 'remote', session.id, signature, remote)
      }
      if (!remoteConversation) await refresh()
      const findCovered = (items) => items.flatMap((candidate) => {
        const matchMode = conversationMatch(remoteConversation, candidate.conversation)
        if (matchMode) return [{ ...candidate, matchMode }]
        const retained = candidate.row.retainedHistories?.find(history => history.bindings.some(owner => owner.id === sessionId && sameAccount(owner, account)) && conversationMatch(remoteConversation, history.conversation))
        return retained ? [{ ...candidate, matchMode: conversationMatch(remoteConversation, retained.conversation), retained }] : []
      })
      const eligible = remoteConversation.length >= 4 ? candidates : [...new Set([...named, ...linked])]
      const covered = findCovered(eligible)
      const linkedCovered = covered.filter(candidate => candidate.remoteIds.has(sessionId))
      const verified = linkedCovered.length === 1 ? linkedCovered : covered
      if (verified.length > 1) return { blocked: { id: session.id, title: session.title, account, error: 'multiple verified local target histories' } }
      if (verified.length === 1) return { match: { session, target: verified[0], conversationSha: sha(stable(remoteConversation)), account } }
      const anchors = linked.length ? linked : named
      const base = anchors.length === 1 ? anchors[0] : null
      const record = base && desktopRecordOf(base.row)
      const anchored = base && (linked.length || conversationAnchored(remoteConversation, base.conversation, 8))
      const artifactLinked = base && linked.length && (base.row.artifactBridgeIds ?? remoteIdsOf({ ...base.row, members: [] })).includes(sessionId)
      if (artifactLinked || anchored && (base.row.taskOwned || record.scheduledTaskId || record.notifySessionId)) {
        const selected = base
        let retrySignature, fullBudget = false, checked = false, deferredAt
        try {
          if (linked.length && !artifactLinked) throw artifactError('the retained parent history cannot be verified')
          if (!Array.isArray(remote.events)) await refresh()
          await preceding
          fullBudget = artifacts.used === 0
          deferredAt = deferredOrder(session.id)
          const inputs = await artifactInputs(selected.row)
          retrySignature = sha(stable({ engine: artifactEngine(), limit: artifacts.limit, remote: signature, id: selected.id, record: selected.row.recordSemantic, files: inputs.fingerprints }))
          const previous = remote?.artifactFailure
          if (options.automatic && previous?.signature === retrySignature) throw artifactError('unchanged inputs still exceed the supplemental read limits', previous.code)
          delete remote.artifactFailure
          delete remote.artifactDeferred
          checked = true
          const proof = await supplementalCoverage(remote.events, selected.row, artifacts, inputs)
          if (proof) return { match: { session, target: { ...selected, ...proof }, conversationSha: sha(stable(remoteConversation)), account } }
        } catch (error) {
          if (checked && retrySignature) {
            if (error.code === 'CLOUD_ARTIFACT_LINE_LIMIT' || error.code === 'CLOUD_ARTIFACT_BUDGET' && fullBudget) remote.artifactFailure = { signature: retrySignature, code: error.code }
            else if (error.code === 'CLOUD_ARTIFACT_BUDGET') remote.artifactDeferred = Number.isFinite(deferredAt) ? deferredAt : ++deferralSequence
          }
          const typed = typeof error.code === 'string' && error.code.startsWith('CLOUD_ARTIFACT_')
          return { blocked: { id: session.id, title: session.title, account, code: typed ? error.code : 'CLOUD_ARTIFACT_UNCERTAIN', error: typed ? error.message : 'Supplemental cloud coverage is uncertain: local artifacts could not be verified' } }
        } finally { if (checked) cacheStore(cache, 'remote', session.id, signature, remote); release() }
      }
      return { blocked: { id: session.id, title: session.title, account, code: 'CLOUD_UNPROVEN', error: `not proven to be on this Mac, kept in ${account.label}` } }
    } catch (error) {
      return { blocked: { id: session.id, title: session.title, account, code: memoryErrorCode(error), error: `Remote Control history unreadable: ${error.message}` } }
    } finally {
      release()
      progress(report, 'cloud scan', ++completed, sessions.length)
    }
  }
  for (let at = 0; at < sessions.length;) {
    const batch = await Promise.all(sessions.slice(at, at + (options.serial ? 1 : selectedMemory({ ...options, cloud }).parallel())).map(analyze))
    at += batch.length
    for (const result of batch) {
      if (result.match) matches.push(result.match)
      else if (result.waiting) waiting.push(result.waiting)
      else blocked.push(result.blocked)
    }
  }
  return { checked: true, matches, blocked, waiting, later, client: cloud, account: cloud.account, org: cloud.org, source: account, artifacts, serial: Boolean(options.serial),
    isolatedId: options.budgetRetry ? remoteId(sessions[0]?.id) : undefined, memory: selectedMemory({ ...options, cloud }) }
}

const rehomeReason = (source, to, targetIds, targetNames) => {
  if (source.taskFamily?.error || source.account.taskError || to.taskError) return source.taskFamily?.error ?? source.account.taskError ?? to.taskError
  if (new Set(source.members?.map((member) => member.transcript)).size > 1) return 'multiple compatible source versions require merging'
  if (sameAccount(source.account, to)) return 'source and destination are the same'
  if (!source.sole && source.invalid) return `${source.invalid} unparseable lines`
  if (!source.sole && source.conflicts) return `${source.conflicts} conflicting duplicate uuids`
  if (!source.sole && !source.comparable) return 'history cannot be compared safely'
  if (!source.taskFamily && !source.coldRun && source.record.scheduledTaskId) return 'scheduled task owns the Desktop record'
  if (!source.taskFamily && source.record.notifySessionId) return 'notification route owns the Desktop record'
  if (!source.taskFamily && source.taskOwned) return 'scheduled task registry owns the Desktop record'
  if (targetIds.has(source.id)) return 'target session id collision'
  if (targetNames.has(path.basename(source.file))) return 'target Desktop filename collision'
  if ((source.members ?? [source]).some((member) => member.worker)) return WORKER_OWNS
  if (source.schedulerBusy) return SCHEDULER_OWNS
  return null
}

function localPlan(pending, to) {
  const targetIds = new Set(to.sessions.map((session) => session.id).filter(Boolean))
  const targetNames = new Set([...to.sessions.map((session) => path.basename(session.file)), ...to.unreadable.map((file) => path.basename(file))])
  const reasons = new Map(pending.map((source) => [source, rehomeReason(source, to, targetIds, targetNames)]))
  for (const family of new Set(pending.map(row => row.taskFamily).filter(Boolean))) {
    const members = pending.filter(row => row.taskFamily === family)
    const hardReason = row => reasons.get(row) && ![WORKER_OWNS, SCHEDULER_OWNS].includes(reasons.get(row))
    const blocker = members.find(hardReason) ?? members.find(row => reasons.get(row))
    if (blocker) for (const row of members) if (!hardReason(row)) {
      const reason = reasons.get(blocker)
      reasons.set(row, hardReason(blocker) ? `${TASK_FAMILY_BLOCKED} ${blocker.title || blocker.record.sessionId}: ${reason}` : reason)
    }
  }
  const availableParents = new Set(to.sessions.map((session) => session.record.sessionId).filter(Boolean))
  let added = true
  while (added) {
    added = false
    for (const source of pending) {
      if (reasons.get(source) || availableParents.has(source.record.sessionId)) continue
      if (!source.record.forkedFromSessionId || availableParents.has(source.record.forkedFromSessionId)) {
        availableParents.add(source.record.sessionId)
        added = true
      }
    }
  }
  for (const source of pending) if (source.taskFamily && !availableParents.has(source.record.sessionId)) {
    for (const row of pending.filter(row => row.taskFamily === source.taskFamily)) if (!reasons.get(row)) reasons.set(row, PARENT_MISSING)
  }
  const blocked = []
  const move = []
  for (const source of pending) {
    const reason = reasons.get(source) || (!availableParents.has(source.record.sessionId) ? PARENT_MISSING : null)
    if (reason) blocked.push({ ...source, error: reason })
    else {
      source.strategy = 'rehome'
      move.push(source)
    }
  }
  const ordered = []
  const pendingMove = [...move]
  const landedRecords = new Set(to.sessions.map((session) => session.record.sessionId).filter(Boolean))
  while (pendingMove.length) {
    const at = pendingMove.findIndex((source) => !source.record.forkedFromSessionId || landedRecords.has(source.record.forkedFromSessionId))
    if (at < 0) throw new Error('parent ordering invariant failed')
    const next = pendingMove.splice(at, 1)[0]
    ordered.push(next)
    landedRecords.add(next.record.sessionId)
  }
  move.splice(0, move.length, ...ordered)
  return { move, blocked }
}

async function retainedHistories(target, ctx, options, owners, enabled) {
  target.artifactBridgeIds = [...new Set([...remoteIdsOf(target), ...(options.cloudBridgeIds?.get(target.id) ?? []).map(remoteId).filter(Boolean)])]
  if (!enabled) return
  const priorIds = [...new Set(priorSessions(desktopRecordOf(target)).filter(id => typeof id === 'string' && UUID.test(id) && id !== target.id))]
  const remembered = [target.id, ...priorIds].flatMap(id => options.cloudBridgeIds?.get(id) ?? [])
  if (remembered.length) target.bridgeIds = [...new Set([...(target.bridgeIds ?? []), ...remembered.map(remoteId).filter(Boolean)])]
  for (const id of priorIds) {
    const transcript = path.join(path.dirname(target.transcript), `${id}.jsonl`)
    if (!ctx.index.get(id)?.includes(transcript)) continue
    try {
      const canonicalTranscript = await mappedPath(transcript)
      const before = await artifactStat(canonicalTranscript)
      const detail = await history(id, transcript, ctx, desktopRecordOf(target).cwd)
      if (!detail.comparable) continue
      const native = [...Map.groupBy(detail.bridgeOwners, owner => owner.id).values()].flatMap(copies => {
        const owner = copies[0]
        return copies.length === 1 && owner.id && owner.sessionId === id && owners.some(source => sameAccount(owner, source)) ? [owner] : []
      })
      const bindings = [...native, ...(options.cloudBridgeIds?.get(id) ?? []).map(remoteId).filter(Boolean).map(id => ({ id, account: options.cloud?.account, org: options.cloud?.org }))]
      const bridgeIds = [...new Set(bindings.map(owner => owner.id))]
      if (!bridgeIds.length || (await artifactStat(canonicalTranscript)).signature !== before.signature || sha(await readRegular(canonicalTranscript, before.signature)) !== detail.contentSha || await mappedPath(transcript) !== canonicalTranscript) continue
      target.bridgeIds = [...new Set([...(target.bridgeIds ?? []), ...bridgeIds])]
      ;(target.retainedHistories ??= []).push({ transcript, canonicalTranscript, fingerprint: before.signature, contentSha: detail.contentSha, conversation: detail.conversation, bindings })
    } catch {}
  }
}

export async function inventory(from, to, paths, report = () => {}, options = {}) {
  const check = () => { options.check?.(); selectedMemory(options).check() }
  check()
  const requestedAt = options.requestedAt ?? new Date().toISOString()
  const cloudRequested = options.cloudRequested === true || Boolean(options.cloud)
  const workTotal = from.reduce((sum, account) => sum + account.sessions.length, 0) + to.sessions.length
  let completed = 0
  progress(report, 'scan', completed, workTotal)
  const cache = await openAnalysisCache(paths, options.writeCache === true)
  const ctx = { index: await index(paths.pool), scans: new Map(), workers: workers(options.processes), cache }
  check()
  const soleRecord = s => s.shared === false && !s.record.forkedFromSessionId && !priorSessions(s.record).some(id => id !== s.id && ctx.index.has(id))
  const analyzed = new Map()
  const missing = []
  const unreadable = []
  const rejected = []
  const found = []
  let total = 0
  for (const account of from) {
    total += account.unreadable?.length ?? 0
    unreadable.push(...(account.unreadable ?? []).map((file) => ({ file, account })))
    for (const s of account.sessions) {
      check()
      total++
      try {
        if (!s.id) { missing.push(s); continue }
        const transcript = locate(ctx.index, s.id, s.cwd)
        if (!transcript) { missing.push(s); continue }
        try {
          let detail = analyzed.get(transcript)
          if (!detail) {
            const historyDetail = await history(s.id, transcript, ctx, s.cwd).catch(error => { if (!soleRecord(s)) throw error })
            detail = { ...historyDetail ?? { roots: new Set(), events: new Map(), conversation: [], ...scanLineage(ctx, transcript) }, transcriptFingerprint: await fingerprint(transcript, cache), sidecar: await sidecars(transcript, s.id, cache) }
            analyzed.set(transcript, detail)
          }
          if (detail.contentSha && !detail.roots.size && !detail.invalid) { missing.push(s); continue }
          const source = { ...s, account, transcript, ...detail, taskOwned: account.taskSessions.has(s.record.sessionId), worker: ownsWorker(ctx.workers, s.id, s.record.sessionId), recordSha: sha(await readFile(s.file)), recordSemantic: recordSemantic(s.record) }
          if (validDesktopRecord(source)) {
            await retainedHistories(source, ctx, options, [account], cloudRequested)
            found.push(source)
          } else rejected.push({ ...s, account, error: 'Desktop record identity is invalid' })
        } catch (error) {
          rejected.push({ ...s, account, error: error.message })
        }
      } finally {
        progress(report, 'scan', ++completed, workTotal)
        check()
      }
    }
  }
  unreadable.push(...(to.unreadable ?? []).map((file) => ({ file, account: to, target: true })))
  const families = taskFamilies(from, to, found)
  for (const family of families) {
    const busy = await schedulerBusy(paths, [family.from, family.to], ctx.workers.rows)
    for (const row of found.filter(row => row.taskFamily === family)) row.schedulerBusy = busy
  }
  const targets = []
  for (const s of to.sessions) {
    check()
    try {
      if (!s.id) continue
      const transcript = locate(ctx.index, s.id, s.cwd)
      try {
        const detail = transcript ? await history(s.id, transcript, ctx, s.cwd) : null
        if (detail?.roots.size) {
          const target = { record: s.record.sessionId, id: s.id, ...detail, session: s, account: to, taskOwned: to.taskSessions.has(s.record.sessionId), worker: ownsWorker(ctx.workers, s.id, s.record.sessionId), transcript, transcriptFingerprint: await fingerprint(transcript, cache), sidecar: await sidecars(transcript, s.id, cache), recordSha: sha(await readFile(s.file)), recordSemantic: recordSemantic(s.record) }
          if (validDesktopRecord(target)) {
            await retainedHistories(target, ctx, options, options.cloud ? [options.cloud] : from, cloudRequested)
            targets.push(target)
          } else rejected.push({ id: s.id, title: s.title, account: to, target: true, error: 'Desktop record identity is invalid' })
        }
      } catch (error) {
        rejected.push({ id: s.id, title: s.title, account: to, target: true, error: error.message })
      }
    } finally {
      progress(report, 'scan', ++completed, workTotal)
      check()
    }
  }
  const forked = new Set([...found, ...targets].flatMap(row => row.lineage ?? []))
  for (const source of found) source.sole = soleRecord(source) && !source.lineage?.length && !forked.has(source.id)
  const requiredParents = new Set(found.map(row => row.record.forkedFromSessionId).filter(Boolean))
  const ranked = found.toSorted((a, b) => b.roots.size - a.roots.size || b.activeAt - a.activeAt || a.forks - b.forks || a.createdAt - b.createdAt)
  const reps = []
  for (const source of ranked) {
    const at = reps.findIndex((candidate) => {
      if (!historyIncluded(source, candidate) && !historyIncluded(candidate, source)) return false
      return candidate.members.every((member) => canShareRecord(member, source, requiredParents) && sidecarsAgree(member.sidecar, source.sidecar))
    })
    if (at >= 0) {
      const prior = reps[at]
      const members = [...prior.members, source]
      const fullest = historyIncluded(prior, source) && !historyIncluded(source, prior) ? source : prior
      reps[at] = { ...fullest, members }
    } else {
      reps.push({ ...source, members: [source] })
    }
  }
  const covering = (s) => targets.find((target) => target.record && s.members.every((member) => included(member, target) && (!requiredParents.has(member.record.sessionId) || target.record === member.record.sessionId))) ?? null
  const there = []
  const pending = []
  for (const s of reps) {
    const covered = covering(s)
    if (covered && !s.invalid) {
      s.cloudTargetId = covered.id
      there.push(s)
    } else pending.push(s)
  }
  const { move, blocked } = localPlan(pending, to)
  const rootOwner = new Map(), divergent = new Set()
  for (const row of reps) for (const root of row.roots) {
    const prior = rootOwner.get(root)
    if (prior) { divergent.add(prior); divergent.add(row) }
    else rootOwner.set(root, row)
  }
  const apart = divergent.size
  const cloudCutoff = options.cloudCutoff ?? (cloudRequested ? requestedAt : null)
  const brokenTasks = [...from, to].find(account => account.taskError)
  if (options.cloud && brokenTasks) throw new Error(brokenTasks.taskError)
  const cloudPlan = await cloudInventory(options.cloud, from, targets, options.cloudTargetOnly ? [] : move, cache, report, cloudCutoff, found, options.cloudSessionIds, options.cloudExcludedIds, options)
  const retiring = new Set([...move, ...there].flatMap((row) => (row.members ?? [row]).map((member) => member.file)))
  const links = sourceCloudLinks([...move, ...there])
  const cloudCheckAccounts = from.flatMap(account => {
    if (cloudPlan.checked && sameAccount(account, cloudPlan) || localCloudPending(account, retiring)) return [accountRef(account)]
    const sessionIds = linkedCloudIds(links, account)
    return sessionIds.length ? [{ ...accountRef(account), sessionIds }] : []
  })
  try {
    check()
    await saveAnalysisCache(cache)
    check()
  } catch (error) {
    if (error.code === 'CLOUD_MEMORY_BUDGET' && cloudPlan.isolatedId && (cloudPlan.matches.some(match => remoteId(match.session.id) === cloudPlan.isolatedId) ||
      cloudPlan.blocked.some(row => row.code === 'CLOUD_MEMORY_BUDGET' && remoteId(row.id) === cloudPlan.isolatedId))) {
      error.budgetWork = { id: cloudPlan.isolatedId, waiting: cloudPlan.waiting }
    }
    throw error
  }
  return {
    total,
    missing,
    unreadable,
    rejected,
    blocked,
    twice: found.length - reps.length,
    apart,
    there,
    move,
    targets,
    sources: found,
    from: from.map((a) => a.label),
    fromAccounts: from.map(accountRef),
    cloudCheckAccounts,
    pendingCloud: cloudRequested ? cloudCheckAccounts.length - (cloudPlan.checked && !cloudPlan.blocked.length && !cloudPlan.waiting?.length ? 1 : 0) : 0,
    toAccount: accountRef(to),
    requestedAt,
    cloudRequested,
    cloudError: options.cloudError ?? null,
    cacheStats: cache.stats,
    cloud: cloudPlan,
    inspect: options.inspect ?? (() => options.processes ?? processTable(paths.claudeApp))
  }
}

const bridgeClear = sessionId => ({ type: 'bridge-session', sessionId, bridgeSessionId: '', lastSequenceNum: 0 })
const bridgeError = text => Object.assign(new Error(`Local bridge metadata: ${text}`), { code: 'BRIDGE_RECOVERY' })
const bridgeEntry = (entry, sessionId) => Boolean(entry && typeof entry === 'object' && !Array.isArray(entry) &&
  entry.type === 'bridge-session' && entry.sessionId === sessionId && typeof (entry.bridgeSessionId ?? entry.bridge_session_id) === 'string')

function bridgePlans(row, aliases = []) {
  if (row.bridgeAppend == null && row.bridgeUndo == null) return []
  const id = row.targetId ?? row.id, plans = [row.bridgeAppend, ...(row.bridgeUndo == null ? [] : [row.bridgeUndo])]
  for (const [index, plan] of plans.entries()) {
    const invalid = () => { throw bridgeError('invalid bridge recovery receipt') }
    if (!UUID.test(id ?? '') || !plan || typeof plan !== 'object' || Array.isArray(plan) || plan.sessionId !== id ||
        !bridgeEntry(plan.original, id) || !(plan.original.bridgeSessionId ?? plan.original.bridge_session_id)) invalid()
    const recordId = row.targetRecordId ?? row.recordSnapshot?.sessionId ?? row.recordId ?? (row.made?.[0] ? path.basename(row.made[0], '.json') : null)
    if (!Array.isArray(plan.recordIds) || !plan.recordIds.length || plan.recordIds.some(id => typeof id !== 'string' || !LOCAL_RECORD.test(id)) ||
        new Set(plan.recordIds).size !== plan.recordIds.length || [recordId, ...aliases].some(id => id && !plan.recordIds.includes(id))) invalid()
    if (['transcript', 'canonical'].some(key => typeof plan[key] !== 'string' || !path.isAbsolute(plan[key]) || path.basename(plan[key]) !== `${id}.jsonl`) ||
        ['dev', 'ino'].some(key => typeof plan[key] !== 'string' || !/^\d+$/.test(plan[key])) ||
        !Number.isSafeInteger(plan.length) || plan.length < 0 ||
        ['sha', 'afterSha'].some(key => typeof plan[key] !== 'string' || !/^[a-f0-9]{64}$/.test(plan[key]))) invalid()
    const signature = typeof plan.fingerprint === 'string' ? plan.fingerprint.split(':') : []
    if (signature.length !== 5 || signature.slice(0, 3).join(':') !== `${plan.dev}:${plan.ino}:${plan.length}` || signature.slice(3).some(value => !/^-?\d+$/.test(value))) invalid()
    const bytes = jsonText(index ? plans[0].original : bridgeClear(id), 0)
    if (plan.bytes !== bytes && plan.bytes !== `\n${bytes}` || !Number.isSafeInteger(plan.length + Buffer.byteLength(plan.bytes))) invalid()
    if ((row.targetTranscript ?? row.transcript ?? plan.transcript) !== plan.transcript || index &&
        (['transcript', 'canonical', 'dev', 'ino'].some(key => plan[key] !== plans[0][key]) || stable(plan.recordIds) !== stable(plans[0].recordIds) ||
         stable(plan.original) !== stable(plans[0].original) || plan.length < plans[0].length + Buffer.byteLength(plans[0].bytes))) invalid()
    if (plan.continuation != null) {
      const continuation = plan.continuation, offset = continuation.length - plan.length
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= Buffer.byteLength(plan.bytes) ||
          typeof continuation.sha !== 'string' || !/^[a-f0-9]{64}$/.test(continuation.sha) ||
          continuation.bytes !== Buffer.from(plan.bytes).subarray(offset).toString('base64') ||
          typeof continuation.fingerprint !== 'string' || !new RegExp(`^${plan.dev}:${plan.ino}:${continuation.length}:-?\\d+:-?\\d+$`).test(continuation.fingerprint)) invalid()
    }
  }
  return plans
}

async function bridgeFile(plan, writable, work) {
  if (await mappedPath(plan.transcript) !== plan.canonical || await realpath(plan.canonical) !== plan.canonical) throw bridgeError('transcript path changed')
  const before = await lstat(plan.canonical, { bigint: true })
  if (!before.isFile() || plan.dev !== String(before.dev) || plan.ino !== String(before.ino)) throw bridgeError('transcript identity changed')
  const handle = await open(plan.canonical, (writable ? constants.O_RDWR | constants.O_APPEND : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    await bridgeStable(plan, handle, statIdentity(before))
    return await work(handle)
  } finally { await handle.close() }
}

async function bridgeStable(plan, handle, signature, inspect = null) {
  if (inspect) {
    const live = workers(inspect())
    if ((plan.recordIds ?? [null]).some(recordId => ownsWorker(live, plan.sessionId, recordId))) throw bridgeError('running worker')
  }
  const current = await handle.stat({ bigint: true })
  const named = await lstat(plan.canonical, { bigint: true })
  if (!current.isFile() || !named.isFile() || statIdentity(current) !== signature || statIdentity(named) !== signature ||
      String(current.dev) !== plan.dev || String(current.ino) !== plan.ino ||
      await mappedPath(plan.transcript) !== plan.canonical || await realpath(plan.canonical) !== plan.canonical) throw bridgeError('transcript changed')
}

async function bridgeRead(plan, handle, parse = true, onRead) {
  const detail = await handle.stat({ bigint: true }), size = Number(detail.size), signature = statIdentity(detail)
  if (!Number.isSafeInteger(size)) throw bridgeError('transcript size is unsupported')
  const memory = operationMemory()
  const hash = createHash('sha256'), prefix = createHash('sha256'), tail = []
  const chunkSize = Math.min(size, 1024 * 1024)
  memory.check(chunkSize)
  const buffer = Buffer.alloc(chunkSize), limit = Buffer.byteLength(plan.bytes ?? '')
  let parts = [], length = 0, last = null, prefixLast = null, invalid = false, newline = false
  const records = transcriptRecords((entry, end) => {
    if (entry?.type === 'bridge-session' && entry.sessionId === plan.sessionId) {
      last = entry
      if (end <= plan.length) prefixLast = entry
    }
  }, () => { invalid = true }, bytes => memory.check(bytes * 4))
  const consume = end => {
    memory.check(length * 4)
    const text = Buffer.concat(parts, length).toString('utf8')
    parts = []; length = 0
    records.write(text, end)
  }
  for (let at = 0; at < size;) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - at), at)
    if (!bytesRead) throw bridgeError('transcript changed while reading')
    productive()
    memory.check(bytesRead)
    const chunk = buffer.subarray(0, bytesRead)
    hash.update(chunk)
    if (at < plan.length) prefix.update(chunk.subarray(0, Math.min(bytesRead, plan.length - at)))
    const startTail = Math.max(0, plan.length - at), endTail = Math.min(bytesRead, plan.length + limit - at)
    if (endTail > startTail) tail.push(Buffer.from(chunk.subarray(startTail, endTail)))
    if (parse) {
      let start = 0
      for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
        if (!parts.length) {
          memory.check((end - start) * 4)
          records.write(chunk.toString('utf8', start, end), at + end)
        } else {
          parts.push(chunk.subarray(start, end)); length += end - start
          consume(at + end)
        }
        start = end + 1
      }
      if (start < bytesRead) { parts.push(Buffer.from(chunk.subarray(start))); length += bytesRead - start }
    }
    newline = chunk.at(-1) === 10
    at += bytesRead
    if (onRead && at < size && at % (4 * 1024 * 1024) === 0) onRead(at)
  }
  if (length) consume(size)
  records.end()
  await bridgeStable(plan, handle, signature)
  return { length: size, fingerprint: signature, sha: hash.copy().digest('hex'), hash,
    prefixHash: prefix.copy(), intendedSha: prefix.copy().update(plan.bytes ?? '').digest('hex'), prefixSha: prefix.digest('hex'), prefixLast, tail: Buffer.concat(tail), last, invalid, newline }
}

function bridgePlan(base, state, entry) {
  if (!bridgeEntry(entry, base.sessionId)) throw bridgeError('invalid bridge metadata entry')
  const bytes = `${state.length && !state.newline ? '\n' : ''}${JSON.stringify(entry)}\n`
  return { ...without(base, ['continuation']), length: state.length, sha: state.sha, fingerprint: state.fingerprint, bytes,
    afterSha: state.hash.copy().update(bytes).digest('hex') }
}

async function bridgeSource(s, to, guard) {
  const canonical = await mappedPath(s.transcript), detail = await lstat(canonical, { bigint: true })
  const records = [s, ...guard.sources, ...guard.targets].filter(row => row.id === s.id).map(desktopRecordOf)
  const recordIds = [...new Set(records.map(record => record.sessionId))].sort()
  const base = { transcript: s.transcript, canonical, sessionId: s.id, recordIds, dev: String(detail.dev), ino: String(detail.ino) }
  return bridgeFile(base, false, async handle => {
    let parse = s.bridge !== false && s.contentSha !== s.bridgeAppend?.afterSha
    if (parse) {
      const clear = Buffer.from(`\n${jsonText(bridgeClear(s.id), 0)}`)
      const tail = Buffer.alloc(clear.length)
      const offset = Number(detail.size) - tail.length
      if (offset >= 0 && (await handle.read(tail, 0, tail.length, offset)).bytesRead === tail.length && tail.equals(clear)) parse = false
    }
    const state = await bridgeRead(base, handle, parse, guard.onRead)
    if (state.fingerprint !== s.transcriptFingerprint || s.contentSha && state.sha !== s.contentSha) throw new Error('source changed since inventory')
    const pointer = state.last?.bridgeSessionId ?? state.last?.bridge_session_id
    const destinationOwned = state.last?.ownerAccountUuid === to.account && state.last?.ownerOrganizationUuid === to.org
    const mirror = records.some(record => record.sshConfig || typeof record.sshRemoteTranscriptPath === 'string' && record.sshRemoteTranscriptPath !== '') ||
      [s.transcript, canonical].some(file => path.basename(path.dirname(file)) === `ssh-${s.id}`)
    const append = typeof pointer === 'string' && pointer && !state.invalid && !destinationOwned && !mirror
      ? { ...bridgePlan(base, state, bridgeClear(s.id)), original: state.last } : null
    if (append) bridgePlans({ id: s.id, recordId: s.record.sessionId, transcript: s.transcript, bridgeAppend: append })
    return { fingerprint: state.fingerprint, append }
  })
}

async function appendBridge(plan, inspect, recovering = false, save = null) {
  let attempted = false
  try {
    return await bridgeFile(plan, true, async handle => {
      const state = await bridgeRead(plan, handle, false), bytes = Buffer.from(plan.bytes), extra = state.length - plan.length
      if (recovering) {
        if (!bridgeWitness(plan, state)) throw bridgeError('append recovery witness changed')
        if (extra >= bytes.length) return state
        plan.continuation = { length: state.length, sha: state.sha, fingerprint: state.fingerprint, bytes: bytes.subarray(extra).toString('base64') }
        await save()
      }
      if (!recovering && (state.length !== plan.length || state.sha !== plan.sha || state.fingerprint !== plan.fingerprint)) throw bridgeError('source changed before append')
      await bridgeStable(plan, handle, state.fingerprint, inspect)
      attempted = true
      await handle.writeFile(recovering ? bytes.subarray(extra) : bytes)
      await handle.sync()
      const after = await bridgeRead(plan, handle, false)
      if (after.length !== plan.length + Buffer.byteLength(plan.bytes) || after.sha !== plan.afterSha || after.prefixSha !== plan.sha || !after.tail.equals(Buffer.from(plan.bytes))) throw bridgeError('unexpected content after append')
      await bridgeStable(plan, handle, after.fingerprint, inspect)
      return after
    })
  } catch (error) { error.bridgeUntouched = !attempted; throw error }
}

function bridgeWitness(plan, state) {
  const bytes = Buffer.from(plan.bytes), extra = state.length - plan.length
  if (state.prefixSha === plan.sha && (state.intendedSha !== plan.afterSha || plan.continuation &&
      state.prefixHash.copy().update(bytes.subarray(0, plan.continuation.length - plan.length)).digest('hex') !== plan.continuation.sha)) throw bridgeError('invalid bridge recovery receipt witness')
  return extra >= 0 && state.prefixSha === plan.sha && state.tail.equals(bytes.subarray(0, extra))
}

async function bridgeRecovery(row, optional = false, aliases = []) {
  const plans = bridgePlans(row, aliases), plan = plans[0]
  if (!plan) return null
  let state
  try { state = await bridgeFile(plan, false, handle => bridgeRead(plan, handle)) }
  catch (error) { if (optional && !row.bridgeUndo) return null; throw error }
  if (state.prefixSha === plan.sha && stable(state.prefixLast) !== stable(plan.original)) throw bridgeError('invalid original bridge witness')
  const witnessed = bridgeWitness(plan, state), extra = state.length - plan.length
  if (!witnessed) {
    if (optional && !row.bridgeUndo) return null
    throw bridgeError('transcript restoration witness changed')
  }
  if (row.bridgeUndo) {
    if (extra < Buffer.byteLength(plan.bytes)) throw bridgeError('transcript restoration witness changed')
    const restored = await bridgeFile(row.bridgeUndo, false, handle => bridgeRead(row.bridgeUndo, handle, false))
    if (!bridgeWitness(row.bridgeUndo, restored)) throw bridgeError('transcript restoration witness changed')
    return { plan, state, restoring: true }
  }
  if (!extra) return null
  if (extra >= Buffer.byteLength(plan.bytes) && (state.invalid || stable(state.last) !== stable(bridgeClear(plan.sessionId)))) {
    if (optional) return null
    throw bridgeError('transcript restoration witness changed')
  }
  return { plan, state, partial: extra < Buffer.byteLength(plan.bytes) }
}

async function restoreBridge(row, save, inspect, optional = false, allowLater = true) {
  const recovery = await bridgeRecovery(row, optional)
  if (!recovery) return
  const { plan, partial, restoring } = recovery
  if (restoring) return appendBridge(row.bridgeUndo, inspect, true, save)
  if (!allowLater && recovery.state.length > plan.length + Buffer.byteLength(plan.bytes)) throw bridgeError('newer transcript content prevents bridge restoration')
  if (partial) await appendBridge(plan, inspect, true, save)
  const ready = await bridgeRecovery(row, optional)
  if (!ready) return
  row.bridgeUndo = bridgePlan(plan, ready.state, plan.original)
  await save()
  await appendBridge(row.bridgeUndo, inspect)
}

async function bridgeProblems(rows, optional = false) {
  const problems = []
  const related = Map.groupBy(rows, row => row.targetId ?? row.id)
  for (const row of rows) {
    try {
      await bridgeRecovery(row, optional, related.get(row.targetId ?? row.id).map(row => row.targetRecordId ?? row.recordSnapshot?.sessionId))
    } catch (error) { problems.push(`${row.title} | ${error.message}`) }
  }
  return problems
}

async function bridgeIntact(row) {
  if (!row.bridgeAppend) return true
  const plan = row.bridgeAppend
  return bridgeFile(plan, false, async handle => {
    const state = await bridgeRead(plan, handle, false)
    return state.prefixSha === plan.sha && state.tail.equals(Buffer.from(plan.bytes))
  }).catch(() => false)
}

async function rehomeOne(s, to, journal, guard) {
  const { fingerprint: transcriptFingerprint, append } = await bridgeSource(s, to, guard)
  const sidecarRoot = path.join(path.dirname(s.transcript), s.id)
  const sidecarTree = await treeFingerprint(sidecarRoot)
  if (!s.sidecar.fingerprint || !sameTree(s.sidecar, sidecarTree)) throw new Error('source sidecars changed since inventory')
  const sourceSidecars = { ...s.sidecar, fingerprint: sidecarTree.fingerprint, canonicalRoot: sidecarTree.canonicalRoot }
  const sourceRecord = await readFile(s.file, 'utf8')
  const current = JSON.parse(sourceRecord)
  if (current.cliSessionId !== s.id || !validDesktopRecord({ file: s.file, record: current })) throw new Error('source Desktop record changed identity')
  if (recordSemantic(current) !== s.recordSemantic) throw new Error('source Desktop record changed since inventory')
  if (current.forkedFromSessionId !== s.record.forkedFromSessionId) throw new Error('source Desktop lineage changed since inventory')
  if (!s.taskFamily && (current.notifySessionId || current.scheduledTaskId && (!s.coldRun || coldBlocked(current, [s.account.taskFile, to.taskFile].map(file => ({ taskSessions: guard.taskSessions.get(file) })))))) throw new Error('source Desktop ownership changed since inventory')
  if (guard.taskSessions.get(s.account.taskFile).has(current.sessionId)) throw new Error('source scheduled task ownership changed since inventory')
  if ((guard.taskSessions.get(to.taskFile).registry?.scheduledTasks ?? []).some(task => task.notifySessionId === current.sessionId &&
    !s.taskFamily?.replaced?.some(row => stable(row.task) === stable(task)))) throw new Error('target scheduled task collision')
  if (ownsWorker(guard.workers, s.id, current.sessionId)) throw new Error('running worker')
  const title = (current.title ?? '').trim() || s.title || 'Untitled'
  const record = path.join(to.dir, path.basename(s.file))
  const sourceRecordSha = sha(sourceRecord)
  const placed = { ...without(current, ACCOUNT_ERROR_KEYS), bridgeSessionIds: [] }
  const recordText = jsonText(placed)
  const recordSha = sha(recordText)
  await journal({ strategy: 'rehome', recordSha })
  guard.check?.()
  await writeNew(record, recordText, async ({ dev, ino }) => {
    guard.created.set(record, { dev, ino })
    await journal({ created: { dev, ino } })
  })
  const [afterTranscriptFingerprint, afterRecord, afterSidecars] = await Promise.all([
    fingerprint(s.transcript),
    readFile(s.file, 'utf8'),
    treeFingerprint(sidecarRoot)
  ])
  if (afterTranscriptFingerprint !== transcriptFingerprint) throw new Error('source changed during move')
  if (sha(afterRecord) !== sourceRecordSha) throw new Error('source Desktop record changed during move')
  if (!sameTree(sourceSidecars, afterSidecars)) throw new Error('source sidecars changed during move')
  guard.check?.()
  let placedFingerprint = transcriptFingerprint
  if (append) {
    await journal({ bridgeAppend: append }, true)
    let after
    try { after = await appendBridge(append, guard.inspect) }
    catch (error) {
      if (error.bridgeUntouched) await journal({ bridgeAppend: null }, true)
      throw error
    }
    placedFingerprint = after.fingerprint
    append.applied = true
    await journal({ bridgeAppend: append }, true)
    const sourceSha = s.contentSha
    for (const member of guard.sources) if (member.transcript === s.transcript && member.contentSha === sourceSha && member.transcriptFingerprint === transcriptFingerprint) {
      member.contentSha = after.sha
      member.transcriptFingerprint = placedFingerprint
      member.bridgeAppend = append
    }
  }
  for (const member of s.members ?? [s]) {
    member.strategy = 'rehome'
    member.transcriptFingerprint = placedFingerprint
    member.sidecar = { ...member.sidecar, fingerprint: sourceSidecars.fingerprint }
  }
  return {
    strategy: 'rehome',
    id: s.id,
    targetId: s.id,
    title,
    archived: current.isArchived === true,
    transcript: s.transcript,
    targetTranscript: s.transcript,
    targetDir: sourceSidecars.count ? path.join(path.dirname(s.transcript), s.id) : null,
    record,
    recordSha,
    recordSnapshot: recordSnapshot(placed),
    recordSemantic: recordSemantic(placed),
    targetRecordId: current.sessionId,
    taskFile: to.taskFile,
    taskOwned: false,
    ...(s.taskFamily ? { taskFamily: s.taskFamily.key } : {}),
    transcriptFingerprint: placedFingerprint,
    ...(append ? { bridgeAppend: append } : {}),
    sidecars: { count: sourceSidecars.count, bytes: sourceSidecars.bytes, fingerprint: sourceSidecars.fingerprint, canonicalRoot: sourceSidecars.canonicalRoot },
    events: s.roots.size
  }
}

const knownOf = (row) => ({
  semantic: row.targetSemantic,
  semanticVersion: row.targetSemanticVersion
})
const artifacts = (row) => row.strategy === 'rehome' ? [row.record] : [row.targetTranscript, row.targetDir, row.record].filter(Boolean)
const retiredCount = (receipt) => (receipt.superseded ?? []).filter((p) => p.source).length
const retiredFiles = receipt => new Set((receipt.superseded ?? []).filter(row => row.source).flatMap(row => row.moved.map(([file]) => file)))
const ownership = (row, liveWorkers, bridges = true) => {
  const record = desktopRecordOf(row)
  return [
    bridges && record.bridgeSessionIds?.length ? 'Remote Control bridge' : null,
    bridges && row.bridge ? 'transcript bridge' : null,
    record.scheduledTaskId && !row.coldRun ? 'scheduled task' : null,
    record.notifySessionId ? 'notification route' : null,
    row.taskOwned ? 'scheduled task registry' : null,
    row.worker || ownsWorker(liveWorkers, row.id, record.sessionId) ? 'running worker' : null
  ].filter(Boolean).join(', ')
}
const rehomeOwnership = (row, liveWorkers) => row.taskFamily && !row.taskFamily.error
  ? (row.worker || ownsWorker(liveWorkers, row.id, desktopRecordOf(row).sessionId) ? 'running worker' : '') : ownership(row, liveWorkers, false)
const retirementOwnership = (inv, row, owner, liveWorkers) => owner.history.strategy === 'rehome' || inv.cloudRequested ? rehomeOwnership(row, liveWorkers) : ownership(row, liveWorkers)
const sourceIdentity = (row) => ({ ...accountRef(row.account), label: accountLabel(row.account), id: row.id, sessionId: row.record.sessionId, file: row.file,
  title: row.title, remoteIds: remoteIdsOf(row), ...(row.recordSha ? { recordSha: row.recordSha } : {}) })
const failureIdentity = (item) => ({ sources: (item.members ?? [item]).filter(row => row.account && validDesktopRecord(row)).map(sourceIdentity) })
const inventoryFailure = (item) => ({
  id: item.id ?? null,
  title: item.members?.length > 1
    ? item.members.map((member) => `${member.account.label} | ${member.title || path.basename(member.file)}`).join(' + ')
    : `${item.account.label} | ${item.title || path.basename(item.file)}`,
  error: item.error ?? 'unreadable Desktop record',
  ...(item.code ? { code: item.code } : {}),
  ...failureIdentity(item)
})
const taggedCloudFailure = (cloud, failure) => ({ ...failure, cloudAccount: cloud.account, cloudOrg: cloud.org })
const cloudTagged = (row, cloud) => row.cloudAccount === cloud.account && row.cloudOrg === cloud.org
const inventoryFailures = (inv) => [
  ...[...inv.unreadable, ...inv.rejected, ...(inv.blocked ?? [])].map(inventoryFailure),
  ...(inv.cloud?.blocked ?? []).map((item) => taggedCloudFailure(inv.cloud, inventoryFailure(item)))
]
const localFailureKey = (row) => `${row.account}/${row.org}/${row.sessionId}`
const failureCause = (error) => String(error).startsWith(TASK_FAMILY_BLOCKED) ? 'waiting on task family' : /conflicting duplicate uuids|unparseable lines|history cannot be compared safely/.test(error) ? 'history check' :
  error === PARENT_MISSING ? 'waiting on parent' : /task.*(?:collision|differs|enabled|dependency|unreadable|record exists)/.test(error) ? 'task collision' : 'other'
export const receiptSummary = (receipt) => {
  const local = (receipt.failed ?? []).filter(row => !row.cloudAccount)
  const notMoved = [...new Map(local.flatMap(row => (row.sources ?? []).map(source => ({ ...source, error: row.error, cause: failureCause(row.error) })))
    .map(row => [localFailureKey(row), row])).values()]
  return { moved: receipt.finalizing ? receipt.appendCheckpoint?.sessions ?? 0 : receipt.sessions?.length ?? 0, notMoved,
    groups: [...Map.groupBy(notMoved, row => row.cause)].map(([cause, records]) => ({ cause, records })),
    attention: (receipt.failed ?? []).filter(row => row.cloudAccount ? actionableCloudFailure(receipt, row) : !row.sources?.length), kept: (receipt.failed ?? []).filter(keptCopy(receipt)) }
}

async function projectLocalFailures(receipt, paths, project = true) {
  const local = (receipt.failed ?? []).filter(row => !row.cloudAccount)
  if (!local.length && !(receipt.failed ?? []).some(row => row.blockedByLocal?.length)) return
  let candidates, pool
  const verified = new Map()
  for (const failure of local) {
    if (project && !failure.sources?.length && failure.id && receipt.fromAccounts?.length) {
      candidates ??= (await Promise.all(receipt.fromAccounts.map(async account => {
        try {
          if (!UUID.test(account.account) || !UUID.test(account.org)) return null
          const files = await recordFiles(path.join(paths.records, account.account, account.org)).catch(error => { if (error.code === 'ENOENT') return []; throw error })
          return await Promise.all(files.map(async file => {
            const raw = await readFile(file), record = JSON.parse(raw)
            return { ...desktopSession(file, record), account, observedRecordSha: sha(raw) }
          }))
        } catch { return null }
      })))
      const matches = candidates.flatMap(rows => rows ?? []).filter(row => validDesktopRecord(row) && [row.id, row.record.sessionId].includes(failure.id))
      if (candidates.every(Boolean) && matches.length === 1) {
        const row = matches[0]
        if (sha(await readFile(row.file).catch(() => '')) === row.observedRecordSha) failure.sources = [{ ...sourceIdentity(row), observedRecordSha: row.observedRecordSha }]
      }
    }
    for (const source of failure.sources ?? []) {
      try {
        if (!receipt.fromAccounts?.some(account => sameAccount(account, source)) || !LOCAL_RECORD.test(source.sessionId ?? '') ||
          source.file !== path.join(paths.records, source.account, source.org, `${source.sessionId}.json`)) continue
        const raw = await readFile(source.file), record = JSON.parse(raw)
        if (record.sessionId !== source.sessionId || record.cliSessionId !== source.id ||
          sha(raw) !== (source.recordSha ?? source.observedRecordSha)) continue
        const relevant = (receipt.failed ?? []).filter(row => cloudTagged(row, source) && remoteId(row.id))
        if (!relevant.length) continue
        pool ??= await index(paths.pool)
        const transcript = locate(pool, source.id, record.cwd)
        if (!transcript) continue
        const before = await fingerprint(transcript), data = await load(transcript)
        const bridges = data.entries.filter(entry => entry.type === 'bridge-session')
        const recordIds = (record.bridgeSessionIds ?? []).map(remoteId).filter(Boolean)
        const owned = [...new Set([...recordIds, ...bridges.filter(entry => !data.invalid && entry.ownerAccountUuid === source.account && entry.ownerOrganizationUuid === source.org)
          .map(entry => remoteId(entry.bridgeSessionId ?? entry.bridge_session_id)).filter(Boolean)])]
          .filter(id => bridges.filter(entry => remoteId(entry.bridgeSessionId ?? entry.bridge_session_id) === id).every(entry =>
            (!entry.ownerAccountUuid || entry.ownerAccountUuid === source.account) && (!entry.ownerOrganizationUuid || entry.ownerOrganizationUuid === source.org)))
        if (before !== await fingerprint(transcript) || sha(await readFile(source.file)) !== sha(raw)) continue
        if (source.observedRecordSha && !source.recordSha) source.remoteIds = owned
        verified.set(localFailureKey(source), { ...source, remoteIds: (source.remoteIds ?? []).filter(id => owned.includes(id)) })
      } catch {}
    }
  }
  for (const failure of receipt.failed ?? []) if (failure.cloudAccount) {
    const links = [...verified].filter(([, row]) => cloudTagged(failure, row) && row.remoteIds.includes(remoteId(failure.id))).map(([key]) => key)
    if (links.length) failure.blockedByLocal = links
    else delete failure.blockedByLocal
  }
  const kept = keptCopy(receipt)
  for (const check of receipt.cloudChecks ?? []) {
    if (['complete', 'cancelled'].includes(check.status)) continue
    const failures = (receipt.failed ?? []).filter(row => cloudTagged(row, check) && !kept(row))
    const blocked = failures.length && failures.every(row => row.blockedByLocal?.length) && !check.waiting?.length && check.checkedAt && !receipt.cloudError
    if (blocked) check.status = 'blocked-local'
    else if (check.status === 'blocked-local') check.status = 'failed'
  }
}

async function changed(file, sessionId, known) {
  if (!(await exists(file))) return false
  if (!known?.semantic || known.semanticVersion !== SEMANTIC_VERSION) return true
  const data = await load(file)
  return semantic(data.entries, sessionId, data.invalid) !== known.semantic || (known.bridge !== undefined && data.entries.some((entry) => entry.type === 'bridge-session') !== known.bridge)
}

async function targetChanges(row, liveWorkers, checkShared = true, allowRecordDrift = false) {
  const changes = []
  if (row.strategy === 'rehome') {
    const currentFingerprint = await fingerprint(row.targetTranscript).catch(() => null)
    if (!currentFingerprint) changes.push('transcript missing')
    else if (checkShared && row.transcriptFingerprint && currentFingerprint !== row.transcriptFingerprint) changes.push('transcript')
    else if (checkShared && !await bridgeIntact(row)) changes.push('transcript')
    const targetDir = row.targetDir ?? path.join(path.dirname(row.targetTranscript), row.targetId)
    const sidecarsExist = !row.sidecars?.count || await exists(targetDir)
    if (!sidecarsExist) changes.push('sidecars missing')
    else if (row.sidecars?.canonicalRoot && await mappedPath(targetDir).catch(() => null) !== row.sidecars.canonicalRoot || checkShared && row.sidecars?.fingerprint && !sameTree(row.sidecars, await treeFingerprint(targetDir).catch(() => null))) {
      changes.push('sidecars')
    }
  } else {
    if (!(await exists(row.targetTranscript)) || await changed(row.targetTranscript, row.targetId, knownOf(row))) changes.push('transcript')
    const targetDir = row.targetDir ?? path.join(path.dirname(row.targetTranscript), row.targetId)
    const currentSidecars = await manifest(targetDir).catch(() => null)
    if (!currentSidecars || currentSidecars.sha !== row.sidecars.sha) changes.push('sidecars')
  }
  const currentRecord = await readFile(row.record).catch(() => null)
  let recordChanged = !currentRecord
  if (currentRecord) {
    try {
      const record = JSON.parse(currentRecord)
      if (allowRecordDrift && row.recordSnapshot) {
        const rewound = row.strategy === 'rehome' && record.cliSessionId !== row.targetId && UUID.test(record.cliSessionId ?? '') &&
          priorSessions(record).includes(row.targetId) &&
          (await stat(path.join(path.dirname(row.targetTranscript), `${record.cliSessionId}.jsonl`)).catch(() => null))?.isFile()
        recordChanged = !validDesktopRecord({ file: row.record, record }) ||
          ['sessionId', 'cwd', 'originCwd'].some(key => record[key] !== row.recordSnapshot[key]) ||
          row.recordSnapshot.cliSessionId !== row.targetId || (!rewound && record.cliSessionId !== row.targetId) || record.sessionId !== row.targetRecordId
      } else recordChanged = !row.recordSemantic || recordSemantic(record) !== row.recordSemantic
    } catch { recordChanged = true }
  }
  if (recordChanged) changes.push('desktop record')
  if (!allowRecordDrift && !row.taskFamily && row.taskFile && (await taskSessions(row.taskFile)).has(row.targetRecordId ?? `local_${row.targetId}`) !== row.taskOwned) changes.push('scheduled tasks')
  if (!allowRecordDrift && ownsWorker(liveWorkers, row.targetId, row.targetRecordId)) changes.push('running worker')
  return changes
}

async function restoreProblems(plan, root, parkedOnly = false) {
  const problems = []
  for (const item of plan) {
    const hashes = new Map(item.hashes ?? [])
    const trees = new Map(item.trees ?? [])
    const semantics = new Map(item.semantics ?? [])
    for (const [original, parked] of item.moved) {
      const relative = path.relative(root, parked)
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        problems.push(`${item.title || item.id} | recovery path outside quarantine | ${path.basename(parked)}`)
        continue
      }
      const [hasOriginal, hasParked] = await Promise.all([exists(original), exists(parked)])
      if (parkedOnly && !hasParked) {
        if (!hasOriginal) problems.push(`${item.title || item.id} | recovery artifact missing | ${path.basename(parked)}`)
        continue
      }
      if (hasOriginal && hasParked) problems.push(`${item.title || item.id} | restore path occupied | ${path.basename(original)}`)
      else if (!hasOriginal && !hasParked) problems.push(`${item.title || item.id} | recovery artifact missing | ${path.basename(parked)}`)
      else {
        const available = hasOriginal ? original : parked
        const expectedHash = hashes.get(original)
        const expectedTree = trees.get(original)
        const expectedSemantic = semantics.get(original)
        if (expectedHash && sha(await readFile(available).catch(() => Buffer.alloc(0))) !== expectedHash) problems.push(`${item.title || item.id} | recovery artifact changed | ${path.basename(available)}`)
        else if (expectedTree && (await manifest(available).catch(() => null))?.sha !== expectedTree) problems.push(`${item.title || item.id} | recovery artifact changed | ${path.basename(available)}`)
        else if (expectedSemantic && recordSemantic(await readJson(available).catch(() => ({}))) !== expectedSemantic) problems.push(`${item.title || item.id} | recovery artifact changed | ${path.basename(available)}`)
      }
    }
  }
  return problems
}

async function snapshotPlan(item) {
  const plan = {
    ...item,
    hashes: await Promise.all((item.hashes ?? []).map(async ([file]) => [file, sha(await readFile(file))])),
    trees: await Promise.all((item.trees ?? []).map(async ([file]) => [file, (await manifest(file)).sha])),
    semantics: await Promise.all((item.semantics ?? []).map(async ([file]) => [file, recordSemantic(await readJson(file))]))
  }
  for (const [file, parked] of item.moved) {
    if (!LOCAL_RECORD.test(path.basename(file, '.json'))) continue
    const temp = `${file}.tmp`
    const detail = await lstat(temp).catch(error => { if (error.code === 'ENOENT') return null; throw error })
    if (!detail) continue
    if (!detail.isFile()) throw new Error(`Desktop record temp is not a regular file: ${path.basename(temp)}`)
    const raw = await readFile(temp)
    if (stable(JSON.parse(raw)) !== stable(await readJson(file))) throw new Error(`Desktop record has a different pending update: ${path.basename(file)}`)
    plan.hashes.push([temp, sha(raw)])
    plan.required = [...(plan.required ?? []), temp]
    plan.moved = [...plan.moved, [temp, `${parked}.tmp`]]
  }
  return plan
}

async function verify(rows, moved, report = () => {}, check = () => {}) {
  const bad = { transcript: 0, sidecars: 0, desktop: 0 }
  const problems = []
  const flag = (key, r) => { bad[key]++; problems.push({ id: r.targetId, title: r.title, check: key }) }
  progress(report, 'verify', 0, rows.length)
  for (const [i, r] of rows.entries()) {
    check()
    try {
      const targetDir = r.targetDir ?? path.join(path.dirname(r.targetTranscript), r.targetId)
      const currentFingerprint = await fingerprint(r.targetTranscript).catch(() => null)
      if (!currentFingerprint || currentFingerprint !== r.transcriptFingerprint) {
        const source = moved.find(row => row.file && row.transcript === r.targetTranscript && row.record.sessionId === r.targetRecordId)
        if (!r.bridgeAppend && await sameTranscriptBytes(r.targetTranscript, r.transcriptFingerprint, currentFingerprint, source?.contentSha).catch(() => false)) {
          r.transcriptFingerprint = currentFingerprint
        } else flag('transcript', r)
      }
      if (!sameTree(r.sidecars, await treeFingerprint(targetDir).catch(() => null))) flag('sidecars', r)
      const raw = await readFile(r.record, 'utf8').catch(() => null)
      if (!raw || sha(raw) !== r.recordSha) flag('desktop', r)
      check()
    } finally {
      progress(report, 'verify', i + 1, rows.length)
    }
  }
  const mark = (v) => (v ? `✗ ${v}` : '✓')
  const lines = [
    `chat messages unchanged ${mark(bad.transcript)}`,
    `sidecars unchanged ${mark(bad.sidecars)}`,
    `desktop ${mark(bad.desktop)}`
  ]
  return { ok: problems.length === 0, problems, lines }
}

const receipts = async (paths) => (await readdir(paths.state).catch(() => [])).filter((f) => RECEIPT_FILE.test(f)).sort()

async function latestReceipt(paths) {
  const name = (await receipts(paths)).at(-1)
  if (!name) return null
  const file = path.join(paths.state, name)
  const receipt = await readReceipt(file).catch(() => null)
  if (!receipt) return { name, file, corrupt: true }
  if (!receipt.writer && (receipt.finalizing && receipt.appendCheckpoint && receipt.appendCheckpoint.taskTransfers === undefined || receipt.pending && !['rehome', 'remote'].includes(receipt.pending.strategy))) {
    throw Object.assign(new Error(OLDER_MOVE), { code: 'OLDER_MOVE', file })
  }
  const before = stable(receipt)
  if (!needsRecovery(receipt)) await projectLocalFailures(receipt, paths)
  return { name, file, receipt, projected: stable(receipt) !== before }
}

async function deferredWorkflow(paths, latest) {
  if (latest === undefined) latest = await latestReceipt(paths)
  if (!latest || latest.corrupt) return null
  const { receipt } = latest
  if (receipt.remoteUndoing?.length) {
    const sources = [...new Map(receipt.remoteUndoing.map((row) => [`${row.account}/${row.org}`, { account: row.account, org: row.org, label: accountLabel(row) }])).values()]
    return { ...latest, mode: 'undo', sources }
  }
  if ((receipt.pending || receipt.retiring || receipt.finalizing || receipt.undoing) && receipt.taskTransfers?.length) {
    const transfers = recoveryFamilies(receipt)
    const sources = [...new Map(transfers.map(row => [`${row.from.account}/${row.from.org}`, row.from])).values()]
    if (sources.length) return { ...latest, mode: receipt.undoing ? 'undo' : 'recovery', recovery: true, sources }
  }
  if (receipt.undoing) return { ...latest, mode: 'undo', sources: receipt.fromAccounts ?? [] }
  if (receipt.held?.length) {
    const sources = [...new Map(receipt.held.flatMap((row) => row.sources).map((row) => [`${row.account}/${row.org}`, { account: row.account, org: row.org, label: accountLabel(row) }])).values()]
    return { ...latest, mode: 'local', sources }
  }
  const sources = openCloudChecks(receipt)
  if (!sources.length && stoppedWithWork(receipt)) {
    const { notMoved } = receiptSummary(receipt)
    return { ...latest, mode: 'partial', sources: receipt.fromAccounts.filter(source => notMoved.some(row => sameAccount(row, source))) }
  }
  return sources.length ? { ...latest, mode: 'cloud', sources } : null
}

const syncPath = async file => {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try { await handle.sync() } finally { await handle.close() }
}

const saveText = async (file, text, before = () => {}, durable = false) => {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, text, { flag: 'wx', mode: 0o600 })
    if (durable) await syncPath(temp)
    await before()
    await rename(temp, file)
    if (durable) await syncPath(path.dirname(file))
    productive()
    return text
  } finally {
    await unlink(temp).catch(() => {})
  }
}

const saveJson = (file, value, spacing = 2, durable = false) => saveText(file, jsonText(value, spacing), undefined, durable)

export async function readReceipt(file) {
  const receipt = await readJson(file)
  const handle = await open(`${file}.journal`, 'r').catch((error) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!handle) return receipt
  const apply = line => {
    const patch = JSON.parse(line)
    if (!Number.isSafeInteger(patch.sequence) || patch.sequence < 1) throw new Error('Invalid move journal sequence')
    if (patch.sequence <= (receipt.journalSequence ?? 0)) return
    if (patch.sequence !== (receipt.journalSequence ?? 0) + 1) throw new Error('Incomplete move journal')
    for (const key of ['sessions', 'failed', 'retained']) {
      if (!Array.isArray(patch[key])) throw new Error('Invalid move journal entries')
      for (const row of patch[key]) (receipt[key] ??= []).push(row)
    }
    receipt.pending = patch.pending
    receipt.journalSequence = patch.sequence
  }
  try {
    let parts = [], length = 0
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      productive()
      let start = 0
      for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
        const part = chunk.subarray(start, end)
        apply((parts.length ? Buffer.concat([...parts, part], length + part.length) : part).toString('utf8'))
        parts = []
        length = 0
        start = end + 1
      }
      if (start < chunk.length) { parts.push(chunk.subarray(start)); length += chunk.length - start }
    }
  } finally { await handle.close() }
  return receipt
}

async function placementJournal(file, receipt, check = () => {}) {
  check()
  await saveJson(file, receipt)
  const name = `${file}.journal`
  check()
  await rm(name, { force: true })
  check()
  const handle = await open(name, 'ax', 0o600)
  const sizes = Object.fromEntries(['sessions', 'failed', 'retained'].map(key => [key, receipt[key]?.length ?? 0]))
  return {
    save: async (durable = false) => {
      check()
      const patch = { sequence: (receipt.journalSequence ?? 0) + 1, pending: receipt.pending ?? null }
      for (const key of Object.keys(sizes)) patch[key] = (receipt[key] ?? []).slice(sizes[key])
      try {
        await handle.writeFile(jsonText(patch, 0))
        if (durable) { await handle.sync(); await syncPath(file); await syncPath(path.dirname(file)) }
        productive()
      }
      catch (error) { error.code = 'JOURNAL_WRITE'; throw error }
      receipt.journalSequence = patch.sequence
      for (const key of Object.keys(sizes)) sizes[key] = receipt[key]?.length ?? 0
      check()
    },
    close: () => handle.close(),
    compact: async () => { check(); await saveJson(file, receipt); check(); await rm(name, { force: true }) }
  }
}

async function recoveryPending(paths) {
  const latest = await latestReceipt(paths)
  if (!latest || latest.corrupt) return latest
  const { name, file, receipt } = latest
  return needsRecovery(receipt) ? { name, file, receipt } : null
}

const parkingOrder = item => [...item.moved].sort(([a], [b]) => Number(b.endsWith('.json.tmp')) - Number(a.endsWith('.json.tmp')))

async function park(plan, before = async () => {}) {
  for (const item of plan) {
    await before(item)
    const hashes = new Map(item.hashes ?? [])
    const trees = new Map(item.trees ?? [])
    const semantics = new Map(item.semantics ?? [])
    for (const [original, parked] of parkingOrder(item)) {
      const [hasOriginal, hasParked] = await Promise.all([exists(original), exists(parked)])
      if (hasOriginal && hasParked) throw new Error(`retirement path occupied: ${path.basename(parked)}`)
      if (hasParked) continue
      if (!hasOriginal) throw new Error(`retirement artifact missing: ${path.basename(original)}`)
      if (hashes.has(original) && sha(await readFile(original)) !== hashes.get(original)) throw new Error(`retirement artifact changed: ${path.basename(original)}`)
      if (trees.has(original) && (await manifest(original)).sha !== trees.get(original)) throw new Error(`retirement artifact changed: ${path.basename(original)}`)
      if (semantics.has(original) && recordSemantic(await readJson(original)) !== semantics.get(original)) throw new Error(`retirement artifact changed: ${path.basename(original)}`)
      if (LOCAL_RECORD.test(path.basename(original, '.json')) && await exists(`${original}.tmp`)) throw new Error(`Desktop record has a new pending update: ${path.basename(original)}`)
      await mkdir(path.dirname(parked), { recursive: true })
      await rename(original, parked)
      productive()
    }
  }
}

async function restore(plan, root, before = () => {}) {
  for (const p of [...plan].reverse()) {
    for (const [original, parked] of parkingOrder(p).reverse()) {
      await before()
      if ((await exists(parked)) && !(await exists(original))) await rename(parked, original)
    }
  }
  for (const p of plan) {
    for (const [, parked] of p.moved) {
      let dir = path.dirname(parked)
      while (dir !== root && !path.relative(root, dir).startsWith('..') && (await rmdir(dir).then(() => true, () => false))) dir = path.dirname(dir)
    }
  }
}

async function prepareUndo(receipt, paths) {
  const dest = path.join(paths.state, 'quarantine', receipt.at)
  const plan = []
  for (const row of receipt.sessions) {
    const files = row.strategy === 'rehome' ? [] : [row.targetTranscript].filter(Boolean)
    const trees = row.strategy === 'rehome' ? [] : [row.targetDir].filter(Boolean)
    const items = artifacts(row)
    plan.push(await snapshotPlan({
      id: row.targetId,
      title: row.title,
      required: items,
      hashes: files.map((file) => [file, null]),
      trees: trees.map((file) => [file, null]),
      semantics: [[row.record, null]],
      moved: items.map((file) => [file, path.join(dest, path.basename(file))])
    }))
  }
  return plan
}

async function taskTransferProblems(transfers, paths, inspect, partial = false, check = () => {}, snapshots = null) {
  const problems = []
  for (const family of transfers ?? []) {
    check()
    try {
      const ids = new Set(family.ids), recordIds = new Set(family.recordIds)
      const links = new Map(family.links.map(link => [link[0], stable(link)])), cliIds = new Set(family.links.map(link => link[1]))
      const table = inspect?.() ?? processTable(paths.claudeApp)
      const liveWorkers = new Set(table.filter(row => row.worker).flatMap(row => row.ids))
      if (await schedulerBusy(paths, [family.from, family.to], table)) problems.push(SCHEDULER_OWNS)
      if (sameAccount(family.from, family.to)) throw new Error('scheduled task namespaces must differ')
      const selected = []
      for (const [file, namespace] of [[family.sourceFile, family.from], [family.targetFile, family.to]]) {
        if (!UUID.test(namespace.account) || !UUID.test(namespace.org) || file !== path.join(paths.records, namespace.account, namespace.org, 'scheduled-tasks.json')) throw new Error('scheduled task namespace mismatch')
        const registry = (await taskSessions(file)).registry
        const tasks = registry?.scheduledTasks ?? []
        const target = file === family.targetFile
        const kind = taskRegistrationKind(family, registry, target, selected[0])
        if (tasks.some(task => !ids.has(task.id) && recordIds.has(task.notifySessionId))) throw new Error('new scheduled task dependency')
        if (family.state) {
          const expected = kind === 'published' ? family.state : target ? family.targetState : taskState(null, [])
          if (stable(taskState(registry, family.ids)) !== stable(expected)) throw new Error('scheduled task state changed')
        }
        selected.push(kind === 'published')
        const rows = await folderRecords(path.dirname(file), snapshots, check).catch(error => {
          if (file === family.targetFile && error.code === 'ENOENT' && error.path === path.dirname(file)) return []
          throw error
        })
        const records = []
        for (const { file: recordFile, record } of rows) {
          check()
          records.push(record)
          const member = recordIds.has(record.sessionId)
          if (!member && file === family.targetFile && cliIds.has(record.cliSessionId)) throw new Error('target scheduled task session id collision')
          if (!member && (ids.has(record.scheduledTaskId) || recordIds.has(record.notifySessionId) || recordIds.has(record.forkedFromSessionId))) throw new Error('new scheduled task family dependency')
          if (member && (!validDesktopRecord({ file: recordFile, record }) || links.get(record.sessionId) !== stable(taskLinks(record)))) throw new Error('scheduled task family identity or route changed')
          if (member && ownsWorker(liveWorkers, record.cliSessionId, record.sessionId)) throw new Error('running worker owns scheduled task family')
        }
        if (kind === 'twin') for (const { task } of family.replaced) {
          const problem = staleTaskProblem(family.tasks.find(row => row.id === task.id), task, { source: family.state, target: registry }, records.filter(record => selected[0] || !recordIds.has(record.sessionId)), false)
          if (problem) throw new Error(problem)
        }
      }
      if (family.tasks.length && (selected.every(Boolean) || !partial && (selected[0] || !selected[1]))) throw new Error('scheduled task ownership changed')
    } catch (error) { if (['MOVE_STALLED', 'RESTART_REOPENED'].includes(error.code)) throw error; problems.push(error.message) }
  }
  return [...new Set(problems)]
}

async function writeTaskRegistrations(transfers, side, present, paths, inspect, check = () => {}, snapshots = null) {
  for (const family of side === 'target' && !present ? [...(transfers ?? [])].reverse() : transfers ?? []) {
    check(true)
    const problems = await taskTransferProblems([family], paths, inspect, true, check, snapshots)
    if (problems.length) throw new Error(problems.join(', '))
    const file = side === 'source' ? family.sourceFile : family.targetFile
    const registry = (await taskSessions(file)).registry
    const tasks = registry?.scheduledTasks ?? []
    const source = (await taskSessions(family.sourceFile)).registry
    const kind = taskRegistrationKind(family, registry, side === 'target', (source?.scheduledTasks ?? []).some(task => family.ids.includes(task.id)))
    if ((kind === 'published') === present || !family.tasks.length) continue
    const next = tasks.filter(task => !family.ids.includes(task.id))
    if (present) {
      for (const task of family.tasks) {
        const order = family.sourceOrder
        const following = side === 'source' ? next.findIndex(row => order.indexOf(row.id) > order.indexOf(task.id)) : -1
        next.splice(following < 0 ? next.length : following, 0, task)
      }
    } else if (side === 'target') {
      for (const { task, index } of family.replaced ?? []) next.splice(Math.min(index, next.length), 0, task)
    }
    if (stable((await taskSessions(file)).registry) !== stable(registry)) throw new Error('scheduled task registry changed before write')
    check(true)
    if (await schedulerBusy(paths, [family.from, family.to], inspect?.())) throw new Error(SCHEDULER_OWNS)
    const after = { ...registry, scheduledTasks: next }
    if (family.state) for (const key of TASK_STATE_KEYS) {
      const selected = present ? family.state[key] : side === 'target' ? family.targetState[key] : {}
      const entries = { ...Object.fromEntries(Object.entries(registry?.[key] ?? {}).filter(([id]) => !family.ids.includes(id))), ...selected }
      if (Object.hasOwn(registry ?? {}, key) || Object.keys(entries).length) after[key] = entries
      if (!present && side === 'target' && !family.targetStateFields.includes(key) && !Object.keys(entries).length) delete after[key]
    }
    if (!present && side === 'target' && !family.targetHadTasks && !next.length) delete after.scheduledTasks
    const remove = !present && side === 'target' && !family.targetExisted && !Object.keys(after).length
    if (remove) await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
    else await saveText(file, jsonText(after), async () => {
      const problems = await taskTransferProblems([family], paths, inspect, true, check, snapshots)
      if (problems.length) throw new Error(problems.join(', '))
      check(true)
      if (stable((await taskSessions(file)).registry) !== stable(registry)) throw new Error('scheduled task registry changed before publication')
      if (await schedulerBusy(paths, [family.from, family.to], inspect?.())) throw new Error(SCHEDULER_OWNS)
    })
    if (stable((await taskSessions(file)).registry) !== stable(remove ? null : after)) throw new Error('scheduled task registry changed during write')
  }
}

async function finishUndo(receipt, file, paths, options = {}) {
  const root = path.join(paths.state, 'quarantine')
  const dest = path.join(root, receipt.at)
  const superseded = receipt.superseded ?? [], undoing = receipt.undoing ?? []
  const problems = [
    ...await restoreProblems(superseded, root),
    ...await restoreProblems(undoing, root),
    ...await bridgeProblems(receipt.sessions, true),
    ...await activationProblems(receipt),
    ...await taskTransferProblems(receipt.taskTransfers, paths, inspector(paths, options), true, options.check)
  ]
  if (await exists(path.join(dest, 'receipt.json'))) problems.push('undo receipt path occupied')
  const liveWorkers = workers(inspector(paths, options)())
  for (const row of receipt.sessions) {
    if (ownsWorker(liveWorkers, row.targetId, row.targetRecordId)) problems.push(`${row.title} | running worker kept in destination`)
    if (!row.taskFamily && row.taskFile && (await taskSessions(row.taskFile)).has(row.targetRecordId ?? `local_${row.targetId}`) !== row.taskOwned) problems.push(`${row.title} | scheduled tasks changed`)
  }
  problems.push(...await undoParentProblems(receipt))
  if (problems.length) return { receipt, restoreProblems: problems }
  let failure
  const inspect = inspector(paths, options)
  try {
    await writeTaskRegistrations(receipt.taskTransfers, 'target', false, paths, inspect, options.check)
    await restore(superseded, root, options.check)
    await park(undoing, async () => options.check?.())
    await restoreActivations(receipt)
    for (const row of receipt.sessions) await restoreBridge(row, () => saveJson(file, receipt, 2, true), inspect, true)
    await writeTaskRegistrations(receipt.taskTransfers, 'source', true, paths, inspect, options.check)
    await mkdir(dest, { recursive: true })
  } catch (error) { failure = error }
  problems.push(...await undoParentProblems(receipt), ...await taskTransferProblems(receipt.taskTransfers, paths, inspect, true, options.check))
  if (!problems.length && failure) throw failure
  if (problems.length) {
    if (failure) problems.push(failure.message)
    const blocked = []
    for (const item of undoing) {
      const unsafe = await restoreProblems([item], root)
      blocked.push(...unsafe)
      if (!unsafe.length) {
        try { await restore([item], root) }
        catch (error) { blocked.push(`Undo rollback blocked: ${error.message}`) }
      }
    }
    blocked.push(...await restoreProblems(undoing, root), ...await restoreProblems(superseded, root))
    return { receipt, restoreProblems: [...new Set([...problems, ...blocked])] }
  }
  await rename(file, path.join(dest, 'receipt.json'))
  return { receipt, dest }
}

async function rollbackTarget(row, dest, liveWorkers = workers(), before = () => {}) {
  const locateArtifact = async (original) => {
    const parked = path.join(dest, path.basename(original))
    const [hasOriginal, hasParked] = await Promise.all([exists(original), exists(parked)])
    if (hasOriginal === hasParked) return { error: `${path.basename(original)} ${hasOriginal ? 'exists in both locations' : 'is missing'}` }
    return { original, parked, file: hasOriginal ? original : parked, move: hasOriginal }
  }
  const transcript = await locateArtifact(row.targetTranscript)
  const record = await locateArtifact(row.record)
  const sidecars = row.targetDir ? await locateArtifact(row.targetDir) : null
  if (row.strategy === 'rehome') {
    const changes = [
      transcript.error,
      !transcript.error && !transcript.move ? 'transcript missing' : null,
      sidecars?.error,
      sidecars && !sidecars.error && !sidecars.move ? 'sidecars missing' : null,
      record.error
    ].filter(Boolean)
    if (!record.error) {
      const raw = await readFile(record.file).catch(() => null)
      let sameRecord = Boolean(raw)
      try { if (raw) sameRecord = Boolean(row.recordSemantic) && recordSemantic(JSON.parse(raw)) === row.recordSemantic } catch { sameRecord = false }
      if (!sameRecord) changes.push('desktop record changed')
    }
    if (row.taskFile && (await taskSessions(row.taskFile)).has(row.targetRecordId ?? `local_${row.targetId}`) !== row.taskOwned) changes.push('scheduled tasks changed')
    if (ownsWorker(liveWorkers, row.targetId, row.targetRecordId)) changes.push('running worker')
    if (!changes.length) {
      await before()
      if (record.move) {
        await mkdir(dest, { recursive: true })
        await rename(record.original, record.parked)
      }
    }
    return changes
  }
  const changes = [transcript.error, record.error, sidecars?.error].filter(Boolean)
  if (!sidecars?.error && (await manifest(sidecars?.file ?? path.join(path.dirname(row.targetTranscript), row.targetId))).sha !== row.sidecars.sha) changes.push('sidecars changed')
  if (!record.error) {
    const raw = await readFile(record.file).catch(() => null)
    let sameRecord = Boolean(raw)
    try { if (raw) sameRecord = Boolean(row.recordSemantic) && recordSemantic(JSON.parse(raw)) === row.recordSemantic } catch { sameRecord = false }
    if (!sameRecord) changes.push('desktop record changed')
  }
  if (row.taskFile && (await taskSessions(row.taskFile)).has(row.targetRecordId ?? `local_${row.targetId}`) !== row.taskOwned) changes.push('scheduled tasks changed')
  if (ownsWorker(liveWorkers, row.targetId, row.targetRecordId)) changes.push('running worker')
  if (!transcript.error && await changed(transcript.file, row.targetId, knownOf(row))) changes.push('transcript changed')
  if (changes.length) {
    for (const artifact of [transcript, sidecars, record].filter(Boolean)) {
      if (artifact.error || artifact.move || await exists(artifact.original) || !(await exists(artifact.parked))) continue
      await mkdir(path.dirname(artifact.original), { recursive: true })
      await rename(artifact.parked, artifact.original)
    }
    return changes
  }
  for (const artifact of [transcript, sidecars, record].filter(Boolean)) {
    if (!artifact.move) continue
    await mkdir(dest, { recursive: true })
    await rename(artifact.original, artifact.parked)
  }
  return []
}

async function reconcile(paths, options = {}) {
  const file = path.join(paths.state, 'restart.json')
  const restart = await readJson(file).catch(() => null)
  const interrupted = restart && ['closing', 'moving', 'reopening'].includes(restart.outcome)
  let result
  try {
    if (options.background || options.automatic) {
      const pending = await recoveryPending(paths)
      if ((!options.receiptFile || pending?.file === options.receiptFile) && (pending?.receipt?.undoing || pending?.receipt?.remoteUndoing?.length)) result = { title: 'Undo pending', error: 'Finish undo to continue', pendingUndo: [...new Set((pending.receipt.remoteUndoing ?? []).map(loginLabel))] }
    }
    const pending = await recoveryPending(paths)
    result ??= (options.background || options.automatic) && pending?.receipt?.localRecovery?.blocked ? { title: 'Move recovery blocked', error: pending.receipt.localRecovery.blocked } : await reconcileFiles(paths, options)
  } finally {
    if (interrupted) {
      paths = { ...paths, claudeApp: restart.app ?? paths.claudeApp }
      const io = options.io ?? {}
      const now = io.now ?? (() => performance.now())
      const inspect = io.inspect ?? (() => processTable(paths.claudeApp))
      const running = () => { try { return Boolean(appProcess(paths, inspect())) } catch { return false } }
      if (!running()) {
        const deadline = now() + REOPEN_RESERVE
        const opened = await (io.command ?? command)('/usr/bin/open', ['-g', '-a', paths.claudeApp], REOPEN_RESERVE)
        restart.outcome = opened.status === 0 && await waitFor(running, deadline, now, io.wait) ? 'interrupted-reopened' : 'reopen-failed'
      } else restart.outcome = 'interrupted-app-running'
      restart.recoveredAt = new Date().toISOString()
      await saveJson(file, restart)
    }
  }
  if (interrupted && restart.outcome === 'reopen-failed') throw Object.assign(new Error([result?.error, 'Reopen Claude Desktop manually, then retry'].filter(Boolean).join('. ')), { code: 'REOPEN_FAILED' })
  return result ?? (interrupted ? { title: 'Interrupted restart', error: 'Desktop is running. Retry the requested operation.' } : null)
}

async function reconcileFiles(paths, options = {}) {
  const p = await recoveryPending(paths)
  if (!p) return null
  if (options.receiptFile && p.file !== options.receiptFile) return { title: 'recovery blocked', error: 'The operation receipt changed' }
  if (p.corrupt) {
    await rename(p.file, `${p.file}.corrupt`)
    return { title: p.name, error: 'corrupt receipt set aside' }
  }
  const { receipt } = p
  const failedDirectory = path.join(paths.state, 'quarantine', receipt.at, 'failed', UUID.test(receipt.localRecovery?.rollback ?? '') ? receipt.localRecovery.rollback : '')
  const bridgeRows = receipt.undoing ? receipt.sessions ?? [] : receipt.remotePending ? [] : [
    ...(receipt.pending ? [receipt.pending] : []),
    ...(receipt.finalizing ? (receipt.sessions ?? []).slice(receipt.appendCheckpoint?.sessions ?? 0) : [])
  ]
  const bridgeIssues = await bridgeProblems(bridgeRows, Boolean(receipt.undoing))
  if (bridgeIssues.length) return { title: 'bridge recovery blocked', error: bridgeIssues.join(', '), problems: bridgeIssues }
  const inspect = inspector(paths, options)
  const taskTransfers = recoveryFamilies(receipt)
  const taskProblems = await taskTransferProblems(taskTransfers, paths, inspect, true, options.check)
  if (taskProblems.length && !(receipt.undoing && receipt.remoteUndoing?.length && taskProblems.every(problem => problem === SCHEDULER_OWNS) && !options.check)) return { title: 'scheduled task recovery blocked', error: taskProblems.join(', '), problems: taskProblems }
  receipt.failed ??= []
  receipt.superseded ??= []
  if (receipt.undoing) {
    const blocked = await undoParentProblems(receipt)
    if (blocked.length) return { title: 'undo recovery blocked', error: blocked.join(', '), problems: blocked }
    const remote = await restoreRemote(receipt, p.file, paths, options)
    if (remote.problems.length) return { title: 'Remote Control undo recovery blocked', error: remote.problems.join(', '), problems: remote.problems }
    if (remote.pending.length) return { title: 'Undo pending', error: `sign Claude Desktop into ${remote.pending.join(' or ')}`, pendingUndo: remote.pending, remoteRestored: remote.restored, receipt }
    const result = await finishUndo(receipt, p.file, paths, options)
    if (result.restoreProblems) return { title: 'undo recovery blocked', error: result.restoreProblems.join(', '), problems: result.restoreProblems }
    return { title: `${receipt.sessions.length} sessions`, error: 'interrupted undo completed', undo: result }
  }
  if (receipt.remotePending) {
    const row = receipt.remotePending
    try {
      const cloud = await receiptCloud(receipt, paths, options.cloud)
      const current = await cloud.session(row.id)
      if (current.status === 'archived') {
        receipt.remote ??= []
        if (!receipt.remote.some((item) => item.id === row.id)) receipt.remote.push(row)
        receipt.failed = receipt.failed.filter((item) => item.id !== row.id)
        delete receipt.remotePending
        await saveJson(p.file, receipt)
        return { title: row.title, error: 'interrupted Remote Control archive completed' }
      }
      if (['active', 'paused'].includes(current.status)) {
        const target = receipt.sessions?.find((session) => session.record === row.activation?.record)
        await rollbackActivation(row.activation, target)
        addCloudFailure(receipt, row, { id: row.id, title: row.title, error: 'interrupted Remote Control archive not applied' })
        delete receipt.remotePending
        await saveJson(p.file, receipt)
        return { title: row.title, error: 'interrupted Remote Control archive not applied' }
      }
      return { title: row.title, error: `Remote Control recovery blocked at ${current.status ?? 'unknown'}` }
    } catch (error) {
      return { title: row.title, error: `Remote Control recovery blocked: ${error.message}` }
    }
  }
  const recovered = []
  if (receipt.retiring) {
    const plan = receipt.retiring
    const root = path.join(paths.state, 'quarantine')
    const blocked = await restoreProblems(plan, root, true)
    if (blocked.length) return { title: 'retirement recovery blocked', error: blocked.join(', '), problems: blocked }
    await restore(plan, root, options.check)
    receipt.retiring = null
    recovered.push({ title: `${plan.length} retirement entries`, error: 'interrupted retirement rolled back' })
  }
  if (receipt.pending) {
    const { id, title, targetId, made, strategy, creationRequired, created } = receipt.pending
    const found = creationRequired ? await stat(made[0]).catch(() => null) : null
    const foreign = creationRequired && found && (!created || found.dev !== created.dev || found.ino !== created.ino)
    try { await restoreBridge(receipt.pending, () => saveJson(p.file, receipt, 2, true), inspect) }
    catch (error) { return { title: 'bridge recovery blocked', error: error.message } }
    const used = strategy === 'rehome'
      ? await readFile(made[0]).then((raw) => Boolean(receipt.pending.recordSha && sha(raw) !== receipt.pending.recordSha), () => false)
      : await changed(made[0], targetId, knownOf(receipt.pending))
    if ((used || foreign) && taskTransfers.some(family => family.recordIds.includes(path.basename(made[0], '.json')))) return { title: 'scheduled task recovery blocked', error: 'scheduled task target record changed, recovery remains pending' }
    if (!used && !foreign) await quarantine(made, failedDirectory, () => {
      options.check?.(true)
      if (ownsWorker(workers(inspect()), targetId, path.basename(made[0], '.json'))) throw new Error('A running worker owns the unfinished record. Recovery remains pending.')
    })
    const error = foreign ? 'interrupted, independently created target left in place' : used ? 'interrupted, target record changed since, left in place' : 'interrupted'
    receipt.failed.push({ id, title, targetId, artifacts: made, retained: used && !foreign, error })
    if (used && !foreign) receipt.retained = [...(receipt.retained ?? []), { id, title, targetId, artifacts: made }]
    receipt.pending = null
    recovered.push({ title, error })
  }
  if (receipt.finalizing) {
    const checkpoint = receipt.appendCheckpoint
    const root = path.join(paths.state, 'quarantine')
    const superseded = receipt.superseded.slice(checkpoint?.superseded ?? 0)
    const rollingBack = (receipt.sessions ?? []).slice(checkpoint?.sessions ?? 0)
    const blocked = [...await restoreProblems(superseded, root), ...await bridgeProblems(rollingBack)]
    if (blocked.length) return { title: 'recovery blocked', error: blocked.join(', '), problems: blocked }
    await writeTaskRegistrations(taskTransfers, 'target', false, paths, inspect, options.check)
    await restore(superseded, root, options.check)
    const kept = []
    let rolledBack = 0
    const dest = failedDirectory
    const liveWorkers = workers(inspect())
    for (const row of rollingBack) {
      options.check?.()
      let changes
      try { changes = await rollbackTarget(row.taskFamily ? { ...row, taskOwned: false } : row, dest, liveWorkers,
        () => restoreBridge(row, () => saveJson(p.file, receipt, 2, true), inspect)) }
      catch (error) { return { title: 'bridge recovery blocked', error: error.message } }
      if (changes.length) {
        kept.push(row)
        receipt.failed.push({ id: row.id, title: row.title, error: `interrupted finalization, ${changes.join(', ')} changed since, left in place` })
      } else {
        receipt.failed.push({ id: row.id, title: row.title, error: 'interrupted finalization' })
        rolledBack++
      }
    }
    if (kept.some(row => row.taskFamily)) return { title: 'scheduled task recovery blocked', error: 'scheduled task family records changed, recovery remains pending' }
    await writeTaskRegistrations(taskTransfers, 'source', true, paths, inspect, options.check)
    receipt.taskTransfers = (receipt.taskTransfers ?? []).slice(0, checkpoint?.taskTransfers ?? 0)
    receipt.sessions = [...(receipt.sessions ?? []).slice(0, checkpoint?.sessions ?? 0), ...kept]
    receipt.superseded = receipt.superseded.slice(0, checkpoint?.superseded ?? 0)
    receipt.finalizing = false
    receipt.verification = checkpoint?.verification ?? {
      ok: !kept.length,
      problems: kept.map((row) => ({ id: row.targetId, title: row.title, check: 'interrupted finalization' }))
    }
    if (checkpoint) receipt.held = checkpoint.held
    else cancelCloudChecks(receipt)
    delete receipt.appendCheckpoint
    recovered.push({
      title: `${rolledBack} unfinished copies`,
      error: kept.length ? `${kept.length} changed copies left in place` : 'interrupted finalization rolled back'
    })
  }
  if (receipt.localRecovery) delete receipt.localRecovery.blocked
  await foldRestartHistory(paths, p.file, receipt)
  await saveJson(p.file, receipt)
  await rm(`${p.file}.journal`, { force: true })
  return recovered.length === 1 ? recovered[0] : {
    title: recovered.map((item) => item.title).join(' + '),
    error: recovered.map((item) => item.error).join(', ')
  }
}

async function witnessed(row, liveWorkers, checkShared = true) {
  const expectedSidecars = row.sidecar ?? row.sidecars
  if (row.strategy === 'rehome' && row.transcriptFingerprint && expectedSidecars?.fingerprint) {
    const sidecarRoot = path.join(path.dirname(row.transcript), row.id)
    const [currentTranscript, currentSidecars] = await Promise.all([
      fingerprint(row.transcript).catch(() => null),
      treeFingerprint(sidecarRoot).catch(() => null)
    ])
    const sameTask = !row.account?.taskFile || (await taskSessions(row.account.taskFile)).has(desktopRecordOf(row).sessionId) === row.taskOwned
    const shared = Boolean(currentTranscript) && (!expectedSidecars.count || await exists(sidecarRoot)) && (!expectedSidecars.canonicalRoot || currentSidecars?.canonicalRoot === expectedSidecars.canonicalRoot) && (!checkShared || (currentTranscript === row.transcriptFingerprint && sameTree(expectedSidecars, currentSidecars)))
    return shared && sameTask && !ownsWorker(liveWorkers, row.id, desktopRecordOf(row).sessionId) && await bridgeIntact(row)
  }
  const now = await sidecars(row.transcript, row.id).catch(() => null)
  const sameTask = !row.account?.taskFile || (await taskSessions(row.account.taskFile)).has(desktopRecordOf(row).sessionId) === row.taskOwned
  if (!now || now.sha !== row.sidecar.sha || row.sidecar.canonicalRoot && now.canonicalRoot !== row.sidecar.canonicalRoot || !sameTask || ownsWorker(liveWorkers, row.id, desktopRecordOf(row).sessionId)) return false
  return await exists(row.transcript) && !(await changed(row.transcript, row.id, { semantic: row.snapshot, semanticVersion: SEMANTIC_VERSION, bridge: row.bridge }))
}

async function untouched(row, liveWorkers, checkShared = true) {
  const record = row.session?.file ?? row.file
  const raw = record ? await readFile(record).catch(() => null) : null
  let sameRecord = Boolean(raw)
  if (raw) {
    try { sameRecord = Boolean(row.recordSemantic) && recordSemantic(JSON.parse(raw)) === row.recordSemantic } catch { sameRecord = false }
  }
  return sameRecord && await witnessed(row, liveWorkers, checkShared)
}

const carrying = (inv, landed, gone = new Set()) => [
  ...landed,
  ...inv.targets.filter((t) => t.transcript && !gone.has(t)).map((t) => ({ by: t.id, history: t }))
]
const owners = (sources, carried) => {
  const candidates = new Map(sources.filter(row => row.roots.size).map(row => [row.roots.values().next().value, []]))
  for (const carrier of carried) for (const root of carrier.history.roots) candidates.get(root)?.push(carrier)
  return sources.map(s => ({ s, owner: s.sole ? carried.find(carrier => carrier.history.members?.includes(s)) : candidates.get(s.roots.values().next().value)?.find(carrier => included(s, carrier.history)) })).filter(row => row.owner)
}

async function parentReferences(directories, snapshots = null, check = () => {}) {
  const parents = new Map()
  for (const dir of directories) for (const { file, record } of await folderRecords(dir, snapshots, check)) {
    const parent = record.forkedFromSessionId
    parents.set(file, LOCAL_RECORD.test(parent ?? '') ? path.join(dir, `${parent}.json`) : null)
  }
  return parents
}

async function undoParentProblems(receipt) {
  const removing = new Set(receipt.sessions.map(row => row.record))
  try {
    const parents = await parentReferences(new Set([...removing].map(file => path.dirname(file))))
    return [...parents].filter(([file, parent]) => !removing.has(file) && removing.has(parent))
      .map(([file]) => `${path.basename(file)} | parent Desktop record would be removed by Undo`)
  } catch (error) { return [error.message] }
}

async function retire(inv, to, receipt, paths, at, problems, save, report = () => {}, check = () => {}, snapshots = null) {
  check(true)
  report('retire', 'checking', { live: true })
  const retained = new Set()
  const bad = new Set(problems.map((p) => p.id))
  const dest = path.join(paths.state, 'quarantine', at)
  let plan = []
  const landed = []
  for (const row of receipt.sessions) {
    const history = bad.has(row.targetId) ? null : inv.move.find((m) => m.id === row.id)
    if (history) landed.push({ by: row.targetId, history })
  }
  const requiredParents = new Set([...to.sessions, ...inv.move].map(row => desktopRecordOf(row).forkedFromSessionId).filter(Boolean))
  const gone = new Set()
  const blocked = new Set()
  const sourceRows = new Map()
  const targetRows = new Map()
  let liveWorkers = workers()
  const settled = new Map()
  const targetStable = async (target) => {
    if (!settled.has(target)) settled.set(target, await untouched(target, liveWorkers))
    return settled.get(target)
  }
  for (const { by, history } of landed) {
    for (const t of inv.targets) {
      if (gone.has(t) || requiredParents.has(t.record) || !t.transcript || !included(t, history)) continue
      const claim = ownership(t, liveWorkers)
      if (claim) {
        if (!blocked.has(t.session.file)) receipt.failed.push({ id: t.id, title: t.session.title, error: `${claim} kept in destination` })
        blocked.add(t.session.file)
        continue
      }
      if (!(await targetStable(t))) continue
      gone.add(t)
      const items = [t.session.file]
      plan.push({
        id: t.id,
        title: t.session.title,
        by,
        required: items,
        hashes: [[t.session.file, null]],
        trees: [],
        moved: items.map((p) => [p, path.join(dest, 'superseded', path.basename(p))])
      })
      targetRows.set(t.session.file, t)
    }
  }
  const stableTargets = []
  for (const target of inv.targets) if (!gone.has(target) && target.transcript && inv.sources.some((source) => included(source, target)) && await targetStable(target)) stableTargets.push(target)
  const carried = [...landed, ...stableTargets.map((history) => ({ by: history.id, history }))]
  const ready = new Map(owners(inv.sources, carried).map((row) => [row.s, row.owner]))
  const expected = new Set(owners(inv.sources, carrying(inv, landed, gone)).map((row) => row.s))
  let checkedSources = 0
  progress(report, 'retire', checkedSources, inv.sources.length)
  for (const s of inv.sources) {
    try {
      if (receipt.held?.some((held) => held.sources.some((source) => source.file === s.file))) continue
      const owner = ready.get(s)
      if (!owner) {
        if (expected.has(s)) receipt.failed.push({ id: s.id, title: s.title, error: 'destination changed since inventory, source kept', ...failureIdentity(s) })
        continue
      }
      const claim = retirementOwnership(inv, s, owner, liveWorkers)
      if (claim) {
        receipt.failed.push({ id: s.id, title: s.title, error: `${claim} kept in source`, ...failureIdentity(s) })
        continue
      }
      plan.push({ id: s.id, title: s.title, by: owner.by, source: true, required: [s.file], hashes: [[s.file, null]], moved: [[s.file, path.join(dest, 'sources', path.relative(paths.records, s.file))]] })
      sourceRows.set(s.file, s)
    } finally {
      progress(report, 'retire', ++checkedSources, inv.sources.length)
    }
  }
  const checks = plan.length * 4
  let checked = 0
  const advance = n => progress(report, 'finalize', checked += n, checks)
  report('finalize', 'preparing', { live: true, completed: 0, total: checks })
  const carriers = new Map(receipt.sessions.map((row) => [row.targetId, row]))
  for (const target of stableTargets) if (!carriers.has(target.id)) carriers.set(target.id, target)
  liveWorkers = workers()
  settled.clear()
  const invalid = new Set()
  const carrierChecks = new Map()
  for (const item of plan) {
    if (invalid.has(item.by)) continue
    const carrier = carriers.get(item.by)
    if (!carrierChecks.has(item.by)) carrierChecks.set(item.by, carrier?.targetId ? !(await targetChanges(carrier, liveWorkers, carrier.strategy !== 'rehome')).length : carrier ? await targetStable(carrier) : false)
    const valid = carrierChecks.get(item.by)
    if (!valid) invalid.add(item.by)
    advance(1)
  }
  if (invalid.size) {
    for (const id of invalid) receipt.failed.push({ id, title: 'destination', error: 'destination changed before retirement, source kept', ...failureIdentity({ members: plan.filter(item => item.by === id && item.source).map(item => sourceRows.get(item.moved[0][0])) }) })
    plan = plan.filter((item) => !invalid.has(item.by))
  }
  const readyPlan = []
  for (const item of plan) {
    const row = (item.source ? sourceRows : targetRows).get(item.moved[0][0])
    const unchanged = row && await untouched(row, liveWorkers, row.strategy !== 'rehome')
    if (!row || !unchanged) {
      receipt.failed.push({ id: item.id, title: item.title, error: `${item.source ? 'source' : 'destination'} changed before retirement, kept`, ...(item.source && row ? failureIdentity(row) : {}) })
    } else readyPlan.push(await snapshotPlan(item))
    advance(1)
  }
  plan = readyPlan
  if (!plan.length) return retained
  const root = path.dirname(dest)
  const retiringRows = items => items.flatMap(item => item.source ? [sourceRows.get(item.moved[0][0])] : [])
  const restoreItems = async items => {
    const blocked = await restoreProblems(items, root, true)
    if (blocked.length) throw new Error(`retirement rollback blocked: ${blocked.join(', ')}`)
    await restore(items, root)
  }
  try {
    const directories = new Set(plan.map(item => path.dirname(item.moved[0][0])))
    const parents = await parentReferences(directories, snapshots, check)
    const retiring = new Set(plan.map(item => item.moved[0][0]))
    const kept = [...parents.keys()].filter(file => !retiring.has(file))
    for (const file of kept) {
      const parent = parents.get(file)
      if (retiring.delete(parent)) kept.push(parent)
    }
    for (const item of plan) if (item.source && !retiring.has(item.moved[0][0])) retained.add(item.moved[0][0])
    plan = plan.filter(item => retiring.has(item.moved[0][0]))
    if (!plan.length) return retained
    const checkParents = async (parked = false) => {
      for (const [file, parent] of await parentReferences(directories, snapshots, check)) {
        if (retiring.has(parent) && (parked || !retiring.has(file))) throw new Error(`parent reference changed during retirement: ${file}`)
      }
    }
    const carrierSafe = async (id, live) => {
      const carrier = carriers.get(id)
      return carrier?.targetId ? !(await targetChanges(carrier, live, carrier.strategy !== 'rehome')).length : carrier ? await untouched(carrier, live, carrier.strategy !== 'rehome') : false
    }
    const groups = async (items, work) => {
      const done = []
      for (const group of Map.groupBy(items, item => item.by).values()) {
        try { await work(group); done.push(...group) }
        catch (error) {
          if (['MOVE_STALLED', 'RESTART_REOPENED'].includes(error.code)) throw error
          await restoreItems(group)
          receipt.failed.push({ id: group[0].id, title: group[0].title, error: error.message, ...failureIdentity({ members: retiringRows(group) }) })
        }
        advance(group.length)
      }
      return done
    }
    receipt.retiring = plan
    await save()
    check(true)
    await checkParents()
    const parkWorkers = workers()
    const parked = await groups(plan, group => park(group, async (item) => {
      check()
      if (!await carrierSafe(item.by, parkWorkers)) throw new Error(`destination changed during retirement: ${item.by}`)
      const carrier = carriers.get(item.by), carrierId = carrier?.targetId ?? carrier?.id
      if (carrierId && parkWorkers.has(carrierId.toLowerCase())) throw new Error(`running worker changed during retirement: ${item.id}`)
      const row = (item.source ? sourceRows : targetRows).get(item.moved[0][0])
      if (!row || !(await untouched(row, parkWorkers, row.strategy !== 'rehome'))) throw new Error(`${item.source ? 'source' : 'destination'} changed during retirement: ${item.id}`)
    }))
    check(true)
    const postWorkers = workers()
    plan = await groups(parked, async group => {
      if (!await carrierSafe(group[0].by, postWorkers)) throw new Error(`destination changed after retirement: ${group[0].by}`)
      for (const item of group.filter((entry) => entry.source)) {
        const row = sourceRows.get(item.moved[0][0])
        if (!row || !(await witnessed(row, postWorkers, row.strategy !== 'rehome'))) throw new Error(`source changed after retirement: ${item.id}`)
      }
    })
    await checkParents(true)
  } catch (error) {
    if (['MOVE_STALLED', 'RESTART_REOPENED'].includes(error.code)) throw error
    await restoreItems(plan)
    receipt.retiring = null
    receipt.failed.push({ id: null, title: 'retirement', error: error.message, ...failureIdentity({ members: retiringRows(plan) }) })
    await save()
    return retained
  }
  receipt.superseded = [...receipt.superseded, ...plan]
  receipt.retiring = null
  await save()
  return retained
}

const REMOTE_OPEN = new Set(['active', 'paused'])
const REMOTE_IDLE = new Set([
  'WORKER_STATUS_UNSPECIFIED', 'WORKER_STATUS_IDLE', 'WORKER_STATUS_DISCONNECTED',
  'idle', 'disconnected', 'stopped'
])
const remoteOpen = (session) => session?.connection_status === 'connected' || Array.isArray(session?.client_presence) && session.client_presence.length > 0
const remoteBusy = (session) => session?.connection_status !== 'disconnected' ||
  !Array.isArray(session?.client_presence) || session.client_presence.length > 0 ||
  !REMOTE_IDLE.has(session?.worker_status)
const remoteStateSha = (rows) => {
  const hash = createHash('sha256').update('[')
  let separator = ''
  for (const row of rows) if (['user', 'assistant'].includes(row.event_type) || row.event_type.startsWith('control_')) {
    hash.update(separator).update(stable(row))
    separator = ','
  }
  return hash.update(']').digest('hex')
}

function remoteActionsPending(session) {
  const metadata = session.external_metadata
  if (metadata != null && (typeof metadata !== 'object' || Array.isArray(metadata))) return true
  return [session.requires_action_details_list, metadata?.pending_action, metadata?.pending_actions].some((value) => {
    if (typeof value === 'string') { try { value = JSON.parse(value) } catch { return true } }
    return value != null && !(Array.isArray(value) && value.length === 0)
  })
}

function assertRemoteIdle(session) {
  if (!REMOTE_OPEN.has(session?.status)) throw new Error(`Remote Control status changed to ${session?.status ?? 'unknown'}`)
  if (remoteBusy(session)) throw Object.assign(new Error('Remote Control session is not proven disconnected and idle'), { code: remoteOpen(session) ? 'REMOTE_OPEN' : 'REMOTE_STATE_UNKNOWN' })
  if (remoteActionsPending(session)) throw new Error('Remote Control has pending actions or unreadable action state')
  if (!['string', 'number'].includes(typeof session.last_event_at)) throw new Error('Remote Control event marker is missing')
  return session.last_event_at
}

async function stableRemoteRows(cloud, id) {
  const before = await cloud.session(id)
  const marker = assertRemoteIdle(before)
  const rows = await cloud.eventRows(id)
  const after = await cloud.session(id)
  assertRemoteIdle(after)
  if (after.last_event_at !== marker) throw new Error('Remote Control history changed while reading')
  return { rows, marker, stateSha: remoteStateSha(rows), session: after }
}

async function waitRemote(cloud, id, statuses) {
  let current = null
  for (let attempt = 0; attempt < 12; attempt++) {
    current = await cloud.session(id)
    if (statuses.includes(current.status)) return current
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return current
}

const remoteReceipt = (match) => ({
  id: match.session.id,
  title: match.session.title,
  account: match.account.account,
  accountLabel: match.account.label,
  org: match.account.org,
  status: match.session.status,
  conversationSha: match.conversationSha,
  targetId: match.target.id,
  targetKind: match.target.kind,
  matchMode: match.target.matchMode,
  ...(match.target.artifactCounts ? { artifactCounts: match.target.artifactCounts } : {})
})

async function targetActivation(row, keepArchived = false) {
  const record = path.isAbsolute(row?.record ?? '') ? row.record : row?.session?.file
  const raw = record ? await readFile(record, 'utf8').catch(() => null) : null
  if (!raw) throw new Error('local target record is missing')
  const current = JSON.parse(raw)
  if (recordSemantic(current) !== row.recordSemantic) throw new Error('local target record changed before Remote Control archival')
  if (keepArchived || current.isArchived !== true) return null
  const after = { ...current, isArchived: false }
  const afterText = jsonText(after)
  return { record, beforeSha: sha(raw), beforeSemantic: recordSemantic(current), afterSha: sha(afterText), afterSemantic: recordSemantic(after), after }
}

async function applyActivation(activation, row) {
  if (!activation) return
  if (sha(await readFile(activation.record)) !== activation.beforeSha) throw new Error('local target record changed before activation')
  await saveText(activation.record, jsonText(activation.after))
  if (sha(await readFile(activation.record)) !== activation.afterSha) throw new Error('local target activation verification failed')
  row.recordSha = activation.afterSha
  row.recordSnapshot = recordSnapshot(activation.after)
  row.recordSemantic = activation.afterSemantic
  row.archived = false
  if (row.session) {
    row.session.record = activation.after
    row.session.archived = false
  }
  delete activation.after
}

async function activationProblems(receipt) {
  const problems = []
  for (const row of [...(receipt.remote ?? []), receipt.remotePending].filter(Boolean)) {
    const activation = row.activation
    if (!activation) continue
    const raw = await readFile(activation.record).catch(() => null)
    let unchanged = Boolean(raw)
    try {
      if (raw) unchanged = [activation.beforeSemantic, activation.afterSemantic].includes(recordSemantic(JSON.parse(raw)))
    } catch { unchanged = false }
    if (!unchanged) problems.push(`${row.title} | activated target record changed`)
  }
  return problems
}

async function restoreActivations(receipt) {
  for (const row of [...(receipt.remote ?? [])].reverse()) {
    const activation = row.activation
    if (!activation || !(await exists(activation.record))) continue
    const current = await readJson(activation.record)
    const semantic = recordSemantic(current)
    if (semantic === activation.beforeSemantic) continue
    if (semantic !== activation.afterSemantic) throw new Error('activated target record changed during Undo')
    await saveJson(activation.record, { ...current, isArchived: true })
  }
}

async function rollbackActivation(activation, row = null) {
  if (!activation) return
  const raw = await readFile(activation.record).catch(() => null)
  let current = null
  try { if (raw) current = JSON.parse(raw) } catch {}
  const semantic = current ? recordSemantic(current) : null
  if (![activation.beforeSemantic, activation.afterSemantic].includes(semantic)) throw new Error('activated target record changed during recovery')
  const restored = semantic === activation.afterSemantic ? { ...current, isArchived: true } : current
  const text = semantic === activation.afterSemantic ? jsonText(restored) : raw
  if (semantic === activation.afterSemantic) await saveText(activation.record, text)
  if (row) {
    row.recordSha = sha(text)
    row.recordSnapshot = recordSnapshot(restored)
    row.recordSemantic = recordSemantic(restored)
    row.archived = true
    if (row.session) {
      row.session.record = restored
      row.session.archived = true
    }
  }
}

function receiptCloudCheck(receipt, cloud) {
  return (receipt.cloudChecks ?? []).find((check) => sameAccount(check, cloud)) ?? null
}

function clearCloudAttempt(receipt, cloud, retain = () => false) {
  receipt.failed = (receipt.failed ?? []).filter((failure) => !cloudTagged(failure, cloud) || failure.blockedByLocal?.length || retain(failure))
  receipt.cloudError = null
  if (receipt.verification) {
    const retried = (receipt.verification.problems ?? []).some(problem => cloudTagged(problem, cloud))
    receipt.verification.problems = (receipt.verification.problems ?? []).filter((problem) => !cloudTagged(problem, cloud))
    receipt.verification.ok = receipt.verification.problems.length === 0 && (receipt.verification.ok !== false || retried)
  }
  const check = receiptCloudCheck(receipt, cloud)
  if (check) {
    check.status = 'pending'
    delete check.failures
    delete check.waiting
    delete check.later
    delete check.checkedAt
  }
  return check
}

function addCloudFailure(receipt, cloud, failure) {
  const check = receiptCloudCheck(receipt, cloud)
  if (failure.code === 'REMOTE_OPEN' && check) check.waiting = [...(check.waiting ?? []), { id: failure.id, title: failure.title, localId: failure.localId ?? null }]
  else receipt.failed.push(taggedCloudFailure(cloud, failure))
}

function finishCloudAttempt(receipt, cloud, later = [], waiting = [], options = {}) {
  const check = receiptCloudCheck(receipt, cloud)
  if (!check) return null
  const failures = receipt.failed.filter((failure) => cloudTagged(failure, cloud))
  const budget = memorySignature(options.memory ?? cloud.memory ?? operationMemory())
  const isolatedId = Object.hasOwn(options, 'isolatedId') ? options.isolatedId : cloud.isolatedId
  for (const failure of failures) {
    if (failure.code === 'CLOUD_MEMORY_BUDGET' && isolatedId !== undefined && remoteId(failure.id) === isolatedId) failure.code = 'CLOUD_BUDGET_LIMIT'
    if (['CLOUD_MEMORY_BUDGET', 'CLOUD_HISTORY_LIMIT', 'CLOUD_BUDGET_LIMIT', 'CLOUD_PARSER_LIMIT'].includes(failure.code)) {
      failure.limitEngine ??= artifactEngine()
      if (failure.code !== 'CLOUD_HISTORY_LIMIT') failure.limitBudget ??= budget
    }
  }
  const kept = keptCopy(receipt), open = failures.filter(row => !kept(row))
  check.attemptEngine = artifactEngine()
  check.attemptBudget = budget
  if (open.length && open.every(row => row.code === 'CLOUD_AUTH_PENDING')) check.authRetries = (check.authRetries ?? 0) + 1
  else delete check.authRetries
  check.waiting = [...new Map([...(check.waiting ?? []), ...waiting].map(row => [row.id, row])).values()]
  check.status = open.length ? open.every(row => row.blockedByLocal?.length) && !check.waiting.length ? 'blocked-local' : 'failed' : check.waiting.length ? 'waiting' : 'complete'
  check.checkedAt = new Date().toISOString()
  if (open.length) check.failures = open.map(({ id, title, error, code, limitEngine, limitBudget }) => ({ id, title, error, ...(code ? { code } : {}), ...(limitEngine ? { limitEngine } : {}), ...(limitBudget ? { limitBudget } : {}) }))
  else delete check.failures
  if (later.length) check.later = later
  else delete check.later
  return check
}

const cloudProgress = (receipt, cloud) => ({ moved: receipt.sessions.length, ...sourceProgress(cloud?.source) })

async function archiveCloud(inv, receipt, save, report = () => {}) {
  const matches = (inv.cloud?.matches ?? []).filter((match) => !match.target.failed)
  if (!matches.length) {
    if (!inv.deferredCloudSources?.length && (!inv.cloudRequested || inv.cloud?.checked)) progress(report, 'cloud', 0, 0)
    return
  }
  const cloud = inv.cloud.client
  const failedVerification = new Set(receipt.verification?.problems?.map((problem) => problem.id) ?? [])
  let archived = 0
  progress(report, 'cloud', archived, matches.length, cloudProgress(receipt, inv.cloud))
  for (const [index, match] of matches.entries()) {
    const row = match.target.kind === 'existing'
      ? match.target.row
      : receipt.sessions.find((session) => session.targetId === match.target.id)
    if (failedVerification.has(row?.targetId ?? match.target.id)) {
      addCloudFailure(receipt, inv.cloud, { id: match.session.id, title: match.session.title, error: 'local target failed verification, Remote Control source kept' })
      progress(report, 'cloud', ++archived, matches.length, cloudProgress(receipt, inv.cloud))
      continue
    }
    const liveWorkers = workers()
    const retained = match.target.retained
    const retainedUnchanged = async () => !retained || await mappedPath(retained.transcript).catch(() => null) === retained.canonicalTranscript &&
      await artifactStat(retained.canonicalTranscript).then(value => value.signature).catch(() => null) === retained.fingerprint &&
      await readRegular(retained.canonicalTranscript, retained.fingerprint).then(sha).catch(() => null) === retained.contentSha &&
      await mappedPath(retained.transcript).catch(() => null) === retained.canonicalTranscript
    const targetOkay = row?.targetId
      ? !(await targetChanges(row, liveWorkers, true)).length
      : row ? await untouched(row, liveWorkers) : false
    if (!targetOkay || !await retainedUnchanged()) {
      addCloudFailure(receipt, inv.cloud, { id: match.session.id, title: match.session.title, error: 'local target changed before Remote Control archival' })
      progress(report, 'cloud', ++archived, matches.length, cloudProgress(receipt, inv.cloud))
      continue
    }
    let lastEventAt = null, stateSha = null
    try {
      const current = await stableRemoteRows(cloud, match.session.id)
      lastEventAt = current.marker
      stateSha = current.stateSha
      const currentConversation = conversationFromRows(current.rows)
      if (sha(stable(currentConversation)) !== match.conversationSha) throw new Error('Remote Control history changed since inventory')
    } catch (error) {
      addCloudFailure(receipt, inv.cloud, { id: match.session.id, title: match.session.title, error: error.message, code: memoryErrorCode(error), localId: match.target.id })
      progress(report, 'cloud', ++archived, matches.length, cloudProgress(receipt, inv.cloud))
      continue
    }
    let activation
    try {
      activation = await targetActivation(row, match.target.kind === 'existing' && receipt.sessions.some(session => session.record === row.session?.file && !session.archived))
    } catch (error) {
      addCloudFailure(receipt, inv.cloud, { id: match.session.id, title: match.session.title, error: error.message, code: memoryErrorCode(error), localId: match.target.id })
      progress(report, 'cloud', ++archived, matches.length, cloudProgress(receipt, inv.cloud))
      continue
    }
    const pending = { ...remoteReceipt(match), lastEventAt, stateSha, activation }
    receipt.remotePending = pending
    await save()
    let attempted = false
    try {
      await applyActivation(pending.activation, row)
      await save()
      const current = await stableRemoteRows(cloud, pending.id)
      if (current.marker !== pending.lastEventAt) throw new Error('Remote Control history changed before archival')
      if (current.stateSha !== pending.stateSha) throw new Error('Remote Control history or input changed before archival')
      if (retained && (!await retainedUnchanged() || (row?.targetId ? (await targetChanges(row, workers(), true)).length : !await untouched(row, workers())))) throw new Error('Retained local history changed before Remote Control archival')
      if (match.target.matchMode === 'artifacts') {
        const events = remoteEvents(current.rows)
        if (sha(stable(events)) !== match.target.artifactSignature) throw artifactError('remote event identities changed before archival')
        const intact = row?.targetId ? !(await targetChanges(row, workers(), true)).length : await untouched(row, workers())
        if (!intact) throw artifactError('local target changed before archival')
        const proof = await supplementalCoverage(events, match.target.row, inv.cloud.artifacts)
        if (!proof || stable(proof.artifactCounts) !== stable(match.target.artifactCounts)) throw artifactError('the selected local artifacts no longer cover the remote history')
      }
      attempted = true
      await cloud.archive(pending.id)
      const after = await waitRemote(cloud, pending.id, ['archived'])
      if (after.status !== 'archived') throw new Error(`Remote Control archive verification returned ${after.status ?? 'unknown'}`)
      receipt.remote ??= []
      receipt.remote.push(pending)
      delete receipt.remotePending
      await save()
    } catch (error) {
      let rolledBack = false
      if (!attempted) {
        try {
          await rollbackActivation(pending.activation, row)
          delete receipt.remotePending
          rolledBack = true
        } catch {}
      }
      addCloudFailure(receipt, inv.cloud, { id: pending.id, title: pending.title, error: error.message, code: memoryErrorCode(error), localId: match.target.id })
      if (!rolledBack) {
        for (const skipped of matches.slice(index + 1)) addCloudFailure(receipt, inv.cloud, { id: skipped.session.id, title: skipped.session.title, error: 'not attempted while Remote Control recovery is pending' })
      }
      await save()
      if (!rolledBack) break
    }
    progress(report, 'cloud', ++archived, matches.length, cloudProgress(receipt, inv.cloud))
  }
  if (receipt.remote?.length) report('cloud', `${count(receipt.remote.length)} source mirrors archived`)
}

const cloudIdentity = async (paths, options) => {
  const active = options.active ?? await signedIn(paths, options.processes)
  return !options.active && active.state === 'unknown' && options.cloud && typeof options.cloud !== 'function' ? options.cloud : active
}
const cloudScope = (supplied, source) => !supplied || typeof supplied === 'function' || sameAccount(supplied, source)
const cloudAttemptAt = (receipt, source) => {
  const key = `${source.account}/${source.org}`, at = receipt.cloudAttempts?.[key] ?? 0
  return Number.isFinite(at) && at >= 0 ? at : 0
}
const unchangedLimit = (source, row, memory) => source.attemptEngine === artifactEngine() && (row.limitEngine ?? source.attemptEngine) === artifactEngine() &&
  (row.code === 'CLOUD_HISTORY_LIMIT' || source.attemptBudget === memorySignature(memory) && (row.limitBudget ?? source.attemptBudget) === memorySignature(memory))
const limitedFailure = (source, row, memory) => ['CLOUD_HISTORY_LIMIT', 'CLOUD_BUDGET_LIMIT', 'CLOUD_PARSER_LIMIT'].includes(row.code) && unchangedLimit(source, row, memory)
const budgetRetryRows = (source, memory) => [
  ...(source.waiting ?? []).filter(row => row.code === 'CLOUD_MEMORY_DEFERRED'),
  ...(source.failures ?? []).filter(row => row.code === 'CLOUD_MEMORY_BUDGET' && unchangedLimit(source, row, memory))
]
const historyLimited = (source, memory = operationMemory()) => !source?.waiting?.length && source?.failures?.length && source.failures.every(row => limitedFailure(source, row, memory))
const cloudRetryAt = (receipt, source, active, now = Date.now(), memory = operationMemory()) => {
  if (historyLimited(source, memory)) return null
  const last = cloudAttemptAt(receipt, source)
  const auth = source.failures?.length && source.failures.every(row => row.code === 'CLOUD_AUTH_PENDING')
  if (!last || last > now || auth && sameLogin(source, active) && active?.at && source.loginAt !== active.at) return now
  return last + (auth && (source.authRetries ?? 0) <= 2 ? 15_000 : 60_000)
}

async function sourceCloud(paths, source, supplied) {
  const cloud = typeof supplied === 'function' ? await supplied({ ...accountRef(source), label: accountLabel(source) }) : supplied ?? await cloudClient(paths, source)
  if (!sameAccount(cloud, source)) throw new Error(`Cloud client does not match the recorded source ${accountLabel(source)}`)
  return cloud
}

async function receiptCloud(receipt, paths, supplied) {
  const row = receipt.remotePending ?? receipt.remote?.[0]
  if (!row) return null
  return sourceCloud(paths, row, supplied)
}

async function restoreRemote(receipt, file, paths, options = {}) {
  if (!receipt.remoteUndoing?.length) return { problems: [], pending: [] }
  let restored = 0, error
  const problems = [], active = await cloudIdentity(paths, options)
  const sources = [...new Map(receipt.remoteUndoing.filter(row => sameLogin(row, active) && cloudScope(options.cloud, row)).map(row => [`${row.account}/${row.org}`, row])).values()]
  for (const source of sources) {
    let cloud
    try { cloud = await sourceCloud(paths, source, options.cloud) }
    catch (caught) { error = caught.message; continue }
    for (const row of receipt.remoteUndoing.filter(row => sameAccount(row, source))) {
      try {
        const current = await cloud.session(row.id)
        if (current.status === 'archived') await cloud.unarchive(row.id)
        const after = await waitRemote(cloud, row.id, ['active', 'paused'])
        if (!REMOTE_OPEN.has(after.status)) throw new Error(`Remote Control unarchive verification returned ${after.status ?? 'unknown'}`)
        receipt.remoteUndoing = receipt.remoteUndoing.filter((candidate) => candidate !== row)
        restored++
        await saveJson(file, receipt)
      } catch (caught) {
        problems.push(`${row.title} | ${caught.message}`)
      }
    }
  }
  if (!receipt.remoteUndoing.length) delete receipt.remoteUndoing
  await saveJson(file, receipt)
  return {
    problems,
    pending: [...new Set((receipt.remoteUndoing ?? []).map(loginLabel))],
    restored,
    ...(error ? { error } : {})
  }
}

const unitsOf = rows => {
  const keys = new Map(rows.flatMap(row => (row.members ?? [row]).map(member => [`${member.account.account}/${member.account.org}/${member.record.sessionId}`, row])))
  const root = new Map(rows.map(row => [row, row]))
  const find = row => root.get(row) === row ? row : find(root.get(row))
  for (const row of rows) for (const member of row.members ?? [row]) {
    const parent = keys.get(`${member.account.account}/${member.account.org}/${member.record.forkedFromSessionId}`)
    if (parent) root.set(find(row), find(parent))
  }
  return [...Map.groupBy(rows, find).values()]
}

const moveWeight = row => 2 * 1024 * 1024 + (Number(row.transcriptFingerprint?.split(':')[2]) || 0)

async function transfer(inv, to, paths, report, context = {}) {
  context = { ...context, at: context.existing?.receipt.at ?? context.at ?? stamp(), snapshots: new Map(), sources: inv.sources }
  const file = context.existing?.file ?? path.join(paths.state, `${context.at}.json`)
  if (context.restart) {
    const batches = new Map(), grouped = new Map()
    for (const family of new Set(inv.move.map(row => row.taskFamily).filter(Boolean))) {
      const pair = `${family.sourceFile}\n${family.targetFile}`
      let batch = batches.get(pair)
      if (!batch) {
        batch = { ...family, ids: [], recordIds: [], files: [], links: [], routes: [] }
        batches.set(pair, batch)
      }
      for (const key of ['ids', 'recordIds', 'files', 'links', 'routes']) batch[key].push(...family[key])
      grouped.set(family, batch)
    }
    for (const row of new Set([...inv.move, ...inv.sources])) if (grouped.has(row.taskFamily)) row.taskFamily = grouped.get(row.taskFamily)
  }
  const families = [...new Set(inv.move.map(row => row.taskFamily).filter(Boolean))]
  const firstCount = context.existing?.receipt.sessions.length ?? 0
  const firstSuperseded = context.existing?.receipt.superseded.length ?? 0
  const emptyCloud = { checked: false, matches: [], blocked: [], waiting: [], later: [] }
  const held = [...(inv.held ?? []), ...families.map(family => {
    const members = inv.sources.filter(row => row.taskFamily === family), row = members[0]
    return { id: row.id, record: row.file, recordId: row.record.sessionId, title: row.title, ...family.from, release: 'scheduler', workers: [],
      sources: members.map(member => ({ id: member.id, file: member.file, ...family.from })) }
  })]
  context.progressWork = { done: 0, total: inv.move.reduce((sum, row) => sum + moveWeight(row), 0) }
  const totals = { move: inv.move.length, verify: inv.move.length, retire: inv.sources.length }
  const completed = { move: 0, verify: 0, retire: 0 }, details = new Map()
  const unitReport = (final = false) => {
    const before = { ...completed }
    return (stage, text, extra) => {
      if (!extra?.live) { details.set(stage, text); return }
      if (Object.hasOwn(totals, stage)) {
        if (extra.total > 0) completed[stage] = before[stage] + extra.completed
        if (extra.completed !== undefined && (stage === 'move' ? extra.total > 0 : final)) progress(report, stage, completed[stage], totals[stage], { activity: stage, sourceId: extra.sourceId, sourceLabel: extra.sourceLabel, moved: extra.moved, workFraction: extra.workFraction })
      } else if (final) report(stage, text, extra)
    }
  }
  const blocked = async reason => {
    const receipt = await readReceipt(file)
    receipt.localRecovery = { ...receipt.localRecovery, blocked: reason }
    receipt.failed.push({ id: null, title: 'Unfinished move', error: reason, ...failureIdentity({ members: inv.sources.filter(row => !retiredFiles(receipt).has(row.file)) }) })
    await saveJson(file, receipt)
    return { file, receipt, summary: receiptSummary(receipt), code: 'LOCAL_RECOVERY_BLOCKED', recoveryRequired: true, ok: false, complete: false,
      reconciled: { title: 'Move recovery blocked', error: reason }, reason }
  }
  let result = context.existing
  const failed = [], orphans = []
  const attempt = async (unit, family, last, unitHeld, unitReporter = unitReport()) => {
    const existing = result?.file ? { file: result.file, receipt: result.receipt } : context.existing
    const files = unit.sources.map(row => row.file)
    unit.held = unitHeld ?? existing.receipt.held.filter(row => !row.sources.some(source => files.includes(source.file)))
    try {
      context.check?.(true)
      const next = await transferRecords(unit, to, paths, unitReporter, { ...context, existing, taskFamily: family, cloudMove: inv.cloudRequested })
      if (!last) failed.push(...next?.unwound ?? [])
      return next?.deferred || next?.file || !result?.file ? next : result
    } catch (error) {
      if (error.code === 'RESTART_REOPENED' || !context.restart && !family) throw error
      context.progress?.()
      const receipt = await readReceipt(file).catch(error => { if (error.code !== 'ENOENT') throw error; return null })
      if (!last) failed.push(...files)
      const failure = { id: null, title: family ? 'Scheduled task family' : 'Unfinished move', error: error.message, ...failureIdentity({ members: unit.sources }) }
      if (!receipt) {
        orphans.push(...inventoryFailures(unit), failure)
        return result
      }
      const failures = [...receipt.failed], cloudChecks = structuredClone(receipt.cloudChecks), checkpoint = receipt.appendCheckpoint ?? { sessions: 0, superseded: 0 }
      let after = receipt
      if (needsRecovery(receipt)) {
        report('rollback', 'Restoring unfinished work before continuing', { live: true })
        receipt.localRecovery = { rollback: receipt.localRecovery?.rollback ?? randomUUID() }
        await saveJson(file, receipt)
        let recovered
        try { recovered = await reconcileFiles(paths, { receiptFile: file, inspect: inv.inspect, check: context.check }) }
        catch (recovery) { return blocked(recovery.message) }
        after = await readReceipt(file)
        if (needsRecovery(after) || (after.retained?.length ?? 0) > (receipt.retained?.length ?? 0)) return blocked(needsRecovery(after) && recovered?.error || 'Unfinished work could not be restored consistently')
        if (after.sessions.length !== checkpoint.sessions || after.superseded.length !== checkpoint.superseded) return blocked('Unfinished placement was not fully restored')
        Object.assign(after, { failed: failures, cloudChecks, held: (after.held ?? []).flatMap(row => {
          const sources = row.sources.filter(source => !files.includes(source.file))
          return sources.length ? [{ ...row, sources }] : []
        }) })
        delete after.localRecovery
      }
      after.failed.push(failure)
      await saveJson(file, after)
      return { file, receipt: after, ok: false }
    }
  }
  const regular = { ...inv, cloud: families.length ? emptyCloud : inv.cloud, move: inv.move.filter(row => !row.taskFamily), sources: inv.sources.filter(row => !row.taskFamily) }
  if (!families.length || !context.existing || regular.move.length || regular.sources.length || regular.blocked.length || regular.unreadable.length || regular.rejected.length) {
    result = await attempt(regular, null, false, held, families.length ? unitReport() : report)
  }
  if (result?.deferred || result?.recoveryRequired) return result
  for (const family of families) {
    const unit = { ...inv, move: inv.move.filter(row => row.taskFamily === family), sources: inv.sources.filter(row => row.taskFamily === family),
      there: [], blocked: [], unreadable: [], rejected: [], cloud: emptyCloud, cloudRequested: false }
    if (!result?.file && !context.existing) Object.assign(unit, { blocked: inv.blocked, unreadable: inv.unreadable, rejected: inv.rejected })
    result = await attempt(unit, family, false, result?.file || context.existing ? null : held.filter(row => !row.sources.some(source => family.files.includes(source.file))))
    if (result?.deferred || result?.recoveryRequired) return result
  }
  if (failed.length && result?.file) {
    report('recovery', 'Retrying unfinished sessions once', { live: true })
    const all = await accounts(paths), target = all.find(row => sameAccount(row, to))
    if (!target) return blocked('The destination account disappeared during recovery')
    const retrying = new Set(failed)
    const sources = all.filter(row => inv.fromAccounts.some(source => sameAccount(row, source))).map(row => ({ ...row,
      sessions: row.sessions.filter(session => retrying.has(session.file)), unreadable: row.unreadable.filter(file => retrying.has(file)) }))
    const next = await inventory(sources, target, paths, report, { inspect: inv.inspect, processes: inv.inspect(), check: context.check })
    context = { ...context, sources: next.sources }
    const covered = new Set([...next.sources, ...next.rejected, ...next.unreadable].map(row => desktopFileOf(row)).filter(file => retrying.has(file)))
    result.receipt.failed = [...result.receipt.failed.filter(row => row.cloudAccount || !row.sources?.length || row.sources.some(source => !covered.has(source.file))), ...inventoryFailures(next)]
    const units = [...unitsOf([...next.move, ...next.there].filter(row => !row.taskFamily)).map(rows => [rows, null]),
      ...[...new Set(next.move.map(row => row.taskFamily).filter(Boolean))].map(family => [next.move.filter(row => row.taskFamily === family), family])]
    for (const [rows, family] of units) {
      const members = rows.flatMap(row => row.members ?? [row])
      result = await attempt({ ...next, move: rows.filter(row => next.move.includes(row)), there: rows.filter(row => next.there.includes(row)),
        sources: next.sources.filter(row => family ? row.taskFamily === family : members.includes(row)), blocked: [], unreadable: [], rejected: [], cloud: emptyCloud, cloudRequested: false }, family, true)
      if (result?.deferred || result?.recoveryRequired) return result
    }
    const exhausted = receiptSummary(result.receipt).notMoved.filter(row => retrying.has(row.file)).map(localFailureKey)
    if (exhausted.length) {
      if (!result.receipt.localStopped || Array.isArray(result.receipt.localStoppedKeys)) result.receipt.localStoppedKeys = [...new Set([...(result.receipt.localStoppedKeys ?? []), ...exhausted])]
      result.receipt.localStopped = true
    }
    await saveJson(result.file, result.receipt)
  }
  const receipt = result?.receipt
  if (receipt && !context.existing && !receipt.sessions.length && !receipt.superseded.length && !receipt.remote.length && !receipt.held?.length && !openCloudChecks(receipt).length &&
    !await exists(path.join(paths.state, 'quarantine', context.at, 'failed'))) {
    if (result.file) await rm(result.file, { force: true })
    return { file: null, receipt, summary: receiptSummary(receipt), ok: receiptOkay(receipt), validationOnly: true }
  }
  if (!result?.file) {
    const refused = { failed: orphans, sessions: [], superseded: [], verification: { ok: true, problems: [] } }
    return orphans.length ? { receipt: refused, summary: receiptSummary(refused), file: null, ok: false, validationOnly: true } : result
  }
  if (!families.length && !failed.length) return result
  if (inv.cloud?.checked && families.length) {
    result = await transferRecords({ ...inv, move: [], sources: [], targets: [], there: [], blocked: [], unreadable: [], rejected: [], held: result.receipt.held },
      to, paths, unitReport(true), { ...context, existing: { file, receipt }, wholeOperation: true })
  } else if (families.length) for (const phase of ['verify', 'retire']) progress(report, phase, completed[phase], totals[phase])
  for (const [stage, text] of details) report(stage, text)
  if (inv.cloudRequested && (!context.existing || context.refreshCloudChecks)) {
    const current = await accounts(paths)
    receipt.cloudChecks = retainedCloudChecks(receipt, inv, current)
    await saveJson(result.file, receipt)
  }
  const pendingCloud = openCloudChecks(receipt).length
  return { ...result, summary: receiptSummary(receipt), ok: receiptOkay(receipt), complete: !pendingCloud && localComplete(receipt), pendingCloud,
    pendingLabels: cloudCheckLabels(receipt), held: receipt.held, added: receipt.sessions.length - firstCount,
    targetChanged: receipt.sessions.length > firstCount || receipt.superseded.slice(firstSuperseded).some(row => !row.source), problems: receipt.verification?.problems ?? [] }
}

async function transferRecords(inv, to, paths, report, context = {}) {
  context.check?.(true)
  if (context.restart && inv.cloud?.checked) throw new Error('Cloud work cannot run inside the restart window')
  const deferred = await deferredWorkflow(paths)
  if (deferred && context.existing?.file !== deferred.file) return { deferred, ok: false, complete: false, pendingCloud: deferred.mode === 'cloud' ? deferred.sources.length : 0 }
  const started = Date.now()
  const startedAt = inv.requestedAt ?? new Date(started).toISOString()
  const at = context.existing?.receipt.at ?? context.at ?? stamp()
  const held = inv.held ?? []
  const heldFiles = new Set(held.flatMap(row => row.sources.map(source => source.file)))
  const unheldFailures = row => {
    const pendingScan = !context.restart && row.error === SIDECARS_CHANGED
    if (row.cloudAccount || !row.sources?.length || !pendingScan && ![WORKER_OWNS, PARENT_MISSING, SCHEDULER_OWNS].includes(row.error)) return [row]
    const sources = row.sources.filter(source => !heldFiles.has(source.file))
    return sources.length ? [{ ...row, sources }] : []
  }
  const initialFailures = inventoryFailures(inv).flatMap(unheldFailures)
  const receipt = context.existing?.receipt ?? {
    at,
    writer: VERSION,
    ...(context.cloudMove ? { phoneNames: { since: started, checked: [] } } : {}),
    startedAt,
    from: inv.from,
    to: to.label,
    fromAccounts: inv.fromAccounts ?? [],
    toAccount: inv.toAccount ?? accountRef(to),
    cloudChecks: inv.cloudRequested ? [...new Map([...(inv.cloudCheckAccounts ?? inv.fromAccounts ?? []), ...(inv.deferredCloudSources ?? [])].map((account) => [`${account.account}/${account.org}`, { ...account, status: 'pending' }])).values()] : [],
    cloudError: inv.cloudError || null,
    cloudLinks: sourceCloudLinks([...inv.move, ...inv.there]),
    sessions: [],
    remote: [],
    failed: initialFailures,
    superseded: [],
    finalizing: true,
    ...(context.restart ? { restart: context.restart } : {})
  }
  const file = path.join(paths.state, `${at}.json`)
  if (context.existing) {
    receipt.appendCheckpoint = { sessions: receipt.sessions.length, superseded: receipt.superseded.length, taskTransfers: receipt.taskTransfers?.length ?? 0, verification: receipt.verification, held: receipt.held }
    const retryKeys = new Set([...inv.move, ...inv.there].flatMap(row => failureIdentity(row).sources.map(localFailureKey)))
    receipt.failed = receipt.failed.flatMap(row => {
      if (row.retained || row.cloudAccount || !row.sources?.length) return [row]
      const sources = row.sources.filter(source => !retryKeys.has(localFailureKey(source)))
      return sources.length ? [{ ...row, sources }] : []
    })
    receipt.failed.push(...initialFailures)
    receipt.finalizing = true
    const links = sourceCloudLinks([...inv.move, ...inv.there])
    for (const source of inv.cloudCheckAccounts ?? []) {
      const check = receiptCloudCheck(receipt, source)
      if (!check) {
        if (inv.cloudRequested) receipt.cloudChecks.push({ ...source, status: 'pending' })
      } else if (check.status !== 'cancelled') {
        const ids = source.sessionIds ?? linkedCloudIds(links, source)
        const prior = check.sessionIds ?? linkedCloudIds(receipt.cloudLinks, source)
        if (check.status === 'complete' && ids.some(id => !prior.includes(id))) clearCloudAttempt(receipt, source)
        if (check.sessionIds) check.sessionIds = [...new Set([...check.sessionIds, ...ids])]
      }
    }
    receipt.cloudLinks.push(...links)
  }
  receipt.held = held
  const previousCount = receipt.sessions.length
  const previousSuperseded = receipt.superseded.length
  const save = () => { if (!context.restart) context.check?.(); return saveJson(file, receipt) }
  const family = context.taskFamily
  if (family) {
    const source = (await taskSessions(family.sourceFile)).registry
    const target = (await taskSessions(family.targetFile)).registry
    const tasks = (source?.scheduledTasks ?? []).filter(task => family.ids.includes(task.id))
    if (stable(tasks.map(task => [task.id, task.notifySessionId ?? null]).sort()) !== stable(family.routes.toSorted())) throw new Error('scheduled task family changed since inventory')
    const state = taskState(source, family.ids), targetState = taskState(target, family.ids)
    if (taskStateConflict(state, targetState)) throw new Error('target scheduled task state collision')
    const transfer = { ...family, tasks, state, targetState, targetStateFields: TASK_STATE_KEYS.filter(key => Object.hasOwn(target ?? {}, key)),
      replaced: (target?.scheduledTasks ?? []).flatMap((task, index) => family.ids.includes(task.id) ? [{ task, index, state: taskState(target, [task.id]), stateFields: TASK_STATE_KEYS.filter(key => Object.hasOwn(target, key)) }] : []),
      sourceOrder: (source?.scheduledTasks ?? []).map(task => task.id), targetExisted: target !== null, targetHadTasks: Object.hasOwn(target ?? {}, 'scheduledTasks') }
    const problems = await taskTransferProblems([transfer], paths, inv.inspect, true, context.check, context.snapshots)
    if (problems.length) throw new Error(problems.join(', '))
    family.replaced = transfer.replaced
    receipt.taskTransfers = [...(receipt.taskTransfers ?? []), transfer]
    await save()
    await writeTaskRegistrations([transfer], 'source', false, paths, inv.inspect, context.check, context.snapshots)
    for (const row of inv.sources) row.taskOwned = false
  }
  const rehomeGuard = { workers: workers(inv.inspect()), inspect: inv.inspect, sources: [...new Set([...context.sources ?? inv.sources, ...inv.move, ...inv.move.flatMap(s => s.members ?? [])])], targets: inv.targets, taskSessions: new Map(), created: new Map(), check: context.check }
  for (const file of new Set([...inv.move.map((row) => row.account.taskFile), to.taskFile])) {
    rehomeGuard.taskSessions.set(file, await taskSessions(file))
  }
  const landedRecordIds = new Set(to.sessions.map((session) => session.record.sessionId).filter(Boolean))
  const work = context.progressWork
  const placement = (count, bytes = 0) => progress(report, 'move', count, inv.move.length,
    { workFraction: work.total ? Math.min(1, (work.done + bytes) / work.total) : 0 })
  placement(0)
  const journal = inv.move.length ? await placementJournal(file, receipt, context.restart ? undefined : context.check) : null
  try {
    for (const [i, s] of inv.move.entries()) {
      context.check?.()
      rehomeGuard.onRead = bytes => placement(i, bytes)
      const targetId = s.id
      const made = [path.join(to.dir, path.basename(s.file))]
      receipt.pending = { strategy: 'rehome', id: s.id, title: s.title, targetId, made, recordSha: null, creationRequired: true }
      await journal.save()
      try {
        if (s.record.forkedFromSessionId && !landedRecordIds.has(s.record.forkedFromSessionId)) throw new Error('parent Desktop record did not move')
        const row = await rehomeOne(s, to, async (patch, durable) => { Object.assign(receipt.pending, patch); await journal.save(durable) }, rehomeGuard)
        receipt.sessions.push(row)
        if (row.targetRecordId) landedRecordIds.add(row.targetRecordId)
      } catch (error) {
        if (error.code === 'JOURNAL_WRITE' || ['MOVE_STALLED', 'RESTART_REOPENED'].includes(error.code)) throw error
        if (receipt.pending.bridgeAppend) {
          try { await restoreBridge(receipt.pending, () => journal.save(true), inv.inspect, false, false) }
          catch (recovery) { throw bridgeError(`${error.message}. ${recovery.message}`) }
        }
        const raw = await readFile(made[0]).catch(() => null)
        const created = rehomeGuard.created.get(made[0])
        const found = await stat(made[0]).catch(() => null)
        if (raw && created && found?.dev === created.dev && found?.ino === created.ino) {
          if (sha(raw) !== receipt.pending.recordSha) throw error
          await quarantine(made, path.join(paths.state, 'quarantine', at, 'failed'))
        }
        receipt.failed.push({ id: s.id, title: s.title, error: error.message, ...failureIdentity(s) })
      }
      receipt.pending = null
      await journal.save()
      work.done += moveWeight(s)
      placement(i + 1)
    }
  } finally { await journal?.close() }
  await journal?.compact()
  context.check?.(true)
  const { ok, lines, problems } = await verify(receipt.sessions.slice(previousCount), inv.move, report, context.check)
  const priorProblems = context.existing ? receipt.appendCheckpoint.verification?.problems ?? [] : []
  receipt.verification = { ok: ok && receipt.appendCheckpoint?.verification?.ok !== false && !priorProblems.length, problems: [...priorProblems, ...problems] }
  await save()
  if (family) {
    const problems = await taskTransferProblems(recoveryFamilies(receipt), paths, inv.inspect, true, context.check, context.snapshots)
    if (problems.length) throw new Error(problems.join(', '))
  }
  const retained = await retire(inv, to, receipt, paths, at, problems, save, report, context.check, context.snapshots)
  const unwound = []
  if (family) {
    const retired = retiredFiles(receipt)
    if (!ok || inv.sources.some(source => !retired.has(source.file))) throw new Error('scheduled task family did not move completely')
    const transfers = receipt.taskTransfers.filter(row => row.key === family.key)
    await writeTaskRegistrations(transfers, 'target', true, paths, inv.inspect, context.check, context.snapshots)
    const tasks = transfers[0].tasks
    const liveWorkers = workers(inv.inspect())
    for (const row of receipt.sessions.filter(row => row.taskFamily === family.key)) {
      row.taskOwned = tasks.some(task => task.notifySessionId === row.targetRecordId)
      context.check?.()
      if ((await targetChanges(row, liveWorkers, false)).length) throw new Error('scheduled task family target changed during publication')
    }
    const taskProblems = await taskTransferProblems(transfers, paths, inv.inspect, false, context.check, context.snapshots)
    if (taskProblems.length) throw new Error(taskProblems.join(', '))
  } else {
    const retired = retiredFiles(receipt), liveWorkers = workers(inv.inspect())
    const units = unitsOf([...inv.move, ...inv.there]).filter(rows => rows.some(row => inv.move.includes(row)) &&
      !rows.flatMap(row => row.members ?? [row]).every(member => retired.has(member.file) || heldFiles.has(member.file) || retained.has(member.file)))
    if (units.length) {
      receipt.localRecovery = { rollback: randomUUID() }
      await save()
    }
    const failedDirectory = path.join(paths.state, 'quarantine', at, 'failed', receipt.localRecovery?.rollback ?? '')
    for (const rows of units) {
      const ids = new Set(rows.map(row => row.id)), unitFiles = new Set(rows.flatMap(row => row.members ?? [row]).map(member => member.file))
      const items = receipt.superseded.slice(previousSuperseded).filter(item => item.source ? unitFiles.has(item.moved[0][0]) : ids.has(item.by))
      await restore(items, path.join(paths.state, 'quarantine'))
      receipt.superseded = receipt.superseded.filter(item => !items.includes(item))
      const kept = new Set()
      for (const row of receipt.sessions.slice(previousCount).filter(row => ids.has(row.id))) {
        const changes = await rollbackTarget(row, failedDirectory, liveWorkers, () => restoreBridge(row, save, inv.inspect))
        if (changes.length) {
          kept.add(row.id)
          receipt.failed.push({ id: row.id, title: row.title, error: `changed after placement, left in place: ${changes.join(', ')}` })
        } else receipt.sessions = receipt.sessions.filter(session => session !== row)
        await save()
      }
      const members = rows.filter(row => !kept.has(row.id)).flatMap(row => row.members ?? [row]), files = new Set(members.map(member => member.file))
      const checks = receipt.verification.problems.filter(problem => ids.has(problem.id)).map(problem => problem.check)
      receipt.verification.problems = receipt.verification.problems.filter(problem => !ids.has(problem.id))
      const error = receipt.failed.findLast(row => row.sources?.some(source => files.has(source.file)))?.error ?? (checks.length ? `${checks.join(', ')} changed during the move` : 'the move did not complete')
      const covered = new Set(receipt.failed.flatMap(row => row.sources ?? []).map(source => source.file))
      const rest = members.filter(member => !covered.has(member.file))
      if (rest.length) receipt.failed.push({ id: rest[0].id, title: rest[0].title, error, ...failureIdentity({ members: rest }) })
      unwound.push(...files)
      await save()
    }
    if (units.length) delete receipt.localRecovery
    if (unwound.length) receipt.verification.ok = !receipt.verification.problems.length && receipt.appendCheckpoint?.verification?.ok !== false
  }
  const done = receipt.sessions.length
  if (inv.cloudRequested) {
    const current = await accounts(paths)
    const actual = receipt.fromAccounts.filter((source) => localCloudPending(current.find((account) => sameAccount(account, source))))
    if (!context.existing || context.refreshCloudChecks) receipt.cloudChecks = retainedCloudChecks(receipt, inv, current)
    for (const source of actual) if (!receipt.cloudChecks.some((check) => sameAccount(check, source))) receipt.cloudChecks.push({ ...source, status: 'pending' })
  }
  context.check?.(true)
  receipt.finalizing = false
  delete receipt.appendCheckpoint
  delete receipt.cloudAttempts
  receipt.failed = receipt.failed.flatMap(unheldFailures)
  if (Array.isArray(receipt.localStoppedKeys)) {
    const remaining = new Set(receiptSummary(receipt).notMoved.map(localFailureKey))
    receipt.localStoppedKeys = receipt.localStoppedKeys.filter(key => remaining.has(key))
  }
  if (receipt.localStopped && !stoppedWithWork(receipt)) { delete receipt.localStopped; delete receipt.localStoppedKeys }
  await save()
  context.sessionProgress?.(receipt)
  if (inv.move.length || context.wholeOperation) {
    const rehomed = receipt.sessions.filter((row) => row.strategy === 'rehome').length
    report('move', [
      `${count(done)} ${receipt.verification.ok ? '✓' : 'need verification'}`,
      `${count(receipt.sessions.reduce((n, row) => n + row.events, 0))} events`,
      rehomed ? `${count(rehomed)} zero-copy` : null,
      receipt.failed.length ? `${receipt.failed.length} failed` : null
    ].filter(Boolean).join(' | '))
    if (receipt.verification.ok) report('sidecars', `${count(receipt.sessions.reduce((n, r) => n + r.sidecars.count, 0))} files | unchanged ✓`)
  }
  await archiveCloud(inv, receipt, save, report)
  if (inv.cloud?.checked) finishCloudAttempt(receipt, inv.cloud, inv.cloud.later, inv.cloud.waiting)
  await projectLocalFailures(receipt, paths)
  if (inv.cloud?.later.length) report('later', inv.cloud.later.map((row) => row.title).join('\n'))
  const retired = retiredCount(receipt)
  const superseded = receipt.superseded.length - retired
  const pendingCloud = openCloudChecks(receipt).length
  if (pendingCloud) report('pending', quantity(pendingCloud, 'source cloud check'))
  if (!done && !unwound.length && !receipt.superseded.length && !receipt.remote.length && !receipt.remotePending && !pendingCloud && !receipt.held?.length && !receipt.failed.some(row => row.blockedByLocal?.length)) {
    await rm(file, { force: true })
    return receipt.failed.length ? { file: null, receipt, summary: receiptSummary(receipt), checks: [], problems, ok: receiptOkay(receipt), validationOnly: true } : null
  }
  await save()
  if (receipt.sessions.length) {
    const archived = receipt.sessions.filter((r) => r.archived).length
    report('desktop', [
      `${count(done)} records`,
      `${count(archived)} archived`,
      `${count(done - archived)} active`,
      superseded ? `${count(superseded)} superseded` : null
    ].filter(Boolean).join(' | '))
    report('verify', [...lines, `${Math.round((Date.now() - started) / 1000)}s`].join(' | '))
  }
  if (retired) report('retired', `${count(retired)} source records → quarantine | chat messages unchanged`)
  const resultOkay = receiptOkay(receipt)
  const newerCloud = receipt.cloudChecks.reduce((total, check) => total + (check.later?.length ?? 0), 0)
  return { file, receipt, unwound, summary: receiptSummary(receipt), checks: lines, problems: receipt.verification.problems, ok: resultOkay, complete: pendingCloud === 0 && localComplete(receipt), added: receipt.sessions.length - previousCount, targetChanged: receipt.sessions.length > previousCount || receipt.superseded.slice(previousSuperseded).some((row) => !row.source), held: receipt.held, pendingCloud, pendingLabels: cloudCheckLabels(receipt), newerCloud, cloudChecked: inv.cloud?.checked ? 1 : 0 }
}

export function finishPending(paths, options = {}) {
  return locked(paths, async () => {
    const latest = await latestReceipt(paths)
    if (!latest) return { nothing: true, ok: true, complete: true, pendingCloud: 0 }
    if (options.receiptFile && latest.file !== options.receiptFile) return { nothing: true, ok: true }
    if (latest.corrupt || needsRecovery(latest.receipt)) {
      if ((options.automatic || options.background) && (latest.receipt?.undoing || latest.receipt?.remoteUndoing?.length)) {
        await reconcile(paths, options)
        return { pending: true, ok: true, complete: false }
      }
      const reconciled = await reconcile(paths, options)
      if (reconciled?.undo) return { ...reconciled.undo, ok: true, complete: true, pendingCloud: 0, pendingUndo: [] }
      if (reconciled?.pendingUndo) return { receipt: reconciled.receipt, ok: true, complete: false, pendingCloud: 0, pendingUndo: reconciled.pendingUndo, remoteRestored: reconciled.remoteRestored ?? 0 }
      return { reconciled, recoveryRequired: true, ok: false, complete: false }
    }
    const { file, receipt } = latest
    const outstanding = openCloudChecks(receipt)
    if (!outstanding.length) {
      if (latest.projected) await saveJson(file, receipt)
      const ok = finishOkay(receipt), complete = localComplete(receipt)
      const nothing = ok && complete
      return { nothing, receipt, file, summary: receiptSummary(receipt), ok, complete, pendingCloud: 0, failed: (receipt.failed ?? []).filter(row => row.cloudAccount ? actionableCloudFailure(receipt, row) : nothing),
        notMoved: nothing ? [] : (receipt.failed ?? []).filter(row => !row.cloudAccount), problems: receipt.verification?.problems ?? [],
        reason: receipt.verification?.ok === false && !receipt.verification.problems?.length ? 'The previous move failed verification' : undefined }
    }
    const active = await cloudIdentity(paths, options), now = Date.now(), memory = selectedMemory(options)
    const table = options.automatic ? options.processes ?? processTable(paths.claudeApp) : []
    const eligible = outstanding.filter(source => sameLogin(source, active) && cloudScope(options.cloud, source))
    const check = eligible.filter(source => !options.automatic ||
      (typeof options.automatic !== 'object' || sameAccount(source, options.automatic)) &&
      cloudRetryAt(receipt, source, active, now, memory) !== null && now >= cloudRetryAt(receipt, source, active, now, memory) &&
      (!canRestartWaiting({ cloudChecks: [source] }, table) || budgetRetryRows(source, memory).length)).sort((a, b) => cloudAttemptAt(receipt, a) - cloudAttemptAt(receipt, b))[0]
    if (!check) {
      if (options.automatic || eligible.length || outstanding.some(source => sameLogin(source, active))) return { pending: true, ok: true, complete: false }
      throw new Error(`sign Claude Desktop into ${[...new Set(outstanding.map(loginLabel))].join(' or ')}`)
    }
    const report = (stage, text, extra = {}) => options.report?.(stage, text, { ...sourceProgress(check), ...extra })
    const retryRows = options.automatic ? budgetRetryRows(check, memory) : []
    const budgetRetry = retryRows.length ? [...new Set(retryRows.map(row => remoteId(row.id)).filter(Boolean))] : null
    const serial = Boolean(budgetRetry)
    const kept = keptCopy(receipt)
    const preserved = new Set(receipt.failed.filter(row => cloudTagged(row, check) && (kept(row) || options.automatic && limitedFailure(check, row, memory))))
    if (active.at && check.loginAt !== active.at) check.authRetries = 0
    check.loginAt = active.at ?? null
    receipt.cloudAttempts = { ...receipt.cloudAttempts, [`${check.account}/${check.org}`]: now }
    clearCloudAttempt(receipt, check, row => preserved.has(row))
    await saveJson(file, receipt)
    let cloud, to, inv
    try {
      cloud = await sourceCloud(paths, check, options.cloud)
      const all = await accounts(paths, options.processes)
      const source = all.find(account => sameAccount(account, check))
      to = all.find(account => sameAccount(account, receipt.toAccount))
      if (!source) throw new Error(`${check.label} is no longer available`)
      if (!to) throw new Error(`${receipt.to} is no longer available`)
      const cloudSource = { ...source, sessions: [], unreadable: [] }
      const cloudBridgeIds = new Map()
      const links = (receipt.cloudLinks ?? []).filter((row) => sameAccount(row, cloud))
      for (const row of links) {
        cloudBridgeIds.set(row.targetId, [...new Set([...(cloudBridgeIds.get(row.targetId) ?? []), ...row.bridgeIds])])
      }
      const cloudExcludedIds = new Set(receipt.failed.filter(row => cloudTagged(row, cloud) && (row.blockedByLocal?.length || preserved.has(row))).map(row => remoteId(row.id)).filter(Boolean))
      inv = await inventory([cloudSource], to, paths, report, { cloud, memory, serial, budgetRetry, cloudRequested: true, cloudTargetOnly: true, cloudCutoff: receipt.startedAt, cloudBridgeIds, cloudSessionIds: check.sessionIds ? new Set(check.sessionIds) : null, cloudExcludedIds, writeCache: true, automatic: Boolean(options.automatic), artifactLimit: options.artifactLimit, processes: options.processes })
    } catch (error) {
      addCloudFailure(receipt, check, { id: error.budgetWork?.id ?? null, title: check.label, error: error.message, code: memoryErrorCode(error) })
      finishCloudAttempt(receipt, check, [], error.budgetWork?.waiting ?? [], { memory, isolatedId: error.budgetWork?.id ?? (budgetRetry ? null : undefined) })
      await saveJson(file, receipt)
      const failed = receipt.failed.filter(failure => actionableCloudFailure(receipt, failure))
      return { file, receipt, summary: receiptSummary(receipt), ok: false, complete: false, pendingCloud: openCloudChecks(receipt).length, pendingLabels: cloudCheckLabels(receipt), failed }
    }
    for (const blocked of inv.cloud?.blocked ?? []) addCloudFailure(receipt, cloud, inventoryFailure(blocked))
    if (inv.cloud?.later.length) report('later', inv.cloud.later.map((row) => row.title).join('\n'))
    const save = () => saveJson(file, receipt)
    const beforeRemote = receipt.remote.length
    await archiveCloud(inv, receipt, save, report)
    finishCloudAttempt(receipt, cloud, inv.cloud.later, inv.cloud.waiting, { memory, isolatedId: inv.cloud.isolatedId })
    await projectLocalFailures(receipt, paths)
    await save()
    const completedRemote = receipt.remote.slice(beforeRemote)
    const pendingCloud = openCloudChecks(receipt).length
    const failed = receipt.failed.filter(failure => actionableCloudFailure(receipt, failure))
    const ok = finishOkay(receipt)
    return {
      file,
      receipt,
      summary: receiptSummary(receipt),
      ok,
      complete: pendingCloud === 0 && localComplete(receipt),
      pendingCloud,
      pendingLabels: cloudCheckLabels(receipt),
      cloudArchived: completedRemote.length,
      cloudChecked: 1,
      checkedAccount: accountRef(check),
      newerCloud: inv.cloud.later.length,
      failed,
      notMoved: receipt.failed.filter(failure => !failure.cloudAccount),
      problems: receipt.verification?.problems ?? [],
      reason: receipt.verification?.ok === false && !receipt.verification.problems?.length ? 'The previous move failed verification' : undefined,
      restart: completedRemote.length > 0
    }
  })
}

export function keepLocal(paths, options = {}) {
  return locked(paths, async () => {
    const recovery = await recoveryPending(paths)
    if (recovery) return { recoveryRequired: true, recovery }
    const latest = await latestReceipt(paths)
    if (!latest) return { nothing: true }
    const { file, receipt } = latest
    const available = openCloudChecks(receipt)
    const checks = options.checks?.length ? available.filter(check => options.checks.includes(cloudCancelToken(file, check))) : available
    if (options.checks?.length && checks.length !== new Set(options.checks).size) return { refused: [], code: 'PENDING_CHANGED', reason: 'The pending source checks changed. Review them again.' }
    const heldCancelled = options.checks?.length ? 0 : heldCount(receipt.held)
    const leftInSource = heldCount([...(receipt.held ?? []), { sources: receiptSummary(receipt).notMoved }])
    if (!checks.length && !heldCancelled && !stoppedWithWork(receipt)) return { nothing: true, file, receipt }
    const unsafe = (receipt.verification?.problems ?? []).filter((problem) => checks.some((check) => cloudTagged(problem, check)))
    const refused = unsafe.map(problemText)
    const liveWorkers = workers()
    for (const row of receipt.sessions) {
      const changes = await targetChanges(row, liveWorkers, row.strategy !== 'rehome', true)
      if (changes.length) refused.push(`${row.title} | ${changes.join(', ')} changed`)
    }
    const to = (await accounts(paths)).find((account) => sameAccount(account, receipt.toAccount))
    const existing = (receipt.superseded ?? []).filter((row) => row.source && !receipt.sessions.some((session) => session.targetId === row.by))
    refused.push(...await restoreProblems(receipt.superseded ?? [], path.join(paths.state, 'quarantine')))
    const sourceSessions = []
    for (const source of existing) {
      const file = source.moved?.[0]?.[1]
      const record = file ? await readJson(file).catch(() => null) : null
      if (record) sourceSessions.push(desktopSession(file, record))
      else refused.push(`${source.title} | source recovery record missing`)
    }
    if (sourceSessions.length && to) {
      const auditSource = { account: 'retired', org: 'retired', label: 'retired sources', sessions: sourceSessions, unreadable: [], taskFile: path.join(paths.state, 'keep-local-audit-tasks.json'), taskSessions: new Set(), taskError: null }
      try {
        const audit = await inventory([auditSource], to, paths)
        const covered = new Set(audit.there.flatMap((source) => (source.members ?? [source]).map((member) => member.file)))
        for (const source of sourceSessions) if (!covered.has(source.file)) refused.push(`${source.title} | destination no longer contains source history`)
      } catch (error) {
        refused.push(`destination verification failed | ${error.message}`)
      }
    }
    if (sourceSessions.length && !to) refused.push(`${receipt.to} | destination account missing`)
    if (refused.length) return { file, receipt, refused }
    cancelCloudChecks(receipt, checks)
    if (!options.checks?.length) {
      receipt.held = []
      receipt.localCancelledAt = new Date().toISOString()
    }
    receipt.failed = (receipt.failed ?? []).filter((failure) => failure.blockedByLocal?.length || !checks.some((check) => cloudTagged(failure, check)))
    if (!openCloudChecks(receipt).length) receipt.cloudError = null
    await saveJson(file, receipt)
    return { file, receipt, summary: receiptSummary(receipt), cancelled: checks.length, heldCancelled, leftInSource, labels: checks.map((check) => check.label), ok: finishOkay(receipt), complete: !openCloudChecks(receipt).length && localComplete(receipt),
      failed: receipt.failed.filter(row => actionableCloudFailure(receipt, row)), notMoved: receipt.failed.filter(row => !row.cloudAccount) }
  })
}

export const move = (inv, to, paths, report = () => {}) => locked(paths, async () => {
  const reconciled = await reconcile(paths, { cloud: inv.cloud?.client })
  return reconciled ? { reconciled, recoveryRequired: true, ok: false } : transfer(inv, to, paths, report)
})

export function executeMove(from, to, paths, options = {}) {
  options = { ...options, cloudRequested: options.cloudRequested === true || Boolean(options.cloud) }
  const report = options.report ?? (() => {})
  const approving = options.approve != null
  return locked(paths, async () => {
    const inspect = () => options.io?.inspect?.() ?? options.processes ?? processTable(paths.claudeApp)
    const kind = options.recover ? 'recover' : options.undo ? 'undo' : from ? 'move' : options.finish ? 'finish' : 'refresh'
    const receiptFile = (options.resume ? options.resumeFile : options.receiptFile) ?? null
    const planFile = path.join(paths.state, 'restart-plan.json')
    const saved = approving ? await readJson(planFile).catch(() => null) : null
    if (approving && (!saved || saved.token !== options.approve || sha(stable(without(saved, ['token']))) !== saved.token || saved.kind !== kind)) {
      return { ok: false, code: 'RESTART_APPROVAL_CHANGED', reason: 'Restart approval is missing or does not match the saved plan' }
    }
    if (saved && (saved.receiptFile ?? null) !== receiptFile) return { ok: false, reason: 'The approved pending receipt changed' }
    if ((options.undo || options.recover || saved?.receiptFile) && (await latestReceipt(paths))?.file !== receiptFile) return { ok: false, reason: 'The operation receipt changed' }
    const selection = from ? { from: from.map((account) => ({ ...accountRef(account), files: [...account.sessions, ...account.unreadable].map(desktopFileOf) })), to: accountRef(to) } : null
    if (saved && (Boolean(saved.selection) !== Boolean(selection) || selection && (!sameAccount(saved.selection.to, selection.to) || saved.selection.from.length !== selection.from.length || !saved.selection.from.every((source) => selection.from.some((row) => sameAccount(row, source)))))) {
      return { ok: false, code: 'RESTART_APPROVAL_CHANGED', reason: 'The selected accounts changed after the restart plan' }
    }
    const recovery = options.recover ? await recoveryPending(paths) : null
    const taskTransfers = recovery?.receipt ? recoveryFamilies(recovery.receipt) : []
    if (options.recover && (!taskTransfers.length || recovery.file !== options.receiptFile || recovery.receipt.remotePending || recovery.receipt.remoteUndoing?.length)) return { ok: false, reason: 'Task recovery changed or still needs cloud restoration' }
    if (recovery) {
      const problems = (await taskTransferProblems(taskTransfers, paths, inspect, true)).filter(problem => problem !== SCHEDULER_OWNS)
      if (problems.length) return { ok: false, reason: problems.join(', ') }
    }
    const reconciled = options.recover ? null : await reconcile(paths, options)
    if (reconciled) return { reconciled, recoveryRequired: true, ok: false }
    const deferred = await deferredWorkflow(paths)
    if (options.resume && (deferred?.mode !== 'local' || deferred.file !== options.resumeFile)) return { ok: false, reason: 'The pending move changed. No stale continuation was run.' }
    let existing = options.resume ? deferred : null
    if (from && deferred && !existing) return { deferred, ok: false, complete: false, pendingCloud: deferred.mode === 'cloud' ? deferred.sources.length : 0 }
    const unreadable = (await inspectPlaced(paths)).changed.filter(row => row.fields.includes('record unavailable'))
    if (unreadable.length) report('changed', `${quantity(unreadable.length, 'moved session record cannot be read', 'moved session records cannot be read')}. Evidence saved with the receipt.`)
    if (options.finish && deferred?.file !== options.receiptFile) return { ok: false, reason: 'The pending move changed before its restart' }
    let chosen = saved?.selection ?? selection
    const sessionFiles = new Set(receiptSummary(existing?.receipt ?? {}).notMoved.map(row => row.file).filter(Boolean))
    const sessionProgress = receipt => {
      const retired = retiredFiles(receipt ?? {})
      report('sessions', 'Remaining sessions', { live: true, sessionTotal: sessionFiles.size, remainingCount: [...sessionFiles].filter(file => !retired.has(file)).length })
    }
    const requestedAt = saved?.requestedAt ?? existing?.receipt.startedAt ?? options.requestedAt ?? new Date().toISOString()
    const prepareReport = (stage, text, extra = {}) => report(stage, text, extra.live ? { ...extra, preparatory: true } : extra)
    const replan = async (cloud = null, check = () => {}, preparatory = false) => {
      check()
      const latest = await accounts(paths)
      const sources = chosen.from.map((selected) => {
        const current = latest.find((account) => sameAccount(account, selected))
        if (!current) throw new Error(`${selected.label} is no longer available`)
        const known = new Set([...current.sessions, ...current.unreadable].map(desktopFileOf))
        return { ...current, sessions: current.sessions.filter((row) => selected.files.includes(row.file)),
          unreadable: [...current.unreadable.filter((row) => selected.files.includes(desktopFileOf(row))), ...selected.files.filter((file) => !known.has(file))] }
      })
      const target = latest.find((account) => sameAccount(account, chosen.to))
      if (!target) throw new Error('Destination account is no longer available')
      const inv = await inventory(sources, target, paths, preparatory ? prepareReport : report, { cloud, cloudRequested: options.cloudRequested, cloudError: options.cloudError, requestedAt, writeCache: true, processes: inspect(), inspect, check })
      for (const file of [...inv.sources.map(row => row.file), ...receiptSummary({ failed: inventoryFailures(inv) }).notMoved.map(row => row.file)]) sessionFiles.add(file)
      sessionProgress(existing?.receipt)
      return { inv, target }
    }
    const initialCloud = saved || existing ? null : options.cloud
    const initial = chosen ? await replan(initialCloud, undefined, approving) : null
    if (options.finish && !canRestartWaiting({ cloudChecks: deferred.receipt.cloudChecks.filter(check => sameAccount(check, saved?.finishAccount ?? options.finishAccount)) }, inspect())) return { nothing: true, ok: true }
    const plan = saved ?? await restartPlan(initial?.inv ?? null, paths, inspect())
    if (plan && options.background) return { pendingLocal: true, ok: true }
    if (plan && !options.moveOnly) {
      if (!saved || saved.fingerprint !== plan.fingerprint) {
        const active = options.cloud ?? await signedIn(paths)
        const proposal = { version: 1, ...plan, kind, resume: Boolean(existing), receiptFile, finishAccount: options.finishAccount ?? null, selection: chosen, remainingCount: chosen ? sessionFiles.size : null, requestedAt, createdAt: new Date().toISOString(), nonce: randomUUID(),
          deferredCloudSources: options.cloudRequested ? chosen?.from.filter((source) => (!active.account || source.account === active.account) && (!active.org || source.org === active.org)).map(accountRef) ?? [] : [] }
        proposal.token = sha(stable(proposal))
        await saveJson(planFile, proposal)
        return { plan: proposal, ok: true }
      }
      let prepared = null, pendingPlan = plan
      if (initial) {
        const live = inspect(), desktop = appProcess(paths, live)
        if (!desktop || restartFingerprint(desktop, live) !== plan.fingerprint) return { ok: false, code: 'RESTART_PLAN_CHANGED', reason: 'Open Claude sessions changed. Review the restart plan again.' }
        const current = await restartPlan(initial.inv, paths, live)
        const held = [...(current?.held ?? [])]
        const ready = new Set([...initial.inv.move, ...initial.inv.there].flatMap(row => (row.members ?? [row]).map(source => source.file)))
        for (const row of plan.held) if (row.sources.some(source => !ready.has(source.file)) && !held.some(other => other.record === row.record)) held.push(row)
        pendingPlan = { ...plan, held }
        const heldFiles = new Set(held.flatMap(row => row.sources.map(source => source.file)))
        const regular = { ...initial.inv, held, cloud: { checked: false, matches: [], blocked: [], waiting: [], later: [] },
          move: initial.inv.move.filter(row => !(row.members ?? [row]).some(source => heldFiles.has(source.file))) }
        if (regular.move.length || regular.there.length) {
          const at = existing?.receipt.at ?? stamp(), file = existing?.file ?? path.join(paths.state, `${at}.json`)
          prepared = await transfer(regular, initial.target, paths, prepareReport, { existing, at, sessionProgress })
          if (prepared?.recoveryRequired || prepared?.deferred || prepared?.receipt && needsRecovery(prepared.receipt)) return prepared
          if (prepared?.file) {
            existing = { file: prepared.file, receipt: prepared.receipt }
            const retired = retiredFiles(prepared.receipt)
            chosen = { ...chosen, from: chosen.from.map(source => ({ ...source, files: source.files.filter(file => !retired.has(file)) })) }
          }
        }
      }
      const restarted = await withDesktopRestart({ ...pendingPlan, receiptFile: existing?.file ?? plan.receiptFile }, paths, async (context) => {
        await unlink(planFile)
        if (options.recover) {
          const reconciled = await reconcileFiles(paths, { ...options, inspect, check: context.check })
          return reconciled?.undo ? { ...reconciled.undo, ok: true, complete: true } : { reconciled, recoveryRequired: true, ok: false }
        }
        if (options.undo) {
          const result = await undoFiles(paths, { ...options, inspect, check: context.check })
          return { ...result, ok: Boolean(result.dest), complete: Boolean(result.dest) }
        }
        if (!chosen) return null
        const { inv, target } = await replan(null, context.check)
        context.check()
        const ready = new Set([...inv.move, ...inv.there].flatMap(row => (row.members ?? [row]).map(source => source.file)))
        inv.held = pendingPlan.held.filter(row => row.sources.some(source => !ready.has(source.file)))
        inv.deferredCloudSources = saved.deferredCloudSources
        options.summary?.(inv)
        const result = await transfer(inv, target, paths, report, { ...context, existing, sessionProgress, refreshCloudChecks: prepared && !options.resume })
        return prepared && result ? { ...result, added: (prepared.added ?? 0) + (result.added ?? 0), targetChanged: prepared.targetChanged || result.targetChanged } : result
      }, report, options.io)
      return { ...(restarted.result ?? prepared ?? {}), ok: restarted.ok && restarted.result?.ok !== false,
        restartOutcome: restarted.restart, restarted: restarted.restart.outcome === 'reopened', code: restarted.code === 'WORK_REFUSED' ? restarted.result?.code ?? restarted.code : restarted.code, reason: restarted.error ?? restarted.result?.reason }
    }
    if (!chosen && options.recover) return { reconciled: await reconcileFiles(paths, { ...options, inspect }), recoveryRequired: true, ok: false }
    if (!chosen && options.undo) return undoFiles(paths, { ...options, inspect })
    if (!chosen) return inspect().filter((row) => desktopExecutable(row.executable)).length > 1
      ? { ok: false, reason: 'More than one Claude Desktop instance is running. Close the extra instance before restarting.' }
      : { nothing: true, ok: true }
    const { inv, target } = initial
    inv.held = plan?.held ?? []
    const heldFiles = new Set(inv.held.flatMap((row) => row.sources.map((source) => source.file)))
    inv.move = inv.move.filter((row) => !(row.members ?? [row]).some((source) => heldFiles.has(source.file)))
    options.summary?.(inv)
    const result = await transfer(inv, target, paths, report, { existing, sessionProgress })
    return result ?? { nothing: true, ok: true }
  })
}

export async function finishHeld(paths, options = {}) {
  const latest = await latestReceipt(paths)
  if (!latest || latest.corrupt || !latest.receipt.held?.length) return { nothing: true, ok: true }
  if (options.background) {
    const rows = options.io?.inspect?.() ?? options.processes ?? processTable(paths.claudeApp)
    if (latest.receipt.held.some((held) => rows.some((row) => row.worker && ownsWorker(new Set(row.ids), held.id, held.recordId)))) return { pendingLocal: true, ok: true }
  }
  const all = await accounts(paths)
  const files = new Set(latest.receipt.held.flatMap((row) => row.sources.map((source) => source.file)))
  const from = latest.receipt.fromAccounts.map((ref) => {
    const account = all.find((row) => sameAccount(row, ref))
    if (!account) throw new Error(`${ref.label} is no longer available`)
    return { ...account, sessions: account.sessions.filter((row) => files.has(row.file)), unreadable: account.unreadable.filter((row) => files.has(desktopFileOf(row))) }
  })
  const to = all.find((row) => sameAccount(row, latest.receipt.toAccount))
  if (!to) throw new Error('Destination account is no longer available')
  const found = new Set(from.flatMap((account) => [...account.sessions, ...account.unreadable].map(desktopFileOf)))
  if ([...files].some((file) => !found.has(file))) return { ok: false, reason: 'A held source record disappeared. Its move was not marked complete.' }
  const prior = [...latest.receipt.failed], retryIds = new Set(latest.receipt.held.flatMap(row => row.sources.map(source => source.id)))
  const result = await executeMove(from, to, paths, { ...options, resume: true, resumeFile: latest.file, cloudRequested: latest.receipt.cloudChecks.length > 0 })
  if (!result.receipt || result.plan || result.recoveryRequired || result.reason) return result
  const failed = result.receipt.failed.filter(row => {
    const at = prior.findIndex(old => stable(old) === stable(row))
    if (at >= 0) prior.splice(at, 1)
    return row.cloudAccount ? actionableCloudFailure(result.receipt, row) : retryIds.has(row.id) || at < 0
  })
  return { ...result, ok: finishOkay(result.receipt) && !failed.length, failed, notMoved: result.receipt.failed.filter(row => !failed.includes(row)) }
}

async function completeActiveCloud(result, paths, options = {}) {
  if (result.plan || !result.file || !result.receipt || result.cloudChecked || result.receipt.held?.length || !openCloudChecks(result.receipt).length || result.recoveryRequired || result.restartOutcome && !result.ok) return result
  try {
    const active = await cloudIdentity(paths, options)
    if (!openCloudChecks(result.receipt).some(check => sameLogin(check, active) && cloudScope(options.cloud, check))) return result
    const finished = await finishPending(paths, { ...options, active, receiptFile: result.file })
    return { ...result, ...finished, restarted: result.restarted, restartOutcome: result.restartOutcome,
      added: result.added ?? 0, targetChanged: result.targetChanged || finished.restart, reason: finished.reason }
  } catch (error) {
    return { ...result, ok: false, complete: false, code: error.code, reason: error.message }
  }
}

export async function finishWorkflow(paths, options = {}) {
  const approving = options.approve != null
  if (approving && (typeof options.approve !== 'string' || !/^[a-f0-9]{64}$/.test(options.approve))) return { ok: false, code: 'RESTART_APPROVAL_CHANGED', reason: 'Restart approval is missing or does not match the saved plan' }
  const recovery = await recoveryPending(paths)
  if (recovery) {
    if (options.background && recovery.receipt?.localRecovery?.blocked) return { ...recovery, summary: receiptSummary(recovery.receipt), code: 'LOCAL_RECOVERY_BLOCKED', recoveryRequired: true, ok: false,
      reconciled: { title: 'Move recovery blocked', error: recovery.receipt.localRecovery.blocked } }
    const taskTransfers = recovery.receipt ? recoveryFamilies(recovery.receipt) : []
    if (!options.background && taskTransfers.length && !recovery.receipt.remotePending && !recovery.receipt.remoteUndoing?.length &&
      (approving || await schedulerBusy(paths, taskTransfers.flatMap(row => [row.from, row.to]), options.io?.inspect?.() ?? options.processes))) {
      return executeMove(null, null, paths, { ...options, recover: true, receiptFile: recovery.file })
    }
    return finishPending(paths, options)
  }
  if (!(await latestReceipt(paths))) return { nothing: true, ok: true }
  const deferred = await deferredWorkflow(paths)
  if (deferred?.mode === 'local') return completeActiveCloud(await finishHeld(paths, options), paths, options)
  if (deferred?.mode === 'undo') return finishPending(paths, options)
  if (deferred?.mode === 'partial') return { ...deferred, summary: receiptSummary(deferred.receipt), ok: false, complete: false }
  if (approving) {
    if (!deferred || deferred.mode !== 'cloud') return { ok: false, reason: 'The pending move changed before its restart' }
    const restarted = await executeMove(null, null, paths, { ...options, finish: true, receiptFile: deferred.file })
    if (!restarted.ok || restarted.plan) return restarted
    return completeActiveCloud({ ...restarted, file: deferred.file, receipt: deferred.receipt }, paths, options)
  }
  const report = (stage, text, extra = {}) => options.report?.(stage, text, extra.live ? { ...extra, preparatory: true } : extra)
  const result = await finishPending(paths, { ...options, report })
  const table = options.io?.inspect?.() ?? options.processes ?? processTable(paths.claudeApp)
  const checked = result.receipt?.cloudChecks.find(check => sameAccount(check, result.checkedAccount))
  if (!options.background && checked?.waiting?.length && canRestartWaiting({ cloudChecks: [checked] }, table)) {
    const plan = await executeMove(null, null, paths, { ...options, finish: true, finishAccount: result.checkedAccount, receiptFile: result.file })
    if (plan.plan || !plan.ok) return plan
  }
  return result
}

const machineTitle = title => {
  if (typeof title !== 'string') return false
  if (/^[a-z][a-z0-9_-]* on (?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}$/i.test(title)) return true
  const host = os.hostname().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  const prefix = /^([a-z0-9-]+)-[a-z]+-[a-z]+$/.exec(title)?.[1]
  return Boolean(prefix && (prefix === host || prefix === 'mac-lan'))
}

function phoneLinks(receipt, account) {
  if (!receipt || !account?.active || account.identityState !== 'known' || account.stray || account.unreadable.length || !sameAccount(receipt.toAccount, account) ||
      !receipt.verification?.ok || receipt.verification.problems?.length || needsRecovery(receipt) || receipt.localRecovery?.blocked ||
      receipt.held?.length || stoppedWithWork(receipt) || !Number.isSafeInteger(receipt.phoneNames?.since) ||
      receipt.phoneNames.since < milliseconds(receipt.startedAt) || !Array.isArray(receipt.phoneNames.checked)) return []
  const owners = new Map(), links = []
  for (const session of account.sessions) {
    const ids = session.record.bridgeSessionIds
    if (ids != null && !Array.isArray(ids)) return []
    for (const id of new Set((ids ?? []).map(remoteId).filter(Boolean))) owners.set(id, owners.has(id) ? null : session)
  }
  const moved = new Map(receipt.sessions.map(row => [row.targetRecordId, row]))
  const previous = new Set([...(receipt.cloudLinks ?? []).flatMap(row => row.bridgeIds).map(remoteId), ...receipt.phoneNames.checked])
  for (const [id, session] of owners) {
    if (!session || previous.has(id)) continue
    const { record, file } = session, row = moved.get(record.sessionId)
    const title = record.title
    if (row?.strategy !== 'rehome' || row.record !== file || row.targetId !== session.id || !session.id || !validDesktopRecord(session) ||
        row.recordSnapshot?.sessionId !== record.sessionId || row.recordSnapshot.cliSessionId !== session.id || row.recordSnapshot.title !== title ||
        record.isArchived !== false || record.titleRenamedRemotely || record.bridgeSessionIds.length !== 1 ||
        typeof title !== 'string' || !title.trim() || title === 'Untitled' || machineTitle(title) || /[\p{Cc}\u2028\u2029]/u.test(title)) continue
    links.push({ id, file, title, sessionId: record.sessionId, cliSessionId: session.id })
  }
  return links
}

const phoneKey = (receipt, links) => links.length ? sha(stable([receipt.at, links])) : null

export function restorePhoneNames(paths, options = {}) {
  return locked(paths, async () => {
    const { receipt, file } = await latestReceipt(paths) ?? {}
    const destination = async () => (await accounts(paths, options.processes)).find(row => row.active)
    const active = await destination()
    const links = phoneLinks(receipt, active).filter(link => !options.automatic || phoneKey(receipt, [link]) === options.automatic)
    const result = { key: phoneKey(receipt, links), eligible: 0, restored: 0 }
    if (!links.length) return result
    const cloud = options.cloud ?? await cloudClient(paths, active)
    if (!sameAccount(active, cloud)) throw new Error('Remote Control account changed')
    const listed = await cloud.list()
    const eligible = remote => remoteBridge(remote) && typeof remote.title === 'string' &&
      milliseconds(remote.created_at) >= receipt.phoneNames.since
    const generated = remote => remote.title_generated !== false && (remote.title_generated === true || machineTitle(remote.title))
    const sameRemote = (current, before) => eligible(current) && remoteId(current.id) === remoteId(before.id) && current.created_at === before.created_at
    const checked = []
    for (const link of options.automatic ? links.slice(0, 1) : links) {
      const matches = listed.filter(row => remoteId(row?.id) === link.id)
      if (matches.length !== 1 || !eligible(matches[0])) continue
      const before = matches[0]
      const settled = remote => {
        if (remote.title !== link.title && generated(remote)) return false
        checked.push(link.id)
        return true
      }
      if (settled(before)) continue
      const current = await cloud.session(link.id)
      if (!sameRemote(current, before) || settled(current) || current.title !== before.title) continue
      const { signature } = await artifactStat(await mappedPath(link.file))
      const final = await cloud.session(link.id)
      if (!sameRemote(final, current) || settled(final) || final.title !== current.title) continue
      if (!phoneLinks(receipt, await destination()).some(row => stable(row) === stable(link))) continue
      if (!sameAccount(active, await signedIn(paths, options.processes))) throw new Error('Claude account switched during phone name check')
      const record = JSON.parse(await readRegular(link.file, signature))
      if (record.sessionId !== link.sessionId || record.cliSessionId !== link.cliSessionId || record.title !== link.title ||
          record.isArchived !== false || record.titleRenamedRemotely || record.bridgeSessionIds?.length !== 1 || remoteId(record.bridgeSessionIds[0]) !== link.id) continue
      result.eligible++
      if (options.dry) continue
      receipt.phoneNames.checked.push(link.id)
      receipt.phoneNames.attempted ??= []
      receipt.phoneNames.attempted.push({ id: link.id, previousTitle: final.title })
      await saveJson(file, receipt, 2, true)
      await cloud.rename(link.id, link.title)
      const after = await cloud.session(link.id)
      if (remoteId(after.id) !== link.id || after.title !== link.title) throw new Error('Remote Control did not confirm the new title')
      result.restored++
    }
    if (checked.length && !options.dry) {
      receipt.phoneNames.checked.push(...checked)
      await saveJson(file, receipt)
    }
    return result
  })
}

const observedRecord = (record) => Object.fromEntries(DURABLE_RECORD_KEYS.map((key) => [key, record?.[key]]))

async function inspectPlaced(paths) {
  const latest = await latestReceipt(paths)
  if (!latest) return { changed: [] }
  if (latest.corrupt) return { changed: [], error: 'Latest move receipt is unreadable' }
  const { receipt, file } = latest
  if (receipt.finalizing || receipt.undoing || receipt.retiring || receipt.pending) return { changed: [], recoveryRequired: true }
  const changed = []
  const destination = receipt.toAccount && path.join(paths.records, receipt.toAccount.account, receipt.toAccount.org)
  for (const row of receipt.sessions ?? []) {
    if (!row.recordSnapshot || !destination || path.dirname(row.record) !== destination || !UUID.test(row.targetId)) continue
    const raw = await readFile(row.record).catch(() => null)
    if (raw && sha(raw) === row.recordSha) continue
    let record
    try { if (raw) record = JSON.parse(raw) } catch {}
    const before = observedRecord(row.recordSnapshot)
    const after = record ? observedRecord(record) : null
    if (after && stable(before) === stable(after)) continue
    const fields = after ? [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => stable(before[key]) !== stable(after[key])) : ['record unavailable']
    const found = after ? sha(stable(after)) : raw ? sha(raw) : 'missing'
    const directory = path.join(paths.state, 'drift', path.basename(file, '.json'))
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const placedFile = path.join(directory, `${row.targetId}.placed.json`)
    const foundFile = path.join(directory, `${row.targetId}.${found}.found.json`)
    if (!(await exists(placedFile))) await writeNew(placedFile, jsonText(row.recordSnapshot))
    if (raw && !(await exists(foundFile))) await writeNew(foundFile, raw)
    changed.push({ id: row.targetId, title: record?.title ?? row.title, fields, placed: placedFile, found: raw ? foundFile : null })
  }
  if (latest.projected || stable(receipt.metadataDrift ?? []) !== stable(changed)) {
    receipt.metadataDrift = changed
    await projectLocalFailures(receipt, paths, false)
    await saveJson(file, receipt)
  }
  return { changed, receipt: file, summary: receiptSummary(receipt), ok: finishOkay(receipt), failed: (receipt.failed ?? []).filter(row => actionableCloudFailure(receipt, row)), notMoved: (receipt.failed ?? []).filter(row => !row.cloudAccount), problems: receipt.verification?.problems ?? [] }
}

export const verifyPlaced = (paths) => locked(paths, () => inspectPlaced(paths))

export async function sweep(paths, options = {}) {
  const recovered = await locked(paths, () => reconcile(paths, { ...options, background: true }))
  if (recovered?.pendingUndo) return { pending: true, pendingUndo: recovered.pendingUndo, ok: true, complete: false }
  if (recovered) return { recovered, error: `${recovered.title}: ${recovered.error}`, ok: false }
  const verification = await verifyPlaced(paths)
  const deferred = await deferredWorkflow(paths)
  if (deferred?.mode === 'local') {
    const result = await finishHeld(paths, { ...options, background: true })
    const error = result.reason ?? result.problems?.map((row) => `${row.title}: ${row.check}`).join(', ') ?? result.receipt?.failed.map((row) => `${row.title}: ${row.error}`).join(', ')
    return { verification, result, error: result.ok === false ? error || 'Pending local work needs attention' : null, refreshRequired: !result.receipt?.held.length && result.added > 0 && sameAccount(await signedIn(paths), result.receipt?.toAccount), ok: result.ok !== false }
  }
  if (!deferred || deferred.mode !== 'cloud') return { verification, ok: !verification.error && verification.ok !== false, complete: !deferred && verification.ok === true }
  const active = options.active ?? await signedIn(paths, options.processes)
  try {
    const result = await finishPending(paths, { ...options, active, receiptFile: deferred.file, automatic: true })
    return { verification, result, pending: result.pending, refreshRequired: Boolean(result.restart && sameAccount(active, result.receipt?.toAccount)), error: result.ok === false ? result.failed?.map((row) => `${row.title}: ${row.error}`).join(', ') || 'Pending cloud work needs attention' : null, ok: result.ok !== false }
  } catch (error) {
    return { verification, pending: true, ok: false, code: error.code, error: error.message }
  }
}

export async function undo(paths, options = {}) {
  if (options.approve != null) {
    const recovery = await recoveryPending(paths)
    const recover = Boolean(recovery?.receipt?.taskTransfers?.length)
    const latest = recovery ?? await latestReceipt(paths)
    return executeMove(null, null, paths, { ...options, undo: !recover, recover, receiptFile: latest?.file })
  }
  const result = await locked(paths, () => undoFiles(paths, options))
  if (!result.restartNeeded) return result
  return executeMove(null, null, paths, { ...options, undo: !result.receipt.undoing, recover: Boolean(result.receipt.undoing), receiptFile: result.file })
}

async function undoFiles(paths, options = {}) {
  if (options.receiptFile && (await latestReceipt(paths))?.file !== options.receiptFile) return { ok: false, reason: 'The operation receipt changed' }
  const reconciled = options.check ? null : await reconcile(paths, options)
  if (reconciled?.undo) return reconciled.undo
  if (reconciled?.pendingUndo) return { receipt: reconciled.receipt, pendingUndo: reconciled.pendingUndo, remoteRestored: reconciled.remoteRestored ?? 0 }
  if (reconciled) return { reconciled }
  const latest = await latestReceipt(paths)
  if (options.receiptFile && latest?.file !== options.receiptFile) return { ok: false, reason: 'The operation receipt changed' }
  if (!latest) return { nothing: true }
  const { file, receipt } = latest
  if (receipt.retained?.length) return { receipt, retained: receipt.retained }
  const kept = []
  const inspect = inspector(paths, options)
  const liveWorkers = workers(inspect())
  for (const r of receipt.sessions) {
    const changes = await targetChanges(r, liveWorkers, r.strategy !== 'rehome')
    if (changes.length) kept.push(`${r.title} | ${short(r.targetId)} | ${changes.join(', ')} changed`)
  }
  if (kept.length) return { receipt, changed: kept }
  const root = path.join(paths.state, 'quarantine')
  const blocked = [...await restoreProblems(receipt.superseded ?? [], root),
    ...await bridgeProblems(receipt.sessions, true),
    ...await taskTransferProblems(receipt.taskTransfers, paths, inspect) ]
  const schedulerHeld = blocked.length > 0 && blocked.every(problem => problem === SCHEDULER_OWNS) && !options.check
  if (schedulerHeld && !receipt.remote?.length) return { restartNeeded: true, file, receipt }
  if (blocked.length && !schedulerHeld) return { receipt, restoreProblems: blocked }
  const plan = await prepareUndo(receipt, paths)
  const changedAfterSnapshot = []
  const finalWorkers = workers(inspect())
  for (const r of receipt.sessions) {
    const changes = await targetChanges(r, finalWorkers, r.strategy !== 'rehome')
    if (changes.length) changedAfterSnapshot.push(`${r.title} | ${short(r.targetId)} | ${changes.join(', ')} changed`)
  }
  if (changedAfterSnapshot.length) return { receipt, changed: changedAfterSnapshot }
  const activationBlocked = await activationProblems(receipt)
  activationBlocked.push(...await undoParentProblems(receipt), ...(await taskTransferProblems(receipt.taskTransfers, paths, inspect)).filter(problem => !schedulerHeld || problem !== SCHEDULER_OWNS))
  if (activationBlocked.length) return { receipt, restoreProblems: activationBlocked }
  receipt.undoing = plan
  if (receipt.remote?.length) receipt.remoteUndoing = structuredClone(receipt.remote)
  cancelCloudChecks(receipt)
  await saveJson(file, receipt)
  const remote = await restoreRemote(receipt, file, paths, options)
  if (remote.problems.length) return { receipt, restoreProblems: remote.problems }
  if (remote.pending.length) return { receipt, pendingUndo: remote.pending, remoteRestored: remote.restored }
  if (schedulerHeld) return { restartNeeded: true, file, receipt }
  return finishUndo(receipt, file, paths, { ...options, inspect })
}

function describe(list) {
  const emails = new Set(list.map((a) => a.email ?? short(a.account)))
  return emails.size === 1 ? `${[...emails][0]} · ${list.map((a) => a.orgName ?? short(a.org)).join(' + ')}` : list.map((a) => a.label).join(', ')
}

function find(all, sel, target = false) {
  const hay = (a) => `${a.email ?? ''} ${a.account} ${a.orgName ?? ''} ${a.org}`.toLowerCase()
  const hits = all.filter((a) => sel.toLowerCase().split(/\s+/).every((t) => hay(a).includes(t)))
  const usable = hits.filter(a => target ? !a.stray : !idleStray(a))
  if (usable.length === 1) return usable[0]
  if (target && hits.length && !usable.length) throw new Error(`${hits[0].label} ${STRAY_TARGET}`)
  throw new Error(usable.length ? `"${sel}" matches ${usable.map((a) => a.label).join(', ')}` : `"${sel}" matches no account`)
}

export function step(state, key) {
  const { cursor, chosen, size, multi } = state
  if (key === 'up') return { ...state, cursor: (cursor + size - 1) % size }
  if (key === 'down') return { ...state, cursor: (cursor + 1) % size }
  if (key === 'space' && multi) {
    const next = new Set(chosen)
    next.has(cursor) ? next.delete(cursor) : next.add(cursor)
    return { ...state, chosen: next }
  }
  if (key === 'return') return multi ? (chosen.size ? { ...state, done: true } : state) : { ...state, chosen: new Set([cursor]), done: true }
  return state
}

async function pick(title, rows, multi) {
  if (!rows.length) throw new Error('no accounts to choose from')
  const hint = multi ? '↑↓ move · space select · enter next' : '↑↓ move · enter confirm'
  const width = Math.max(...rows.map((r) => r.label.length))
  const { stdin: input, stdout: output } = process
  let state = { cursor: 0, chosen: new Set(), size: rows.length, multi }
  const lines = () => [
    `${title}  ${hint}`,
    ...rows.map((r, i) => {
      const cursor = i === state.cursor ? '❯' : ' '
      const choice = multi ? (state.chosen.has(i) ? '◉' : '○') : i === state.cursor ? '●' : '○'
      return `  ${cursor} ${choice} ${r.label.padEnd(width)}  ${r.stats}`
    })
  ]
  const erase = `\x1b[${rows.length + 1}A\x1b[J`
  readline.emitKeypressEvents(input)
  input.setRawMode(true)
  input.resume()
  output.write(`\x1b[?25l${lines().join('\n')}\n`)
  try {
    await new Promise((resolve, reject) => {
      const onKey = (_, key) => {
        if (!key) return
        if ((key.ctrl && key.name === 'c') || key.name === 'escape' || key.name === 'q') {
          input.off('keypress', onKey)
          reject(Object.assign(new Error('aborted'), { code: 130 }))
          return
        }
        state = step(state, key.name)
        if (state.done) { input.off('keypress', onKey); resolve(); return }
        output.write(`${erase}${lines().join('\n')}\n`)
      }
      input.on('keypress', onKey)
    })
  } finally {
    input.setRawMode(false)
    input.pause()
    output.write(`${erase}\x1b[?25h`)
  }
  return [...state.chosen].sort((a, b) => a - b).map((i) => rows[i])
}

function reporter(json) {
  let lastLive = 0
  return (stage, text, extra = {}) => {
    const now = Date.now()
    const edge = stage === 'sessions' || extra.completed === 0 && !extra.workFraction || extra.completed === extra.total
    if (extra.live && !edge && now - lastLive < 100) return
    if (extra.live) lastLive = now
    const fields = {
      stage,
      text,
      ...(extra.live ? { live: true } : {}),
      ...(extra.preparatory ? { preparatory: true } : {}),
      ...(Number.isFinite(extra.workFraction) ? { workFraction: extra.workFraction } : {}),
      ...(typeof extra.activity === 'string' ? { activity: extra.activity } : {}),
      ...(typeof extra.sourceId === 'string' ? { sourceId: extra.sourceId } : {}),
      ...(typeof extra.sourceLabel === 'string' ? { sourceLabel: extra.sourceLabel } : {}),
      ...(Number.isSafeInteger(extra.sessionTotal) && extra.sessionTotal >= 0 && Number.isSafeInteger(extra.remainingCount) && extra.remainingCount >= 0 && extra.remainingCount <= extra.sessionTotal
        ? { sessionTotal: extra.sessionTotal, remainingCount: extra.remainingCount } : {}),
      ...(Number.isInteger(extra.moved) ? { moved: extra.moved } : {}),
      ...(Number.isInteger(extra.completed) ? { completed: extra.completed } : {}),
      ...(Number.isInteger(extra.total) ? { total: extra.total } : {})
    }
    if (json) return process.stdout.write(`${JSON.stringify(fields)}\n`)
    if (extra.live && !process.stdout.isTTY) return
    process.stdout.write(`${process.stdout.isTTY ? '\r\x1b[K' : ''}  ${stage.padEnd(11)} ${text}${extra.live ? '' : '\n'}`)
  }
}

const xml = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')
const plist = (dict) => {
  const entry = ([key, value]) => {
    const body = value === true
      ? '<true/>'
      : Array.isArray(value)
        ? `<array>${value.map((s) => `<string>${xml(s)}</string>`).join('')}</array>`
        : `<string>${xml(value)}</string>`
    return `<key>${xml(key)}</key>${body}`
  }
  const body = Object.entries(dict).map(entry).join('')
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    `<plist version="1.0"><dict>${body}</dict></plist>`,
    ''
  ].join('\n')
}

const menubarSwiftFlags = ['-Onone', '-parse-as-library']
const compileMenubar = (source, binary) => {
  const build = spawnSync('swiftc', [...menubarSwiftFlags, '-o', binary, source], { encoding: 'utf8' })
  if (build.error) throw new Error('swiftc not found, run xcode-select --install')
  if (build.status !== 0) throw new Error(`swiftc failed\n${build.stderr.trim()}`)
}

async function menubar(paths, remove, snapshot) {
  const app = path.join(paths.state, 'Claude Transplant.app')
  const binary = path.join(app, 'Contents/MacOS/Claude Transplant')
  const agent = path.join(paths.home, 'Library/LaunchAgents', `${LABEL}.plist`)
  const domain = `gui/${process.getuid()}`
  const stop = () => {
    spawnSync('launchctl', ['bootout', `${domain}/${LABEL}`])
    spawnSync('pkill', ['-x', 'Claude Transplant'])
  }
  if (remove) {
    stop()
    await rm(app, { recursive: true, force: true })
    await rm(agent, { force: true })
    return 'menubar removed'
  }
  const source = path.join(HERE, 'menubar.swift')
  if (snapshot) {
    const output = path.resolve(snapshot)
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'claude-transplant-snapshot-'))
    try {
      const renderer = path.join(scratch, 'Claude Transplant')
      compileMenubar(source, renderer)
      await mkdir(path.dirname(output), { recursive: true })
      const shot = spawnSync(renderer, ['--snapshot', output, '--node', process.execPath, '--script', path.join(HERE, 'transplant.js')], { encoding: 'utf8' })
      if (shot.status !== 0) throw new Error(`snapshot failed: ${(shot.stderr || '').trim()}`)
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
    return `snapshot written | ${output}`
  }
  const key = sha(stable([await readFile(source, 'utf8'), menubarSwiftFlags]))
  const buildKey = async file => [key, process.arch, sha(await readRegular(file))].join(':')
  const built = path.join(app, 'Contents/Resources/build.sha256')
  const fresh = `${app}.building`
  const target = path.join(fresh, 'Contents/MacOS/Claude Transplant')
  const resources = path.join(fresh, 'Contents/Resources')
  const script = path.join(app, 'Contents/Resources/transplant.js')
  const config = jsonText({ node: process.execPath, script, nodeArgs: [`--max-old-space-size=${menubarHeapMiB()}`] })
  await rm(fresh, { recursive: true, force: true })
  await mkdir(path.dirname(target), { recursive: true })
  await mkdir(resources, { recursive: true })
  const info = {
    CFBundleIdentifier: LABEL,
    CFBundleName: 'Claude Transplant',
    CFBundleExecutable: 'Claude Transplant',
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: VERSION,
    LSMinimumSystemVersion: '13.0',
    LSUIElement: true,
    NSHighResolutionCapable: true
  }
  const prior = await lstat(binary).catch(() => null)
  if (prior?.isFile() && prior.size && (prior.mode & 0o111) && (await readFile(built, 'utf8').catch(() => '')) === await buildKey(binary)) {
    await copyFile(binary, target)
  } else {
    process.stdout.write('Building menu bar app\n')
    compileMenubar(source, target)
  }
  await writeFile(path.join(fresh, 'Contents/Info.plist'), plist(info))
  await writeFile(path.join(resources, 'build.sha256'), await buildKey(target))
  await copyFile(path.join(HERE, 'transplant.js'), path.join(resources, 'transplant.js'))
  await writeFile(path.join(resources, 'package.json'), jsonText({ type: 'module', version: VERSION }))
  await writeFile(path.join(resources, 'menubar.json'), config)
  await writeFile(path.join(paths.state, 'menubar.json'), config)
  process.stdout.write('Installing menu bar app\n')
  stop()
  await rm(app, { recursive: true, force: true })
  await rename(fresh, app)
  await mkdir(path.dirname(agent), { recursive: true })
  await writeFile(agent, plist({ Label: LABEL, ProgramArguments: [binary], ProcessType: 'Interactive', RunAtLoad: true }))
  const load = spawnSync('launchctl', ['bootstrap', domain, agent], { encoding: 'utf8' })
  if (load.status !== 0) throw new Error(`launchctl failed: ${(load.stderr || '').trim()}`)
  return `menubar installed | starts at login | ${app}`
}

function parse(argv) {
  const args = { from: [], to: null, cmd: null, dry: false, cloud: false, json: false, help: false, version: false, remove: false, snapshot: null, restartApproved: null, moveOnly: false, leaveChecks: [], automatic: null }
  const value = (i) => { if (argv[i] === undefined || argv[i].startsWith('-')) throw new Error(`${argv[i - 1]} needs a value`); return argv[i] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--from') args.from.push(value(++i))
    else if (a === '--to') args.to = value(++i)
    else if (a === '--dry-run') args.dry = true
    else if (a === '--cloud') args.cloud = true
    else if (a === '--move-only') args.moveOnly = true
    else if (a === '--restart-approved') args.restartApproved = value(++i)
    else if (a === '--leave-check') args.leaveChecks.push(value(++i))
    else if (a === '--automatic') args.automatic = value(++i)
    else if (a === '--json') args.json = true
    else if (a === '--remove') args.remove = true
    else if (a === '--snapshot') args.snapshot = value(++i)
    else if (a === '--version' || a === '-v') args.version = true
    else if (a === '--help' || a === '-h') args.help = true
    else if (!a.startsWith('-') && !args.cmd) args.cmd = a
    else throw new Error(`unknown argument ${a}`)
  }
  if ((args.from.length > 0) !== Boolean(args.to)) throw new Error('--from and --to go together')
  if ((args.help || args.version) && argv.length > 1) throw new Error(`${args.help ? '--help' : '--version'} goes alone`)
  const incompatible = args.from.length || args.to || args.dry || args.cloud || args.remove || args.snapshot
  if (args.cmd === 'phone-names' && (args.from.length || args.to || args.cloud || args.remove || args.snapshot || args.restartApproved || args.moveOnly)) throw new Error('phone-names accepts only --dry-run and --json')
  if (args.automatic != null && (args.cmd !== 'phone-names' || args.dry || !/^[a-f0-9]{64}$/.test(args.automatic))) throw new Error('--automatic requires phone-names and a current link key without --dry-run')
  if (['accounts', 'keep-local', 'sweep'].includes(args.cmd) && (incompatible || args.restartApproved || args.moveOnly)) throw new Error(`${args.cmd} accepts only --json`)
  if (['finish', 'undo'].includes(args.cmd) && (incompatible || args.cmd === 'undo' && args.moveOnly)) throw new Error(`${args.cmd} accepts only --json and --restart-approved`)
  if (args.restartApproved != null && !/^[a-f0-9]{64}$/.test(args.restartApproved)) throw new Error('restart approval token must be the one displayed by the engine')
  if (args.moveOnly && (args.restartApproved || args.dry || (args.cmd && args.cmd !== 'finish'))) throw new Error('--move-only applies only to a move or held continuation')
  if (args.restartApproved && (args.dry || (args.cmd && !['restart', 'finish', 'undo'].includes(args.cmd)))) throw new Error('restart approval applies only to a move, finish, undo, or restart')
  if (args.cmd === 'restart' && incompatible) throw new Error('restart accepts only --json and --restart-approved')
  if (args.cmd === 'menubar' && (args.from.length || args.to || args.dry || args.cloud || args.json || (args.remove && args.snapshot))) throw new Error('menubar accepts only --remove or --snapshot <png>')
  if (args.cmd !== 'menubar' && (args.remove || args.snapshot)) throw new Error('--remove and --snapshot require menubar')
  if (args.leaveChecks.length && (args.cmd !== 'keep-local' || args.leaveChecks.some(token => !/^[a-f0-9]{64}$/.test(token)))) throw new Error('--leave-check requires a current source-check token and keep-local')
  return args
}

async function main(argv) {
  const requestedAt = new Date().toISOString()
  const args = parse(argv)
  if (args.help) return process.stdout.write(HELP)
  if (args.version) return process.stdout.write(`${VERSION}\n`)
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Node 22 or newer is required')
  const paths = layout()
  const out = process.stdout
  const emit = (o) => out.write(`${JSON.stringify(o)}\n`)
  const showPlan = async (plan) => {
    const prior = plan.receiptFile ? await readReceipt(plan.receiptFile).catch(() => null) : null
    if (args.json) return emit({ plan: true, ...plan, heldCount: heldCount(plan.held), remainingCount: plan.remainingCount ?? plan.selection?.from.reduce((sum, source) => sum + source.files.length, 0) ?? null,
      moved: prior?.sessions.length ?? 0, undoRecovery: Boolean(prior?.undoing), sourceLabels: plan.selection?.from.map(source => source.label) ?? prior?.fromAccounts?.map(source => source.label) ?? [] })
    const selection = plan.kind === 'undo' ? 'undo' : plan.kind === 'recover' ? 'finish' : plan.resume ? 'finish' : plan.selection ? `${plan.selection.from.map((a) => `--from "${a.account} ${a.org}"`).join(' ')} --to "${plan.selection.to.account} ${plan.selection.to.org}"` : 'restart'
    out.write(`  restart     Claude Desktop must close before this operation\n  affected    ${[...new Set(plan.affected.map((row) => row.title))].join(', ') || 'no Code workers'}\n  approve     claude-transplant ${selection} --restart-approved ${plan.token}${args.cloud ? ' --cloud' : ''}\n`)
  }
  const partialAdvice = 'Run claude-transplant keep-local to keep moved sessions or claude-transplant undo to put them back.'
  const partialMessage = receipt => stoppedWithWork(receipt) && !needsRecovery(receipt) && !receipt.held?.length && !openCloudChecks(receipt).length
    ? `Move stopped. ${quantity(receiptSummary(receipt).notMoved.length, 'unmoved session remains', 'unmoved sessions remain')} in the sources. ${partialAdvice}` : null
  const showPending = ({ mode, sources, receipt, file }) => {
    const labels = sources.map(source => source.label)
    const kind = { undo: 'Undo', local: 'Held sessions', partial: 'Move stopped', recovery: 'Recovery', cloud: 'Cloud checks' }[mode]
    const reason = mode === 'partial' ? partialMessage(receipt) : 'Finish or undo the pending move before starting another'
    reporter(args.json)('pending', [kind, ...labels].join(' | '))
    process.exitCode = 1
    return args.json
      ? emit({ done: true, ok: false, complete: false, partial: mode === 'partial', receipt: file, summary: mode === 'partial' ? receiptSummary(receipt) : undefined,
        pendingCloud: mode === 'cloud' ? labels.length : 0, pendingUndo: mode === 'undo' ? labels : [], pendingLabels: labels, reason })
      : out.write(`  pending     ${reason}\n`)
  }
  const showMove = async (result) => {
    const report = reporter(args.json)
    if (result?.plan) return showPlan(result.plan)
    if (result?.reason && !result.receipt) {
      process.exitCode = 1
      return args.json ? emit({ done: true, ok: false, code: result.code, retryable: retryableCode(result.code), reason: result.reason, note: result.reason, restartOutcome: result.restartOutcome }) : out.write(`${result.reason}\n`)
    }
    if (result?.deferred) return showPending(result.deferred)
    if (result?.recoveryRequired) {
      process.exitCode = 1
      report('reconciled', `${result.reconciled.title} | ${result.reconciled.error}`)
      return args.json
        ? emit({ done: true, ok: false, code: result.code, recoveryRequired: true, reconciled: result.reconciled, reason: result.reason ?? result.reconciled?.error, receipt: result.file, summary: result.receipt ? receiptSummary(result.receipt) : undefined })
        : out.write('  move        not run, run it again after reviewing the recovery\n')
    }
    if (!result || result.nothing || !result.receipt) return args.json ? emit({ done: true, ok: result?.ok ?? true, moved: 0, restarted: result?.restarted }) : out.write('  nothing to move\n')
    const { file, receipt, checks = [], problems = [], ok } = result
    if (!ok) process.exitCode = 1
    const retired = retiredCount(receipt)
    const active = await signedIn(paths)
    const refresh = !receipt.held?.length && sameAccount(active, receipt.toAccount) && result.targetChanged === true
    const note = result.reason ?? (result.restarted ? 'Claude Desktop reopened after the move' : refresh ? NOTE : null)
    const stopped = file ? partialMessage(receipt) : null
    if (args.json) {
      return emit({ done: true, ok, complete: result.complete, partial: stoppedWithWork(receipt), receipt: file, summary: receiptSummary(receipt), moved: receipt.sessions.length,
        reason: stopped ?? undefined,
        destinationLabel: receipt.to, heldCount: heldCount(receipt.held), heldAutomatic: Boolean(receipt.held?.length) && receipt.held.every(row => row.release === 'worker'),
        sourceLabels: receipt.fromAccounts.map(source => source.label),
        code: result.code ?? (!ok ? problems.length ? 'LOCAL_VERIFICATION_FAILED' : 'MOVE_BLOCKED' : null),
        retryable: retryableCode(result.code),
        cloudArchived: receipt.remote.length, newerCloud: result.newerCloud, pendingCloud: result.pendingCloud, pendingLabels: result.pendingLabels, held: result.held, waiting: waitingSessions(receipt), superseded: receipt.superseded.length - retired, retired, failed: receipt.failed, problems, checks, note, restart: refresh && !result.restarted, restarted: result.restarted, restartOutcome: result.restartOutcome })
    }
    const failure = (f) => `${f.title || f.id} | ${f.error}`, kept = keptCopy(receipt)
    const troubles = [
      ...receipt.failed.filter(f => !kept(f)).map(failure),
      ...problems.map((p) => `${p.title ? `${p.title} | ` : ''}${short(p.id)} | ${p.check} check failed`)
    ]
    if (troubles.length) out.write(`  failed      ${troubles.join('\n              ')}\n`)
    const copies = receipt.failed.filter(kept).map(failure)
    if (copies.length) out.write(`  kept        ${copies.join('\n              ')}\n`)
    if (!file) return
    if (stopped) out.write(`  pending     ${stopped}\n`)
    out.write(`\n  receipt     ${file}\n  undo        npx claude-transplant undo\n${note ? `  then        ${note}\n` : ''}`)
  }
  if (args.cmd === 'phone-names') {
    const result = await restorePhoneNames(paths, { dry: args.dry, automatic: args.automatic })
    if (args.json) return emit(result)
    return out.write(`${quantity(args.dry ? result.eligible : result.restored, 'phone name')} ${args.dry ? 'eligible' : 'restored'}\n`)
  }
  if (args.cmd === 'menubar') return out.on('error', () => {}).write(`${await locked(paths, () => menubar(paths, args.remove, args.snapshot))}\n`)
  if (args.cmd === 'sweep') {
    const result = await sweep(paths, { report: args.json ? reporter(true) : undefined })
    const failed = result.result?.failed ?? result.result?.receipt?.failed ?? result.verification?.failed ?? []
    const notMoved = result.result?.notMoved ?? result.verification?.notMoved ?? []
    const problems = result.result?.receipt?.verification?.problems ?? result.verification?.problems ?? []
    const error = result.error ?? result.verification?.error ?? (problems.length ? problems.map(problemText).join(', ') : !result.ok ? failed.map(row => `${row.title || row.id} | ${row.error}`).join(', ') || 'The previous move failed verification' : null)
    if (!result.ok || error) process.exitCode = 1
    if (args.json) return emit({ swept: true, ok: result.ok && !error, error, code: result.code ?? result.result?.code, retryable: retryableCode(result.code ?? result.result?.code), changed: result.verification?.changed ?? [], recovered: result.recovered,
      receipt: result.result?.file ?? result.verification?.receipt, summary: result.result?.summary ?? result.verification?.summary, failed, notMoved, problems,
      moved: result.result?.added ?? 0, destinationLabel: result.result?.receipt?.to,
      pendingLocal: result.result?.pendingLocal, restart: result.refreshRequired, cloudChecked: result.result?.cloudChecked ?? 0, cloudArchived: result.result?.cloudArchived ?? 0, complete: result.result?.complete ?? result.complete })
    return out.write(error ? `${error}\n` : `${quantity(result.verification?.changed.length ?? 0, 'metadata change')} detected\n`)
  }
  if (args.cmd === 'restart') {
    const result = await executeMove(null, null, paths, { approve: args.restartApproved, report: reporter(args.json) })
    if (result.plan) return showPlan(result.plan)
    if (!result.ok) process.exitCode = 1
    const note = result.reason ?? (result.restarted ? 'Claude Desktop restarted' : 'Claude Desktop is not running')
    return args.json ? emit({ done: true, ok: result.ok, code: result.code, restarted: result.restarted, restartOutcome: result.restartOutcome, note }) : out.write(`${note}\n`)
  }
  if (args.cmd === 'keep-local') {
    const result = await keepLocal(paths, { checks: args.leaveChecks })
    if (result.recoveryRequired || result.refused || result.ok === false) process.exitCode = 1
    if (args.json) {
      if (result.nothing) return emit({ nothing: true })
      if (result.recoveryRequired) return emit({ done: true, ok: false, recoveryRequired: true, reason: 'Recovery must finish before cloud checks can be cancelled' })
      if (result.refused) return emit({ refused: result.refused, code: result.code ?? 'LOCAL_VERIFICATION_FAILED', reason: result.reason ?? 'Moved sessions changed since the move' })
      return emit({ done: true, ok: result.ok, complete: result.complete, partial: stoppedWithWork(result.receipt), keptLocal: result.cancelled, heldCancelled: result.heldCancelled, labels: result.labels, sourceLabels: result.labels, summary: result.summary, failed: result.failed, notMoved: result.notMoved, problems: result.receipt.verification?.problems ?? [] })
    }
    if (result.nothing) return out.write('nothing pending\n')
    if (result.recoveryRequired) return out.write('  refused     recovery must finish before cloud checks can be cancelled\n')
    if (result.refused) return out.write(`  refused     ${result.refused.join('\n              ')}\n`)
    return out.write(`  kept local  ${quantity(result.cancelled, 'cloud check')} cancelled | ${quantity(result.leftInSource, 'unmoved session remains', 'unmoved sessions remain')} in the sources\n`)
  }
  if (args.cmd === 'finish') {
    const report = reporter(args.json)
    const deferred = await deferredWorkflow(paths)
    const result = await finishWorkflow(paths, { approve: args.restartApproved, moveOnly: args.moveOnly, report })
    const stopped = partialMessage(result.receipt)
    if (result.plan) return showPlan(result.plan)
    if (result.ok === false || result.recoveryRequired || result.restoreProblems?.length || (!result.nothing && result.failed?.length) || result.problems?.length || result.pendingUndo?.length) process.exitCode = 1
    if (args.json) {
      if (result.nothing) return emit({ nothing: true, summary: result.summary, failed: result.failed ?? [], problems: result.problems ?? [] })
      if (result.reconciled) return emit({ done: true, ok: false, code: result.code, recoveryRequired: true, reconciled: result.reconciled, reason: result.reason ?? result.reconciled?.error, receipt: result.file, summary: result.receipt ? receiptSummary(result.receipt) : undefined })
      if (result.recoveryRequired) return emit({ done: true, ok: false, recoveryRequired: true, reason: 'Recovery remains pending' })
      if (result.dest) return emit({ undone: result.receipt.at, sessions: result.receipt.sessions.length, restored: retiredCount(result.receipt), cloudRestored: result.receipt.remote?.length ?? 0, restart: Boolean(result.receipt.sessions.length || result.receipt.superseded?.length || result.receipt.remote?.length) })
      return emit({
        done: true,
        ok: result.ok,
        complete: result.complete,
        partial: stoppedWithWork(result.receipt),
        receipt: result.file,
        summary: result.summary,
        moved: result.receipt?.sessions.length ?? 0,
        destinationLabel: result.receipt?.to,
        heldCount: heldCount(result.receipt?.held),
        heldAutomatic: Boolean(result.receipt?.held?.length) && result.receipt.held.every(row => row.release === 'worker'),
        code: result.code ?? (result.restoreProblems?.length ? 'UNDO_BLOCKED' : null),
        retryable: retryableCode(result.code),
        held: result.receipt?.held ?? [],
        waiting: result.receipt ? waitingSessions(result.receipt) : [],
        reason: result.reason ?? stopped ?? undefined,
        restarted: result.restarted,
        cloudArchived: result.cloudArchived ?? 0,
        cloudRestored: result.remoteRestored ?? 0,
        undoPartial: (result.remoteRestored ?? 0) > 0,
        cloudChecked: result.cloudChecked ?? 0,
        newerCloud: result.newerCloud ?? 0,
        pendingCloud: result.pendingCloud ?? 0,
        pendingUndo: result.pendingUndo ?? [],
        pendingLabels: result.pendingLabels ?? result.pendingUndo ?? [],
        failed: result.failed ?? result.receipt?.failed ?? [],
        notMoved: result.notMoved ?? [],
        problems: result.problems ?? [],
        restart: result.restart ?? false
      })
    }
    if (result.nothing) out.write('nothing pending\n')
    if (result.reconciled) return out.write(`recovered   ${result.reconciled.title} | ${result.reconciled.error}\n  finish      not run, review the recovery and try again\n`)
    if (result.recoveryRequired) return out.write('  pending     recovery remains incomplete\n')
    if (result.dest) return out.write(`Undo  ${result.receipt.at} completed\n`)
    if (result.pendingUndo?.length) return out.write(`  pending     sign Claude Desktop into ${result.pendingUndo.join(' or ')} and run finish again\n`)
    if (result.reason) out.write(`  failed      ${result.reason}\n`)
    if (result.failed?.length) out.write(`  ${result.nothing ? 'not moved' : 'failed   '}   ${result.failed.map((failure) => `${failure.title || failure.id} | ${failure.error}`).join('\n              ')}\n`)
    if (result.notMoved?.length) out.write(`  not moved   ${result.notMoved.map(row => `${row.title || row.id} | ${row.error}`).join('\n              ')}\n`)
    if (result.problems?.length) out.write(`  failed      ${result.problems.map(problemText).join('\n              ')}\n`)
    if (result.nothing) return
    if (stopped) return out.write(`  pending     ${stopped}\n`)
    const held = heldCount(result.receipt?.held)
    if (held) out.write(`  pending     ${quantity(held, 'held session')}. Run claude-transplant finish to continue or claude-transplant undo to reverse the move.\n`)
    const pending = result.pendingLabels?.length ? ` | ${result.pendingLabels.join(', ')}` : ''
    const pendingCloud = result.pendingCloud ?? (result.receipt ? openCloudChecks(result.receipt).length : 0)
    if (pendingCloud) return out.write(`  pending     ${quantity(pendingCloud, 'cloud check')}${pending}\n`)
    if (held) return
    return out.write(result.complete ? '  cloud       all source checks complete\n' : '  pending     Move remains incomplete. Run claude-transplant finish or claude-transplant undo.\n')
  }
  if (args.cmd === 'undo') {
    const result = await undo(paths, { approve: args.restartApproved, report: reporter(args.json) })
    if (result.plan) return showPlan(result.plan)
    if (result.reason && !result.receipt) {
      process.exitCode = 1
      return args.json ? emit({ done: true, ok: false, reason: result.reason }) : out.write(`${result.reason}\n`)
    }
    if (result.ok === false || result.changed || result.retained || result.restoreProblems || result.reconciled || result.pendingUndo) process.exitCode = 1
    if (args.json) {
      if (result.nothing) return emit({ nothing: true })
      if (result.reconciled) return emit({ reconciled: result.reconciled, retry: true })
      if (result.pendingUndo) return emit({ done: true, ok: true, complete: false, pendingUndo: result.pendingUndo, pendingLabels: result.pendingUndo, cloudRestored: result.remoteRestored ?? 0, undoPartial: (result.remoteRestored ?? 0) > 0, note: `sign Claude Desktop into ${result.pendingUndo.join(' or ')} and click Finish undo` })
      if (result.retained) return emit({ refused: result.retained.map((r) => `${r.title || r.id} | ${short(r.targetId)}`), retained: true, at: result.receipt.at })
      if (result.changed) return emit({ refused: result.changed, at: result.receipt.at })
      if (result.restoreProblems) return emit({ refused: result.restoreProblems, reason: 'Undo refused, recovery artifacts are missing or blocked', at: result.receipt.at })
      return emit({
        undone: result.receipt.at,
        quarantine: result.dest,
        sessions: result.receipt.sessions.length,
        restored: retiredCount(result.receipt),
        cloudRestored: result.receipt.remote?.length ?? 0,
        note: NOTE,
        restart: Boolean(result.receipt.sessions.length || result.receipt.superseded?.length || result.receipt.remote?.length)
      })
    }
    if (result.nothing) return out.write('nothing to undo\n')
    if (result.reconciled) return out.write(`reconciled  ${result.reconciled.title} | ${result.reconciled.error}\n  undo        not run, run it again if still wanted\n`)
    const { receipt } = result
    out.write(`Undo  ${receipt.at} | ${receipt.from.join(' + ')} → ${receipt.to}\n`)
    if (result.pendingUndo) return out.write(`  pending     sign Claude Desktop into ${result.pendingUndo.join(' or ')} and run finish\n`)
    if (result.retained) {
      const rows = result.retained.map((r) => `    ${r.title || r.id} | ${short(r.targetId)}`).join('\n')
      return out.write(`  refused | ${result.retained.length} interrupted copies changed and remain in place\n${rows}\n`)
    }
    if (result.changed) {
      return out.write(`  refused | ${result.changed.length} sessions changed since the move | nothing changed\n${result.changed.map((t) => `    ${t}`).join('\n')}\n`)
    }
    if (result.restoreProblems) {
      return out.write(`  refused | source recovery is incomplete | nothing changed\n${result.restoreProblems.map((t) => `    ${t}`).join('\n')}\n`)
    }
    const back = retiredCount(receipt)
    const cloudBack = receipt.remote?.length ?? 0
    return out.write([
      receipt.sessions.length ? `  ${count(receipt.sessions.length)} desktop records → quarantine` : null,
      back ? `  ${count(back)} source records put back` : null,
      cloudBack ? `  ${count(cloudBack)} cloud mirrors restored` : null,
      `  chat messages preserved ✓${receipt.sessions.some(row => row.bridgeAppend) ? ' | local bridge metadata preserved or restored' : ''}`,
      `  quarantine  ${result.dest}`,
      `  then        ${NOTE}`,
      ''
    ].filter((line) => line !== null).join('\n'))
  }
  if (args.cmd === 'accounts') await learnDesktopLogin(paths)
  const all = await accounts(paths)
  if (args.cmd === 'accounts') {
    if (args.json) {
      let recoveryProblem = null
      const latest = await latestReceipt(paths).catch(error => {
        if (error.code !== 'OLDER_MOVE') throw error
        recoveryProblem = { receipt: error.file, error: error.message, code: error.code }
        return null
      })
      recoveryProblem ??= latest?.corrupt ? { receipt: latest.file, error: 'The move record is unreadable' } : latest?.receipt?.localRecovery?.blocked ? { receipt: latest.file, error: latest.receipt.localRecovery.blocked } : null
      const deferred = await deferredWorkflow(paths, latest).catch(error => {
        recoveryProblem = { receipt: latest.file, error: error.message }
        return null
      })
      const table = deferred ? processTable(paths.claudeApp) : []
      const identity = deferred ? await signedIn(paths, table) : null
      const timeouts = deferred?.mode === 'local' ? await idleTimeouts(paths, table) : new Map()
      const summary = latest?.receipt ? receiptSummary(latest.receipt) : null
      const done = summary && !deferred && !recoveryProblem && !needsRecovery(latest.receipt) && finishOkay(latest.receipt) ? all.find(row => sameAccount(row, latest.receipt.toAccount ?? {}))?.label ?? latest.receipt.to : null
      const destination = all.find(account => account.active)
      const links = phoneLinks(latest?.receipt, destination)
      const phoneTitleKeys = links.map(link => phoneKey(latest.receipt, [link]))
      const involved = row => [...(deferred?.sources ?? []), deferred?.receipt.toAccount].some(other => other && sameAccount(other, row))
      return emit(all.filter(row => !idleStray(row) || involved(row)).map(({ account, org, email, orgName, label, stats, active, signedIn, identityState, sessions, unreadable, activeAt, stray }) => {
        const source = deferred?.sources.find((candidate) => sameAccount(candidate, { account, org }))
        const waiting = source ? deferred.mode === 'local'
          ? waitingSessions({ held: deferred.receipt.held?.filter(held => held.sources.some(member => sameAccount(member, source))), cloudChecks: deferred.receipt.cloudChecks.filter(check => sameAccount(check, source)) })
          : source.waiting ?? [] : []
        const current = all.find(row => row.active), scheduler = table.some(row => desktopExecutable(row.executable)) &&
          (!current || [source, deferred?.receipt.toAccount].some(row => sameAccount(row, current))) &&
          (deferred?.receipt.held ?? []).some(row => row.release !== 'worker')
        const presentation = pendingPresentation(deferred?.receipt ?? {}, source, { active, signedIn }, deferred?.mode, table, scheduler, timeouts, identity)
        return {
          account,
          org,
          email,
          orgName,
          label,
          stats,
          active,
          signedIn,
          identityState,
          stray,
          sessions: sessions.length,
          unreadable: unreadable.length,
          activeAt,
          pending: source ? deferred.mode : null,
          ...presentation,
          pendingWaiting: waiting,
          pendingCancel: source && deferred.mode === 'cloud' ? cloudCancelToken(latest.file, source) : null,
          kept: Boolean(latest?.receipt?.cloudChecks?.some(check => sameAccount(check, { account, org }) && check.status === 'cancelled')),
          phoneTitleKeys: active ? phoneTitleKeys : undefined,
          receiptMoved: summary?.moved ?? null,
          receiptSummary: summary,
          receiptDone: done,
          receiptDestination: source ? `${deferred.receipt.toAccount.account}/${deferred.receipt.toAccount.org}` : null,
          pendingFailures: source?.failures ?? [],
          receipt: latest?.file ?? null,
          recoveryProblem
        }
      }))
    }
    const shown = all.filter((a) => !idleStray(a))
    if (!shown.length) return out.write('no accounts found\n')
    const width = Math.max(...shown.map((a) => a.label.length))
    return out.write(`${shown.map((a) => `  ${a.label.padEnd(width)}  ${a.stats}`).join('\n')}\n`)
  }
  if (args.cmd) throw new Error(`unknown command ${args.cmd}`)
  let from
  let to
  if (args.to) {
    from = args.from.map((sel) => find(all, sel))
    to = find(all, args.to, true)
  } else {
    if (!process.stdin.isTTY) throw new Error('no terminal, pass --from and --to')
    from = await pick('From', all.filter((a) => !idleStray(a)), true)
    to = (await pick('To', all.filter((a) => !from.includes(a) && !a.stray), false))[0]
  }
  if (new Set(from.map((account) => `${account.account}/${account.org}`)).size !== from.length) throw new Error('from accounts must be unique')
  if (from.includes(to)) throw new Error('to must differ from from')
  const report = reporter(args.json)
  let cloud = null
  let cloudError = null
  if (args.cloud && !args.restartApproved) {
    try { cloud = await cloudClient(paths) } catch (error) { cloudError = error.message }
  }
  const deferred = await deferredWorkflow(paths)
  if (deferred) return showPending(deferred)
  if (!args.json) out.write(`From  ${describe(from)}\nTo    ${to.label}\n\n`)
  const summary = (inv) => {
    const tally = (items, target) => items.filter((item) => Boolean(item.target) === target).length
    const sourceUnreadable = tally(inv.unreadable, false)
    const targetUnreadable = tally(inv.unreadable, true)
    const sourceRejected = tally(inv.rejected, false)
    const targetRejected = tally(inv.rejected, true)
    report('inventory', [
      `${count(inv.total)} records`,
      inv.missing.length ? `${count(inv.missing.length)} without history` : null,
      sourceUnreadable ? `${count(sourceUnreadable)} source unreadable` : null,
      targetUnreadable ? `${count(targetUnreadable)} target unreadable` : null,
      sourceRejected ? `${count(sourceRejected)} source rejected` : null,
      targetRejected ? `${count(targetRejected)} target rejected` : null,
      inv.twice ? `${count(inv.twice)} compatible source versions` : null,
      inv.apart ? `${count(inv.apart)} overlapping versions, kept separate` : null,
      inv.there.length ? `${count(inv.there.length)} already there` : null,
      inv.blocked.length ? `${count(inv.blocked.length)} blocked` : null,
      inv.cloud?.matches.length ? `${count(inv.cloud.matches.length)} cloud mirrors` : null,
      inv.cloud?.blocked.length ? `${count(inv.cloud.blocked.length)} cloud blocked` : null,
      inv.cloud?.waiting?.length ? `${count(inv.cloud.waiting.length)} remote sessions open` : null,
      inv.cloud?.later.length ? `${count(inv.cloud.later.length)} newer cloud sessions left for next move` : null,
      inv.pendingCloud ? `${quantity(inv.pendingCloud, 'cloud check')} pending` : null,
      `${count(inv.move.length)} to move`
    ].filter(Boolean).join(' | '))
    if (inv.cloudError) report('cloud', `deferred | ${inv.cloudError}`)
  }
  if (args.dry) {
    const p = await recoveryPending(paths)
    if (p) {
      let text = `${p.receipt?.sessions?.length ?? 0} sessions | interrupted finalization, reconciled on the next move`
      if (p.corrupt) text = `${p.name} | corrupt receipt, set aside on the next move`
      else if (p.receipt.pending) text = `${p.receipt.pending.title} | interrupted record placement, reconciled on the next move`
      else if (p.receipt.retiring) text = `${p.receipt.retiring.length} entries | interrupted retirement, reconciled on the next move`
      else if (p.receipt.undoing) text = `${p.receipt.undoing.length} sessions | interrupted undo, reconciled on the next move`
      report('pending', text)
      process.exitCode = 1
      return args.json ? emit({ done: true, ok: false, dry: true, recoveryRequired: true, planned: null }) : out.write('  dry run     plan unavailable until the next move reconciles this state\n')
    }
    const inv = await inventory(from, to, paths, report, { cloud, cloudRequested: args.cloud, cloudError })
    summary(inv)
    const retiring = owners(inv.sources, carrying(inv, inv.move.map((history) => ({ history })))).filter(({ s, owner }) => !retirementOwnership(inv, s, owner)).length
    if (retiring) report('retire', `${count(retiring)} source records once the target records verify`)
    const failures = inventoryFailures(inv)
    if (failures.length) process.exitCode = 1
    return args.json
      ? emit({ done: true, ok: !failures.length, dry: true, moved: 0, planned: inv.move.length, cloudPlanned: inv.cloud.matches.length, pendingCloud: inv.pendingCloud, retiring, failed: failures })
      : out.write(inv.move.length || retiring ? '  dry run     nothing written\n' : failures.length ? '  dry run     blocked records must be resolved\n' : '  nothing to move\n')
  }
  const result = await executeMove(from, to, paths, { report, cloud, cloudRequested: args.cloud, cloudError, requestedAt, approve: args.restartApproved, moveOnly: args.moveOnly, summary })
  return showMove(await completeActiveCloud(result, paths, { cloud, report }))
}

const invoked = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
})()

if (invoked) {
  main(process.argv.slice(2)).catch((error) => {
    if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify({ done: !process.argv.includes('sweep'), swept: process.argv.includes('sweep'), ok: false, code: typeof error.code === 'string' ? error.code : 'COMMAND_FAILED', retryable: retryableCode(error.code), reason: error.message, error: error.message })}\n`)
    process.stderr.write(`claude-transplant: ${error.message}\n`)
    process.exitCode = error.code === 130 ? 130 : 1
  })
}
