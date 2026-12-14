# dsh-preset-doctor 🩺

**DeepSeek Harness (DSH) 会话预设医生**：扫描并修复旧会话绑定的失效 agent 预设。

English summary at the bottom. / English summary at the bottom.

> ⚠ **v0.1.0 用户请务必升级**：v0.1.0 的 fix 会把多帧 zstd 会话日志按"单帧"重写，
> 导致正文帧丢失、旧会话被清空（正是本插件要修的那种"会话打不开"的另一种形态）。
> v0.1.1 重写了写入逻辑：只替换元数据帧，正文帧逐字节原样保留，写后逐字节校验尾部。
> 如果已经用 v0.1.0 跑过 fix 且丢失了会话内容：内容只存在于你修复前的备份里
> （`~/.dsh/preset-doctor/backups/<时间戳>/` 是改动前原样备份，正文还在里面），可用 v0.1.1+ 重跑或手工恢复。

## 解决什么问题

DSH 里每个会话在元数据里绑定了一个 agent 预设（模式）。**提供该预设的插件被停用或升级移除后，预设从网关消失**，这些旧会话就再也无法恢复或继续：

```
resume failed for session "session-xxxx": RemoteError: Unknown agent preset: ops-ptc (gateway/internal)
新建会话失败：agent-preset/not-found: Unknown agent preset: ops-ptc
```

更糟的是，新建会话会记住上次选的预设——于是**连新建都失败**，整个应用看起来“坏了”。

dsh-preset-doctor 提供一条聊天命令，直接把失效的绑定改回有效预设（默认 `standard`），让旧会话全部复活。

## 安装

**方式一：CLI（推荐）**

```bash
dsh plugin --profile web add github:Hyper-pp/dsh-preset-doctor
```

**方式二：插件市场**

打开「插件市场」→「直接安装」，粘贴上面的 `github:Hyper-pp/dsh-preset-doctor`。

安装后重启 DSH 生效。

## 使用

在任意聊天输入框里：

| 命令 | 作用 |
| --- | --- |
| `/preset-doctor` | 扫描所有会话，汇报预设分布，标出未知/失效的预设 |
| `/preset-doctor fix` | 把所有失效预设的会话改回 `standard` |
| `/preset-doctor fix ops-ptc` | 只把绑定了 `ops-ptc` 的会话改回 `standard` |
| `/preset-doctor fix ops-ptc --to cordis` | 改成指定目标预设 |
| `/preset-doctor help` | 帮助 |

修完**完全退出 DSH（含托盘）再重开**，旧会话即可正常打开。

## 安全设计

- **只动一个字段**：仅改会话文件（zstd 压缩的 JSONL）第一行元数据里的 `"agentPreset":"..."`，聊天记录一个字节不碰。
- **先备份后写入**：每个被修改的文件先原样复制到
  `~/.dsh/preset-doctor/backups/<时间戳>/<原目录结构>/`，想回滚直接复制回去即可。
- **原子写回**：写临时文件后 rename，中途断电不会留半个文件。
- **写后校验**：重新解压核对字段；校验失败自动用备份回滚。
- **只认已知格式**：只处理 `sessions/**/session.v4.jsonl.zstd`，其他文件一律不碰。

## 设置项

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| `extraValidPresets` | 除 standard 外同样视为有效的预设名（逗号/空格分隔），如你还装着 liangshen 等模式插件 | 空 |
| `repairTarget` | 修复目标预设 | `standard` |
| `dshHome` | DSH 主目录 | `~/.dsh`（或 `$DSH_HOME`） |

## 兼容性

- 需要 DSH 桌面端（网关 Node ≥ 22.15 / ≥ 23.8，原生 `node:zlib` zstd 支持；DSH 官方桌面版自带的 Node v24 满足）。
- 无任何 npm 运行时依赖，纯 Node 标准库实现。
- 会话存储布局变化（未来版本若改格式）时，本插件会拒绝处理而不是写坏文件。

## 背景：这次事故是怎么发生的

某天 `dsh-ops` 插件因与新版 DSH 不兼容被自动停用，它注册的 `ops-ptc` 预设随之消失；但大量旧会话和“新建会话的默认预设”都还绑着这个名字 → 恢复失败、新建失败。本插件就是为这类场景准备的自救工具。

---

## English

**dsh-preset-doctor** is a DeepSeek Harness plugin that scans every session's `agentPreset` binding under `~/.dsh/sessions/**/session.v4.jsonl.zstd` and repairs sessions bound to presets that no longer exist (typically because the plugin providing them was disabled or upgraded away), which otherwise fail with `agent-preset/not-found: Unknown agent preset: xxx`.

Commands: `/preset-doctor` (scan), `/preset-doctor fix [preset] [--to target]` (repair, default target `standard`).

Safety: only the `agentPreset` field on the metadata line is rewritten; every modified file is backed up to `~/.dsh/preset-doctor/backups/<timestamp>/`, written atomically, and verified by re-decompression with automatic rollback. Chat contents are never touched.

Requires Node ≥ 22.15 / ≥ 23.8 (native `node:zlib` zstd). No runtime dependencies. MIT licensed.
