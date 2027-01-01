# 便签纸 · dsh-handoff-note

一个给 DeepSeek Harness 用的长任务记忆插件。

长任务跑到上下文快满时，它把任务状态写成一张结构化的便签，放进每次请求的系统提示里；
上下文被压缩（换窗）时，用这张便签拼出新的上下文，而不是让模型再写一份摘要。
换窗不调用模型，换掉的历史也仍能按归档指针回查。

当前版本 **0.1.10** · 支持 DSH **0.1.0（0.1.0-rc.2 起）~ 0.4.0-rc.2**（`engines.dsh: ">=0.1.0-0 <0.5.0-0"`）· MIT 协议

> 0.1.10 起一个版本同时适配 DSH 0.1.0–0.4.0：旧版宿主没有 `/retainTail` 开关、0.1.0–0.2.2 没有 `contextPressure()`、0.1.0–0.1.6 的提示段不支持 `interpolate:false`，插件会自动按宿主实际接口走（细节见「兼容性」）。

## 它做了什么

- **便签常驻系统提示。** 便签写好后，每次请求都会带上它。它不占对话历史，所以压缩、换窗都带不走。
- **换窗不用模型。** 上下文到 80% 时触发压缩：最近 16% 的对话原样保留，前面被压掉的部分换成一份按便签拼出来的「重建说明」，并留下归档指针。全过程不调用模型。
- **该写的时候提醒。** 上下文到 70% 时提醒写便签；「几轮没更新 / 跑了多少轮还没写」这类轮次提醒只在上下文到阈值 75% 以上才发；后台房间 preset（默认排除了鱼缸房间）完全不提醒；连续不写会自动降低提醒频率。
- **没便签先跳过。** 没写便签时，自动水位压缩会先跳过这一次（最多 3 次），第 4 次照常压缩；跳过只是本轮不压，不抛错、不计宿主的失败重试。到 95% 或读不到水位时不跳过，避免把已经超限的会话卡住。
- **分类库与任务归类卡（跨会话继承）。** 每次任务在库里归成一张任务卡（标题 / 状态 / 做过的数 / 失败数 / 涉及文件 / 来源）；便签里的「已做改动」和「死路」也会沉淀成条目。新会话的系统提示自动带上本项目往期任务的「小便签标题索引」（默认 ≤1200 字，排除当前会话），先扫标题找相关任务与文件位置，减少重复做过的和忘了位置重查；细节用 `handoff_library`。原来的便签与换窗行为不变。

## 安装

需要 DSH 0.1.0-rc.2 ~ 0.4.0-rc.2（0.5.0 之前）。一行装，不用账号：

```sh
plugin_manager action=install_bundle target=https://github.com/AkeFun/dsh-handoff-note/releases/download/v0.1.10/dsh-handoff-note-0.1.10.tgz
```

也可以下载 release 里的 `dsh-handoff-note-0.1.10.zip`，解压后把目录路径传给 `install_bundle`。

装好后插件页里是「便签纸」一个插件、一个开关。再确认一下：

```
handoff_window action:"status"    # 引擎自检、触发阈值、保留尾部
handoff_note   action:"status"    # 当前便签、上下文水位、提醒状态
handoff_library action:"stats"    # 分类库：条数/项目分布/库文件位置
```

## 用法

正常干活就行：

1. 上下文到 70% 时模型会收到提醒，用 `handoff_note` 写便签；也可以随时让它写。
2. 到 80% 自动换窗，新窗口里带着这张便签，模型从「下一步」继续。
3. 想提前看下次换窗会装回什么：`handoff_window action:"preview"`。
4. 要换会话继续：原会话 `handoff_note action:"export"`，新会话 `action:"import"`。
5. 新会话开工前，系统提示会先带本项目往期任务的**小便签标题索引**（标题、做过的数、失败数、涉及文件）：先扫一眼，别重做、别重试死路；要细节或文件位置用 `handoff_library action:"task"`。

便签里记这些东西：目标、约束、已确认事实、已做改动（带验证状态）、死路、剩余计划、下一步、已读指针、状态快照。

写入默认与上一版合并：约束、事实、死路、指针取并集；其余字段这次没传就沿用上一版。要整张重写，用 `mode:"replace"`。
合并后超过上限时，会自动归档最旧的旧条目（旧内容仍在会话日志里、按归档指针可回捞；这次新写的内容都保留），不用整篇重写；只有新写的内容本身就超限才会被拒，并提示先做「事实摘要」。

工具三个：

| 工具 | 动作 |
| --- | --- |
| `handoff_note` | `write` / `status` / `clear` / `export` / `import` / `debug` |
| `handoff_window` | `preview`（下次换窗会装回什么）/ `status`（当前策略与引擎自检） |
| `handoff_library` | `tasks`（往期任务标题列表，可按 `project` / `query` 过滤）/ `task`（按 `id` 或 `query` 看一张任务卡：做过的 / 失败总结 / 文件位置 / 来源）/ `search`（关键词，可按 `kind=done|fail`、`project` 过滤）/ `list`（最近条目）/ `stats`（统计与库文件） |

命令 `/handoff` 随时看当前便签。

> **别把密码、令牌、密钥写进便签。** 便签会长期留在会话日志里、每次随请求发送，还可能被 `export` 带到别的会话。写进疑似凭据会在保存结果和 `export` 里报警；`export` 会把疑似敏感片段换成占位符。凭据请写成指针（如「凭据见某某配置」）。

## 分类库与任务归类卡（跨会话继承）

长任务常在多个会话里推进同一件事。模型换个会话就要重新查「之前做过什么、哪些路试过不通」；改旧东西时又忘了文件位置，只能重新全代码查找。分类库把每次任务归成一张**任务卡**，并沉淀「做过的 / 失败总结」条目：

- **任务卡**：每次任务一张，字段有标题（取便签目标的第一句）、状态（`进行中` / `已完成`（便签 `goal_done`）/ `已结束`（`handoff_note clear` 收尾））、做过的数、失败数、**涉及文件**（从便签的改动/死路/指针/约束里抽出的路径和文件名，去重最多 16 个）、来源（会话 / `seq` / `note_id`）和 id。写便签（`write` / `import`）自动新建或更新本任务的卡；`clear` 把任务记为「已结束」；`goal_done: true` 记为「已完成」。历史回填时，清空过或超过 24 小时没再更新的任务记为「已结束」，最近还在写的是「进行中」。
- **任务前先扫标题**：新会话的系统提示自动带一段「便签纸 · 分类库（往期任务小便签 · 先扫标题）」——本项目往期任务的标题索引：`[状态] 标题 — 做过的 N / 失败 M · 文件：…（id）`，按最近更新排最多 10 个，总长 ≤ `libraryDigestChars`（默认 1200 字；当前约 770 字）。先扫标题判断是不是做过的任务、要改的东西在哪个文件；要看某张卡的细节或条目，用 `handoff_library action:"task" id:"<id>"`。库里还没有任务卡时退回旧的条目摘要。
- **采集**：每次 `handoff_note write` / `import` 成功时，把便签里的 `changes`（做过的，带 `verified` / `unverified` / `failed`）和 `dead_ends`（失败总结）记进库；后面的自动归档/裁剪不会再把它们从库里带走。含疑似凭据的条目不进库；后台 preset（默认 `fishbowl-town`）不读不写。
- **分类**：每条带 `kind`（`done` 做过的 / `fail` 失败总结）和 `project`（会话工作目录名，例如 `default-workspace`、`yixi`）；同一条文本跨会话只存一条（去重，累加出现次数并更新最近来源）。
- **按需查**：`handoff_library action:"tasks"` 列往期任务标题（可 `query:"关键词"` 过滤标题/文件）；`action:"task" id:"<id>"`（或 `query`）看一张任务卡：状态、来源、涉及文件、最近做过的 / 失败总结（带 `dsh-session:<会话>#seq=<n>` 归档指针，可回捞原文）；`action:"search" query:"…"`（可加 `kind` / `project`）搜条目；`action:"list"` 看最近条目；`action:"stats"` 看统计、任务卡计数与库文件位置。
- **库文件**：默认 `$DSH_HOME/handoff-note/library.json`（`DSH_HOME` 缺省 `~/.dsh`；可用 `libraryFile` 覆盖）。本机持久化，不随会话删除；`libraryMaxEntries` 默认 1000 条，超出按最近出现时间保留。
- **历史回填**：升级前写过的便签也能进库并归成任务卡——`node tools/backfill-library.mjs`（只读会话日志，可重复运行；`--dry-run` 空跑）。

**不会把整张便签带进下一个任务**：便签段只属于当前会话；新会话没有自己的便签时，只带**往期任务的小便签标题索引**（当前约 770 字，硬上限 `libraryDigestChars` 1200 字，最多 10 个任务；不是整张便签、也不是全部条目）。而且默认**只在当前会话还没写便签时**注入——一旦新会话写下自己的便签，就由当前便签接管，不再每次请求重复带这段索引（要查仍可用 `handoff_library`）。想让有便签后也一直带，设 `libraryDigestOnlyWithoutNote: false`；想完全关掉自动注入设 `libraryDigestChars: 0`。

分类库只读不改会话；关掉它不影响便签与换窗（`libraryEnabled: false`）。

## 配置

包里自带的 `cordis.patch.yml` 就是这份配置（一行 `handoff-note`）。**最省事的改法是直接改它**——link 安装改仓库里的文件，安装包就改 profile 的 `node_modules/dsh-handoff-note/cordis.patch.yml`，然后重装/重启。

也可以在 profile 的 `cordis.patch.yml` 里加同 id 的覆盖，但注意：**patch 会整份替换这一行的 `config`**，只写想改的键会把其它键打回代码默认值（`thresholdRatio` 0.9、`retainTail` false、`requireNote` false…）。所以要覆盖就把下面的键全部写进去。插件页不显示配置表单。

常用项（「本包配置」是包里自带的 `cordis.patch.yml` 已经设好的值）：

| 键 | 代码默认 | 本包配置 | 作用 |
| --- | --- | --- | --- |
| `pressureThreshold` | 0.8 | 0.7 | 上下文到多少时提醒写便签 |
| `maxNoteChars` | 3000 | 4500 | 便签字数上限 |
| `remindTurnFloor` | 0.75 | 0.75 | 轮次类提醒（没便签兜底 / 久未更新）只在上下文到 `pressureThreshold × 该值` 以上才发；0 = 不设地板 |
| `remindSkipPresets` | `[]` | `['fishbowl-town']` | 这些 agent preset 的会话完全不发提醒（后台房间/自动任务） |
| `libraryEnabled` | true | true | 分类库总开关（采集 + 摘要注入 + 工具） |
| `libraryDigestChars` | 1200 | 1200 | 分类库往期任务标题索引注入系统提示的字数上限；0 = 不注入（只采集与查询） |
| `libraryDigestOnlyWithoutNote` | true | true | 只在当前会话还没有自己的便签时注入标题索引（新任务起步继承）；写下便签后由当前便签接管，要用时查 `handoff_library` |
| `libraryMaxEntries` | 1000 | 1000 | 库最多保留多少条（超出按最近出现保留） |
| `librarySkipPresets` | `[]` | `['fishbowl-town']` | 这些 agent preset 的会话不读不写分类库 |
| `libraryFile` | `''`（默认 `$DSH_HOME/handoff-note/library.json`） | 同左 | 自定义库文件路径 |
| `thresholdRatio` | 0.8 | 0.8 | 上下文到多少时换窗 |
| `retainTail` | 宿主 0.4 默认 false | true | 换窗时是否保留一段原始对话（只有自动水位压缩会保留；手动 `/compact` 与上下文溢出恢复不保留尾部） |
| `retainRatio` | 0.16 | 0.16 | 保留最近多少比例（`retainTail` 开着才生效） |
| `requireNote` | false | true | 自动水位压缩时没便签先跳过本次 |
| `requireNoteMaxSkips` | 3 | 3 | 最多跳过几次（第 4 次照常压缩） |
| `maxChars` | 2000 | 2000 | 重建说明的字数预算 |

全部配置项见 [docs/DETAIL.md](docs/DETAIL.md) 的「配置」一节。

## 停用与回退

- **整个不用了**：在插件页关掉「便签纸」的总开关。DSH 自带的摘要压缩会回来，便签的工具、提示段、提醒也一起停掉。
- **只要便签、不要换窗**：把包里的 `cordis.patch.yml` 改成下面这样，然后重新安装。

```yaml
- id: compaction-basic
  disabled: false
- insert:
    - id: handoff-note
      name: 'dsh-handoff-note/note'
      config:
        pressureThreshold: 0.7
        maxNoteChars: 4500
```

注意：别用插件详情页里那一行的行内开关来停用——它不会把 DSH 自带的压缩引擎带回来，结果是没有压缩。要停就用总开关。

## 兼容性

- DSH 0.1.0（0.1.0-rc.2 起）~ 0.4.0-rc.2（`engines.dsh: ">=0.1.0-0 <0.5.0-0"`；DSH 0.5.0 之前，含 0.4.1-alpha.x）。
- 旧版宿主上的差异（插件自动处理，不用改配置）：
  - **DSH 0.1.0–0.3.x**：宿主的 `BasicCompactionEngine` 没有 `retainTail` 开关（始终保留尾部，`retainRatio` 生效）；插件检测到后不会把 `retainTail` 传给旧版（旧版会拒绝不认识的配置键），换窗照常保留尾部。0.4.0 起才需要显式 `retainTail: true`（本包已设）。
  - **DSH 0.1.0–0.2.2**：旧 `tokenMeter` 没有 `contextPressure()`；水位改用 `measure(session).totalTokens` ÷ 最近 `request/context` 的 `contextWindow`（没有该事件时读请求头的 `contextWindow`）。都读不到时按「水位未知」处理：不提醒，也不跳过自动压缩。
  - **DSH 0.1.0–0.1.6**：旧 `systemPrompt` 不支持 `interpolate:false`，提示段里的 `{{` 会被当模板变量；插件在这些版本上给 `{{` 中间插零宽空格（显示不变），避免便签/分类库内容里有 `{{` 时渲染报错。
  - 工具（`handoff_note` / `handoff_library` / `handoff_window`）、`/handoff` 命令、`agent/created` 与 `agent/pre-step` 事件、会话事件结构在 0.1.0–0.4.0 上一致。
- 引擎位置：桌面版按 `resources/.../app.asar|app/.../dsh/node_modules/@deepseek-ai/dsh-compaction-basic` 找；CLI / npm 安装（pnpm）按入口脚本的真实路径在 `.pnpm` 的宿主 `node_modules` 里解析；都失败才退回裸包名 import。
- 实测范围：真实 DSH 0.1.0-rc.8 CLI 启动（临时 `DSH_HOME`）并确认 `handoff_note` / `handoff_window` / `handoff_library` 三个工具进入请求头；**0.1.0-rc.8、0.1.7-rc.2、0.2.1-rc.5、0.2.3-alpha.4、0.3.0-rc.5** 宿主包上加载引擎、构造（自动丢弃 `retainTail`）、`summarize()` 与 `handoff_window status`（版本号均正确识别）；0.1.6-alpha.2 / 0.4.0-alpha.1 / 0.4.1-alpha.2 的宿主引擎接口做了逐项核对（`compactIfNeeded` / `compactNow` / `summarize` 齐全，`retainTail` 仅 0.4+ 有）；0.4.0-rc.2 上完整实测（工具、提示段、分类库、任务卡、自动换窗）。
- 换窗在 0.3.0-rc.5（旧版 0.1.6/0.1.7）上端到端实测过；**0.4.0-rc.2 下首次真实自动换窗已观测**（session `45d526dd`，12-31）：`compaction/summary` 带 `provider=handoff-window`、`model=note-assembly`、无 `llmStreamCall`/`rawOutput`/`usage`，重建段 477 字，尾部原始消息保留。记录里没有 `llm` 这个字段。
- **注意**：换窗引擎按宿主内部路径加载 `dsh-compaction-basic`，并停用宿主自己的 `compaction-basic` 行。如果 DSH 改了包布局/接口，这一行插件会加载失败，而宿主压缩已被 patch 停用 → 该 profile 会没有压缩。`engines.dsh` 覆盖 0.1.0–0.4.x 线；升级 DSH 后请先跑 `handoff_window action:"status"`，看「引擎自检」「宿主 DSH 版本」「引擎来源」三行。
- 若某个 preset 换了压缩后端行 id，换窗不会接管；升级后看 `handoff_window status` 与 `compaction/summary.provider`。
- 自检：`node test/_selftest_handoff.mjs`（279 项，含闸门流程、裁剪顺序、自动归档、敏感信息、提醒地板、分类库与任务卡、新旧水位读取）。

## 目录

```
index.js            # 插件入口：继承换窗引擎，构造时挂上便签
note.js             # 便签：工具、系统提示段、提醒、命令
window.js           # 换窗：继承宿主压缩引擎，只覆写 summarize()
lib/handoff.js      # 便签的纯函数：字段、折叠、校验、评分、渲染
lib/window.js       # 换窗的纯函数：重建清单装配、便签闸门
lib/library.js      # 分类库：条目/任务卡、路径抽取、标题索引摘要、去重/搜索/库文件存取
tools/backfill-library.mjs   # 回填历史会话的做过的/失败总结与任务卡进分类库
test/_selftest_handoff.mjs   # 自检（279 项）
cordis.patch.yml    # 停用宿主 compaction-basic + 插入本插件
docs/DETAIL.md      # 设计说明（行为、配置、边界）
locale/ icon.svg    # 插件页标题/描述与图标
```

## License

MIT
