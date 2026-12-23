// 换窗（压缩）后的重建上下文 —— 纯函数。
//
// 设计文档 §6.1 的装配清单是五项：原始任务与约束、当前便签、上一轮最后回复、归档指针、
// 系统级固定信息。DSH 里第五项（系统提示）不在历史里，天然保留；第二项由便签插件挂在
// 系统提示段上，每次请求都在——所以这里只装配「历史里丢掉、且系统提示里没有」的那部分：
// 原始任务、上一轮最后回复、归档指针，外加一句「这是什么、该当什么用」。
//
// 刻意不复述整张便签：它在系统提示里，重复一遍等于把压缩省下的预算又花回去。
// 例外：`noteInSystemPrompt:false`（便签插件没挂）时必须真的附全文，否则这段就没过程来源了。
import { renderNote } from './handoff.js'

/** 便签闸门的默认上限：连续推迟几次压缩后强制放行（防「不写便签 → 永不压缩 → 溢出」）。 */
export const DEFAULT_REQUIRE_NOTE_MAX_SKIPS = 3

/**
 * 便签闸门（纯函数）：`requireNote` 开着但会话还没有便签时，先推迟压缩几次。
 *
 * - `pass`：放行（没开闸门、已经有便签，或者**已接近/超过上下文上限**）
 * - `defer`：推迟本次压缩，等模型写便签（宿主只会记 warn、本轮继续，不会崩）
 * - `force`：已推迟到上限，强制用退化装配压缩（无便签），绝不让会话卡在溢出上
 *
 * 为什么不无限推迟：模型可能永远不写，压缩就永远不发生，上下文会一直涨到溢出。
 * 为什么 `nearLimit` 时不推迟：宿主对上下文溢出（context-overflow）的恢复也走同一条
 * summarize；此时再推迟就是把「请求已经超限」的会话卡死——必须直接压。
 * @param {{requireNote?: boolean, hasNote?: boolean, skips?: number, maxSkips?: number, nearLimit?: boolean}} [input]
 * @returns {{action: 'pass'|'defer'|'force', skips: number, max?: number}}
 */
export function decideNoteGate({ requireNote, hasNote, skips, maxSkips, nearLimit } = {}) {
  const max = Math.max(1, Math.round(Number(maxSkips) || DEFAULT_REQUIRE_NOTE_MAX_SKIPS))
  const count = Math.max(0, Math.round(Number(skips) || 0))
  if (requireNote !== true || hasNote === true || nearLimit === true) return { action: 'pass', skips: 0 }
  if (count >= max) return { action: 'force', skips: 0, max }
  return { action: 'defer', skips: count + 1, max }
}

export const REBUILD_HEADER = Object.freeze([
  '## 换窗后的续做说明',
  '这一段是本会话更早历史被压缩后重建的上下文，不是新的用户消息，也不是新的任务指令。',
  '当前便签在系统提示的「便签纸 · 交接快照」段里，是压缩后唯一的过程来源：以它为准继续做。',
  '需要更早的细节时，按便签里的指针回捞归档，不要假设这段重建说明之外的内容仍然有效。',
])

const MAX_TASK = 400
const MAX_REPLY = 600

const asText = (value) => (typeof value === 'string' ? value.trim() : '')

/** 按字符数截断，并在截断处标注。 */
function clip(text, limit) {
  const value = asText(text)
  if (value.length <= limit) return value
  return `${value.slice(0, Math.max(1, limit - 1))}…`
}

/**
 * 装配换窗后的重建上下文。纯函数：给定输入永远得到同一段文字，重放/审计都稳定。
 *
 * @param {object} input
 * @param {object|null} input.note - 当前便签（foldNote 的结果里的 note），可为 null。
 * @param {string} [input.firstUserText] - 会话里最早的那条用户原话（没有便签时当原始任务）。
 * @param {string} [input.lastReply] - 上一轮助手最后一段回复原文。
 * @param {string} [input.archivePointer] - 归档指针，例如 dsh-session:<id>#seq=123。
 * @param {string} [input.sessionId] - 会话 id（用于在段里写清归档位置）。
 * @param {number} [input.maxChars] - 段预算，默认 2000；超了先删上一轮回复，再删原始任务。
 * @param {boolean} [input.noteInSystemPrompt] - 便签是否已经挂在系统提示里（默认 true）。
 * @returns {string}
 */
export function assembleRebuild(input = {}) {
  const maxChars = Math.max(600, Number(input.maxChars) || 2000)
  const note = input.note && typeof input.note === 'object' ? input.note : null
  const archive = asText(input.archivePointer)
  const sessionId = asText(input.sessionId)
  const noteInSystemPrompt = input.noteInSystemPrompt !== false

  const task = clip(note && note.taskGoal ? note.taskGoal : input.firstUserText, MAX_TASK)
  const reply = clip(input.lastReply, MAX_REPLY)
  // 便签不在系统提示里时，这里就是它唯一的去处：必须真的附全文，不能只说「见下方」。
  const noteBody = note && !noteInSystemPrompt
    ? renderNote(note, {
      maxChars: Math.max(600, Math.min(maxChars, 3000)),
      revision: Number(input.revision) || 0,
      updatedSeq: input.updatedSeq,
      archivePointer: archive,
    })
    : ''

  const build = (withReply, withTask) => {
    const lines = [...REBUILD_HEADER, '']
    if (note) {
      lines.push(`- 便签：${noteInSystemPrompt
        ? '在系统提示的「便签纸 · 交接快照」段（r 号与更新 seq 见那里）'
        : `全文见下方（本段预算 ${maxChars} 字，便签按它截断）`}`)
      if (note.goalDone === true) lines.push('- 便签状态：上一阶段已标记完成（goal_done），续做前确认是否收尾')
    } else {
      lines.push('- 便签：**还没有交接便签**。续做前先写一张（目标、事实、改动、死路、下一步），否则压缩后没有过程来源。')
    }
    if (withTask && task) lines.push(`- 原始任务：${task}`)
    const pointers = note && Array.isArray(note.readPointers) ? note.readPointers.slice(0, 5) : []
    if (pointers.length > 0) {
      lines.push('- 回捞起点（便签里的指针）：')
      for (const pointer of pointers) lines.push(`  · ${pointer}`)
    }
    if (archive) lines.push(`- 归档：${archive}（这次压缩前的全量历史在这里）`)
    else if (sessionId) lines.push(`- 归档：本会话日志 dsh-session:${sessionId}`)
    if (noteBody) {
      lines.push('')
      lines.push(noteBody)
    }
    if (withReply && reply) {
      lines.push('')
      lines.push('## 上一轮最后回复（原文）')
      lines.push(reply)
    }
    return lines.join('\n')
  }

  // 预算不够时先牺牲上一轮回复（它在归档里可回捞），再牺牲原始任务片段，绝不动段首四行。
  let text = build(true, true)
  if (text.length > maxChars) text = build(false, true)
  if (text.length > maxChars) text = build(false, false)
  if (text.length > maxChars) {
    const floor = REBUILD_HEADER.join('\n').length + 40
    text = `${text.slice(0, Math.max(floor, maxChars - 40))}\n…（重建说明超长，已截断；完整历史见归档）`
  }
  return text
}

/** 从会话派生消息里取最早一条用户原话（跳过压缩检查点）。 */
export function firstUserText(messages) {
  if (!Array.isArray(messages)) return ''
  for (const message of messages) {
    if (!message || message.role !== 'user') continue
    const source = message.source && typeof message.source === 'object' ? message.source : null
    if (source && source.kind === 'compact-checkpoint') continue
    const text = blocksText(message.content)
    if (text) return text
  }
  return ''
}

/** 从会话派生消息里取最后一条助手文本（跳过只含工具调用的空回复）。 */
export function lastAssistantText(messages) {
  if (!Array.isArray(messages)) return ''
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message || message.role !== 'assistant') continue
    const text = blocksText(message.content)
    if (text) return text
  }
  return ''
}

function blocksText(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim())
    }
  }
  return parts.join('\n').trim()
}
