# dsh-rescue-sentinel

模型挂掉时的"黑匣子 + 手动挡"。它解决的问题是：**引擎还活着，但每条消息都报错，这时候你没有任何工具能改配置文件。**

## 为什么需要它

本机实测过的硬约束：

| 通道 | 能否改 `/data/data/<app-id>` |
|---|---|
| 本机无 root | ✗ |
| `run-as` | ✗（app 非 debuggable） |
| Shizuku（`uid=2000(shell)`） | ✗ |
| 外部文件管理器 | ✗ |
| **引擎自己的插件** | ✓ 唯一 |

所以救援必须是一个跑在引擎里的、**极简且加载期绝不抛错**的插件。

## 工作方式

```
你（浏览器救援台 / 任何文本工具）
        │  写一个 dsh-rescue-*.json 到 /sdcard/Download/
        ▼
救援哨兵（引擎启动后 2.5 秒扫描）
        │  执行 → 改 patch / 改状态 / 导日志
        ▼
/sdcard/Download/工作台/dsh救援/logs/sentinel.log  ← 执行记录
```

支持的指令：

| action | 作用 |
|---|---|
| `disable-plugin` | 在 profile patch 里给目标 id 加 `disabled: true`（自动备份） |
| `enable-plugin` | 移除 `disabled: true` |
| `suspend-bundle` / `resume-bundle` | 写 `extensions-state.json` 的 `suspended` |
| `safe-mode` / `unsafe-mode` | 开关安全模式 |
| `restore-patch` | 用最近的 `cordis.patch.yml.bak-*` 覆盖 |
| `snapshot-logs` | 导出日志、启动记录、崩溃记录到救援目录 |
| `self-check` | 下一轮组装时审计工具 schema |

指令文件格式：

```json
{ "dshRescue": 1, "action": "disable-plugin", "target": "mobile-tables", "reason": "一问就 400" }
```

## 另外两件事

1. **工具 schema 自检**：每次组装系统提示时审计所有工具的 `parameters`，
   发现"顶层没有 `{type:'object',properties:{}}` 外壳"这种会 400 的写法就记进日志。
2. **事后提醒**：记录到请求错误后，会通过动态上下文提醒模型
   "上次出过错，先看现场再说明，恢复后写进事故簿"。

## 工具

- `rescue_status` — 安全模式、被暂停的包、最近崩溃、待执行指令、日志尾部
- `rescue_queue` — 让模型自己排一条救援指令（担心重启后不可用时的兜底）

## 安装

把 `cordis.patch.yml` 里的 insert 项追加到 profile 的用户层 patch，重启 DSH 生效。

装上引擎前必须先跑：

```sh
node ~/dsh-home/skills/dsh-plugin-safety/scripts/check-plugin.mjs ~/files/home/dsh-rescue
```

## 安全设计

- `apply` 全程 try/catch，任何一步失败都只降级本插件能力
- 配置非法时**空转**（注册零贡献）而不是抛错，避免牵连引擎
- 所有文件写入都是"先备份 + tmp + rename"，失败退回直接写
- 所有事件监听器包 `guarded()`，绝不让异常逃逸
- 不往 stdout 打印任何东西（SDK 通道是 JSON-RPC）

## 外部为什么进不来（为什么必须靠指令文件）

无 root、app 非 debuggable 的 Android 上，外部工具（MT 管理器、Shizuku、run-as）
**都进不了** `/data/data/<app-id>`。所以救援动作全部改走"指令文件 + 救援台"：
浏览器读不到私有目录，但能下载文件到 `/sdcard/Download/`；哨兵启动后扫描并执行这些指令。
救援台（`rescue-console/index.html`）负责可视化地挑选插件并生成指令。


## 插件清单导出

启动时还会把当前装载的插件写成 `/sdcard/Download/工作台/dsh救援/plugins-data.js`，
救援台用 `<script src="plugins-data.js">` 直接读取（`file://` 下不受 CORS 限制），
所以点选禁用/启用不需要任何文件权限。
