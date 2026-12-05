# dsh-rescue-kit

**DSH-Android 插件的"预防 + 救援"工具包。**
让「装了一个坏插件 → 所有对话都报错 → 只能重装 app」这种事不再发生。

> 写给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 Android 端（DSH-Android）。
> 三个组件都只依赖 Node 内置模块，不联网、不装依赖。

---

## 这套东西解决什么问题

DSH 的插件（尤其是本地 `file://` 插件）一旦写错，故障往往不是"插件不工作"，
而是**整个模型不可用**——因为有些东西（比如工具定义）是随每个请求一起发给 API 的，
一处非法，所有对话一起 400。

而在 Android 上，出事后你**没有救生通道**：

| 通道 | 能否改 app 私有目录 |
|---|---|
| root | 大多数机器没有 |
| `run-as` | 正式包 `package not debuggable` |
| Shizuku / adb（uid 2000） | `Permission denied` |
| 第三方文件管理器 | 同上 |
| **引擎自己的插件** | ✅ 唯一可行 |

所以救援必须做成**插件**，而"预防"必须做成**能机械执行的闸门**。

---

## 那次事故（本项目的由来）

2026-12-05 深夜，为了修一个"表格显示不全"的小问题，我写了个本地插件，
给模型加了窄屏输出规则，并新增一个把表格导出成 HTML 的工具。

重启之后，**任何对话、任何模型，一发消息就报错**。删掉插件、开安全模式、
折腾了两个多小时，才把 app 救回来。

根因只有一行：

```
Invalid schema for function 'table_html': at '/title': {...}
```

工具参数写成了裸字段映射：

```js
parameters: { title: { type: 'string' } }                    // 错：缺外壳
parameters: { type: 'object', properties: { title: {...} } }  // 对
```

工具定义随**每个请求**发送，所以 schema 非法时不是这个工具坏了，
而是**所有请求都被 API 以 400 拒绝**。

三个验证盲区一并暴露：`node --check` 只看语法、离线 mock 没有真实 schema 校验、
`--dump-config` 只看 YAML 能不能合成。全都绿灯，却全都挡不住。

**这个工具包就是把那晚的教训做成可执行的东西。**

---

## 组件

### 1. `plugins/rescue-sentinel` — 救援哨兵（引擎内的手动挡）

引擎还活着但模型不能用时，它是唯一能改配置的东西。启动后：

- 扫描 `/sdcard/Download/dsh-rescue-*.json`，执行禁用插件 / 启停安全模式 / 回滚 patch / 导出日志
- 每次组装提示词时**审计所有工具 schema**，抓那种会 400 的写法并记录
- 把请求错误记进救援目录，并在下一轮**提醒模型**"上次出过错，先看现场再说话，修好后写进事故簿"
- 把当前装载的插件清单写成 `plugins-data.js`，供救援台直接读取

`apply` 全程 `try/catch`，配置非法时**空转**而不是抛错——因为加载期抛错会牵连整个引擎。

### 2. `rescue-console/index.html` — 救援台（离线单页）

一个不依赖网络的 HTML 页面，手机浏览器打开即可（可"添加到主屏幕"）。

- 症状 → 处置的分步自查
- **插件开关**：从 `plugins-data.js` 读到真实插件列表，点一下就生成禁用/启用指令
- 路径速查、口令复制、事故簿（localStorage）

浏览器读不到 app 私有目录，但它能**下载文件**到 `/sdcard/Download/`——
哨兵就在那儿等着收指令。

### 3. `skills/dsh-plugin-safety` — 装插件前的硬闸

一个 agent 技能 + 一个可执行校验器：

```sh
node skills/dsh-plugin-safety/scripts/check-plugin.mjs <插件目录>
```

它会**真的执行 `apply`**（用 Proxy 模拟 ctx）、收集真正注册的工具，
再按 API 侧规则校验 schema。本次事故的写法，它一条就能拦住：

```
❌ tool "table_html".parameters: 缺少 {type:'object', properties:{...}} 外壳，
   直接把字段摊在了这一层（键: title）—— 这是会 400 的写法
```

### 4. `plugins/mobile-tables` — 示例：修好后的表格插件

事故插件本身，修好并保留，作为"三道闸通过后才上线"的样例。
它利用一个事实：手机端 Markdown 表格每个单元格只渲染一行、
超出部分直接省略（横向滑动也找不回来），所以给模型注入窄屏输出规则，
需要宽表时用 `table_html` 生成可滚动的 HTML 文件。

---

## 快速开始

1. 装上救援哨兵：把 `plugins/rescue-sentinel/cordis.patch.yml` 里的 insert 项
   追加到 `$DSH_HOME/profiles/android/cordis.patch.yml`，重启 DSH。
2. 把 `rescue-console/` 整个目录复制到 `/sdcard/Download/` 下，浏览器打开 `index.html`。
3. 以后装任何新插件，先跑 `check-plugin.mjs`，过了再写 patch。

## 救援流程（模型不能用时）

1. 打开救援台 → 插件页 → 找到可疑插件 → 点「禁用」→ 得到 `dsh-rescue-xxx.json`
2. 确认文件在 `/sdcard/Download/`
3. 重启 DSH → 哨兵执行 → 插件已禁用，模型恢复
4. 进救援台「事故簿」记一笔；模型回来后让它看 `logs/sentinel.log` 复盘

## 目录

```
plugins/rescue-sentinel/   救援哨兵（含 27 项离线测试）
plugins/mobile-tables/     修好后的表格插件（示例）
rescue-console/index.html  离线救援台
skills/dsh-plugin-safety/  安装前硬闸 + 校验脚本
docs/事故报告-2026-12-06.md 完整复盘
```

## 边界（说清楚做不到什么）

- 救援哨兵只能救"引擎起得来、模型用不了"的故障。**引擎根本起不来**时，
  只能靠 app 自带的安全模式（连续 2 次启动失败会自动进）。
- 救援台不能直接改私有文件，它只生成指令；真正执行的是哨兵。
- 所有写回都先备份，但**备份也在私有目录里**，别指望它能从外部恢复。

## License

MIT
