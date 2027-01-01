// 分类库（跨会话）：把往期便签里的「做过的」（changes）与「失败总结」（dead_ends）
// 沉淀成一个跨会话可继承的库，按项目分类。新会话的系统提示里自动带上本项目摘要，
// 需要更多细节/来源时用 handoff_library 工具查——减少模型重复查询、重复踩坑。
//
// 设计约束：
// - 原任务连续（便签 + 换窗）不变：库只是旁路采集与注入，不改便签/换窗语义。
// - 库文件默认在 $DSH_HOME/handoff-note/library.json（DSH_HOME 缺省 ~/.dsh）。
// - 纯函数（upsert / search / digest）与文件存取分开，便于自检与回填脚本复用。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

export const LIBRARY_VERSION = 1
export const LIBRARY_KINDS = Object.freeze(['done', 'fail'])
export const KIND_LABEL = Object.freeze({ done: '做过的', fail: '失败总结' })
export const STATUS_LABEL = Object.freeze({ verified: '已验', unverified: '未验', failed: '失败' })
const DONE_STATUS = new Set(['verified', 'unverified', 'failed'])
const DEFAULT_MAX_ENTRIES = 1000
const DEFAULT_DIGEST_CHARS = 1200

/** 默认库文件路径：$DSH_HOME/handoff-note/library.json（DSH_HOME 缺省 ~/.dsh）。 */
export function defaultLibraryFile(env = process.env, home = os.homedir()) {
  const dshHome =
    env && typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim()
      ? env.DSH_HOME.trim()
      : path.join(home, '.dsh')
  return path.join(dshHome, 'handoff-note', 'library.json')
}

/** 把会话的 cwd 归类成项目名（目录名）；没有 cwd 返回空串。 */
export function projectOfCwd(cwd) {
  const raw = typeof cwd === 'string' ? cwd.trim() : ''
  if (!raw) return ''
  const parts = raw.replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : ''
}

function normalizeProject(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 条目文本归一：折叠空白、去首尾空白。 */
export function normalizeEntryText(value) {
  return (typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim()
}

/** 去重键：kind + project + 规范化文本（忽略大小写）。 */
function entryId(kind, project, text) {
  return createHash('sha1')
    .update(`${kind}\n${project}\n${normalizeEntryText(text).toLowerCase()}`)
    .digest('hex')
    .slice(0, 16)
}

export function emptyLibrary() {
  return { version: LIBRARY_VERSION, updatedAt: 0, entries: [], tasks: [] }
}

const recency = (a, b) => (Number(b.lastSeenAt) || 0) - (Number(a.lastSeenAt) || 0) || String(a.id).localeCompare(String(b.id))

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const kind = raw.kind === 'fail' ? 'fail' : raw.kind === 'done' ? 'done' : null
  const text = normalizeEntryText(raw.text)
  if (!kind || text.length < 4) return null
  const project = normalizeProject(raw.project)
  const at = Number(raw.at) || 0
  const seqNum = Number(raw.seq)
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : entryId(kind, project, text),
    kind,
    text,
    status: kind === 'done' ? (DONE_STATUS.has(raw.status) ? raw.status : 'unverified') : null,
    project,
    projectPath: typeof raw.projectPath === 'string' ? raw.projectPath : '',
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    seq: Number.isFinite(seqNum) ? seqNum : null,
    noteId: typeof raw.noteId === 'string' ? raw.noteId : '',
    at,
    lastSeenAt: Number(raw.lastSeenAt) || at,
    seen: Math.max(1, Math.round(Number(raw.seen) || 1)),
    sessions: Array.isArray(raw.sessions) ? raw.sessions.filter((s) => typeof s === 'string').slice(-3) : [],
  }
}

/** 读入对象归一成合法库（损坏/缺字段的条目丢弃、重复 id 合并）。 */
export function normalizeLibrary(raw) {
  const lib = emptyLibrary()
  if (!raw || typeof raw !== 'object') return lib
  lib.updatedAt = Number(raw.updatedAt) || 0
  const list = Array.isArray(raw.entries) ? raw.entries : []
  for (const item of list) {
    const entry = normalizeEntry(item)
    if (!entry) continue
    const prev = lib.entries.find((e) => e.id === entry.id)
    if (!prev) {
      lib.entries.push(entry)
      continue
    }
    if ((entry.lastSeenAt || 0) >= (prev.lastSeenAt || 0)) {
      Object.assign(prev, entry, { seen: Math.max(prev.seen || 1, entry.seen || 1), sessions: [...new Set([...(prev.sessions || []), ...(entry.sessions || [])])].slice(-3) })
    }
  }
  lib.entries.sort(recency)
  // 任务卡（0.1.9+）：一次任务一张；旧库没有 tasks 字段 → 空数组。
  const tasks = Array.isArray(raw.tasks) ? raw.tasks.map(normalizeTask).filter(Boolean) : []
  const taskMap = new Map()
  for (const task of tasks) {
    const prev = taskMap.get(task.id)
    if (!prev || (task.updatedAt || 0) >= (prev.updatedAt || 0)) taskMap.set(task.id, task)
  }
  lib.tasks = [...taskMap.values()].sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
  return lib
}

/**
 * 从一张便签里提取分类库条目：changes → 做过的（带状态）；dead_ends → 失败总结。
 * @param {{changes?: Array, deadEnds?: Array}|null} note
 * @param {{project?: string, projectPath?: string, sessionId?: string, seq?: number|null, noteId?: string, at?: number}} meta
 */
export function entriesFromNote(note, meta = {}) {
  const at = Number(meta.at) || Date.now()
  const base = {
    project: normalizeProject(meta.project),
    projectPath: typeof meta.projectPath === 'string' ? meta.projectPath : '',
    sessionId: typeof meta.sessionId === 'string' ? meta.sessionId : '',
    seq: Number.isFinite(Number(meta.seq)) ? Number(meta.seq) : null,
    noteId: typeof meta.noteId === 'string' ? meta.noteId : '',
    at,
  }
  const out = []
  const changes = note && Array.isArray(note.changes) ? note.changes : []
  for (const change of changes) {
    const text = normalizeEntryText(change && change.what)
    if (text.length < 4) continue
    out.push({ ...base, kind: 'done', text, status: DONE_STATUS.has(change.status) ? change.status : 'unverified' })
  }
  const deadEnds = note && Array.isArray(note.deadEnds) ? note.deadEnds : []
  for (const line of deadEnds) {
    const text = normalizeEntryText(line)
    if (text.length < 4) continue
    out.push({ ...base, kind: 'fail', text, status: null })
  }
  return out
}

// --- 任务卡（每次任务一张小便签：标题 / 状态 / 计数 / 涉及文件 / 来源）----------
export const TASK_STATUS_LABEL = Object.freeze({ active: '进行中', done: '已完成', closed: '已结束' })
const TASK_STATUSES = new Set(['active', 'done', 'closed'])
const FILE_EXT = 'js|mjs|cjs|ts|tsx|jsx|json|md|py|yml|yaml|css|html|svg|ps1|sh|bat|toml'
// 路径识别：Windows 绝对路径照收；相对路径/裸文件名必须带已知扩展名（不把「tasks/task」「ss/grep/systemctl」这类散文斜杠当路径）。
const PATH_PATTERN = new RegExp(
  `(?:[A-Za-z]:[\\\\/][A-Za-z0-9_@~+.\\-\\\\/:+#=]+|(?:[\\w.@-]+[\\\\/])+[\\w.@-]+\\.(?:${FILE_EXT})(?:#L\\d+(?:-L?\\d+)?)?|\\b[\\w.-]+\\.(?:${FILE_EXT})\\b)`,
  'g',
)

/** 展开 `C:/dir/{a.js、b.js}` 这种写在一处的路径列表（便签里常见的简写）。返回 [路径, 剩余文本]。 */
function expandBracePaths(text) {
  const paths = []
  const rest = text.replace(/([A-Za-z]:[\\/][A-Za-z0-9_@~+.\-\\/:+#=]+)\{([^{}]+)\}/g, (whole, prefix, inner) => {
    const before = paths.length
    for (const part of inner.split(/[、,，]/)) {
      const item = part.trim()
      if (!item) continue
      paths.push(`${prefix}${item}`)
    }
    return paths.length > before ? ' ' : whole
  })
  return { paths, rest }
}

/** 从文本里抽文件路径 / 文件名（「忘了位置」时快速定位用）。 */
export function extractPaths(text) {
  const out = []
  const seen = new Set()
  if (typeof text !== 'string' || !text) return out
  const { paths: expanded, rest } = expandBracePaths(text)
  for (const item of expanded) {
    if (seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  const re = new RegExp(PATH_PATTERN.source, 'g')
  let match
  while ((match = re.exec(rest)) !== null) {
    const raw = match[0].replace(/[.,;:/\\]+$/g, '')
    if (raw.length < 3) continue
    const key = raw.replace(/#L\d+(?:-L?\d+)?$/, '')
    if (seen.has(key)) continue
    seen.add(key)
    out.push(key)
  }
  return out
}

/** 任务标题：取 task_goal 的第一句（到 ；/。/ 为止），最多 44 字。 */
export function titleOfNote(note) {
  const raw = normalizeEntryText(note && note.taskGoal)
  if (!raw) return '（未命名任务）'
  const head = raw.split(/[；;。]/)[0].trim() || raw
  return head.length > 44 ? `${head.slice(0, 43)}…` : head
}

export function taskKeyOf({ project = '', sessionId = '', noteId = '' } = {}) {
  const projectName = normalizeProject(project)
  const note = normalizeEntryText(noteId)
  return note ? `${projectName}|note:${note}` : `${projectName}|session:${typeof sessionId === 'string' ? sessionId : ''}`
}

function taskIdOf(key) {
  return createHash('sha1').update(key).digest('hex').slice(0, 12)
}

/** 一张便签涉及的文件（改过的、死路、指针、约束里出现的路径/文件名），去重保序，最多 limit 个。 */
export function filesFromNote(note, limit = 16) {
  if (!note || typeof note !== 'object') return []
  const texts = []
  for (const change of Array.isArray(note.changes) ? note.changes : []) if (change && typeof change.what === 'string') texts.push(change.what)
  for (const list of [note.deadEnds, note.readPointers, note.constraints]) {
    if (Array.isArray(list)) for (const item of list) if (typeof item === 'string') texts.push(item)
  }
  const out = []
  const seen = new Set()
  for (const text of texts) {
    for (const p of extractPaths(text)) {
      if (seen.has(p)) continue
      seen.add(p)
      out.push(p)
      if (out.length >= limit) return out
    }
  }
  return out
}

function normalizeTask(raw) {
  if (!raw || typeof raw !== 'object') return null
  const project = normalizeProject(raw.project)
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : ''
  const noteId = normalizeEntryText(raw.noteId)
  const id = typeof raw.id === 'string' && raw.id ? raw.id : taskIdOf(taskKeyOf({ project, sessionId, noteId }))
  return {
    id,
    project,
    projectPath: typeof raw.projectPath === 'string' ? raw.projectPath : '',
    title: normalizeEntryText(raw.title).slice(0, 60) || '（未命名任务）',
    noteId,
    sessionId,
    status: TASK_STATUSES.has(raw.status) ? raw.status : 'active',
    done: Math.max(0, Math.round(Number(raw.done) || 0)),
    fail: Math.max(0, Math.round(Number(raw.fail) || 0)),
    files: Array.isArray(raw.files) ? raw.files.filter((f) => typeof f === 'string').slice(0, 16) : [],
    lastSeq: Number.isFinite(Number(raw.lastSeq)) ? Number(raw.lastSeq) : null,
    startedAt: Number(raw.startedAt) || 0,
    updatedAt: Number(raw.updatedAt) || 0,
    closedAt: Number.isFinite(Number(raw.closedAt)) ? Number(raw.closedAt) : null,
  }
}

const taskRecency = (a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) || String(a.id).localeCompare(String(b.id))

/**
 * 新建 / 更新一张任务卡。同一次任务（project + noteId，没有 noteId 时 project + sessionId）始终是同一张卡；
 * 封顶 300 张，超出按最近更新保留。
 */
export function upsertTask(library, input = {}) {
  const lib = library && typeof library === 'object' ? library : emptyLibrary()
  if (!Array.isArray(lib.tasks)) lib.tasks = []
  const project = normalizeProject(input.project)
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
  const noteId = normalizeEntryText(input.noteId)
  const id = taskIdOf(taskKeyOf({ project, sessionId, noteId }))
  const at = Number(input.at) || Date.now()
  let task = lib.tasks.find((item) => item.id === id)
  if (!task) {
    task = normalizeTask({ id, project, sessionId, noteId, title: input.title })
    task.startedAt = at
    task.updatedAt = at
    lib.tasks.push(task)
  }
  if (input.title) task.title = normalizeEntryText(input.title).slice(0, 60) || task.title
  if (input.projectPath) task.projectPath = String(input.projectPath)
  if (noteId) task.noteId = noteId
  if (sessionId) task.sessionId = sessionId
  if (TASK_STATUSES.has(input.status)) {
    task.status = input.status
    task.closedAt = input.status === 'closed' ? at : null
  }
  if (Number.isFinite(Number(input.done))) task.done = Math.max(0, Math.round(Number(input.done)))
  if (Number.isFinite(Number(input.fail))) task.fail = Math.max(0, Math.round(Number(input.fail)))
  if (Array.isArray(input.files)) {
    task.files = [...new Set([...input.files.filter((f) => typeof f === 'string'), ...(task.files || [])])].slice(0, 16)
  }
  if (Number.isFinite(Number(input.seq))) task.lastSeq = Number(input.seq)
  task.updatedAt = Math.max(Number(task.updatedAt) || 0, at)
  lib.updatedAt = Math.max(Number(lib.updatedAt) || 0, at)
  const maxTasks = 300
  if (lib.tasks.length > maxTasks) {
    lib.tasks.sort(taskRecency)
    lib.tasks = lib.tasks.slice(0, maxTasks)
  }
  return task
}

/** 从一张便签更新任务卡（写便签 / 导入 / 清空时调用；meta.closed=true 表示任务结束）。 */
export function upsertTaskFromNote(library, note, meta = {}) {
  if (!note) return null
  const at = Number(meta.at) || Date.now()
  let status = note.goalDone === true ? 'done' : 'active'
  if (meta.closed === true) status = 'closed'
  else if (meta.status && TASK_STATUSES.has(meta.status)) status = meta.status
  return upsertTask(library, {
    project: meta.project,
    projectPath: meta.projectPath,
    sessionId: meta.sessionId,
    noteId: note.noteId || meta.noteId || '',
    title: titleOfNote(note),
    status,
    done: Array.isArray(note.changes) ? note.changes.length : 0,
    fail: Array.isArray(note.deadEnds) ? note.deadEnds.length : 0,
    files: filesFromNote(note),
    seq: meta.seq ?? null,
    at,
  })
}

/** 最近任务卡（可按项目/关键词过滤；默认按最近更新排序）。 */
export function listTasks(library, { project, query = '', limit = 10 } = {}) {
  const lib = library && Array.isArray(library.tasks) ? library : emptyLibrary()
  const max = Math.max(1, Math.min(100, Math.round(Number(limit) || 10)))
  const wantProject = normalizeProject(project)
  const tokens = queryTokens(query)
  const scored = []
  for (const task of lib.tasks || []) {
    if (wantProject && task.project !== wantProject) continue
    let score = 0
    if (tokens.length > 0) {
      const hay = `${task.title} ${task.project} ${task.noteId} ${(task.files || []).join(' ')}`.toLowerCase()
      for (const token of tokens) score += countOccurrences(hay, token) * (token.length >= 4 ? 3 : token.length === 3 ? 2 : 1)
      if (score <= 0) continue
    }
    scored.push({ task, score })
  }
  scored.sort((a, b) => b.score - a.score || taskRecency(a.task, b.task))
  return scored.slice(0, max).map((item) => item.task)
}

/** 按 id（或前缀）/ 标题关键词找一张任务卡。 */
export function findTask(library, { id = '', query = '', project = '' } = {}) {
  const lib = library && Array.isArray(library.tasks) ? library : emptyLibrary()
  const wantProject = normalizeProject(project)
  const tasks = (lib.tasks || []).filter((task) => !wantProject || task.project === wantProject)
  const key = normalizeEntryText(id)
  if (key) {
    const hit = tasks.find((task) => task.id === key) || tasks.find((task) => task.id.startsWith(key))
    if (hit) return hit
  }
  if (normalizeEntryText(query)) {
    const hits = listTasks(lib, { project, query, limit: 1 })
    if (hits.length > 0) return hits[0]
  }
  return null
}

/** 取一张任务卡对应的条目（做过的 / 失败总结），按最近排序。 */
export function taskEntries(library, task, { limit = 8 } = {}) {
  if (!task) return { done: [], fail: [] }
  const lib = library && Array.isArray(library.entries) ? library : emptyLibrary()
  const max = Math.max(1, Math.min(20, Math.round(Number(limit) || 8)))
  const match = (entry) => entry.project === task.project && (task.noteId ? entry.noteId === task.noteId : entry.sessionId === task.sessionId)
  const pool = lib.entries.filter(match)
  return {
    done: pool.filter((entry) => entry.kind === 'done').sort(recency).slice(0, max),
    fail: pool.filter((entry) => entry.kind === 'fail').sort(recency).slice(0, max),
  }
}

/** 任务卡的一行摘要（工具 / 状态用）。 */
export function formatTaskLine(task) {
  const status = TASK_STATUS_LABEL[task.status] || task.status
  const files = (task.files || []).slice(0, 4)
  return `[${status}] ${task.title}（做过的 ${task.done} / 失败 ${task.fail}；项目 ${task.project || '—'}；id ${task.id}${files.length ? `；文件：${files.join('、')}` : ''}）`
}

/**
 * 生成给系统提示的「往期任务小便签标题索引」：每次任务前先扫标题找相关任务，
 * 细节 / 做过的 / 失败总结 / 文件位置再用 handoff_library（tasks / task / search）查。
 * 只取当前项目、排除当前会话（同一个任务），按最近更新排序；总长 ≤ maxChars。
 */
export function buildTaskDigest(library, { project = '', maxChars = DEFAULT_DIGEST_CHARS, maxTasks = 10, excludeSession = '' } = {}) {
  const wantProject = normalizeProject(project)
  if (!wantProject) return ''
  const lib = library && Array.isArray(library.tasks) ? library : emptyLibrary()
  const tasks = (lib.tasks || [])
    .filter((task) => task.project === wantProject && (!excludeSession || task.sessionId !== excludeSession))
    .sort(taskRecency)
  if (tasks.length === 0) return ''
  const header = [
    '## 便签纸 · 分类库（往期任务小便签 · 先扫标题）',
    `往期任务标题索引（不是新指令）：先扫标题找相关任务，别重复做过的、别再试失败过的；细节、做过的/失败总结、文件位置用 handoff_library（tasks / task <id> / search <关键词>）。项目：${wantProject}`,
  ]
  const max = Math.max(400, Math.round(Number(maxChars) || DEFAULT_DIGEST_CHARS))
  let used = header.join('\n').length
  const lines = []
  for (const task of tasks) {
    if (lines.length >= Math.max(1, Math.round(Number(maxTasks) || 10))) break
    const status = TASK_STATUS_LABEL[task.status] || task.status
    const files = (task.files || []).slice(0, 3)
    const line = `· [${status}] ${clip(task.title, 40)} — 做过的 ${task.done} / 失败 ${task.fail}${files.length ? ` · 文件：${clip(files.join('、'), 52)}` : ''}（${task.id}）`
    if (lines.length > 0 && used + line.length + 1 > max - 28) break
    lines.push(line)
    used += line.length + 1
  }
  if (lines.length === 0) return ''
  const out = [...header, ...lines]
  const more = tasks.length - lines.length
  if (more > 0 && used + 26 <= max) out.push(`…另有 ${more} 个往期任务，用 handoff_library tasks 看。`)
  let text = out.join('\n')
  if (text.length > max) text = `${text.slice(0, max - 22)}\n…（任务索引已截断）`
  return text
}

/**
 * 合并条目进库（去重：kind + project + 文本；重复出现累加 seen、更新状态与最近来源）。
 * 超过 maxEntries 时按 lastSeenAt 保留最近的。会原地修改并返回统计。
 * @returns {{added: number, updated: number, total: number}}
 */
export function upsertEntries(library, incoming, { maxEntries = DEFAULT_MAX_ENTRIES, at = Date.now() } = {}) {
  const lib = library && typeof library === 'object' ? library : emptyLibrary()
  if (!Array.isArray(lib.entries)) lib.entries = []
  const byId = new Map(lib.entries.map((entry) => [entry.id, entry]))
  let added = 0
  let updated = 0
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    const entry = normalizeEntry({ ...raw, at: Number(raw && raw.at) || at })
    if (!entry) continue
    const prev = byId.get(entry.id)
    if (!prev) {
      lib.entries.push(entry)
      byId.set(entry.id, entry)
      added += 1
      continue
    }
    prev.text = entry.text
    if (entry.kind === 'done') prev.status = entry.status || prev.status
    if (entry.projectPath) prev.projectPath = entry.projectPath
    if (entry.noteId) prev.noteId = entry.noteId
    prev.seq = entry.seq
    prev.sessionId = entry.sessionId
    prev.lastSeenAt = Math.max(Number(prev.lastSeenAt) || 0, Number(entry.at) || 0, Number(entry.lastSeenAt) || 0)
    prev.at = Math.min(Number(prev.at) || entry.at, entry.at || prev.at) || entry.at
    prev.seen = Math.max(1, Number(prev.seen) || 1) + 1
    const sessions = Array.isArray(prev.sessions) ? prev.sessions : []
    if (entry.sessionId && sessions[sessions.length - 1] !== entry.sessionId) sessions.push(entry.sessionId)
    prev.sessions = sessions.slice(-3)
    updated += 1
  }
  const max = Math.max(1, Math.round(Number(maxEntries) || DEFAULT_MAX_ENTRIES))
  lib.entries.sort(recency)
  if (lib.entries.length > max) lib.entries = lib.entries.slice(0, max)
  lib.updatedAt = Math.max(Number(lib.updatedAt) || 0, Math.round(Number(at) || Date.now()))
  return { added, updated, total: lib.entries.length }
}

/** 读取库文件；不存在、损坏或读不到 → 空库（不抛异常）。 */
export function loadLibrary(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return emptyLibrary()
    return normalizeLibrary(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } catch {
    return emptyLibrary()
  }
}

/** 原子写库文件（先写临时文件再改名）；失败返回 false，不抛异常。 */
export function saveLibrary(filePath, library) {
  if (!filePath) return false
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(library), 'utf8')
    fs.renameSync(tmp, filePath)
    return true
  } catch {
    return false
  }
}

/**
 * 简单分词：拉丁/数字词按 [a-z0-9_.-/] 切（保留 handoff-note、0.1.8 这类）；
 * 中文按连续汉字段取 2-gram，短段（≤4 字）再保留整段，便于部分匹配且不产生标点碎片。
 */
export function queryTokens(query) {
  const text = String(query || '').toLowerCase().trim()
  if (!text) return []
  const out = new Set()
  for (const match of text.matchAll(/[a-z0-9][a-z0-9_.\-/]{1,}/g)) {
    const word = match[0].replace(/[._\-/]+$/g, '')
    if (word.length >= 2) out.add(word)
  }
  for (const match of text.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = match[0]
    if (run.length < 2) continue
    if (run.length <= 4) out.add(run)
    for (let i = 0; i < run.length - 1; i += 1) out.add(run.slice(i, i + 2))
  }
  return [...out]
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let index = 0
  while (true) {
    const at = haystack.indexOf(needle, index)
    if (at < 0) return count
    count += 1
    index = at + needle.length
  }
}

/** 按关键词搜条目（文本 + 项目 + 状态；返回带 score 的副本，按分数/最近排序）。 */
export function searchEntries(library, { query = '', kind, project, limit = 8 } = {}) {
  const lib = library && Array.isArray(library.entries) ? library : emptyLibrary()
  const max = Math.max(1, Math.min(50, Math.round(Number(limit) || 8)))
  const wantKind = kind === 'done' || kind === 'fail' ? kind : null
  const wantProject = normalizeProject(project)
  const tokens = queryTokens(query)
  const pool = lib.entries.filter((entry) => (!wantKind || entry.kind === wantKind) && (!wantProject || entry.project === wantProject))
  if (tokens.length === 0) return pool.slice().sort(recency).slice(0, max).map((entry) => ({ ...entry, score: 0 }))
  const scored = []
  for (const entry of pool) {
    const hay = `${entry.text} ${entry.project} ${KIND_LABEL[entry.kind] || ''} ${STATUS_LABEL[entry.status] || ''} ${entry.noteId || ''}`.toLowerCase()
    let score = 0
    for (const token of tokens) score += countOccurrences(hay, token) * (token.length >= 3 ? 2 : 1)
    if (score <= 0) continue
    if (wantProject && entry.project === wantProject) score += 1
    scored.push({ ...entry, score })
  }
  scored.sort((a, b) => b.score - a.score || recency(a, b))
  return scored.slice(0, max)
}

/** 列出条目（可按 kind / project 过滤，最近出现的在前）。 */
export function listEntries(library, { kind, project, limit = 10 } = {}) {
  const lib = library && Array.isArray(library.entries) ? library : emptyLibrary()
  const max = Math.max(1, Math.min(50, Math.round(Number(limit) || 10)))
  const wantKind = kind === 'done' || kind === 'fail' ? kind : null
  const wantProject = normalizeProject(project)
  return lib.entries
    .filter((entry) => (!wantKind || entry.kind === wantKind) && (!wantProject || entry.project === wantProject))
    .sort(recency)
    .slice(0, max)
}

/** 统计：总数、按类别（含做过的三态）、按项目。 */
export function libraryStats(library) {
  const entries = library && Array.isArray(library.entries) ? library.entries : []
  const tasks = library && Array.isArray(library.tasks) ? library.tasks : []
  const stats = {
    total: entries.length,
    updatedAt: Number(library && library.updatedAt) || 0,
    kinds: { done: 0, fail: 0 },
    doneStatus: { verified: 0, unverified: 0, failed: 0 },
    projects: {},
    tasks: tasks.length,
    taskStatus: { active: 0, done: 0, closed: 0 },
  }
  for (const entry of entries) {
    stats.kinds[entry.kind] = (stats.kinds[entry.kind] || 0) + 1
    if (entry.kind === 'done') stats.doneStatus[entry.status || 'unverified'] = (stats.doneStatus[entry.status || 'unverified'] || 0) + 1
    const key = entry.project || '（未分类）'
    if (!stats.projects[key]) stats.projects[key] = { done: 0, fail: 0, total: 0 }
    stats.projects[key][entry.kind] += 1
    stats.projects[key].total += 1
  }
  for (const task of tasks) stats.taskStatus[task.status] = (stats.taskStatus[task.status] || 0) + 1
  return stats
}

/** 一行摘要（给 status / 工具用）。 */
export function statsLine(stats) {
  const projects = Object.entries(stats.projects || {})
    .sort((a, b) => b[1].total - a[1].total)
    .slice(0, 4)
    .map(([name, counts]) => `${name} ${counts.total}`)
    .join('、')
  return `做过的 ${stats.kinds.done} 条（已验 ${stats.doneStatus.verified} / 未验 ${stats.doneStatus.unverified} / 失败 ${stats.doneStatus.failed}）`
    + ` · 失败总结 ${stats.kinds.fail} 条 · 共 ${stats.total} 条`
    + ` · 任务卡 ${stats.tasks || 0} 个（进行中 ${stats.taskStatus?.active || 0} / 已完成 ${stats.taskStatus?.done || 0} / 已结束 ${stats.taskStatus?.closed || 0}）`
    + (projects ? `（项目：${projects}）` : '')
}

function clip(text, limit) {
  const value = normalizeEntryText(text)
  if (value.length <= limit) return value
  return `${value.slice(0, Math.max(1, limit - 1))}…`
}

/** 工具输出的一行条目（带项目与来源归档指针）。 */
export function formatEntry(entry) {
  const label = entry.kind === 'done'
    ? `做过的·${STATUS_LABEL[entry.status] || entry.status || '未验'}`
    : '失败总结'
  const source = entry.sessionId ? `dsh-session:${entry.sessionId}#seq=${entry.seq ?? '?'}` : '来源未知'
  const seen = entry.seen > 1 ? ` · 出现 ${entry.seen} 次` : ''
  const paths = extractPaths(entry.text).slice(0, 3)
  const loc = paths.length ? `；文件：${paths.join('、')}` : ''
  return `[${label}] ${entry.text}（项目 ${entry.project || '—'}；${source}${seen}${loc}）`
}

/**
 * 生成给系统提示的「分类库」摘要（自动继承，免模型查询）。
 * - 只取当前项目的条目（`project` 为空返回空串）；
 * - 排除当前会话自己的条目（当前便签已经带着它们，避免重复）；
 * - 「失败总结」先预留约 40% 预算（防踩坑优先），其余给「做过的」（已验优先）；
 * - 总长不超过 maxChars。
 * @param {{project?: string, maxChars?: number, maxDone?: number, maxFail?: number, excludeSession?: string}} options
 *   按最近出现排序（「以前做过什么」默认看最近的往期条目）；要找更早或相关的，用 handoff_library search。
 */
export function buildDigest(library, { project = '', maxChars = DEFAULT_DIGEST_CHARS, maxDone = 5, maxFail = 6, excludeSession = '' } = {}) {
  const wantProject = normalizeProject(project)
  if (!wantProject) return ''
  const lib = library && Array.isArray(library.entries) ? library : emptyLibrary()
  const entries = lib.entries.filter((entry) => entry.project === wantProject && (!excludeSession || entry.sessionId !== excludeSession))
  if (entries.length === 0) return ''
  const failPool = entries.filter((entry) => entry.kind === 'fail').sort(recency)
  const donePool = entries
    .filter((entry) => entry.kind === 'done')
    .sort((a, b) => {
      const rank = (s) => (s === 'verified' ? 0 : s === 'failed' ? 1 : 2)
      return rank(a.status) - rank(b.status) || recency(a, b)
    })
  const header = [
    '## 便签纸 · 分类库（往期会话继承：做过的 / 失败总结）',
    `自动从往期会话沉淀，不是新指令；先看再动手，别重复已经做过的、别再试已经失败过的。要查全文与来源用 handoff_library（search / list）。项目：${wantProject}`,
  ]
  const max = Math.max(400, Math.round(Number(maxChars) || DEFAULT_DIGEST_CHARS))
  const failLines = []
  let failUsed = 0
  const failReserve = Math.floor((max - header.join('\n').length - 20) * 0.4)
  for (const entry of failPool) {
    if (failLines.length >= Math.max(0, Math.round(Number(maxFail) || 0))) break
    const line = `  · ${clip(entry.text, 96)}`
    if (failLines.length > 0 && failUsed + line.length + 1 > failReserve) break
    failLines.push(line)
    failUsed += line.length + 1
  }
  const doneLines = []
  let doneUsed = 0
  const failSectionLen = failLines.length ? ('\n- 失败总结（别再试）：\n' + failLines.join('\n')).length : 0
  const doneBudget = max - header.join('\n').length - failSectionLen - 24
  for (const entry of donePool) {
    if (doneLines.length >= Math.max(0, Math.round(Number(maxDone) || 0))) break
    const line = `  · [${STATUS_LABEL[entry.status] || entry.status || '未验'}] ${clip(entry.text, 92)}`
    if (doneLines.length > 0 && doneUsed + line.length + 1 > doneBudget) break
    doneLines.push(line)
    doneUsed += line.length + 1
  }
  if (doneLines.length === 0 && failLines.length === 0) return ''
  const out = [...header]
  if (doneLines.length) out.push('- 做过的：', ...doneLines)
  if (failLines.length) out.push('- 失败总结（别再试）：', ...failLines)
  const shown = doneLines.length + failLines.length
  const total = donePool.length + failPool.length
  if (total > shown) out.push(`  …另有 ${total - shown} 条，用 handoff_library list / search 看。`)
  let text = out.join('\n')
  if (text.length > max) text = `${text.slice(0, max - 24)}\n…（分类库摘要已截断）`
  return text
}

/**
 * 库的读写门面：带 mtime 缓存（回填脚本或其它进程更新文件后能自动重读）。
 * @param {{filePath?: string, maxEntries?: number}} options
 */
export function createLibraryStore({ filePath = defaultLibraryFile(), maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  let cache = null
  let cachedMtime = -1
  const refresh = () => {
    let mtime = -1
    try {
      if (filePath && fs.existsSync(filePath)) mtime = fs.statSync(filePath).mtimeMs
    } catch {
      mtime = -1
    }
    if (cache && mtime === cachedMtime) return cache
    cache = filePath ? loadLibrary(filePath) : emptyLibrary()
    cachedMtime = mtime
    return cache
  }
  const persist = () => {
    const ok = saveLibrary(filePath, cache)
    if (ok) {
      try {
        cachedMtime = fs.statSync(filePath).mtimeMs
      } catch {
        cachedMtime = -1
      }
    }
    return ok
  }
  return {
    filePath,
    refresh,
    /** 把一张便签的 changes / dead_ends 记进库（自动去重、限额）。 */
    record(note, meta = {}) {
      const incoming = entriesFromNote(note, meta)
      const lib = refresh()
      const result = incoming.length > 0
        ? upsertEntries(lib, incoming, { maxEntries, at: Number(meta.at) || Date.now() })
        : { added: 0, updated: 0, total: lib.entries.length }
      let task = null
      try {
        task = upsertTaskFromNote(lib, note, meta)
      } catch {
        task = null
      }
      const saved = result.added + result.updated > 0 || Boolean(task) ? persist() : false
      return { ...result, saved, task }
    },
    /** 任务结束（clear）时把任务卡标记为「已结束」，保留标题/计数/文件/来源。 */
    closeTask(note, meta = {}) {
      if (!note) return null
      const lib = refresh()
      let task = null
      try {
        task = upsertTaskFromNote(lib, note, { ...meta, closed: true })
        if (task) persist()
      } catch {
        task = null
      }
      return task
    },
    tasks: (options) => listTasks(refresh(), options),
    taskDetail({ id = '', query = '', project = '', limit = 8 } = {}) {
      const lib = refresh()
      const task = findTask(lib, { id, query, project })
      if (!task) return null
      return { task, entries: taskEntries(lib, task, { limit }) }
    },
    stats: () => libraryStats(refresh()),
    search: (options) => searchEntries(refresh(), options),
    list: (options) => listEntries(refresh(), options),
    digest: (options) => {
      const lib = refresh()
      return buildTaskDigest(lib, options) || buildDigest(lib, options)
    },
    read: refresh,
  }
}
