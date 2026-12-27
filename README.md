# 便签纸 · dsh-handoff-note

一个给 DeepSeek Harness 用的长任务记忆插件。

长任务跑到上下文快满时，它把任务状态写成一张结构化的便签，放进每次请求的系统提示里；
上下文被压缩（换窗）时，用这张便签拼出新的上下文，而不是让模型再写一份摘要。
换窗不调用模型，换掉的历史也仍能按归档指针回查。

当前版本 **0.1.7** · 支持 DSH **0.3.0-rc.4 ~ 0.4.0-rc.1**（实测 0.3.0-rc.5 / 0.4.0-rc.1）· MIT 协议

## 它做了什么

- **便签常驻系统提示。** 便签写好后，每次请求都会带上它。它不占对话历史，所以压缩、换窗都带不走。
- **换窗不用模型。** 上下文到 80% 时触发压缩：最近 16% 的对话原样保留，前面被压掉的部分换成一份按便签拼出来的「重建说明」，并留下归档指针。全过程不调用模型。
- **该写的时候提醒。** 上下文到 70% 时提醒写便签；便签几轮没更新也会提醒；连续不写会自动降低提醒频率。
- **没便签先不压。** 没写便签时，压缩会先推迟（最多 3 次），给模型机会补写；到 95% 或读不到水位时不再推迟，避免卡住。

## 安装

需要 DSH 0.3.0-rc.4 或更高（0.5.0 之前）。一行装，不用账号：

```sh
plugin_manager action=install_bundle target=https://github.com/AkeFun/dsh-handoff-note/releases/download/v0.1.7/dsh-handoff-note-0.1.7.tgz
```

也可以下载 release 里的 `dsh-handoff-note-0.1.7.zip`，解压后把目录路径传给 `install_bundle`。

装好后插件页里是「便签纸」一个插件、一个开关。再确认一下：

```
handoff_window action:"status"    # 引擎自检、触发阈值、保留尾部
handoff_note   action:"status"    # 当前便签、上下文水位、提醒状态
```

## 用法

正常干活就行：

1. 上下文到 70% 时模型会收到提醒，用 `handoff_note` 写便签；也可以随时让它写。
2. 到 80% 自动换窗，新窗口里带着这张便签，模型从「下一步」继续。
3. 想提前看下次换窗会装回什么：`handoff_window action:"preview"`。
4. 要换会话继续：原会话 `handoff_note action:"export"`，新会话 `action:"import"`。

便签里记这些东西：目标、约束、已确认事实、已做改动（带验证状态）、死路、剩余计划、下一步、已读指针、状态快照。

写入默认与上一版合并：约束、事实、死路、指针取并集；其余字段这次没传就沿用上一版。要整张重写，用 `mode:"replace"`。

工具就两个：

| 工具 | 动作 |
| --- | --- |
| `handoff_note` | `write` / `status` / `clear` / `export` / `import` / `debug` |
| `handoff_window` | `preview`（下次换窗会装回什么）/ `status`（当前策略与引擎自检） |

命令 `/handoff` 随时看当前便签。

## 配置

改 profile 的 `cordis.patch.yml` 里 `handoff-note` 这一行的 `config`。插件页不显示配置表单，都在这个文件里改。

常用项（「本包配置」是包里自带的 `cordis.patch.yml` 已经设好的值）：

| 键 | 代码默认 | 本包配置 | 作用 |
| --- | --- | --- | --- |
| `pressureThreshold` | 0.8 | 0.7 | 上下文到多少时提醒写便签 |
| `maxNoteChars` | 3000 | 4500 | 便签字数上限 |
| `thresholdRatio` | 0.8 | 0.8 | 上下文到多少时换窗 |
| `retainTail` | 宿主 0.4 默认 false | true | 换窗时是否保留一段原始对话 |
| `retainRatio` | 0.16 | 0.16 | 保留最近多少比例（`retainTail` 开着才生效） |
| `requireNote` | false | true | 没便签时先推迟换窗 |
| `requireNoteMaxSkips` | 3 | 3 | 最多推迟几次 |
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

- DSH 0.3.0-rc.4 ~ 0.4.0-rc.1（`engines.dsh: ">=0.3.0-rc.4 <0.5.0-0"`）。
- 换窗在 0.3.0-rc.5 上端到端实测过：压缩记录里 `provider=handoff-window`、不调用模型。0.4.0-rc.1 上工具、提示段、提醒、配置、自检均已验证；首次自动换窗（到 80%）尚待发生——发生时 `compaction/summary` 应为 `provider=handoff-window`、`llm=false`。
- 若宿主再改压缩接口，或某个 preset 换了压缩后端，换窗可能不接管；升级 DSH 后先跑一次 `handoff_window action:"status"` 看「引擎自检」和「保留尾部」。
- 纯函数自检：`node test/_selftest_handoff.mjs`（197 项）。

## 目录

```
index.js            # 插件入口：继承换窗引擎，构造时挂上便签
note.js             # 便签：工具、系统提示段、提醒、命令
window.js           # 换窗：继承宿主压缩引擎，只覆写 summarize()
lib/handoff.js      # 便签的纯函数：字段、折叠、校验、评分、渲染
lib/window.js       # 换窗的纯函数：重建清单装配、便签闸门
test/_selftest_handoff.mjs   # 纯函数自检（197 项）
cordis.patch.yml    # 停用宿主 compaction-basic + 插入本插件
docs/DETAIL.md      # 设计说明（行为、配置、边界）
locale/ icon.svg    # 插件页标题/描述与图标
```

## License

MIT
