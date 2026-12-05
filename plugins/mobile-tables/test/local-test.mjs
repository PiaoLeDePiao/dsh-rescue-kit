// dsh-mobile-tables 离线测试：node test/local-test.mjs
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const plugin = await import('../index.js')
const { normalizeConfig, buildRules, parseTable, renderHtml, splitRow, makeTableHtmlTool } = plugin.internals

let pass = 0
const failures = []
function ok(name, fn) {
  try {
    fn()
    pass++
  } catch (error) {
    failures.push({ name, message: error.message })
  }
}
function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(`${label || ''} 期望 ${e}，实际 ${a}`)
}
function throws(fn, label) {
  try {
    fn()
  } catch {
    return
  }
  throw new Error(`${label} 应当抛错但没有`)
}

// ── 1. 插件契约 ─────────────────────────────────────────────────────────────
ok('契约：name / inject / apply', () => {
  eq(plugin.name, 'dsh-mobile-tables', 'name')
  eq(plugin.inject, ['systemPrompt'], 'inject')
  if (typeof plugin.apply !== 'function') throw new Error('apply 必须是函数')
})

// ── 2. 配置读取与响亮失败 ───────────────────────────────────────────────────
ok('配置：默认值', () => {
  const cfg = normalizeConfig(undefined)
  eq(cfg.level, 'balanced', 'level')
  eq(cfg.htmlTool, true, 'htmlTool')
  eq(cfg.outputDir, '/sdcard/Download/dsh-tables', 'outputDir')
})
ok('配置：enabled=false 只返回开关', () => {
  eq(normalizeConfig({ enabled: false }), { enabled: false })
})
ok('配置：非法 level 抛错', () => throws(() => normalizeConfig({ level: 'loose' }), 'level'))
ok('配置：非布尔 enabled 抛错', () => throws(() => normalizeConfig({ enabled: 'yes' }), 'enabled'))
ok('配置：空 outputDir 抛错', () => throws(() => normalizeConfig({ outputDir: '   ' }), 'outputDir'))

// ── 3. 提示规则文本 ─────────────────────────────────────────────────────────
ok('规则：balanced 含表格限制与卡片示例', () => {
  const text = buildRules(normalizeConfig({}))
  if (!text.includes('at most 3 columns')) throw new Error('缺少列数限制')
  if (!text.includes('附魔')) throw new Error('缺少卡片示例')
  if (!text.includes('table_html')) throw new Error('缺少 table_html 指引')
})
ok('规则：strict 明确禁止表格', () => {
  const text = buildRules(normalizeConfig({ level: 'strict' }))
  if (!text.includes('Never emit a Markdown table')) throw new Error('缺少禁止语句')
  if (text.includes('A table is acceptable')) throw new Error('strict 不应允许表格')
})
ok('规则：htmlTool=false 不提示工具', () => {
  const text = buildRules(normalizeConfig({ htmlTool: false }))
  if (text.includes('table_html')) throw new Error('不应出现工具提示')
})
ok('规则：extraRules 追加', () => {
  const text = buildRules(normalizeConfig({ extraRules: '额外规则XYZ' }))
  if (!text.endsWith('额外规则XYZ')) throw new Error('extraRules 未追加到末尾')
})

// ── 4. 表格解析 ─────────────────────────────────────────────────────────────
ok('解析：GFM 表格', () => {
  const { header, rows } = parseTable('| 名称 | 数量 |\n|---|---|\n| 苹果 | 3 |')
  eq(header, ['名称', '数量'], 'header')
  eq(rows, [['苹果', '3']], 'rows')
})
ok('解析：无分隔行也能解析', () => {
  const { rows } = parseTable('名称 | 数量\n苹果 | 3')
  eq(rows, [['苹果', '3']], 'rows')
})
ok('解析：转义竖线', () => {
  const { rows } = parseTable('| a | b |\n|---|---|\n| x \\| y | z |')
  eq(rows[0][0], 'x | y', '单元格')
})
ok('解析：缺列补空', () => {
  const { rows } = parseTable('| a | b | c |\n|---|---|---|\n| 1 |')
  eq(rows[0], ['1', '', ''], '补齐')
})
ok('解析：制表符分隔', () => {
  const { header, rows } = parseTable('名称\t数量\n苹果\t3')
  eq(header, ['名称', '数量'], 'header')
  eq(rows, [['苹果', '3']], 'rows')
})
ok('解析：空内容抛错', () => throws(() => parseTable(''), '空表'))
ok('解析：只有表头抛错', () => throws(() => parseTable('| a | b |\n|---|---|'), '无数据行'))

// ── 5. HTML 渲染 ────────────────────────────────────────────────────────────
ok('HTML：转义 XSS 且保留完整长文本', () => {
  const long = '这是一段很长的修复说明，包含箭头 8→1 与括号（原版对比）'.repeat(3)
  const html = renderHtml({ title: '<script>x</script>', header: ['一', '二'], rows: [[long, '<b>粗</b>']] })
  if (html.includes('<script>x</script>')) throw new Error('标题未转义')
  if (html.includes('<b>粗</b>')) throw new Error('单元格未转义')
  if (!html.includes('&lt;b&gt;粗&lt;/b&gt;')) throw new Error('转义结果不对')
  if (!html.includes(long)) throw new Error('长文本被截断')
  if (!html.includes('white-space: normal')) throw new Error('缺少换行样式')
  if (!html.includes('overflow-x: auto')) throw new Error('缺少横向滚动')
})

// ── 6. 工具 schema（事故防线）──────────────────────────────────────────────
ok('工具：parameters 是合法 object schema', () => {
  const tool = makeTableHtmlTool(normalizeConfig({}))
  if (tool.parameters.type !== 'object') throw new Error(`parameters.type 应为 object，实际 ${tool.parameters.type}`)
  if (!tool.parameters.properties || typeof tool.parameters.properties !== 'object') throw new Error('缺少 properties')
  if (!Array.isArray(tool.parameters.required)) throw new Error('缺少 required 数组')
  if (tool.parameters.additionalProperties !== false) throw new Error('additionalProperties 应为 false')
  for (const key of Object.keys(tool.parameters.properties)) {
    const prop = tool.parameters.properties[key]
    if (typeof prop.type !== 'string') throw new Error(`属性 ${key} 缺少 type`)
    if (typeof prop.description !== 'string') throw new Error(`属性 ${key} 缺少 description`)
  }
  for (const key of tool.parameters.required) {
    if (!(key in tool.parameters.properties)) throw new Error(`required 里的 ${key} 不在 properties 中`)
  }
})
ok('工具：output.schema 与 render 存在', () => {
  const tool = makeTableHtmlTool(normalizeConfig({}))
  if (tool.output.schema.type !== 'object') throw new Error('output.schema.type 应为 object')
  if (typeof tool.output.render !== 'function') throw new Error('缺少 render')
})

// ── 7. 落盘行为 ─────────────────────────────────────────────────────────────
ok('工具：execute 写出完整 HTML 文件', async () => {})
const workDir = join(tmpdir(), 'mobile-tables-test-' + Date.now())
try {
  const tool = makeTableHtmlTool(normalizeConfig({ outputDir: workDir }))
  const longCell = '根因：结构群系列表是空集合 → 游戏判定「找不到天坑」，需要重建结构群索引后重试'.repeat(2)
  const result = await tool.execute({
    title: '测试表格',
    markdown: `| # | 问题 | 修复 |\n|---|---|---|\n| 1 | \`/locate\` 找不到天坑 | ${longCell} |`,
  })
  pass++
  const html = readFileSync(result.path, 'utf8')
  if (!html.includes(longCell)) throw new Error('落盘 HTML 丢失长文本')
  eq(result.rows, 1, 'rows')
  eq(result.columns, 3, 'columns')
  ok('工具：返回路径在指定目录内', () => {
    if (!result.path.startsWith(workDir)) throw new Error(`路径 ${result.path} 不在 ${workDir} 内`)
  })
} catch (error) {
  failures.push({ name: '工具：execute 落盘', message: error.message })
} finally {
  rmSync(workDir, { recursive: true, force: true })
}

// ── 8. apply 注册行为（mock ctx）────────────────────────────────────────────
function mockCtx() {
  const recorded = { sections: [], tools: [] }
  const ctx = {
    effect(fn) {
      const disposer = fn()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    inject(_names, cb) {
      cb(ctx)
    },
    systemPrompt: {
      section(section) {
        recorded.sections.push(section)
        return () => {}
      },
    },
    tools: {
      register(tool) {
        recorded.tools.push(tool)
        return () => {}
      },
    },
  }
  return { ctx, recorded }
}

ok('apply：注册 1 个 section + 1 个工具', () => {
  const { ctx, recorded } = mockCtx()
  const count = plugin.apply(ctx, {})
  eq(count, 2, 'registration count')
  eq(recorded.sections.length, 1, 'sections')
  eq(recorded.tools.length, 1, 'tools')
  eq(recorded.sections[0].name, 'mobile-tables:screen-rules', 'section name')
  eq(recorded.sections[0].interpolate, false, 'interpolate')
  if (typeof recorded.sections[0].order !== 'number') throw new Error('order 必须是数字')
  eq(recorded.tools[0].name, 'table_html', 'tool name')
})
ok('apply：htmlTool=false 只注册 section', () => {
  const { ctx, recorded } = mockCtx()
  const count = plugin.apply(ctx, { htmlTool: false })
  eq(count, 1, 'count')
  eq(recorded.tools.length, 0, 'tools')
})
ok('apply：enabled=false 什么都不注册', () => {
  const { ctx, recorded } = mockCtx()
  const count = plugin.apply(ctx, { enabled: false })
  eq(count, 0, 'count')
  eq(recorded.sections.length, 0, 'sections')
  eq(recorded.tools.length, 0, 'tools')
})
ok('apply：非法配置加载期抛错', () => {
  const { ctx } = mockCtx()
  try {
    plugin.apply(ctx, { level: 'loose' })
  } catch {
    return
  }
  throw new Error('应当抛错')
})

// ── 结果 ────────────────────────────────────────────────────────────────────
const total = pass + failures.length
if (failures.length === 0) {
  console.log(`全部通过：${total} 项`)
} else {
  console.log(`失败 ${failures.length} / ${total} 项：`)
  for (const f of failures) console.log(`  ❌ ${f.name} — ${f.message}`)
  process.exitCode = 1
}
