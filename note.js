// 便签纸交接快照（handoff-note）—— DSH Host 插件。
//
// 做的事情（对应设计文档的三层记忆与三策略）：
// 1. `handoff_note` 工具：把任务状态写成结构化便签（固定字段），状态从会话事件派生，
//    不另存数据库、不 append 新事件类型。
// 2. 系统提示段：便签存在时，每次请求都把它放在系统提示里，上下文被压缩/换窗后仍在。
// 3. 水位触发：`agent/pre-step` 里读 tokenMeter.contextPressure，达到阈值（默认 80%）时
//    提醒写/更新便签；`strategy:"sac"` 则改成每完成一步工具动作就提醒（仍有一轮上限与 step 冷却）。
// 4. `/handoff` 命令：随时看当前便签。
//
// 与 billion-context 等压缩插件的关系：互补，不替换。压缩负责历史变短，便签负责让压缩后
// 仍能直接续做；便签不占对话历史，所以压缩永远压不掉它。
import { randomUUID } from 'node:crypto'
import {
  DEFAULT_CONFIG,
  SECTION_NAME,
  SOURCE_KIND,
  TOOL_NAME,
  archivePointer,
  completenessLine,
  createNoteStore,
  describeActivity,
  describeNote,
  effectiveMaxChars,
  eventsOf,
  exportNote,
  foldActivity,
  normalizeConfig,
  parseImportedNote,
  qualityLine,
  readPressureFromMeter,
  reminderCooldown,
  reminderFor,
  reminderKind,
  renderActivity,
  renderNote,
  redactSensitiveNote,
  sacReminderFor,
  scanSensitive,
  scoreNote,
  sensitiveWarning,
  shrinkWarning,
  validateWrite,
} from './lib/handoff.js'
import {
  KIND_LABEL,
  TASK_STATUS_LABEL,
  createLibraryStore,
  defaultLibraryFile,
  formatEntry,
  formatTaskLine,
  projectOfCwd,
  statsLine as libraryStatsLine,
} from './lib/library.js'

// Cordis 的 inject 只支持「数组（全部必需）」或「服务名 → 拦截配置」的映射，没有 required/optional
// 之分（见 app.asar 内 cordis registry.ts 的 `type Inject = (keyof M)[] | { [K in keyof M]?: M[K] }`）。
// 所以 tokenMeter 是硬依赖：缺失时插件不加载，而不是静默降级。文档按这个事实描述。
export const inject = ['tools', 'systemPrompt', 'commands', 'tokenMeter']

// 每个插件实例一个编号：用来诊断“同一工具名被重复注册”这类问题（模块只加载一次，apply 会多次调用）。
let instanceSeq = 0

const FALLBACK_LOG = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

function createLog(ctx) {
  try {
    const logger = typeof ctx?.logger === 'function' ? ctx.logger('handoff-note') : ctx?.logger
    if (logger && typeof logger.warn === 'function') {
      return {
        debug: typeof logger.debug === 'function' ? logger.debug.bind(logger) : () => {},
        info: typeof logger.info === 'function' ? logger.info.bind(logger) : () => {},
        warn: logger.warn.bind(logger),
        error: typeof logger.error === 'function' ? logger.error.bind(logger) : logger.warn.bind(logger),
      }
    }
  } catch {
    // 日志服务不可用时退到空实现，插件本身照常工作。
  }
  return FALLBACK_LOG
}

const text = (_args, value) => [{ type: 'text', text: String(value ?? '') }]

const TOOL_DESCRIPTION = [
  '「便签纸」：把长任务的当前状态写成一张结构化交接便签。',
  '写完后本插件会把便签放进每次请求的系统提示，所以上下文被压缩、被换窗（长会话续做）之后，',
  '照着便签就能直接继续：不要重新调研「已确认事实」，不要重试「死路」，从「下一步」开工。',
  '什么时候写：上下文快满时（插件会提醒）、一个阶段做完时、发现自己开始重复已经查过的东西时。',
  `action:"status" 只看当前便签；action:"clear" 在任务收尾时清空，之后不再注入。`,
  '要换到另一个会话继续：原会话 action:"export" 拿便签 JSON，新会话 action:"import"（note 填那段 JSON）导进来，',
  '便签就继承过去了。',
  '同一个会话里不用换窗：插件会自动汇总最近几轮工具的成功与失败，在提醒里给你，写便签时一并记进去即可。',
  '默认语义：已确认事实、死路、已读指针、约束与上一版取并集（旧在前、去重）；目标/改动/计划/下一步/状态快照：这次传了就整张替换、没传就沿用上一版（要清空就显式传空，如 changes: []）；',
  '所以更新时只写这一轮新增的东西就行。要清空旧条目才显式加 mode:"replace"。',
  '硬性要求：task_goal、immediate_next_step 必填；established_facts 至少一条（首次写入可以空，便签一旦存在就必须有，',
  '完整性按「合并后实际生效的便签」判，所以更新时只写新增的就行）；死路/剩余计划/已读指针/状态快照缺失不会拒绝，只提示完整性。',
  '并集撞上限时会先自动归档最旧的旧条目（旧内容仍在会话日志里，可回捞；这次新写的内容都保留），不用整篇重写；只有新写的内容本身就超限才会被拒。',
  '不要把密码、令牌、密钥写进便签：便签会长期留在会话日志里、每次随请求发送，还可能被 export 分享；凭据写成指针（如「凭据见 xxx」）。',
  '便签里的「已做改动」与「死路」会自动沉淀进跨会话的「分类库」并更新任务卡；任务结束用 clear 会把它记为「已结束」。新会话（还没写自己的便签时）系统提示会自动带上本项目往期任务的「小便签标题索引」（标题/做过的数/失败数/文件位置），写下自己的便签后由当前便签接管；要查细节/位置用 handoff_library（tasks / task / search / list）。',
  'state_snapshot 可以写字符串数组，也可以写 KV 对象（{pool_size: 50} 会展开成 pool_size=50）。',
  '任务或阶段做完了就加 goal_done:true，插件只提醒一次收尾（clear 或写新的阶段便签）。',
].join('')

const TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['write', 'status', 'clear', 'export', 'import', 'debug'],
      description:
        'write：写/更新便签（默认与上一版并集，write 时下列字段按需给全）；status：只看当前便签；clear：任务收尾清空；'
        + 'export：输出当前便签的 JSON（换会话时用）；import：从别的会话导入便签（配合 note 参数）；debug：诊断事件折叠。',
    },
    note: {
      type: 'object',
      description: 'import 必填。另一会话 action:"export" 输出的那段便签 JSON（也可以直接传 JSON 文本）。',
      additionalProperties: true,
    },
    note_id: {
      type: 'string',
      description: '可选的稳定任务编号，例如 task-20261129-login。换窗后沿用同一个，便于和归档对应。',
    },
    task_goal: {
      type: 'string',
      description: 'write 必填。原始任务目标与用户约束，一两句；保留用户原话里的限制（不要改写成你的理解）。',
    },
    constraints: {
      type: 'array',
      items: { type: 'string' },
      description: '硬约束：必须满足的版本、路径、接口、风格要求（默认与上一版并集）。',
    },
    established_facts: {
      type: 'array',
      items: { type: 'string' },
      description:
        '已确认事实：精确路径、命令、取值、报错原文。write 时至少一条（首次写入可以空；便签一旦存在就必须有，否则拒绝）。'
        + '只写已核实的，不写推测；默认与上一版并集。',
    },
    changes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          what: { type: 'string', description: '改了什么（带文件路径）' },
          status: {
            type: 'string',
            enum: ['verified', 'unverified', 'failed'],
            description: '验证状态：verified 已验证通过，unverified 还没验证，failed 验证失败',
          },
        },
        required: ['what'],
      },
      description: '已做改动与验证状态（传了就整张替换：带上这一阶段全部改动；没传沿用上一版）。',
    },
    dead_ends: {
      type: 'array',
      items: { type: 'string' },
      description: '死路：试过但不要重试的方向 + 原因（例如「X 方案失败，因为 Y」）。默认与上一版并集。',
    },
    next_plan: {
      type: 'array',
      items: { type: 'string' },
      description: '剩余计划，有序、可执行（传了就整张替换；没传沿用上一版）。',
    },
    immediate_next_step: {
      type: 'string',
      description: 'write 必填。恢复后第一个具体动作，落到命令、文件或对象上。',
    },
    read_pointers: {
      type: 'array',
      items: { type: 'string' },
      description: '已读范围与回捞指针：repo 相对路径#L1-L20、dsh-session:<id>#seq=123。默认与上一版并集。',
    },
    state_snapshot: {
      anyOf: [
        { type: 'array', items: { type: 'string' } },
        { type: 'object', additionalProperties: true },
      ],
      description:
        '必须延续的运行状态与关键变量。数组：["pool_size=50"]；也可以写 KV 对象 {pool_size: 50, timeout_ms: 1000}，'
        + '内部会展开成 k=v 并按 key 排序（传了就整张替换；没传沿用上一版）。',
    },
    goal_done: {
      type: 'boolean',
      description:
        'write 可选。任务或当前阶段已完成时填 true：便签会记下完成标记，插件只提醒一次收尾（clear 或写新的阶段便签）。',
    },
    mode: {
      type: 'string',
      enum: ['auto', 'merge', 'replace'],
      description:
        'write 可选。auto（缺省）与 merge 同义：约束/事实/死路/指针与上一版取并集（旧在前、去重），其余字段这次传了就替换、没传沿用上一版（显式传空才清空）；'
        + 'replace：整张替换，旧条目全部丢掉（要清空误留条目时用）。',
    },
  },
  required: ['action'],
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig({ ...DEFAULT_CONFIG, ...(rawConfig && typeof rawConfig === 'object' ? rawConfig : {}) })
  const log = createLog(ctx)
  const store = createNoteStore(config)
  // 提醒冷却：session -> { turn, step, count }。只影响提醒频率，丢了也无所谓。
  const lastRemind = new WeakMap()
  // 待观察的提醒：session -> { turn, step }。下一次 write 落在同轮或下一轮就算「响应」。
  const pendingReminder = new WeakMap()
  // goal_done 的收尾提醒只念一次：write(goal_done:true) 时置位，念完即清；clear 时也清。
  const goalPending = new WeakSet()
  // 连续未响应的提醒次数：写一次便签（或 clear）就归零；用于退避，避免长任务里一直念。
  const reminderStreak = new WeakMap()
  // 同一轮的长工具链：至少隔几个 step 才再提醒；一轮最多提醒几次（需求：≤2）。
  const REMIND_STEP_COOLDOWN = 3
  const REMIND_PER_TURN_MAX = 2
  // 遥测：只在内存里，进程重启归零；不写盘、不 append 事件。
  const telemetry = {
    writes: 0,
    imports: 0,
    clears: 0,
    rejected: 0,
    archived: 0,
    reminderResponded: 0,
    reminders: { goal: 0, urgent: 0, turn: 0, pressure: 0, stale: 0, sac: 0 },
    noteCharsRecent: [],
    scoreRecent: [],
  }
  // 按会话（agent.session）的遥测：只在内存里，进程重启归零；`status` 可以区分
  // 「这个会话发生了什么」与「整个进程发生了什么」。WeakMap 不拦会话销毁。
  const sessionTelemetry = new WeakMap()
  const sessionT = (session) => {
    let t = sessionTelemetry.get(session)
    if (!t) {
      t = { writes: 0, imports: 0, clears: 0, rejected: 0, reminders: 0, kinds: {} }
      sessionTelemetry.set(session, t)
    }
    return t
  }
  // 已经挂上系统提示段的 agent；以及它们的清理函数（插件卸载时兜底释放）。
  const wired = new WeakSet()
  const disposers = new Set()
  // 便于确认「便签真的随请求进了系统提示」：段文本函数每次被装配时计数。
  const sectionStats = { renders: 0, lastEdit: 0 }

  if (!config.enabled) {
    log.info('便签纸插件已禁用（config.enabled=false / strategy:FHA），不注册工具与提示段。')
    return
  }

  const sessionOf = (agent) => (agent && agent.session) || null
  const sessionIdOf = (session) => (session && session.id ? String(session.id) : '')
  const instanceId = `${instanceSeq}-${randomUUID().slice(0, 4)}`

  // --- 分类库（跨会话继承：做过的 / 失败总结）--------------------------------
  // 原任务连续（便签 + 换窗）不变；库是旁路：写便签时采集 changes / dead_ends，
  // 新会话自动注入本项目摘要（免模型大量查询），handoff_library 工具负责按需查详情。
  const libraryEnabled = config.libraryEnabled !== false
  const libraryFile = config.libraryFile || defaultLibraryFile()
  const libraryStore = libraryEnabled
    ? createLibraryStore({ filePath: libraryFile, maxEntries: config.libraryMaxEntries })
    : null
  const presetOf = (session) => {
    try {
      const header = session && session.header && typeof session.header === 'object' ? session.header : null
      return header && typeof header.agentPreset === 'string' ? header.agentPreset : ''
    } catch {
      return ''
    }
  }
  const librarySkipped = (session) => {
    const preset = presetOf(session)
    return Boolean(preset && config.librarySkipPresets.includes(preset))
  }
  const libraryProjectOf = (session) => {
    try {
      const cwd = session && session.header && typeof session.header.cwd === 'string' ? session.header.cwd : ''
      return cwd ? projectOfCwd(cwd) : ''
    } catch {
      return ''
    }
  }

  /** 本会话当前的有效容量上限：窗口比例与硬上限取小（窗口读不到时退回硬上限）。 */
  function currentLimit(session) {
    const pressure = readPressure(ctx, session)
    return effectiveMaxChars(config, pressure ? pressure.window : undefined)
  }

  /** 统一读取入口：带上当前有效上限，折叠时按与写入相同的规则自动归档旧条目。 */
  function readState(session, ignoreCallId = null) {
    return store.read(session, ignoreCallId, currentLimit(session).maxChars)
  }

  /** 当前这一步所在轮次：优先取本次调用自己的 tool/call 事件（它已先落库）。 */
  function currentTurnOf(session, callId) {
    const events = eventsOf(session)
    if (!events) return 0
    let fallback = 0
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const data = events[index] && events[index].data
      if (!data || typeof data !== 'object') continue
      const turn = Number(data.turn) || 0
      if (callId && data.callId && String(data.callId) === String(callId)) return turn || fallback
      if (turn > fallback) fallback = turn
    }
    return fallback
  }

  /** 本次 handoff_note 调用在会话日志里的 seq（tool/call 已先落库），用作分类库条目的来源指针。 */
  function currentSeqOf(session, callId) {
    try {
      const events = eventsOf(session)
      if (!Array.isArray(events)) return null
      let last = null
      for (const event of events) {
        if (!event) continue
        if (typeof event.seq === 'number') last = event.seq
        const data = event.data
        if (event.type === 'tool/call' && data && data.name === TOOL_NAME && callId && String(data.callId) === String(callId)) {
          return event.seq
        }
      }
      return last
    } catch {
      return null
    }
  }

  /**
   * 把一张便签的「已做改动」「死路」沉淀进分类库（跨会话继承用）。
   * - 只记不含疑似凭据的条目（库文件同样会长期留在本机）；
   * - 后台 preset（librarySkipPresets）不采集；
   * - 失败不影响便签写入本身（旁路）。
   */
  function recordLibrary(session, note, seq) {
    if (!libraryStore || !note || librarySkipped(session)) return null
    try {
      const changes = (Array.isArray(note.changes) ? note.changes : []).filter((change) => change && change.what && scanSensitive(change.what).count === 0)
      const deadEnds = (Array.isArray(note.deadEnds) ? note.deadEnds : []).filter((line) => typeof line === 'string' && line.trim() && scanSensitive(line).count === 0)
      const header = session && session.header && typeof session.header === 'object' ? session.header : null
      // 任务卡需要整张便签的关键字段（标题取 taskGoal、来源带 noteId、结束看 goalDone、文件位置含指针/约束）。
      const readPointers = (Array.isArray(note.readPointers) ? note.readPointers : []).filter((line) => typeof line === 'string')
      const constraints = (Array.isArray(note.constraints) ? note.constraints : []).filter((line) => typeof line === 'string')
      return libraryStore.record({
        taskGoal: note.taskGoal || '',
        noteId: note.noteId || '',
        goalDone: note.goalDone === true,
        changes,
        deadEnds,
        readPointers,
        constraints,
      }, {
        project: libraryProjectOf(session),
        projectPath: header && typeof header.cwd === 'string' ? header.cwd : '',
        sessionId: sessionIdOf(session),
        seq: seq ?? null,
        noteId: note.noteId || '',
      })
    } catch (error) {
      log.debug('分类库采集失败：', error?.message || error)
      return null
    }
  }

  /** 系统提示里的分类库摘要（本项目、排除当前会话、按最近优先、按字数预算自动裁剪）。 */
  function renderLibrarySection(agent) {
    try {
      if (!libraryStore || !(config.libraryDigestChars > 0)) return ''
      const session = sessionOf(agent)
      if (!session || librarySkipped(session)) return ''
      const project = libraryProjectOf(session)
      if (!project) return ''
      // 只在还没有自己的便签时注入：新任务起步继承往期；本会话写过便签后由当前便签接管，
      // 不再每次请求重复带分类库摘要（要查仍可 handoff_library）。config 可关掉这个限制。
      if (config.libraryDigestOnlyWithoutNote !== false) {
        try {
          if (readState(session).note) return ''
        } catch {
          // 读不到便签状态就照常注入。
        }
      }
      return libraryStore.digest({
        project,
        maxChars: config.libraryDigestChars,
        excludeSession: sessionIdOf(session),
      })
    } catch (error) {
      log.debug('渲染分类库摘要失败：', error?.message || error)
      return ''
    }
  }

  /** 记一次「提醒后确实写了便签」：同轮或相邻一轮算响应，之后清掉待观察状态。 */
  function noteReminderResponse(session, turn) {
    // 写了便签就是响应：连续未响应计数归零，退避回到基础冷却。
    reminderStreak.delete(session)
    const pending = pendingReminder.get(session)
    if (!pending) return
    if (turn === pending.turn || turn - pending.turn <= 1) telemetry.reminderResponded += 1
    pendingReminder.delete(session)
  }

  /** 记一次写入的质量分（最近 20 次均值）。 */
  function noteQuality(note) {
    const quality = scoreNote(note)
    telemetry.scoreRecent.push(quality.score)
    if (telemetry.scoreRecent.length > 20) telemetry.scoreRecent.shift()
    return quality
  }

  function renderSection(agent) {
    try {
      const session = sessionOf(agent)
      if (!session) return ''
      const at = eventsOf(session)?.length || 0
      const limit = currentLimit(session)
      const state = readState(session)
      if (!state.note) return ''
      sectionStats.renders += 1
      sectionStats.lastEdit = at
      return renderNote(state.note, {
        maxChars: limit.maxChars,
        revision: state.revision,
        updatedSeq: state.updatedSeq,
        archivePointer: archivePointer(sessionIdOf(session), state.updatedSeq),
      })
    } catch (error) {
      log.debug('渲染便签段失败：', error?.message || error)
      return ''
    }
  }

  /**
   * DSH 0.1.0–0.1.6 的 systemPrompt 不支持 `interpolate: false`：渲染时固定按 `{{变量}}` 插值，
   * 文本里出现未知/畸形的 `{{` 会抛错。旧宿主上给渲染结果里的 `{{` 中间插一个零宽空格，
   * 避免便签 / 分类库内容里的 `{{` 被当模板变量；0.1.7 起有 getSectionOrder，原样保留。
   */
  function promptTextFor(systemPrompt, render) {
    try {
      if (systemPrompt && typeof systemPrompt.getSectionOrder === 'function') return render
      return () => String(render() || '').replace(/\{\{/g, '{\u200b{')
    } catch {
      return render
    }
  }

  /** 给一个 agent 挂上 per-agent 的系统提示段（作用域随 agent 销毁）。 */
  function wireAgent(agent) {
    if (!agent || wired.has(agent)) return
    const systemPrompt = agent.ctx && agent.ctx.systemPrompt
    if (!systemPrompt || typeof systemPrompt.section !== 'function') return
    try {
      const disposeNote = systemPrompt.section({
        name: SECTION_NAME,
        order: config.sectionOrder,
        interpolate: false,
        text: promptTextFor(systemPrompt, () => renderSection(agent)),
      })
      // 分类库摘要单独一段（order + 10）：便签不在的新会话也能继承往期的做过的 / 失败总结。
      const disposeLibrary = libraryStore && config.libraryDigestChars > 0
        ? systemPrompt.section({
          name: 'handoff-library',
          order: config.sectionOrder + 10,
          interpolate: false,
          text: promptTextFor(systemPrompt, () => renderLibrarySection(agent)),
        })
        : null
      wired.add(agent)
      for (const dispose of [disposeNote, disposeLibrary]) {
        if (typeof dispose !== 'function') continue
        disposers.add(dispose)
        // 段本身挂在 agent 的作用域里，agent 销毁时自动移除；这里只是插件卸载时兜底。
        const forget = () => disposers.delete(dispose)
        if (typeof agent.ctx.effect === 'function') {
          try {
            agent.ctx.effect(() => forget)
          } catch {
            // agent 已经结束作用域，交给插件卸载时的兜底清理。
          }
        }
      }
    } catch (error) {
      log.warn('挂便签提示段失败：', error?.message || error)
    }
  }

  // --- 1. 工具 -------------------------------------------------------------
  try {
    const disposeTool = ctx.tools.register({
      name: TOOL_NAME,
      description: TOOL_DESCRIPTION,
      parameters: TOOL_PARAMETERS,
      output: { schema: { type: 'string' }, render: text },
      timeoutMs: 15_000,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const wasWired = Boolean(exec && exec.agent && wired.has(exec.agent))
        // 写便签的这一刻就把提示段挂上：同一轮后续请求就能带着便签，不必等到下一轮第一步。
        if (exec && exec.agent) wireAgent(exec.agent)
        const wiredNow = Boolean(exec && exec.agent && wired.has(exec.agent))
        const mountText = wasWired
          ? '本 agent'
          : wiredNow
            ? '本 agent（本次调用时补挂）'
            : '未挂上（该 agent 没有 systemPrompt 服务，便签改走快照消息兜底）'
        const session = sessionOf(exec && exec.agent) || (exec && exec.session)
        const action = String((args && args.action) || 'write')
        if (!session) return '没有可用会话，便签无法保存（这个调用不在 agent 会话里）。'
        const sessionId = sessionIdOf(session)
        const limit = currentLimit(session)
        if (action === 'status') {
          const state = readState(session)
          const body = describeNote(state, sessionId)
          const ratio = readPressureRatio(ctx, session)
          const activity = foldActivity(eventsOf(session), { maxTurns: config.activityTurns })
          const meter =
            `上下文占用：${ratio === null ? '未知' : `${(ratio * 100).toFixed(0)}%`}`
            + `（提醒阈值 ${(config.pressureThreshold * 100).toFixed(0)}%，策略 ${config.strategy}）；`
            + `提示段已随请求装配 ${sectionStats.renders} 次，挂载于 ${mountText}。`
          const capLine = `便签上限：${limit.label}（当前 ${limit.maxChars} 字）。`
          const unanswered = reminderStreak.get(session) || 0
          const cooldownLine = unanswered > 0
            ? `连续未写：${unanswered} 次（下一次提醒间隔 ${reminderCooldown(config, unanswered, false)} 轮；水位到点仍会立刻提醒）。`
            : '连续未写：0 次。'
          const activityLine = describeActivity(activity)
          const telemetryLine = describeTelemetry(telemetry)
          const sessionLine = describeSessionTelemetry(sessionTelemetry.get(session))
          const libraryLine = libraryStore
            ? (() => {
              try {
                return `分类库：${libraryStatsLine(libraryStore.stats())}（库文件 ${libraryStore.filePath}；本项目摘要自动注入，排除本会话自己的条目）`
              } catch {
                return '分类库：读取失败（库文件可能损坏）'
              }
            })()
            : '分类库：未启用（libraryEnabled=false）'
          if (!state.note) {
            return `${body}\n\n${meter}\n${capLine}\n${cooldownLine}\n${sessionLine}\n${libraryLine}\n${telemetryLine}\n\n${activityLine}\n\n要开始记录就用 ${TOOL_NAME}（action: "write"）写一张；字段见工具描述。`
          }
          return `${body}\n\n${meter}\n${capLine}\n${cooldownLine}\n${sessionLine}\n${libraryLine}\n${telemetryLine}\n\n${activityLine}\n\n这张便签会在每次请求的系统提示里出现（归档指针指向本会话日志，压缩也能回捞）。`
            + `\n要换会话继续：action: "export" 拿便签 JSON，新会话 action: "import" 导进去；`
            + '默认写入即并集，要清空旧条目才加 mode:"replace"。'
        }
        if (action === 'clear') {
          // 这次调用的 tool/call 已经先写进日志了，读状态时要忽略它，否则会先把自己清掉。
          const state = readState(session, exec && exec.callId)
          if (!state.note) return '当前没有便签，不用清空。'
          telemetry.clears += 1
          sessionT(session).clears += 1
          goalPending.delete(session)
          reminderStreak.delete(session)
          // 任务收尾：把任务卡标记为「已结束」，保留标题 / 做过的数 / 失败数 / 涉及文件 / 来源。
          let closedTask = null
          if (libraryStore && !librarySkipped(session)) {
            try {
              const header = session && session.header && typeof session.header === 'object' ? session.header : null
              closedTask = libraryStore.closeTask(state.note, {
                project: libraryProjectOf(session),
                projectPath: header && typeof header.cwd === 'string' ? header.cwd : '',
                sessionId: sessionIdOf(session),
                seq: currentSeqOf(session, exec && exec.callId),
                noteId: state.note.noteId || '',
              })
            } catch (error) {
              log.debug('分类库关任务卡失败：', error?.message || error)
            }
          }
          return `已清空便签（清空前是 r${state.revision}）。之后不再注入便签段；归档指针指向本会话日志。`
            + (closedTask
              ? `\n任务卡已记为「已结束」：${closedTask.title}（做过的 ${closedTask.done} / 失败 ${closedTask.fail}；文件 ${(closedTask.files || []).length} 个；id ${closedTask.id}），以后任务前按标题能查到。`
              : '')
        }
        if (action === 'export') {
          const state = readState(session)
          const payload = exportNote(state.note)
          if (!payload) return '当前还没有便签，没有可导出的内容。先写一张再导出。'
          const scan = scanSensitive(payload)
          const redacted = scan.count > 0 ? redactSensitiveNote(payload) : null
          const exported = redacted ? redacted.note : payload
          return [
            ...(scan.count > 0
              ? [
                sensitiveWarning(scan),
                '导出时已把疑似敏感片段换成占位符（原文仍在会话日志里；不要把凭据复制到别的会话或聊天里）。',
              ]
              : []),
            '把下面这段 JSON 原样带到另一个会话，在那边调用 '
              + `${TOOL_NAME}（action: "import"，note 填这段 JSON），便签就继承过去了：`,
            JSON.stringify(exported, null, 2),
          ].join('\n\n')
        }
        if (action === 'import') {
          const parsed = parseImportedNote(args)
          if (!parsed.source) throw new Error(`未导入：${parsed.problems.join('；')}`)
          const { note, problems, warnings, chars, completeness } = validateWrite(parsed.source, config, limit)
          if (!note) {
            telemetry.rejected += 1
            sessionT(session).rejected += 1
            throw new Error(`未导入（当前上限 ${limit.label}），先修好这份便签再试：\n- ${problems.join('\n- ')}`)
          }
          telemetry.imports += 1
          sessionT(session).imports += 1
          const quality = noteQuality(note)
          const libResult = recordLibrary(session, note, currentSeqOf(session, exec && exec.callId))
          return [
            `便签已从其他会话导入（${chars} 字，上限 ${limit.label}）。`,
            `- 目标：${note.taskGoal}`,
            `- 下一步：${note.immediateNextStep}`,
            completenessLine(completeness),
            qualityLine(quality),
            ...warnings.filter((line) => line !== completenessLine(completeness)),
            ...(libResult && libResult.added > 0 ? [`分类库：新增 ${libResult.added} 条（跨会话可用；handoff_library 可查）。`] : []),
            '从现在起它就是这个会话的交接便签，每次请求随系统提示出现；从「下一步」接着做，'
              + '不用重新查「已确认事实」，也不要再试「死路」。',
          ].filter(Boolean).join('\n')
        }
        if (action === 'debug') {
          const events = eventsOf(session)
          const types = new Map()
          const calls = []
          for (const event of events || []) {
            const key = String((event && event.type) || '?')
            types.set(key, (types.get(key) || 0) + 1)
            const data = event && event.data
            if (event.type === 'tool/call' && data && data.name === TOOL_NAME) {
              calls.push({ seq: event.seq, callId: data.callId, argsType: typeof data.arguments, head: String(data.arguments ?? '').slice(0, 120) })
            }
          }
          const state = readState(session)
          return [
            `实例 ${instanceId}`,
            `事件快照可读：${Array.isArray(events)}，事件数 ${events ? events.length : 'n/a'}`,
            `事件类型计数：${JSON.stringify([...types.entries()])}`,
            `本工具 tool/call：${JSON.stringify(calls)}`,
            `折叠结果：${JSON.stringify({ note: Boolean(state.note), revision: state.revision, updatedTurn: state.updatedTurn, imported: state.imported })}`,
            `容量上限：${limit.label}（${limit.maxChars} 字）｜策略：${config.strategy}`,
            `遥测：${JSON.stringify(telemetry)}`,
            `本会话遥测：${JSON.stringify(sessionTelemetry.get(session) || null)}`,
          ].join('\n')
        }
        if (action !== 'write') {
          return `未知 action：${action}。可用：write / status / clear / export / import / debug。`
        }
        // 上一版（忽略正在执行的这次调用，否则会读到即将写入的自己）。
        const previous = readState(session, exec && exec.callId)
        const { note, problems, warnings, chars, completeness, mode, archived, archiveTotal } = validateWrite(args, config, limit, { previous: previous.note })
        if (!note) {
          telemetry.rejected += 1
          sessionT(session).rejected += 1
          // 拒绝通道走 isError：折叠层只看「成功落库的调用」，所以「未保存」与折叠结果一致。
          throw new Error(
            `未保存（当前上限 ${limit.label}），先补齐再写：\n- ${problems.join('\n- ')}\n（先改好参数，再调用一次 ${TOOL_NAME}。）`,
          )
        }
        telemetry.writes += 1
        sessionT(session).writes += 1
        if (archiveTotal > 0) telemetry.archived += archiveTotal
        telemetry.noteCharsRecent.push(chars)
        if (telemetry.noteCharsRecent.length > 20) telemetry.noteCharsRecent.shift()
        const quality = noteQuality(note)
        const libResult = recordLibrary(session, note, currentSeqOf(session, exec && exec.callId))
        noteReminderResponse(session, currentTurnOf(session, exec && exec.callId))
        // 标记完成 → 重新进入「待念一次」状态；clear 时会被清掉。
        if (note.goalDone) goalPending.add(session)
        const merged = mode !== 'replace' && Boolean(previous.note)
        const warning = mode === 'replace' ? shrinkWarning(previous.note, note) : ''
        // 自动归档丢掉的旧条目仍在日志里：给出它们最后的落位置（上一版的写入点）。
        const archiveHint = archived && archiveTotal > 0
          ? `旧条目已自动归档，可从 ${archivePointer(sessionId, previous.updatedSeq)} 的回捞（会话日志里仍有全文）；当前便签 ${chars} 字，未超上限。`
          : ''
        const goalHint = note.goalDone
          ? '已标记任务完成（goal_done: true）：如果是收尾，建议 action:"clear" 清掉便签；'
            + '如果只是阶段完成，下一阶段开始时写一张新的阶段便签。'
          : ''
        const libHint = libResult && libResult.added > 0
          ? `分类库：新增 ${libResult.added} 条（跨会话可用；handoff_library 可查）。`
          : ''
        // tool/call 已经写进会话日志，插件下一次折叠就能看到；这里回答的是「合并之后实际生效的便签」。
        return [
          `便签已写入（${chars} 字，上限 ${limit.label}）${merged ? ' · 已与上一版并集（约束/事实/死路/指针）' : ''}。`,
          `- 目标：${note.taskGoal}`,
          `- 下一步：${note.immediateNextStep}`,
          `- 并集后共 ${note.facts.length} 条事实 · ${note.deadEnds.length} 条死路 · ${note.changes.length} 条改动`
            + ` · ${note.nextPlan.length} 条计划 · ${note.readPointers.length} 条指针`,
          completenessLine(completeness),
          qualityLine(quality),
          ...warnings.filter((line) => line !== completenessLine(completeness)),
          archiveHint,
          warning,
          libHint,
          goalHint,
          '这张便签以后每次请求都会随系统提示出现；上下文被压缩或换窗后，从「下一步」接着做，'
            + '不用重新查「已确认事实」，也不要再试「死路」。',
        ].filter(Boolean).join('\n')
      },
    })
    if (typeof disposeTool === 'function') disposers.add(disposeTool)
    log.info('便签纸工具已注册：', TOOL_NAME)
  } catch (error) {
    log.warn('注册便签工具失败：', error?.message || error)
  }

  // --- 1b. handoff_library：查分类库（跨会话继承：做过的 / 失败总结）------------
  if (libraryStore) {
    try {
      const disposeLib = ctx.tools.register({
        name: 'handoff_library',
        description: [
          '「分类库」：跨会话沉淀的「任务归类卡（小便签标题）」与「做过的 / 失败总结」——任务结束（clear）后单独归类，',
          '每次任务前（本会话还没写便签时）系统提示会自动带本项目往期任务的小便签标题索引（标题 / 做过的数 / 失败数 / 涉及文件）。',
          '先扫标题找相关任务，再按需用这里查细节：action:"tasks"（往期任务标题列表，可按 project / query 过滤）；',
          'action:"task"（按 id 或 query 看一张任务卡：做过的 / 失败总结 / 文件位置 / 来源）；',
          'action:"search"（query 关键词；可选 kind=done|fail、project、limit）；action:"list"（最近条目）；action:"stats"（统计、库文件位置）。只读，不改库。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['tasks', 'task', 'search', 'list', 'stats'], description: 'tasks 列往期任务标题；task 看某张任务卡详情；search 按关键词查条目；list 列最近条目；stats 看统计。' },
            id: { type: 'string', description: 'task 可选：任务卡 id（可只给前缀）。' },
            query: { type: 'string', description: 'search 必填关键词；task 可用标题关键词定位；tasks 可过滤标题；中文可部分匹配。' },
            kind: { type: 'string', enum: ['done', 'fail'], description: '可选：done=做过的，fail=失败总结。' },
            project: { type: 'string', description: '可选：按项目（会话工作目录名）过滤，如 default-workspace；tasks 不填默认当前会话项目。' },
            limit: { type: 'integer', description: '可选：返回条数，默认 8，最多 30。' },
          },
          required: ['action'],
        },
        output: { schema: { type: 'string' }, render: text },
        timeoutMs: 15_000,
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          try {
            const action = String((args && args.action) || 'list')
            const kind = args && (args.kind === 'done' || args.kind === 'fail') ? args.kind : undefined
            const project = args && typeof args.project === 'string' && args.project.trim() ? args.project.trim() : undefined
            const limit = Math.max(1, Math.min(30, Math.round(Number(args && args.limit) || 8)))
            const queryText = String((args && args.query) || '').trim()
            const idText = String((args && args.id) || '').trim()
            const currentSession = sessionOf(exec && exec.agent) || (exec && exec.session)
            const currentProject = currentSession ? libraryProjectOf(currentSession) : ''
            if (action === 'tasks') {
              const scopedProject = project || currentProject || undefined
              const tasks = libraryStore.tasks({
                project: scopedProject,
                query: queryText,
                limit: Math.max(1, Math.min(50, Math.round(Number(args && args.limit) || 12))),
              })
              if (tasks.length === 0) {
                return `没有匹配的往期任务卡${scopedProject ? `（项目 ${scopedProject}）` : ''}${queryText ? `（关键词「${queryText}」）` : ''}。`
              }
              return [
                `分类库任务卡（小便签标题）${scopedProject ? ` · 项目 ${scopedProject}` : ''}：${tasks.length} 个（按最近更新）`,
                ...tasks.map(formatTaskLine),
                '提示：用 handoff_library action:"task" id:"<任务 id>" 看该任务的做过的 / 失败总结 / 文件位置与来源。',
              ].join('\n')
            }
            if (action === 'task') {
              if (!idText && !queryText) return 'task 需要 id 或 query（任务标题关键词）。'
              const detail = libraryStore.taskDetail({
                id: idText,
                query: queryText,
                project: project || currentProject || '',
                limit: Math.max(1, Math.min(20, Math.round(Number(args && args.limit) || 8))),
              })
              if (!detail) {
                return `没找到任务卡${idText ? `（id ${idText}）` : ''}${queryText ? `（关键词「${queryText}」）` : ''}。可以先用 tasks 列往期任务标题。`
              }
              const { task, entries } = detail
              const files = (task.files || []).length ? task.files.join('、') : '（未记录到文件路径）'
              return [
                `任务卡：${task.title}`,
                `- 状态：${TASK_STATUS_LABEL[task.status] || task.status}；项目：${task.project || '—'}；id：${task.id}${task.noteId ? `；noteId：${task.noteId}` : ''}`,
                `- 来源：dsh-session:${task.sessionId || '?'}#seq=${task.lastSeq ?? '?'}；更新于 ${task.updatedAt ? new Date(task.updatedAt).toISOString() : '—'}`,
                `- 涉及文件（${(task.files || []).length}）：${files}`,
                `- 做过的（${task.done} 条；显示最近 ${entries.done.length} 条）：`,
                ...entries.done.map((entry) => `  · [${entry.status === 'verified' ? '已验' : entry.status === 'failed' ? '失败' : '未验'}] ${entry.text}`),
                `- 失败总结（${task.fail} 条；显示最近 ${entries.fail.length} 条）：`,
                ...entries.fail.map((entry) => `  · ${entry.text}`),
                '要更多细节可用 search 关键词或 list 查；要回捞原文按来源指针。',
              ].join('\n')
            }
            if (action === 'stats') {
              const stats = libraryStore.stats()
              const projectLines = Object.entries(stats.projects || {})
                .sort((a, b) => b[1].total - a[1].total)
                .map(([name, counts]) => `  · ${name}：做过的 ${counts.done} 条 · 失败总结 ${counts.fail} 条`)
                .join('\n')
              return [
                '分类库（跨会话：做过的 / 失败总结）',
                `合计：${libraryStatsLine(stats)}`,
                projectLines ? `按项目：\n${projectLines}` : '按项目：（空）',
                `库文件：${libraryStore.filePath}（${stats.updatedAt ? `更新于 ${new Date(stats.updatedAt).toISOString()}` : '尚未写入'}）`,
                '说明：写便签（handoff_note write / import）时自动把「已做改动」「死路」沉淀进库并更新任务卡；任务结束（clear）把任务卡记为已结束。新会话（还没写自己便签时）系统提示自动带本项目往期任务的小便签标题索引（排除当前会话）。本工具只读。',
              ].join('\n')
            }
            if (action === 'search') {
              const query = String((args && args.query) || '').trim()
              if (!query) return 'search 需要 query 参数（关键词）。'
              const results = libraryStore.search({ query, kind, project, limit })
              if (results.length === 0) {
                return `分类库里没有匹配「${query}」的条目${kind ? `（${KIND_LABEL[kind]}）` : ''}${project ? `（项目 ${project}）` : ''}。换关键词试试，或用 list 看最近条目。`
              }
              return [
                `分类库搜索「${query}」${kind ? `（${KIND_LABEL[kind]}）` : ''}${project ? `（项目 ${project}）` : ''}：命中 ${results.length} 条（按相关度）`,
                ...results.map((entry) => formatEntry(entry)),
              ].join('\n')
            }
            if (action === 'list') {
              const results = libraryStore.list({ kind, project, limit })
              if (results.length === 0) return '分类库还没有条目。写便签（handoff_note write）后会自动沉淀「已做改动」与「死路」。'
              return [
                `分类库最近 ${results.length} 条${kind ? `（${KIND_LABEL[kind]}）` : ''}${project ? `（项目 ${project}）` : ''}：`,
                ...results.map((entry) => formatEntry(entry)),
              ].join('\n')
            }
            return `未知 action：${action}。可用：search / list / stats。`
          } catch (error) {
            return `查分类库失败：${error && error.message ? error.message : error}`
          }
        },
      })
      if (typeof disposeLib === 'function') disposers.add(disposeLib)
      log.info('分类库工具已注册：handoff_library（库文件 ' + libraryFile + '）')
    } catch (error) {
      log.warn('注册分类库工具失败：', error?.message || error)
    }
  }

  // --- 2. /handoff 命令 ----------------------------------------------------
  if (ctx.commands && typeof ctx.commands.register === 'function') {
    try {
      const disposeCommand = ctx.commands.register({
        name: 'handoff',
        description: '看这张任务的交接便签（便签纸插件）。清空请让助手调用 handoff_note（action: clear）。',
        handler: (invocation) => {
          try {
            const session = sessionOf(invocation && invocation.agent)
            if (!session) return { kind: 'error', text: '这个命令没有可用的会话。' }
            const state = readState(session)
            if (!state.note) {
              return {
                kind: 'success',
                text: '还没有交接便签。长任务里让助手调用 handoff_note 写一张，之后它每次请求都会随系统提示出现。',
              }
            }
            return {
              kind: 'success',
              text: `${describeNote(state, sessionIdOf(session))}\n\n完整便签段（会随系统提示注入）见插件 docs/DETAIL.md 的字段说明。`,
            }
          } catch (error) {
            return { kind: 'error', text: `读便签失败：${error?.message || error}` }
          }
        },
      })
      if (typeof disposeCommand === 'function') disposers.add(disposeCommand)
    } catch (error) {
      log.warn('注册 /handoff 命令失败：', error?.message || error)
    }
  }

  // --- 3. 新 agent 挂提示段；pre-step 里兜底 + 水位/每步提醒 -----------------
  try {
    ctx.on('agent/created', (payload) => {
      try {
        wireAgent(payload && payload.agent)
      } catch (error) {
        log.debug('agent/created 处理失败：', error?.message || error)
      }
    })
  } catch (error) {
    log.warn('监听 agent/created 失败：', error?.message || error)
  }

  try {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        if (!decision || decision.kind === 'reject') return decision
        const agent = payload && payload.agent
        const signal = payload && payload.signal
        if (!agent || (signal && signal.aborted)) return decision
        // 当前 agent 可能早于插件加载（比如插件热更新），这里补挂一次。
        wireAgent(agent)
        const session = sessionOf(agent)
        if (!session) return decision
        const sessionId = sessionIdOf(session)
        const state = readState(session)
        const limit = currentLimit(session)
        const step = Number(payload.step) || 0
        const turn = Number(payload.turn) || 0
        const messages = Array.isArray(decision.messages) ? decision.messages : []
        const injectSnapshot = (body) => {
          const message = Object.freeze({
            id: (globalThis.crypto && globalThis.crypto.randomUUID && globalThis.crypto.randomUUID()) || randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: body }],
            source: { kind: SOURCE_KIND, form: 'snapshot', sections: [{ name: SOURCE_KIND, text: body }] },
          })
          return { ...decision, messages: [...messages, message] }
        }

        // 兜底：没挂上 per-agent 提示段时，把便签当快照消息放进这一轮（只在第一步，避免重复）。
        if (state.note && step <= 1 && !wired.has(agent)) {
          const body = renderNote(state.note, {
            maxChars: limit.maxChars,
            revision: state.revision,
            updatedSeq: state.updatedSeq,
            archivePointer: archivePointer(sessionId, state.updatedSeq),
          })
          return injectSnapshot(body)
        }

        // 后台/自动房间（如鱼缸房间 preset）默认不发提醒：它们轮次多、上下文小，
        // 旧版每个 turn 都催一次，实测 728 个房间收到 812 次纯噪音提醒。
        const header = session && session.header && typeof session.header === 'object' ? session.header : null
        const preset = header && typeof header.agentPreset === 'string' ? header.agentPreset : ''
        if (preset && config.remindSkipPresets.includes(preset)) return decision

        const ratio = readPressureRatio(ctx, session)
        const strategy = config.strategy
        // EoCC 需要水位；SAC 不看水位（每完成一步就提醒），所以水位不可用时也能走。
        if (ratio === null && strategy !== 'sac') return decision
        // 提醒节奏：
        // - 跨轮：轮次冷却（同一 turn 不重复念）；连续未响应就按退避拉长（见 reminderCooldown）；
        // - 同一轮的长工具链：至少隔 REMIND_STEP_COOLDOWN 个 step 才再提醒，且一轮最多 REMIND_PER_TURN_MAX 次。
        const unanswered = reminderStreak.get(session) || 0
        const pressureNow = ratio !== null && ratio >= config.pressureThreshold
        const goalNow = strategy !== 'sac'
          && Boolean(state.note && state.note.goalDone)
          && goalPending.has(session)
        const cooldown = reminderCooldown(config, unanswered, pressureNow || goalNow)
        const previous = lastRemind.get(session)
        if (previous !== undefined) {
          if (previous.turn === turn) {
            if (previous.count >= REMIND_PER_TURN_MAX) return decision
            if (step - previous.step < REMIND_STEP_COOLDOWN) return decision
          } else if (turn - previous.turn < cooldown) {
            return decision
          }
        }
        const activity = foldActivity(eventsOf(session), { maxTurns: config.activityTurns })
        const activityText = renderActivity(activity, { maxChars: config.activityMaxChars })
        let body = null
        let kind = null
        if (strategy === 'sac') {
          // 每完成一次工具动作（step ≥ 2 说明这一轮已经跑过至少一次工具往返）就提醒一次。
          if (step < 2) return decision
          body = sacReminderFor({ state, turn, activityText })
          kind = 'sac'
        } else {
          // 「这次要不要念收尾提醒」= 便签带 goal_done 且还没念过；不是「便签里 goalDone 为真」，
          // 否则每轮都会念，还会遮蔽水位/滚动提醒（V2）。
          body = reminderFor({ state, ratio, config, turn, goalCompleted: goalNow, activityText, unanswered })
          kind = reminderKind({ state, ratio, config, turn, goalCompleted: goalNow })
        }
        if (!body) return decision
        // 收尾提醒只念一次。
        if (kind === 'goal') goalPending.delete(session)
        lastRemind.set(session, { turn, step, count: previous && previous.turn === turn ? previous.count + 1 : 1 })
        pendingReminder.set(session, { turn, step })
        reminderStreak.set(session, unanswered + 1)
        if (kind && telemetry.reminders[kind] !== undefined) telemetry.reminders[kind] += 1
        if (kind) {
          const st = sessionT(session)
          st.reminders += 1
          st.kinds[kind] = (st.kinds[kind] || 0) + 1
        }
        log.debug(`放入便签提醒（${kind}，策略 ${strategy}，连续未响应 ${unanswered} 次，会话 ${sessionId}）。`)
        return injectSnapshot(body)
      } catch (error) {
        log.debug('便签提醒处理失败（这一轮不提醒）：', error?.message || error)
        return decision
      }
    })
  } catch (error) {
    log.warn('监听 agent/pre-step 失败：', error?.message || error)
  }

  // --- 4. 插件卸载时兜底释放 ----------------------------------------------
  try {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // 单个清理失败不影响其余资源。
        }
      }
      disposers.clear()
    })
  } catch (error) {
    log.debug('注册清理失败：', error?.message || error)
  }
}

/** status 里的一行遥测摘要（内存计数，进程重启归零；不写盘、不 append 事件）。 */
export function describeTelemetry(telemetry) {
  const reminders = telemetry.reminders || {}
  const total = Object.values(reminders).reduce((sum, n) => sum + n, 0)
  const kinds = Object.entries(reminders)
    .filter(([, n]) => n > 0)
    .map(([kind, n]) => `${kind}×${n}`)
    .join('、')
  const chars = telemetry.noteCharsRecent || []
  const avg = chars.length ? Math.round(chars.reduce((sum, n) => sum + n, 0) / chars.length) : 0
  const responded = Number(telemetry.reminderResponded) || 0
  const rate = total > 0 ? `${Math.round((responded / total) * 100)}%` : '—'
  const scores = telemetry.scoreRecent || []
  const scoreAvg = scores.length ? (scores.reduce((sum, n) => sum + n, 0) / scores.length).toFixed(1) : '—'
  return `本次进程：写 ${telemetry.writes} 次 · 导入 ${telemetry.imports} 次 · 清空 ${telemetry.clears} 次`
    + ` · 拒绝 ${telemetry.rejected} 次 · 自动归档旧条目 ${telemetry.archived || 0} 条 · 提醒 ${total} 次${kinds ? `（${kinds}）` : ''}`
    + ` · 提醒响应：${total} 次提醒 / ${responded} 次随后写入（${rate}）；质量均值 ${scoreAvg}/5`
    + ` · 近期便签均值 ${avg} 字。`
}

/** status 里的「本会话」遥测行：区分当前会话与整个进程（WeakMap 里没有就是全 0）。 */
export function describeSessionTelemetry(t) {
  const counts = t || { writes: 0, imports: 0, clears: 0, rejected: 0, reminders: 0, kinds: {} }
  const kinds = Object.entries(counts.kinds || {})
    .filter(([, n]) => n > 0)
    .map(([kind, n]) => `${kind}×${n}`)
    .join('、')
  return `本会话（本次进程，重启归零）：写 ${counts.writes} 次 · 导入 ${counts.imports} 次 · 清空 ${counts.clears} 次`
    + ` · 拒绝 ${counts.rejected} 次 · 提醒 ${counts.reminders} 次${kinds ? `（${kinds}）` : ''}。`
}

/** 读上下文占用：返回 { ratio, window }；服务缺失或数据不完整时返回 null。 */
function readPressure(ctx, session) {
  try {
    const found = readPressureFromMeter(ctx.tokenMeter, session)
    return found ? { ratio: found.ratio, window: found.window } : null
  } catch {
    return null
  }
}

/** 读上下文占用比例；服务缺失或数据不完整时返回 null。 */
function readPressureRatio(ctx, session) {
  const pressure = readPressure(ctx, session)
  return pressure ? pressure.ratio : null
}
