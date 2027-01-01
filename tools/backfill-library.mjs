// 回填分类库：扫描 DSH 会话日志，把历次 handoff_note 写入里的「已做改动」「死路」
// 沉淀进分类库（只读日志、不改会话）。
//
// 用法（在插件目录里）：
//   node tools/backfill-library.mjs [--sessions <DSH_HOME/sessions>] [--library <file>]
//                                    [--skip-presets fishbowl-town] [--max-entries 1000] [--dry-run]
//
// 默认值：sessions = $DSH_HOME/sessions；library = $DSH_HOME/handoff-note/library.json。
// 幂等：同一条目（kind + 项目 + 文本）会合并去重，只累加 seen / 更新时间；可重复运行。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  defaultLibraryFile,
  entriesFromNote,
  filesFromNote,
  libraryStats,
  loadLibrary,
  projectOfCwd,
  saveLibrary,
  statsLine,
  titleOfNote,
  upsertEntries,
  upsertTask,
  upsertTaskFromNote,
} from '../lib/library.js'
import { foldNote, scanSensitive } from '../lib/handoff.js'

const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const options = {
  sessions: path.join(dshHome, 'sessions'),
  library: defaultLibraryFile(),
  skipPresets: ['fishbowl-town'],
  maxEntries: 1000,
  dryRun: false,
}

const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i += 1) {
  const flag = argv[i]
  if (flag === '--dry-run') options.dryRun = true
  else if (flag === '--sessions') options.sessions = argv[++i]
  else if (flag === '--library') options.library = argv[++i]
  else if (flag === '--skip-presets') options.skipPresets = argv[++i].split(',').map((s) => s.trim()).filter(Boolean)
  else if (flag === '--max-entries') options.maxEntries = Math.round(Number(argv[++i])) || 1000
  else if (flag === '--help' || flag === '-h') {
    console.log('用法：node tools/backfill-library.mjs [--sessions <dir>] [--library <file>] [--skip-presets a,b] [--max-entries 1000] [--dry-run]')
    process.exit(0)
  } else {
    console.error(`未知参数：${flag}（--help 看用法）`)
    process.exit(2)
  }
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** 把 .jsonl.zstd 会话日志按 zstd 帧解开、拼成事件数组。 */
function readEvents(file) {
  const buf = fs.readFileSync(file)
  const starts = []
  for (let i = 0; i + 4 <= buf.length; i += 1) {
    if (buf.compare(ZSTD_MAGIC, 0, 4, i, i + 4) === 0) starts.push(i)
  }
  let carry = ''
  const events = []
  for (let k = 0; k < starts.length; k += 1) {
    const end = k + 1 < starts.length ? starts[k + 1] : buf.length
    let text
    try {
      text = zlib.zstdDecompressSync(buf.subarray(starts[k], end)).toString('utf8')
    } catch {
      continue
    }
    const lines = (carry + text).split('\n')
    carry = lines.pop()
    for (const line of lines) {
      if (!line.startsWith('{')) continue
      try {
        events.push(JSON.parse(line))
      } catch {
        // 单行损坏跳过，不影响其它事件。
      }
    }
  }
  return events
}

function sessionFiles(root) {
  const out = []
  let workspaces = []
  try {
    workspaces = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch {
    return out
  }
  for (const ws of workspaces) {
    const wsDir = path.join(root, ws.name)
    let dirs = []
    try {
      dirs = fs.readdirSync(wsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    } catch {
      continue
    }
    for (const dir of dirs) {
      const file = path.join(wsDir, dir.name, 'session.v4.jsonl.zstd')
      try {
        if (fs.statSync(file).isFile()) out.push({ file, dir: dir.name, workspace: ws.name })
      } catch {
        // 没有日志的目录跳过。
      }
    }
  }
  return out
}

const files = sessionFiles(options.sessions)
console.log(`扫描 ${files.length} 个会话文件（${options.sessions}）…`)
const incoming = []
const library = loadLibrary(options.library)
const totals = { sessionsWithNotes: 0, calls: 0, skippedPreset: 0, errors: 0 }
const seenProjects = new Set()

for (const { file, dir } of files) {
  let events
  try {
    events = readEvents(file)
  } catch (error) {
    totals.errors += 1
    continue
  }
  if (events.length === 0) continue
  const header = events[0] && events[0].type === 'session' ? events[0] : {}
  const preset = typeof header.agentPreset === 'string' ? header.agentPreset : ''
  if (preset && options.skipPresets.includes(preset)) {
    totals.skippedPreset += 1
    continue
  }
  const sessionId = typeof header.id === 'string' && header.id ? header.id : dir
  const cwd = typeof header.cwd === 'string' ? header.cwd : ''
  const project = projectOfCwd(cwd)
  let sessionHasData = false
  let lastWriteAt = 0
  let lastTaskGoal = ''
  let lastNoteId = ''
  let clearAt = 0
  let clearSeq = null
  const doneSet = new Set()
  const failSet = new Set()
  const taskFiles = []
  const failed = new Set()
  for (const event of events) {
    if (event.type !== 'tool/result') continue
    const message = event.data && event.data.message
    if (!message || message.isError !== true) continue
    const callId = message.toolCallId ?? message.callId
    if (callId) failed.add(String(callId))
  }
  for (const event of events) {
    if (!event || event.type !== 'tool/call') continue
    const data = event.data
    if (!data || data.name !== 'handoff_note') continue
    totals.calls += 1
    if (data.callId && failed.has(String(data.callId))) continue
    let args
    try {
      args = JSON.parse(String(data.arguments ?? '{}'))
    } catch {
      continue
    }
    if (!args || typeof args !== 'object') continue
    const action = typeof args.action === 'string' && args.action ? args.action : 'write'
    if (action === 'clear') {
      clearAt = Number(event.time) || clearAt
      clearSeq = typeof event.seq === 'number' ? event.seq : clearSeq
      continue
    }
    if (action !== 'write' && action !== 'import') continue
    let source = args
    if (action === 'import') {
      if (args.note && typeof args.note === 'object') source = args.note
      else if (typeof args.note === 'string') {
        try {
          source = JSON.parse(args.note)
        } catch {
          continue
        }
      } else continue
    }
    const rawChanges = Array.isArray(source.changes) ? source.changes : []
    const rawDeadEnds = Array.isArray(source.dead_ends) ? source.dead_ends : Array.isArray(source.deadEnds) ? source.deadEnds : []
    const note = {
      changes: rawChanges.filter((change) => change && change.what && scanSensitive(String(change.what)).count === 0),
      deadEnds: rawDeadEnds.filter((line) => typeof line === 'string' && line.trim() && scanSensitive(line).count === 0),
    }
    if (typeof source.task_goal === 'string' && source.task_goal.trim()) lastTaskGoal = source.task_goal
    if (typeof source.note_id === 'string' && source.note_id.trim()) lastNoteId = source.note_id
    lastWriteAt = Math.max(lastWriteAt, Number(event.time) || 0)
    if (note.changes.length === 0 && note.deadEnds.length === 0) continue
    for (const change of note.changes) doneSet.add(String(change.what).trim())
    for (const line of note.deadEnds) failSet.add(String(line).trim())
    for (const f of filesFromNote(note, 16)) if (!taskFiles.includes(f)) taskFiles.push(f)
    const entries = entriesFromNote(note, {
      project,
      projectPath: cwd,
      sessionId,
      seq: typeof event.seq === 'number' ? event.seq : null,
      noteId: typeof args.note_id === 'string' ? args.note_id : typeof source.note_id === 'string' ? source.note_id : '',
      at: Number(event.time) || Date.now(),
    })
    if (entries.length > 0) {
      incoming.push(...entries)
      sessionHasData = true
      if (project) seenProjects.add(project)
    }
  }
  if (sessionHasData) totals.sessionsWithNotes += 1
  // --- 任务卡：任务结束（clear）→ 已结束；笔记仍在 → 按最终便签（title/计数/文件/status）；其他有内容 → 兜底归类。
  try {
    const foldedFinal = foldNote(events, { archiveCap: 4500 })
    if (foldedFinal.note) {
      // 历史回填里，很久没再更新的任务（超过 24h）按「已结束」归类；最近还在写的是进行中。
      const stale = !lastWriteAt || Date.now() - lastWriteAt > 24 * 60 * 60 * 1000
      upsertTaskFromNote(library, foldedFinal.note, {
        project,
        projectPath: cwd,
        sessionId,
        seq: foldedFinal.updatedSeq,
        at: lastWriteAt || foldedFinal.note.startedAt || Date.now(),
        ...(stale ? { status: 'closed' } : {}),
      })
    } else if (sessionHasData && lastTaskGoal) {
      upsertTask(library, {
        project,
        projectPath: cwd,
        sessionId,
        noteId: lastNoteId,
        title: titleOfNote({ taskGoal: lastTaskGoal }),
        status: 'closed',
        done: doneSet.size,
        fail: failSet.size,
        files: taskFiles.slice(0, 16),
        seq: clearSeq,
        at: clearAt || lastWriteAt || Date.now(),
      })
    }
  } catch {
    // 单个会话的任务卡失败不影响条目回填。
  }
}

const result = upsertEntries(library, incoming, { maxEntries: options.maxEntries, at: Date.now() })
if (!options.dryRun) saveLibrary(options.library, library)
const stats = libraryStats(library)
console.log(
  `完成：扫到 handoff 调用 ${totals.calls} 次；有可沉淀内容的会话 ${totals.sessionsWithNotes} 个；跳过后台 preset ${totals.skippedPreset} 个；读失败 ${totals.errors} 个。`,
)
console.log(`本次条目：新增 ${result.added} 条、合并更新 ${result.updated} 条；库共 ${result.total} 条（${options.library}）${options.dryRun ? '【dry-run，未写盘】' : ''}`)
console.log(`统计：${statsLine(stats)}`)
console.log(`注：同一会话里重复写入的条目已去重；本轮只取「写入参数里出现过的」changes / dead_ends（含历史上被自动归档的旧条目）；任务卡按会话/任务归类，清空过的任务记为已结束。`)
