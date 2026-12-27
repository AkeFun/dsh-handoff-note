// 便签纸：一个插件行 = 便签（工具 / 系统提示段 / 提醒 / 命令） + 换窗（接管上下文压缩）。
//
// 两半的逻辑各自在：
//   - note.js   —— 便签体：handoff_note 工具、系统提示段、水位/滚动/收尾提醒、/handoff 命令
//   - window.js —— 换窗引擎：继承宿主 BasicCompactionEngine，只覆写 summarize()（不调模型）
//
// 这里把它们合成同一个 Cordis 插件（同一行、一个开关、一份 config）：
// 继承换窗引擎，构造时再把便签那一半挂到同一个 ctx 上。
// 配置键分两类：换窗引擎自己的（maxChars / noteInSystemPrompt / requireNote / requireNoteMaxSkips）
// 与宿主压缩引擎的；便签那一半的键由 note.js 的 normalizeConfig 读取。window.js 的 splitConfig
// 会把非宿主键挑出来（OWN_KEYS），不会传给宿主引擎（宿主会拒绝不认识的键）。
import { apply as applyNote } from './note.js'
import { HandoffWindowEngine } from './window.js'

export class HandoffNotePlugin extends HandoffWindowEngine {
  // 依赖 = 换窗引擎的（宿主压缩引擎的依赖 + tools），再补上便签那一半需要的。
  static inject = [...new Set([...(HandoffWindowEngine.inject || []), 'systemPrompt', 'commands'])]

  // 不对外暴露配置 schema：父类 BasicCompactionEngine 的 static Config 会被继承，DSH 插件页据此
  // 生成配置表单——那 20 多个是宿主压缩引擎的键（quoteRatio / summarizationProvider / modelPolicies …），
  // 我们并不用，反而缺了本插件真正的键（pressureThreshold / maxNoteChars / thresholdRatio / retainTail /
  // requireNote …）。表单里改/保存只会写错配置。所以这里显式置空：插件页不显示配置表单，
  // 配置改 profile 的 cordis.patch.yml（键见 README）。代码读取 config 不依赖 schema（与拆两行时一样）。
  static Config = undefined

  constructor(ctx, config = {}) {
    super(ctx, config)
    applyNote(this.ctx, config)
  }
}

export default HandoffNotePlugin

// 测试与诊断仍可从入口取便签插件里的纯函数（原来 index.js 就是 note.js）。
export { describeTelemetry } from './note.js'
