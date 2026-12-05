#!/usr/bin/env node
// DSH 插件安装前机械校验（闸 2）
// 用法: node check-plugin.mjs <插件目录或 index.js>
//
// 它模拟宿主把工具定义转成 OpenAI function.parameters 的过程，
// 专门拦截 2026-12-05 那次 "Invalid schema for function ... at '/title'" 之类的事故。
import { readFileSync, existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const ALLOWED_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'])
const problems = []
const warnings = []
const fail = (where, msg) => problems.push(`${where}: ${msg}`)
const warn = (where, msg) => warnings.push(`${where}: ${msg}`)

function resolveEntry(target) {
  const abs = resolve(target)
  if (existsSync(abs) && statSync(abs).isDirectory()) {
    for (const cand of ['index.js', 'index.mjs', 'main.js']) {
      const p = join(abs, cand)
      if (existsSync(p)) return p
    }
    throw new Error(`${abs} 里没有 index.js / index.mjs / main.js`)
  }
  return abs
}

/** 递归校验一个参数对象的 schema（DSH 方言 → OpenAI function.parameters） */
function checkSchema(schema, where, depth = 0) {
  if (depth > 12) { fail(where, '嵌套过深，可能有循环引用'); return }
  if (schema == null || typeof schema !== 'object' || Array.isArray(schema)) {
    fail(where, `schema 必须是对象，实际是 ${Array.isArray(schema) ? 'array' : typeof schema}`)
    return
  }
  const hasCombinator = schema.anyOf || schema.oneOf || schema.allOf || schema.$ref || schema.enum || schema.const !== undefined
  if (schema.type === undefined && !hasCombinator) {
    const keys = Object.keys(schema)
    const looksLikeFieldMap = keys.length > 0 && keys.every(k => schema[k] && typeof schema[k] === 'object' && typeof schema[k].type === 'string')
    fail(where, looksLikeFieldMap
      ? `缺少 {type:'object', properties:{...}} 外壳，直接把字段摊在了这一层（键: ${keys.slice(0, 5).join(', ')}）—— 这是会 400 的写法`
      : '缺少 type 字段')
    return
  }
  if (schema.type !== undefined && !ALLOWED_TYPES.has(schema.type)) {
    fail(where, `非法 type: ${JSON.stringify(schema.type)}`)
  }
  if (schema.type === 'array') {
    if (!schema.items) fail(where, 'type:array 必须有 items')
    else checkSchema(schema.items, where + '[]', depth + 1)
  }
  if (schema.type === 'object') {
    if (schema.properties !== undefined) {
      if (typeof schema.properties !== 'object' || Array.isArray(schema.properties)) {
        fail(where, 'properties 必须是对象')
      } else {
        for (const [key, sub] of Object.entries(schema.properties)) checkSchema(sub, where + '.' + key, depth + 1)
      }
    }
    if (schema.required !== undefined) {
      if (!Array.isArray(schema.required)) fail(where, 'required 必须是字符串数组')
      else {
        const props = schema.properties || {}
        for (const name of schema.required) {
          if (typeof name !== 'string') fail(where, 'required 里出现非字符串')
          else if (!(name in props)) fail(where, `required 里的 "${name}" 不在 properties 中`)
        }
      }
    }
  }
}

/** 用全功能 Proxy 模拟 ctx，执行 apply 并收集注册内容 */
function makeRecorder() {
  const log = []
  const make = (prefix) => new Proxy(function () {}, {
    get(_t, prop) {
      if (typeof prop === 'symbol' || prop === 'then') return undefined
      return make(prefix ? prefix + '.' + String(prop) : String(prop))
    },
    apply(_t, _this, args) {
      const path = prefix || '(root)'
      log.push({ path, args })
      const isEffectLike = /(^|\.)(effect|inject)$/.test(path)
      if (isEffectLike) {
        const cb = args[args.length - 1]
        if (typeof cb === 'function') {
          try { cb(make(path + '::cb')) } catch (e) { log.push({ path, error: e }) }
        }
        return () => {}
      }
      return make(path + '::ret')
    },
  })
  return { ctx: make('ctx'), log }
}

async function main() {
  const target = process.argv[2]
  if (!target) { console.error('用法: node check-plugin.mjs <插件目录|index.js>'); process.exit(2) }
  const entry = resolveEntry(target)
  console.log('检查:', entry)

  // 闸 0：语法
  const syn = spawnSync(process.execPath, ['--check', entry], { encoding: 'utf8' })
  if (syn.status !== 0) {
    console.error('语法检查失败:\n' + (syn.stderr || '').trim())
    process.exit(1)
  }

  // 闸 1/2：加载模块 + 跑 apply
  let mod
  try {
    mod = await import(pathToFileURL(entry).href + '?t=' + Date.now())
  } catch (e) {
    console.error('import 失败（加载期错误，插件不会生效）:\n' + (e && e.stack || e))
    process.exit(1)
  }
  if (typeof mod.name !== 'string' || !mod.name) fail('exports', '缺少 name 字符串')
  if (typeof mod.apply !== 'function') { console.error('exports: 缺少 apply(ctx, config) 函数'); process.exit(1) }
  if (mod.inject !== undefined && !Array.isArray(mod.inject)) fail('exports', 'inject 必须是字符串数组')

  const { ctx, log } = makeRecorder()
  const config = mod.Config !== undefined ? {} : {}
  try {
    await mod.apply(ctx, config)
  } catch (e) {
    fail('apply()', '执行抛错（加载期错误）: ' + (e && e.message || e))
  }
  for (const rec of log) if (rec.error) fail(rec.path, '回调抛错: ' + (rec.error.message || rec.error))

  // 工具
  const tools = []
  for (const rec of log) {
    if (/(^|\.)tools\.register$/.test(rec.path) || rec.path.endsWith('::cb::ret')) { /* 兼容不同 ctx */ }
    if (rec.path.endsWith('register') && rec.args.length === 1 && rec.args[0] && typeof rec.args[0] === 'object' && typeof rec.args[0].name === 'string') {
      tools.push(rec.args[0])
    }
  }
  const seen = new Set()
  const uniqTools = tools.filter(t => (seen.has(t.name) ? false : (seen.add(t.name), true)))
  if (uniqTools.length === 0) warn('tools', '没有检测到工具注册（若插件只有系统提示则忽略）')

  for (const tool of uniqTools) {
    const w = 'tool "' + tool.name + '"'
    if (tool.parameters === undefined) fail(w, '缺少 parameters')
    else {
      if (tool.parameters.type !== 'object') {
        fail(w, `parameters 顶层必须是 {type:'object', properties:{...}}，实际 type=${JSON.stringify(tool.parameters.type)}`)
      }
      checkSchema(tool.parameters, w + '.parameters')
    }
    if (!tool.output || !tool.output.schema) fail(w, '缺少 output.schema')
    else checkSchema(tool.output.schema, w + '.output.schema')
    if (tool.output && typeof tool.output.render !== 'function') fail(w, '缺少 output.render 函数')
    if (typeof tool.description !== 'string' || !tool.description) fail(w, '缺少 description')
    if (typeof tool.execute !== 'function') fail(w, '缺少 execute 函数')
  }

  // 系统提示 section
  for (const rec of log) {
    if (!/(^|\.)systemPrompt\.section$/.test(rec.path)) continue
    const s = rec.args[0] || {}
    const w = 'section "' + (s.name || '?') + '"'
    if (typeof s.name !== 'string' || !s.name) fail(w, '缺少 name')
    if (!Number.isFinite(s.order)) fail(w, 'order 必须是有限数字')
    if (typeof s.text === 'string') {
      if (s.text.includes('{{') && s.interpolate !== false) fail(w, 'text 含 {{ 但没设 interpolate:false（运行时插值会抛错）')
      if (!s.text.trim()) warn(w, 'text 为空')
    } else if (typeof s.text !== 'function') fail(w, 'text 必须是字符串或函数')
    if (s.complete === true) warn(w, 'complete:true 会独占整个系统提示，慎用')
  }

  // 结果
  for (const w of warnings) console.log('⚠️  ' + w)
  if (problems.length === 0) {
    console.log(`✅ 通过：${uniqTools.length} 个工具${uniqTools.length ? '（' + uniqTools.map(t => t.name).join(', ') + '）' : ''}，schema 全部合法`)
    process.exit(0)
  }
  console.error('❌ 发现 ' + problems.length + ' 个问题：')
  for (const p of problems) console.error('  - ' + p)
  process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
