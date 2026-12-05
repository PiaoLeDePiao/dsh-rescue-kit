// dsh-rescue-sentinel 离线测试：不碰真实 profile，全部在临时目录里做。
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import {
  normalizeConfig, setDisabledInPatch, auditToolSchema, auditTools,
  listOrders, runOrder, processOrders, readState, internals,
} from '../index.js'

let passed = 0
const failures = []
function check(label, fn) {
  try { fn(); passed++ } catch (error) { failures.push(`${label}: ${error.message}`) }
}

const PATTERN = `# 用户层 patch
- insert:
    - id: free-router
      name: 'file:///x/free/index.js'
- id: dsh-token-optimizer
  config:
    compaction: false
- insert:
    - id: mobile-tables
      name: 'file:///x/mobile/index.js'
      config:
        enabled: true
`

// ── 配置 ─────────────────────────────────────────────────────────────────────
check('config 默认值', () => {
  const cfg = normalizeConfig()
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.autoDisableUnsafeTools, false)
  assert.equal(cfg.watchDirectory, '/sdcard/Download')
})
check('config 非法 enabled 抛错', () => {
  assert.throws(() => normalizeConfig({ enabled: 'yes' }), /enabled 必须是布尔值/)
})
check('config 非对象抛错', () => {
  assert.throws(() => normalizeConfig(null), /config 必须是对象/)
})

// ── patch 编辑 ───────────────────────────────────────────────────────────────
check('patch: 插入 disabled（insert 子项）', () => {
  const result = setDisabledInPatch(PATTERN, 'mobile-tables', true)
  assert.equal(result.found, true)
  assert.equal(result.changed, true)
  assert.match(result.text, /- id: mobile-tables\n {6}disabled: true\n/)
})
check('patch: 插入 disabled（顶层项，缩进 2）', () => {
  const result = setDisabledInPatch(PATTERN, 'dsh-token-optimizer', true)
  assert.equal(result.changed, true)
  assert.match(result.text, /- id: dsh-token-optimizer\n {2}disabled: true\n/)
})
check('patch: 幂等（已禁用再禁用）', () => {
  const once = setDisabledInPatch(PATTERN, 'mobile-tables', true).text
  const twice = setDisabledInPatch(once, 'mobile-tables', true)
  assert.equal(twice.changed, false)
  assert.equal(twice.text, once)
})
check('patch: 移除 disabled', () => {
  const disabled = setDisabledInPatch(PATTERN, 'mobile-tables', true).text
  const enabled = setDisabledInPatch(disabled, 'mobile-tables', false)
  assert.equal(enabled.changed, true)
  assert.doesNotMatch(enabled.text, /disabled: true/)
})
check('patch: 找不到 id 不误伤', () => {
  const result = setDisabledInPatch(PATTERN, 'not-exist', true)
  assert.equal(result.found, false)
  assert.equal(result.text, PATTERN)
})
check('patch: 相似 id 不误匹配', () => {
  const result = setDisabledInPatch(PATTERN, 'dsh-token', true)
  assert.equal(result.found, false)
})

// ── schema 审计 ──────────────────────────────────────────────────────────────
check('schema: 合法工具', () => {
  const tool = { name: 't', parameters: { type: 'object', properties: { a: { type: 'string' } }, required: [], additionalProperties: false } }
  assert.deepEqual(auditToolSchema(tool), [])
})
check('schema: 裸字段（本次事故写法）', () => {
  const tool = { name: 'table_html', parameters: { title: { type: 'string', description: '标题' } } }
  const problems = auditToolSchema(tool)
  assert.equal(problems.length, 1)
  assert.match(problems[0], /摊在了顶层/)
  assert.match(problems[0], /400/)
})
check('schema: properties 缺失', () => {
  const tool = { name: 't', parameters: { type: 'object' } }
  assert.match(auditToolSchema(tool)[0], /properties/)
})
check('schema: 无参数工具放行', () => {
  assert.deepEqual(auditToolSchema({ name: 't' }), [])
})
check('schema: auditTools 汇总', () => {
  const bad = auditTools([
    { name: 'ok', parameters: { type: 'object', properties: {} } },
    { name: 'bad', parameters: { x: { type: 'string' } } },
  ])
  assert.equal(bad.length, 1)
  assert.equal(bad[0].name, 'bad')
})

// ── 指令与执行 ───────────────────────────────────────────────────────────────
const work = mkdtempSync(join(tmpdir(), 'rescue-'))
const watch = join(work, 'download')
const rescueDir = join(work, 'rescue')
const profile = join(work, 'profile')
const home = join(work, 'home')
mkdirSync(watch, { recursive: true })
mkdirSync(rescueDir, { recursive: true })
mkdirSync(profile, { recursive: true })
mkdirSync(join(home, 'android'), { recursive: true })
const patchPath = join(profile, 'cordis.patch.yml')
writeFileSync(patchPath, PATTERN)
const paths = {
  home,
  profile,
  patch: patchPath,
  state: join(home, 'android', 'extensions-state.json'),
  journal: join(home, 'android', 'boot-journal.json'),
  crash: join(home, 'android', 'last-crash.json'),
  logDir: join(home, 'logs'),
}
mkdirSync(paths.logDir, { recursive: true })
writeFileSync(paths.crash, JSON.stringify({ message: '旧崩溃', at: 1 }))

check('listOrders: 忽略非指令文件', () => {
  writeFileSync(join(watch, 'dsh-rescue-disable-plugin-1.json'), JSON.stringify({ dshRescue: 1, action: 'disable-plugin', target: 'mobile-tables' }))
  writeFileSync(join(watch, 'other.json'), '{}')
  const orders = listOrders(watch)
  assert.equal(orders.length, 1)
  assert.equal(orders[0].order.target, 'mobile-tables')
})
check('runOrder: 禁用写进 patch 并留备份', () => {
  const result = runOrder({ order: { dshRescue: 1, action: 'disable-plugin', target: 'mobile-tables' } }, paths, { rescueDir })
  assert.equal(result.ok, true)
  const after = readFileSync(patchPath, 'utf8')
  assert.match(after, /- id: mobile-tables\n {6}disabled: true/)
  assert.match(result.detail, /已禁用|重启后生效/)
})
check('runOrder: 恢复启用', () => {
  const result = runOrder({ order: { dshRescue: 1, action: 'enable-plugin', target: 'mobile-tables' } }, paths, { rescueDir })
  assert.equal(result.ok, true)
  assert.doesNotMatch(readFileSync(patchPath, 'utf8'), /disabled: true/)
})
check('runOrder: 安全模式写状态', () => {
  const result = runOrder({ order: { dshRescue: 1, action: 'safe-mode' } }, paths, { rescueDir })
  assert.equal(result.ok, true)
  const state = readState(paths)
  assert.equal(state.safeMode.active, true)
})
check('runOrder: 关闭安全模式', () => {
  runOrder({ order: { dshRescue: 1, action: 'unsafe-mode' } }, paths, { rescueDir })
  assert.equal(readState(paths).safeMode.active, false)
})
check('runOrder: 暂停 bundle', () => {
  runOrder({ order: { dshRescue: 1, action: 'suspend-bundle', target: 'dsh-taskfold' } }, paths, { rescueDir })
  assert.ok(readState(paths).suspended['dsh-taskfold'])
})
check('runOrder: 未知 action 不崩', () => {
  const result = runOrder({ order: { dshRescue: 1, action: 'nope' } }, paths, { rescueDir })
  assert.equal(result.ok, false)
  assert.match(result.detail, /未知 action/)
})
check('runOrder: 非法指令不崩', () => {
  const result = runOrder({ invalid: '不是合法指令' }, paths, { rescueDir })
  assert.equal(result.ok, false)
})
check('processOrders: 执行后移入 done', () => {
  writeFileSync(join(watch, 'dsh-rescue-safe-mode-2.json'), JSON.stringify({ dshRescue: 1, action: 'safe-mode' }))
  const results = processOrders(paths, { watchDirectory: watch, rescueDir })
  assert.ok(results.length >= 1)
  assert.ok(existsSync(join(rescueDir, 'done')))
  assert.equal(listOrders(watch).length, 0)
})
check('snapshot-logs: 导出日志与状态', () => {
  writeFileSync(join(paths.logDir, 'engine.log'), 'line1\nline2\n')
  const result = runOrder({ order: { dshRescue: 1, action: 'snapshot-logs' } }, paths, { rescueDir })
  assert.equal(result.ok, true)
  assert.ok(existsSync(join(rescueDir, 'logs', 'files-engine.log')))
})

// ── apply 冒烟：mock ctx 不应抛错 ────────────────────────────────────────────
function makeMockCtx() {
  const registered = []
  const make = () => {
    const api = {
      effect: (fn) => { try { return fn() } catch (e) { throw e } },
      inject: (_names, cb) => { try { cb(make()) } catch { /* ignore */ } },
      on: () => () => {},
      tools: { register: (tool) => { registered.push(tool); return () => {} } },
      systemPrompt: { context: () => () => {} },
    }
    return api
  }
  return { ctx: make(), registered }
}

const { apply } = await import('../index.js')
check('apply: 注册 rescue_status 与 rescue_queue', () => {
  const { ctx, registered } = makeMockCtx()
  apply(ctx, { watchDirectory: watch, rescueDirectory: rescueDir, remindOnErrors: false })
  const names = registered.map((t) => t.name).sort()
  assert.deepEqual(names, ['rescue_queue', 'rescue_status'])
  for (const tool of registered) {
    assert.equal(tool.parameters.type, 'object', tool.name + ' 必须有 object 外壳')
    assert.ok(tool.parameters.properties, tool.name + ' 必须有 properties')
  }
})
check('apply: 非法配置不抛错、不注册', () => {
  const { ctx, registered } = makeMockCtx()
  apply(ctx, { enabled: 'nope' })
  assert.equal(registered.length, 0)
})
check('apply: enabled=false 不注册', () => {
  const { ctx, registered } = makeMockCtx()
  apply(ctx, { enabled: false })
  assert.equal(registered.length, 0)
})

try { rmSync(work, { recursive: true, force: true }) } catch { /* ignore */ }

if (failures.length === 0) {
  console.log(`全部通过：${passed} 项`)
} else {
  console.error(`失败 ${failures.length} 项 / 共 ${passed + failures.length}：`)
  for (const failure of failures) console.error(' - ' + failure)
  process.exit(1)
}
