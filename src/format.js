'use strict'

// Emit either raw JSON (when argv.json) or a human-readable rendering.
function output (argv, data, humanFn) {
  if (argv && argv.json) {
    console.log(JSON.stringify(data, null, 2))
  } else {
    humanFn(data)
  }
}

// Blitzy timestamps are epoch SECONDS (integers on user objects, floats on
// projects). Accepts either and returns epoch milliseconds, or null.
function toMs (epochSeconds) {
  if (typeof epochSeconds !== 'number' || !isFinite(epochSeconds)) return null
  return Math.round(epochSeconds * 1000)
}

function relFromMs (ms) {
  if (ms == null || !isFinite(ms)) return '-'
  const diff = Date.now() - ms
  const abs = Math.abs(diff)
  const units = [
    ['year', 365 * 24 * 3600e3],
    ['month', 30 * 24 * 3600e3],
    ['day', 24 * 3600e3],
    ['hour', 3600e3],
    ['minute', 60e3],
    ['second', 1e3]
  ]
  for (const [name, size] of units) {
    if (abs >= size || name === 'second') {
      const n = Math.round(abs / size)
      const label = `${n} ${name}${n === 1 ? '' : 's'}`
      return diff >= 0 ? `${label} ago` : `in ${label}`
    }
  }
  return '-'
}

// Relative time from epoch SECONDS (Blitzy project/user timestamps).
function relTime (epochSeconds) {
  return relFromMs(toMs(epochSeconds))
}

// Relative time from an ISO-8601 string (Blitzy rule/environment timestamps).
function relTimeIso (iso) {
  if (typeof iso !== 'string') return '-'
  const ms = Date.parse(iso)
  return isNaN(ms) ? '-' : relFromMs(ms)
}

function pct (n) {
  return typeof n === 'number' ? `${n}%` : '-'
}

// A count with thousands separators (283,799), or '-' when it is not a number.
function num (n) {
  return typeof n === 'number' ? n.toLocaleString('en-US') : '-'
}

// Render an array of row objects as a padded text table. Columns are aligned
// left, or right when the column has `align: 'right'`.
function table (columns, rows) {
  const widths = columns.map((c) => c.header.length)
  const cells = rows.map((row) =>
    columns.map((c, i) => {
      const val = c.get(row)
      const str = val == null ? '' : String(val)
      if (str.length > widths[i]) widths[i] = str.length
      return str
    })
  )
  const pad = (str, i) => {
    const space = ' '.repeat(widths[i] - str.length)
    return columns[i].align === 'right' ? space + str : str + space
  }
  const lines = []
  lines.push(columns.map((c, i) => pad(c.header, i)).join('  '))
  for (const rowCells of cells) {
    lines.push(rowCells.map((s, i) => pad(s, i)).join('  '))
  }
  return lines.join('\n')
}

// Render rows as a Markdown table with the same column objects as table().
// A `|` in a cell is escaped and a line break becomes a space.
function mdTable (columns, rows) {
  const cell = (val) => (val == null ? '' : String(val)).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
  const line = (cells) => `| ${cells.join(' | ')} |`
  const lines = [
    line(columns.map((c) => cell(c.header))),
    line(columns.map((c) => (c.align === 'right' ? '---:' : '---')))
  ]
  for (const row of rows) lines.push(line(columns.map((c) => cell(c.get(row)))))
  return lines.join('\n')
}

// Describe who a rule or an environment is shared with. The API gives
// `shareWithCompany` and an `access` list of { entityType: COMPANY | TEAM | USER,
// entityId, sharedThrough: DIRECT | PROJECT }. A team that has access only
// because a project uses the item is marked "(via project)". USER entries are
// individual people (for example the owner) and are not listed. Returns '' when
// the API gave no sharing data.
function sharedWith (item, teamNames = new Map()) {
  const access = item && Array.isArray(item.access) ? item.access : null
  if (!access && !(item && item.shareWithCompany)) return ''
  const list = access || []
  const out = []
  if (item.shareWithCompany || list.some((a) => a.entityType === 'COMPANY')) out.push('Organization')
  const teams = new Map()
  for (const a of list) {
    if (a.entityType !== 'TEAM' || !a.entityId) continue
    if (a.sharedThrough !== 'PROJECT' || !teams.has(a.entityId)) teams.set(a.entityId, a.sharedThrough)
  }
  for (const [id, through] of teams) {
    const name = teamNames.get(id) || id
    out.push(through === 'PROJECT' ? `${name} (via project)` : name)
  }
  return out.length ? out.join(', ') : 'Private'
}

module.exports = { output, relTime, relTimeIso, pct, num, table, mdTable, toMs, sharedWith }
