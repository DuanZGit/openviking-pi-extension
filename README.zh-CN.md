# OpenViking pi / pi-web 扩展（`v2.1.0`）

<p align="center"><a href="./README.md">English</a> | <strong>中文</strong></p>

面向 `@earendil-works/pi-coding-agent` 与 `@agegr/pi-web` 的零依赖、高性能 OpenViking `v0.5.9` 上下文扩展。

本仓库是对官方 OpenViking pi 扩展的零依赖重写版：彻底移除 `@modelcontextprotocol/sdk` 与 `ajv`（`node_modules/`），消除 `pi-web` 多标签场景下的长连 `GET /mcp` SSE 流与进程级单例污染，并新增 `/va`、`/vd` 会话记忆吸收与归档/删除指令。

## 核心特性

- **零 npm 依赖**：完全基于 Node 原生 `fetch`、`node:fs`、`node:crypto` 与自研轻量 JSON Schema 校验器（`lib/schema.mjs`）。
- **无状态 Streamable HTTP MCP（`lib/http.mjs`）**：直接走无状态 `POST /mcp`（匹配 OpenViking `v0.5.9` 服务端 `stateless_http=True`），在 `pi-web` 多会话间共享 60 秒单飞工具目录缓存，0 条 `GET /mcp` SSE 长连接、0 个 `process.on("exit")` 监听器泄漏。
- **`pi-web` 多会话隔离（`index.ts`、`lib/config.mjs`）**：按每次回调的 `ctx.cwd` 动态解析配置（不再锁死 `process.cwd()`），在 `session_start` / `session_before_switch` / `session_tree` / `session_shutdown` 严格切换并隔离会话状态；使用引用计数维护 `globalThis.__OPENVIKING_PI_EXTENSIONS__`；禁止工作区配置覆盖凭据、服务端地址、`sealSecrets` 或触发 `${VAR}` 展开。
- **mtime 缓存配置热重载（`lib/config.mjs`）**：按 `OPENVIKING_*` 环境变量 → 工作区 `.openviking/` → `~/.openviking/ovcli.conf` → `~/.openviking/ov.conf` 分层加载并缓存文件 mtime/size；保留显式 `0` 值（如 `recallDedupTurns: 0`）。
- **Prompt-Cache 稳定召回（`lib/recall.mjs`）**：基于进程/随机临时文件原子写的无冲突异步 `RecallLedger`、`exclude_uris ≤ 200` 严格去重上限、跨轮 URI 去重，以及 60 秒单飞共享的会话开场缓存（`profile.md` + 记忆目录 + skill 目录）。
- **可靠捕获与提交（`lib/capture.mjs`）**：幂等反回流上下文剥离、单调分支游标（兼容旧版 v1 嵌套 `cursor` 平滑迁移）、256 KB / 30 条双上限与 deadline 感知 `/messages/batch` 分批上报、7 天离线队列 FIFO 提交屏障，以及 0 写入空会话防 404 守卫。
- **会话一键收尾命令（`lib/session-actions.mjs`）**：内置 `/va`（吸收记忆并归档）与 `/vd`（吸收记忆并删除本地会话），采用严格「先 commit、成功后再动本地文件」的故障保护并同步 `pi-web` 状态与索引。

## 安装方式

### 方式一：通过 `pi` 从 GitHub 直接安装

```bash
pi install git:github.com/DuanZGit/openviking-pi-extension
```

### 方式二：克隆到 `~/.pi/agent/extensions/openviking`

```bash
git clone https://github.com/DuanZGit/openviking-pi-extension.git ~/.pi/agent/extensions/openviking
```

> **注意**：如果扩展已放在 `~/.pi/agent/extensions/openviking`，切勿再将其写入 `~/.pi/agent/settings.json` 的 `packages` 数组中，否则 `pi` 会重复加载两次扩展导致消息重复写入。可执行 `node scripts/doctor.mjs` 一键检查。

在 `pi-web` 中安装后，执行 `/reload` 或重启 `pi-web.service` 生效。

## 斜杠命令

| 命令 | 别名 | 行为说明 |
| :--- | :--- | :--- |
| `/va` | `/viking archive` | 仅在代理空闲时（`ctx.isIdle()`）执行。先强制同步当前分支并向 OpenViking 发起全量 commit（`keep_recent_count: 0`）；成功后通过 `<path>.lock` 目录锁原子更新 `pi-web-session-state.json`（写入 `archivedAt`），保留 `.jsonl` 文件并调用 `ctx.shutdown()` 释放会话（不重复 commit）。若服务端报错（`503`、`403` 或队列积压）则立即中止并保留原状。 |
| `/vd` | `/viking delete` | 仅在代理空闲时（`ctx.isIdle()`）执行。先强制同步当前分支并向 OpenViking 发起全量 commit（`keep_recent_count: 0`）；保留 OpenViking 服务端记忆与异步抽取，仅删除本地 `.jsonl` 文件、重挂子分叉 `parentSession`、清理 `pi-web-session-state.json` / `pi-web-session-index.json` 与本地 `hook-state` / `pi-recall-ledger` 缓存并退出会话。commit 失败时绝对不删本地文件。 |
| `/viking commit` | — | 强制将当前会话未提交对话同步并 commit 到 OpenViking，不归档也不关闭会话。 |
| `/viking` | — | 查看扩展版本、当前 OpenViking 会话 ID、工作区 `peerId` 与生效的 MCP 工具数量。 |

## 配置模板（匹配 OpenViking `v0.5.9`）

仓库 `examples/` 目录提供了脱敏后的参考配置模板：

- [`examples/ov.conf.example`](./examples/ov.conf.example)：服务端配置模板，包含 `retrieval.apply_rerank_to_context: false`、关闭深度思考与输出截断的 `vlm` / `query_planner` 配置（`thinking: false`、`reasoning_effort: "none"`、`max_tokens: 16384`）、`storage.agfs.pathlock.provider: "sqlite"`、`server.gc_freeze_on_startup: true` 与 `user_config_defaults.auto_commit_policy`。
- [`examples/ovcli.conf.example`](./examples/ovcli.conf.example)：客户端/扩展配置模板，包含 `recallQueryExpansion: "off"`、`recallCompress: "off"`、`scoreThreshold: 0.79`、`recallDedupTurns: 8` 及对齐的 `mcpToolAllow`（含 `session_history`、`rm`、`mv`）。

复制模板到 `~/.openviking/` 并填入你的密钥后，请确保权限为 `600`：

```bash
chmod 600 ~/.openviking/ov.conf ~/.openviking/ovcli.conf
```

## 诊断与巡检脚本

- [`scripts/doctor.mjs`](./scripts/doctor.mjs)：检查重复注册、`ovcli.conf` 权限、CLI 与服务端 `v0.5.9` 版本一致性、`/health`、`/ready`、鉴权、无状态 `POST /mcp`、上下文检索探针耗时及本地队列（支持 `--json` / `--offline`）。
- [`scripts/ov-dupcheck.sh`](./scripts/ov-dupcheck.sh)：直接调用 OpenViking REST API 检查近期活跃 `pi-*` 会话是否存在重复捕获消息（`bash scripts/ov-dupcheck.sh --all`）。

## 运行测试与自检

```bash
node --test tests/*.test.mjs
node scripts/doctor.mjs
```

## 开源协议与致谢

本项目采用 [Apache License 2.0](./LICENSE) 协议开源。

OpenViking 协议对接规范及随附的 `skills/` 目录源自 [`volcengine/OpenViking`](https://github.com/volcengine/OpenViking)（`v0.5.9` 中的 `examples/pi-coding-agent-extension` 与 `examples/agent-hook-plugin`，Apache-2.0）。
