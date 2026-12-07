'use strict'

const { deps } = require('../app')
const { output, relTimeIso, num, table } = require('../format')
const { fail } = require('../errors')
const summary = require('../cve-summary')
const { renderSummaryHtml } = require('../cve-summary-html')

// Longest finding title shown in the table; the API has titles of 100+ chars.
const TITLE_WIDTH = 70

// Blitzy calls this feature Proactive Insights. Without an argument, list the
// repository branches that have a scan. With a branch id, list the findings of
// that branch. The filters go to the server as they are; the server validates
// them (an unknown sort field gives HTTP 400, an unknown branch gives 404).
async function doCves (argv, { api }) {
  if (argv.uuid) {
    const result = await api.listCveFindings(argv.uuid, {
      severity: listArg(argv.severity),
      reachability: listArg(argv.reachability),
      isKev: argv.kev ? true : undefined,
      search: argv.search || undefined,
      sort: argv.sort,
      page: argv.page,
      pageSize: argv.limit
    })
    return { mode: 'findings', result }
  }
  return { mode: 'branches', result: await api.listCveBranches() }
}

// "critical, high" -> "CRITICAL,HIGH". Returns undefined for no value.
function listArg (value) {
  if (typeof value !== 'string') return undefined
  const items = value.split(',').map((v) => v.trim().toUpperCase()).filter(Boolean)
  return items.length ? items.join(',') : undefined
}

// One row for each branch, with the repository it belongs to.
function branchRows (result) {
  const rows = []
  for (const repo of (result && result.repos) || []) {
    const name = [repo.org_name, repo.repo_name].filter(Boolean).join('/')
    for (const b of repo.branches || []) rows.push(Object.assign({ repo: name }, b))
  }
  return rows
}

function renderBranches ({ result }) {
  const rows = branchRows(result)
  if (!rows.length) {
    console.log('No scanned branches found.')
    return
  }
  console.log(table([
    { header: 'REPO', get: (b) => b.repo || '-' },
    { header: 'BRANCH', get: (b) => b.branch_name || '-' },
    { header: 'FINDINGS', get: (b) => num(b.finding_count) },
    { header: 'BLITZY', get: (b) => num(b.blitzy_count) },
    { header: 'KEV', get: (b) => num(b.kev_count) },
    { header: 'SCANNED', get: (b) => (b.is_scanning ? 'scanning now' : relTimeIso(b.last_scanned_at)) },
    { header: 'ID', get: (b) => b.branch_pattern_id || '-' }
  ], rows))
  console.log(`\n${rows.length} ${rows.length === 1 ? 'branch' : 'branches'} shown. Run \`blitzy cves <id>\` to list the findings of a branch.`)
}

function truncate (text, width) {
  const s = String(text || '')
  return s.length > width ? s.slice(0, width - 1) + '…' : s
}

function renderFindings ({ result }) {
  const findings = (result && result.findings) || []
  const scanned = relTimeIso(result && result.last_scanned_at)
  const commit = result && result.commit_sha ? `Commit ${String(result.commit_sha).slice(0, 12)}` : ''
  const header = [commit, scanned !== '-' ? `scanned ${scanned}` : ''].filter(Boolean).join(', ')
  if (header) console.log(header + '\n')
  if (!findings.length) {
    console.log('No findings found.')
    return
  }
  const columns = [
    { header: 'SEVERITY', get: (f) => f.severity || '-' },
    { header: 'ID', get: (f) => f.cve_id || f.id || '-' },
    { header: 'REACHABILITY', get: (f) => f.reachability || '-' },
    { header: 'STATUS', get: (f) => f.status || '-' },
    { header: 'TITLE', get: (f) => truncate(f.title, TITLE_WIDTH) }
  ]
  // A finding with no package is in the project's own code. Show the columns
  // for packages and for the exploited-vulnerability list only when used.
  if (findings.some((f) => (f.packages || []).length)) {
    columns.splice(4, 0, { header: 'PACKAGE', get: (f) => truncate((f.packages || []).join(', '), 30) })
  }
  if (findings.some((f) => f.is_kev)) columns.splice(1, 0, { header: 'KEV', get: (f) => (f.is_kev ? 'yes' : '') })
  console.log(table(columns, findings))
  const total = typeof result.total_count === 'number' ? result.total_count : findings.length
  const page = typeof result.page === 'number' ? ` (page ${result.page})` : ''
  console.log(`\n${num(findings.length)} shown, ${num(total)} total${page}.`)
}

const SUMMARY_ONLY = ['branch', 'brands', 'markdown', 'html']
const FORMATS = ['markdown', 'html', 'json']
const FINDINGS_ONLY = ['severity', 'reachability', 'kev', 'search']
// Findings flags that sywac always sets: only a value other than the default
// shows that the user gave the flag.
const FINDINGS_DEFAULTS = { sort: 'severity desc', limit: 25, page: 1 }

// The flag rules of --summary. Returns an error text, or null.
function summaryArgError (argv) {
  if (!argv.summary) {
    const flag = SUMMARY_ONLY.find((f) => argv[f])
    return flag ? `--${flag} needs --summary.` : null
  }
  if (argv.uuid) return 'Do not give a branch id with --summary.'
  if (FORMATS.filter((f) => argv[f]).length > 1) return 'Use only one of --markdown, --html, and --json.'
  const flag = FINDINGS_ONLY.find((f) => argv[f] !== undefined && argv[f] !== false) ||
    Object.keys(FINDINGS_DEFAULTS).find((f) => argv[f] !== undefined && argv[f] !== FINDINGS_DEFAULTS[f])
  return flag ? `--${flag} does not work with --summary.` : null
}

// One status line on stderr, written again in place. Only for a terminal, so
// that a redirect of stdout or stderr gets no progress text.
function stderrProgress (stream = process.stderr) {
  if (!stream.isTTY) return () => {}
  return (text) => stream.write(text == null ? '\r\x1b[K' : `\r\x1b[K${text}`)
}

async function doSummary (argv, d) {
  const brands = argv.brands ? summary.loadBrands(argv.brands, d.readFile) : null
  const progress = d.progress || (argv.json ? () => {} : stderrProgress())
  const result = await summary.collectSummary(d.api, { branch: argv.branch || 'main', brands, brandFile: argv.brands || null, progress, gh: d.gh || null })
  const warn = d.warn || ((text) => process.stderr.write(text + '\n'))
  for (const text of result.warnings) warn(`Warning: ${text}`)
  return result
}

async function handleSummary (argv, d) {
  const problem = summaryArgError(argv)
  if (problem) return fail(argv, new Error(problem), d.errio)
  const result = await doSummary(argv, d)
  const render = argv.html
    ? () => renderSummaryHtml(result)
    : argv.markdown ? () => summary.renderSummaryMarkdown(result) : () => summary.renderSummary(result)
  output(argv, result, () => console.log(render().trimEnd()))
}

async function handle (argv, context, d) {
  try {
    if (argv.summary || SUMMARY_ONLY.some((f) => argv[f])) return await handleSummary(argv, d)
    const result = await doCves(argv, d)
    output(argv, result.result, () => (result.mode === 'findings' ? renderFindings(result) : renderBranches(result)))
  } catch (err) {
    return fail(argv, err, d.errio)
  }
}

module.exports = {
  flags: 'cves [uuid]',
  aliases: 'cve',
  hints: '',
  desc: 'List branches with security findings, or show the findings of one branch by id',
  paramsDesc: 'Optional branch id to show findings for',
  setup: (sywac) => {
    sywac
      .string('--severity <list>', { desc: 'Filter by severity: critical, high, medium, low, info (comma-delimited)' })
      .string('--reachability <list>', { desc: 'Filter by reachability: internet, internal (comma-delimited)' })
      .boolean('--kev', { desc: 'Only findings in the Known Exploited Vulnerabilities catalog' })
      .string('--search <text>', { desc: 'Search the finding ids and descriptions' })
      .string('--sort <expr>', { desc: 'Sort expression', defaultValue: 'severity desc' })
      .number('--limit <n>', { desc: 'Findings per page (maximum 100)', defaultValue: 25 })
      .number('--page <n>', { desc: 'Page number', defaultValue: 1 })
      .boolean('--summary', { group: 'Summary Options:', desc: 'Count the open findings of all repos by severity and fix type' })
      .string('--branch <name>', { group: 'Summary Options:', desc: 'Branch to count in each repo (default main)' })
      .string('--brands <file>', { group: 'Summary Options:', desc: 'JSON file that maps org/repo to a brand name, or to null to leave it out' })
      .boolean('--markdown', { group: 'Summary Options:', desc: 'Print the summary as Markdown' })
      .boolean('--html', { group: 'Summary Options:', desc: 'Print the summary as one HTML page (print it to PDF to share it)' })
  },
  run: (argv, context) => handle(argv, context, deps()),
  handle,
  doCves,
  summaryArgError,
  stderrProgress,
  renderBranches,
  renderFindings,
  branchRows,
  listArg
}
