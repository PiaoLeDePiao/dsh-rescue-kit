// dsh-rescue-sentinel — 模型不可用时的现场记录、排查与初步修复
//
// 设计前提（实测结论）：
//   · 本机无 root；app 非 debuggable（run-as 被拒）；Shizuku 是 uid=2000(shell)，
//     进不了 /data/data/io.github.jackwener.dsh。外部工具改不了私有目录。
//   · 唯一能改私有目录的，是引擎自己。所以救援必须由一个"极简、加载期绝不抛错"的
//     插件完成，而不是靠外部程序。
//   · /sdcard 是双方都能碰的地方：救援台（浏览器）往 Download 丢指令文件，
//     本插件启动时扫描并执行。
//
// 铁律：本插件的任何逻辑都不允许把异常抛出去。加载期抛错会牵连整个引擎，
// 请求期注册非法工具 schema 会让所有对话 400 —— 那正是它要防止的事故。

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, appendFileSync, unlinkSync, copyFileSync } from 'node:fs'
import { join, basename } from 'node:path'

/** 稳定插件名。 */
export const name = 'dsh-rescue-sentinel'
/** 不声明必选服务：服务缺失时本插件仍需加载（用 ctx.inject 按需接入）。 */
export const inject = []

const DOWNLOAD = '/sdcard/Download'
const RESCUE = '/sdcard/Download/工作台/dsh救援'
const LOGS = join(RESCUE, 'logs')
const DONE = join(RESCUE, 'done')
const ORDER_PREFIX = 'dsh-rescue-'
const MIGRATED_AT_KEY = 'rescue-sentinel:migrated-orders'

const DEFAULT_CONFIG = {
  enabled: true,
  watchDirectory: DOWNLOAD,
  rescueDirectory: RESCUE,
  autoDisableUnsafeTools: false,
  remindOnErrors: true,
}

/** 校验配置：非法配置在加载期响亮失败（宁可整个插件不挂载，也不要半残运行）。 */
export function normalizeConfig(raw = {}) {
  const cfg = Object.assign({}, DEFAULT_CONFIG)
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('dsh-rescue-sentinel: config 必须是对象')
  }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') throw new TypeError('dsh-rescue-sentinel: enabled 必须是布尔值')
    cfg.enabled = raw.enabled
  }
  if (raw.watchDirectory !== undefined) {
    if (typeof raw.watchDirectory !== 'string' || !raw.watchDirectory.startsWith('/')) {
      throw new TypeError('dsh-rescue-sentinel: watchDirectory 必须是绝对路径')
    }
    cfg.watchDirectory = raw.watchDirectory
  }
  if (raw.rescueDirectory !== undefined) {
    if (typeof raw.rescueDirectory !== 'string' || !raw.rescueDirectory.startsWith('/')) {
      throw new TypeError('dsh-rescue-sentinel: rescueDirectory 必须是绝对路径')
    }
    cfg.rescueDirectory = raw.rescueDirectory
  }
  if (raw.autoDisableUnsafeTools !== undefined) {
    if (typeof raw.autoDisableUnsafeTools !== 'boolean') throw new TypeError('dsh-rescue-sentinel: autoDisableUnsafeTools 必须是布尔值')
    cfg.autoDisableUnsafeTools = raw.autoDisableUnsafeTools
  }
  if (raw.remindOnErrors !== undefined) {
    if (typeof raw.remindOnErrors !== 'boolean') throw new TypeError('dsh-rescue-sentinel: remindOnErrors 必须是布尔值')
    cfg.remindOnErrors = raw.remindOnErrors
  }
  return cfg
}

function safeMkdir(dir) {
  try { if (!existsSync(dir)) mkdirSync(dir, { recursive: true }) } catch { /* 忽略：只读挂载等 */ }
}

function safeRead(path, fallback = '') {
  try { return readFileSync(path, 'utf8') } catch { return fallback }
}

/** 原子写：同目录 .tmp + rename。失败退回直接写，绝不抛出。 */
function safeWrite(path, text) {
  const tmp = path + '.tmp-rescue'
  try {
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, path)
    return true
  } catch {
    try { writeFileSync(path, text, 'utf8'); return true } catch { return false }
  } finally {
    try { if (existsSync(tmp)) unlinkSync(tmp) } catch { /* ignore */ }
  }
}

/** 维护路径的父目录并追加一行日志。 */
function note(rescueDir, message) {
  try {
    safeMkdir(rescueDir)
    safeMkdir(join(rescueDir, 'logs'))
    const stamp = new Date().toISOString()
    appendFileSync(join(rescueDir, 'logs', 'sentinel.log'), `[${stamp}] ${message}\n`, 'utf8')
  } catch { /* 日志失败不影响任何事 */ }
}

/**
 * 在 patch 文本里给指定 id 的条目设置 disabled。
 * 不依赖 YAML 库：按缩进定位条目块，块内改/插 `disabled:` 行。
 * @returns {{ text: string, changed: boolean, found: boolean, reason?: string }}
 */
export function setDisabledInPatch(text, id, disabled) {
  if (typeof text !== 'string' || typeof id !== 'string' || id.length === 0) {
    return { text, changed: false, found: false, reason: '参数非法' }
  }
  const lines = text.split('\n')
  const idRe = new RegExp('^(\\s*)-\\s*id:\\s*[\'"]?' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\'"]?\\s*$')
  let start = -1
  let indent = 0
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(idRe)
    if (m) { start = i; indent = m[1].length; break }
  }
  if (start === -1) return { text, changed: false, found: false, reason: `没有找到 id: ${id}` }

  // 条目块结束：下一个缩进 <= indent 且非空、非注释的行
  let end = lines.length - 1
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '') continue
    if (line.trim().startsWith('#')) continue
    const lead = line.match(/^(\s*)/)[1].length
    if (lead <= indent) { end = i - 1; break }
  }
  while (end > start && lines[end].trim() === '') end--

  const bodyIndent = ' '.repeat(indent + 2)
  let disabledLine = -1
  for (let i = start + 1; i <= end; i++) {
    if (/^\s*disabled:\s*/.test(lines[i])) { disabledLine = i; break }
  }

  if (disabled) {
    if (disabledLine !== -1) {
      if (/^\s*disabled:\s*true\s*$/.test(lines[disabledLine])) {
        return { text, changed: false, found: true, reason: '已经是禁用状态' }
      }
      const kept = lines.slice()
      kept[disabledLine] = bodyIndent + 'disabled: true'
      return { text: kept.join('\n'), changed: true, found: true }
    }
    const kept = lines.slice()
    kept.splice(start + 1, 0, bodyIndent + 'disabled: true')
    return { text: kept.join('\n'), changed: true, found: true }
  }

  if (disabledLine === -1) return { text, changed: false, found: true, reason: '本来就没有禁用' }
  const kept = lines.slice()
  kept.splice(disabledLine, 1)
  return { text: kept.join('\n'), changed: true, found: true }
}

/**
 * 校验一个工具的 parameters 是否满足 API 侧的 object schema 要求。
 * 返回问题列表（空数组 = 合法）。
 */
export function auditToolSchema(tool) {
  const problems = []
  const toolName = tool && typeof tool.name === 'string' ? tool.name : '(未命名)'
  const params = tool && tool.parameters
  if (params === undefined || params === null) return problems
  const isObjectLike = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  if (!isObjectLike(params)) {
    problems.push(`${toolName}.parameters 必须是对象`)
    return problems
  }
  if (typeof params.type !== 'string') {
    const keys = Object.keys(params)
    const looksLikeBareFields = keys.length > 0 && keys.every((k) => isObjectLike(params[k]) && typeof params[k].type === 'string')
    if (looksLikeBareFields) {
      problems.push(`${toolName}.parameters 把字段摊在了顶层（键: ${keys.join(', ')}），缺少 {type:'object', properties:{...}} 外壳 —— 这会让每个请求都 400`)
    } else if (keys.length > 0) {
      problems.push(`${toolName}.parameters 缺少 type 声明`)
    }
    return problems
  }
  if (params.type === 'object') {
    if (!isObjectLike(params.properties)) {
      problems.push(`${toolName}.parameters.properties 缺失或不是对象`)
    } else {
      for (const [key, prop] of Object.entries(params.properties)) {
        if (!isObjectLike(prop)) { problems.push(`${toolName}.parameters.properties.${key} 不是对象`); continue }
        if (typeof prop.type !== 'string') problems.push(`${toolName}.parameters.properties.${key} 缺少 type`)
      }
    }
  }
  return problems
}

/** 从 assembly 的工具列表里挑出 schema 非法的项。 */
export function auditTools(tools) {
  const results = []
  if (!Array.isArray(tools)) return results
  for (const tool of tools) {
    const problems = auditToolSchema(tool)
    if (problems.length > 0) results.push({ name: tool && tool.name, problems })
  }
  return results
}

/** 读取 Download 目录下的救援指令文件。 */
export function listOrders(watchDirectory) {
  const orders = []
  let names = []
  try { names = readdirSync(watchDirectory) } catch { return orders }
  for (const fileName of names) {
    if (!fileName.startsWith(ORDER_PREFIX) || !fileName.endsWith('.json')) continue
    const full = join(watchDirectory, fileName)
    try {
      const parsed = JSON.parse(readFileSync(full, 'utf8'))
      if (parsed && parsed.dshRescue === 1 && typeof parsed.action === 'string') {
        orders.push({ file: full, fileName, order: parsed })
      } else {
        orders.push({ file: full, fileName, invalid: '不是合法的救援指令（缺 dshRescue:1 或 action）' })
      }
    } catch (error) {
      orders.push({ file: full, fileName, invalid: `JSON 解析失败: ${error.message}` })
    }
  }
  return orders
}

/** 解析引擎相关路径（全部来自 DSH_HOME，取不到就用默认）。 */

// ── 插件清单导出（给救援台 PWA 用） ──────────────────────────────────────
// 浏览器读不到 app 私有目录，所以哨兵把当前装载的插件写成一个同目录 JS 文件：
// PWA 用 <script src="plugins-data.js"> 直接读到，无需任何权限。
/** 解析 patch 里所有的 `- id:` 条目（本地 file:// 插件都在这）。 */
export function listPatchEntries(text) {
  const out = []
  const lines = String(text || "").split("\n")
  let cur = null
  const close = () => { if (cur) { out.push(cur); cur = null } }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const m = line.match(/^(\s*)-\s*id:\s*['"]?([^'"\s]+)['"]?\s*$/)
    if (m) {
      close()
      cur = { id: m[2], indent: m[1].length, name: "", disabled: false, line: i + 1 }
      continue
    }
    if (!cur) continue
    if (line.trim() === "" || line.trim().startsWith("#")) continue
    const lead = line.match(/^(\s*)/)[1].length
    if (lead <= cur.indent) { close(); continue }
    const nm = line.match(/^\s*name:\s*['"]?(.+?)['"]?\s*$/)
    if (nm && !cur.name) cur.name = nm[1]
    const dm = line.match(/^\s*disabled:\s*(true|false)\s*$/)
    if (dm) cur.disabled = dm[1] === "true"
  }
  close()
  return out
}

/** 把当前插件装载情况写成 rescueDir/plugins-data.js，供救援台读取。 */
export function exportPluginsManifest(paths, cfg) {
  const rescueDir = (cfg && cfg.rescueDirectory) || RESCUE
  const patchText = safeRead(paths.patch)
  const entries = listPatchEntries(patchText)
  let bundles = []
  try {
    const pkg = JSON.parse(safeRead(paths.pkg) || "{}")
    if (pkg && pkg.dsh && pkg.dsh.profile && Array.isArray(pkg.dsh.profile.bundles)) bundles = pkg.dsh.profile.bundles
  } catch { /* ignore */ }
  const state = readState(paths)
  const builtin = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-sdk-app", "@dsh-android/bundle-android"]
  const manifest = {
    generatedAt: new Date().toISOString(),
    bundles: bundles.map((name) => ({ name, builtin: builtin.indexOf(name) !== -1, suspended: Boolean(state.suspended && state.suspended[name]) })),
    entries: entries.map((e) => ({ id: e.id, name: e.name, disabled: e.disabled, line: e.line })),
    safeMode: Boolean(state.safeMode && state.safeMode.active),
  }
  const js = "// 由 dsh-rescue-sentinel 自动生成，供救援台读取。不要手改，重启会覆盖。\nwindow.DSH_PLUGINS = " + JSON.stringify(manifest, null, 2) + "\n"
  const target = join(rescueDir, "plugins-data.js")
  const ok = safeWrite(target, js)
  return { ok, target, entries: entries.length, bundles: bundles.length }
}

export function resolvePaths(env = process.env) {
  const home = env.DSH_HOME || '/data/data/io.github.jackwener.dsh/files/dsh-home'
  const filesRoot = join(home, '..')
  return {
    home,
    profile: join(home, 'profiles', 'android'),
    patch: join(home, 'profiles', 'android', 'cordis.patch.yml'),
    pkg: join(home, 'profiles', 'android', 'package.json'),
    state: join(home, 'android', 'extensions-state.json'),
    journal: join(home, 'android', 'boot-journal.json'),
    crash: join(home, 'android', 'last-crash.json'),
    logDir: join(filesRoot, 'logs'),
  }
}

/** 读 extensions-state.json；坏了就当空状态，绝不抛出。 */
export function readState(paths) {
  const empty = { version: 1, suspended: {}, safeMode: { active: false, savedBundles: [] } }
  const text = safeRead(paths.state)
  if (!text) return empty
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object') return empty
    if (!parsed.suspended || typeof parsed.suspended !== 'object') parsed.suspended = {}
    if (!parsed.safeMode || typeof parsed.safeMode !== 'object') parsed.safeMode = { active: false, savedBundles: [] }
    return parsed
  } catch {
    return empty
  }
}

/** 写 extensions-state.json（先备份）。 */
export function writeState(paths, state, rescueDir) {
  const text = safeRead(paths.state)
  if (text) safeWrite(paths.state + '.bak-sentinel-' + Date.now(), text)
  const ok = safeWrite(paths.state, JSON.stringify(state, null, 2) + '\n')
  note(rescueDir, ok ? '已写 extensions-state.json' : '写 extensions-state.json 失败')
  return ok
}

/**
 * 执行一条救援指令。
 * 所有分支都不允许抛出：返回 { ok, detail } 供记录。
 */
export function runOrder(entry, paths, options = {}) {
  const rescueDir = options.rescueDir || RESCUE
  const order = entry && entry.order
  if (!order) return { ok: false, detail: entry && entry.invalid ? entry.invalid : '指令为空' }
  const action = order.action
  const target = typeof order.target === 'string' ? order.target.trim() : ''
  try {
    if (action === 'disable-plugin' || action === 'enable-plugin') {
      if (!target) return { ok: false, detail: '缺少 target' }
      const text = safeRead(paths.patch)
      if (!text) return { ok: false, detail: '读不到 cordis.patch.yml' }
      const wantDisabled = action === 'disable-plugin'
      const result = setDisabledInPatch(text, target, wantDisabled)
      if (!result.found) return { ok: false, detail: result.reason }
      if (!result.changed) return { ok: true, detail: result.reason || '无需改动' }
      const stamp = Date.now()
      safeWrite(paths.patch + '.bak-sentinel-' + stamp, text)
      const ok = safeWrite(paths.patch, result.text)
      note(rescueDir, `${action} ${target}: ${ok ? '已改 patch' : '写 patch 失败'}（备份 .bak-sentinel-${stamp}）`)
      return { ok, detail: ok ? `已${wantDisabled ? '禁用' : '启用'} ${target}，重启后生效` : '写 patch 失败' }
    }

    if (action === 'suspend-bundle' || action === 'resume-bundle') {
      if (!target) return { ok: false, detail: '缺少 target' }
      const state = readState(paths)
      if (action === 'suspend-bundle') {
        state.suspended[target] = { reason: 'rescue', at: Date.now(), message: String(order.reason || '').slice(0, 300) }
      } else {
        delete state.suspended[target]
      }
      const ok = writeState(paths, state, rescueDir)
      return { ok, detail: ok ? `已${action === 'suspend-bundle' ? '暂停' : '恢复'} ${target}` : '写状态失败' }
    }

    if (action === 'safe-mode' || action === 'unsafe-mode') {
      const state = readState(paths)
      const on = action === 'safe-mode'
      state.safeMode = Object.assign({}, state.safeMode, { active: on })
      if (on) state.safeMode.reason = String(order.reason || 'rescue').slice(0, 200)
      const ok = writeState(paths, state, rescueDir)
      return { ok, detail: ok ? `安全模式已${on ? '开启' : '关闭'}，重启后生效` : '写状态失败' }
    }

    if (action === 'restore-patch') {
      const dir = paths.profile
      let names = []
      try { names = readdirSync(dir) } catch { return { ok: false, detail: '读不到 profile 目录' } }
      const backups = names
        .filter((n) => n.startsWith('cordis.patch.yml.bak-'))
        .map((n) => {
          const full = join(dir, n)
          let mtime = 0
          try { mtime = existsSync(full) ? readFileSync(full).length : 0 } catch { /* ignore */ }
          return { name: n, full, size: mtime }
        })
      if (backups.length === 0) return { ok: false, detail: '没有可用的备份' }
      backups.sort((a, b) => b.name.localeCompare(a.name))
      const latest = backups[0]
      const text = safeRead(latest.full)
      if (!text) return { ok: false, detail: '备份读不出来' }
      const current = safeRead(paths.patch)
      if (current) safeWrite(paths.patch + '.bak-before-restore-' + Date.now(), current)
      const ok = safeWrite(paths.patch, text)
      note(rescueDir, `restore-patch: 用 ${latest.name} 覆盖（${ok ? '成功' : '失败'}）`)
      return { ok, detail: ok ? `已用 ${latest.name} 恢复` : '恢复失败' }
    }

    if (action === 'snapshot-logs') {
      safeMkdir(join(rescueDir, 'logs'))
      let names = []
      try { names = readdirSync(paths.logDir) } catch { /* ignore */ }
      let copied = 0
      for (const fileName of names) {
        if (!/\.log|exit-|crash/.test(fileName)) continue
        const text = safeRead(join(paths.logDir, fileName))
        if (!text) continue
        if (safeWrite(join(rescueDir, 'logs', 'files-' + fileName), text)) copied++
      }
      for (const [label, p] of [['extensions-state.json', paths.state], ['boot-journal.json', paths.journal], ['last-crash.json', paths.crash]]) {
        const text = safeRead(p)
        if (text && safeWrite(join(rescueDir, 'logs', label), text)) copied++
      }
      note(rescueDir, `snapshot-logs: 导出 ${copied} 个文件`)
      return { ok: true, detail: `已导出 ${copied} 个文件到 ${join(rescueDir, 'logs')}` }
    }

    if (action === 'self-check') {
      return { ok: true, detail: '自检在下一轮组装时执行，结果写入 sentinel.log' }
    }

    return { ok: false, detail: `未知 action: ${action}` }
  } catch (error) {
    note(rescueDir, `执行 ${action} 异常: ${error && error.message}`)
    return { ok: false, detail: `执行异常: ${error && error.message}` }
  }
}

/** 处理下载目录里的所有指令，执行后移到 done/。 */
export function processOrders(paths, options = {}) {
  const watch = options.watchDirectory || DOWNLOAD
  const rescueDir = options.rescueDir || RESCUE
  const doneDir = join(rescueDir, 'done')
  const entries = listOrders(watch)
  const results = []
  if (entries.length === 0) return results
  safeMkdir(doneDir)
  for (const entry of entries) {
    const outcome = entry.invalid
      ? { ok: false, detail: entry.invalid }
      : runOrder(entry, paths, { rescueDir })
    results.push({ file: entry.fileName, ok: outcome.ok, detail: outcome.detail })
    note(rescueDir, `指令 ${entry.fileName}: ${outcome.ok ? 'OK' : 'FAIL'} — ${outcome.detail}`)
    try {
      const dest = join(doneDir, `${Date.now()}-${basename(entry.file)}`)
      writeFileSync(dest, JSON.stringify({ source: entry.fileName, ok: outcome.ok, detail: outcome.detail, at: Date.now() }, null, 2))
      unlinkSync(entry.file)
    } catch { /* 移动失败就留着，下轮会重试 */ }
  }
  return results
}

/** 工具：查救援状态。 */
export function makeStatusTool(paths) {
  return {
    name: 'rescue_status',
    description: '查看 DSH 救援状态：安全模式是否开启、哪些插件包被暂停、最近一次崩溃记录、引擎日志尾部、等待执行的救援指令。模型还能用时，用它快速体检。',
    parameters: {
      type: 'object',
      properties: {
        includeLogTail: { type: 'boolean', description: '是否附带引擎日志最后 30 行' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          safeMode: { type: 'boolean' },
          suspended: { type: 'array', items: { type: 'string' } },
          crash: { type: 'string' },
          pendingOrders: { type: 'array', items: { type: 'string' } },
          logTail: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['safeMode', 'suspended', 'pendingOrders', 'summary'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    execute(args) {
      try {
        const state = readState(paths)
        const suspended = Object.keys(state.suspended || {})
        const crashText = safeRead(paths.crash)
        let crash = ''
        if (crashText) {
          try {
            const parsed = JSON.parse(crashText)
            crash = `${parsed.message || '未知错误'}（${parsed.at ? new Date(parsed.at).toISOString() : '时间未知'}）`
          } catch { crash = crashText.slice(0, 300) }
        }
        const pending = listOrders(DOWNLOAD).map((e) => e.fileName)
        let logTail = ''
        if (args && args.includeLogTail) {
          const text = safeRead(join(paths.logDir, 'engine.log'))
          logTail = text.split('\n').slice(-30).join('\n')
        }
        const lines = []
        lines.push(`安全模式：${state.safeMode && state.safeMode.active ? '开启' : '关闭'}`)
        lines.push(`被暂停的插件包：${suspended.length === 0 ? '无' : suspended.join(', ')}`)
        lines.push(`最近崩溃：${crash || '无记录'}`)
        lines.push(`待执行救援指令：${pending.length === 0 ? '无' : pending.join(', ')}`)
        const value = {
          safeMode: Boolean(state.safeMode && state.safeMode.active),
          suspended,
          pendingOrders: pending,
          summary: lines.join('\n'),
        }
        if (crash) value.crash = crash
        if (logTail) value.logTail = logTail
        return value
      } catch (error) {
        return { safeMode: false, suspended: [], pendingOrders: [], summary: `读取状态失败：${error && error.message}` }
      }
    },
  }
}

/** 工具：让模型主动给救援台写一条指令（人工接管前的兜底）。 */
export function makeOrderTool(paths, rescueDir) {
  return {
    name: 'rescue_queue',
    description: '给自己或下次启动排一条救援指令（例如禁用某个坏插件、强制安全模式）。写进 /sdcard/Download，重启 DSH 后由救援哨兵执行。用于模型能用、但担心重启后不可用的场景。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: '指令类型',
          enum: ['disable-plugin', 'enable-plugin', 'suspend-bundle', 'safe-mode', 'unsafe-mode', 'restore-patch', 'snapshot-logs'],
        },
        target: { type: 'string', description: '目标插件 id 或包名（safe-mode / restore-patch / snapshot-logs 不需要）' },
        reason: { type: 'string', description: '写入执行记录的备注' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          queued: { type: 'boolean' },
          path: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['queued', 'message'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    execute(args) {
      try {
        const action = args && args.action
        const target = args && args.target ? String(args.target).trim() : ''
        if (!action) return { queued: false, message: '缺少 action' }
        const order = { dshRescue: 1, action, createdAt: Date.now(), createdAtLocal: new Date().toISOString(), reason: String((args && args.reason) || '') }
        if (target) order.target = target
        const tag = (target || action).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 40)
        const file = join(DOWNLOAD, `dsh-rescue-${tag}-${order.createdAt}.json`)
        safeMkdir(DOWNLOAD)
        const ok = safeWrite(file, JSON.stringify(order, null, 2))
        note(rescueDir, `rescue_queue: ${ok ? '已排入 ' + file : '写入失败'}`)
        return ok
          ? { queued: true, path: file, message: `已排入救援指令：${action}${target ? ' → ' + target : ''}。重启 DSH 后由哨兵执行。` }
          : { queued: false, message: '写入 Download 失败' }
      } catch (error) {
        return { queued: false, message: `排队失败：${error && error.message}` }
      }
    },
  }
}

/** 事件监听必须吞掉所有异常：救援插件自己不能成为新的故障源。 */
function guarded(fn, onError) {
  return function guardedListener(...args) {
    try { return fn(...args) } catch (error) { try { onError(error) } catch { /* ignore */ } }
  }
}

/**
 * 插件入口。任何一步失败都只影响本插件自己的能力，绝不向上抛错。
 * @param ctx - Cordis 插件上下文。
 * @param config - 见 DEFAULT_CONFIG。
 */
export function apply(ctx, config) {
  let cfg
  try {
    cfg = normalizeConfig(config || {})
  } catch (error) {
    // 配置非法：注册零贡献、只留一条日志，避免牵连引擎。
    try { note(RESCUE, `配置非法，插件空转：${error && error.message}`) } catch { /* ignore */ }
    return
  }
  if (!cfg.enabled) {
    note(cfg.rescueDirectory, '配置 enabled=false，救援哨兵空转')
    return
  }

  const rescueDir = cfg.rescueDirectory || RESCUE
  const paths = resolvePaths()
  safeMkdir(rescueDir)
  safeMkdir(join(rescueDir, 'logs'))
  safeMkdir(join(rescueDir, 'commands'))

  /** 待提醒模型的错误（内存态，重启即清）。 */
  const pendingErrors = []
  const reportedSchemaIssues = new Set()

  const record = (kind, message) => {
    const text = `${kind}: ${message}`
    pendingErrors.push(text)
    if (pendingErrors.length > 20) pendingErrors.shift()
    note(rescueDir, text)
  }

  // ── 启动后处理下载目录里的救援指令 ───────────────────────────────────────
  // 延迟到引擎把插件挂完之后再动文件，避免和 app 的启动流程抢 I/O。
  const runDeferred = () => {
    try {
      const results = processOrders(paths, { watchDirectory: cfg.watchDirectory, rescueDir })
      for (const item of results) {
        if (!item.ok) record('救援指令执行失败', `${item.file}: ${item.detail}`)
      }
    } catch (error) {
      note(rescueDir, `processOrders 异常: ${error && error.message}`)
    }
  }
  // 把插件清单写进救援台目录，供 PWA 直接渲染
  try {
    const info = exportPluginsManifest(paths, cfg)
    if (!info.ok) note(rescueDir, "插件清单导出失败: " + info.target)
  } catch (error) {
    note(rescueDir, "插件清单导出异常: " + (error && error.message))
  }

  try {
    const timer = setTimeout(runDeferred, 2500)
    if (timer && typeof timer.unref === 'function') timer.unref()
  } catch { /* ignore */ }

  // ── 工具 ────────────────────────────────────────────────────────────────
  try {
    ctx.inject(['tools'], (host) => {
      const tools = [makeStatusTool(paths), makeOrderTool(paths, rescueDir)]
      for (const tool of tools) {
        try {
          host.effect(() => host.tools.register(tool))
        } catch (error) {
          note(rescueDir, `注册工具 ${tool && tool.name} 失败: ${error && error.message}`)
        }
      }
    })
  } catch (error) {
    note(rescueDir, `tools 接入失败: ${error && error.message}`)
  }

  // ── 工具 schema 自检：在每次组装提示词时顺带检查 ──────────────────────────
  try {
    ctx.on('system-prompt/assemble', (assembly, _context, next) => {
      try {
        const tools = assembly && Array.isArray(assembly.tools) ? assembly.tools : []
        const bad = auditTools(tools)
        for (const issue of bad) {
          const key = issue.name + '|' + issue.problems.join(';')
          if (reportedSchemaIssues.has(key)) continue
          reportedSchemaIssues.add(key)
          record('非法工具 schema', `${issue.name}: ${issue.problems.join('；')}`)
          if (cfg.autoDisableUnsafeTools) {
            note(rescueDir, `autoDisableUnsafeTools 已开启，但无法可靠推断该工具属于哪个插件；请在救援台手动禁用。`)
          }
        }
      } catch (error) {
        note(rescueDir, `schema 自检异常: ${error && error.message}`)
      }
      return next()
    })
  } catch (error) {
    note(rescueDir, `system-prompt 监听失败: ${error && error.message}`)
  }

  // ── 请求错误记录 ────────────────────────────────────────────────────────
  const onAgentError = guarded((payload) => {
    const message = payload && typeof payload === 'object'
      ? (payload.message || payload.error && payload.error.message || JSON.stringify(payload).slice(0, 400))
      : String(payload)
    record('请求错误', String(message).slice(0, 500))
  }, (error) => note(rescueDir, `错误监听异常: ${error && error.message}`))
  for (const eventName of ['agent/error', 'agent/request-error']) {
    try { ctx.on(eventName, onAgentError) } catch (error) { note(rescueDir, `监听 ${eventName} 失败: ${error && error.message}`) }
  }

  // ── 事后提醒：把上次的故障写进动态上下文，让模型自己收尾 ──────────────────
  if (cfg.remindOnErrors) {
    try {
      ctx.inject(['systemPrompt'], (host) => {
        host.effect(() => host.systemPrompt.context({
          name: 'rescue-sentinel:reminder',
          order: 9900,
          interpolate: false,
          text: () => {
            if (pendingErrors.length === 0) return ''
            const list = pendingErrors.slice(-5).map((line) => '- ' + line).join('\n')
            return [
              '## 上一次运行出过错（救援哨兵记录）',
              '',
              list,
              '',
              '如果这是刚发生的事故：先用 `rescue_status` 看现场，处理完再向用户说明。',
              '如果已经恢复：把结论写进 `dsh-home/skills/dsh-plugin-safety/` 或事故簿，并提醒用户更新经验。',
            ].join('\n')
          },
        }))
      })
    } catch (error) {
      note(rescueDir, `提醒上下文注册失败: ${error && error.message}`)
    }
  }

  note(rescueDir, `救援哨兵已挂载（watch=${cfg.watchDirectory}）`)
}

/** 测试用内部导出。 */
export const internals = {
  normalizeConfig,
  setDisabledInPatch,
  auditToolSchema,
  auditTools,
  listOrders,
  runOrder,
  processOrders,
  resolvePaths,
  readState,
  listPatchEntries,
  exportPluginsManifest,
}
