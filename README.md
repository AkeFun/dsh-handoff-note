# dsh-handoff-note · 便签纸

> A handoff note for long-running DeepSeek Harness tasks: the model writes a structured note
> that rides in **every** request's system prompt, and when the context fills up, that note —
> not an LLM summary — becomes the rebuilt window. No model call at the boundary, and an
> archive pointer so nothing is ever lost.

当前版本：**0.1.4** · 适配 DSH **0.3.0-rc.1 / 0.3.0-rc.5** · License **MIT**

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

## 两个插件行

| 行 | 职责 |
| --- | --- |
| `handoff-note` | 工具 `handoff_note`（写 / 看 / 清空 / 导出 / 导入 / 诊断）+ 系统提示段 + 水位提醒 |
| `handoff-window` | 继承宿主压缩引擎、只覆写 `summarize()`：把「LLM 摘要」换成便签装配；工具 `handoff_window`（`preview` / `status`） |

`handoff-window` 接管了 `ctx.compaction`，所以 bundle patch 里会同时关掉宿主的 `compaction-basic`（一个上下文只允许一个压缩实现）。只装第一行也能用——那就是「便签 + 宿主自带摘要压缩」的互补模式。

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

便签行（`handoff-note`）：

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `pressureThreshold` | `0.8` | 水位提醒比例（本 profile 的 patch 里设的是 `0.7`，比换窗阈值 0.8 早一步） |
| `strategy` | `eocc` | `eocc`（水位/滚动/收尾）或 `sac`（每完成一步提醒一次） |
| `remindAfterTurns` | `3` | 便签几轮没更新就滚动提醒 |
| `remindCooldownTurns` | `2` | 跨轮提醒冷却；连续未响应时按退避拉长（2→4→6…封顶 12） |
| `maxNoteChars` / `maxNoteRatio` | `3000` / `0.1` | 便签字数上限：两者取小。本 profile 的 patch 把 `maxNoteChars` 设成 `4500`（实测 3000 字上限下长任务常撞顶被拒） |
| `allowEmptyFirstFacts` | `true` | 第一条便签是否允许没有「已确认事实」 |
| `activityTurns` / `activityMaxChars` | `6` / `800` | 提醒里附带「最近几轮工具成功/失败」的窗口与字数 |

换窗行（`handoff-window`）：

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `thresholdRatio` | `0.8` | 上下文占比到多少触发压缩 |
| `retainRatio` | `0.16` | 最近多少比例原样保留 |
| `maxChars` | `2000` | 重建段预算 |
| `noteInSystemPrompt` | `true` | 便签是否已在系统提示里；`false` 时重建段附便签全文 |
| `requireNote` | `false`（本 patch 设 `true`） | 没便签先推迟压缩的闸门；水位 ≥95% 或读不到水位时不推迟 |
| `requireNoteMaxSkips` | `3` | 闸门最多推迟几次（1–10）后强制放行 |
| `auto` | `true` | 关掉只接受手动压缩（`/compact` 走同一套装配） |

## 回退到宿主摘要压缩

```yaml
- id: compaction-basic
  disabled: false          # 改回 false
- insert:
    - id: handoff-note
      name: 'dsh-handoff-note'
      config: { pressureThreshold: 0.7 }
    # handoff-window 这一行删掉
```

改完 `remove_bundle` → `install_bundle` 重装即可，便签历史不受影响。

## 兼容与验证

- DSH **0.3.0-rc.1** 与 **0.3.0-rc.5** 实测通过（升级到 rc.5 后换窗与自检照常）；`engines.dsh: ">=0.3.0-rc.1 <0.4.0-0"`
- 纯函数自检 **197 项 ALL PASS**：`node test/_selftest_handoff.mjs`
- 换窗端到端实跑过：`compaction/summary` 里 `provider=handoff-window`、`model=note-assembly`、无 `llmStreamCall`，295,351 token → 750 字，上下文 59% → 28%
- 真实会话统计（2026-12-13 ~ 12-23 两个长会话）：自动换窗 **11 次**全部 `provider=handoff-window`、零 LLM 调用、shadowed 271k–369k token；每次换窗前 0–3 轮内都有新写的便签（**0 次无便签换窗**）；提醒响应率 79/97 = 81%（改造前 4/58 = 7%）
- 多 preset：`standard`（大会话 11 次换窗）与 `cordis`（yixi 会话 12-13 后 3 次）实证走本引擎；5 个内置 preset 的压缩组结构相同（同一 `compaction-basic` 行 id 被本 patch 停用，回落到主机引擎）；`chat` / `minimal` / `ptc` 无会话实测，结构同上。若将来某个 preset 换了压缩后端行 id，换窗就不会接管——升级后先看 `handoff_window status` 与 `compaction/summary.provider`
- 已知边界：除当前 profile 的主 preset 外，其它 preset（ptc / minimal / chat）是否同样被接管尚未逐一验证；DSH 升级后请先跑一次 `status` 自检

## 目录

```
index.js            # 便签行：工具、系统提示段、提醒、命令
window.js           # 换窗行：继承宿主压缩引擎，覆写 summarize()
lib/handoff.js      # 纯函数：字段规范、折叠、校验、评分、渲染
lib/window.js       # 纯函数：重建清单装配、便签闸门决策
test/_selftest_handoff.mjs   # 197 项纯函数自检
cordis.patch.yml    # 关掉 compaction-basic + 插入两行插件
docs/DETAIL.md      # 设计细节、提醒策略、换窗语义
locale/ icon.svg    # 插件页标题/描述与图标
```

## 版本历史

每个版本**修了什么 / 改了什么**见 [CHANGELOG.md](CHANGELOG.md)：

| 版本 | 日期 | 要点 |
| --- | --- | --- |
| **0.1.4** | 2026-12-23 | 修复：折叠路径也遵守「省略沿用上一版」（0.1.1 只修了写入校验路径） |
| 0.1.3 | 2026-12-23 | `requireNote` 闸门默认打开；补多 preset 核对记录 |
| 0.1.2 | 2026-12-23 | 工具描述同步并集新语义（同 0.1.1 内容，重新发版解决缓存问题） |
| 0.1.1 | 2026-12-23 | 修复：并集清空省略整段、闸门在超限时卡死；上限放宽 4500；197 项自检 |
| 0.1.0 | 2026-12-13 | 首个公开版本：便签 + 换窗 + 提醒 + 闸门（默认关） |

## License

MIT
