'use strict'

const { createTransport, USER_AGENT } = require('./transport')
const { jwtExpMs } = require('./jwt')
const { refreshSession } = require('./refresh')

const DEFAULT_BASE_URL = 'https://platform.api.blitzy.com/v1'
// Refresh the 1h platform token a minute before it actually expires.
const EXP_SKEW_MS = 60 * 1000

class BlitzyApiError extends Error {
  // `kind` tags the error for typed exit codes ('auth' | 'not_found' | 'network');
  // when omitted, src/errors.js classifies by HTTP status instead.
  constructor (message, { status, code, body, kind } = {}) {
    super(message)
    this.name = 'BlitzyApiError'
    this.status = status
    this.code = code
    this.body = body
    if (kind) this.kind = kind
  }
}

// Bounded-concurrency map: runs `fn` over `items`, at most `limit` in flight,
// preserving input order in the result array.
async function mapLimit (items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  async function worker () {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i], i)
    }
  }
  const size = Math.max(1, Math.min(limit, items.length))
  await Promise.all(Array.from({ length: size }, worker))
  return results
}

// True for an error that can go away when the same request is sent again: a
// network failure (not a Cloudflare block, which has a status), HTTP 429, or 5xx.
function isTransient (err) {
  const status = err && err.status
  if (status == null) return !!(err && err.kind === 'network')
  return status === 429 || status >= 500
}

// Runs `fn` and, after a transient error, runs it again once for each delay in
// `delaysMs`. Any other error, or the last transient one, goes to the caller.
async function withRetry (fn, delaysMs = [1000, 2000]) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      if (attempt >= delaysMs.length || !isTransient(err)) throw err
      await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]))
    }
  }
}

class BlitzyApi {
  constructor ({ client, store, baseUrl, env } = {}) {
    this.env = env || process.env
    this.client = client || createTransport()
    this.store = store
    this.baseUrl = baseUrl || this.env.BLITZY_API_URL || DEFAULT_BASE_URL
  }

  async request (method, path, { token, body, query } = {}) {
    const url = new URL(this.baseUrl + path)
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v))
      }
    }
    const headers = { accept: 'application/json', 'x-blitzy-client': USER_AGENT }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (token) headers.authorization = `Bearer ${token}`

    let res
    try {
      res = await this.client.fetch(url.toString(), {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
      })
    } catch (err) {
      throw new BlitzyApiError(`Network error: ${err.message}`, { kind: 'network' })
    }

    if (res.status === 403 && res.headers && res.headers.get && res.headers.get('cf-mitigated')) {
      throw new BlitzyApiError(
        'Blocked by Cloudflare bot protection. The default transport (impit) should pass; ' +
        'if you set BLITZY_TRANSPORT=fetch, unset it.',
        { status: 403, kind: 'network' }
      )
    }

    const text = await res.text()
    let json = null
    if (text) {
      try { json = JSON.parse(text) } catch { json = null }
    }

    if (res.status >= 400) {
      const message = (json && (json.message || json.error || json.detail)) || `HTTP ${res.status}`
      // Gateway errors carry { code, message }; platform errors carry { error, errorCode };
      // CSRF errors carry { detail }.
      throw new BlitzyApiError(message, { status: res.status, code: json && (json.errorCode || json.code), body: json })
    }
    return json
  }

  // --- unauthenticated auth endpoints ---

  // Blitzy removed password sign-in (/auth/identify and /auth/login) in 2026-11.
  // Sign-in is now an email code, the same flow the web app uses.

  // POST /v1/auth/magic-link { email }
  //   -> 202 { message, request_id, resend_available_at }
  // Blitzy sends an email that contains a 6-digit code.
  requestCode (email) {
    return this.request('POST', '/auth/magic-link', { body: { email } })
  }

  // POST /v1/auth/magic-link/verify-code { email, code }
  //   -> { refresh_token, user_id, workos_access_token, next_step: 'signed_in', ... }
  // A rejected code gives { error, errorCode, attempts_left }.
  verifyCode (email, code) {
    return this.request('POST', '/auth/magic-link/verify-code', { body: { email, code } })
  }

  // POST /v1/auth  (Authorization: Bearer <workos_access_token>)
  //   -> { access_token }   the 1h platform JWT used by every other call
  exchange (workosToken) {
    return this.request('POST', '/auth', { token: workosToken })
  }

  // --- token management ---

  // Returns a valid platform JWT, exchanging/refreshing as needed. Precedence:
  //   1. BLITZY_TOKEN env var (treated as a workos_access_token) -> always exchanged
  //   2. cached, unexpired platform token from the store
  //   3. stored workos_access_token -> exchanged and cached
  //      (refreshing the WorkOS session first when it's expired and a refresh
  //       token is available -- see src/refresh.js)
  async platformToken () {
    const envToken = this.env.BLITZY_TOKEN
    if (envToken) {
      try {
        const { access_token: accessToken } = await this.exchange(envToken)
        return accessToken
      } catch (err) {
        if (err.status === 401) {
          throw new BlitzyApiError('BLITZY_TOKEN is invalid or expired.', { status: 401, kind: 'auth' })
        }
        throw err
      }
    }
    if (!this.store) throw new BlitzyApiError('Not logged in. Run `blitzy login` first.', { kind: 'auth' })

    const cached = this.store.get('platformToken')
    const exp = this.store.get('platformTokenExp')
    if (cached && exp && Date.now() < exp - EXP_SKEW_MS) return cached

    let workos = this.store.get('workosToken')
    if (!workos) throw new BlitzyApiError('Not logged in. Run `blitzy login` first.', { kind: 'auth' })

    // If the WorkOS token is visibly expired, try a refresh before wasting an
    // exchange round trip on a guaranteed 401. A refresh response may carry a
    // fresh platform token directly (skipping the exchange) and/or a fresh
    // WorkOS token; refreshSession persists both.
    const workosExp = jwtExpMs(workos)
    if (workosExp && Date.now() >= workosExp) {
      const refreshed = await this._refresh()
      if (refreshed && refreshed.platformToken) return refreshed.platformToken
      if (refreshed && refreshed.workosToken) workos = refreshed.workosToken
    }

    try {
      const { access_token: accessToken } = await this.exchange(workos)
      this.store.setPlatformToken(accessToken, jwtExpMs(accessToken))
      return accessToken
    } catch (err) {
      // Exchange rejected the WorkOS token (e.g. revoked before its exp, or the
      // pre-check above was skipped because exp was absent): one refresh retry.
      if (err.status === 401) {
        const refreshed = await this._refresh()
        if (refreshed) {
          if (refreshed.platformToken) return refreshed.platformToken
          const { access_token: accessToken } = await this.exchange(refreshed.workosToken)
          this.store.setPlatformToken(accessToken, jwtExpMs(accessToken))
          return accessToken
        }
        throw new BlitzyApiError('Session expired. Run `blitzy login` again.', { status: 401, kind: 'auth' })
      }
      throw err
    }
  }

  _refresh () {
    return refreshSession({ client: this.client, store: this.store, env: this.env, baseUrl: this.baseUrl })
  }

  async authed (method, path, opts = {}) {
    const token = await this.platformToken()
    return this.request(method, path, Object.assign({}, opts, { token }))
  }

  // --- resources ---

  profile () {
    return this.authed('GET', '/user/profile')
  }

  usage () {
    return this.authed('GET', '/subscriptions/usage')
  }

  // Reusable rules. List -> { rules: [{ id, name, scope }], totalCount };
  // detail -> { id, name, content, scope?, projects: [...], created_at, updated_at, ... }.
  listRules () {
    return this.authed('GET', '/rules')
  }

  getRule (id) {
    return this.authed('GET', `/rules/${id}`)
  }

  // Environments. List -> { environments: [{ id, name, revision }] };
  // detail -> { id, name, revision, target_os, instructions, variables, secrets, projects, ... }.
  listEnvironments () {
    return this.authed('GET', '/environments')
  }

  getEnvironment (id) {
    return this.authed('GET', `/environments/${id}`)
  }

  // Teams the current user belongs to -> { teams: [{ id, companyId, name,
  // isDefault, ownerId, memberCount, createdAt, updatedAt, members: [] }],
  // totalCount }. Unpaginated. Since 2026-11 `members` is always empty here;
  // the member list comes from getTeam().
  listTeams () {
    return this.authed('GET', '/user/team')
  }

  // One team with its members -> { id, name, isDefault, ownerId, memberCount, ...,
  // members: [{ userId, email, firstName, lastName, role, joinedAt, ... }] }.
  // An unknown or inaccessible uuid gives 403, not 404.
  getTeam (id) {
    return this.authed('GET', `/teams/${id}`)
  }

  // The current user's role in each team -> [{ role, teamId }] (bare array).
  listTeamRoles () {
    return this.authed('GET', '/user/team/roles')
  }

  // teamIds is a comma-delimited string of team uuids and/or the synthetic
  // scopes PERSONAL and ORGANIZATION; omitted entirely when not filtering.
  listProjects ({ page = 1, limit = 20, isArchived = false, sort = '-updatedAt', teamIds } = {}) {
    return this.authed('GET', '/projects', { query: { page, limit, isArchived, sort, teamIds } })
  }

  getProject (id) {
    return this.authed('GET', `/projects/${id}`)
  }

  // Repos linked to a project (SOURCE and TARGET), each with a `svcType` that
  // names the source-control provider. The path says `github` for every
  // provider. Note the singular `/project/` path, unlike the plural
  // `/projects/:id` detail endpoint.
  projectRepos (id) {
    return this.authed('GET', `/project/${id}/github/repos`)
  }

  // Per-run metering, which also carries each run's PR (number/link/status).
  projectRuns (id) {
    return this.authed('GET', `/project/${id}/runs/metering`)
  }

  // Environments attached to a project -> { environments: [{ id, name, position,
  // revision }] }. `position` is the priority; 1 is the highest.
  projectEnvironments (id) {
    return this.authed('GET', `/project/${id}/environments`)
  }

  // Rules attached to a project -> { rules: [{ id, name, scope }], totalCount }.
  // Note the plural `/projects/` path, unlike the environments call.
  projectRules (id) {
    return this.authed('GET', `/projects/${id}/rules`)
  }

  // The latest tech spec of a project -> { id, version, status, jobType,
  // pdfReportStatus, approvedAt, createdAt, updatedAt, ... }.
  techSpecLatest (id) {
    return this.authed('GET', `/project/${id}/tech-spec/latest`)
  }

  // Progress of a tech spec run (codebase ingestion) -> { status, phase,
  // progress_stage, files_processed, total_files, lines_processed,
  // error_message, retryable, ... }.
  ingestionProgress (id, techSpecId) {
    return this.authed('GET', `/project/${id}/tech-spec/${techSpecId}/ingestion-progress`)
  }

  // The code generation of a tech spec -> { id, status, reason, failure_reason,
  // project_run_id, ... }. 404 when the tech spec has no code generation.
  codeGen (id, techSpecId) {
    return this.authed('GET', `/project/${id}/tech-spec/${techSpecId}/code-gen`)
  }

  // Progress of a code generation -> { stages: { SCOPING_CHANGES,
  // MANAGING_DEPENDENCIES, CODE_GENERATION, QA }, execution_percent_complete,
  // estimated_time_remaining, project_run_type, error_message, retryable, ... }.
  codeGenProgress (id, codeGenId) {
    return this.authed('GET', `/project/${id}/code-gen/${codeGenId}/progress`)
  }

  // Progress of the current run, for a run that is not DONE. Returns
  // { stage: 'TECH_SPEC', ingestion } or { stage: 'CODEGEN', codeGen, codeGenProgress },
  // or null when the run is DONE or Blitzy gives no progress for it.
  async runProgress (id, project, techSpec) {
    const cs = (project && project.currentStatus) || {}
    if (!techSpec || !techSpec.id || !cs.status || cs.status === 'DONE') return null
    try {
      if (cs.stage === 'TECH_SPEC') {
        return { stage: 'TECH_SPEC', ingestion: await this.ingestionProgress(id, techSpec.id) }
      }
      if (cs.stage === 'CODEGEN') {
        const codeGen = await this.codeGen(id, techSpec.id)
        const codeGenProgress = codeGen && codeGen.id ? await this.codeGenProgress(id, codeGen.id) : null
        return { stage: 'CODEGEN', codeGen, codeGenProgress }
      }
    } catch { /* progress is enrichment only */ }
    return null
  }

  // Fetch a project's detail plus its repos, runs (for PR info), attached
  // environments and rules, latest tech spec, and run progress. Only the detail
  // call is required; a failure of an auxiliary call leaves that part null.
  async getProjectFull (id) {
    const [project, repos, runs, environments, rules, techSpec] = await Promise.all([
      this.getProject(id),
      this.projectRepos(id).catch(() => null),
      this.projectRuns(id).catch(() => null),
      this.projectEnvironments(id).catch(() => null),
      this.projectRules(id).catch(() => null),
      this.techSpecLatest(id).catch(() => null)
    ])
    const progress = await this.runProgress(id, project, techSpec)
    return { project, repos, runs, environments, rules, techSpec, progress }
  }

  // --- Proactive Insights (CVE findings) ---

  // Repositories and branches that have scans -> { repos: [{ repo_id, org_name,
  // repo_name, scm_type, blitzy_count, kev_count, pinned_count, branches: [{
  // branch_pattern_id, branch_name, commit_sha, finding_count, blitzy_count,
  // kev_count, is_pinned, is_scanning, last_scanned_at }] }], recent_branches }.
  listCveBranches () {
    return this.authed('GET', '/cve/branches')
  }

  // Findings for one branch -> { findings: [{ id, cve_id, title, summary,
  // severity, reachability, source, status, is_kev, packages, confirmed_by, ... }],
  // total_count, page, page_size, commit_sha, last_scanned_at }.
  // `severity` and `reachability` are comma-delimited and not case-sensitive.
  // `disposition` is open, dismissed, or resolved; with none, the server gives
  // the open findings (seen 2026-12-04). The server limits page_size to 100, rejects an unknown sort field with 400,
  // and answers 404 for an unknown branch.
  listCveFindings (branchPatternId, { disposition, severity, reachability, isKev, search, sort = 'severity desc', page = 1, pageSize = 25 } = {}) {
    return this.authed('GET', '/cve-findings', {
      query: { branch_pattern_id: branchPatternId, disposition, search, severity, reachability, is_kev: isKev, sort, page, page_size: pageSize }
    })
  }

  // Every finding of one branch -> { findings, total_count }. Each finding also
  // has `fix_type` and `remediation` ({ id, title } or null). The server gives a
  // maximum of 100 findings a page. Page 1 gives total_count; the other pages
  // run with at most `concurrency` requests at the same time. Each page is tried
  // again after a transient error. `onPage(done, pages)` reports progress.
  async listAllCveFindings (branchPatternId, { disposition = 'open', concurrency = 5, onPage, retryDelaysMs } = {}) {
    const getPage = (page) => withRetry(() => this.authed('GET', '/cve-findings', {
      query: { branch_pattern_id: branchPatternId, disposition, page, page_size: 100 }
    }), retryDelaysMs)
    const first = await getPage(1)
    const total = (first && first.total_count) || 0
    const pages = Math.max(1, Math.ceil(total / ((first && first.page_size) || 100)))
    let done = 1
    if (onPage) onPage(done, pages)
    const others = Array.from({ length: pages - 1 }, (_, i) => i + 2)
    const rest = await mapLimit(others, concurrency, async (page) => {
      const result = await getPage(page)
      done++
      if (onPage) onPage(done, pages)
      return result
    })
    const findings = [first, ...rest].flatMap((r) => (r && r.findings) || [])
    return { findings, total_count: total }
  }

  // Remediations of one branch -> { remediations: [{ id, kind: remediation |
  // finding, fix_type, severity, target, closes: { findings, cves, cwes, ghsas },
  // preview: [finding], ... }], total_count, total_finding_count, page, page_size,
  // scan }. total_count counts each single finding as one remediation, as the
  // web app does. An unknown branch gives HTTP 404.
  listCveRemediations (branchPatternId, { disposition = 'open', page = 1, pageSize = 25 } = {}) {
    return this.authed('GET', '/cve/remediations', {
      query: { branch_pattern_id: branchPatternId, disposition, page, page_size: pageSize }
    })
  }

  // One remediation -> { id, kind, fix_type, title, summary, root_cause, prompt,
  // severity, target, closes, repository, branch, disposition, history, ... }.
  getCveRemediation (id, { disposition = 'open' } = {}) {
    return this.authed('GET', `/cve/remediations/${id}`, { query: { disposition } })
  }

  // The platform requires an x-csrf-token header on every POST and PUT that
  // carries a platform token (since 2026-11). GET /auth/csrf-token -> { csrf_token }.
  // A CSRF token is valid only with the platform token it was issued for, and it
  // is reusable, so keep one per platform token for the life of the process.
  csrfToken (platformToken) {
    const cached = this._csrf
    if (cached && cached.platformToken === platformToken) return cached.token
    const token = this.request('GET', '/auth/csrf-token', { token: platformToken }).then((r) => r && r.csrf_token)
    const entry = { platformToken, token }
    this._csrf = entry
    token.catch(() => { if (this._csrf === entry) this._csrf = null })
    return token
  }

  // Download one generated document as raw bytes. Requesting a single document
  // returns the raw file (e.g. text/markdown or application/pdf); requesting
  // multiple returns a zip, so we always request exactly one and get a raw file.
  // Returns { status, contentType, buffer }. Throws BlitzyApiError on HTTP error
  // (callers treat that as "this document isn't available").
  async downloadDocument (id, documentType, fileExtension) {
    const token = await this.platformToken()
    const csrf = await this.csrfToken(token)
    const url = `${this.baseUrl}/projects/${id}/documents/download`
    const body = JSON.stringify({ document_types: [{ document_type: documentType, file_extension: fileExtension }] })
    let res
    try {
      res = await this.client.fetch(url, {
        method: 'POST',
        headers: {
          accept: '*/*',
          'content-type': 'application/json',
          'x-blitzy-client': USER_AGENT,
          'x-csrf-token': csrf,
          authorization: `Bearer ${token}`
        },
        body
      })
    } catch (err) {
      throw new BlitzyApiError(`Network error: ${err.message}`, { kind: 'network' })
    }
    if (res.status === 403 && res.headers && res.headers.get && res.headers.get('cf-mitigated')) {
      throw new BlitzyApiError('Blocked by Cloudflare bot protection.', { status: 403, kind: 'network' })
    }
    const buffer = Buffer.from(await res.arrayBuffer())
    if (res.status >= 400) {
      let message = `HTTP ${res.status}`
      try {
        const json = JSON.parse(buffer.toString('utf8'))
        message = json.message || json.error || json.detail || message
      } catch { /* non-JSON error body */ }
      throw new BlitzyApiError(message, { status: res.status })
    }
    return { status: res.status, contentType: (res.headers.get && res.headers.get('content-type')) || '', buffer }
  }

  // The list endpoint returns only { id, pinned } per project, so -- like the web
  // app -- we fan out a detail call per id (bounded concurrency) to get names/status.
  async listProjectsDetailed (opts, { concurrency = 8 } = {}) {
    const list = await this.listProjects(opts)
    const stubs = (list && list.projects) || []
    const details = await mapLimit(stubs, concurrency, async (stub) => {
      try {
        const full = await this.getProject(stub.id)
        // The list query is authoritative for `pinned`; keep it over the detail copy.
        return Object.assign({}, full, { pinned: stub.pinned })
      } catch (err) {
        return { id: stub.id, pinned: stub.pinned, _error: err.message }
      }
    })
    return Object.assign({}, list, { projects: details })
  }
}

module.exports = { BlitzyApi, BlitzyApiError, mapLimit, withRetry, DEFAULT_BASE_URL }
