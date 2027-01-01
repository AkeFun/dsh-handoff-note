// 换窗（压缩）实现：把宿主自带摘要式压缩换成设计文档 §6 的「写便签 → 归档 → 清空 → 只装
// 原始任务 + 当前便签 + 上一轮最后回复 + 归档指针」这一套。
//
// 做法是继承宿主已有的压缩引擎，只覆写 `summarize()` 这一个钩子（宿主文档写明它是唯一的
// subclass hook）：触发策略、保留尾部、区间选择、事务提交、溢出恢复全部沿用宿主实现，
// 我们只把「摘要内容」换成重建清单。不调模型，所以换窗零成本、结果确定、可重放。
//
// 为什么不用 `import ... from '@deepseek-ai/dsh-compaction-basic'`：
// 随 dsh 安装的包不在 profile 的 node_modules 里（实测 ERR_MODULE_NOT_FOUND），
// 但它们在 app.asar 里，可以通过 file URL 动态 import 到。这里按几种安装布局找，
// 找不到就抛错让这一行不激活（绝不静默降级成「没有压缩」）。
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { archivePointer, eventsOf, foldNote, readPressureFromMeter } from './lib/handoff.js'
import {
  assembleRebuild,
  decideNoteGate,
  firstUserText,
  lastAssistantText,
  DEFAULT_REQUIRE_NOTE_MAX_SKIPS,
} from './lib/window.js'

const ENGINE_PACKAGE = ['@deepseek-ai', 'dsh-compaction-basic', 'lib', 'index.js']
const ENGINE_LAYOUTS = [
  ['app.asar', 'dsh', 'node_modules'],
  ['app', 'dsh', 'node_modules'],
  ['app.asar', 'node_modules'],
  ['app', 'node_modules'],
  ['dsh', 'node_modules'],
]

/** 宿主 DSH 版本（只用于 status 自检展示；读不到就留空，不影响加载）。 */
function probeDshVersion(resources) {
  if (!resources) return ''
  for (const layout of ENGINE_LAYOUTS) {
    try {
      const pkg = JSON.parse(readFileSync(join(resources, ...layout, '@deepseek-ai', 'dsh', 'package.json'), 'utf8'))
      if (pkg && typeof pkg.version === 'string') return pkg.version
    } catch {
      // 换下一个布局。
    }
  }
  return ''
}

/** 从已加载引擎文件往上找 package.json，读出它所在包的版本（CLI 安装时没有 resourcesPath 也能拿到）。 */
function packageVersionOf(file) {
  let dir = dirname(file)
  for (let depth = 0; depth < 6; depth += 1) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (pkg && typeof pkg.version === 'string' && pkg.name) return pkg.version
    } catch {
      // 继续往上找。
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return ''
}

/** 宿主压缩引擎是否支持 `retainTail` 配置键（DSH 0.4.0-alpha.1 起才有；旧版传了会被 validateKeys 拒绝）。 */
function hostSupportsRetainTail(file, version) {
  try {
    if (file && existsSync(file) && /\bretainTail\b/.test(readFileSync(file, 'utf8'))) return true
  } catch {
    // 读不到源码就看版本。
  }
  return typeof version === 'string' && /^0\.4\./.test(version)
}

async function loadBasicEngine() {
  const tried = []
  const resources = typeof process.resourcesPath === 'string' ? process.resourcesPath : ''
  const candidates = []
  if (resources) {
    for (const layout of ENGINE_LAYOUTS) candidates.push(join(resources, ...layout, ...ENGINE_PACKAGE))
    // 让 Node 从宿主 dsh 包的位置按包名解析一次（打包布局变了也能找到）。
    try {
      const req = createRequire(join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
      candidates.push(req.resolve('@deepseek-ai/dsh-compaction-basic'))
    } catch {
      // 解析不到就继续用固定布局试。
    }
  }
  // CLI / npm 安装（含 DSH 0.1.0–0.3.x）：宿主依赖装在 dsh 安装目录的 node_modules 里，
  // 不在 profile 的 node_modules 下；从 dsh 入口脚本（process.argv[1]）和当前目录解析一次。
  const anchors = []
  try {
    if (typeof process.argv[1] === 'string' && process.argv[1]) {
      anchors.push(process.argv[1])
      // pnpm 安装的 CLI：入口是软链/硬链，真实路径在 .pnpm/<pkg>/node_modules 下，
      // 从那里才解析得到同层的 @deepseek-ai/dsh-compaction-basic（0.1.0–0.3.x 的 CLI 布局）。
      try {
        const real = realpathSync(process.argv[1])
        if (real && real !== process.argv[1]) anchors.push(real)
      } catch {
        // 拿不到真实路径就只用原路径。
      }
    }
    anchors.push(join(process.cwd(), 'package.json'))
  } catch {
    // 拿不到 argv / cwd 就跳过。
  }
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor)
      candidates.push(req.resolve('@deepseek-ai/dsh-compaction-basic'))
    } catch {
      // 解析不到就继续用固定布局试。
    }
  }
  for (const path of [...new Set(candidates)]) {
    if (!existsSync(path)) {
      tried.push(`missing ${path}`)
      continue
    }
    try {
      const module = await import(pathToFileURL(path).href)
      const Engine = module && module.BasicCompactionEngine
      if (typeof Engine !== 'function') throw new Error('模块里没有 BasicCompactionEngine')
      // 换窗依赖的核心接口：缺一个就说明宿主改了实现，宁可这一行不激活也不要半残接管。
      if (
        typeof Engine.prototype.compactIfNeeded !== 'function'
        || typeof Engine.prototype.compactNow !== 'function'
        || typeof Engine.prototype.summarize !== 'function'
      ) {
        throw new Error('BasicCompactionEngine 接口与预期不符（缺 compactIfNeeded / compactNow / summarize）')
      }
      const version = packageVersionOf(path) || probeDshVersion(resources)
      return {
        BasicCompactionEngine: Engine,
        hostPath: path,
        dshVersion: version,
        supportsRetainTail: hostSupportsRetainTail(path, version),
      }
    } catch (error) {
      tried.push(`failed ${path}: ${error && error.message ? error.message : error}`)
    }
  }
  // 解包/开发版或将来包名可解析时。
  try {
    const module = await import('@deepseek-ai/dsh-compaction-basic')
    if (module && typeof module.BasicCompactionEngine === 'function') {
      const version = probeDshVersion(resources)
      return {
        BasicCompactionEngine: module.BasicCompactionEngine,
        hostPath: '(bare)',
        dshVersion: version,
        supportsRetainTail: hostSupportsRetainTail('', version),
      }
    }
    tried.push('bare: 模块里没有 BasicCompactionEngine')
  } catch (error) {
    tried.push(`bare: ${error && error.message ? error.message : error}`)
  }
  throw new Error(`handoff-window: 找不到宿主压缩引擎（dsh-compaction-basic）。尝试过：${tried.join(' | ')}`)
}

const engineHost = await loadBasicEngine()
const { BasicCompactionEngine } = engineHost

/** 本引擎自己的配置键（其余原样交给宿主引擎，宿主会拒绝不认识的键）。 */
const OWN_KEYS = new Set([
  // 换窗引擎自己的键
  'maxChars', 'noteInSystemPrompt', 'requireNote', 'requireNoteMaxSkips',
  // 便签那一半的键（两半合并成同一行插件后共用一份 config；这些不能传给宿主压缩引擎，它会拒绝不认识的键）
  'enabled', 'pressureThreshold', 'maxNoteChars', 'maxNoteRatio', 'strategy', 'allowEmptyFirstFacts',
  'remindAfterTurns', 'remindCooldownTurns', 'remindTurnFloor', 'remindSkipPresets',
  'activityTurns', 'activityMaxChars', 'sectionOrder',
  // 分类库（跨会话：做过的 / 失败总结）
  'libraryEnabled', 'libraryFile', 'libraryDigestChars', 'libraryDigestOnlyWithoutNote', 'libraryMaxEntries', 'librarySkipPresets',
])

const DEFAULT_WINDOW_CONFIG = Object.freeze({
  // 重建段预算（字符）。设计 §5.5 的便签 10% 之外，这段本身也要小。
  maxChars: 2000,
  // 便签是否已由便签插件挂在系统提示段上（是 → 重建段不重复抄一遍）。
  noteInSystemPrompt: true,
  // 闸门（参考 dsh-notes-context 的「没笔记不许压」）：开启后没有便签就推迟压缩，
  // 连续推迟到上限就强制放行——绝不允许「模型不写 → 永不压缩 → 溢出」。
  requireNote: false,
  requireNoteMaxSkips: DEFAULT_REQUIRE_NOTE_MAX_SKIPS,
})

/**
 * 闸门决策（纯函数，可单独测）：这次压缩是放行、推迟，还是推迟到上限后强制放行。
 * 宿主对 summarize 抛错的处理是「记 warn、本轮继续」，所以这里可以安全地用它推迟。
 */
export function gateNote({ requireNote, hasNote, skips, maxSkips, nearLimit }) {
  return decideNoteGate({ requireNote, hasNote, skips, maxSkips, nearLimit })
}

const asNumber = (value, fallback, min, max) => {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.round(parsed)))
}

function splitConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const base = {}
  const own = {}
  for (const [key, value] of Object.entries(source)) {
    if (OWN_KEYS.has(key)) own[key] = value
    // retainTail 是 DSH 0.4 才有的宿主键；旧版引擎会 validateKeys 拒绝未知键，
    // 而旧版本就始终保留尾部，所以这里直接丢掉，其余宿主键照传。
    else if (key === 'retainTail' && !engineHost.supportsRetainTail) continue
    else base[key] = value
  }
  return { base, own }
}

function normalizeWindowConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  return {
    maxChars: asNumber(source.maxChars, DEFAULT_WINDOW_CONFIG.maxChars, 600, 20000),
    noteInSystemPrompt:
      source.noteInSystemPrompt === undefined
        ? DEFAULT_WINDOW_CONFIG.noteInSystemPrompt
        : Boolean(source.noteInSystemPrompt),
    requireNote: source.requireNote === true,
    requireNoteMaxSkips: asNumber(
      source.requireNoteMaxSkips,
      DEFAULT_WINDOW_CONFIG.requireNoteMaxSkips,
      1,
      10,
    ),
  }
}

/** 读上下文占用比例（新旧 tokenMeter 都支持，见 readPressureFromMeter）；服务缺失或数据不全返回 null。 */
function readPressureRatio(ctx, session) {
  try {
    const found = readPressureFromMeter(ctx && ctx.tokenMeter, session)
    return found ? found.ratio : null
  } catch {
    return null
  }
}

/** 从会话里取「换窗时要装回去的那几样」，装配成一段文字。 */
export function buildRebuildText(session, maxChars, noteInSystemPrompt) {
  const events = eventsOf(session) || []
  const state = foldNote(events)
  let messages = []
  try {
    messages = typeof session.deriveMessages === 'function' ? session.deriveMessages() : []
  } catch {
    messages = []
  }
  const sessionId = session && session.id ? String(session.id) : ''
  const seq = session && typeof session.seq === 'number' ? session.seq : undefined
  return assembleRebuild({
    note: state.note,
    firstUserText: firstUserText(messages),
    lastReply: lastAssistantText(messages),
    archivePointer: archivePointer(sessionId, seq),
    sessionId,
    maxChars,
    noteInSystemPrompt,
  })
}

/**
 * 换窗引擎：行为与 compaction-basic 一致，只是「摘要」变成便签式重建清单。
 *
 * 配置里除宿主的 compaction-basic 键（thresholdRatio / retainTail / retainTokens / retainRatio /
 * headroomTokens / maxTokens / minSummaryTokens / modelPolicies / auto 等）之外，
 * 还认 `maxChars` 与 `noteInSystemPrompt` 两个本引擎自己的键。
 */
export class HandoffWindowEngine extends BasicCompactionEngine {
  // 不要把宿主的依赖清单抄死：宿主 0.3.0 给基类加了 sessionProjections，我们抄的那份漏了它，
  // 基类构造函数直接崩、整行插件不激活（表现为 handoff_window 工具消失）。
  // 这里继承宿主清单，只补自己需要的 tools。
  static inject = [...new Set([...(BasicCompactionEngine.inject || []), 'tools'])]

  constructor(ctx, config = {}) {
    const { base, own } = splitConfig(config)
    super(ctx, base)
    this.windowConfig = normalizeWindowConfig(own)
    // 只在内存里，进程重启归零；不写盘。
    this.telemetry = { assemblies: 0, lastChars: 0, lastAt: 0, noteDefers: 0, noteForced: 0 }
    // 闸门按会话计推迟次数（写一张便签后自然归零：下次 summarize 看到 hasNote 就 pass）。
    this.noteSkips = new WeakMap()
    // cordis 的服务是 Proxy（为了依赖追踪），`ctx.get('compaction') === this` 永远为假；
    // 用标记位判断「现在挂着的压缩服务是不是本引擎」。
    this.__handoffWindow = true
    this._registerPreviewTool()
    // 加载即自检：patch 先把宿主 compaction-basic 关了，如果我们没真正拿到 ctx.compaction，
    // 后果是「整个 profile 没有压缩」——必须在日志里喊出来，别让它静默降级。
    if (!this._ownsCompaction()) {
      try {
        this.ctx.logger.warn(
          'handoff-window: ctx.compaction 不是本引擎——可能有第二个压缩实现，或本引擎注册失败；'
          + '请检查 patch 是否关闭了 compaction-basic。',
        )
      } catch {
        // 日志不可用不影响其余能力。
      }
    }
  }

  /** 现在这个上下文里的压缩服务是不是本引擎（服务是 Proxy，按标记位认）。 */
  _ownsCompaction() {
    try {
      if (!this.ctx || typeof this.ctx.get !== 'function') return false
      const active = this.ctx.get('compaction')
      return Boolean(active && active.__handoffWindow === true)
    } catch {
      return false
    }
  }

  /**
   * 便签闸门决策（在自动水位压缩的入口调用，不抛异常）。
   *
   * 0.1.7 及以前是在 summarize() 里抛错来推迟——但宿主把 summarize 抛错计为一次连续失败
   * （compactStepPressure 里的 pressureFailures，默认 maxPressureFailures=3）；推迟 3 次后宿主
   * 就暂停该 agent 的自动压力压缩，插件文档里的「第 4 次强制放行」永远到不了。现在改成在
   * 宿主计失败之前拦截：推迟只是返回 null（本轮不压），不计任何失败；第 maxSkips+1 次照常压缩。
   * @returns {{action: 'pass'|'defer'|'force', skips?: number, max?: number}}
   */
  _noteGateDecision(session) {
    const state = foldNote(eventsOf(session) || [])
    const ratio = readPressureRatio(this.ctx, session)
    // 已接近/超过上下文上限时不再推迟（水位读不到也按接近上限处理），宁可退化压缩也不卡死。
    const nearLimit = ratio === null || ratio >= 0.95
    const decision = gateNote({
      requireNote: true,
      hasNote: Boolean(state.note),
      skips: this.noteSkips.get(session) || 0,
      maxSkips: this.windowConfig.requireNoteMaxSkips,
      nearLimit,
    })
    if (decision.action === 'defer') {
      this.noteSkips.set(session, decision.skips)
      this.telemetry.noteDefers += 1
      try {
        this.ctx.logger.warn(
          `handoff-window: requireNote 已开但会话还没有便签（第 ${decision.skips}/${decision.max} 次跳过自动压缩）；`
          + '先写一张 handoff_note，下次水位检查照常压缩。',
        )
      } catch {
        // 日志不可用不影响决策。
      }
      return decision
    }
    this.noteSkips.delete(session)
    if (decision.action === 'force') {
      this.telemetry.noteForced += 1
      try {
        this.ctx.logger.warn('handoff-window: requireNote 到上限，本次用退化装配压缩（无便签）。')
      } catch {
        // 同上。
      }
    }
    return decision
  }

  /**
   * 自动压缩入口的覆写：只对 `pressure` 触发做便签闸门。
   * - 没便签且没到推迟上限：返回 null——本轮跳过压缩；宿主看到 null 不会计失败、不会暂停自动压缩。
   * - 到上限 / 已有便签 / 接近上限 / context-overflow：直接交给宿主原实现。
   * 模型切换走的 compactPressure、手动 /compact 走的 compactNow 不经过这里，也不会被闸门拦住。
   */
  async compactIfNeeded(agent, trigger, signal) {
    if (trigger === 'pressure' && this.windowConfig.requireNote && agent && agent.session) {
      const decision = this._noteGateDecision(agent.session)
      if (decision.action === 'defer') return null
    }
    return super.compactIfNeeded(agent, trigger, signal)
  }

  /**
   * 唯一的摘要覆写点：不调模型，直接返回「换窗后要装回去的上下文」。
   * 宿主会用它替换被压缩区间，并做「必须比原内容小」的收敛检查。
   * 注意：这里**不抛业务异常来做闸门**——那会被宿主计成压缩失败（见 _noteGateDecision）。
   * @param {object} input - 宿主编好的重放输入（系统头 + 被压缩区间的消息）；这里用不到全文。
   * @param {object} agent - 拥有该会话的 agent（取 agent.session）。
   * @returns {Promise<object>} 宿主 SummaryResult 形状。
   */
  async summarize(_input, agent, _signal) {
    const session = agent && agent.session
    if (!session) throw new Error('handoff-window: agent has no session to compact')
    const text = buildRebuildText(session, this.windowConfig.maxChars, this.windowConfig.noteInSystemPrompt)
    this.telemetry.assemblies += 1
    this.telemetry.lastChars = text.length
    this.telemetry.lastAt = Date.now()
    this.ctx.logger.info(`handoff-window: rebuild context ${text.length} chars`)
    return {
      summary: [{ type: 'text', text }],
      // 没有模型调用：用明确的哨兵值，别冒称某次 LLM 摘要。
      provider: 'handoff-window',
      model: 'note-assembly',
    }
  }

  /** 预览/状态工具：调用真实装配逻辑，但不压缩、不改会话。 */
  _registerPreviewTool() {
    const tools = this.ctx && this.ctx.tools
    if (!tools || typeof tools.register !== 'function') return
    // execute 是工具定义对象上的方法，this 不是引擎实例；先固定住引擎引用。
    const engine = this
    try {
      const dispose = tools.register({
        name: 'handoff_window',
        description: [
          '「换窗预览」：看下一次压缩换窗时，会被装回去的那段重建上下文长什么样（只读，不压缩）。',
          'action:"preview" 返回装配结果；action:"status" 返回换窗策略（阈值/保留尾部/段预算）与统计。',
          '换窗本身由压缩时机自动触发，不需要也不能手动执行。',
        ].join(''),
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['preview', 'status'], description: 'preview 看装配结果；status 看策略与统计。' },
          },
          required: ['action'],
        },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value ?? '') }] },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          const action = String((args && args.action) || 'preview')
          const session = (exec && exec.agent && exec.agent.session) || (exec && exec.session)
          if (!session) return '没有可用会话，无法预览换窗。'
          if (action === 'status') {
            const threshold = Math.round(Number(engine.config.thresholdRatio) * 100)
            const legacyTail = engineHost.supportsRetainTail !== true
            const tailOn = legacyTail || engine.config.retainTail === true
            const retention = engine.config.retainTokens !== undefined
              ? `${engine.config.retainTokens} token`
              : `${Math.round(Number(engine.config.retainRatio) * 100)}%`
            return [
              '换窗策略（handoff-window）',
              `- 触发：上下文到 ${threshold}% 时压缩并换窗（auto=${engine.config.auto === true ? 'on' : 'off'}）`,
              tailOn
                ? `- 保留尾部：最近 ${retention} 原样保留，其余换成重建清单${legacyTail ? '（宿主 DSH 0.4 之前没有 retainTail 开关，始终保留尾部；本插件的 retainTail 配置在旧版会被忽略）' : ''}`
                : '- 保留尾部：关（retainTail=false：压缩后只剩重建段，没有原始尾部）',
              `- 重建段预算：${engine.windowConfig.maxChars} 字；便签在系统提示里=${engine.windowConfig.noteInSystemPrompt ? '是（不重复抄）' : '否'}`,
              '- 摘要来源：便签装配，不调用模型（provider=handoff-window）',
              '- 保留尾部的范围：只有自动水位压缩（含模型切换检查）会保留尾部；上下文溢出恢复与手动 /compact 由宿主实现，不保留原始尾部（只有重建段/摘要）。',
              `- 便签闸门：${engine.windowConfig.requireNote
                ? `开（自动水位压缩时没便签先跳过本次、最多跳过 ${engine.windowConfig.requireNoteMaxSkips} 次后强制放行；跳过只是返回 null、不抛错也不计宿主的失败重试，本进程已跳过 ${engine.telemetry.noteDefers} 次 / 强制放行 ${engine.telemetry.noteForced} 次）`
                : '关（没便签也照常压缩，退化成「原始任务 + 上一轮回复 + 归档」）'}`,
              `- 引擎自检：ctx.compaction ${engine._ownsCompaction() ? '= 本引擎（已接管）' : '不是本引擎（异常，可能有第二个压缩实现）'}；` +
                `宿主 compaction-basic 应由 patch 关闭（关掉它才不会两个实现抢同一个服务）；宿主 DSH 版本：${engineHost.dshVersion || '未知'}；引擎来源：${engineHost.hostPath}。`,
              `- 本进程已装配 ${engine.telemetry.assemblies} 次${engine.telemetry.assemblies > 0 ? `（最近一次 ${engine.telemetry.lastChars} 字）` : ''}`,
            ].join('\n')
          }
          const text = buildRebuildText(session, engine.windowConfig.maxChars, engine.windowConfig.noteInSystemPrompt)
          return `下一次换窗会装回下面这段（${text.length} 字，不超过 ${engine.windowConfig.maxChars}）：\n\n${text}`
        },
      })
      if (typeof dispose === 'function' && typeof this.ctx.effect === 'function') {
        try {
          this.ctx.effect(() => () => dispose())
        } catch {
          // 作用域已关闭，交给进程退出。
        }
      }
    } catch (error) {
      this.ctx.logger.warn(`handoff-window: 注册预览工具失败：${error && error.message ? error.message : error}`)
    }
  }
}

export default HandoffWindowEngine
