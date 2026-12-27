# dsh-handoff-note · 便签纸

> A handoff note for long-running DeepSeek Harness tasks: the model writes a structured note
> that rides in **every** request's system prompt, and when the context fills up, that note —
> not an LLM summary — becomes the rebuilt window. No model call at the boundary, and an
> archive pointer so nothing is ever lost.

当前版本：**0.1.7** · 支持 DSH **0.3.0-rc.4 ~ 0.4.0-rc.1**（实测 rc.5 / 0.4.0-rc.1）· License **MIT**

---

## 它解决什么

长任务跑到上下文快满时，有三个反复出现的坑：

1. **压缩一次，过程就没了** —— 内置压缩调模型写摘要：慢、看模型当次发挥，被替换的原文默认不可见，模型回头就重复调研、重试已经走过的死路。
2. **换会话要重新交代** —— 目标、约束、已经确认的事实、下一步，全靠人再讲一遍。
3. **提醒没人理** —— 只知道"该写状态了"，但状态写在哪儿、压缩后还看得见吗，没人保证。

便签纸的做法：**把状态写成一张结构化便签，让它不随历史消失**。

## 怎么做（三件事）

**① 便签常驻系统提示。**
便签一旦存在，每次请求都随系统提示注入。它不占对话历史，所以压缩/换窗都不会把它带走。

**② 换窗 = 用便签装配替换 LLM 摘要。**
到窗口 80% 时，压缩仍然由宿主引擎触发、保留最近 16% 原样，**但被压掉的那段不再交给模型总结**，而是换成一段确定性的重建清单（见下）。`provider=handoff-window`，没有 `llmStreamCall`。

**③ 提醒与闸门。**
水位 / 滚动 / 收尾三档提醒；连续几次提醒都没写就自动退避（2→4→6…封顶 12 轮，提醒里写明「已连续 N 次未写」），避免长任务里一直念。`requireNote` 闸门（代码默认关，**本包 patch 已开**）：没便签就先**推迟压缩**，推迟 3 次后强制放行——绝不因为模型不写而永远不压；上下文接近上限（≥95%）或读不到水位时不推迟，先把当前超限的会话压下来。

## 一个插件：便签 + 换窗（已合并）

这个包只声明**一行**插件（`id: handoff-note`，模块 `dsh-handoff-note`）——便签和换窗在同一个插件里，插件页只有一个行开关，不用再分辨「该关哪一个」：

| 半边 | 代码 | 职责 |
| --- | --- | --- |
| 便签 | `note.js` | 工具 `handoff_note`（写 / 看 / 清空 / 导出 / 导入 / 诊断）+ 系统提示段 + 水位/滚动/收尾提醒 + `/handoff` 命令 |
| 换窗 | `window.js`（`index.js` 继承它，再挂上 `note.js`） | 继承宿主压缩引擎、只覆写 `summarize()`：把「LLM 摘要」换成便签装配；工具 `handoff_window`（`preview` / `status`） |

两半共用同一份 config（便签键 + 换窗键 + 宿主压缩引擎键，见下面「配置」）。

换窗接管了 `ctx.compaction`，所以 bundle patch 里会同时关掉宿主的 `compaction-basic`（一个上下文只允许一个压缩实现）。**停用或回退，请用插件列表/详情页顶部的总开关（整包停用）**——那会把 bundle patch 一起撤掉：宿主 `compaction-basic` 回来（宿主 LLM 摘要），便签工具/提示段/提醒一起停。

**别用详情页里那一行的行内开关来停用**：它只把这一行设为 disabled，bundle 的 patch 仍然生效，`compaction-basic` 不会回来——结果是没有压缩引擎。要「便签 + 宿主摘要压缩」的组合，按下面「回退到宿主摘要压缩」改 patch 后重装。

## 换窗时到底装回什么

被压掉的那段历史，换成这段（预算默认 2000 字）：

- 四行说明：这是换窗重建、不是新指令、以便签为准、按指针回捞
- 便签指针（便签全文已在系统提示里，不重复抄；`noteInSystemPrompt:false` 时才真的附全文）
- 原始任务（`task_goal`；没有便签时退回最早已用户原话）
- 回捞起点（便签里最多 5 条 `read_pointers`）
- 归档指针 `dsh-session:<会话>#seq=<序号>` —— 换窗前的全量历史都在这里
- 上一轮最后回复原文（截 600 字）

预算不够时先删「上一轮回复」，再删「原始任务片段」，段首四行不动。

## 安装

一行（不需要任何账号）：

```sh
plugin_manager action=install_bundle target=https://github.com/AkeFun/dsh-handoff-note/releases/download/v0.1.0/dsh-handoff-note-0.1.0.tgz
```

也可以下载 release 里的 `dsh-handoff-note-0.1.0.zip` 解压，再对该目录 `install_bundle`。

装完自检：

```
handoff_window action:"status"   # 应显示 ctx.compaction = 本引擎、阈值 80%
handoff_note   action:"status"   # 看便签/水位/退避计数
```

## 快速上手

1. 干活前或阶段结束时，让模型调 `handoff_note`（`action:"write"`）写一张便签：目标、约束、已确认事实、已做改动、死路、剩余计划、下一步、已读指针、状态快照。
2. `handoff_window action:"preview"` 随时看「下一次换窗会装回什么」。
3. 上下文到水位时插件会提醒；不想被催就写一张，提醒自动退避。
4. 换会话继续：原会话 `export` 出 JSON，新会话 `import` 进去。

> 并集写入（默认）时，这次**没传**的「已做改动 / 剩余计划 / 状态快照 / goal_done」会**沿用上一版**，不会被清空；要清空就显式传空（`changes: []`）。只有 `mode:"replace"` 才整张替换（旧条目全丢，事实/死路缩水会收到警告）。

## 配置

在 profile 的 `cordis.patch.yml` 里给对应行加 `config`。

> 插件页不显示自动生成的配置表单：合并后的插件不对外暴露配置 schema（父类宿主压缩引擎的那份 schema 只有宿主键、没有本插件的键，表单里改会写错配置）。要改配置就改 `cordis.patch.yml`；下面这些键就是全部。

便签那一半的键（`note.js` 读）：

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `pressureThreshold` | `0.8` | 水位提醒比例（本 profile 的 patch 里设的是 `0.7`，比换窗阈值 0.8 早一步） |
| `strategy` | `eocc` | `eocc`（水位/滚动/收尾）或 `sac`（每完成一步提醒一次） |
| `remindAfterTurns` | `3` | 便签几轮没更新就滚动提醒 |
| `remindCooldownTurns` | `2` | 跨轮提醒冷却；连续未响应时按退避拉长（2→4→6…封顶 12） |
| `maxNoteChars` / `maxNoteRatio` | `3000` / `0.1` | 便签字数上限：两者取小。本 profile 的 patch 把 `maxNoteChars` 设成 `4500`（实测 3000 字上限下长任务常撞顶被拒） |
| `allowEmptyFirstFacts` | `true` | 第一条便签是否允许没有「已确认事实」 |
| `activityTurns` / `activityMaxChars` | `6` / `800` | 提醒里附带「最近几轮工具成功/失败」的窗口与字数 |

换窗那一半的键（`window.js` 与宿主压缩引擎读）：

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `thresholdRatio` | `0.8` | 上下文占比到多少触发压缩 |
| `retainTail` | 宿主 0.4 默认 `false`；**本 patch 设 `true`** | 换窗时是否保留一段原始尾部（`true` 才会用 `retainRatio`） |
| `retainRatio` | `0.16` | 最近多少比例原样保留（需 `retainTail: true`；本 patch 已开） |
| `maxChars` | `2000` | 重建段预算 |
| `noteInSystemPrompt` | `true` | 便签是否已在系统提示里；`false` 时重建段附便签全文 |
| `requireNote` | `false`（本 patch 设 `true`） | 没便签先推迟压缩的闸门；水位 ≥95% 或读不到水位时不推迟 |
| `requireNoteMaxSkips` | `3` | 闸门最多推迟几次（1–10）后强制放行 |
| `auto` | `true` | 关掉只接受手动压缩（`/compact` 走同一套装配） |

## 回退到宿主摘要压缩

把 bundle 的 `cordis.patch.yml` 改成下面这样（只留便签那一半，不加载换窗引擎），然后 `remove_bundle` → `install_bundle` 重装：

```yaml
- id: compaction-basic
  disabled: false          # 改回 false：宿主摘要压缩回来
- insert:
    - id: handoff-note
      name: 'dsh-handoff-note/note'   # 只加载便签模块（不接管压缩）
      config:
        pressureThreshold: 0.7
        maxNoteChars: 4500
```

改完重装即可，便签历史不受影响。整包停用（插件页总开关）则连便签一起关、回到纯宿主摘要。

## 兼容与验证

- DSH **0.3.0-rc.4 ~ 0.4.0-rc.1** 支持（实测 **0.3.0-rc.5** 与 **0.4.0-rc.1**）；`engines.dsh: ">=0.3.0-rc.4 <0.5.0-0"`
- 0.4.0-rc.1 适配：宿主压缩引擎在 0.4.0-alpha.1 改了触发公式（不再扣请求输出上限）并把 `retainTail` 默认改成 `false`——本包 patch 显式 `retainTail: true`，保住「保留尾部 16%」；引擎仍继承宿主 `BasicCompactionEngine`、只覆写 `summarize()`，`agent/pre-step`、系统提示段、工具注册等接口在 0.4.0-rc.1 实测可用。若宿主再改 `retainTail` 默认或压缩接口，先看 `handoff_window status` 的「保留尾部」与「引擎自检」两行
- 纯函数自检 **197 项 ALL PASS**：`node test/_selftest_handoff.mjs`
- 换窗端到端实测过（在 DSH 0.3.0-rc.5 上）：`compaction/summary` 里 `provider=handoff-window`、`model=note-assembly`、无 `llmStreamCall`（不调模型）。**0.4.0-rc.1 上目前只验证到工具 / 提示段 / 提醒 / 自检与配置生效；首次自动换窗（到 80%）尚未发生**——发生后 `compaction/summary.provider` 应为 `handoff-window`、`llm=false`
- 多 preset：`standard`、`cordis` 在 0.3.0-rc.5 上实测走本引擎；5 个内置 preset 的压缩组结构相同（同一 `compaction-basic` 行 id 被本 patch 停用，回落到主机引擎）；`chat` / `minimal` / `ptc` 未实测、结构同上。0.4.0-rc.1 的 preset 压缩组结构核对过仍同构（待首次实压确认）。若某个 preset 换了压缩后端行 id，换窗不会接管——升级后看 `handoff_window status` 与 `compaction/summary.provider`
- 已知边界：DSH 升级后请先跑一次 `status` 自检；被本 patch 停用的 `compaction-basic` 与手写 `compaction-basic` 的 preset 若结构变了，需重新核对（见上一条）

## 目录

```
index.js            # 插件入口（唯一一行）：继承换窗引擎 + 挂上便签那一半
note.js             # 便签那一半：工具、系统提示段、提醒、命令
window.js           # 换窗那一半：继承宿主压缩引擎，覆写 summarize()
lib/handoff.js      # 纯函数：字段规范、折叠、校验、评分、渲染
lib/window.js       # 纯函数：重建清单装配、便签闸门决策
test/_selftest_handoff.mjs   # 197 项纯函数自检
cordis.patch.yml    # 关掉 compaction-basic + 插入一行插件（便签+换窗合并）
docs/DETAIL.md      # 设计细节、提醒策略、换窗语义
locale/ icon.svg    # 插件页标题/描述与图标
```

## License

MIT
