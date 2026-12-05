// dsh-mobile-tables — 让手机窄屏上的 Markdown 表格不再被省略号截断
//
// 为什么需要它：DSH-Android 的聊天界面是原生 Compose 渲染，Markdown 表格由
// mikepenz/multiplatform-markdown-renderer 的 MarkdownTable 绘制，每个单元格固定
// maxLines = 1 + TextOverflow.Ellipsis，列宽固定（默认 160dp）。超出一行的文字直接
// 被 "…" 吃掉，横向滑动也找不回来 —— 插件改不了那个组件，但能改进入它的内容。
//
// 做法：
//   1) 系统提示注入「窄屏输出规则」，长文本不再塞进表格，改成逐条卡片列表；
//   2) 注册 table_html 工具，真的需要宽表时写成可换行 / 可横滚的自包含 HTML 文件。
//
// ⚠️ 安全红线（见 skill `dsh-plugin-safety`）：工具定义会随每一个请求发给模型 API，
//    parameters 必须是合法的 object schema —— { type:'object', properties:{…} }。
//    少写这层外壳会让 API 对**所有对话**返回 400（本插件 v0.1.0 就栽在这里）。

import { writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'

export const name = 'dsh-mobile-tables'
export const inject = ['systemPrompt']

const DEFAULT_OUTPUT_DIR = '/sdcard/Download/dsh-tables'
const SECTION_NAME = 'mobile-tables:screen-rules'
const SECTION_ORDER = 10250
const LEVELS = new Set(['balanced', 'strict'])

// ── 配置 ────────────────────────────────────────────────────────────────────
// app 私有目录里的裸 ESM 插件解析不到 @deepseek-ai/schemastery（profile 的
// node_modules 没有它），所以手写校验：非法配置在加载期响亮失败，绝不静默降级。

function normalizeConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {}

  const enabled = cfg.enabled === undefined ? true : cfg.enabled
  if (typeof enabled !== 'boolean') throw new TypeError('mobile-tables: config.enabled 必须是布尔值')
  if (!enabled) return { enabled: false }

  const level = cfg.level === undefined ? 'balanced' : cfg.level
  if (!LEVELS.has(level)) {
    throw new TypeError(`mobile-tables: config.level 只能是 balanced / strict，收到 ${JSON.stringify(level)}`)
  }

  const htmlTool = cfg.htmlTool === undefined ? true : cfg.htmlTool
  if (typeof htmlTool !== 'boolean') throw new TypeError('mobile-tables: config.htmlTool 必须是布尔值')

  const outputDir = cfg.outputDir === undefined ? DEFAULT_OUTPUT_DIR : cfg.outputDir
  if (typeof outputDir !== 'string' || outputDir.trim() === '') {
    throw new TypeError('mobile-tables: config.outputDir 必须是非空字符串')
  }

  const extraRules = cfg.extraRules === undefined ? '' : cfg.extraRules
  if (typeof extraRules !== 'string') throw new TypeError('mobile-tables: config.extraRules 必须是字符串')

  return { enabled: true, level, htmlTool, outputDir: outputDir.trim(), extraRules }
}

// ── 系统提示规则 ────────────────────────────────────────────────────────────

function buildRules(cfg) {
  const out = []
  out.push('## Fitting replies to the phone screen')
  out.push('')
  out.push('This app draws Markdown in a native mobile view. A Markdown table gets a fixed cell')
  out.push('width (~160 dp) and **every cell is clipped to a single line with an ellipsis `…`**;')
  out.push('the hidden text cannot be recovered by scrolling. Two or three columns already fill')
  out.push('the screen width. A table therefore silently destroys any long text inside it.')
  out.push('')

  if (cfg.level === 'strict') {
    out.push('**Never emit a Markdown table.** Give every structured answer in the record-list')
    out.push('shape below.')
  } else {
    out.push('A table is acceptable **only** when all three hold: at most 3 columns, at most 5')
    out.push('rows, and every cell is a short label of 8 characters or fewer. Otherwise use the')
    out.push('record-list shape.')
  }

  out.push('')
  out.push('Record-list shape (one block per item, fields as sub-bullets that wrap freely):')
  out.push('')
  out.push('```')
  out.push('**1. 附魔"过于昂贵"**')
  out.push('- 现象：铁砧改一次要 8 级，附魔 15~30 级')
  out.push('- 修复：铁砧花费 8 → 1，附魔花费 15~30 → 1~3（对比原版「长期过量经验消耗」）')
  out.push('')
  out.push('**2. 图书管理员交易**')
  out.push('- 现象：1.21.1 没有「可交易」过滤')
  out.push('- 修复：…')
  out.push('```')
  out.push('')
  out.push('Rules of thumb:')
  out.push('- Never start a table just to align columns; use a list.')
  out.push('- Never leave a cell whose true content would need `…` to fit.')
  out.push('- Put the long text in a bullet, not in a table cell.')

  if (cfg.htmlTool) {
    out.push('')
    out.push('When a real matrix is unavoidable (the user explicitly asks for a table, or there')
    out.push('are many rows × long cells), call the `table_html` tool with the Markdown table')
    out.push('source. It writes a self-contained HTML file that wraps text and scrolls')
    out.push('horizontally. Then give the reader the findings in prose plus the file path — do')
    out.push('not paste the wide table into the reply.')
  }

  if (cfg.extraRules.trim()) {
    out.push('')
    out.push(cfg.extraRules.trim())
  }

  return out.join('\n')
}

// ── markdown 表格解析 ───────────────────────────────────────────────────────

function splitRow(line) {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|')) s = s.slice(0, -1)
  const cells = []
  let cur = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue }
    if (ch === '|') { cells.push(cur.trim()); cur = ''; continue }
    cur += ch
  }
  cells.push(cur.trim())
  return cells
}

function splitLoose(line) {
  if (line.includes('\t')) return line.split('\t').map(c => c.trim())
  return line.trim().split(/ {2,}/).map(c => c.trim())
}

function isSeparatorRow(line) {
  const t = line.trim()
  if (!t) return false
  if (!t.includes('-')) return false
  return /^\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?$/.test(t)
}

function parseTable(text) {
  const rawLines = String(text || '').split(/\r?\n/).filter(l => l.trim() !== '')
  if (rawLines.length === 0) throw new Error('table_html: markdown 内容为空')

  const header = rawLines[0].includes('|') ? splitRow(rawLines[0]) : splitLoose(rawLines[0])
  if (header.length === 0) throw new Error('table_html: 表头为空')

  let bodyStart = 1
  if (rawLines.length > 1 && isSeparatorRow(rawLines[1])) bodyStart = 2

  const rows = []
  for (let i = bodyStart; i < rawLines.length; i++) {
    const cells = rawLines[i].includes('|') ? splitRow(rawLines[i]) : splitLoose(rawLines[i])
    if (cells.length === 1 && cells[0] === '') continue
    const padded = header.map((_, idx) => (cells[idx] === undefined ? '' : cells[idx]))
    rows.push(padded)
  }

  if (rows.length === 0) throw new Error('table_html: 解析后没有数据行')
  return { header, rows }
}

// ── HTML 渲染 ───────────────────────────────────────────────────────────────

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[&<>"']/g, ch => HTML_ESCAPES[ch])
}

function renderHtml({ title, header, rows }) {
  const heading = title && String(title).trim() ? String(title).trim() : '表格'
  const headHtml = header.map(h => `      <th>${escapeHtml(h)}</th>`).join('\n')
  const bodyHtml = rows
    .map(r => '    <tr>\n' + r.map(c => `      <td>${escapeHtml(c)}</td>`).join('\n') + '\n    </tr>')
    .join('\n')

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(heading)}</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #ffffff; --fg: #1b1b1f; --muted: #6b6b75;
    --line: #e3e3e8; --head: #f4f4f7; --zebra: #fafafc;
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #16161a; --fg: #e8e8ec; --muted: #9a9aa5;
            --line: #2c2c33; --head: #1f1f26; --zebra: #1a1a20; }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 16px; background: var(--bg); color: var(--fg);
    font: 15px/1.6 -apple-system, "Noto Sans SC", "PingFang SC", system-ui, sans-serif;
    -webkit-text-size-adjust: 100%;
  }
  h1 { font-size: 17px; margin: 0 0 4px; }
  p.meta { margin: 0 0 16px; color: var(--muted); font-size: 13px; }
  .scroller { overflow-x: auto; -webkit-overflow-scrolling: touch;
              border: 1px solid var(--line); border-radius: 10px; }
  table { border-collapse: collapse; width: max-content; min-width: 100%; font-size: 14px; }
  th, td {
    padding: 10px 12px; text-align: left; vertical-align: top;
    border-bottom: 1px solid var(--line); word-break: break-word; overflow-wrap: anywhere;
    white-space: normal;
  }
  th { position: sticky; top: 0; background: var(--head); font-weight: 600; white-space: nowrap; }
  tbody tr:nth-child(even) { background: var(--zebra); }
  tbody tr:last-child td { border-bottom: none; }
</style>
</head>
<body>
  <h1>${escapeHtml(heading)}</h1>
  <p class="meta">${rows.length} 行 × ${header.length} 列 · 单元格自动换行，可左右滑动</p>
  <div class="scroller">
    <table>
      <thead>
        <tr>
${headHtml}
        </tr>
      </thead>
      <tbody>
${bodyHtml}
      </tbody>
    </table>
  </div>
</body>
</html>
`
}

// ── table_html 工具 ─────────────────────────────────────────────────────────

function slugify(value) {
  const base = String(value || 'table')
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return base || 'table'
}

function makeTableHtmlTool(cfg) {
  return {
    name: 'table_html',
    description:
      '把 Markdown 表格写成手机上看得到的 HTML 文件。当用户明确要求表格、或数据是真正的宽表（多行 × 长单元格）时使用：本应用的原生表格每格只显示一行并截断，HTML 文件则自动换行且可横向滚动。返回文件路径，回复里给出结论与路径，不要把宽表直接贴进回复。',
    // ⚠️ 顶层必须是 object schema —— 少这层外壳会让所有对话的 API 请求 400。
    parameters: {
      type: 'object',
      properties: {
        markdown: {
          type: 'string',
          description: 'Markdown 表格源码（含表头行与 |---| 分隔行），或制表符分隔的纯文本表格。',
        },
        title: {
          type: 'string',
          description: '表格标题，用于页面标题与文件名，例如「1.21.1 修复清单」。',
        },
        path: {
          type: 'string',
          description: '可选：输出 HTML 的绝对路径。省略则写入配置的 outputDir。',
        },
      },
      required: ['markdown'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          rows: { type: 'integer' },
          columns: { type: 'integer' },
        },
        required: ['path', 'rows', 'columns'],
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: `已生成 ${value.rows} 行 × ${value.columns} 列的 HTML 表格：${value.path}`,
      }],
    },
    async execute(args) {
      const input = args && typeof args === 'object' ? args : {}
      const { header, rows } = parseTable(input.markdown)
      const title = typeof input.title === 'string' ? input.title : ''

      let target
      if (typeof input.path === 'string' && input.path.trim()) {
        target = resolve(input.path.trim())
      } else {
        const dir = resolve(cfg.outputDir)
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
        target = join(dir, `${slugify(title || 'table')}-${stamp}.html`)
      }

      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, renderHtml({ title, header, rows }), 'utf8')

      return { path: target, rows: rows.length, columns: header.length }
    },
  }
}

// ── 插件入口 ────────────────────────────────────────────────────────────────

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  if (!cfg.enabled) return 0

  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: SECTION_ORDER,
      text: buildRules(cfg),
      // 规则里有 ``` 与 `…`，不参与 {{变量}} 插值，避免任何解析歧义。
      interpolate: false,
    }),
  )

  if (cfg.htmlTool) {
    ctx.inject(['tools'], host => {
      host.effect(() => host.tools.register(makeTableHtmlTool(cfg)))
    })
  }

  return cfg.htmlTool ? 2 : 1
}

// 供离线测试使用（不被 DSH 加载路径使用）
export const internals = { normalizeConfig, buildRules, parseTable, renderHtml, splitRow, slugify, makeTableHtmlTool }
