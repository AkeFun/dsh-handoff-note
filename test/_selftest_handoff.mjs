// 便签纸纯函数自检：在插件目录里跑 `node test/_selftest_handoff.mjs`
// （没装 node 时用 DSH 自带 Electron：$env:ELECTRON_RUN_AS_NODE=1; & "DeepSeek Harness.exe" test/_selftest_handoff.mjs）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  archivePointer,
  autoArchiveNote,
  checkCompleteness,
  completenessLine,
  createNoteStore,
  describeActivity,
  describeNote,
  effectiveMaxChars,
  explicitReplaceFields,
  exportNote,
  foldActivity,
  foldNote,
  mergeNote,
  normalizeConfig,
  normalizeWrite,
  parseImportedNote,
  qualityLine,
  readPressureFromMeter,
  redactSensitiveNote,
  reminderCooldown,
  reminderFor,
  reminderKind,
  renderActivity,
  renderNote,
  sacReminderFor,
  scanSensitive,
  scoreNote,
  sensitiveWarning,
  shrinkWarning,
  validateWrite,
} from '../lib/handoff.js'
import {
  buildDigest,
  buildTaskDigest,
  createLibraryStore,
  defaultLibraryFile,
  emptyLibrary,
  entriesFromNote,
  extractPaths,
  filesFromNote,
  findTask,
  formatTaskLine,
  libraryStats,
  listEntries,
  listTasks,
  loadLibrary,
  projectOfCwd,
  saveLibrary,
  searchEntries,
  statsLine as libraryStatsLine,
  taskEntries,
  titleOfNote,
  upsertEntries,
  upsertTask,
  upsertTaskFromNote,
} from '../lib/library.js'
import { assembleRebuild, decideNoteGate, DEFAULT_REQUIRE_NOTE_MAX_SKIPS, firstUserText, lastAssistantText } from '../lib/window.js'
import { HandoffWindowEngine } from '../window.js'
import { describeTelemetry } from '../index.js'

let failures = 0
const check = (name, condition, extra = '') => {
  if (condition) {
    console.log(`ok   ${name}`)
  } else {
    failures += 1
    console.log(`FAIL ${name} ${extra}`)
  }
}

const write = (extra = {}) => JSON.stringify({
  action: 'write',
  task_goal: '把登录页改成新设计',
  established_facts: ['src/login.tsx:12 用旧组件', 'npm test 通过'],
  changes: [
    { what: 'src/login.tsx 换用 LoginForm v2', status: 'verified' },
    'src/auth.ts 加 token 刷新',
  ],
  dead_ends: ['不要用 localStorage：因为需求要求 httpOnly cookie'],
  next_plan: ['补 e2e 用例', '更新文档'],
  immediate_next_step: '跑 npx playwright test login.spec.ts',
  read_pointers: ['src/login.tsx#L1-L80'],
  state_snapshot: ['branch=feat/login-v2'],
  ...extra,
})

const events = [
  { seq: 10, type: 'tool/call', data: { name: 'handoff_note', callId: 'c1', turn: 1, arguments: write() } },
  { seq: 11, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c1', isError: false } } },
  // 结构不成立的一次写入（空目标）：折叠时必须跳过，不能留下半张便签
  { seq: 12, type: 'tool/call', data: { name: 'handoff_note', callId: 'c2', turn: 1, arguments: JSON.stringify({ action: 'write', task_goal: '', immediate_next_step: '' }) } },
  { seq: 13, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c2', isError: true } } },
  // 别的工具与 status 动作都不改状态
  { seq: 14, type: 'tool/call', data: { name: 'other_tool', callId: 'c3', turn: 1, arguments: '{}' } },
  { seq: 15, type: 'tool/call', data: { name: 'handoff_note', callId: 'c4', turn: 1, arguments: JSON.stringify({ action: 'status' }) } },
  // isError 的写入也不算
  { seq: 16, type: 'tool/call', data: { name: 'handoff_note', callId: 'c5', turn: 1, arguments: write({ state_snapshot: ['should-not-appear'] }) } },
  { seq: 17, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'c5', isError: true } } },
]

const folded = foldNote(events)
check('折叠出便签', Boolean(folded.note))
check('revision 只数有效写入', folded.revision === 1, `revision=${folded.revision}`)
check('updatedSeq 指向写入事件', folded.updatedSeq === 10, `updatedSeq=${folded.updatedSeq}`)
check('字符串改动补 status=unverified', folded.note.changes[1].status === 'unverified')
check('失败的写入被跳过', !folded.note.stateSnapshot.includes('should-not-appear'))
check('便签 id 为空时不影响渲染', folded.note.noteId === '')

const cfg = normalizeConfig({})
check('默认水位 80%', cfg.pressureThreshold === 0.8)
check('默认上限 3000 字', cfg.maxNoteChars === 3000)
check('D3 默认窗口比例 10%', cfg.maxNoteRatio === 0.1, `ratio=${cfg.maxNoteRatio}`)
check('D8 默认策略 eocc', cfg.strategy === 'eocc')
check('越界配置回落', normalizeConfig({ pressureThreshold: 9, maxNoteChars: 1 }).pressureThreshold === 0.99)
check('非法配置回落', normalizeConfig({ pressureThreshold: 'abc' }).pressureThreshold === 0.8)
check('D8 strategy:sac 生效', normalizeConfig({ strategy: 'sac' }).strategy === 'sac')
check('D8 非法 strategy 回落 eocc', normalizeConfig({ strategy: 'xx' }).strategy === 'eocc')
const lim = effectiveMaxChars(cfg)

const tooBig = validateWrite({
  action: 'write',
  task_goal: 'g',
  immediate_next_step: 'n',
  established_facts: Array.from({ length: 400 }, (_, i) => `事实行${i}`),
}, cfg)
check('超上限拒绝写入', tooBig.note === null && tooBig.problems.length === 1, JSON.stringify(tooBig.problems))
check('缺字段提示', validateWrite({ action: 'write' }, cfg).problems.length >= 2)

// --- D1 完整性：硬 3 项 + 软 4 项 -------------------------------------------
{
  // V6：首次写入允许没有事实；便签一旦存在、并集后仍无事实就是硬伤。
  const firstEmpty = validateWrite({ action: 'write', task_goal: 'g', immediate_next_step: 'run x' }, cfg, lim)
  check('V6 首次写入无事实→保存成功',
    Boolean(firstEmpty.note) && firstEmpty.problems.length === 0, JSON.stringify(firstEmpty.problems))
  check('V6 首次写入提示「起始便签」',
    firstEmpty.warnings.join().includes('起始便签') && firstEmpty.warnings.join().includes('完整性 3/7'),
    JSON.stringify(firstEmpty.warnings))
  const secondStillEmpty = validateWrite(
    { action: 'write', task_goal: 'g2', immediate_next_step: 'run y' },
    cfg,
    lim,
    { previous: firstEmpty.note },
  )
  check('V6 已有便签且并集后仍无事实→拒绝',
    secondStillEmpty.note === null && secondStillEmpty.problems.some((line) => line.includes('established_facts')),
    JSON.stringify(secondStillEmpty.problems))
  const partial = validateWrite({
    action: 'write',
    task_goal: 'g',
    immediate_next_step: 'run npx test',
    established_facts: ['npm test 通过'],
  }, cfg, lim)
  check('D1 有事实缺软项→保存成功', Boolean(partial.note))
  check('D1 软项缺失返回完整性提示',
    partial.warnings.some((line) => line.includes('完整性 3/7')) && partial.warnings.join().includes('死路'),
    JSON.stringify(partial.warnings))
  const badPointer = validateWrite({
    action: 'write',
    task_goal: 'g',
    immediate_next_step: 'run t',
    established_facts: ['a=1'],
    read_pointers: ['看看登录相关代码'],
  }, cfg, lim)
  check('D1 指针不可回捞→提示但保存',
    Boolean(badPointer.note) && badPointer.warnings.join().includes('不可回捞'),
    JSON.stringify(badPointer.warnings))
  check('D1 完整便签不再提示完整性',
    validateWrite(JSON.parse(write()), cfg, lim).warnings.every((line) => !line.includes('完整性')),
    JSON.stringify(validateWrite(JSON.parse(write()), cfg, lim).warnings))
  check('D1 checkCompleteness 空便签不抛异常并返回 0/7', checkCompleteness(null).score === 0 && checkCompleteness(null).total === 7)
  check('D1 completenessLine 渲染缺失项', completenessLine(checkCompleteness(null)).includes('完整性 0/7'))
}

const rendered = renderNote(folded.note, {
  maxChars: 2000,
  revision: folded.revision,
  updatedSeq: folded.updatedSeq,
  archivePointer: archivePointer('ses_abc', 10),
})
check('渲染含目标', rendered.includes('把登录页改成新设计'))
check('渲染含下一步', rendered.includes('跑 npx playwright test login.spec.ts'))
check('渲染含归档指针', rendered.includes('dsh-session:ses_abc#seq=10'))
check('渲染含死路', rendered.includes('httpOnly cookie'))

// D5 段首四行（装配清单）：任何 cap 下都完整出现
{
  const headerAtTiny = renderNote(folded.note, { maxChars: 400, revision: 9, updatedSeq: 99 })
  const lines = [
    '## 便签纸 · 交接快照',
    '不是新的用户消息',
    '以系统提示中的任务段为准',
    '按下方指针回捞归档',
  ]
  check('D5 段首四行在极小 cap 下完整出现', lines.every((line) => headerAtTiny.includes(line)), headerAtTiny.slice(0, 80))
  check('D5 段首在最前面（先于分组被裁）', headerAtTiny.startsWith('## 便签纸 · 交接快照'))
  check('D5 段总长度仍受 cap 约束', headerAtTiny.length <= 460, `len=${headerAtTiny.length}`)
}

// 超预算：目标与下一步必须保留，列表被截掉并注明
const longRenderNote = {
  ...folded.note,
  facts: Array.from({ length: 60 }, (_, i) => `很长的已确认事实第${i}条：src/some/deep/path/file${i}.ts:123 的确切取值与报错原文`),
  nextPlan: Array.from({ length: 30 }, (_, i) => `计划第${i}步：具体命令 npx test --filter case-${i}`),
}
const tiny = renderNote(longRenderNote, { maxChars: 700, revision: 3, updatedSeq: 42 })
check('超预算仍保留目标', tiny.includes('把登录页改成新设计'))
check('超预算仍保留下一步', tiny.includes('跑 npx playwright test login.spec.ts'))
check('超预算不超硬上限太多', tiny.length <= 760, `len=${tiny.length}`)
check('超预算注明归档', tiny.includes('归档'))

const state = { note: null, revision: 0, updatedSeq: null, updatedTurn: 0 }
check('没便签+高水位→写便签提醒', String(reminderFor({ state, ratio: 0.85, config: cfg, turn: 5, goalCompleted: false })).includes('还没有交接便签'))
// 0.1.8：轮次类提醒有水位地板（默认 pressureThreshold×0.75）——短会话/后台房间不再被轮次催。
check('没便签+低水位+轮次够→不提醒（地板挡住）', reminderFor({ state, ratio: 0.3, config: cfg, turn: 7, goalCompleted: false }) === null)
check('没便签+过地板+轮次够→兜底提醒（把地板调低才单独出现）',
  String(reminderFor({ state, ratio: 0.5, config: normalizeConfig({ remindTurnFloor: 0.5 }), turn: 7, goalCompleted: false })).includes('已经跑了 7 轮'))
check('没便签+低水位+轮次不够→不提醒', reminderFor({ state, ratio: 0.3, config: cfg, turn: 2, goalCompleted: false }) === null)
const freshState = { ...folded, updatedTurn: 9 }
check('有便签+刚更新+低水位→不提醒', reminderFor({ state: freshState, ratio: 0.5, config: cfg, turn: 9, goalCompleted: false }) === null)
check('有便签+高水位→更新提醒', String(reminderFor({ state: freshState, ratio: 0.9, config: cfg, turn: 9, goalCompleted: false })).includes('更新便签'))
const staleState = { ...folded, updatedTurn: 5 }
check('便签久未更新+低水位（地板下）→不提醒', reminderFor({ state: staleState, ratio: 0.3, config: cfg, turn: 12, goalCompleted: false }) === null)
const staleBody = String(reminderFor({ state: staleState, ratio: 0.7, config: cfg, turn: 12, goalCompleted: false }))
check('便签久未更新+水位过地板→滚动提醒', staleBody.includes('没更新'), staleBody.slice(0, 60))
check('提醒可附带自动记录', String(reminderFor({ state: staleState, ratio: 0.7, config: cfg, turn: 12, goalCompleted: false, activityText: '本阶段自动记录' })).includes('本阶段自动记录'))
check('D8 sac 文案（无便签）', sacReminderFor({ state, turn: 3 }).includes('还没有交接便签'))
check('D8 sac 文案（有便签）', sacReminderFor({ state: freshState, turn: 12 }).includes('刚完成一步工具动作'))

const cleared = foldNote([...events, { seq: 18, type: 'tool/call', data: { name: 'handoff_note', callId: 'c6', turn: 2, arguments: JSON.stringify({ action: 'clear' }) } }])
check('clear 后没有便签', cleared.note === null)
check('clear 计入 revision', cleared.revision === 2, `revision=${cleared.revision}`)

// 缓存：同一 events 引用不重复折叠，追加后自动失效
const store = createNoteStore()
const fakeSession = { id: 'ses_abc', events }
const first = store.read(fakeSession)
const second = store.read(fakeSession)
check('同一快照复用缓存', first === second)
check('R1 store 缓存键只看事件（不再按上限分叉）', store.read(fakeSession) === first)
fakeSession.events = [...events, { seq: 18, type: 'tool/call', data: { name: 'handoff_note', callId: 'c6', turn: 2, arguments: JSON.stringify({ action: 'clear' }) } }]
const third = store.read(fakeSession)
check('追加事件后重新折叠', third.note === null && third.revision === 2)
check('describeNote 有摘要', describeNote(folded, 'ses_abc').includes('下一步'))
check('describeNote 带质量行', describeNote(folded, 'ses_abc').includes('质量 5/5'), describeNote(folded, 'ses_abc'))

// 忽略“正在执行的这次调用”：DSH 在 execute 前就写了 tool/call，clear 必须能看见清空前的便签
const withSelfClear = [...events, { seq: 19, type: 'tool/call', data: { name: 'handoff_note', callId: 'c7', turn: 2, arguments: JSON.stringify({ action: 'clear' }) } }]
const ignoringSelf = foldNote(withSelfClear, { ignoreCallId: 'c7' })
check('忽略自己的 clear 后便签仍在', Boolean(ignoringSelf.note))
check('忽略自己的 clear 后不计数', ignoringSelf.revision === folded.revision, `revision=${ignoringSelf.revision}`)
const selfSession = { id: 'ses_self', events: withSelfClear }
check('store.read 支持忽略 callId', Boolean(store.read(selfSession, 'c7').note))
check('store.read 不带忽略时已清空', store.read(selfSession).note === null)

// 跨会话继承：export 出的文档形状可以原样 import 回来
const exported = exportNote(folded.note)
check('export 输出文档形状', exported && exported.task_goal === folded.note.taskGoal)
check('export 的 changes 是 {what,status} 数组', Array.isArray(exported.changes) && exported.changes[0].status === 'verified')
check('export 没有内部驼峰字段', exported.facts === undefined && exported.established_facts !== undefined)
const importEvents = [
  ...events,
  { seq: 20, type: 'tool/call', data: { name: 'handoff_note', callId: 'c8', turn: 2, arguments: JSON.stringify({ action: 'import', note: exported }) } },
]
const imported = foldNote(importEvents)
check('import 折叠出便签', Boolean(imported.note) && imported.note.taskGoal === folded.note.taskGoal)
check('import 只计一次（覆盖前一张）', imported.revision === folded.revision + 1, `revision=${imported.revision}`)
check('import 标记来源', imported.imported === true)
check('import 后 describeNote 说明来源', describeNote(imported, 'ses_x').includes('从其他会话导入'))
const importAsJsonText = foldNote([
  { seq: 21, type: 'tool/call', data: { name: 'handoff_note', callId: 'c9', arguments: JSON.stringify({ action: 'import', note: JSON.stringify(exported) }) } },
])
check('note 传 JSON 文本也能 import', Boolean(importAsJsonText.note) && importAsJsonText.imported === true)
check('无 note 的 import 被跳过', foldNote([
  { seq: 22, type: 'tool/call', data: { name: 'handoff_note', callId: 'c10', arguments: JSON.stringify({ action: 'import' }) } },
]).note === null)
check('parseImportedNote 接受 JSON 文本', Boolean(parseImportedNote({ note: JSON.stringify(exported) }).source))
check('parseImportedNote 拒绝坏 JSON', parseImportedNote({ note: '{not json' }).source === null)
check('exportNote(null) 为空', exportNote(null) === null)
const importedStore = createNoteStore()
check('store 读 import 状态', importedStore.read({ id: 's', events: importEvents }).imported === true)

// 自动记录：从事件里汇总最近几轮的工具成功/失败（「成功记录、失败总结」自动那一半）
const activityEvents = [
  { seq: 30, type: 'tool/call', data: { name: 'read', callId: 'a1', turn: 3 } },
  { seq: 31, type: 'tool/result', data: { turn: 3, message: { toolCallId: 'a1', isError: false } } },
  { seq: 32, type: 'tool/call', data: { name: 'bash', callId: 'a2', turn: 4 } },
  { seq: 33, type: 'tool/result', data: { turn: 4, message: { toolCallId: 'a2', isError: true, content: [{ type: 'text', text: 'exit code 1\nnpm ERR missing script' }] } } },
  { seq: 34, type: 'tool/call', data: { name: 'read', callId: 'a3', turn: 5 } },
  { seq: 35, type: 'tool/result', data: { turn: 5, message: { toolCallId: 'a3', isError: false } } },
]
const activity = foldActivity(activityEvents)
check('自动记录统计成功次数', activity.okCount === 2, `okCount=${activity.okCount}`)
check('自动记录统计失败次数', activity.failCount === 1, `failCount=${activity.failCount}`)
check('自动记录带失败首行', activity.failures[0].message.includes('exit code 1'))
check('自动记录按轮分组', activity.turns.length === 3, `turns=${activity.turns.length}`)
check('渲染成功汇总', renderActivity(activity).includes('成功 2 次') && renderActivity(activity).includes('read×2'))
check('渲染失败汇总', renderActivity(activity).includes('失败 1 次') && renderActivity(activity).includes('bash'))
check('空活动不渲染', renderActivity(foldActivity([])) === '')
check('describeActivity 有摘要', describeActivity(activity).includes('成功 2 次'))
check('updatedTurn 记录所在轮次', foldNote([{ seq: 40, type: 'tool/call', data: { name: 'handoff_note', callId: 't1', turn: 7, arguments: write() } }]).updatedTurn === 7)

// --- R1 折叠不追溯判容量；拒绝通道走 isError -------------------------------
{
  const overLong = { action: 'write', task_goal: 'g', immediate_next_step: 'run t', established_facts: ['x'.repeat(4000)] }
  const overLongEvents = [{ seq: 50, type: 'tool/call', data: { name: 'handoff_note', callId: 'cap1', arguments: JSON.stringify(overLong) } }]
  check('R1 折叠不追溯判容量（同段历史换窗口结果不变）', Boolean(foldNote(overLongEvents).note))
  check('R1 被拒绝的写入（isError）不折叠', foldNote([
    ...overLongEvents,
    { seq: 51, type: 'tool/result', data: { message: { toolCallId: 'cap1', isError: true } } },
  ]).note === null)
  const rejected = validateWrite(overLong, cfg, { maxChars: 3000, label: '上限 3000 字' })
  check('R1 超限校验被拒绝（调用方据此返回 isError）',
    rejected.note === null && rejected.problems.length === 1 && rejected.problems[0].includes('超过上限'))
  check('R1 折叠两次结果一致', JSON.stringify(foldNote(overLongEvents).note) === JSON.stringify(foldNote(overLongEvents).note))
}

// --- R3 write 返回的是并集后的生效便签 --------------------------------------
{
  const beforeArgs = { action: 'write', task_goal: 'g', immediate_next_step: 'step one', established_facts: ['f1', 'f2'], dead_ends: ['d1'] }
  const afterArgs = { action: 'write', task_goal: 'g', immediate_next_step: 'step two', established_facts: ['f3'] }
  const before = validateWrite(beforeArgs, cfg, lim)
  const after = validateWrite(afterArgs, cfg, lim, { previous: before.note })
  check('R3 校验返回并集后的便签', after.note && after.note.facts.length === 3, JSON.stringify(after.note?.facts))
  check('R3 容量算在生效便签上', after.chars === JSON.stringify(after.note).length)
  check('R3 next 仍是这次传进来的原始便签', after.next.facts.length === 1)
}

// --- D2 默认并集（稳定字段并集、易变字段替换）-------------------------------
{
  const n1 = { action: 'write', task_goal: 'g1', immediate_next_step: 'step one', established_facts: ['f1', 'f2', 'f3'], dead_ends: ['d1'], read_pointers: ['a.ts#L1'], constraints: ['c1'], next_plan: ['p1'] }
  const n2 = { action: 'write', task_goal: 'g2', immediate_next_step: 'step two', established_facts: ['f4'], dead_ends: ['d2'] }
  const v1 = validateWrite(n1, cfg, lim)
  const v2 = validateWrite(n2, cfg, lim, { previous: v1.note })
  check('D2 默认并集：3 旧 + 1 新 = 4，旧在前',
    JSON.stringify(v2.note.facts) === JSON.stringify(['f1', 'f2', 'f3', 'f4']), JSON.stringify(v2.note?.facts))
  check('D2 死路/指针/约束也并集',
    v2.note.deadEnds.join() === 'd1,d2' && v2.note.readPointers.includes('a.ts#L1') && v2.note.constraints.includes('c1'),
    JSON.stringify({ d: v2.note.deadEnds, r: v2.note.readPointers, c: v2.note.constraints }))
  check('D2 易变字段给了新值即替换', v2.note.taskGoal === 'g2')
  check('D2 并集省略计划=沿用上一版（落空保护）', v2.note.nextPlan.join() === 'p1', JSON.stringify(v2.note?.nextPlan))
  const clearedPlan = validateWrite({ ...n2, next_plan: [] }, cfg, lim, { previous: v1.note })
  check('D2 显式传空才清空计划', clearedPlan.note.nextPlan.length === 0)
  const keptChanges = validateWrite({ ...n2, changes: [{ what: 'x' }] }, cfg, lim, { previous: v1.note })
  check('D2 显式改动覆盖上一版', keptChanges.note.changes.length === 1 && keptChanges.note.changes[0].what === 'x')
  check('F1 explicitReplaceFields 只认显式给出的字段', (() => {
    const given = explicitReplaceFields({ changes: [], next_plan: ['p'] })
    return given.has('changes') && given.has('nextPlan') && !given.has('stateSnapshot') && !given.has('goalDone')
  })())
  const replaced = validateWrite({ ...n2, mode: 'replace' }, cfg, lim, { previous: v1.note })
  check('D2 mode:replace 清空旧条目', JSON.stringify(replaced.note.facts) === JSON.stringify(['f4']), JSON.stringify(replaced.note?.facts))
  const explicitMerge = validateWrite({ ...n2, mode: 'merge' }, cfg, lim, { previous: v1.note })
  check('D2 mode:merge 与默认等价', JSON.stringify(explicitMerge.note.facts) === JSON.stringify(v2.note.facts))
  const unionEvents = [
    { seq: 90, type: 'tool/call', data: { name: 'handoff_note', callId: 'u1', turn: 1, arguments: JSON.stringify(n1) } },
    { seq: 91, type: 'tool/call', data: { name: 'handoff_note', callId: 'u2', turn: 2, arguments: JSON.stringify(n2) } },
  ]
  const foldA = foldNote(unionEvents)
  const foldB = foldNote(unionEvents)
  check('D2 折叠默认即并集（旧事件没有 mode 字段）', foldA.note.facts.length === 4, `facts=${foldA.note?.facts.length}`)
  check('D2 同一事件序列折叠两次一致（确定性）', JSON.stringify(foldA.note) === JSON.stringify(foldB.note))
  const replaceEvents = [
    ...unionEvents,
    { seq: 92, type: 'tool/call', data: { name: 'handoff_note', callId: 'u3', turn: 3, arguments: JSON.stringify({ ...n2, mode: 'replace' }) } },
  ]
  check('D2 折叠时 mode:replace 只剩本次', foldNote(replaceEvents).note.facts.join() === 'f4')
  const reimported = foldNote([
    ...unionEvents,
    { seq: 92, type: 'tool/call', data: { name: 'handoff_note', callId: 'u3', turn: 3, arguments: JSON.stringify({ action: 'import', note: exportNote(foldA.note) }) } },
  ])
  check('D2 export→import 并集结果不重复', reimported.note.facts.length === 4, `facts=${reimported.note.facts.length}`)
  check('D2 mergeNote 纯函数（不改入参）', (() => {
    const leftNote = { facts: ['a'], deadEnds: ['x'], readPointers: ['p'], constraints: ['c'], taskGoal: 'L', changes: [], nextPlan: [], immediateNextStep: 'n', stateSnapshot: [] }
    const rightNote = { facts: ['b'], deadEnds: [], readPointers: [], constraints: [], taskGoal: 'R', changes: [], nextPlan: [], immediateNextStep: 'n2', stateSnapshot: [] }
    const combined = mergeNote(leftNote, rightNote)
    return String(combined.facts) === 'a,b' && String(leftNote.facts) === 'a' && String(rightNote.facts) === 'b'
  })())
}

// --- F2 折叠路径的落空保护（foldNote 与 validateWrite 语义不一致的修复）----
{
  const base = { action: 'write', task_goal: 'T', immediate_next_step: 'n1', established_facts: ['f1'], changes: [{ what: 'c1' }], next_plan: ['p1'], state_snapshot: ['k=v'], dead_ends: ['d1'] }
  const partial = { action: 'write', task_goal: 'T', immediate_next_step: 'n2', established_facts: ['f2'] }
  const events = [
    { seq: 930, type: 'tool/call', data: { name: 'handoff_note', callId: 'm1', turn: 1, arguments: JSON.stringify(base) } },
    { seq: 931, type: 'tool/call', data: { name: 'handoff_note', callId: 'm2', turn: 2, arguments: JSON.stringify(partial) } },
  ]
  const foldedM = foldNote(events)
  check('F2 折叠：并集省略改动/计划/快照沿用上一版',
    foldedM.note.changes.length === 1 && foldedM.note.nextPlan.join() === 'p1' && foldedM.note.stateSnapshot.join() === 'k=v',
    JSON.stringify({ c: foldedM.note.changes.length, p: foldedM.note.nextPlan, s: foldedM.note.stateSnapshot }))
  check('F2 折叠：facts 并集', foldedM.note.facts.join() === 'f1,f2')
  const clearedM = foldNote([...events, { seq: 932, type: 'tool/call', data: { name: 'handoff_note', callId: 'm3', turn: 3, arguments: JSON.stringify({ ...partial, next_plan: [], changes: [] }) } }])
  check('F2 折叠：显式传空才清空', clearedM.note.nextPlan.length === 0 && clearedM.note.changes.length === 0 && clearedM.note.stateSnapshot.join() === 'k=v')
  check('F2 validateWrite 与 foldNote 结果一致', (() => {
    const v = validateWrite(partial, cfg, lim, { previous: validateWrite(base, cfg, lim).note })
    return JSON.stringify(v.note.changes) === JSON.stringify(foldedM.note.changes)
      && JSON.stringify(v.note.stateSnapshot) === JSON.stringify(foldedM.note.stateSnapshot)
      && JSON.stringify(v.note.nextPlan) === JSON.stringify(foldedM.note.nextPlan)
  })())
}

// --- D3 容量回到窗口 10% ----------------------------------------------------
{
  const eff8k = effectiveMaxChars(cfg, 8000)
  check('D3 8K×10%=800', eff8k.maxChars === 800, `maxChars=${eff8k.maxChars}`)
  check('D3 16K×10%=1600', effectiveMaxChars(cfg, 16000).maxChars === 1600)
  check('D3 32K×10%=3200 被 3000 硬上限截住', effectiveMaxChars(cfg, 32000).maxChars === 3000)
  check('D3 文案不再出现 12%', !eff8k.label.includes('12%') && eff8k.label.includes('10%'), eff8k.label)
  check('D3 窗口未知回落硬上限', effectiveMaxChars(cfg, undefined).maxChars === 3000 && effectiveMaxChars(cfg, undefined).label.includes('硬上限'))
}

// --- D4 质量 5 维评分 ------------------------------------------------------
{
  const good = validateWrite(JSON.parse(write()), cfg, lim).note
  const goodScore = scoreNote(good)
  check('D4 设计示例便签 5/5', goodScore.score === 5 && goodScore.missing.length === 0, JSON.stringify(goodScore))
  const weak = scoreNote({ ...good, immediateNextStep: '继续排查' })
  check('D4 可执行性弱→不满分且点名', weak.score <= 4 && weak.missing.includes('可执行性'), JSON.stringify(weak))
  check('D4 空便签 0/5 不抛异常', scoreNote(null).score === 0 && scoreNote(null).total === 5)
  check('D4 qualityLine 渲染缺项', qualityLine(weak).includes('质量') && qualityLine(weak).includes('可执行性'), qualityLine(weak))
}

// --- D6 state_snapshot 接受 KV 对象 ---------------------------------------
{
  const kv = normalizeWrite({
    action: 'write',
    task_goal: 'g',
    immediate_next_step: 'x',
    established_facts: ['f'],
    state_snapshot: { timeout_ms: 1000, pool_size: 50, nested: { a: 1 }, empty: null },
  })
  check('D6 KV 展开成 k=v 且按 key 排序',
    JSON.stringify(kv.note.stateSnapshot) === JSON.stringify(['nested={"a":1}', 'pool_size=50', 'timeout_ms=1000']),
    JSON.stringify(kv.note.stateSnapshot))
  const arr = normalizeWrite({ action: 'write', task_goal: 'g', immediate_next_step: 'x', established_facts: ['f'], state_snapshot: ['b=2', 'a=1'] })
  check('D6 数组形式行为不变', arr.note.stateSnapshot.join() === 'b=2,a=1')
  check('D6 export 输出字符串数组', Array.isArray(exportNote(kv.note).state_snapshot))
  const kvFolded = foldNote([
    { seq: 95, type: 'tool/call', data: { name: 'handoff_note', callId: 'k1', arguments: JSON.stringify({ action: 'write', task_goal: 'g', immediate_next_step: 'x', established_facts: ['f'], state_snapshot: { pool_size: 50 } }) } },
  ])
  const kvRound = foldNote([
    { seq: 96, type: 'tool/call', data: { name: 'handoff_note', callId: 'k2', arguments: JSON.stringify({ action: 'import', note: exportNote(kvFolded.note) }) } },
  ])
  check('D6 export→import 条目不丢不重', JSON.stringify(kvRound.note.stateSnapshot) === JSON.stringify(['pool_size=50']))
}

// --- D7 最小验收埋点（遥测格式）-------------------------------------------
{
  const line = describeTelemetry({
    writes: 3,
    imports: 1,
    clears: 0,
    rejected: 2,
    reminderResponded: 9,
    reminders: { goal: 0, urgent: 0, turn: 12, pressure: 0, stale: 0, sac: 0 },
    noteCharsRecent: [1000, 1200],
    scoreRecent: [4, 4, 3, 4, 4],
  })
  check('D7 含提醒响应率', line.includes('12 次提醒 / 9 次随后写入（75%）'), line)
  check('D7 含质量均值', line.includes('质量均值 3.8/5'), line)
  const empty = describeTelemetry({ writes: 0, imports: 0, clears: 0, rejected: 0, reminderResponded: 0, reminders: {}, noteCharsRecent: [], scoreRecent: [] })
  check('D7 无数据时不除零', empty.includes('（—）') && empty.includes('质量均值 —/5'), empty)
}

// --- 旧用例回归：缩水警告 / goal_done / 截断顺序 ---------------------------
{
  const mergeFirstArgs = { action: 'write', task_goal: 'g1', immediate_next_step: 'x', established_facts: ['a', 'b'], dead_ends: ['dead-x'], read_pointers: ['p1'] }
  const mergeSecondArgs = { action: 'write', task_goal: 'g2', immediate_next_step: 'y', established_facts: ['b', 'c'], dead_ends: ['dead-y'], read_pointers: ['p2'] }
  const mergeFirst = validateWrite(mergeFirstArgs, cfg, lim).note
  const mergeSecond = validateWrite(mergeSecondArgs, cfg, lim).note
  const mergedNote = mergeNote(mergeFirst, mergeSecond)
  check('merge 事实并集且旧在前', JSON.stringify(mergedNote.facts) === JSON.stringify(['a', 'b', 'c']), JSON.stringify(mergedNote.facts))
  check('merge 其余字段整张替换', mergedNote.taskGoal === 'g2' && mergedNote.immediateNextStep === 'y')
  check('缩水警告丢掉事实', shrinkWarning(mergeFirst, mergeSecond).includes('丢掉了上一版') && shrinkWarning(mergeFirst, mergeSecond).includes('已确认事实'))
  check('无缩水不提示', shrinkWarning(mergeFirst, { ...mergeSecond, facts: ['a', 'b'], deadEnds: ['dead-x'] }) === '')
  check('死路缩水也提示', shrinkWarning(mergeFirst, { ...mergeSecond, facts: ['a', 'b'], deadEnds: [] }).includes('死路'))

  const goalArgs = { action: 'write', task_goal: 'g', immediate_next_step: 'x', established_facts: ['f'], goal_done: true }
  const goalNote = validateWrite(goalArgs, cfg, lim).note
  check('goal_done 解析', goalNote.goalDone === true)
  const goalFolded = foldNote([{ seq: 70, type: 'tool/call', data: { name: 'handoff_note', callId: 'g1', arguments: JSON.stringify(goalArgs) } }])
  check('goal_done 折叠保留', goalFolded.note.goalDone === true)
  check('export 含 goal_done', exportNote(goalFolded.note).goal_done === true)
  const goalImported = foldNote([{ seq: 71, type: 'tool/call', data: { name: 'handoff_note', callId: 'g2', arguments: JSON.stringify({ action: 'import', note: exportNote(goalFolded.note) }) } }])
  check('import 还原 goal_done', goalImported.note.goalDone === true)

  const emptyState = { note: null, revision: 0, updatedTurn: 0 }
  check('无便签近水位→urgent', reminderKind({ state: emptyState, ratio: 0.65, config: cfg, turn: 2, goalCompleted: false }) === 'urgent')
  check('无便签多轮+水位在地板下→不提醒', reminderKind({ state: emptyState, ratio: 0.1, config: cfg, turn: 10, goalCompleted: false }) === null)
  check('无便签多轮+调低地板→turn',
    reminderKind({ state: emptyState, ratio: 0.5, config: normalizeConfig({ remindTurnFloor: 0.5 }), turn: 10, goalCompleted: false }) === 'turn')
  check('有便签高水位→pressure', reminderKind({ state: { note: mergeFirst, updatedTurn: 10 }, ratio: 0.85, config: cfg, turn: 11, goalCompleted: false }) === 'pressure')
  check('有便签久未更新+水位在地板下→不提醒',
    reminderKind({ state: { note: mergeFirst, updatedTurn: 1 }, ratio: 0.2, config: cfg, turn: 9, goalCompleted: false }) === null)
  check('有便签久未更新+水位过地板→stale',
    reminderKind({ state: { note: mergeFirst, updatedTurn: 1 }, ratio: 0.7, config: cfg, turn: 9, goalCompleted: false }) === 'stale')
  check('goal_done→goal 提醒', reminderKind({ state: { note: { ...mergeFirst, goalDone: true }, updatedTurn: 9 }, ratio: 0.2, config: cfg, turn: 10, goalCompleted: true }) === 'goal')

  const trimCfg = normalizeConfig({ maxNoteChars: 1200 })
  const longArgs = {
    action: 'write',
    task_goal: '长任务目标',
    immediate_next_step: 'run the next command',
    established_facts: Array.from({ length: 10 }, (_, i) => `fact-${i}-` + 'z'.repeat(50)),
    dead_ends: ['dead-1' + 'y'.repeat(40), 'dead-2' + 'y'.repeat(40), 'dead-3' + 'y'.repeat(40)],
    state_snapshot: ['snap-1' + 'q'.repeat(40), 'snap-2' + 'q'.repeat(40), 'snap-3' + 'q'.repeat(40)],
    changes: [{ what: 'c1' }],
    next_plan: ['p1'],
    constraints: ['k1'],
  }
  const longNote = validateWrite(longArgs, trimCfg, { maxChars: 1200, label: '上限 1200 字' }).note
  const longRendered = renderNote(longNote, { maxChars: 1200, revision: 1, updatedSeq: 1, archivePointer: 'dsh-session:s#seq=1' })
  check('超长渲染保留目标与下一步', longRendered.includes('长任务目标') && longRendered.includes('run the next command'))
  check('超长渲染优先保留已确认事实', longRendered.includes('fact-0') && longRendered.includes('已确认事实'))
  check('超长渲染注明截断去向', longRendered.includes('归档') || longRendered.includes('另有'))
}

// --- V1 完整性按「合并后生效的便签」判（P0）--------------------------------
{
  const base = validateWrite({
    action: 'write',
    task_goal: 'g',
    immediate_next_step: 'step one',
    established_facts: ['f1'],
    dead_ends: ['d1 因为 X'],
    next_plan: ['n1'],
    read_pointers: ['a.ts#L1'],
    state_snapshot: ['s1=1'],
  }, cfg, lim).note
  const inc = validateWrite({
    action: 'write',
    task_goal: 'g',
    immediate_next_step: 'step two',
    established_facts: ['f2'],
  }, cfg, lim, { previous: base })
  check('V1 增量只写事实+下一步→保存成功',
    Boolean(inc.note) && inc.problems.length === 0, JSON.stringify(inc.problems))
  check('V1 并集后事实 2 条', inc.note.facts.length === 2, JSON.stringify(inc.note && inc.note.facts))
  // 并集字段（死路/指针）不再假报缺失；剩余计划/状态快照按 D2 是「易变字段、整张替换」，
  // 本次没写就是真丢了，软提示保留是对的（V1 验收第 2 条对这两项的预期与 D2 冲突，取 D2）。
  const incWarnings = inc.warnings.join(' ')
  check('V1 死路/指针不再假报缺失',
    !incWarnings.includes('死路') && !incWarnings.includes('已读指针'), incWarnings)
  check('V1 并集带进来的字段确实在生效便签里',
    inc.note.deadEnds.includes('d1 因为 X') && inc.note.readPointers.includes('a.ts#L1'),
    JSON.stringify({ dead: inc.note.deadEnds, ptr: inc.note.readPointers }))
  check('V1 首次（无上一版）标记 first', inc.first === false
    && validateWrite({ action: 'write', task_goal: 'g', immediate_next_step: 't' }, cfg, lim).first === true)
  const droppedByReplace = validateWrite({
    action: 'write',
    mode: 'replace',
    task_goal: 'g',
    immediate_next_step: 'step three',
  }, cfg, lim, { previous: base })
  check('V1 replace 丢光事实→拒绝',
    droppedByReplace.note === null && droppedByReplace.problems.some((line) => line.includes('established_facts')),
    JSON.stringify(droppedByReplace.problems))

  // V4#4：合成 isError 的 write 不参与折叠（R1/D1 的前提）
  const syntheticRejected = [
    { seq: 200, type: 'tool/call', data: { name: 'handoff_note', callId: 'v1a', turn: 1, arguments: JSON.stringify({ action: 'write', task_goal: 'g', immediate_next_step: 't' }) } },
    { seq: 201, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'v1a', isError: true, content: [{ type: 'text', text: '未保存' }] } } },
  ]
  const rejectedFold = foldNote(syntheticRejected)
  check('V1 合成 isError 的 write 折叠跳过', rejectedFold.note === null && rejectedFold.revision === 0,
    `revision=${rejectedFold.revision}`)
  const acceptedThenRejected = foldNote([
    { seq: 202, type: 'tool/call', data: { name: 'handoff_note', callId: 'v1b', turn: 1, arguments: JSON.stringify({ action: 'write', task_goal: 'g', immediate_next_step: 't', established_facts: ['f'] }) } },
    { seq: 203, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'v1b', isError: false } } },
    ...syntheticRejected.map((event) => ({ ...event, seq: event.seq + 10 })),
  ])
  check('V1 被拒的写入不覆盖上一张、不计 revision',
    acceptedThenRejected.note?.taskGoal === 'g' && acceptedThenRejected.revision === 1,
    `revision=${acceptedThenRejected.revision}`)

  // V4#7 / V5（0.1.8）：并集超限 → 先自动归档最旧的旧条目，新写的内容保留；
  // 只有新写的内容自己就超限（归档也放不下）才拒绝。
  const fatBase = validateWrite({
    action: 'write',
    task_goal: 'g',
    immediate_next_step: 'step one',
    established_facts: ['x'.repeat(1500)],
  }, cfg, lim).note
  const overUnion = validateWrite({
    action: 'write',
    task_goal: 'g',
    immediate_next_step: 'step two',
    established_facts: ['y'.repeat(1500)],
  }, cfg, lim, { previous: fatBase })
  check('V5 并集超限→自动归档旧事实、新写的事实保留',
    Boolean(overUnion.note) && overUnion.problems.length === 0
      && overUnion.note.facts.length === 1 && overUnion.note.facts[0] === 'y'.repeat(1500)
      && overUnion.archived?.facts === 1 && overUnion.chars <= 3000,
    JSON.stringify({ problems: overUnion.problems, archived: overUnion.archived, chars: overUnion.chars }))
  check('V5 自动归档在 warnings 里说明', overUnion.warnings.some((line) => line.includes('自动归档')), JSON.stringify(overUnion.warnings))
  const hugeNew = validateWrite({
    action: 'write',
    task_goal: 'g',
    immediate_next_step: 'step',
    established_facts: ['a'.repeat(1400), 'b'.repeat(1400), 'c'.repeat(1400)],
  }, cfg, lim, { previous: fatBase })
  check('V5 新写内容自己超限→拒绝且给「事实摘要」与 replace 两条出路',
    hugeNew.note === null && hugeNew.problems[0].includes('超过上限')
      && hugeNew.problems[0].includes('事实摘要') && hugeNew.problems[0].includes('mode:"replace"')
      && hugeNew.problems[0].includes('仍放不下'),
    hugeNew.problems[0])

  // 折叠一致性：带 archiveCap 的折叠与写入用同一套自动归档（工具报告的结果 = 从日志折叠的结果）。
  const capLog = [
    { seq: 300, type: 'tool/call', data: { name: 'handoff_note', callId: 'v5a', turn: 1, arguments: JSON.stringify({ action: 'write', task_goal: 'g', immediate_next_step: 'step one', established_facts: ['x'.repeat(1500)] }) } },
    { seq: 301, type: 'tool/result', data: { turn: 1, message: { toolCallId: 'v5a', isError: false } } },
    { seq: 302, type: 'tool/call', data: { name: 'handoff_note', callId: 'v5b', turn: 2, arguments: JSON.stringify({ action: 'write', task_goal: 'g', immediate_next_step: 'step two', established_facts: ['y'.repeat(1500)] }) } },
    { seq: 303, type: 'tool/result', data: { turn: 2, message: { toolCallId: 'v5b', isError: false } } },
  ]
  const foldedCap = foldNote(capLog, { archiveCap: 3000 })
  check('V5 带 archiveCap 折叠：旧事实归档、新事实保留',
    Boolean(foldedCap.note) && foldedCap.note.facts.length === 1 && foldedCap.note.facts[0] === 'y'.repeat(1500),
    JSON.stringify(foldedCap.note && foldedCap.note.facts.map((f) => f.slice(0, 1))))
  check('V5 不传 archiveCap 时折叠保持旧行为（两条事实都在）',
    foldNote(capLog).note.facts.length === 2)
}

// --- V2 goal 提醒只念一次、且不遮蔽水位/滚动提醒 ---------------------------
{
  const goalState = { note: { goalDone: true, facts: ['f'] }, revision: 1, updatedTurn: 9 }
  // 第 1 轮：goalPending 命中 → goalCompleted=true
  check('V2 第一次念 goal', reminderKind({ state: goalState, ratio: 0.2, config: cfg, turn: 10, goalCompleted: true }) === 'goal')
  // 念完清位后（goalPending 已清）→ goalCompleted=false，同一状态不再念 goal
  check('V2 念过之后不再念', reminderKind({ state: goalState, ratio: 0.2, config: cfg, turn: 11, goalCompleted: false }) !== 'goal')
  // 水位/滚动优先：goal 待念也压不住 pressure / stale
  check('V2 goal 不遮蔽 pressure',
    reminderKind({ state: goalState, ratio: 0.9, config: cfg, turn: 10, goalCompleted: true }) === 'pressure')
  check('V2 goal 不遮蔽 stale',
    reminderKind({ state: { ...goalState, updatedTurn: 1 }, ratio: 0.7, config: cfg, turn: 20, goalCompleted: true }) === 'stale')
  // 响过一次后水位抬到阈值 → pressure 能恢复
  check('V2 响过后 pressure 能恢复',
    reminderKind({ state: goalState, ratio: 0.85, config: cfg, turn: 12, goalCompleted: false }) === 'pressure')
  check('V2 无便签仍先判 urgent',
    reminderKind({ state: { note: null }, ratio: 0.65, config: cfg, turn: 2, goalCompleted: true }) === 'urgent')
}

// --- V4 其余回归：折叠不因窗口变、渲染顺序、KV 稳定 ----------------
{
  const sameEvents = [
    { seq: 210, type: 'tool/call', data: { name: 'handoff_note', callId: 'w1', turn: 1, arguments: JSON.stringify({ action: 'write', task_goal: 'g', immediate_next_step: 't', established_facts: ['f'] }) } },
  ]
  // foldNote 已不收容量参数：传不传、传多大都折出同一张（R1 回归）
  check('V4 同一事件在 24K / 8K 下都折出便签',
    Boolean(foldNote(sameEvents).note) && Boolean(foldNote(sameEvents, { maxChars: 8000 }).note))
  check('V4 折叠结果与窗口无关',
    JSON.stringify(foldNote(sameEvents).note) === JSON.stringify(foldNote(sameEvents, { maxChars: 24000 }).note))

  const trimCfgV4 = normalizeConfig({ maxNoteChars: 1400 })
  const longV4 = validateWrite({
    action: 'write',
    task_goal: '长任务目标',
    immediate_next_step: 'run the next command',
    established_facts: Array.from({ length: 8 }, (_, i) => `fact-${i}-` + 'z'.repeat(40)),
    dead_ends: Array.from({ length: 8 }, (_, i) => `dead-${i}-` + 'y'.repeat(40)),
  }, trimCfgV4, { maxChars: 1400, label: '上限 1400 字' }).note
  const trimmed = renderNote(longV4, { maxChars: 1400, revision: 1, updatedSeq: 1 })
  const factLines = (trimmed.match(/fact-\d/g) || []).length
  const deadLines = (trimmed.match(/dead-\d/g) || []).length
  check('V4 超长渲染段首四行完整', trimmed.startsWith('## 便签纸 · 交接快照')
    && trimmed.includes('不是新的用户消息') && trimmed.includes('按下方指针回捞归档'))
  check('V4 超长渲染 facts 保留不少于 dead', factLines >= deadLines, `facts=${factLines} dead=${deadLines}`)

  const kvA = normalizeWrite({ action: 'write', task_goal: 'g', immediate_next_step: 'x', established_facts: ['f'], state_snapshot: { b: 2, a: 1 } })
  const kvB = normalizeWrite({ action: 'write', task_goal: 'g', immediate_next_step: 'x', established_facts: ['f'], state_snapshot: ['b=2', 'a=1'] })
  check('V4 KV 与数组两种写法归一', kvA.note.stateSnapshot.join() === 'a=1,b=2' && kvB.note.stateSnapshot.join() === 'b=2,a=1')
  check('V4 KV 顺序稳定（两次一致）',
    normalizeWrite({ action: 'write', task_goal: 'g', immediate_next_step: 'x', established_facts: ['f'], state_snapshot: { b: 2, a: 1 } }).note.stateSnapshot.join() === 'a=1,b=2')
}


// --- W：换窗重建清单（设计 §6.1 装配：原始任务 / 便签 / 上一轮回复 / 归档指针）-----
{
  const note = validateWrite(JSON.parse(write()), cfg, lim).note
  const built = assembleRebuild({
    note,
    firstUserText: '把登录页改成新设计，别动后端',
    lastReply: '登录页已经换好组件，测试还没跑。',
    archivePointer: 'dsh-session:ses_x#seq=1234',
    sessionId: 'ses_x',
  })
  check('W 重建段有装配说明（不是新指令）',
    built.startsWith('## 换窗后的续做说明') && built.includes('不是新的用户消息'))
  check('W 说明便签在系统提示里（不重复抄整张便签）',
    built.includes('系统提示') && !built.includes('## 便签纸 · 交接快照'))
  check('W 带原始任务', built.includes('原始任务：把登录页改成新设计'))
  check('W 带上一轮最后回复原文', built.includes('上一轮最后回复（原文）') && built.includes('测试还没跑'))
  check('W 带归档指针', built.includes('dsh-session:ses_x#seq=1234'))
  check('W 带便签里的回捞指针', built.includes('src/login.tsx#L1-L80'))
  check('W 同一输入两次一致（确定性）',
    assembleRebuild({ note, firstUserText: 'a', lastReply: 'b', archivePointer: 'p' })
      === assembleRebuild({ note, firstUserText: 'a', lastReply: 'b', archivePointer: 'p' }))

  const noNote = assembleRebuild({ note: null, firstUserText: '原始任务一句话', lastReply: '回复', sessionId: 'ses_y' })
  check('W 没便签时明说要先写一张', noNote.includes('还没有交接便签'))
  check('W 没便签时用最早的用户原话当原始任务', noNote.includes('原始任务：原始任务一句话'))
  check('W 没归档指针时退回会话日志', noNote.includes('dsh-session:ses_y'))

  const tight = assembleRebuild({
    note,
    firstUserText: 'x'.repeat(2000),
    lastReply: 'y'.repeat(2000),
    archivePointer: 'dsh-session:ses_x#seq=9',
    maxChars: 700,
  })
  check('W 预算紧时先删上一轮回复', !tight.includes('上一轮最后回复（原文）'), `len=${tight.length}`)
  check('W 预算紧时段首四行仍在', tight.startsWith('## 换窗后的续做说明') && tight.includes('不是新的用户消息'))
  check('W 段长受预算约束', tight.length <= 760, `len=${tight.length}`)

  const messages = [
    { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '旧的压缩检查点' }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '真正的原始任务' }] },
    { role: 'assistant', content: [{ type: 'text', text: '中间回复' }] },
    { role: 'assistant', content: [{ type: 'text', text: '最后一条回复' }] },
  ]
  check('W firstUserText 跳过压缩检查点', firstUserText(messages) === '真正的原始任务', firstUserText(messages))
  check('W lastAssistantText 取最后一条文本', lastAssistantText(messages) === '最后一条回复')
  check('W 空输入不抛异常', firstUserText(null) === '' && lastAssistantText(undefined) === '')
}


// --- 审计修复：假指路（便签不在系统提示时附全文）与提醒退避 -------------------
{
  const note = validateWrite(JSON.parse(write()), cfg, lim).note

  const inPrompt = assembleRebuild({ note, archivePointer: 'dsh-session:s#seq=1', maxChars: 2000 })
  check('修 假指路：默认不重复抄便签', !inPrompt.includes('## 便签纸 · 交接快照'))
  const notInPrompt = assembleRebuild({
    note,
    archivePointer: 'dsh-session:s#seq=1',
    maxChars: 2000,
    noteInSystemPrompt: false,
  })
  check('修 假指路：便签不在系统提示时真的附全文',
    notInPrompt.includes('## 便签纸 · 交接快照')
    && notInPrompt.includes('把登录页改成新设计')
    && notInPrompt.includes('跑 npx playwright test login.spec.ts'),
    notInPrompt.slice(0, 200))
  check('修 假指路：文案不再只说「见下方」而不给内容',
    notInPrompt.includes('全文见下方'))
  const tinyNote = assembleRebuild({ note, maxChars: 700, noteInSystemPrompt: false, lastReply: 'y'.repeat(500) })
  check('修 假指路：预算紧时保便签、先删上一轮回复',
    tinyNote.includes('## 便签纸 · 交接快照') && !tinyNote.includes('上一轮最后回复（原文）'))

  check('退避：0 次未响应=基础冷却', reminderCooldown(cfg, 0, false) === 2)
  check('退避：2 次仍是基础', reminderCooldown(cfg, 2, false) === 2)
  check('退避：3 次拉长一档', reminderCooldown(cfg, 3, false) === 4)
  check('退避：6 次再拉长', reminderCooldown(cfg, 6, false) === 6)
  check('退避：封顶 12 轮', reminderCooldown(cfg, 999, false) === 12)
  check('退避：高水位/收尾不退避', reminderCooldown(cfg, 9, true) === 2)

  const staleStateV = { ...folded, updatedTurn: 1 }
  const quiet = String(reminderFor({ state: staleStateV, ratio: 0.7, config: cfg, turn: 12, goalCompleted: false }))
  check('退避：少量未响应不啰嗦', !quiet.includes('连续'))
  const noisy = String(reminderFor({ state: staleStateV, ratio: 0.7, config: cfg, turn: 12, goalCompleted: false, unanswered: 4 }))
  check('退避：连续未响应时说明节奏', noisy.includes('连续 4 次提醒未写'))
  check('退避：说明里保留「水位仍会提醒」', noisy.includes('上下文到水位仍会提醒'))
}

// --- 便签闸门（requireNote，参考 dsh-notes-context「没笔记不许压」）----------------
{
  check('闸门：默认不开时直接放行',
    decideNoteGate({ requireNote: false, hasNote: false, skips: 0 }).action === 'pass')
  check('闸门：开着但已有便签也放行',
    decideNoteGate({ requireNote: true, hasNote: true, skips: 2 }).action === 'pass')
  const first = decideNoteGate({ requireNote: true, hasNote: false, skips: 0, maxSkips: 3 })
  check('闸门：无便签先推迟一次', first.action === 'defer' && first.skips === 1 && first.max === 3)
  const third = decideNoteGate({ requireNote: true, hasNote: false, skips: 2, maxSkips: 3 })
  check('闸门：推迟到第 3 次仍是 defer', third.action === 'defer' && third.skips === 3)
  const forced = decideNoteGate({ requireNote: true, hasNote: false, skips: 3, maxSkips: 3 })
  check('闸门：到上限强制放行（防不写→永不压缩）', forced.action === 'force')
  check('闸门：maxSkips 非法时回落到默认',
    decideNoteGate({ requireNote: true, hasNote: false, skips: 0, maxSkips: 'x' }).max === DEFAULT_REQUIRE_NOTE_MAX_SKIPS)
  check('闸门：放行时把推迟计数归零',
    decideNoteGate({ requireNote: true, hasNote: true, skips: 2 }).skips === 0)
  // 0.1.1：已接近/超过上限（含 context-overflow 恢复）不再推迟，否则把超限会话卡死。
  check('闸门：接近上限时有便签也放行（不推迟）',
    decideNoteGate({ requireNote: true, hasNote: false, skips: 0, nearLimit: true }).action === 'pass')
  check('闸门：接近上限时连推迟计数都不留',
    decideNoteGate({ requireNote: true, hasNote: false, skips: 2, nearLimit: true }).skips === 0)
  check('闸门：不接近上限才推迟',
    decideNoteGate({ requireNote: true, hasNote: false, skips: 0, nearLimit: false }).action === 'defer')
}

// --- 0.1.8：超预算裁剪从最旧删（新事实/新死路优先保留）----------------------
{
  const newestFacts = {
    ...folded.note,
    constraints: [], changes: [], deadEnds: [], nextPlan: [], readPointers: [], stateSnapshot: [],
    facts: Array.from({ length: 8 }, (_, i) => `fact-${i}-` + 'z'.repeat(90)),
  }
  const rf = renderNote(newestFacts, { maxChars: 650, revision: 2, updatedSeq: 50, archivePointer: 'dsh-session:s#seq=50' })
  check('裁剪删最旧：最新事实保留、最旧事实被省略并注明归档',
    rf.includes('fact-7') && !rf.includes('fact-0') && rf.includes('另有'), rf.slice(0, 420))
  const newestDead = {
    ...folded.note,
    constraints: [], changes: [], nextPlan: [], readPointers: [], stateSnapshot: [],
    facts: ['保留事实'],
    deadEnds: Array.from({ length: 6 }, (_, i) => `dead-${i}-` + 'y'.repeat(90)),
  }
  const rd = renderNote(newestDead, { maxChars: 650, revision: 2, updatedSeq: 51, archivePointer: 'dsh-session:s#seq=51' })
  check('裁剪删最旧：最新死路保留、最旧死路被省略', rd.includes('dead-5') && !rd.includes('dead-0'), rd.slice(0, 420))
  check('裁剪删最旧：段首四行仍在', rf.startsWith('## 便签纸 · 交接快照') && rd.startsWith('## 便签纸 · 交接快照'))
}

// --- 0.1.8：提醒收窄（轮次地板 + 后台 preset 跳过）---------------------------
{
  const floorCfg = normalizeConfig({})
  check('提醒地板：默认 0.75、后台跳过列表可配',
    floorCfg.remindTurnFloor === 0.75 && Array.isArray(floorCfg.remindSkipPresets) && floorCfg.remindSkipPresets.length === 0)
  check('提醒地板：remindSkipPresets 解析数组/逗号串并去重',
    JSON.stringify(normalizeConfig({ remindSkipPresets: ['fishbowl-town', ' fishbowl-town ', 'x'] }).remindSkipPresets) === JSON.stringify(['fishbowl-town', 'x'])
      && JSON.stringify(normalizeConfig({ remindSkipPresets: 'a, b' }).remindSkipPresets) === JSON.stringify(['a', 'b']))
  const noNote = { note: null, revision: 0, updatedTurn: 0 }
  const noteState = { note: { ...folded.note, facts: ['f'] }, revision: 1, updatedTurn: 1 }
  check('提醒地板：无便签轮次够但水位在地板下→不提醒', reminderKind({ state: noNote, ratio: 0.59, config: floorCfg, turn: 9, goalCompleted: false }) === null)
  check('提醒地板：有便签久未更新但水位在地板下→不提醒（短会话不再被滚轮催）',
    reminderKind({ state: noteState, ratio: 0.59, config: floorCfg, turn: 20, goalCompleted: false }) === null)
  check('提醒地板：到阈值仍照常 pressure', reminderKind({ state: noteState, ratio: 0.8, config: floorCfg, turn: 20, goalCompleted: false }) === 'pressure')
  check('提醒地板：无便签近水位仍 urgent', reminderKind({ state: noNote, ratio: 0.61, config: floorCfg, turn: 2, goalCompleted: false }) === 'urgent')
  check('提醒地板：可关（0 = 旧行为）',
    reminderKind({ state: noteState, ratio: 0.2, config: normalizeConfig({ remindTurnFloor: 0 }), turn: 20, goalCompleted: false }) === 'stale')
}

// --- 0.1.8：便签闸门在 compactIfNeeded 入口拦截（不抛错、不计宿主失败）-------
{
  const BaseProto = Object.getPrototypeOf(HandoffWindowEngine.prototype)
  const originalCompact = BaseProto.compactIfNeeded
  let calls = 0
  BaseProto.compactIfNeeded = async function () { calls += 1; return { ok: true } }
  try {
    const makeEngine = (tokens) => {
      const engine = Object.create(HandoffWindowEngine.prototype)
      engine.windowConfig = { maxChars: 2000, noteInSystemPrompt: true, requireNote: true, requireNoteMaxSkips: 3 }
      engine.noteSkips = new WeakMap()
      engine.telemetry = { assemblies: 0, lastChars: 0, lastAt: 0, noteDefers: 0, noteForced: 0 }
      engine.ctx = {
        tokenMeter: { contextPressure: () => ({ pressureTokens: tokens, contextWindow: 1000 }) },
        logger: { warn() {}, info() {}, debug() {}, error() {} },
      }
      return engine
    }
    const signal = new AbortController().signal
    const emptySession = { id: 'gate_s', events: [] }
    const engine = makeEngine(100)
    const agent = { session: emptySession }
    for (let i = 1; i <= 3; i += 1) {
      calls = 0
      const r = await engine.compactIfNeeded(agent, 'pressure', signal)
      check(`闸门：第 ${i} 次无便签自动水位压缩→跳过（返回 null、不调宿主、不抛错）`, r === null && calls === 0, `calls=${calls} r=${JSON.stringify(r)}`)
    }
    calls = 0
    const forced = await engine.compactIfNeeded(agent, 'pressure', signal)
    check('闸门：跳过 3 次后第 4 次照常压缩（不再靠抛错，宿主也不会先暂停）',
      calls === 1 && forced && forced.ok === true, `calls=${calls}`)
    check('闸门：计数清空并记下跳过 3 次 / 强制放行 1 次',
      (engine.noteSkips.get(emptySession) || 0) === 0 && engine.telemetry.noteForced === 1 && engine.telemetry.noteDefers === 3,
      JSON.stringify(engine.telemetry))
    // 补写便签后恢复自动压缩
    const noteSession = {
      id: 'gate_n',
      events: [{ seq: 1, type: 'tool/call', data: { name: 'handoff_note', callId: 'g1', turn: 1, arguments: JSON.stringify({ action: 'write', task_goal: 'g', immediate_next_step: 'n', established_facts: ['f'] }) } }],
    }
    calls = 0
    await engine.compactIfNeeded({ session: noteSession }, 'pressure', signal)
    check('闸门：补写便签后自动压缩恢复（直接交给宿主）', calls === 1, `calls=${calls}`)
    // 接近上限（≥95%）时不跳过
    const near = makeEngine(960)
    calls = 0
    await near.compactIfNeeded({ session: { id: 'gate_near', events: [] } }, 'pressure', signal)
    check('闸门：水位 ≥95% 时无便签也直接压（不跳过）', calls === 1)
    // context-overflow 恢复不走闸门
    const ov = makeEngine(100)
    calls = 0
    await ov.compactIfNeeded({ session: { id: 'gate_ov', events: [] } }, 'context-overflow', signal)
    check('闸门：context-overflow 恢复不走闸门（直接压）', calls === 1)
    // summarize 本身不再抛闸门错：无便签时返回退化重建段
    const plain = makeEngine(100)
    const sum = await plain.summarize({}, { session: { id: 'gate_sum', events: [], deriveMessages: () => [] } }, signal)
    check('summarize 无便签不再抛错（返回退化重建段）',
      Boolean(sum && Array.isArray(sum.summary) && sum.provider === 'handoff-window')
        && String(sum.summary[0] && sum.summary[0].text).includes('还没有交接便签'))
    check('summarize 的 provider/model 哨兵不变', sum.model === 'note-assembly')
  } finally {
    BaseProto.compactIfNeeded = originalCompact
  }
}

// --- 0.1.8：敏感信息（写入强提示、导出隐去）----------------------------------
{
  const dirty = {
    action: 'write',
    task_goal: '配置机器人',
    immediate_next_step: '登录后台',
    established_facts: ['WebUI 密码：qwerty12345', 'api_key=sk-abcdefghijklmnopqrstuvwxyz', 'token: ghijklmnopqrstuvwxyz'],
    state_snapshot: ['qq_token=ABCDEF123456'],
  }
  const scan = scanSensitive(dirty)
  check('敏感扫描：命中密码/令牌/密钥前缀', scan.count >= 4 && (scan.kinds.password || 0) >= 1 && (scan.kinds['key-prefix'] || 0) >= 1, JSON.stringify(scan))
  const clean = scanSensitive({ task_goal: '改登录页', established_facts: ['src/login.tsx#L1-L20'] })
  check('敏感扫描：普通便签不误报', clean.count === 0, JSON.stringify(clean))
  const written = validateWrite(dirty, cfg, lim)
  check('敏感写入：不阻止保存，但 warnings 有强提示',
    Boolean(written.note) && written.warnings.some((line) => line.includes('疑似敏感信息')), JSON.stringify(written.warnings))
  const payload = exportNote(written.note)
  const red = redactSensitiveNote(payload)
  const json = JSON.stringify(red.note)
  check('敏感导出：隐去密码/令牌/密钥并计数',
    red.count >= 3 && json.includes('[已隐去') && !json.includes('qwerty12345')
      && !json.includes('sk-abcdefghijklmnopqrstuvwxyz') && !json.includes('ghijklmnopqrstuvwxyz'),
    JSON.stringify({ count: red.count, kinds: red.kinds }))
  const cleanNote = validateWrite(JSON.parse(write()), cfg, lim).note
  check('敏感导出：普通便签原样导出（不误伤）',
    JSON.stringify(redactSensitiveNote(exportNote(cleanNote)).note) === JSON.stringify(exportNote(cleanNote)))
  const warn = sensitiveWarning(scan)
  check('敏感提示行给出类别与处置建议', warn.includes('密码') && warn.includes('凭据') && warn.includes('会话日志'), warn.slice(0, 80))
  check('autoArchiveNote 纯函数：只丢旧条目、至少留一条事实', (() => {
    const fresh = 'new-1-' + 'y'.repeat(200)
    const next = { taskGoal: 'g', immediateNextStep: 'n', constraints: [], facts: ['old-1-' + 'x'.repeat(200), 'old-2-' + 'x'.repeat(200), fresh], changes: [], deadEnds: [], nextPlan: [], readPointers: [], stateSnapshot: [] }
    const out = autoArchiveNote({ next, givenFields: new Set(), provided: { facts: [fresh] }, cap: 400 })
    return out.note.facts.includes(fresh) && !out.note.facts.includes('old-1-' + 'x'.repeat(200)) && out.note.facts.length >= 1 && out.total >= 1 && out.chars <= 400
  })())
}

// --- 0.1.9：分类库（跨会话继承：做过的 / 失败总结）---------------------------
{
  const entry = (kind, text, extra = {}) => ({
    kind,
    text,
    project: 'default-workspace',
    projectPath: 'C:\\Users\\Administrator\\Documents\\deepseek-harness\\default-workspace',
    sessionId: 'session-a',
    seq: 10,
    noteId: '',
    at: 1000,
    ...extra,
  })
  const lib = emptyLibrary()
  const r1 = upsertEntries(lib, [
    entry('done', '0.1.8 修复：闸门改 compactIfNeeded 跳过', { status: 'verified', sessionId: 'session-a', seq: 10, at: 1000 }),
    entry('fail', '不要在 summarize() 抛错做闸门（maxPressureFailures=3 会先停自动压缩）', { sessionId: 'session-a', seq: 10, at: 1000 }),
  ], { maxEntries: 400, at: 1000 })
  check('分类库：采集条目（做过的 + 失败总结）', r1.added === 2 && lib.entries.length === 2)
  const r2 = upsertEntries(lib, [entry('done', '0.1.8 修复：闸门改 compactIfNeeded 跳过', { status: 'verified', sessionId: 'session-b', seq: 20, at: 2000 })], { maxEntries: 400, at: 2000 })
  const same = lib.entries.find((e) => e.kind === 'done')
  check('分类库：跨会话同一条目合并去重（不重复，seen 累加）',
    r2.added === 0 && r2.updated === 1 && same.seen === 2 && same.sessionId === 'session-b' && same.seq === 20, JSON.stringify(same))
  upsertEntries(lib, [entry('done', 'yixi 语音池修复', { status: 'verified', project: 'yixi', projectPath: 'C:\\yixi', sessionId: 'session-y', seq: 5, at: 1500 })], { maxEntries: 400, at: 1500 })
  const stats = libraryStats(lib)
  check('分类库：按项目分类统计',
    stats.total === 3 && stats.kinds.done === 2 && stats.kinds.fail === 1
      && stats.projects['default-workspace'].total === 2 && stats.projects.yixi.total === 1, JSON.stringify(stats))
  check('分类库：statsLine 含三态与项目',
    libraryStatsLine(stats).includes('做过的 2 条') && libraryStatsLine(stats).includes('失败总结 1 条') && libraryStatsLine(stats).includes('default-workspace 2'))

  const hits = searchEntries(lib, { query: '闸门 抛错', limit: 5 })
  check('分类库：搜索命中做过的 + 失败总结（中文部分匹配）',
    hits.length === 2 && hits.some((h) => h.kind === 'fail') && hits.some((h) => h.kind === 'done'), JSON.stringify(hits.map((h) => h.kind)))
  check('分类库：搜索按 kind 过滤',
    searchEntries(lib, { query: '闸门', kind: 'fail' }).length === 1 && searchEntries(lib, { query: '闸门', kind: 'done' }).length === 1)
  check('分类库：搜索按 project 过滤（不串项目）',
    searchEntries(lib, { query: '语音池', project: 'yixi' }).length === 1 && searchEntries(lib, { query: '语音池', project: 'default-workspace' }).length === 0)
  check('分类库：list 最近的在前', listEntries(lib, { limit: 1 })[0].sessionId === 'session-b')

  const digest = buildDigest(lib, { project: 'default-workspace', maxChars: 1200 })
  check('分类库摘要：带标题与项目', digest.startsWith('## 便签纸 · 分类库') && digest.includes('项目：default-workspace') && digest.includes('handoff_library'))
  check('分类库摘要：含做过的与失败总结且在预算内',
    digest.includes('做过的') && digest.includes('失败总结') && digest.includes('闸门') && digest.length <= 1200, `len=${digest.length}`)
  check('分类库摘要：排除当前会话（只继承往期）',
    !buildDigest(lib, { project: 'default-workspace', excludeSession: 'session-b' }).includes('0.1.8 修复'),
    buildDigest(lib, { project: 'default-workspace', excludeSession: 'session-b' }))
  check('分类库摘要：其它项目不串、空项目不注入', !digest.includes('语音池') && buildDigest(lib, { project: 'nope' }) === '')

  const many = emptyLibrary()
  upsertEntries(many, Array.from({ length: 20 }, (_, i) => entry('done', `做过的第${i}条：` + '很长的说明'.repeat(20), { status: 'verified', seq: i + 1, at: 1000 + i })), { maxEntries: 400, at: 1500 + 20 })
  const tinyDigest = buildDigest(many, { project: 'default-workspace', maxChars: 500 })
  check('分类库摘要：预算 500 不超 500 并注明还有更多',
    tinyDigest.length <= 500 && (tinyDigest.includes('另有') || tinyDigest.includes('截断')), `len=${tinyDigest.length}`)

  const cap = emptyLibrary()
  upsertEntries(cap, Array.from({ length: 6 }, (_, i) => entry('done', `cap-${i}-` + 'x'.repeat(20), { status: 'unverified', seq: i, at: 1000 + i })), { maxEntries: 3, at: 3000 })
  check('分类库：超过 maxEntries 保留最近的条目',
    cap.entries.length === 3 && cap.entries.every((e) => ['cap-3', 'cap-4', 'cap-5'].some((p) => e.text.startsWith(p))),
    JSON.stringify(cap.entries.map((e) => e.text.slice(0, 5))))

  const fromNote = entriesFromNote(
    { changes: [{ what: '改了 A 文件', status: 'verified' }, { what: '改了 B 文件', status: 'failed' }], deadEnds: ['试过 X 不行，因为 Y'] },
    { project: 'default-workspace', sessionId: 's', seq: 9, at: 123 },
  )
  check('分类库：entriesFromNote 把 changes 映成做过的（含失败态）、dead_ends 映成失败总结',
    fromNote.length === 3 && fromNote[0].kind === 'done' && fromNote[1].status === 'failed' && fromNote[2].kind === 'fail')

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hn-lib-'))
  const file = path.join(tmpDir, 'library.json')
  const store = createLibraryStore({ filePath: file, maxEntries: 50 })
  const rec = store.record(
    { changes: [{ what: '持久化一条做过的记录', status: 'verified' }], deadEnds: ['持久化一条失败总结'] },
    { project: 'default-workspace', projectPath: 'C:\\x\\default-workspace', sessionId: 'session-a', seq: 7, at: 5000 },
  )
  check('分类库：store.record 落盘成功', rec.added === 2 && fs.existsSync(file), JSON.stringify(rec))
  // 回归：实时写入传的是 camelCase 便签（taskGoal/noteId/goalDone/readPointers/constraints），任务卡标题与文件位置不能丢。
  const liveRec = store.record(
    {
      taskGoal: '修登录页：别动后端',
      noteId: 'live-task',
      goalDone: false,
      changes: [{ what: '改了 note.js 的 X', status: 'verified' }],
      deadEnds: [],
      readPointers: ['lib/handoff.js#L1-L9'],
      constraints: [],
    },
    { project: 'default-workspace', projectPath: 'C:\\x\\default-workspace', sessionId: 'session-live', seq: 8, at: 6000 },
  )
  const liveTask = store.tasks({ project: 'default-workspace', query: '修登录页' })[0]
  check('分类库：实时 record 传 camelCase 便签 → 任务卡标题/文件/状态正确',
    liveRec.task && liveTask && liveTask.title.startsWith('修登录页') && liveTask.status === 'active'
      && liveTask.files.includes('note.js') && liveTask.files.includes('lib/handoff.js') && liveTask.noteId === 'live-task',
    JSON.stringify(liveTask))
  store.record(
    { taskGoal: '修登录页：别动后端', noteId: 'live-task', goalDone: true, changes: [{ what: '改了 note.js 的 X', status: 'verified' }], deadEnds: [] },
    { project: 'default-workspace', sessionId: 'session-live', seq: 9, at: 7000 },
  )
  check('分类库：goalDone → 任务卡已完成', store.tasks({ project: 'default-workspace', query: '修登录页' })[0].status === 'done')
  const store2 = createLibraryStore({ filePath: file, maxEntries: 50 })
  check('分类库：新进程（新 store）读到库', store2.stats().total === 3 && store2.search({ query: '持久化' }).length === 2)
  saveLibrary(file, loadLibrary(file))
  check('分类库：文件被外部更新后自动重读', store2.stats().total === 3)
  fs.writeFileSync(file, '{broken', 'utf8')
  check('分类库：库文件损坏→当空库不抛异常', createLibraryStore({ filePath: file }).stats().total === 0)
  fs.rmSync(tmpDir, { recursive: true, force: true })

  check('分类库：默认路径 $DSH_HOME/handoff-note/library.json',
    defaultLibraryFile({ DSH_HOME: 'C:\\home\\.dsh' }, 'C:\\Users\\x') === path.join('C:\\home\\.dsh', 'handoff-note', 'library.json'))
  check('分类库：cwd → 项目名',
    projectOfCwd('C:\\Users\\Administrator\\Documents\\deepseek-harness\\default-workspace') === 'default-workspace'
      && projectOfCwd('C:\\yixi') === 'yixi' && projectOfCwd('') === '')
  const lcfg = normalizeConfig({})
  check('分类库：默认启用 + 摘要预算 1200 + 上限 1000',
    lcfg.libraryEnabled === true && lcfg.libraryDigestChars === 1200 && lcfg.libraryMaxEntries === 1000)
  check('分类库：默认只在还没有自己便签时注入摘要（写下便签后不带）',
    lcfg.libraryDigestOnlyWithoutNote === true && normalizeConfig({ libraryDigestOnlyWithoutNote: false }).libraryDigestOnlyWithoutNote === false)
  check('分类库：librarySkipPresets 解析',
    JSON.stringify(normalizeConfig({ librarySkipPresets: ['fishbowl-town'] }).librarySkipPresets) === JSON.stringify(['fishbowl-town']))

  // 摘要按最近出现排（「以前做过什么」默认看最近的往期条目；更早的用 search 查）。
  const ranked = emptyLibrary()
  upsertEntries(ranked, [
    entry('done', '较早做过的条目', { status: 'verified', sessionId: 's-old', seq: 1, at: 1000 }),
    entry('done', '最近做过的条目', { status: 'verified', sessionId: 's-new', seq: 2, at: 9000 }),
    entry('fail', '较早的失败总结', { sessionId: 's-old', seq: 3, at: 1000 }),
    entry('fail', '最近的失败总结', { sessionId: 's-new', seq: 4, at: 9000 }),
  ], { maxEntries: 50, at: 9500 })
  const rankedDigest = buildDigest(ranked, { project: 'default-workspace', maxDone: 1, maxFail: 1, maxChars: 1200 })
  check('分类库摘要：默认按最近挑（做过的与失败总结各一条）',
    rankedDigest.includes('最近做过的条目') && !rankedDigest.includes('较早做过的条目')
      && rankedDigest.includes('最近的失败总结') && !rankedDigest.includes('较早的失败总结'),
    rankedDigest)
  check('分类库搜索：能查到更早的条目（摘要外的靠 search）',
    searchEntries(ranked, { query: '较早 失败' }).some((h) => h.text === '较早的失败总结'))

  // --- 0.1.9 追加：任务归类卡（小便签标题 / 文件位置 / 结束归类）-------------
  const demoText = '改了 C:\\yixi\\dsh-yixi\\core\\townsleep.js 和 lib/handoff.js#L10-L20，还有 package.json；不是 0.1.9'
  const demoPaths = extractPaths(demoText)
  check('路径抽取：绝对路径 / 相对路径 / 文件名，不误报版本号',
    demoPaths.includes('C:\\yixi\\dsh-yixi\\core\\townsleep.js') && demoPaths.includes('lib/handoff.js')
      && demoPaths.includes('package.json') && !demoPaths.some((p) => p.includes('0.1.9')), JSON.stringify(demoPaths))
  const prosePaths = extractPaths('文件位置：tasks/task、ss/grep/systemctl、2.99/fab、q/near、-v/-V/-t/openssl、emptyLibrary/normalizeLibrary')
  check('路径抽取：不把散文里的斜杠/命令当文件位置', prosePaths.length === 0, JSON.stringify(prosePaths))
  const bracePaths = extractPaths('改了 C:/yixi/dsh-yixi/{core/townsleep.js、app.js、modules/timers.js、index.js} 这几个')
  check('路径抽取：展开 {a.js、b.js} 简写',
    bracePaths.length === 4 && bracePaths.includes('C:/yixi/dsh-yixi/core/townsleep.js') && bracePaths.includes('C:/yixi/dsh-yixi/app.js'),
    JSON.stringify(bracePaths))
  check('任务标题：取 task_goal 第一句并限长',
    titleOfNote({ taskGoal: '修复登录页；别动后端' }) === '修复登录页' && titleOfNote({ taskGoal: 'x'.repeat(80) }).length <= 44)

  const tlib = emptyLibrary()
  const t1 = upsertTaskFromNote(tlib, {
    noteId: 'task-a',
    taskGoal: '做 A 任务：改 x',
    changes: [{ what: '改 lib/a.js 的 X', status: 'verified' }, { what: '加 node.js 脚本', status: 'unverified' }],
    deadEnds: ['试过 Y 失败，因为 Z'],
    readPointers: ['lib/b.ts#L1-L20'],
  }, { project: 'default-workspace', projectPath: 'C:\\x\\default-workspace', sessionId: 'session-1', seq: 10, at: 1000 })
  check('任务卡：写入即建卡（标题/计数/文件/状态/来源）',
    tlib.tasks.length === 1 && t1.title.startsWith('做 A 任务') && t1.done === 2 && t1.fail === 1
      && t1.files.includes('lib/a.js') && t1.files.includes('lib/b.ts') && t1.status === 'active'
      && t1.lastSeq === 10 && t1.sessionId === 'session-1', JSON.stringify(t1))
  const t1b = upsertTaskFromNote(tlib, {
    noteId: 'task-a',
    taskGoal: '做 A 任务：改 x',
    changes: [{ what: '改 lib/a.js 的 X', status: 'verified' }],
    deadEnds: [],
    goalDone: true,
  }, { project: 'default-workspace', sessionId: 'session-1', seq: 12, at: 2000 })
  check('任务卡：同一任务多次写入合并（不新增卡；goal_done→已完成；计数更新）',
    tlib.tasks.length === 1 && t1b.id === t1.id && t1b.status === 'done' && t1b.done === 1 && t1b.fail === 0
      && t1b.files.includes('lib/a.js'), JSON.stringify(t1b))
  const t1c = upsertTaskFromNote(tlib, {
    noteId: 'task-a',
    taskGoal: '做 A 任务：改 x',
    changes: [{ what: '改 lib/a.js 的 X', status: 'verified' }],
    deadEnds: ['最终失败点'],
  }, { project: 'default-workspace', sessionId: 'session-1', seq: 15, at: 3000, closed: true })
  check('任务卡：clear（closed）→ 已结束，保留标题/计数/文件',
    tlib.tasks.length === 1 && t1c.status === 'closed' && t1c.closedAt === 3000 && t1c.fail === 1
      && t1c.title.startsWith('做 A 任务'), JSON.stringify(t1c))
  const t2 = upsertTaskFromNote(tlib, {
    taskGoal: '另一个任务：修 window.js',
    changes: [{ what: '改 window.js', status: 'verified' }],
    deadEnds: [],
  }, { project: 'default-workspace', sessionId: 'session-2', seq: 20, at: 4000 })
  check('任务卡：无 noteId 时按会话归类；不同任务各一张卡',
    tlib.tasks.length === 2 && t2.id !== t1.id && t2.title.startsWith('另一个任务'), JSON.stringify(tlib.tasks.map((t) => t.title)))
  check('任务卡：listTasks 最近在前 & 关键词过滤',
    listTasks(tlib, { project: 'default-workspace' })[0].id === t2.id && listTasks(tlib, { query: 'window.js' }).length === 1)
  check('任务卡：findTask 按 id 前缀 / 关键词、查不到返回 null',
    (() => {
      const byPrefix = findTask(tlib, { id: t1.id.slice(0, 6) })
      return Boolean(byPrefix) && byPrefix.id === t1.id && findTask(tlib, { query: '不存在的标题' }) === null
    })())
  check('任务卡：taskEntries 能取到该任务条目（做过的 / 失败总结）', (() => {
    const entries = taskEntries(tlib, t1, { limit: 5 })
    return Array.isArray(entries.done) && Array.isArray(entries.fail)
  })())
  check('任务卡：formatTaskLine 含状态/标题/计数/文件',
    formatTaskLine(t1c).includes('[已结束]') && formatTaskLine(t1c).includes('做过的 1 / 失败 1') && formatTaskLine(t1c).includes('lib/a.js'))

  const tasksDigest = buildTaskDigest(tlib, { project: 'default-workspace', maxChars: 1200 })
  check('任务标题摘要：带标题索引/项目/状态/计数/文件/id',
    tasksDigest.startsWith('## 便签纸 · 分类库（往期任务小便签') && tasksDigest.includes('先扫标题')
      && tasksDigest.includes('[已结束]') && tasksDigest.includes('做 A 任务') && tasksDigest.includes('做过的')
      && tasksDigest.includes('lib/a.js') && tasksDigest.includes(t1.id), tasksDigest)
  check('任务标题摘要：排除当前会话（自己）',
    !buildTaskDigest(tlib, { project: 'default-workspace', excludeSession: 'session-1' }).includes('做 A 任务')
      && buildTaskDigest(tlib, { project: 'default-workspace', excludeSession: 'session-1' }).includes('另一个任务'))
  check('任务标题摘要：空项目/无任务返回空串',
    buildTaskDigest(tlib, { project: 'nope' }) === '' && buildTaskDigest(emptyLibrary(), { project: 'default-workspace' }) === '')
  check('store.digest：有任务卡走任务标题摘要；store.closeTask 标记结束并落盘', (() => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hn-task-'))
    const f = path.join(tmp, 'library.json')
    const s = createLibraryStore({ filePath: f })
    const before = s.digest({ project: 'default-workspace' })
    s.record({
      noteId: '',
      taskGoal: '新任务摘要标题',
      changes: [{ what: '改 lib/x.js', status: 'verified' }],
      deadEnds: ['失败 Z'],
    }, { project: 'default-workspace', sessionId: 'sess-new', seq: 1, at: 100 })
    const after = s.digest({ project: 'default-workspace' })
    const closed = s.closeTask({
      noteId: '',
      taskGoal: '新任务摘要标题',
      changes: [{ what: '改 lib/x.js', status: 'verified' }],
      deadEnds: ['失败 Z'],
    }, { project: 'default-workspace', sessionId: 'sess-new', seq: 2, at: 200 })
    const again = createLibraryStore({ filePath: f })
    const task = again.tasks({ project: 'default-workspace' })[0]
    const statsAfter = again.stats()
    fs.rmSync(tmp, { recursive: true, force: true })
    return before === '' && after.includes('往期任务小便签') && after.includes('新任务摘要标题') && after.includes('lib/x.js')
      && closed && closed.status === 'closed' && task && task.status === 'closed' && task.closedAt === 200 && statsAfter.tasks === 1
  })())

  // --- 跨 DSH 版本兼容：上下文水位读取（0.2.3+ 用 contextPressure；0.1.0–0.2.2 只有 measure）---
  const modernSession = { id: 's-modern' }
  const modern = readPressureFromMeter(
    { contextPressure: () => ({ pressureTokens: 800, contextWindow: 1000 }), measure: () => { throw new Error('should not use measure') } },
    modernSession,
  )
  check('兼容：0.2.3+ 用 tokenMeter.contextPressure 读水位',
    modern && Math.abs(modern.ratio - 0.8) < 1e-9 && modern.window === 1000 && modern.source === 'contextPressure', JSON.stringify(modern))
  const oldSession = {
    id: 's-old',
    events: [
      { seq: 0, type: 'turn/start', data: {} },
      { seq: 1, type: 'request/context', data: { contextWindow: 1000 } },
      { seq: 2, type: 'user/message', data: {} },
    ],
  }
  const oldMeter = { measure: (session) => ({ totalTokens: session.id === 's-old' ? 800 : 500, surfaceTokens: 700 }) }
  const legacy = readPressureFromMeter(oldMeter, oldSession)
  check('兼容：0.1.0–0.2.2 用 measure() + 最近 request/context 的 contextWindow 读水位',
    legacy && Math.abs(legacy.ratio - 0.8) < 1e-9 && legacy.window === 1000 && legacy.source === 'measure', JSON.stringify(legacy))
  const headerOnly = readPressureFromMeter(oldMeter, { id: 's-header', events: [], requestHeader: () => ({ contextWindow: 2000 }) })
  check('兼容：旧宿主没有 request/context 事件时读请求头的 contextWindow',
    headerOnly && Math.abs(headerOnly.ratio - 0.25) < 1e-9 && headerOnly.window === 2000, JSON.stringify(headerOnly))
  check('兼容：旧宿主读不到 contextWindow 时返回 null（调用方按水位未知处理）',
    readPressureFromMeter(oldMeter, { id: 's-nowin', events: [] }) === null
      && readPressureFromMeter({}, { events: [] }) === null
      && readPressureFromMeter({ measure: () => { throw new Error('boom') } }, oldSession) === null)
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exitCode = failures === 0 ? 0 : 1
