// 便签纸交接快照 —— 状态模型、校验与渲染。
//
// 三条设计约束决定了这里的写法：
// 1. DSH 不允许插件 append 新类型的会话事件，所以便签状态不另存、只从既有事件派生：
//    折叠 handoff_note 的 `tool/call` 参数。派生是纯函数、只依赖事件本身，重放或恢复会话
//    都得到同一张便签，会话日志始终是唯一真相。
// 2. 便签不进对话历史，而是由 systemPrompt.section 放进每次请求的系统提示里，
//    所以上下文被压缩、被换窗（billion-context 之类）时它不会跟着丢。
// 3. 折叠只认「事件 + 参数里的 mode」，不读全局配置、也不看当前窗口：容量是「写出时」的约束
//    （写不进去的调用会以 isError 落库，折叠自然跳过），折叠层不追溯判容量。
//    否则同一段历史在今天窗口下折叠出的便签，换个窗口就不一样了 —— 确定性会被配置污染。

export const TOOL_NAME = 'handoff_note'
export const SECTION_NAME = 'handoff-note'
export const SOURCE_KIND = 'handoff-note'
export const CHANGE_STATUS = Object.freeze(['verified', 'unverified', 'failed'])

// --- 校验分级（设计 §5.1「字段齐全才允许换窗」/ §8.1）------------------------
// 硬项为空 = 拒绝写入；事实项为空 = 拒绝写入（恢复后没有任何事实可依）；
// 软项为空 = 只提示，不拒绝（一律硬拦会让模型频繁重试）。
export const REQUIRED_HARD = Object.freeze(['task_goal', 'immediate_next_step'])
export const REQUIRE_AT_LEAST_ONE = Object.freeze(['established_facts'])
export const REQUIRED_SOFT = Object.freeze(['dead_ends', 'next_plan', 'read_pointers', 'state_snapshot'])
/** 完整性提示的分母：硬 3 项 + 软 4 项。 */
export const COMPLETENESS_TOTAL = REQUIRED_HARD.length + REQUIRE_AT_LEAST_ONE.length + REQUIRED_SOFT.length

const FIELD_LABEL = Object.freeze({
  task_goal: '任务目标',
  immediate_next_step: '下一步',
  established_facts: '已确认事实',
  dead_ends: '死路',
  next_plan: '剩余计划',
  read_pointers: '已读指针',
  state_snapshot: '状态快照',
  constraints: '约束',
  changes: '已做改动',
})

const HARD_MESSAGE = Object.freeze({
  task_goal: 'task_goal 必填：原始任务目标（一句话，保留用户的原话约束）',
  immediate_next_step: 'immediate_next_step 必填：恢复后第一个具体动作，要落到命令、文件或对象上',
  established_facts: 'established_facts 至少写一条：恢复后要凭它省掉重新调研（精确路径/命令/取值/报错原文）',
})

// 指针是否「可回捞」：带行号、带归档 seq、或者带路径分隔符（文件指针 / dsh-session:xxx#seq=n）。
const POINTER_RE = /#L\d+|seq=\d+|[\\/]/

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  // 水位触发：上下文占用达到该比例时提醒写/更新便签（参考设计文档默认 80%）。
  pressureThreshold: 0.8,
  // 便签上限（字符）。设计 §5.5 / §11.1：便签不超过当前窗口约 10%。
  maxNoteChars: 3000,
  // 也可按窗口比例算：有效上限 = min(maxNoteChars, floor(contextWindow × maxNoteRatio))。
  // 16K 窗口 × 10% = 1600 字；32K 窗口 × 10% = 3200，被 3000 硬上限截住（实际约 9.4%，属预期）；
  // 8K 窗口 × 10% = 800 字；读不到窗口时退回硬上限。
  maxNoteRatio: 0.10,
  // 策略档位（设计 §4 / §11.2）：FHA = enabled:false；eocc = 满窗水位提醒；sac = 每步提醒。
  strategy: 'eocc',
  // 首次写入是否允许没有已确认事实（研究/规划类任务刚起步时一条事实都没有；
  // 逼模型编一条「事实」反而污染状态。便签一旦存在，后续按合并判，事实自然补上）。
  allowEmptyFirstFacts: true,
  // 一次都没写过便签时，跑到第几轮开始提醒（水位没到也提醒一次）。
  remindAfterTurns: 3,
  // 同一会话两次提醒至少隔几轮，避免每轮都念。
  remindCooldownTurns: 2,
  // 轮次类提醒（没便签的轮次兜底、便签久未更新的滚动提醒）只在上下文到
  // pressureThreshold 的这个比例以上才发（0–1：默认 0.75 即「75% 的水位阈值」）。
  // 水位提醒（≥ pressureThreshold）不受影响；0 = 不设地板（旧行为）。
  remindTurnFloor: 0.75,
  // 这些 agent preset 的会话完全不发提醒（后台房间 / 自动任务），数组；空 = 不排除。
  remindSkipPresets: [],
  // 自动记录：把最近几轮的工具成功/失败从会话日志里汇总出来，提醒写便签时一并给出。
  activityTurns: 6,
  activityMaxChars: 800,
  // --- 分类库（跨会话继承：做过的 / 失败总结）---
  // 便签写入时把 changes / dead_ends 沉淀进库文件（默认 $DSH_HOME/handoff-note/library.json）；
  // 新会话系统提示自动带上本项目摘要；handoff_library 工具可按关键词/类别查。
  libraryEnabled: true,
  // 空 = 默认路径；也可指定自定义库文件。
  libraryFile: '',
  // 自动注入系统提示的分类库摘要字数上限（0 = 不注入，仅采集与工具查询）。
  libraryDigestChars: 1200,
  // 只在当前会话还没有自己的便签时才注入分类库摘要：新任务起步时继承往期「做过的/失败总结」；
  // 一旦写下本会话的便签，就由当前便签接管，不再每次请求重复带分类库摘要（要用时 handoff_library 查）。
  // false = 有便签也一直带（旧行为）；适合“长期跨任务参考”的用法。
  libraryDigestOnlyWithoutNote: true,
  libraryMaxEntries: 1000,
  // 这些 agent preset 的会话不读不写分类库（后台房间）。本包 patch 默认 ['fishbowl-town']。
  librarySkipPresets: [],
  // 系统提示里的位置：紧跟 goal 段（2400）之后。
  sectionOrder: 2450,
})

export const STRATEGIES = Object.freeze(['eocc', 'sac'])

/** 把 patch/UI 传进来的配置对齐成完整配置；未知字段忽略，类型不对回落到默认值。 */
export function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const num = (value, fallback, min, max) => {
    const parsed = typeof value === 'number' ? value : Number(value)
    if (!Number.isFinite(parsed)) return fallback
    return Math.min(max, Math.max(min, parsed))
  }
  return {
    enabled: source.enabled === undefined ? DEFAULT_CONFIG.enabled : Boolean(source.enabled),
    pressureThreshold: num(source.pressureThreshold, DEFAULT_CONFIG.pressureThreshold, 0.1, 0.99),
    maxNoteChars: Math.round(num(source.maxNoteChars, DEFAULT_CONFIG.maxNoteChars, 400, 20000)),
    maxNoteRatio: num(source.maxNoteRatio, DEFAULT_CONFIG.maxNoteRatio, 0.02, 0.5),
    strategy: STRATEGIES.includes(source.strategy) ? source.strategy : DEFAULT_CONFIG.strategy,
    allowEmptyFirstFacts:
      source.allowEmptyFirstFacts === undefined
        ? DEFAULT_CONFIG.allowEmptyFirstFacts
        : Boolean(source.allowEmptyFirstFacts),
    remindAfterTurns: Math.round(num(source.remindAfterTurns, DEFAULT_CONFIG.remindAfterTurns, 1, 200)),
    remindCooldownTurns: Math.round(num(source.remindCooldownTurns, DEFAULT_CONFIG.remindCooldownTurns, 1, 50)),
    remindTurnFloor: num(source.remindTurnFloor, DEFAULT_CONFIG.remindTurnFloor, 0, 1),
    remindSkipPresets: asPresetList(source.remindSkipPresets),
    activityTurns: Math.round(num(source.activityTurns, DEFAULT_CONFIG.activityTurns, 1, 50)),
    activityMaxChars: Math.round(num(source.activityMaxChars, DEFAULT_CONFIG.activityMaxChars, 200, 4000)),
    libraryEnabled: source.libraryEnabled === undefined ? DEFAULT_CONFIG.libraryEnabled : Boolean(source.libraryEnabled),
    libraryFile: typeof source.libraryFile === 'string' ? source.libraryFile.trim() : '',
    libraryDigestChars: Math.round(num(source.libraryDigestChars, DEFAULT_CONFIG.libraryDigestChars, 0, 6000)),
    libraryDigestOnlyWithoutNote:
      source.libraryDigestOnlyWithoutNote === undefined
        ? DEFAULT_CONFIG.libraryDigestOnlyWithoutNote
        : Boolean(source.libraryDigestOnlyWithoutNote),
    libraryMaxEntries: Math.round(num(source.libraryMaxEntries, DEFAULT_CONFIG.libraryMaxEntries, 20, 5000)),
    librarySkipPresets: asPresetList(source.librarySkipPresets),
    sectionOrder: Math.round(num(source.sectionOrder, DEFAULT_CONFIG.sectionOrder, -1000, 10000)),
  }
}

function asPresetList(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
  const out = []
  for (const item of list) {
    const name = typeof item === 'string' ? item.trim() : ''
    if (name && !out.includes(name)) out.push(name)
  }
  return out
}

const asText = (value) => (typeof value === 'string' ? value.trim() : '')

const numberOr = (value, fallback) => {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function asList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    const text = asText(item)
    if (text) out.push(text)
  }
  return out
}

function asChanges(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item === 'string') {
      const what = item.trim()
      if (what) out.push({ what, status: 'unverified' })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const what = asText(item.what) || asText(item.change) || asText(item.item)
    if (!what) continue
    const status = CHANGE_STATUS.includes(item.status) ? item.status : 'unverified'
    out.push({ what, status })
  }
  return out
}

/**
 * state_snapshot 接受两种形状（设计 §7.1 给了 KV 示例）：
 * - 字符串数组：原样保留；
 * - KV 对象：展开成 `k=v`（键排序，值深拷贝成 JSON 文本），内部统一存字符串数组。
 * 内部统一成数组以后，渲染、评分、容量、export 都不用分叉。
 */
function asStateSnapshot(value) {
  if (Array.isArray(value)) return asList(value)
  if (!value || typeof value !== 'object') return []
  return Object.entries(value)
    .filter(([, v]) => v !== null && v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
}

const LIST_FIELDS = [
  ['constraints', 'constraints'],
  ['established_facts', 'facts'],
  ['dead_ends', 'deadEnds'],
  ['next_plan', 'nextPlan'],
  ['read_pointers', 'readPointers'],
]

/**
 * 把一次 handoff_note write 的参数规范成便签对象。总函数：不抛异常、不读配置。
 * 只做「形状」校验；完整性（硬/软）在 checkCompleteness / validateWrite 里分级处理，
 * 这样历史会话里缺软项的旧写入在折叠时不会被误判为无效。
 * @returns {{ note: object, problems: string[], problemKeys: string[] }}
 */
export function normalizeWrite(args) {
  const source = args && typeof args === 'object' ? args : {}
  const problems = []
  const problemKeys = []
  const taskGoal = asText(source.task_goal) || asText(source.goal)
  if (!taskGoal) {
    problems.push(HARD_MESSAGE.task_goal)
    problemKeys.push('task_goal')
  }
  const immediateNextStep = asText(source.immediate_next_step) || asText(source.next_step)
  if (!immediateNextStep) {
    problems.push(HARD_MESSAGE.immediate_next_step)
    problemKeys.push('immediate_next_step')
  }
  const note = {
    noteId: asText(source.note_id),
    goalDone: source.goal_done === true || source.goalDone === true,
    taskGoal,
    constraints: [],
    facts: [],
    changes: asChanges(source.changes),
    deadEnds: [],
    nextPlan: [],
    immediateNextStep,
    readPointers: [],
    stateSnapshot: asStateSnapshot(source.state_snapshot),
  }
  for (const [key, field] of LIST_FIELDS) {
    if (source[key] === undefined) continue
    if (!Array.isArray(source[key])) {
      problems.push(`${key} 必须是字符串数组`)
      problemKeys.push(key)
      continue
    }
    note[field] = asList(source[key])
  }
  if (source.changes !== undefined && !Array.isArray(source.changes)) {
    problems.push('changes 必须是数组：字符串，或 {what, status} 对象')
    problemKeys.push('changes')
  }
  return { note, problems, problemKeys }
}

/**
 * 完整性分级检查（设计 §5.1 / §8.1）：硬 3 项 + 软 4 项。
 * 纯函数、只读便签对象；空便签返回 0/7 而不是抛异常。
 *
 * 注意：调用方必须把**写完之后实际生效的便签**（合并结果）传进来，不是本次参数——
 * 默认并集会把上一版的事实/死路/指针带进来，按参数判会把正常增量更新判死。
 *
 * @param {object|null} note - 合并后的便签。
 * @param {{allowEmptyFacts?: boolean}} [options] - 首次写入允许没有事实（V6）。
 * @returns {{ hard: string[], soft: string[], missing: string[], score: number, total: number, pointerHint: string }}
 */
export function checkCompleteness(note, options = {}) {
  const filled = {
    task_goal: Boolean(note && note.taskGoal),
    immediate_next_step: Boolean(note && note.immediateNextStep),
    established_facts: Boolean(note && Array.isArray(note.facts) && note.facts.length > 0),
    dead_ends: Boolean(note && Array.isArray(note.deadEnds) && note.deadEnds.length > 0),
    next_plan: Boolean(note && Array.isArray(note.nextPlan) && note.nextPlan.length > 0),
    read_pointers: Boolean(note && Array.isArray(note.readPointers) && note.readPointers.length > 0),
    state_snapshot: Boolean(note && Array.isArray(note.stateSnapshot) && note.stateSnapshot.length > 0),
  }
  const hardKeys = options && options.allowEmptyFacts
    ? [...REQUIRED_HARD]
    : [...REQUIRED_HARD, ...REQUIRE_AT_LEAST_ONE]
  const hard = hardKeys.filter((key) => !filled[key])
  const soft = REQUIRED_SOFT.filter((key) => !filled[key])
  const pointers = note && Array.isArray(note.readPointers) ? note.readPointers : []
  // 指针有效性：写成自由文本的「已读指针」回捞不了，提醒一次（不拒绝）。
  const pointerHint = pointers.length > 0 && !pointers.some((line) => POINTER_RE.test(line))
    ? '指针看起来不可回捞，建议写成 `file#L1-L20` 或 `dsh-session:<id>#seq=n`（自由文本回捞不了）。'
    : ''
  return {
    hard,
    soft,
    missing: [...hard, ...soft],
    score: COMPLETENESS_TOTAL - hard.length - soft.length,
    total: COMPLETENESS_TOTAL,
    pointerHint,
  }
}

/** 完整性提示行：缺失项 → 一行中文（只在缺项/指针不可回捞时给，字段齐全就不念）。 */
export function completenessLine(completeness) {
  if (!completeness) return ''
  const missingLabels = completeness.missing.map((key) => FIELD_LABEL[key] || key)
  if (missingLabels.length === 0 && !completeness.pointerHint) return ''
  const head = `（完整性 ${completeness.score}/${completeness.total}）`
    + `${missingLabels.length > 0 ? `缺：${missingLabels.join('、')}。` : '字段齐全。'}`
    + '便签越全，压缩后越不用回捞。'
  return completeness.pointerHint ? `${head}\n${completeness.pointerHint}` : head
}

/**
 * 便签质量 5 维规则评分（设计 §8.1 / §10「便签可继续率」）：只做提示，不参与拒绝。
 * 维度：可执行性、事实精确性、理由保留、指针可回捞、无冗余。
 * @returns {{ score: number, total: number, missing: string[] }}
 */
const P_HINT = /(\/[^\s]+|\\[^\s]+|#L\d+|[A-Za-z0-9_-]+\.(ts|tsx|js|py|go|java|rs|md|json|ya?ml)\b|seq=\d+|`[^`]+`)/

export function scoreNote(note) {
  const total = 5
  if (!note) return { score: 0, total, missing: ['可执行性', '事实精确性', '理由保留', '指针可回捞', '无冗余'] }
  const facts = Array.isArray(note.facts) ? note.facts : []
  const deadEnds = Array.isArray(note.deadEnds) ? note.deadEnds : []
  const readPointers = Array.isArray(note.readPointers) ? note.readPointers : []
  const changes = Array.isArray(note.changes) ? note.changes : []
  const nextStep = asText(note.immediateNextStep)
  const dims = [
    ['可执行性', P_HINT.test(nextStep) || nextStep.length >= 20],
    ['事实精确性', facts.some((line) => /\d/.test(line) || P_HINT.test(line))],
    ['理由保留', deadEnds.length >= 1 && deadEnds.some((line) => /因为|由于|原因|无效|不支持|超时|报错/.test(line))],
    ['指针可回捞', readPointers.some((line) => /#L\d+/.test(line) || /seq=\d+/.test(line) || /[\\/]/.test(line))],
    ['无冗余', facts.length + changes.length > 0
      && facts.every((line) => String(line).length <= 200)
      && changes.every((change) => String(change && change.what).length <= 200)],
  ]
  const missing = dims.filter(([, ok]) => !ok).map(([name]) => name)
  return { score: total - missing.length, total, missing }
}

/** 质量提示行：`质量 4/5（缺：理由保留）`。 */
export function qualityLine(quality) {
  if (!quality) return ''
  const suffix = quality.missing.length > 0 ? `（缺：${quality.missing.join('、')}）` : ''
  return `质量 ${quality.score}/${quality.total}${suffix}`
}

/**
 * 把内部便签对象转成「写便签时的文档形状」，export 动作用。
 * 形状与 write 的参数一致，所以导出的内容可以原样交给另一个会话的 import。
 * state_snapshot 统一输出字符串数组（KV 在写入时已展开成 k=v，旧版也能读）。
 */
export function exportNote(note) {
  if (!note) return null
  return {
    note_id: note.noteId || undefined,
    task_goal: note.taskGoal,
    constraints: note.constraints,
    established_facts: note.facts,
    changes: note.changes.map((change) => ({ what: change.what, status: change.status })),
    dead_ends: note.deadEnds,
    next_plan: note.nextPlan,
    immediate_next_step: note.immediateNextStep,
    read_pointers: note.readPointers,
    state_snapshot: note.stateSnapshot,
    goal_done: note.goalDone === true,
  }
}

// 疑似敏感凭据的模式。目标是「冒出来就强提示 / 导出时隐去」，不追求完备的密钥检测；
// 宁可偶尔误报，也不要让密码、令牌原样进入系统提示、会话日志和被导出的 JSON。
const SENSITIVE_PATTERNS = Object.freeze([
  { kind: 'password', re: /(?:password|passwd|pwd|密码)\s*(?:[:=：]|是|为)\s*["']?[^\s，,；;。、"'）)]{3,}/gi },
  { kind: 'token', re: /\b(?:access[_-]?token|refresh[_-]?token|token|api[_-]?key|apikey|secret[_-]?key|client[_-]?secret|secret|access[_-]?key)\s*(?:[:=：]|是|为)\s*["']?[A-Za-z0-9_\-./+]{8,}/gi },
  { kind: 'bearer', re: /\bBearer\s+[A-Za-z0-9\-._~+/]{16,}=*/g },
  { kind: 'key-prefix', re: /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g },
  { kind: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
])

const SENSITIVE_LABEL = Object.freeze({
  password: '密码',
  token: '令牌/API Key',
  bearer: 'Bearer 令牌',
  'key-prefix': '密钥（sk-/ghp_/AKIA…）',
  'private-key': '私钥',
})

function collectStrings(value, out, seen) {
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, seen)
    return
  }
  for (const key of Object.keys(value)) collectStrings(value[key], out, seen)
}

function addKinds(target, kinds) {
  for (const [kind, n] of Object.entries(kinds || {})) {
    if (n > 0) target[kind] = (target[kind] || 0) + n
  }
}

/**
 * 扫描便签里疑似密码 / 令牌 / 私钥的内容。只做提示与导出隐去，不阻止保存。
 * @returns {{ count: number, kinds: Record<string, number> }}
 */
export function scanSensitive(value) {
  const strings = []
  collectStrings(value, strings, new Set())
  const kinds = {}
  let count = 0
  for (const text of strings) {
    for (const { kind, re } of SENSITIVE_PATTERNS) {
      const matches = text.match(new RegExp(re.source, re.flags))
      if (matches && matches.length > 0) {
        count += matches.length
        kinds[kind] = (kinds[kind] || 0) + matches.length
      }
    }
  }
  return { count, kinds }
}

function redactString(text) {
  let out = text
  const kinds = {}
  let count = 0
  for (const { kind, re } of SENSITIVE_PATTERNS) {
    const fresh = new RegExp(re.source, re.flags)
    out = out.replace(fresh, () => {
      count += 1
      kinds[kind] = (kinds[kind] || 0) + 1
      return '[已隐去：疑似敏感信息]'
    })
  }
  return { out, kinds, count }
}

/**
 * 返回一份把疑似敏感片段换成占位符的副本（不改原对象）。export 默认用它，
 * 避免把密码/令牌原样打印进聊天并复制到别的会话。
 * @returns {{ note: any, count: number, kinds: Record<string, number> }}
 */
export function redactSensitiveNote(value) {
  const kinds = {}
  let count = 0
  const walk = (item, seen) => {
    if (typeof item === 'string') {
      const redacted = redactString(item)
      count += redacted.count
      addKinds(kinds, redacted.kinds)
      return redacted.out
    }
    if (!item || typeof item !== 'object') return item
    if (seen.has(item)) return item
    seen.add(item)
    if (Array.isArray(item)) return item.map((entry) => walk(entry, seen))
    const out = {}
    for (const key of Object.keys(item)) out[key] = walk(item[key], seen)
    return out
  }
  const note = walk(value, new Set())
  return { note, count, kinds }
}

/** 疑似敏感信息提示行；没有命中时返回空串。 */
export function sensitiveWarning(scan) {
  if (!scan || !scan.count) return ''
  const detail = Object.entries(scan.kinds || {})
    .map(([kind, n]) => `${SENSITIVE_LABEL[kind] || kind}×${n}`)
    .join('、')
  return `⚠ 检测到疑似敏感信息（${detail}）。便签会长期留在会话日志里、每次随请求发送，也常被导出分享——不要把密码、令牌、密钥写进便签，改成「凭据见 xxx 指针」；如果已经写了，请尽快删掉并轮换凭据。`
}

/**
 * import 的参数解析：note 可以是对象，也可以是 JSON 文本（从别的会话 export 出来的）。
 * 只做形状/解析检查，容量与字段校验仍走 validateWrite。
 * @returns {{ source: object|null, problems: string[] }}
 */
export function parseImportedNote(args) {
  const raw = args && typeof args === 'object' ? args.note : undefined
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { source: raw, problems: [] }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { source: parsed, problems: [] }
      return { source: null, problems: ['note 必须是便签对象（导出的那张便签）'] }
    } catch {
      return { source: null, problems: ['note 是字符串但不是合法 JSON'] }
    }
  }
  return { source: null, problems: ['import 需要 note 参数：另一会话导出的便签对象，或它的 JSON 文本'] }
}

/** 便签正文的字符数（近似 token 预算用）。 */
export function noteChars(note) {
  if (!note) return 0
  return JSON.stringify(note).length
}

/**
 * 有效容量上限：窗口比例与硬上限取小。读不到窗口时退回硬上限（行为与旧版一致）。
 * @param {object} config - normalizeConfig 之后的配置。
 * @param {number} [contextWindow] - 当前请求的窗口 token 数（取自 tokenMeter.contextPressure）。
 * @returns {{ maxChars: number, label: string }}
 */
export function effectiveMaxChars(config, contextWindow) {
  const base = Math.max(400, Math.round(Number(config?.maxNoteChars) || DEFAULT_CONFIG.maxNoteChars))
  const ratio = Number(config?.maxNoteRatio)
  const window = Number(contextWindow)
  if (!(ratio > 0) || !Number.isFinite(window) || window <= 0) {
    return { maxChars: base, label: `硬上限 ${base} 字` }
  }
  const scaled = Math.max(400, Math.floor(window * ratio))
  if (scaled >= base) {
    return { maxChars: base, label: `硬上限 ${base} 字（窗口 ${window} × ${Math.round(ratio * 100)}% = ${scaled}，取小）` }
  }
  return { maxChars: scaled, label: `窗口 ${window} × ${Math.round(ratio * 100)}% = ${scaled} 字` }
}

const unionList = (previous, next) => {
  const out = []
  const seen = new Set()
  for (const item of [...(previous || []), ...(next || [])]) {
    if (seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

// 稳定字段（默认并集：设计 §5.3「已确认事实、死路不被覆盖删除，只追加与修正」）
const STABLE_FIELDS = Object.freeze(['constraints', 'facts', 'deadEnds', 'readPointers'])

/**
 * 「整张替换」字段在并集模式下的**落空保护**（0.1.1 修复）：
 * 这一版**没传**这个字段 → 沿用上一版；显式传空值（[] / ""）才清空。
 *
 * 以前 mergeNote 是 `{ ...next }`，而 normalizeWrite 会把省略的字段补成空值，
 * 于是「只写新增」的并集写会把「已做改动 / 剩余计划 / 状态快照」整段清掉
 * （真实会话里出现过改动与计划被并集写清空的情况）。映射：原始参数键 → 便签字段。
 */
const REPLACE_FIELDS = Object.freeze([
  ['changes', 'changes'],
  ['next_plan', 'nextPlan'],
  ['state_snapshot', 'stateSnapshot'],
  ['goal_done', 'goalDone'],
  ['goalDone', 'goalDone'],
  ['note_id', 'noteId'],
  ['noteId', 'noteId'],
])

/** 这次 write 参数里**显式给了**哪些整张替换字段（用于并集时的落空保护）。 */
export function explicitReplaceFields(args) {
  const source = args && typeof args === 'object' ? args : {}
  const given = new Set()
  for (const [argKey, field] of REPLACE_FIELDS) {
    if (source[argKey] !== undefined) given.add(field)
  }
  return given
}

/**
 * 确定性合并：约束 / 事实 / 死路 / 指针取并集（旧在前、去重）；整张替换字段取新的，
 * 但**这次没传的**沿用上一版（`givenFields` 为 null 时退化为整张替换，保持纯函数调用向后兼容）。
 * 纯函数——同一对输入永远得到同一结果，重放因此一致。
 * 这是 write 的**默认**语义；只有显式 mode:"replace" 才整张替换。
 */
export function mergeNote(previous, next, givenFields = null) {
  if (!previous) return next
  if (!next) return previous
  const out = { ...next }
  for (const key of STABLE_FIELDS) out[key] = unionList(previous[key], next[key])
  if (givenFields) {
    for (const field of new Set(REPLACE_FIELDS.map((pair) => pair[1]))) {
      if (!givenFields.has(field) && previous[field] !== undefined) out[field] = previous[field]
    }
  }
  return out
}

/** mode 归一化：auto（缺省）与 merge 同义；只有 replace 是整张替换。 */
export function normalizeMode(value) {
  const mode = asText(value)
  if (mode === 'replace' || mode === 'merge' || mode === 'auto') return mode
  return 'auto'
}

// 自动归档的顺序：和渲染裁剪一致——状态快照最先，已确认事实最后。
// 只丢「最旧、且不是这次刚写进去的」条目；旧内容仍在会话日志里，可回捞。
const ARCHIVE_ORDER = Object.freeze([
  ['stateSnapshot', '状态快照'],
  ['readPointers', '已读指针'],
  ['nextPlan', '剩余计划'],
  ['constraints', '约束'],
  ['changes', '已做改动'],
  ['deadEnds', '死路'],
  ['facts', '已确认事实'],
])

/**
 * 合并后超上限时的自动归档：从最旧、且**不是这次新写**的条目开始丢，直到放得下。
 * 纯函数、确定性——validateWrite 与 foldNote（带 archiveCap）用同一套规则，
 * 所以「工具说保存了什么」与「从日志折叠出来的便签」仍然一致。
 * 有两点保护：已确认事实至少留一条；这次 write 显式给出的内容不动。
 * @param {{next: object, givenFields?: Set<string>|null, provided?: object|null, cap: number}} input
 *   next：合并后的便签；provided：这次 write 的规范化便签（用来认出「这次刚写的内容」）。
 * @returns {{ note: object, archived: Record<string, number>, total: number, chars: number }}
 */
export function autoArchiveNote({ next, givenFields = null, provided = null, cap } = {}) {
  const source = next && typeof next === 'object' ? next : {}
  const out = { ...source }
  for (const [field] of ARCHIVE_ORDER) out[field] = Array.isArray(source[field]) ? [...source[field]] : []
  // 这次 write 刚写进去的条目：联合字段按值保护；整张替换字段只要这次显式给了就整组保护。
  const fresh = provided && typeof provided === 'object' ? provided : {}
  const keepValues = new Map()
  for (const field of ['constraints', 'facts', 'deadEnds', 'readPointers']) {
    keepValues.set(field, new Set(Array.isArray(fresh[field]) ? fresh[field] : []))
  }
  const given = givenFields instanceof Set ? givenFields : new Set()
  const replaceField = (field) => field === 'changes' || field === 'nextPlan' || field === 'stateSnapshot'
  const droppable = (field, item) => {
    if (replaceField(field)) return !given.has(field)
    const keep = keepValues.get(field)
    return !(keep && keep.has(item))
  }
  const archived = {}
  const limit = Math.max(400, Math.round(Number(cap) || 0))
  let chars = noteChars(out)
  while (chars > limit) {
    let removed = false
    for (const [field] of ARCHIVE_ORDER) {
      const list = out[field]
      if (!Array.isArray(list) || list.length === 0) continue
      if (field === 'facts' && list.length <= 1) continue
      const index = list.findIndex((item) => droppable(field, item))
      if (index < 0) continue
      list.splice(index, 1)
      archived[field] = (archived[field] || 0) + 1
      removed = true
      break
    }
    if (!removed) break
    chars = noteChars(out)
  }
  const total = Object.values(archived).reduce((sum, n) => sum + n, 0)
  return { note: out, archived, total, chars }
}

/** 自动归档的提示行（给工具结果 / 写入 warnings 用）。 */
export function archivedLine(archived) {
  const parts = ARCHIVE_ORDER
    .filter(([field]) => archived && archived[field] > 0)
    .map(([field, label]) => `${label} ${archived[field]} 条`)
  if (parts.length === 0) return ''
  return `已自动归档最早的旧条目：${parts.join('、')}（旧内容仍在会话日志里，可回捞；这次新写的内容都保留了）。`
}

/**
 * 写入前的完整校验：结构 + 完整性硬项 + 容量。
 *
 * 两处口径都算在「这次写完之后实际生效的便签」上，不是这次传进来的参数：
 * - 完整性：默认并集会把上一版的事实/死路/指针带进来，按 rawNote 判会把正常增量更新判死（V1）；
 * - 容量（设计 §5.5）：并集会累计旧条目，只看本次字段会低估大小。
 * 合并后超上限时先自动归档最旧的旧条目（见 autoArchiveNote）；归档后仍放不下才拒绝。
 * 写不进去时调用方必须把结果做成 isError，折叠层跳过它，「未保存」与折叠结果一致。
 *
 * @param {object} args - write/import 参数。
 * @param {object} config - normalizeConfig 之后的配置。
 * @param {{maxChars?: number, label?: string}} [limit] - 调用方算好的有效上限（见 effectiveMaxChars）。
 * @param {{previous?: object|null}} [options] - previous：上一版便签（并集用）。
 * @returns {{ note: object|null, next: object|null, problems: string[], warnings: string[], chars: number, completeness: object, mode: string, first: boolean, archived: object|null, archiveTotal: number }}
 */
export function validateWrite(args, config, limit, options = {}) {
  const { note: rawNote, problems: shapeProblems, problemKeys } = normalizeWrite(args)
  const mode = normalizeMode(args && args.mode)
  const previous = options && options.previous ? options.previous : null
  const givenFields = mode !== 'replace' && previous ? explicitReplaceFields(args) : new Set()
  // 并集：稳定字段取并集；整张替换字段「这次没传就沿用上一版」（givenFields 只含显式给出的）。
  const next = mode !== 'replace' && previous
    ? mergeNote(previous, rawNote, givenFields)
    : rawNote
  let chars = noteChars(next)
  // 首次写入（还没有上一版）允许没有事实：空便签起步比假事实起步干净（V6）。
  const first = !previous
  const allowEmptyFacts = first && (config ? config.allowEmptyFirstFacts !== false : DEFAULT_CONFIG.allowEmptyFirstFacts)
  // 完整性判的是「合并后实际生效的便签」：并集会把上一版内容带进来（V1）。
  const completenessNext = checkCompleteness(next, { allowEmptyFacts })
  const problems = [...shapeProblems]
  for (const key of completenessNext.hard) {
    if (problemKeys.includes(key)) continue
    problems.push(HARD_MESSAGE[key] || `${key} 必填`)
  }
  const cap = Math.max(400, Number(limit?.maxChars) || (Number(config?.maxNoteChars) || DEFAULT_CONFIG.maxNoteChars))
  const label = asText(limit?.label) || `上限 ${cap} 字`
  let effective = next
  let archived = null
  let archiveTotal = 0
  if (problems.length === 0 && chars > cap && previous) {
    const trimmed = autoArchiveNote({ next, givenFields, provided: rawNote, cap })
    if (trimmed.total > 0) {
      archived = trimmed.archived
      archiveTotal = trimmed.total
      if (trimmed.chars <= cap) {
        effective = trimmed.note
        chars = trimmed.chars
      }
    }
  }
  if (problems.length === 0 && chars > cap) {
    problems.push(
      `便签 ${chars} 字，超过上限（当前上限 ${label}）。`
      + (archiveTotal > 0 ? '自动归档旧条目后仍放不下：' : '')
      + '请先做一次「事实摘要」再写：①同类事实合并成一条（保留精确路径/取值，细节改写成 read_pointers 指针）；'
      + '②已作废的死路改写成「已作废：原因」，不要删；'
      + '③确实要丢掉全部旧条目的，才用 mode:"replace"。'
      + '（若长任务确实需要更大便签，把配置里的 maxNoteChars 调大再重写。）',
    )
  }
  const completeness = problems.length === 0
    ? checkCompleteness(effective, { allowEmptyFacts })
    : completenessNext
  const warnings = []
  if (problems.length === 0) {
    const line = completenessLine(completeness)
    if (line) warnings.push(line)
    if (first && effective.facts.length === 0) {
      warnings.push('（起始便签）这次没有已确认事实，先记目标和下一步；查到第一条事实后立刻补写一次。')
    }
    const archiveLine = archivedLine(archived)
    if (archiveLine) warnings.push(archiveLine)
    const sensitive = sensitiveWarning(scanSensitive(effective))
    if (sensitive) warnings.push(sensitive)
  }
  return {
    note: problems.length === 0 ? effective : null,
    next: rawNote,
    problems,
    warnings,
    chars,
    completeness,
    mode,
    first,
    archived,
    archiveTotal,
  }
}

/**
 * 从会话事件里折叠出最新便签。只看本工具的 tool/call 参数，不看对话内容，
 * 因此会话被压缩、被截断后结果不变。失败（isError）的调用不计入 —— 写入被拒绝时
 * 工具返回的是 isError，所以「未保存」和折叠结果天然一致，折叠层不再追溯判容量。
 * @param {readonly object[]} events - SessionEvent 列表。
 * @param {{ignoreCallId?: string|null, archiveCap?: number}} [options] - ignoreCallId：DSH 在 execute
 *   之前就先把 tool/call 写进日志，所以 tool 自己读状态时必须忽略「正在执行的这一次」，否则 clear
 *   会先被自己的事件清掉、write 也会被自己算两遍。archiveCap：>0 时每次写入合并后按
 *   autoArchiveNote 自动归档（与 validateWrite 同一规则），保证折叠结果 = 工具报告的结果；
 *   不传则不做容量裁剪（纯函数调用保持旧行为、与窗口无关）。
 */
export function foldNote(events, options = {}) {
  const list = Array.isArray(events) ? events : []
  const ignore = options && options.ignoreCallId ? String(options.ignoreCallId) : null
  const failed = new Set()
  for (const event of list) {
    if (!event || event.type !== 'tool/result') continue
    const data = event.data
    const message = data && typeof data === 'object' ? data.message : undefined
    if (!message || typeof message !== 'object') continue
    const callId = message.toolCallId ?? message.callId
    if (!callId) continue
    if (message.isError === true || (data && data.error)) failed.add(String(callId))
  }
  let note = null
  let revision = 0
  let updatedSeq = null
  let updatedTurn = 0
  let cleared = false
  let imported = false
  for (const event of list) {
    if (!event || event.type !== 'tool/call') continue
    const data = event.data
    if (!data || data.name !== TOOL_NAME) continue
    if (ignore && data.callId && String(data.callId) === ignore) continue
    if (data.callId && failed.has(String(data.callId))) continue
    let args = null
    try {
      args = JSON.parse(String(data.arguments ?? '{}'))
    } catch {
      continue
    }
    if (!args || typeof args !== 'object') continue
    const action = asText(args.action) || 'write'
    if (action === 'clear') {
      if (note || !cleared) {
        note = null
        cleared = true
        imported = false
        revision += 1
        updatedSeq = typeof event.seq === 'number' ? event.seq : null
        updatedTurn = Number(data.turn) || updatedTurn
      }
      continue
    }
    if (action !== 'write' && action !== 'import') continue
    let source = args
    if (action === 'import') {
      const parsed = parseImportedNote(args)
      if (!parsed.source) continue
      source = parsed.source
    }
    const { note: next, problems } = normalizeWrite(source)
    // 结构不成立（连目标/下一步都没有）的写入不算数；完整性软项不在这里判，
    // 否则升级前的历史写入会被追溯判死。
    if (problems.length > 0) continue
    // 默认并集（设计 §5.3）；只有显式 mode:"replace" 才整张替换；import 恒为替换。
    // 这里必须和 validateWrite 用同一套「省略字段沿用上一版」的语义
    // （explicitReplaceFields），否则写入时保留了、折叠出来的状态却把整段清掉。
    if (action === 'write' && normalizeMode(args.mode) !== 'replace') {
      const given = explicitReplaceFields(source)
      const merged = mergeNote(note, next, given)
      const archiveCap = Number(options && options.archiveCap) || 0
      if (archiveCap > 0 && noteChars(merged) > archiveCap) {
        const trimmed = autoArchiveNote({ next: merged, givenFields: given, provided: next, cap: archiveCap })
        note = trimmed.total > 0 ? trimmed.note : merged
      } else {
        note = merged
      }
    } else {
      note = next
    }
    cleared = false
    imported = action === 'import'
    revision += 1
    updatedSeq = typeof event.seq === 'number' ? event.seq : null
    updatedTurn = Number(data.turn) || updatedTurn
  }
  return { note, revision, updatedSeq, updatedTurn, cleared, imported }
}

/**
 * 取会话的不可变事件快照。DSH 的 Session 用 `snapshotEvents()` 暴露日志（每次 append 后换新数组），
 * 早期版本或测试替身直接给 `events` 字段，两种都认。
 * @param {object|null} session
 * @returns {readonly object[]|null}
 */
export function eventsOf(session) {
  if (!session) return null
  if (typeof session.snapshotEvents === 'function') {
    try {
      const snapshot = session.snapshotEvents()
      if (Array.isArray(snapshot)) return snapshot
    } catch {
      // 会话已关闭或读取被拒时，退回下面的兜底。
    }
  }
  if (Array.isArray(session.events)) return session.events
  return null
}

/**
 * 读上下文压力（跨 DSH 版本；返回 { ratio, window, source } 或 null）。
 *
 * - DSH 0.2.3 起（含 0.3.x / 0.4.x）：`ctx.tokenMeter.contextPressure(session)` 直接给
 *   `{ pressureTokens, contextWindow }`。
 * - DSH 0.1.0–0.2.2：旧 tokenMeter 没有 `contextPressure()`，只有 `measure(session)`；
 *   `contextWindow` 取会话日志里最近一次 `request/context` 事件的 `contextWindow`
 *   （没有就读 `session.requestHeader()` 的 `contextWindow`），水位 = totalTokens / contextWindow。
 * - 读不到（旧宿主没这些字段/还没有请求上下文）→ null，调用方按「水位未知」处理。
 */
export function readPressureFromMeter(meter, session) {
  if (!meter || !session) return null
  try {
    if (typeof meter.contextPressure === 'function') {
      const pressure = meter.contextPressure(session)
      const tokens = Number(pressure && pressure.pressureTokens)
      const contextWindow = Number(pressure && pressure.contextWindow)
      if (Number.isFinite(tokens) && Number.isFinite(contextWindow) && contextWindow > 0) {
        return { ratio: Math.min(1, Math.max(0, tokens / contextWindow)), window: contextWindow, source: 'contextPressure' }
      }
    }
    if (typeof meter.measure === 'function') {
      const events = eventsOf(session) || []
      let contextWindow = 0
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (event && event.type === 'request/context') {
          const value = Number(event.data && event.data.contextWindow)
          if (Number.isFinite(value) && value > 0) {
            contextWindow = value
            break
          }
        }
      }
      if (!contextWindow && typeof session.requestHeader === 'function') {
        try {
          const header = session.requestHeader()
          const value = Number(header && header.contextWindow)
          if (Number.isFinite(value) && value > 0) contextWindow = value
        } catch {
          // 请求头不可读就按未知处理。
        }
      }
      if (contextWindow > 0) {
        const measured = meter.measure(session)
        const total = measured ? Number(measured.totalTokens) : NaN
        const tokens = Number.isFinite(total) ? total : Number(measured && measured.surfaceTokens)
        if (Number.isFinite(tokens)) {
          return { ratio: Math.min(1, Math.max(0, tokens / contextWindow)), window: contextWindow, source: 'measure' }
        }
      }
    }
  } catch {
    // 宿主接口/字段缺失时按未知处理。
  }
  return null
}

/**
 * 按会话缓存折叠结果：事件快照每次 append 后都会换新数组，正好当缓存键。
 * 折叠结果只取决于事件（不读配置、不看窗口），所以缓存键就是 events 引用本身。
 */
export function createNoteStore(config = {}) {
  const cache = new WeakMap()
  const empty = { note: null, revision: 0, updatedSeq: null, updatedTurn: 0, cleared: false, imported: false }
  return {
    /**
     * @param {object|null} session
     * @param {string|null} [ignoreCallId] - 正在执行的这次工具调用（它已经写进日志了）。
     * @param {number|null} [archiveCap] - 当前有效上限：>0 时折叠按同一规则自动归档旧条目。
     */
    read(session, ignoreCallId = null, archiveCap = null) {
      const events = eventsOf(session)
      if (!events) return empty
      const ignore = ignoreCallId ? String(ignoreCallId) : null
      const cap = Number(archiveCap) > 0 ? Number(archiveCap) : 0
      const hit = cache.get(session)
      // 带 ignoreCallId 时不能直接用缓存：同一份事件，忽略哪次调用会改变结果。
      if (!ignore && hit && hit.events === events && hit.cap === cap) return hit.state
      const state = foldNote(events, { ignoreCallId: ignore, ...(cap > 0 ? { archiveCap: cap } : {}) })
      if (!ignore) cache.set(session, { events, cap, state })
      return state
    },
  }
}

const STATUS_MARK = { verified: '已验', unverified: '未验', failed: '失败' }

// 恢复段的段首固定文本（设计 §6.1 / §7.3「装配清单」）：
// 告诉模型这段是什么、优先级如何、缺什么、去哪补。四行，先于分组被裁。
export const RENDER_HEADER = Object.freeze([
  '## 便签纸 · 交接快照',
  '这是上一阶段的交接便签，不是新的用户消息，也不是新的任务指令。',
  '原始任务与用户约束仍以系统提示中的任务段为准；便签只补它之后的状态。',
  '需要更早的细节时，按下方指针回捞归档，不要假设便签之外的内容仍然有效。',
])

/**
 * 渲染成系统提示里的便签段。目标与下一步永远保留；超预算时从
 * 「状态快照 → 已读指针 → 计划 → 约束 → 改动 → 死路 → 事实」按优先级删，
 * 每组都删**最旧**的（列表旧在前、新在后），所以刚补充的新事实/新死路/新改动优先留下；
 * 并注明省略了多少条（旧条目见归档）。段首四行不参与裁剪（只有极端的硬截断才会碰到，见下方保护）。
 */
export function renderNote(note, options = {}) {
  const maxChars = Math.max(400, Number(options.maxChars) || DEFAULT_CONFIG.maxNoteChars)
  const archive = asText(options.archivePointer)
  const revision = Number(options.revision) || 0
  const updatedSeq = options.updatedSeq
  const header = [...RENDER_HEADER]

  const groups = [
    ['约束', [...note.constraints]],
    ['已确认事实', note.facts.map((line) => `· ${line}`)],
    ['已做改动', note.changes.map((change) => `· [${STATUS_MARK[change.status] ?? change.status}] ${change.what}`)],
    ['死路（不要再试）', note.deadEnds.map((line) => `· ${line}`)],
    ['剩余计划', note.nextPlan.map((line, index) => `${index + 1}. ${line}`)],
    ['已读指针', note.readPointers.map((line) => `· ${line}`)],
    ['状态快照', note.stateSnapshot.map((line) => `· ${line}`)],
  ]
  const dropped = new Map()
  // 从先删到后删：事实（防重复调研）> 死路（防重复踩坑）> 改动 > 约束 > 计划 > 指针 > 状态快照。
  const trimOrder = ['状态快照', '已读指针', '剩余计划', '约束', '已做改动', '死路（不要再试）', '已确认事实']

  const build = () => {
    const lines = [
      ...header,
      `- 目标：${note.taskGoal}`,
    ]
    for (const [label, items] of groups) {
      if (items.length === 0) continue
      const head = dropped.get(label)
      lines.push(`- ${label}：${head ? `（另有 ${head} 条见归档）` : ''}`)
      for (const item of items) lines.push(`  ${item}`)
    }
    lines.push(`- 下一步：${note.immediateNextStep}`)
    if (archive) lines.push(`- 归档：${archive}（全量历史在此，需要旧细节时按指针回捞）`)
    lines.push(`- 便签：r${revision}${updatedSeq ? ` · 更新于 seq ${updatedSeq}` : ''}${note.noteId ? ` · ${note.noteId}` : ''}`)
    return lines.join('\n')
  }

  let text = build()
  while (text.length > maxChars) {
    let trimmed = false
    for (const label of trimOrder) {
      const group = groups.find(([name]) => name === label)
      if (!group || group[1].length === 0) continue
      // 旧在前、新在后：删最旧的一条（shift），不是删最新的一条（pop）。
      // 旧版 pop 会把刚写进去的新事实/新死路先藏掉，和「以最新状态为准」相反。
      group[1].shift()
      dropped.set(label, (dropped.get(label) ?? 0) + 1)
      trimmed = true
      break
    }
    if (!trimmed) break
    text = build()
  }
  if (text.length > maxChars) {
    // 兜底硬截断：保住段首四行（它是这段的装配说明，被裁掉模型会误读）。
    const floor = header.join('\n').length + 40
    const hard = Math.max(floor, maxChars - 60)
    text = `${text.slice(0, hard)}\n…（便签超长，已截断，完整内容见归档）`
  }
  return text
}

/** 给 /handoff 命令、status 动作用的纯文本概览。 */
export function describeNote(state, sessionId) {
  const { note, revision, updatedSeq } = state
  if (!note) return '还没有交接便签。'
  const chars = noteChars(note)
  const quality = scoreNote(note)
  return [
    `便签 r${revision}${note.noteId ? ` · ${note.noteId}` : ''}（${chars} 字）${state.imported ? ' · 从其他会话导入' : ''}`,
    `目标：${note.taskGoal}`,
    `下一步：${note.immediateNextStep}`,
    `事实 ${note.facts.length} 条 · 改动 ${note.changes.length} 条 · 死路 ${note.deadEnds.length} 条`
      + ` · 计划 ${note.nextPlan.length} 条 · 指针 ${note.readPointers.length} 条`,
    qualityLine(quality),
    `更新于 seq ${updatedSeq ?? '?'}${sessionId ? ` · 归档 dsh-session:${sessionId}#seq=${updatedSeq ?? '?'}` : ''}`,
  ].join('\n')
}

/** 归档指针：指向 DSH 持久会话里便签写入的位置，不另存转录副本。 */
export function archivePointer(sessionId, seq) {
  if (!sessionId) return ''
  return `dsh-session:${sessionId}#seq=${seq ?? '?'}`
}

const firstLine = (value) => {
  const raw = typeof value === 'string' ? value : ''
  const line = raw.split('\n').map((part) => part.trim()).find((part) => part.length > 0) || ''
  return line.length > 80 ? `${line.slice(0, 80)}…` : line
}

/**
 * 从会话日志里汇总最近几轮的工具动作：哪些调用成功、哪些失败（含报错首行）。
 * 「每次对话记录便签」里成功记录/失败总结的那一半由它自动提供，不额外花模型的输出。
 * 只用事件，纯粹派生；工具成功以 `tool/result` 无 isError 为准，失败以 isError/error 为准。
 * @param {readonly object[]} events
 * @param {{maxTurns?: number}} [options]
 */
export function foldActivity(events, options = {}) {
  const list = Array.isArray(events) ? events : []
  const maxTurns = Math.max(1, Number(options.maxTurns) || DEFAULT_CONFIG.activityTurns)
  const names = new Map()
  const turns = new Map()
  const bucket = (turn) => {
    const key = Number(turn) || 0
    let entry = turns.get(key)
    if (!entry) {
      entry = { turn: key, ok: new Map(), failures: [] }
      turns.set(key, entry)
    }
    return entry
  }
  let okCount = 0
  const failures = []
  for (const event of list) {
    if (!event || typeof event !== 'object') continue
    const data = event.data
    if (!data || typeof data !== 'object') continue
    if (event.type === 'tool/call') {
      const callId = data.callId ? String(data.callId) : ''
      const name = asText(data.name) || 'tool'
      if (callId) names.set(callId, name)
      continue
    }
    if (event.type !== 'tool/result') continue
    const message = data.message && typeof data.message === 'object' ? data.message : null
    const callId = message ? String(message.toolCallId ?? message.callId ?? '') : ''
    const name = (callId && names.get(callId)) || asText(message && message.name) || 'tool'
    const turn = Number(data.turn) || 0
    const failed = Boolean(message && (message.isError === true || data.error))
    if (failed) {
      const reason = firstLine(message?.content?.[0]?.text ?? message?.error ?? data.error) || '失败'
      bucket(turn).failures.push({ name, message: reason })
      failures.push({ turn, name, message: reason })
      continue
    }
    okCount += 1
    const entry = bucket(turn)
    entry.ok.set(name, (entry.ok.get(name) || 0) + 1)
  }
  const ordered = [...turns.values()]
    .filter((entry) => entry.ok.size > 0 || entry.failures.length > 0)
    .sort((a, b) => a.turn - b.turn)
    .slice(-maxTurns)
  return { turns: ordered, okCount, failCount: failures.length, failures }
}

/**
 * 把 foldActivity 的结果渲染成一小段文字，供提醒消息/status 使用。
 * @param {ReturnType<typeof foldActivity>|null} activity
 * @param {{maxChars?: number}} [options]
 */
export function renderActivity(activity, options = {}) {
  if (!activity || (activity.okCount === 0 && activity.failCount === 0)) return ''
  const maxChars = Math.max(120, Number(options.maxChars) || DEFAULT_CONFIG.activityMaxChars)
  const totals = new Map()
  for (const entry of activity.turns) {
    for (const [name, count] of entry.ok) totals.set(name, (totals.get(name) || 0) + count)
  }
  const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1])
  const head = ranked
    .slice(0, 8)
    .map(([name, count]) => (count > 1 ? `${name}×${count}` : name))
    .join('、')
  const lines = ['本阶段自动记录（来自会话日志，写便签时把成功/失败一并汇总进去）']
  if (head) lines.push(`- 成功 ${activity.okCount} 次：${head}`)
  const recent = activity.failures.slice(-6)
  if (recent.length > 0) {
    lines.push(`- 失败 ${activity.failCount} 次：`)
    for (const item of recent) lines.push(`  · 第${item.turn}轮 ${item.name}「${item.message}」`)
  }
  let body = lines.join('\n')
  if (body.length > maxChars) body = `${body.slice(0, Math.max(120, maxChars - 20))}\n…（自动记录已截断）`
  return body
}

/** status 用的单行摘要。 */
export function describeActivity(activity) {
  if (!activity || (activity.okCount === 0 && activity.failCount === 0)) return '自动记录：最近没有工具调用。'
  const failures = activity.failures.slice(-3).map((item) => item.name)
  return `自动记录：工具成功 ${activity.okCount} 次、失败 ${activity.failCount} 次`
    + `${failures.length > 0 ? `（最近失败：${failures.join('、')}）` : ''}，覆盖最近 ${activity.turns.length} 轮。`
}

/**
 * 整张替换时的「缩水」检测：上一版有、这一版没有的事实/死路。只提示、不阻止保存。
 * 默认是并集，只有显式 mode:"replace" 才可能缩水，所以这个警告只在 replace 时有用。
 * 阈值按需求：已确认事实缺 ≥2 条，或死路缺 ≥1 条才提示。
 * @returns {string} 警告文本；没有缩水时返回空串。
 */
export function shrinkWarning(previous, next) {
  if (!previous || !next || !Array.isArray(previous.facts) || !Array.isArray(previous.deadEnds)) return ''
  const missingFacts = previous.facts.filter((item) => !next.facts.includes(item))
  const missingDead = previous.deadEnds.filter((item) => !next.deadEnds.includes(item))
  if (missingFacts.length < 2 && missingDead.length === 0) return ''
  const lines = ['⚠ 这次写入丢掉了上一版的内容（便签仍已保存）：']
  for (const item of missingFacts.slice(0, 3)) lines.push(`  · 已确认事实：${item}`)
  for (const item of missingDead.slice(0, 3)) lines.push(`  · 死路：${item}`)
  if (missingFacts.length > 3 || missingDead.length > 3) lines.push('  …（还有更多，见上一张便签）')
  lines.push('如果它们仍然有效，请原样带上后再写一次；确实失效的，在 dead_ends 里写明「已作废：原因」。')
  return lines.join('\n')
}

/**
 * 提醒退避：连续多少次提醒都没换来写便签时，把跨轮冷却拉长。
 * 纯函数，index.js 与自检共用。依据是实测「58 次提醒只有 4 次响应、stale 催了 34 次」——
 * 只冷却不降频，长任务里会一直念；但**高水位（pressure）和收尾（goal）不退避**，
 * 那两种是「再不写就要丢了」的场合。
 *
 * @param {object} config - normalizeConfig 之后的配置。
 * @param {number} unanswered - 连续未响应的提醒次数（写一次便签即归零）。
 * @param {boolean} urgent - 这次是否高水位/收尾提醒（urgent 时不退避）。
 * @returns {number} 本轮允许提醒所需的最小跨轮间隔（轮）。
 */
export function reminderCooldown(config, unanswered, urgent) {
  const base = Math.max(1, Math.round(Number(config?.remindCooldownTurns) || DEFAULT_CONFIG.remindCooldownTurns))
  if (urgent) return base
  const streak = Math.max(0, Math.round(Number(unanswered) || 0))
  // 每欠 3 次拉长一档：2 → 4 → 6 → 8…，封顶 12 轮，避免彻底不提醒。
  return Math.min(12, base * (1 + Math.floor(streak / 3)))
}

/**
 * 提醒类型：index.js 用它做冷却与遥测，reminderFor 用同一判断选文案。
 *
 * 优先级（V2）：无便签（urgent/turn）→ 水位（pressure）→ 滚动（stale）→ 收尾（goal）。
 * goal 放到最后，且由调用方用「一次性待提醒」状态控制，所以标记阶段完成后既不会每轮念，
 * 也不会遮蔽水位/滚动提醒。
 * @param {{goalCompleted?: boolean}} input - goalCompleted 的语义是「这次该念收尾提醒」
 *   （便签带 goal_done 且还没念过），不是「便签里 goalDone 为真」。
 * @returns {'goal'|'urgent'|'turn'|'pressure'|'stale'|null}
 */
export function reminderKind({ state, ratio, config, turn, goalCompleted }) {
  const threshold = Number(config?.pressureThreshold) || DEFAULT_CONFIG.pressureThreshold
  // 轮次类提醒的地板：默认要上下文到阈值的一定比例才催（0 = 不设地板）。
  // 后台房间/短会话往往轮次多但上下文远没到水位——旧版每个 turn 都会催，实测 728 个
  // 鱼缸房间会话收到 812 次纯噪音提醒；这里把它们挡在地板以下。
  const floorRatio = Math.max(0, Math.min(1, numberOr(config?.remindTurnFloor, DEFAULT_CONFIG.remindTurnFloor)))
  const floor = threshold * floorRatio
  if (!state || !state.note) {
    if (ratio >= threshold * 0.75) return 'urgent'
    if (turn >= config.remindAfterTurns && ratio >= floor) return 'turn'
    return null
  }
  if (ratio >= threshold) return 'pressure'
  const since = turn - (Number(state.updatedTurn) || 0)
  if (since >= config.remindAfterTurns && ratio >= floor) return 'stale'
  if (goalCompleted) return 'goal'
  return null
}

/**
 * `strategy:"sac"`（每步提醒）的文案：每完成一次工具调用提醒一次，不看水位。
 * 频率由 index.js 的「一轮最多 2 次 + step 冷却」控制，避免刷屏。
 */
export function sacReminderFor({ state, turn, activityText }) {
  const withActivity = (body) => (activityText ? `${body}\n\n${activityText}` : body)
  if (!state || !state.note) {
    return withActivity(
      `【便签纸】刚完成一步工具动作，这个会话还没有交接便签。调用 ${TOOL_NAME}（action: write）写一张：`
        + 'task_goal、established_facts（精确路径/取值/报错原文）、changes（标明是否已验证）、dead_ends（原因）、'
        + 'next_plan、immediate_next_step、read_pointers、state_snapshot。',
    )
  }
  const since = Math.max(0, (Number(turn) || 0) - (Number(state.updatedTurn) || 0))
  return withActivity(
    `【便签纸】刚完成一步工具动作（便签 ${since > 0 ? `已经 ${since} 轮没更新` : '还没记这一步'}）。`
      + `调用 ${TOOL_NAME}（action: write）把这一步的成功/失败、新事实、死路、下一步写进去；`
      + '默认并集，旧条目不会被这次写入冲掉，只追加新的就行。',
  )
}

/**
 * 水位 / 收尾提醒文本。只在「该写却没写」或「该更新了」时返回文本，否则 null。
 * @param {number} [unanswered] - 连续未响应的提醒次数；≥3 时在末尾说明退避节奏。
 * @returns {string|null}
 */
export function reminderFor({ state, ratio, config, turn, goalCompleted, activityText, unanswered = 0 }) {
  const kind = reminderKind({ state, ratio, config, turn, goalCompleted })
  if (!kind) return null
  const threshold = config.pressureThreshold
  const percent = Math.round(ratio * 100)
  const limit = Math.round(threshold * 100)
  /** 有自动记录时附在提醒后面，模型写便签时直接汇总「成功记录 / 失败总结」。 */
  const streak = Math.max(0, Math.round(Number(unanswered) || 0))
  const backoffNote = streak >= 3
    ? `\n（已连续 ${streak} 次提醒未写便签，接下来按退避节奏提醒；上下文到水位仍会提醒。）`
    : ''
  const withActivity = (body) => `${body}${backoffNote}${activityText ? `\n\n${activityText}` : ''}`
  if (kind === 'goal') {
    return withActivity(
      `【便签纸】这一轮里目标状态有变化。如果任务已经收尾，调用 ${TOOL_NAME}（action: clear）把便签清掉；`
        + '如果只是阶段完成，写一张收尾便签：已完成什么、还差什么、下一阶段第一步。',
    )
  }
  if (kind === 'urgent' || kind === 'turn') {
    if (kind === 'urgent') {
      return withActivity(
        `【便签纸】上下文已用到 ${percent}%（水位 ${limit}%），这个会话还没有交接便签。`
          + `先调用 ${TOOL_NAME} 写一张：task_goal、established_facts（精确路径/取值/报错原文）、changes（标明是否已验证）、`
          + 'dead_ends（不要再试的方向及原因）、next_plan、immediate_next_step（具体命令/文件/对象）、'
          + 'read_pointers、state_snapshot。写完再从 immediate_next_step 继续，不要重复调研已确认的事实。',
      )
    }
    if (kind === 'turn') {
      return withActivity(
        `【便签纸】已经跑了 ${turn} 轮，还没有交接便签。长任务请在阶段告一段落时调用 ${TOOL_NAME} 写一张，`
          + '把目标、已确认事实、已做改动、死路、剩余计划、下一步写清楚，这样上下文被压缩后还能接着做。',
      )
    }
    return null
  }
  // 会话不变、窗口自动切换：会话持续记录，便签按轮次滚动更新，压缩/折叠后仍凭便签继续。
  if (kind === 'stale') {
    const since = turn - (Number(state.updatedTurn) || 0)
    return withActivity(
      `【便签纸】便签已经 ${since} 轮没更新了。会话继续往下走、上下文由压缩自动腾出窗口，`
        + `但便签要跟着刷新：调用 ${TOOL_NAME}（action: write）把这几轮的成功与失败、新增事实、死路、下一步写进去，`
        + '默认并集，不用把旧条目重抄一遍。',
    )
  }
  return withActivity(
    `【便签纸】上下文已用到 ${percent}%（水位 ${limit}%）。窗口会自动切换（压缩历史、会话不变），`
      + `但压缩后只认便签：先更新便签（${TOOL_NAME}）——这一轮新增的已确认事实、改了什么且验证到哪一步、`
      + '新发现的死路、下一步具体动作，成功记录与失败总结一并写进去，再继续。',
  )
}
