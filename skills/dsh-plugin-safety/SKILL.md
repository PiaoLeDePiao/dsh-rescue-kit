---
name: dsh-plugin-safety
description: 在本机 DSH-Android 安装、调试或修改插件（尤其 file:// 本地插件）时必须遵守的安全流程：区分加载期/请求期故障、安装前三道硬闸、灰度与回滚、模型不可用时的外部救援通道。曾发生工具 schema 非法导致全部对话 400 的事故，装插件前必须读。
---

# DSH 插件安全安装与救援

## 一句话结论
**加载期错误只弄坏插件，请求期错误弄坏整个模型。** 后者靠模型自己是救不回来的——必须提前留好外部通道。

## 两类故障（判断标准先看这个）

| | 加载期 | 请求期 |
|---|---|---|
| 典型原因 | `apply()` 抛错、import 失败、服务缺失、配置非法 | 工具 `parameters` schema 非法、系统提示非法插值、会话事件带非法 `type`、provider 返回坏数据 |
| 表现 | 插件不生效，其余正常；日志有栈 | **每次发送都报错，所有对话、所有模型全挂** |
| 危险度 | 低 | 致命 |
| 救援 | 删 patch 重启 | 只能从 app 外救援（安全模式/删 patch） |

任何"会进入模型请求的东西"都是请求期风险：工具定义、系统提示 section、runtime context、skill 描述。

## 三道硬闸（装任何插件前逐条过）

### 闸 1 — 工具 schema 必须带完整外壳
`parameters` 是 DSH 自己的方言，但最终会被转成 OpenAI `function.parameters` 发出去。**裸字段映射会 400**。

这是 2026-12-05 的真实事故（工具名 `table_html`）：

```
// 错：直接把字段摊开
parameters: { title: { type: 'string' } }
// API 报错：Invalid schema for function 'table_html': at '/title':
//           {"type":"string","description":"..."}

// 对：必须有 object 外壳
parameters: {
  type: 'object',
  properties: { title: { type: 'string', description: '…' } },
  required: ['title'],
  additionalProperties: false,
}
```
这条错误会让**每一个请求**被拒——因为工具定义随每个请求发送。

### 闸 2 — 机械校验，别靠肉眼
安装前跑 `node scripts/check-plugin.mjs <插件目录>`（见本 skill 的 scripts/），它做：
1. `node --check` 语法
2. 提取每个工具的 `parameters`，断言顶层是 `{type:'object', properties:{...}}`
3. 递归检查 `properties` 里的每个字段都有 `type`，`required` 的名字都存在于 `properties`
4. 检查 `output.schema` 是对象 schema，`render` 是函数
5. 检查系统提示 section 的 `text` 若带 `{{`，必须有 `interpolate: false`

### 闸 3 — 灰度，一次只加一个
装完一个插件 → 重启 → **先发一条最短消息（"测试"）** → 确认有正常回复 → 再加下一个。
事故里就是因为一次装了两个（插件 + 系统提示规则），无法一眼分辨是谁挂的。

## 回滚纪律
- 改 `profiles/<name>/cordis.patch.yml` **前先 cp 备份**，备份名带时间戳
- **只追加，不重写**；追加前 `grep -q` 判重保证幂等
- 记下备份路径，写进状态文件
- 卸载 = 删掉末尾那段注释 + insert 项 + 重启

## 模型不可用时的外部救援通道（按顺序试）
1. **app 内安全模式**：状态在 `dsh-home/android/extensions-state.json` 的 `safeMode`；`savedBundles` 保存关闭前的 bundle 列表，恢复时逐个加回
2. **app 的插件开关**：逐个禁用，二分定位
3. **删 patch 末尾块**：用任何能写 app 私有目录的手段
4. **记住：无 root 时外部工具到不了 app 私有目录**
   - `/data/data/<app-id>/...` 对 `adb_shell`（Shizuku，uid=2000 shell）是 `Permission denied`
   - 所以外部 PWA/文件管理器**不能**直接改这类插件，只能靠"镜像目录 + 指令队列"让 app 内的救援插件代劳

## 复盘方法（事故已发生后）
1. **会话文件里有完整错误**：`dsh-home/sessions/<workspace>/<uuid>/session.v4.jsonl.zstd`，
   用 `zlib.zstdDecompressSync` 解压后 grep `"failure"` 字段，比日志可靠
2. 引擎日志 `files/logs/engine.log*` 会被轮转冲掉（只留最近几轮），怀疑有问题时**尽早导出到 /sdcard**
3. `boot-journal.json` 只记成功启动（`phase: ready`），**没有失败记录**——"没崩溃记录"不等于没崩过
4. `plugin_status` 工具在 android profile 常返回 "pluginManager service is not mounted"，不能作为判断依据；
   权威状态看 `extensions-state.json` 与 `profiles/android/package.json` 的 `dsh.profile.bundles`

## 顺带发现的独立隐患
`@max-null/dsh-allostasis` 往 stdout 打诊断行（`[dsh-allostasis] turn 7 step 8 …`），
会污染 SDK 的 JSON-RPC 通道，日志里有 `JsonRpc: sdk non-JSON line` 警告。若出现"消息丢失/卡住"，优先查它。

## 交付清单（本地 file:// 插件）
- [ ] 单个 `index.js`，ESM，`export const name` + `export function apply(ctx, config)`
- [ ] 不 import 任何 `@deepseek-ai/*` 包（插件目录解析不到它们），配置校验手写并在装载期响亮抛错
- [ ] 每个工具：完整 `parameters` 外壳 + `output.schema` + `output.render`
- [ ] 系统提示 section 带 `interpolate: false`（除非确实要用变量）
- [ ] `cordis.patch.yml` 里 `name: 'file:///绝对路径/index.js'` + 完整 config
- [ ] 离线测试脚本 + 闸 2 校验通过
- [ ] 备份、灰度、发"测试"确认
