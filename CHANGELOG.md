# 更新记录（CHANGELOG）

格式：每个版本写清「修了什么 / 改了什么」；最新的在最上面。

## 0.1.3 — 2026-12-23

**变更**
- `cordis.patch.yml` 默认打开 `requireNote` 便签闸门（`requireNote: true` / `requireNoteMaxSkips: 3`）：
  没有便签时先**推迟压缩**，最多推迟 3 次后强制用退化装配放行；水位 ≥95% 或读不到水位时不推迟（含 `context-overflow` 恢复）。

**文档**
- README / DETAIL 补多 preset 核对记录：`standard`、`cordis` 实测走本引擎；5 个内置 preset 压缩组结构相同（同一个 `compaction-basic` 行 id 被本 patch 停用，回落到主机引擎）；`chat`/`minimal`/`ptc` 无会话实测、结构同上。

## 0.1.2 — 2026-12-23

**修复**
- `handoff_note` 的工具描述与并集新语义不一致（字段说明还写着「整张替换」）→ 改为「这次传了才整张替换、没传沿用上一版；要清空显式传空」。
- 0.1.1 用同版本号重传 tarball 后被 pnpm 缓存复用（装到的还是旧文件）→ 0.1.2 以同一份内容重新发版，保证可安装版本与仓库一致。

**说明**：无代码行为变更（行为修复在 0.1.1）。

## 0.1.1 — 2026-12-23

**修复**
- **并集写入不再清空省略的整段**：并集（默认）时，`changes` / `next_plan` / `state_snapshot` / `goal_done` / `note_id` 这次**没传就沿用上一版**，显式传空（如 `changes: []`）才清空。之前省略会被补成空值，真实会话里 r31 的「已做改动」「剩余计划」「状态快照」因此丢过。
- **`requireNote` 闸门在接近上限时不推迟**：水位 ≥95% 或读不到水位时直接放行压缩（含 `context-overflow` 恢复路径），否则会把已经超限的会话卡死。

**优化**
- 撞 3000 字上限时提示可调大 `maxNoteChars`；本包 patch 设 `maxNoteChars: 4500`（实测 34 次写入有 10 次撞顶被拒）。
- `handoff_note` 工具描述与文档同步并集新语义；README / DETAIL 补真实会话数据与 DSH 0.3.0-rc.5 兼容说明。

**测试**：自检 186 → **193 项** ALL PASS。

## 0.1.0 — 2026-12-13

**首个公开版本**
- `handoff_note`：结构化交接便签（目标 / 约束 / 已确认事实 / 已做改动 / 死路 / 剩余计划 / 下一步 / 已读指针 / 状态快照），写入默认与上一版并集；支持 `status` / `clear` / `export` / `import` / `debug`。
- 便签存在时随每次请求进入**系统提示**（不随压缩/换窗丢失）。
- `handoff-window`：继承宿主压缩引擎、只覆写 `summarize()`，用便签装配替换 LLM 摘要（原始任务 + 便签指针 + 回捞指针 + 上一轮最后回复 + 归档指针）；80% 触发、保留尾部 16%、**不调用模型**（`provider=handoff-window`）。
- 提醒：水位 / 滚动 / 收尾三档，连续未写自动退避；`requireNote` 闸门（此版默认关）。
- `handoff_window` 工具：`preview` 看下次会装回什么；`status` 看策略、闸门计数与引擎自检。
- 兼容 DSH 0.3.0-rc.1；186 项纯函数自检 ALL PASS；MIT。
