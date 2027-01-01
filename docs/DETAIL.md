# 设计说明：便签纸（dsh-handoff-note）

便签纸是给 DeepSeek Harness 长程任务用的一行插件。它做两件事：

- **便签**：把任务状态写成一张结构化的便签，随每次请求带进系统提示，压缩也不会丢；
- **换窗**：上下文快满时，用便签拼出新的窗口，替换掉「调模型写摘要」那一步。

这篇文档讲它怎么工作、每个配置项管什么、有哪些边界。安装和使用看 [README](../README.md)。

## 1. 一次长任务里发生了什么

1. 干活过程中，模型在提醒下调用 `handoff_note` 写便签（也可以随时写）。
2. 便签从会话日志里折叠而来，不另存数据库。每条 `write` 的参数就是便签的内容。
3. 每次请求前，插件把当前便签渲染成一段系统提示（紧跟 goal 段之后）。
4. 上下文占用到 80% 时，换窗引擎触发压缩：最近 16% 的对话原样保留，其余替换成重建说明
   （原始任务、便签指针、回捞起点、归档指针、上一轮回复）。这一步不调用模型。
5. 新窗口里便签仍在系统提示里，模型从「下一步」继续；要更早的细节，按归档指针 `seq` 回捞。

## 2. 插件结构

这个包只注册**一行**插件（`cordis.patch.yml` 里 `id: handoff-note`，模块 `dsh-handoff-note`）：

| 文件 | 职责 |
| --- | --- |
| `index.js` | 入口：继承换窗引擎，构造时调用便签那一半的 `apply()` |
| `note.js` | 便签：工具 `handoff_note`、系统提示段、提醒、`/handoff` 命令 |
| `window.js` | 换窗：继承宿主 `BasicCompactionEngine`，只覆写 `summarize()`；工具 `handoff_window` |
| `lib/handoff.js` | 便签的纯函数：字段规范、折叠、校验、评分、渲染 |
| `lib/window.js` | 换窗的纯函数：重建清单装配、便签闸门决策 |
| `lib/library.js` | 分类库的纯函数 + 文件存取：条目/任务卡、路径抽取、标题索引摘要、去重/搜索 |
| `tools/backfill-library.mjs` | 回填历史会话的「做过的 / 失败总结」与任务卡进分类库 |

两半共用同一份 `config`（便签键 + 换窗键 + 宿主压缩引擎键）。`window.js` 会把便签/换窗自己的键挑出来，
其余交给宿主压缩引擎——宿主不认识的键会让这一行插件不激活（失败即显）。

换窗接管了 `ctx.compaction`，所以 bundle 的 patch 会同时停用宿主的 `compaction-basic`
（一个上下文只允许一个压缩实现）。

## 3. 便签字段

| 字段 | 说明 |
| --- | --- |
| `task_goal` | 原始任务目标与用户约束。必填。 |
| `constraints` | 硬约束：版本、路径、接口、风格要求。 |
| `established_facts` | 已确认事实：精确路径、命令、取值、报错原文。不写推测。 |
| `changes` | 已做改动，每条 `{what, status}`，`status` 为 `verified` / `unverified` / `failed`。 |
| `dead_ends` | 死路：试过但不要重试的方向 + 原因。 |
| `next_plan` | 剩余计划，有序、可执行。 |
| `immediate_next_step` | 恢复后第一个具体动作，落到命令、文件或对象上。必填。 |
| `read_pointers` | 已读范围与回捞指针：仓库相对路径 `#L1-L20`、`dsh-session:<会话>#seq=<序号>`。 |
| `state_snapshot` | 必须延续的运行状态与关键变量。字符串数组，或 KV 对象（写入时展开成 `k=v` 并按 key 排序）。 |
| `note_id` | 可选。稳定的任务编号，换窗后沿用同一个。 |

### 写入规则

**默认是「合并」，不是覆盖。**

- `constraints` / `established_facts` / `dead_ends` / `read_pointers`：与上一版取并集（旧的在前、去重）。
- `task_goal` / `changes` / `next_plan` / `immediate_next_step` / `state_snapshot` / `goal_done` / `note_id`：
  这次传了就整张替换，这次没传就沿用上一版；要清空某一整张字段，显式传空（如 `changes: []`）。
- `mode: "replace"`：整张替换，旧条目全部丢掉。若漏掉上一版的事实（缺 ≥2 条）或死路（缺 ≥1 条），
  会附带一条缩水警告，但仍正常保存。
- `mode: "merge"` 与默认同义（兼容旧调用）。

**校验分硬、软两级**（一律硬拦会让模型频繁重试）：

| 级别 | 字段 | 不满足会怎样 |
| --- | --- | --- |
| 硬 | `task_goal`、`immediate_next_step`、`established_facts`（至少一条） | 拒绝写入（工具返回 `isError`），不落状态 |
| 软 | `dead_ends`、`next_plan`、`read_pointers`、`state_snapshot` | 正常保存，结果里提示 `（完整性 N/7）缺：…` |
| 容量 | 整张便签 ≤ 当前有效上限 `min(maxNoteChars, 窗口 × maxNoteRatio)` | 先自动归档最旧的旧条目（见下）；仍放不下才拒绝写入，提示先做「事实摘要」（合并同类、细节改指针）再写，或用 `mode:"replace"` |

完整性按**写完之后实际生效的便签**（合并结果）来判，不是按这次传的参数——否则只写新增的增量更新会被误判缺字段。

**首次写入**（还没有上一版）允许没有事实（`allowEmptyFirstFacts`，默认 `true`）：研究/规划刚起步时本来就没有事实，
这时结果里会多一句「起始便签」提示；便签一旦存在，合并结果仍无事实就照旧拒绝。

`read_pointers` 里如果全是自由文本（既没有 `#L`、也没有 `seq=`、也没有路径分隔符），会提示「指针看起来不可回捞」，但仍然保存。

容量按合并后的整张便签算。长任务后期并集一定会变长——**合并超上限时先自动归档最旧的旧条目**：按
「状态快照 → 已读指针 → 剩余计划 → 约束 → 已做改动 → 死路 → 已确认事实」的顺序，只丢**最旧、且不是这次新写进去的**条目，
直到放得下；已确认事实至少留一条，这次 write 显式给出的内容不动。旧条目仍在会话日志里（归档指针可回捞），
结果里会写明归档了哪几类各多少条，并给出上一版写入点的归档指针。自动归档用与校验相同的纯函数
`autoArchiveNote`，写带 `archiveCap` 的折叠也走同一规则——所以「工具说保存了什么」与「从日志折叠出来的便签」一致。
只有新写的内容本身（加上自动归档后仍）超限时才整体拒绝；被拒的调用不落状态、不参与折叠。

## 4. 便签存在哪、怎么读出来

DSH 不允许插件往会话里追加新类型的事件，所以插件不另存数据库，也不维护易失的内存状态：
每次读状态，都是把会话日志里本工具的调用参数按顺序折叠成当前便签。

- 会话日志是唯一真相；从日志重放、恢复会话，便签是同一张。
- 校验不通过的那次调用返回 `isError`，折叠时跳过，不会留下半张便签。
- DSH 在工具真正执行前就先把 `tool/call` 写进日志，所以工具读状态时会忽略正在执行的这一次
  （`clear` 因此能看到清空前的便签，而不是先把自己清掉）。
- 便签写入点在日志里可定位；`/handoff` 和提示段里的 `dsh-session:<会话>#seq=<序号>` 就是归档指针。
- 排查用 `action: "debug"`：返回事件数、调用列表和折叠结果，不写入任何东西。

## 5. 跨会话：export / import

便签按会话存（折叠自该会话的日志），**不会自动**出现在另一个会话里。要换会话继续，显式搬一次：

- 原会话 `handoff_note action:"export"`：输出这张便签的 JSON（形状和 `write` 的参数一致，带 `goal_done`）。
- 新会话 `handoff_note action:"import"`（`note` 填那段 JSON，对象或 JSON 文本都认）：校验通过后
  成为新会话的交接便签，之后每次请求随系统提示出现；`status` 会标注「从其他会话导入」。

`import` 走和 `write` 一样的字段/容量校验，写进日志的是一条 `import` 调用，重放后结果一致。

原会话已经大到发不出消息（例如 413）时，也可以按 zstd 帧解开会话日志，离线取出最后一次 `write`/`import`
的便签 JSON，再在新会话里 `import`。

**敏感信息**：便签会长期留在会话日志、每次随请求发送，也常被 `export` 带去别的会话。写入/导入时会扫描疑似
密码、令牌、API Key、私钥（`scanSensitive`），命中则在保存结果里强提示但不阻止保存；`export` 默认把命中的片段
换成 `[已隐去：疑似敏感信息]` 并附提示，防止把凭据打印进聊天。工具说明里也写明不要把凭据写进便签，改成指针。

## 6. 什么时候提醒写便签

| 触发 | 行为 |
| --- | --- |
| 水位 | 上下文占到 `pressureThreshold` 时，请求前提醒写/更新便签；还没有便签时从阈值的 3/4 就开始提醒。 |
| 轮次兜底 | 一次都没写过便签、已跑过 `remindAfterTurns` 轮、且上下文已过轮次地板时，提醒一次。 |
| 轮次滚动 | 已有便签、距上次写入过了 `remindAfterTurns` 轮、且上下文已过轮次地板时，提醒刷新。 |
| 目标完成 | `write` 带 `goal_done: true` 后，只提醒一次收尾；`clear` 或写新便签后清位。 |
| 每步提醒 | `strategy: "sac"` 时不看水位：每完成一次工具往返提醒一次（仍受限）。 |
| 手动 | 模型自己判断阶段做完时写；任务收尾时 `action:"clear"`。 |

**收窄范围（0.1.8）。** 旧版轮次类提醒只看轮数不看水位，实测 1,661 次提醒里：728 个鱼缸房间会话收到 812 次
`turn` 提醒（没有一次写过便签）、一个长会话收到 433 次 `stale` 滚动提醒。现在：

- **轮次地板 `remindTurnFloor`（默认 0.75）**：`turn` / `stale` 只有在 `ratio ≥ pressureThreshold × remindTurnFloor` 时才发；
  `urgent`（没便签，`ratio ≥ 0.75 × pressureThreshold`）与 `pressure` / `goal` 不受影响。
  默认 0.75 时 `urgent` 的下限与地板相同，所以 `turn` 默认不单独出现（保留给把地板调低的配置）；`stale` 落在
  `[0.75×阈值, 阈值)` 这段。
- **后台 preset 跳过 `remindSkipPresets`**：列表里的 agent preset（本包默认 `['fishbowl-town']`，来自 `session.header.agentPreset`）
  完全不发提醒，包括水位提醒。
- `remindTurnFloor: 0` 可恢复旧的全量轮次提醒。

**节奏。** 提醒作为一条快照消息进入当前轮。跨轮冷却 `remindCooldownTurns` 轮；同一轮内至少隔 3 个 step 才再提醒，
一轮最多 2 次。读不到上下文占用时水位触发沉默，其余功能不受影响（`sac` 不依赖水位）。`sac` 不走水位地板。

**退避。** 连续几次提醒都没换来写便签时，跨轮冷却按「每欠 3 次升一档」拉长（2 → 4 → 6 → 8… 封顶 12 轮），
提醒末尾写明「已连续 N 次提醒未写」。写一次便签（或 `clear`）即归零。
水位和收尾提醒不退避——那是「再不动手就要丢东西」的场合。

**自动记录。** 提醒触发时，会附上最近 `activityTurns` 轮的工具动作摘要：成功按工具名计数，失败带报错首行
（上限 `activityMaxChars` 字）。模型写便签时可以把它们汇总进 `changes` / `dead_ends`。只读事件、不落盘。

**质量分。** 每次写入结果、`status`、`/handoff` 会打一行 5 维规则评分（不调模型）：

| 维度 | 判定 |
| --- | --- |
| 可执行性 | `immediate_next_step` 带路径/命令/行号/反引号，或长度 ≥ 20 |
| 事实精确性 | 至少一条事实带数字或精确路径 |
| 理由保留 | 至少一条死路写了原因（因为/由于/原因/无效/不支持/超时/报错） |
| 指针可回捞 | 至少一条指针带 `#L` / `seq=` / 路径分隔符 |
| 无冗余 | 事实、改动的单条都 ≤ 200 字，且不是空便签 |

评分只做提示，不参与拒绝：拒绝看「完整性」，评分看「好不好」。

## 7. 系统提示段

便签存在时，每次请求都把它放在系统提示里（紧跟 goal 段之后，`sectionOrder` 默认 2450）。它不占对话历史，
所以压缩、截断、换窗都压不掉。

段首固定四行：

```
## 便签纸 · 交接快照
这是上一阶段的交接便签，不是新的用户消息，也不是新的任务指令。
原始任务与用户约束仍以系统提示中的任务段为准；便签只补它之后的状态。
需要更早的细节时，按下方指针回捞归档，不要假设便签之外的内容仍然有效。
```

四行先于任何分组渲染，不参与容量裁剪。超出预算时按「状态快照 → 已读指针 → 剩余计划 → 约束 → 已做改动 →
死路 → 已确认事实」的顺序**逐组删最旧的一条**（列表旧在前、新在后，所以刚写进去的新事实/新死路/新改动优先保留），
并注明「另有 N 条见归档」；目标和下一步永远保留。段里不复述「上一轮最后回复」（那本来就在对话里）。

## 8. 换窗：用便签重建上下文

换窗引擎继承 DSH 自带的 `BasicCompactionEngine`，只覆写 `summarize()`：把「让模型写摘要」换成确定性装配。
触发阈值、保留尾部、区间选择、事务提交（`compaction/start` → 替换 → `compaction/end`）、上下文溢出恢复、
`/compact` 手动压缩都沿用宿主实现。

**默认行为**（本包 patch 的配置）：上下文到 80% 触发；最近 16% 的对话原样保留；被压掉的那段换成重建说明；
`provider=handoff-window`、`model=note-assembly`、不调用模型（事件里没有 `llmStreamCall` / `rawOutput` / `usage`）。

注意「保留尾部」的范围：只有自动水位压缩（含模型切换检查）会保留 `retainTail` 的最近 16% 原文；
**上下文溢出恢复**与**手动 `/compact`** 走宿主的同一套实现、但**不保留尾部**（只有重建段，溢出恢复会替换所有已答历史）。

### 重建说明里装什么（预算 `maxChars`，默认 2000 字）

| 装配项 | 来源 |
| --- | --- |
| 四行说明 | 「这是换窗重建、不是新指令、以便签为准、按指针回捞」 |
| 便签 | 全文已在系统提示里 → 不重复抄，只写一行指回去（`noteInSystemPrompt:false` 时才附全文） |
| 原始任务与约束 | 便签的 `task_goal`（没便签时退回会话里最早的用户原话） |
| 回捞起点 | 便签里最多 5 条 `read_pointers` |
| 归档指针 | `dsh-session:<会话>#seq=<序号>`（这次换窗前的全量历史） |
| 上一轮最后回复 | 会话最后一条 assistant 文本（原文，截 600 字） |

预算不够时先删「上一轮回复」，再删「原始任务片段」，段首四行不动。

### 便签闸门（`requireNote`）

代码默认关，**本包 patch 已开**：自动水位压缩时，没有便签就先**跳过本次压缩**（`compactIfNeeded('pressure')` 返回 `null`），
让模型去写；最多跳过 `requireNoteMaxSkips`（3）次，第 4 次照常压缩（用退化装配：原始任务 + 上一轮 + 归档）。

- **为什么不在 `summarize()` 里抛错**（0.1.7 及以前的写法，已修）：宿主 `compactStepPressure` 把 `summarize()` 抛错计为
  一次连续失败（`pressureFailures`，默认 `maxPressureFailures = 3`）。推迟 3 次后宿主就把该 agent 的自动压力压缩
  暂停了，插件的「第 4 次强制放行」永远到不了。现在闸门放在 `compactIfNeeded(agent, 'pressure', …)` 入口：跳过 = 返回 null，
  不抛错、不计宿主失败；宿主下一轮水位检查还会再来。
- 上下文接近上限（水位 ≥95%）或读不到水位时**不跳过**，先压下来（包括上下文溢出恢复路径）。
- 跳过计数按会话记在内存里，写一张便签后下一次直接放行；`status` 显示「跳过 N 次 / 强制放行 M 次」。
- 模型切换走的 `compactPressure`、手动 `/compact` 走的 `compactNow`、`context-overflow` 恢复都不经过 `compactIfNeeded('pressure')`，
  所以不会被闸门拦住。

### 查看与自检

- `handoff_window action:"status"`：触发阈值、保留尾部、重建预算、闸门状态、引擎自检
  （`ctx.compaction` 是不是本引擎）、本进程装配次数。
- `handoff_window action:"preview"`：看「下一次换窗会装回什么」。

## 9. 开关、停用与回退

| 做法 | 结果 |
| --- | --- |
| 插件页总开关（整包停用） | 撤掉 bundle 的 patch → 宿主 `compaction-basic` 回来（LLM 摘要），便签工具/提示段/提醒一起停 |
| 插件页行内开关（只关这一行） | 便签和换窗都不加载，但 `compaction-basic` 仍被 patch 停用 → **没有压缩引擎**。不要用它停用 |
| 只要便签 + 宿主摘要压缩 | 按 README「停用与回退」改 `cordis.patch.yml`（`compaction-basic` 改回 `disabled: false`，行 `name` 改成 `dsh-handoff-note/note`）后重装 |

`name: 'dsh-handoff-note/note'` 只加载便签模块，不接管压缩；此时压缩由宿主负责，便签负责压缩后还能续做。
两条路便签都不会丢——它挂在系统提示上。

## 10. 配置

配置来源是包里自带的 `cordis.patch.yml` 的 `handoff-note` 行（本包默认值就在这）；也可以改 profile 的 `cordis.patch.yml`。

**注意 profile patch 是整份替换 `config`**：在 profile 的 `cordis.patch.yml` 写 `- id: handoff-note` + `config` 时，
没写的键会回到**代码默认值**（`thresholdRatio` 0.9、`retainTail` false、`requireNote` false、`requireNoteMaxSkips` 3…），
不是继承包里的 patch——所以要么直接改包里的文件，要么在覆盖项里把要的键全部写进去。

**插件页不显示配置表单**：本插件不对外暴露配置 schema。未知配置键会被宿主压缩引擎在加载时拒绝（`unknown key`），
所以拼错的键不会静默生效。

### 便签

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后不注册工具、提示段与提醒。 |
| `pressureThreshold` | `0.8` | 水位提醒比例（0.1–0.99）。本包 patch 设为 `0.7`，比换窗阈值早一步提醒。 |
| `maxNoteChars` | `3000` | 便签字数硬上限；读不到窗口时它就是实际上限。本包 patch 设为 `4500`。 |
| `maxNoteRatio` | `0.10` | 窗口比例上限（0.02–0.5）：实际上限 = min(`maxNoteChars`, 窗口 × 该比例)。 |
| `strategy` | `"eocc"` | `eocc`（水位/轮次/收尾触发）或 `sac`（每完成一步提醒一次）。 |
| `allowEmptyFirstFacts` | `true` | 第一条便签是否允许没有已确认事实；关掉就要求必须有。 |
| `remindAfterTurns` | `3` | 没写过便签时第几轮开始兜底提醒；已有便签时距上次写入多少轮就提醒刷新。 |
| `remindCooldownTurns` | `2` | 两次提醒（跨轮）的最小间隔轮数；连续未响应时按退避拉长。 |
| `remindTurnFloor` | `0.75` | 轮次类提醒的水位地板（× `pressureThreshold`）；`0` = 不设地板。 |
| `remindSkipPresets` | `[]` | 这些 agent preset 的会话完全不提醒；本包默认 `['fishbowl-town']`。 |
| `activityTurns` | `6` | 自动记录汇总最近几轮的工具成功/失败。 |
| `activityMaxChars` | `800` | 自动记录文本上限。 |
| `libraryEnabled` | `true` | 分类库总开关（采集 + 摘要注入 + `handoff_library` 工具）。 |
| `libraryFile` | `''`（默认 `$DSH_HOME/handoff-note/library.json`） | 自定义库文件路径。 |
| `libraryDigestChars` | `1200` | 自动注入系统提示的往期任务标题索引字数上限；`0` = 不注入（只采集与查询）。 |
| `libraryDigestOnlyWithoutNote` | `true` | 只在当前会话还没有自己的便签时注入标题索引（新任务起步继承）；写下便签后由当前便签接管，不再每次请求重复带（要查用 `handoff_library`）；`false` = 有便签也一直带。 |
| `libraryMaxEntries` | `1000` | 库最多保留条数（超出按最近出现保留）。 |
| `librarySkipPresets` | `[]`；本包 patch 设 `['fishbowl-town']` | 这些 agent preset 的会话不读不写分类库。 |
| `sectionOrder` | `2450` | 系统提示段的顺序号；默认紧跟 goal（2400）之后。 |

### 换窗

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `thresholdRatio` | `0.8` | 上下文到窗口的多少比例时压缩换窗。 |
| `retainTail` | 宿主 0.4 默认 `false`；本包 patch 设 `true` | 是否保留一段原始尾部；`false` 时不保留原始消息（只剩重建段）。 |
| `retainRatio` | `0.16` | 最近多少比例原样保留（与 `retainTokens` 二选一；只在 `retainTail: true` 时生效）。 |
| `maxChars` | `2000` | 重建说明的字数预算。 |
| `noteInSystemPrompt` | `true` | 便签是否已挂在系统提示里；`false` 时重建说明会附上便签全文。 |
| `requireNote` | `false`；本包 patch 设 `true` | 便签闸门：自动水位压缩时没便签先跳过本次（返回 null，不抛错、不计宿主失败重试）。 |
| `requireNoteMaxSkips` | `3` | 闸门最多跳过几次（1–10），第 `maxSkips+1` 次照常压缩。 |
| `auto` | `true` | 关掉就只接受手动压缩（`/compact` 走同一套装配）。 |

## 11. 兼容性与验证

- **支持范围**：DSH `>=0.1.0-0 <0.5.0-0`（0.1.0-rc.2 起 ~ 0.4.0-rc.2 / 0.4.1-alpha.x；0.1.10 起一个版本同时适配）。
  换窗引擎仍依赖宿主内部路径与 `BasicCompactionEngine` 的 `compactIfNeeded` / `compactNow` / `summarize` 接口；
  这些接口在 0.1.0–0.4.0 的 `dsh-compaction-basic` 里都存在（已逐版本核对），差别在外围：
  - **0.1.0–0.3.x 没有 `retainTail` 配置键**（旧引擎 `validateKeys` 会拒绝未知键，且始终保留尾部）。`window.js` 读了宿主
    引擎源码/版本，旧版上不传 `retainTail`；旧版就按 `retainRatio`（本包 0.16）保留尾部。0.4.0 起才显式设 `retainTail: true`。
  - **0.1.0–0.2.2 的 `tokenMeter` 没有 `contextPressure()`**（0.2.3 起才有）：`readPressureFromMeter` 改用
    `measure(session).totalTokens` ÷ 最近 `request/context` 事件的 `contextWindow`（没有就读 `session.requestHeader().contextWindow`）；
    都不行返回 null（不提醒、不跳过自动压缩，按接近上限处理）。
  - **0.1.0–0.1.6 的 `systemPrompt` 不支持 `interpolate: false`**（固定按 `{{变量}}` 插值，未知/畸形引用会抛错）：
    `note.js` 通过 `systemPrompt.getSectionOrder` 是否存在识别旧版，在旧版上把提示段文本里的 `{{` 中间插零宽空格；
    0.1.7 起原样保留。
  - 工具契约（`output.render(args, value)`）、`commands.register` 的 `{kind:'success'|'error', text}`、`agent/created` 的
    `{agent}`、`agent/pre-step` 的 `{agent, turn, step, messages, signal}` + `next()` 决策、会话事件
    （`session.events` / `snapshotEvents()`、`header.cwd`、`deriveMessages()`）在 0.1.0–0.4.0 上一致；0.4.0 的旧消息源
    `kind` 只要求非空字符串（`handoff-note` 快照消息各版本均可写入）。
  - **引擎位置**：桌面版仍走 `resources/app.asar|app/.../dsh/node_modules/...` 等固定布局；CLI / npm（pnpm）安装的宿主包
    在 `.pnpm/.../node_modules/@deepseek-ai/` 下，`loadBasicEngine` 会从 `process.argv[1]`（及其 `realpath`）和当前目录用
    `createRequire` 解析 `@deepseek-ai/dsh-compaction-basic`；版本从引擎包的 `package.json` 向上读（不依赖 resourcesPath）。
- **已验**：
  - 真实 DSH **0.1.0-rc.8 CLI**（临时 `DSH_HOME`）启动我们的 overlay：会话 `request/header` 里出现 `handoff_note` /
    `handoff_library` / `handoff_window` 三个工具（28 个工具之一）；模型调用因临时环境没有凭据而停在 `MISSING_CREDENTIAL`
    （说明插件已加载、请求头已装配）。注：0.1.0 CLI 自身的 `--patch` 文件监听需要 HMR 服务，实测时在临时安装里绕过了它自己的 watcher。
  - 宿主包直测：**0.1.0-rc.8、0.1.7-rc.2、0.2.1-rc.5、0.2.3-alpha.4、0.3.0-rc.5**（引擎加载、构造自动丢弃 `retainTail`、
    `summarize()` 返回 `provider=handoff-window` / `model=note-assembly`、`handoff_window status` 显示正确宿主版本与「旧版始终保留尾部」）；
    另逐项核对了 0.1.6-alpha.2 / 0.4.0-alpha.1 / 0.4.1-alpha.2 的 `dsh-compaction-basic` 接口（三个核心方法齐全；`retainTail` 仅 0.4+ 有）。
    **0.1.0 旧接口模拟**（旧 systemPrompt 无 `getSectionOrder` + 旧 tokenMeter 仅 `measure()`）：提示段 `{{` 安全转义、
    水位 80% 读取、提醒触发、三工具与 `/handoff` 命令注册。
  - **0.4.0-rc.2**：日常实测 + 真实自动换窗；本次改动后重新加载回归（见下）。
- **0.4.0-alpha.1 起宿主的变化**：触发阈值不再扣请求输出上限（默认 `thresholdRatio` 0.9、`headroomTokens` 32768）；
  `retainTail` 默认改为 `false`（默认只在检查点里引用近期对话）。本包 patch 显式设 `retainTail: true`、`thresholdRatio: 0.8`、
  `retainRatio: 0.16`，所以 1M 窗口下仍是 80% 触发、保留最近 16% 原文。
- **已验**：0.3.0-rc.5 上换窗端到端实测（旧版 0.1.6/0.1.7；`compaction/summary` 里 `provider=handoff-window`、
  `model=note-assembly`、无 `llmStreamCall`）；`standard`、`cordis` 两个 preset 走本引擎。0.4.0-rc.1 / 0.4.0-rc.2 上
  工具、系统提示段、提醒、配置、自检均验证过。**0.4.0-rc.2 下首次真实自动换窗已观测**（session `45d526dd`，12-31 14:35 本地）：
  `compaction/summary` 带 `provider=handoff-window`、`model=note-assembly`、无 `llmStreamCall` / `rawOutput` / `usage`
  字段（记录里并没有 `llm` 这个字段，旧文档写的 `llm=false` 不准确），重建段 477 字，尾部原始消息保留。
- **多 preset**：5 个内置 preset 的压缩组结构相同（同一 `compaction-basic` 行被本包 patch 停用，回落到本引擎）；
  `chat` / `minimal` / `ptc` 未实测。若某个 preset 换了压缩后端行 id，换窗不会接管——升级后看 `handoff_window status`
  与 `compaction/summary.provider`。
- **自检**：`node test/_selftest_handoff.mjs`（279 项：纯函数 + 闸门流程/裁剪顺序/自动归档/敏感信息/提醒地板/分类库与任务卡/新旧水位读取）。
- **旧会话**：早期版本写入的便签没有 `mode` 字段，按现在的合并规则会参与并集；想清掉误留条目，写一次 `mode:"replace"` 即可。
  早期版本里因超容量被拒（但当时返回成功文本）的写入，现在会作为已落库事件参与折叠；再写一次即恢复。

## 12. 边界与注意

- 每个 agent（含子 agent）各有自己的便签，互不串用；不同会话之间也不自动继承，要显式 `export`/`import`。
- `goal_done` 收尾提醒是 `write` 触发的内存标记（不落盘），不依赖宿主 goal 状态；`clear` 或再次写入后重置。
- **折叠与自动归档**：`foldNote(events)` 不带容量参数时不做裁剪（历史超长写入保持原样，渲染时再按最旧优先裁）；
  `status`/`renderNote`/写前读取走 `store.read(session, ignore, archiveCap)`，折叠时对每次写入按 `autoArchiveNote`
  规则自动归档——与 `validateWrite` 同一套规则，所以工具报告的生效便签 = 从日志折叠出的便签。
- 遥测（写入/导入/清空/拒绝次数、自动归档条数、按类型统计的提醒次数、提醒响应率、近期便签质量均值）只在内存里，
  进程重启归零，不落盘、不追加事件；`status` 会分别打印「本会话（本次进程）」与「整个进程」两行。
- 敏感信息只做模式扫描（密码/令牌/API Key/私钥），不保证覆盖所有凭据形式；写入时强提示、`export` 时隐去疑似片段，
  但**不阻止保存**——是否写入由模型/用户决定，文档与工具说明都明确要求用指针代替凭据。
- 换窗依赖宿主内部实现（桌面版按 `resources/...`、CLI 按 `.pnpm` 真实路径找 `dsh-compaction-basic`，并停用宿主 `compaction-basic`）；
  找不到引擎或接口变了，这一行插件加载失败、而宿主压缩已被 patch 停用 → 该 profile 没有压缩。
  缓解：`engines.dsh` 覆盖 0.1.0–0.4.x 并只加载具备三个核心方法的引擎；`handoff_window status` 打印宿主版本与引擎来源；
  升级 DSH 后先跑一次自检。
- `tokenMeter` 是硬依赖（Cordis 的 `inject` 没有 optional 形式）：缺失时插件不加载，而不是静默降级；
  `status` 里的「上下文占用」因此总能给出数值或明确的「未知」。0.1.0–0.2.2 的旧 `tokenMeter` 没有 `contextPressure()`，
  走 `measure()` + `request/context` 的 `contextWindow` 回退；没有请求上下文时显示「未知」。

## 13. 分类库与任务归类卡（跨会话继承）

**目的**：原来的任务连续（便签 + 换窗）不变；再加一个旁路库，把往期会话里的「做过的」（`changes`）与
「失败总结」（`dead_ends`）沉淀下来；并把每次任务归成一张「任务卡」，新会话自动继承本项目往期任务的
**小便签标题索引**——先扫标题找相关任务和文件位置，减少重复任务、重复查询、忘了位置重查全代码。

**任务卡（`tasks`）**

- 字段：`id`（12 位，由 `project + noteId`（无 noteId 时 `project + sessionId`）哈希而来）、`project`、`projectPath`、
  `title`（`titleOfNote`：`task_goal` 第一句到 `；/。`，≤44 字）、`noteId`、`sessionId`、`status`
  （`active` 进行中 / `done` 已完成（便签 `goalDone:true`）/ `closed` 已结束（`handoff_note clear`））、`done` / `fail`
  （生效便签的 changes / deadEnds 条数）、`files`（涉及文件，≤16）、`lastSeq`、`startedAt` / `updatedAt` / `closedAt`。封顶 300 张，按最近更新保留。
- **文件位置**：`extractPaths` 从文本抽路径——Windows 绝对路径照收；相对路径/裸文件名必须带已知扩展名
  （`js/mjs/cjs/ts/tsx/jsx/json/md/py/yml/yaml/css/html/svg/ps1/sh/bat/toml`），不把散文里的 `tasks/task`、`ss/grep/systemctl`
  当路径；`C:/dir/{a.js、b.js}` 这种简写会展开成逐个文件。`filesFromNote` 汇总该便签的 changes / deadEnds / readPointers / constraints。
  条目输出（`formatEntry`）与任务卡详情、`handoff_library` 的 `search` / `tasks` / `task` 都会带「文件：…」。
- **写入即归类**：`handoff_note write` / `import` 走 `libraryStore.record` → `entriesFromNote` + `upsertTaskFromNote`；
  `clear` 走 `closeTask`（把任务记为已结束并保留标题/计数/文件/来源）；`goal_done: true` 的写入把任务记为已完成。
  写便签结果里会提示「分类库：新增 N 条」/ 清空时提示任务卡已记为「已结束」。
- **任务前扫描**：`buildTaskDigest` 生成标题索引段（`handoff-library`，`order 2460`）：只取当前项目、**排除当前会话**、
  按最近更新排最多 10 个任务，每个一行 `· [状态] 标题 — 做过的 N / 失败 M · 文件：…（id）`，总长 ≤ `libraryDigestChars`（默认 1200）。
  库里没有任务卡时 `store.digest` 退回旧的条目摘要 `buildDigest`。

**采集**

- 每次 `handoff_note write` / `import` 成功后，把生效便签的 `changes`（做过的，带 verified/unverified/failed）与
  `dead_ends`（失败总结）记进库；之后的自动归档/裁剪不影响库里已有的条目（归档不影响，库也不影响归档）。
- 每条含：`kind`（`done` / `fail`）、`text`、`project`（会话 `header.cwd` 的目录名，如 `default-workspace`、`yixi`）、
  来源（`sessionId` + 写便签时的 `seq` + `noteId`）、`seen`（出现次数）、`at` / `lastSeenAt`。
- 去重键 = `kind + project + 规范化文本`（折叠空白、忽略大小写）；跨会话重复出现只合并：更新最近来源、累加 `seen`、更新状态。
- 含疑似敏感凭据（`scanSensitive` 命中）的条目不采集；`librarySkipPresets`（本包 `['fishbowl-town']`）里的 preset 会话不读不写。
- 库文件默认 `$DSH_HOME/handoff-note/library.json`（`DSH_HOME` 缺省 `~/.dsh`；`libraryFile` 可覆盖）；
  `libraryMaxEntries`（默认 1000）超出按 `lastSeenAt` 保留最近的；原子写（临时文件 + 改名），损坏时当空库不抛异常。

**继承（自动注入，免查询）**

- 每个 agent 多挂一段系统提示 `handoff-library`（`order = sectionOrder + 10 = 2460`），由 `store.digest` 生成：
  有任务卡时走 `buildTaskDigest`（往期任务小便签标题索引，见上）；没有任务卡时退回 `buildDigest` 条目摘要
  （只取当前项目、排除当前会话；先预留约 40% 预算给「失败总结」，其余给「做过的」（`verified` 优先）；
  按最近出现排序；每条截到约 92 字；总长 ≤ `libraryDigestChars`；放不下时注明「另有 N 条」）。
  项目为空或本项目没有往期记录时该段为空、不注入。
- 便签不在的新会话同样会带上这段（只要本项目有往期条目）——这就是跨会话继承；后台 preset 跳过。
- **只在没有自己的便签时注入**（`libraryDigestOnlyWithoutNote`，默认 `true`）：新任务起步、本会话还没写便签时带分类库摘要；
  一旦本会话写下自己的便签，就由当前便签接管，不再每次请求重复带分类库摘要（要用时 `handoff_library` 查）。
  这样下一个任务不会被「整张便签」拖着走：便签段只属于它所在的会话；新会话最多只带 ≤ `libraryDigestChars` 字的摘要。`false` 可恢复成一直带。

**按需查（`handoff_library`，只读）**

- `tasks`：往期任务标题列表（`project` 默认当前会话项目、`query` 过滤标题/文件、`limit`）；`task`：按 `id`（可前缀）或 `query`
  看一张任务卡——状态、项目、来源（`dsh-session:<会话>#seq=<n>`）、涉及文件、最近做过的 / 失败总结（各带文件位置与来源）。
- `search`：`query` 关键词（中文按 2-gram 部分匹配），可按 `kind` / `project` 过滤，按相关度 + 最近排序；
  每条返回 `[做过的·已验] 文本（项目 X；来源 dsh-session:<会话>#seq=<n>；文件：…）`（失败总结同理，来源可回捞）。
- `list`：最近条目，可按 `kind` / `project` 过滤；`stats`：总数、按类别、按项目、任务卡计数、库文件位置、最近更新。
- `status` 里也带一行分类库统计（`做过的 X 条（已验…）· 失败总结 Y 条 · 共 N 条 · 任务卡 N 个（进行中/已完成/已结束）`）。

**回填**：`node tools/backfill-library.mjs` 扫描 `$DSH_HOME/sessions` 的会话日志：跳过 `librarySkipPresets` 的会话；
对每个未失败（`isError` 不为真）的 `handoff_note` write / import 调用，取其参数里的 `changes` / `dead_ends`
（包含后来被自动归档的旧条目），以写调用的 `seq` 为来源记入库；同时用 `foldNote` 折叠该会话的最终便签建 / 更新任务卡：
仍有便签且 24 小时内有写入 → 进行中；清空过或超过 24 小时没再更新 → 已结束；`goal_done` → 已完成。去重合并、可重复运行；`--dry-run` 只统计不写盘。

**与原有机制的关系**：便签段仍是当前会话的状态来源；分类库是只读补充，不参与换窗装配（重建段仍只说「便签在系统提示里」），
也不改提醒逻辑。`handoff_library` 只读，不写库。关掉分类库（`libraryEnabled: false`）不影响便签与换窗。
