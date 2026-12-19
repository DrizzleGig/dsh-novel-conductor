// lib/run-machine.js — the six-step runbook and its evidence rules.
//
// It owns only conductor state: run.json, step windows, capability matrix and
// committed artifact references. It never writes a sibling ledger.

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'

import {
  BUDGET,
  CAPABILITIES,
  DEFAULT_TASK_TYPE,
  TERMINAL_STATES,
} from './consts.js'
import {
  appendEvent,
  appendReceipt,
  reserveRun,
  createRunId,
  fail,
  findActiveRun,
  findLatestRun,
  listRuns,
  nowIso,
  readReceipts,
  readRun,
  stepTemplate,
  writeRun,
} from './run-store.js'
import { findReceipts, isSuccess, matchesRun, normalizeReceipt } from './receipt.js'
import { noteRun } from './session.js'
import { drainRaw, withReceiptLock } from './receipt-bus.js'
import { assertPathInside, canonicalPath } from './scope.js'
import { buildRunbook } from './runbook.js'
import { beatArtifact, beatCanon, beatStatus, probeBeat } from './adapters/beat.js'
import { fadeArtifact, fadeBrief, fadeStatus, probeFade } from './adapters/fade.js'
import { probeVoice, voiceBrief } from './adapters/voice.js'
import { fanficContract, probeFanfic } from './adapters/fanfic.js'

const CHAPTER_MAX = 9999
const BOOK_MAX = 80

export function assertBookName(value) {
  const name = String(value ?? '').trim()
  if (!name || name.length > BOOK_MAX || /[\\/:*?"<>|\u0000-\u001f]/.test(name)) {
    fail('bad-book', 'book 必须是 1–80 个字符的书名，不能包含路径分隔符')
  }
  return name
}

export function assertChapter(value) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1 || number > CHAPTER_MAX) {
    fail('bad-chapter', `chapter 必须是 1–${CHAPTER_MAX} 的整数`)
  }
  return number
}

export function assertCwdInside(cwd, target) {
  const base = resolve(cwd)
  const file = isAbsolute(target) ? resolve(target) : resolve(base, target)
  const rel = relative(base, file)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) fail('bad-path', '正文路径必须在工作区内')
  return file
}

function sha1(value) {
  return createHash('sha1').update(String(value), 'utf8').digest('hex')
}

function normalizeHash(value) {
  return typeof value === 'string' ? value.replace(/^sha(1|256):/i, '').trim().toLowerCase() : ''
}

function countChars(value) {
  return [...String(value)].length
}

function estimateTokens(chars) {
  return Math.max(1, Math.ceil(Number(chars) / 2))
}

function clip(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

export function summarizeCanon(canon, maxChars = BUDGET.beat) {
  if (!canon || typeof canon !== 'object') return { markdown: '', chars: 0 }
  const lines = []
  for (const entry of Array.isArray(canon.canon) ? canon.canon : []) {
    lines.push(`- ${entry.entity}/${entry.key}：${entry.value}`)
  }
  for (const entry of Array.isArray(canon.obligations) ? canon.obligations : []) {
    lines.push(`- 未兑现：${entry.text}${entry.dueChapter ? `（第 ${entry.dueChapter} 章）` : ''}`)
  }
  for (const entry of Array.isArray(canon.decisions) ? canon.decisions : []) {
    if (entry.choice) lines.push(`- 第 ${entry.chapter} 章「${entry.title}」：${entry.choice}`)
  }
  const markdown = clip(lines.join('\n'), maxChars)
  return { markdown, chars: countChars(markdown) }
}

export function planSteps(required) {
  const set = new Set(required)
  const steps = ['preflight', 'write']
  if (set.has('beat')) steps.push('segment')
  // verify 的检查项来自 required（beat_verify / voice_check / fic_check 的 pass），
  // 所以三者任一在 required 里都要有 verify 步骤。
  if (set.has('beat') || set.has('voice') || set.has('fanfic')) steps.push('verify')
  if (set.has('fade')) steps.push('digest')
  steps.push('close')
  return steps
}

export function defaultRequired(capabilityMatrix) {
  return capabilityMatrix?.beat?.installed ? ['beat'] : []
}

function normalizeRequired(value, matrix) {
  if (value === undefined || value === null) return defaultRequired(matrix)
  if (!Array.isArray(value)) fail('bad-capabilities', 'required_capabilities 必须是数组')
  const out = []
  for (const item of value) {
    if (!CAPABILITIES.includes(item)) fail('bad-capabilities', `未知能力：${String(item)}`)
    if (!out.includes(item)) out.push(item)
  }
  return out
}

export async function probeCapabilities(ctx, run) {
  // fanfic 是**分支能力**：只有同人/改编任务才该碰它。是否碰由调用方显式声明的
  // required_capabilities 决定——原创任务不写 fanfic，这里就连一次 getStatus 都不发，
  // 面板/run.json 里只留一个 reason:'not-required' 的占位，避免「原创也去读同人项目」。
  const wants = Array.isArray(run.requiredCapabilitiesInput) ? run.requiredCapabilitiesInput : []
  const wantFanfic = wants.includes('fanfic')
  const [beat, fade, voice, fanfic] = await Promise.all([
    probeBeat(ctx, { cwd: run.cwd, book: run.book, chapter: run.chapter }),
    probeFade(ctx, { cwd: run.cwd, book: run.book }),
    probeVoice(ctx, { cwd: run.cwd, book: run.book }),
    wantFanfic ? probeFanfic(ctx, { cwd: run.cwd, project: run.fanficProject }) : { skipped: true },
  ])
  const entry = (probe) => ({
    installed: probe.installed === true,
    on: null,
    observable: false,
    service: probe.identity?.service_version ?? null,
    version: probe.identity?.version ?? null,
    minVersion: probe.minVersion ?? null,
    compatible: probe.compatible ?? null,
    revision: probe.revision ?? null,
    ready: probe.ready === true,
    reason: probe.reason ?? null,
  })
  return {
    beat: entry(beat),
    fade: entry(fade),
    voice: entry(voice),
    fanfic: fanfic.skipped
      // 本次任务没要求 fanfic：不探测、不读项目，明确标「未要求」而不是「未安装」。
      ? { installed: false, on: null, observable: false, service: null, version: null, minVersion: null, compatible: null, revision: null, ready: false, reason: 'not-required', project: null, chapters: 0 }
      : { ...entry(fanfic), project: fanfic.project ?? null, chapters: fanfic.chapters ?? 0 },
  }
}

async function assembleContext(ctx, run) {
  const segments = {}
  const required = new Set(run.requiredCapabilities)

  if (run.capabilityMatrix?.beat?.installed) {
    const canon = await beatCanon(ctx, { cwd: run.cwd, book: run.book, chapter: run.chapter })
    const summary = summarizeCanon(canon, BUDGET.beat)
    segments.beat = {
      available: Boolean(summary.chars),
      markdown: summary.markdown,
      chars: summary.chars,
      tokens: estimateTokens(summary.chars),
      revision: run.capabilityMatrix.beat.revision,
      reason: summary.chars ? null : 'empty-canon',
    }
  }

  if (required.has('fade') && run.capabilityMatrix?.fade?.ready) {
    const brief = await fadeBrief(ctx, { cwd: run.cwd, book: run.book, chapter: run.chapter, budget: BUDGET.fade })
    if (brief.available) {
      const markdown = clip(brief.markdown ?? '', BUDGET.fade)
      segments.fade = {
        available: true,
        markdown,
        chars: countChars(markdown),
        tokens: brief.tokens ?? estimateTokens(countChars(markdown)),
        revision: brief.revision ?? run.capabilityMatrix.fade.revision,
        reason: null,
      }
    } else {
      segments.fade = { available: false, markdown: '', chars: 0, tokens: 0, revision: null, reason: brief.reason }
    }
  }

  if (required.has('voice') && run.capabilityMatrix?.voice?.ready) {
    const brief = await voiceBrief(ctx, { cwd: run.cwd, book: run.book, chapter: run.chapter, budget: BUDGET.voice })
    if (brief.available) {
      const markdown = clip(brief.markdown ?? '', BUDGET.voice)
      segments.voice = {
        available: true,
        markdown,
        chars: countChars(markdown),
        tokens: brief.tokens ?? estimateTokens(countChars(markdown)),
        revision: brief.revision ?? run.capabilityMatrix.voice.revision,
        reason: null,
      }
    } else {
      segments.voice = { available: false, markdown: '', chars: 0, tokens: 0, revision: null, reason: brief.reason }
    }
  }

  // 世界契约段（分支能力，只读）：同人/改编任务才需要；缺 fanfic 不阻塞其它步骤。
  if (required.has('fanfic') && run.capabilityMatrix?.fanfic?.ready) {
    const contract = await fanficContract(ctx, {
      cwd: run.cwd,
      project: run.fanficProject ?? run.capabilityMatrix.fanfic.project ?? undefined,
      chapter: `ch${String(run.chapter).padStart(3, '0')}`,
    })
    if (contract.available) {
      const markdown = clip(contract.markdown ?? '', BUDGET.fanfic)
      segments.fanfic = {
        available: true,
        markdown,
        chars: countChars(markdown),
        tokens: estimateTokens(countChars(markdown)),
        revision: contract.revision ?? run.capabilityMatrix.fanfic.revision,
        hash: contract.hash ?? null,
        sections: contract.sectionOrder ?? [],
        reason: null,
      }
    } else {
      segments.fanfic = { available: false, markdown: '', chars: 0, tokens: 0, revision: null, reason: contract.reason }
    }
  }

  const total = Object.values(segments).reduce((sum, segment) => sum + (segment.chars ?? 0), 0)
  return { segments, chars: total }
}

function stepStateFor(stepId) {
  return {
    write: 'writing',
    segment: 'segmenting',
    verify: 'verifying',
    digest: 'digesting',
    close: 'closing',
  }[stepId] ?? 'writing'
}

function markRunning(step, receiptSeq) {
  step.state = 'running'
  step.startedAt = nowIso()
  step.endedAt = null
  step.windowStart = Number(receiptSeq ?? 0)
  step.verified = null
  step.receipt = null
  step.note = null
  step.source = null
  return step
}

function nextStepOf(run, currentId) {
  const index = run.steps.findIndex((step) => step.id === currentId)
  return index >= 0 ? run.steps[index + 1] ?? null : null
}

function advance(run) {
  run.lastError = null
  const current = run.steps.find((step) => step.id === run.currentStep)
  if (current) {
    if (current.verified) current.note = null
    current.state = 'done'
    current.endedAt = nowIso()
  }
  const next = nextStepOf(run, run.currentStep)
  if (!next) {
    run.state = 'completed'
    return
  }
  markRunning(next, run.receiptSeq)
  run.currentStep = next.id
  run.state = stepStateFor(next.id)
}

function upsertCommitted(run, item) {
  // A chapter run has one current artifact per producing step.
  run.committedArtifacts = run.committedArtifacts.filter(existing => existing.kind !== item.kind)
  run.committedArtifacts.push(item)
}

function rewindTo(run, target) {
  const invalid = new Set()
  for (const step of run.steps.slice(run.steps.indexOf(target))) {
    invalid.add({ write: 'chapter', segment: 'beat', digest: 'fade' }[step.id])
    Object.assign(step, stepTemplate(step.id, step.required), { verified: null, source: null })
  }
  run.committedArtifacts = run.committedArtifacts.filter(item => !invalid.has(item.kind))
  run.generation = (run.generation ?? 0) + 1
  markRunning(target, run.receiptSeq)
  run.currentStep = target.id
  run.state = stepStateFor(target.id)
}

function markFailed(run, step, code, message, extra = {}) {
  step.state = 'failed'
  step.endedAt = nowIso()
  step.note = message
  run.lastError = { code, message, at: nowIso(), ...extra }
}

function pendingFromBeat(status, confirming = false) {
  // Older status responses may only expose the segment. A pending decision,
  // however, needs an explicit decision state before we can release it.
  const hasDecisions = Array.isArray(status?.pending) || Number.isInteger(status?.openDecisions)
  if (!status || (!hasDecisions && (confirming || status.lastSegment === undefined))) {
    return { reason: 'beat-unavailable', stepId: 'write', at: nowIso() }
  }
  const decisions = Array.isArray(status?.pending) ? status.pending : []
  const open = Number(status?.openDecisions ?? 0)
  const pendingConfirm = Number(status?.stateDetail?.pendingConfirm ?? 0)
  const pendingCustom = Number(status.stateDetail?.pendingCustom ?? 0)
  const forks = status.openForks ?? status.stateDetail?.openForks ?? 0
  const openForks = Array.isArray(forks) ? forks.length : Number(forks)
  if (!decisions.length && open === 0 && openForks === 0 && pendingConfirm === 0 && pendingCustom === 0 &&
      status.chapterState !== 'pending_confirm') return null
  return {
    reason: 'beat-pending',
    stepId: 'write',
    chapterState: status?.chapterState ?? null,
    decisions: decisions.map((item) => ({ id: item.id, title: item.title, status: item.status })),
    at: nowIso(),
  }
}

function fingerprintOf({ stepId, status, artifact, note }) {
  return createHash('sha1').update(JSON.stringify({ stepId, status, artifact, note })).digest('hex')
}

export function createRunObject({ runId, agentId, cwd, bookId = null, book, chapter, taskType }) {
  const now = nowIso()
  return {
    schemaVersion: 1,
    runId,
    agentId,
    cwd,
    bookId,
    book,
    chapter,
    taskType,
    requiredCapabilities: [],
    capabilityMatrix: {},
    revisionsAtStart: {},
    state: 'preflighting',
    currentStep: 'preflight',
    steps: [],
    pendingAuthor: null,
    committedArtifacts: [],
    budget: { chars: 0, usedChars: 0, segments: {} },
    receiptSeq: 0,
    generation: 0,
    idempotency: {},
    lastError: null,
    createdAt: now,
    updatedAt: now,
  }
}

export async function preflightRun(ctx, run) {
  run.capabilityMatrix = await probeCapabilities(ctx, run)
  run.requiredCapabilities = normalizeRequired(run.requiredCapabilitiesInput, run.capabilityMatrix)
  run.runbook = buildRunbook(run.capabilityMatrix, { taskType: run.taskType, requiredCapabilities: run.requiredCapabilities })
  run.revisionsAtStart = Object.fromEntries(
    CAPABILITIES.map((name) => [name, run.capabilityMatrix[name]?.revision ?? null]),
  )

  const missing = run.requiredCapabilities.filter((name) => {
    const entry = run.capabilityMatrix[name]
    return !entry?.installed || !entry?.ready
  })

  run.steps = planSteps(run.requiredCapabilities).map((id) => stepTemplate(id, true))
  const preflight = run.steps.find((step) => step.id === 'preflight')
  preflight.state = 'done'
  preflight.startedAt = run.createdAt
  preflight.endedAt = nowIso()
  preflight.note = '能力矩阵与上下文已装配'

  if (missing.length > 0) {
    run.state = 'blocked'
    run.currentStep = 'preflight'
    run.blockedReason = {
      code: 'capability-missing',
      missing,
      matrix: run.capabilityMatrix,
      at: nowIso(),
    }
    return { blocked: true, missing, context: null }
  }

  const context = await assembleContext(ctx, run)
  run.budget = {
    chars: context.chars,
    usedChars: 0,
    segments: Object.fromEntries(
      Object.entries(context.segments).map(([name, segment]) => [name, {
        chars: segment.chars, tokens: segment.tokens, revision: segment.revision, available: segment.available,
      }]),
    ),
  }

  const write = run.steps.find((step) => step.id === 'write')
  markRunning(write, run.receiptSeq)
  run.currentStep = 'write'
  run.pendingAuthor = run.requiredCapabilities.includes('beat') && run.capabilityMatrix.beat.installed
    ? pendingFromBeat(await beatStatus(ctx, { cwd: run.cwd, book: run.book, chapter: run.chapter }))
    : null
  run.state = run.pendingAuthor ? 'awaiting_author' : 'writing'
  return { blocked: false, missing: [], context }
}

function alreadyActive(run) {
  noteRun(run)
  return { ok: false, code: 'run-active', message: '已有进行中的 run：' + run.runId, run: runSheet(run) }
}

async function commitRun(cwd, run, receipts) {
  await writeRun(cwd, run, receipts)
  noteRun(run)
}

export async function startRun(ctx, { cwd, agentId, bookId = null, book, chapter, taskType = DEFAULT_TASK_TYPE, requiredCapabilities, fanficProject, runId } = {}) {
  if (taskType !== DEFAULT_TASK_TYPE) fail('bad-task-type', '0.1 只支持 chapter_write')
  const id = runId ? String(runId) : createRunId()
  const run = createRunObject({
    runId: id,
    agentId,
    cwd,
    bookId,
    book: assertBookName(book),
    chapter: assertChapter(chapter),
    taskType,
  })
  run.requiredCapabilitiesInput = requiredCapabilities
  // 同人项目目录名（.dsh-novel-fanfic/<项目>）：只在 required 里有 fanfic 时才用得上。
  if (fanficProject) run.fanficProject = String(fanficProject)
  const result = await preflightRun(ctx, run)
  const concurrent = await reserveRun(cwd, run)
  if (concurrent) return alreadyActive(concurrent)
  noteRun(run)
  await appendEvent(cwd, id, { kind: 'preflight', state: run.state, step: run.currentStep, blocked: result.blocked }, bookId)
  return {
    ok: true,
    run: runSheet(run),
    context: result.context ? {
      segments: result.context.segments,
      markdown: Object.values(result.context.segments)
        .filter((segment) => segment.available && segment.markdown)
        .map((segment) => segment.markdown)
        .join('\n\n'),
    } : null,
    blocked: result.blocked,
    missing: result.missing,
  }
}

export function runSheet(run) {
  const current = run.steps.find((step) => step.id === run.currentStep) ?? null
  return {
    runId: run.runId,
    bookId: run.bookId ?? null,
    book: run.book,
    chapter: run.chapter,
    taskType: run.taskType,
    state: run.state,
    currentStep: run.currentStep,
    pendingAuthor: run.pendingAuthor,
    blockedReason: run.blockedReason ?? null,
    steps: run.steps.map((step) => ({
      id: step.id,
      state: step.state,
      required: step.required,
      verified: step.verified ?? null,
      note: step.note ?? null,
    })),
    current: current ? current.id : null,
    next: nextStepOf(run, run.currentStep)?.id ?? null,
    capabilityMatrix: run.capabilityMatrix,
    revisionsAtStart: run.revisionsAtStart,
    budget: run.budget,
    committedArtifacts: run.committedArtifacts,
    runbook: run.runbook ?? null,
    lastError: run.lastError ?? null,
  }
}

export function statusView(run, view = 'sheet') {
  if (view === 'steps') return { runId: run.runId, currentStep: run.currentStep, state: run.state, steps: run.steps }
  if (view === 'budget') return { runId: run.runId, budget: run.budget, revisionsAtStart: run.revisionsAtStart }
  if (view === 'capabilities') return { runId: run.runId, capabilityMatrix: run.capabilityMatrix, revisionsAtStart: run.revisionsAtStart }
  if (view === 'runbook') return { runId: run.runId, runbook: run.runbook ?? null }
  return runSheet(run)
}

async function completeWrite(ctx, run, step, payload) {
  if (run.requiredCapabilities.includes('beat')) {
    const status = await beatStatus(ctx, { cwd: run.cwd, book: run.book, chapter: run.chapter })
    const pending = pendingFromBeat(status)
    if (pending) {
      run.state = 'awaiting_author'
      run.pendingAuthor = pending
      return { ok: false, code: pending.reason, waiting: true, step: step.id }
    }
  }
  const artifact = payload.artifact ?? {}
  const rawPath = artifact.path
  if (typeof rawPath !== 'string' || !rawPath.trim()) fail('no-path', 'write 步骤必须给 artifact.path')
  const file = assertCwdInside(run.cwd, rawPath)
  let text
  try {
    await assertPathInside(run.cwd, file)
    text = await readFile(file, 'utf8')
  } catch (error) {
    fail('write-missing', `正文文件读不到：${relative(run.cwd, file)}`, { cause: error?.message })
  }
  const chars = countChars(text)
  if (Number.isFinite(artifact.chars) && Math.abs(artifact.chars - chars) > Math.max(20, Math.ceil(chars * 0.05))) {
    fail('write-size', `字数不符：声明 ${artifact.chars}，实际 ${chars}`)
  }
  const digest = sha1(text)
  if (typeof artifact.sha1 === 'string' && artifact.sha1.replace(/^sha1:/i, '').toLowerCase() !== digest) {
    fail('write-hash', '正文 sha1 与声明不符')
  }
  const receipt = {
    path: relative(run.cwd, file).replace(/\\/g, '/'), chars, sha1: 'sha1:' + digest,
    sha256: 'sha256:' + createHash('sha256').update(text).digest('hex'),
  }
  step.receipt = receipt
  step.source = { kind: 'file' }
  step.verified = true
  upsertCommitted(run, { ...receipt, kind: 'chapter' })
  return { ok: true, step: step.id, receipt }
}

// Beat stores UTF-16 offsets into an LF-normalized file. The full chapter
// and the verifier, in contrast, refer to the unmodified UTF-8 draft.
function matchesSegment(run, artifact, id, text) {
  const s = artifact?.segment
  const draft = run.committedArtifacts.find(item => item.kind === 'chapter')
  if (!draft || !artifact?.found || artifact.kind !== 'segment' || !s ||
      s.id !== id || s.chapter !== run.chapter || s.status !== 'committed' ||
      typeof s.file !== 'string' ||
      canonicalPath(resolve(run.cwd, s.file)) !== canonicalPath(resolve(run.cwd, draft.path))) return false
  const { offsetStart: start, offsetEnd: end } = s
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || end <= start || end > text.length) return false
  const hash = createHash('sha256').update(text.slice(start, end)).digest('hex')
  return normalizeHash(artifact.hash) === hash && normalizeHash(s.hash) === hash
}

async function beatDraft(run) {
  const draft = run.committedArtifacts.find(item => item.kind === 'chapter')
  const file = assertCwdInside(run.cwd, draft.path)
  await assertPathInside(run.cwd, file)
  const raw = await readFile(file, 'utf8')
  if ('sha1:' + sha1(raw) !== draft.sha1) fail('artifact-stale', '正文已变化，请重新提交 write')
  return raw.replace(/\r\n?/g, '\n')
}

function beatVerified(status, digest) {
  const meta = status?.chapterMeta
  if (status?.chapterState !== 'verified' || !meta?.verifiedAt || meta.status !== 'verified') return false
  if (meta.continuationCheckRequired || pendingFromBeat(status)) return false
  // Legacy decision ledgers may lack verifiedBodyHash. Always require an
  // independently input-bound host receipt as well.
  if (meta.verifiedBodyHash != null || meta.decisionScan?.status === 'no-candidate') {
    return normalizeHash(meta.verifiedBodyHash) === normalizeHash(digest)
  }
  return true
}

async function validateBeatSegments(ctx, run, status) {
  const committed = run.committedArtifacts.find(item => item.kind === 'beat')
  const scan = status.chapterMeta?.decisionScan
  const ids = new Set(scan?.status === 'no-candidate' && Array.isArray(scan.segmentIds) ? scan.segmentIds : [])
  if (committed) ids.add(committed.artifactId)
  const text = await beatDraft(run)
  for (const id of ids) {
    const artifact = await beatArtifact(ctx, { cwd: run.cwd, book: run.book, artifactId: id })
    if (!matchesSegment(run, artifact, id, text) ||
        (id === committed?.artifactId && artifact.hash !== committed.hash)) return false
  }
  return true
}

async function completeSegment(ctx, run, step, payload) {
  const stale = await checkChapter(run, step)
  if (stale) return stale
  const receipts = await readReceipts(run.cwd, run.runId, run.bookId ?? null)
  const receipt = findReceipts(receipts, step, ['beat_segment']).at(-1)
  if (receipt && !isSuccess(receipt)) fail('segment-failed', '最近一次 beat_segment 失败，请重新登记')
  if (!receipt) {
    step.state = 'done'
    step.endedAt = nowIso()
    step.source = { kind: 'claimed' }
    step.verified = false
    step.note = '本步骤窗口内没有 beat_segment 的成功收据；按 claimed 记录，close 会拒绝'
    return { ok: true, claimed: true, step: step.id }
  }

  const value = receipt.value ?? {}
  const ledgerId = value.segmentId ?? value.segment?.id ?? null
  const payloadId = payload.artifact?.artifactId ?? null
  if (ledgerId && payloadId && ledgerId !== payloadId) {
    markFailed(run, step, 'artifact-mismatch', `提交的 artifactId ${payloadId} 与收据 ${ledgerId} 不一致`)
    return { ok: false, code: 'artifact-mismatch', step: step.id }
  }
  const artifactId = ledgerId
  if (!artifactId) {
    step.state = 'done'
    step.endedAt = nowIso()
    step.source = { kind: 'claimed' }
    step.verified = false
    step.note = 'beat_segment 收据里没有 artifactId；按 claimed 记录'
    return { ok: true, claimed: true, step: step.id }
  }

  const artifact = await beatArtifact(ctx, { cwd: run.cwd, book: run.book, artifactId })
  if (artifact?.segment?.status === 'reverted') {
    markFailed(run, step, 'artifact-reverted', `beat 产物 ${artifactId} 已被回退，不能当作当前段落`)
    return { ok: false, code: 'artifact-reverted', step: step.id, artifact }
  }
  if (!artifact?.found) {
    markFailed(run, step, 'artifact-missing', `beat 回查不到产物 ${artifactId}`)
    return { ok: false, code: 'artifact-missing', step: step.id, artifact }
  }

  const receiptHash = normalizeHash(value.segment?.hash ?? value.hash)
  const payloadHash = normalizeHash(payload.artifact?.hash)
  if (receiptHash && payloadHash && receiptHash !== payloadHash) {
    markFailed(run, step, 'hash-mismatch', `提交的 hash 与收据不一致`)
    return { ok: false, code: 'hash-mismatch', step: step.id }
  }
  const artifactHash = normalizeHash(artifact.hash)
  if (receiptHash && artifactHash && receiptHash !== artifactHash) {
    markFailed(run, step, 'artifact-hash', `产物 hash 不符：收据 ${receiptHash}，账本 ${artifactHash}`)
    return { ok: false, code: 'artifact-hash', step: step.id, artifact }
  }

  if (!receiptHash || !matchesSegment(run, artifact, artifactId, await beatDraft(run))) {
    fail('segment-input-mismatch', 'Beat 段落的文件、章号、范围或摘要与本次正文不一致，请重新登记')
  }
  const record = {
    artifactId,
    kind: artifact.kind,
    revision: artifact.revision ?? null,
    revisionId: artifact.revisionId ?? null,
    hash: artifact.hash ?? value.segment?.hash ?? null,
  }
  step.state = 'done'
  step.endedAt = nowIso()
  step.source = { kind: 'receipt', tool: 'beat_segment', callId: receipt.id }
  step.receipt = record
  step.verified = true
  upsertCommitted(run, { ...record, kind: 'beat', artifactKind: record.kind })
  return { ok: true, step: step.id, receipt: record }
}

async function verifyBeat(ctx, run, receipts, step) {
  const receipt = findReceipts(receipts, step, ['beat_verify']).at(-1)
  if (!isSuccess(receipt)) return { name: 'beat', ok: false, code: 'missing-receipt', reason: '最近一次 beat_verify 缺少成功收据' }
  const value = receipt.value ?? {}
  if ((value.verified === true && value.pass !== false) || (value.pass === true && value.verified !== false)) {
    const draft = run.committedArtifacts.find(item => item.kind === 'chapter')
    if (!receipt.inputHash || receipt.inputHash !== draft?.sha256) {
      return { name: 'beat', ok: false, code: 'beat-input-mismatch', reason: '请对本次正文重新执行 beat_verify' }
    }
    const status = await beatStatus(ctx, run)
    if (!beatVerified(status, draft.sha256)) {
      return { name: 'beat', ok: false, code: 'beat-unverified', reason: '本章的 Beat 校验未生效或已失效' }
    }
    if (!await validateBeatSegments(ctx, run, status)) {
      return { name: 'beat', ok: false, code: 'segment-input-mismatch', reason: 'Beat 账本中存在与本次正文不一致的段落' }
    }
    return { name: 'beat', ok: true, receiptId: receipt.id, inputHash: receipt.inputHash }
  }
  return {
    name: 'beat',
    ok: false,
    code: 'verify-failed',
    reason: 'beat_verify 返回 verified:false',
    findings: Number.isInteger(value.failures) ? value.failures : null,
  }
}

function verifyVoice(run, receipts, step) {
  const receipt = findReceipts(receipts, step, ['voice_check']).at(-1)
  if (!isSuccess(receipt)) return { name: 'voice', ok: false, code: 'missing-receipt', reason: '没有 voice_check 的成功收据' }
  const value = receipt.value ?? {}
  if (value.status === 'failed') {
    return { name: 'voice', ok: false, code: 'tool-failed', reason: 'voice_check 执行失败', findings: Number.isInteger(value.findings) ? value.findings : null }
  }
  if (value.status === 'skipped') {
    return { name: 'voice', ok: false, code: 'skipped', reason: 'voice_check 被跳过，但 voice 是本 run 的必需能力' }
  }
  if (value.pass === false) {
    return {
      name: 'voice', ok: false, code: 'verify-failed',
      reason: 'voice_check 完成但存在 block', findings: Number.isInteger(value.findings) ? value.findings : null,
    }
  }
  if (value.pass !== true) {
    return { name: 'voice', ok: false, code: 'verify-failed', reason: 'voice_check 没有给出 pass:true' }
  }
  const chapter = run.committedArtifacts.find(item => item.kind === 'chapter')
  if (!receipt.inputHash || receipt.inputHash !== chapter?.sha1) {
    return { name: 'voice', ok: false, code: 'voice-input-mismatch',
      reason: '无法确认 voice_check 检查了本次正文，请用相同的 text 或正文绝对路径重新 lint' }
  }
  return { name: 'voice', ok: true, receiptId: receipt.id, inputHash: receipt.inputHash }
}

function verifyFanfic(run, receipts, step) {
  const receipt = findReceipts(receipts, step, ['fic_check']).at(-1)
  if (!isSuccess(receipt)) return { name: 'fanfic', ok: false, code: 'missing-receipt', reason: '最近一次 fic_check 缺少成功收据' }
  const value = receipt.value ?? {}
  if (value.status === 'failed') {
    return { name: 'fanfic', ok: false, code: 'tool-failed', reason: 'fic_check 执行失败' }
  }
  if (value.status === 'skipped') {
    return { name: 'fanfic', ok: false, code: 'skipped', reason: 'fic_check 被跳过，但 fanfic 是本 run 的必需能力' }
  }
  // 夹具数据不算真书验收：v0.1 的 fic_check 默认 source:'fixture'，
  // 不校验来源的话，夹具的 pass:true 会被当成真章通过。
  if (value.source !== 'canon') {
    return {
      name: 'fanfic',
      ok: false,
      code: 'fixture-source',
      reason: 'fic_check 不是跑在 canon 上（source!="canon"），夹具结果不能当验收',
    }
  }
  if (!Number.isInteger(value.revision)) {
    return { name: 'fanfic', ok: false, code: 'missing-revision', reason: 'fic_check 没有整数 revision，无法判断检查的是哪一版' }
  }
  // 与 voice 同一口径：执行成功（status:completed）≠ 检查通过（pass:true）。
  // fanfic 的 waiver 已在服务端应用，所以 pass 已经是「作者放过后」的结论。
  if (value.pass !== true) {
    return {
      name: 'fanfic',
      ok: false,
      code: 'verify-failed',
      reason: 'fic_check 完成但没有 pass:true（还有未处理的 blocker）',
      findings: Number.isInteger(value.summary?.blockers) ? value.summary.blockers : null,
    }
  }
  const draft = run.committedArtifacts.find(item => item.kind === 'chapter')
  if (!receipt.inputHash || receipt.inputHash !== draft?.sha256) {
    return { name: 'fanfic', ok: false, code: 'fanfic-input-mismatch', reason: '请对本次正文重新执行 fic_check' }
  }
  return { name: 'fanfic', ok: true, receiptId: receipt.id, inputHash: receipt.inputHash, revision: value.revision, waived: value.summary?.waived ?? 0 }
}

async function completeVerify(ctx, run, step) {
  const stale = await checkChapter(run, step)
  if (stale) return stale
  const receipts = await readReceipts(run.cwd, run.runId, run.bookId ?? null)
  const checks = []
  if (run.requiredCapabilities.includes('beat')) checks.push(await verifyBeat(ctx, run, receipts, step))
  if (run.requiredCapabilities.includes('voice')) checks.push(verifyVoice(run, receipts, step))
  if (run.requiredCapabilities.includes('fanfic')) checks.push(verifyFanfic(run, receipts, step))
  const failed = checks.filter((check) => !check.ok)
  if (failed.length > 0) {
    markFailed(run, step, failed[0].code, failed[0].reason, { checks })
    if (failed[0].code === 'segment-input-mismatch') rewindTo(run, run.steps.find(item => item.id === 'segment'))
    return { ok: false, code: failed[0].code, step: step.id, checks }
  }
  step.state = 'done'
  step.endedAt = nowIso()
  step.source = { kind: 'checks', checks }
  step.receipt = { checks }
  step.verified = true
  return { ok: true, step: step.id, checks }
}

// Check the registered draft before judging downstream evidence. An edit
// must reopen write, otherwise a new digest can never match the old hash.
async function checkChapter(run, step) {
  const items = run.committedArtifacts.filter(item => item.kind === 'chapter')
  const item = items[0]
  if (items.length === 1 && item.path && item.sha1) {
    try {
      const file = assertCwdInside(run.cwd, item.path)
      await assertPathInside(run.cwd, file)
      const text = await readFile(file, 'utf8')
      if ('sha1:' + sha1(text) === item.sha1) {
        // Runs created before content-bound digest verification only have sha1.
        item.sha256 ??= 'sha256:' + createHash('sha256').update(text).digest('hex')
        return null
      }
    } catch {
      // A missing or moved draft also requires a new write receipt.
    }
  }
  markFailed(run, step, 'artifact-stale', '正文已变化或无法确认，请重新提交 write')
  rewindTo(run, run.steps.find(entry => entry.id === 'write'))
  return { ok: false, code: 'artifact-stale', step: step.id, path: item?.path }
}

async function checkDigest(ctx, run, { artifactId, revision, hash }) {
  const { cwd, book, chapter } = run
  const status = await fadeStatus(ctx, { cwd, book })
  if (!Number.isSafeInteger(status?.revision)) fail('fade-status', 'fade 回读不到有效记忆版本')
  if (status.revision < revision) fail('revision-behind', 'fade 账本版本落后于收据')
  const lookup = await fadeArtifact(ctx, { cwd, book, artifactId, verify: true })
  if (!lookup?.found) fail('artifact-missing', 'fade 回查不到本次产物')
  const artifact = lookup.artifact ?? lookup
  if (artifact.exists === false || artifact.integrity === 'stale') {
    fail('digest-stale', 'fade 产物已被替换或原文发生变化')
  }
  if (artifact.integrity !== 'verified') fail('digest-unverified', 'fade 未能校验原文，请检查原文贮存')
  const written = run.committedArtifacts.find(item => item.kind === 'chapter')
  if (!hash || hash !== written?.sha256 || artifact.hash !== hash ||
      (artifact.actualHash != null && artifact.actualHash !== hash) ||
      (artifact.id ?? artifact.artifactId) !== artifactId || artifact.revision !== revision ||
      (artifact.kind != null && artifact.kind !== 'digest') ||
      (artifact.chapter != null && artifact.chapter !== chapter) ||
      (artifact.book != null && artifact.book !== book)) {
    fail('digest-conflict', 'fade 产物、收据和本章正文不一致')
  }
}

async function completeDigest(ctx, run, step, payload) {
  const stale = await checkChapter(run, step)
  if (stale) return stale
  const receipts = await readReceipts(run.cwd, run.runId, run.bookId ?? null)
  const receipt = findReceipts(receipts, step, ['memo_digest']).at(-1)
  if (!isSuccess(receipt)) {
    markFailed(run, step, 'missing-receipt', '没有 memo_digest 的成功收据')
    return { ok: false, code: 'missing-receipt', step: step.id }
  }
  const value = receipt.value ?? {}
  const receiptBody = value.receipt
  if (!receiptBody || typeof receiptBody !== 'object' || !receiptBody.artifactId) {
    markFailed(run, step, 'digest-not-committed', 'memo_digest 只是预览：没有 receipt / artifactId，不能当成已写账本')
    return { ok: false, code: 'digest-not-committed', step: step.id }
  }
  const { artifactId, revision, hash } = receiptBody
  if (!Number.isSafeInteger(revision) || revision < 0) {
    fail('digest-no-revision', 'memo_digest 的 receipt 没有有效 revision')
  }
  const declared = payload.artifact ?? {}
  if (['artifactId', 'revision', 'hash'].some(key => declared[key] != null && declared[key] !== receiptBody[key])) {
    fail('digest-conflict', '提交的产物、版本或摘要与 memo_digest 收据冲突')
  }
  if ((receiptBody.kind != null && receiptBody.kind !== 'digest') ||
      (receiptBody.chapter != null && receiptBody.chapter !== run.chapter)) {
    fail('digest-conflict', 'memo_digest 收据与当前章节不一致')
  }
  const record = {
    artifactId, revision, hash,
    cards: Number.isInteger(value.cards) ? value.cards : null,
  }
  await checkDigest(ctx, run, record)
  step.state = 'done'
  step.endedAt = nowIso()
  step.source = { kind: 'receipt', tool: 'memo_digest', callId: receipt.id }
  step.receipt = record
  step.verified = true
  upsertCommitted(run, { ...record, kind: 'fade' })
  return { ok: true, step: step.id, receipt: record }
}

async function completeClose(ctx, run, step) {
  let currentBeat
  if (run.requiredCapabilities.includes('beat')) {
    const status = await beatStatus(ctx, { cwd: run.cwd, book: run.book, chapter: run.chapter })
    currentBeat = status
    if (!status) {
      markFailed(run, step, 'beat-unavailable', 'close 前回读不到 beat 状态，不能确认产物仍在账本里')
      return { ok: false, code: 'beat-unavailable', step: step.id }
    }
    const pending = pendingFromBeat(status)
    if (pending) {
      markFailed(run, step, pending.reason, '收尾前需确认 Beat 决策状态')
      rewindTo(run, run.steps.find(item => item.id === 'verify'))
      return { ok: false, code: pending.reason, step: step.id }
    }
    const committed = run.committedArtifacts.find((item) => item.kind === 'beat')
    const observable = status.lastSegment !== undefined
    const lastSegment = status.lastSegment?.id ?? null
    if (committed && observable && lastSegment !== committed.artifactId) {
      markFailed(
        run,
        step,
        'beat-reverted',
        `beat 账本的最后一段是 ${lastSegment ?? 'null'}，不是 run 里核验的 ${committed.artifactId}`,
      )
      const segment = run.steps.find((item) => item.id === 'segment')
      if (segment) rewindTo(run, segment)
      return { ok: false, code: 'beat-reverted', step: step.id }
    }
  }
  const unfinished = run.steps.filter((item) => item.id !== 'close' && item.state !== 'done')
  if (unfinished.length > 0) {
    markFailed(run, step, 'steps-unfinished', `还有未完成步骤：${unfinished.map((item) => item.id).join(', ')}`)
    rewindTo(run, unfinished[0])
    return { ok: false, code: 'steps-unfinished', step: step.id, unfinished: unfinished.map((item) => item.id) }
  }
  const unverified = run.steps.filter((item) => item.id !== 'close' && item.required && item.verified === false)
  if (unverified.length > 0) {
    markFailed(run, step, 'claimed-step', `有步骤只是 claimed，不是 verified：${unverified.map((item) => item.id).join(', ')}`)
    rewindTo(run, unverified[0])
    return { ok: false, code: 'claimed-step', step: step.id, claimed: unverified.map((item) => item.id) }
  }
  if (run.committedArtifacts.length === 0) {
    markFailed(run, step, 'no-artifacts', '没有可核验的产物，不能 close')
    return { ok: false, code: 'no-artifacts', step: step.id }
  }
  const stale = await checkChapter(run, step)
  if (stale) return stale
  const draft = run.committedArtifacts.find(item => item.kind === 'chapter')
  const verify = run.steps.find(item => item.id === 'verify')
  for (const name of ['beat', 'voice', 'fanfic']) {
    if (!run.requiredCapabilities.includes(name)) continue
    const check = verify.receipt?.checks?.find(item => item.name === name)
    if (!check?.ok || !check.inputHash || check.inputHash !== (name === 'voice' ? draft.sha1 : draft.sha256)) {
      const code = name + '-input-mismatch'
      markFailed(run, step, code, '旧收据没有绑定本章正文，请重新检查')
      rewindTo(run, verify)
      return { ok: false, code, step: step.id }
    }
  }
  if (currentBeat && !beatVerified(currentBeat, draft.sha256)) {
    markFailed(run, step, 'beat-unverified', 'Beat 校验已失效，请先处理新增岔路并重新验章')
    rewindTo(run, verify)
    return { ok: false, code: 'beat-unverified', step: step.id }
  }
  if (currentBeat && !await validateBeatSegments(ctx, run, currentBeat)) {
    markFailed(run, step, 'segment-input-mismatch', '段落与本次正文不一致，请重新登记')
    rewindTo(run, run.steps.find(item => item.id === 'segment'))
    return { ok: false, code: 'segment-input-mismatch', step: step.id }
  }
  if (run.requiredCapabilities.includes('fade')) {
    const digest = run.committedArtifacts.find(item => item.kind === 'fade')
    try {
      if (!digest) fail('digest-unverified', '缺少本章记忆产物')
      await checkDigest(ctx, run, digest)
    } catch (error) {
      if (error.name !== 'ConductorError') throw error
      markFailed(run, step, error.code, error.message)
      rewindTo(run, run.steps.find(item => item.id === 'digest'))
      return { ok: false, code: error.code, message: error.message, step: step.id }
    }
  }
  step.state = 'done'
  step.endedAt = nowIso()
  step.source = { kind: 'gate' }
  step.verified = true
  run.state = 'completed'
  return { ok: true, step: step.id, committedArtifacts: run.committedArtifacts }
}

/** Persist projected tools/result evidence captured by the host listener. */
export async function flushPending(ctx, cwd, runId, agentId, bookId = null) {
  return withReceiptLock(runId, async () => {
    const run = await readRun(cwd, runId, bookId)
    if (run.agentId !== agentId) return run
    const step = run.steps.find((item) => item.id === run.currentStep)
    if (!step || TERMINAL_STATES.has(run.state)) return run
    const queued = drainRaw(agentId, run)
    if (queued.length === 0) return run

    const existing = await readReceipts(cwd, runId, run.bookId ?? null)
    let seq = Math.max(Number(run.receiptSeq ?? 0), ...existing.map((item) => Number(item.seq ?? 0)))
    const added = []
    const ids = new Set(existing.map(item => item.id))
    for (const receipt of queued) {
      receipt.seq = seq + 1
      if (!matchesRun(run, step, receipt) || ids.has(receipt.id)) continue
      receipt.bookId ??= run.bookId ?? null
      ids.add(receipt.id)
      seq++
      added.push(receipt)
    }
    if (added.length) {
      run.receiptSeq = seq
      await commitRun(cwd, run, added)
    }
    return run
  })
}

export async function stepRun(ctx, { cwd, runId, bookId = null, agentId, stepId, status = 'done', artifact = null, note = null, idempotencyKey = null } = {}) {
  let run = await readRun(cwd, runId, bookId)
  if (run.agentId !== agentId) fail('wrong-agent', '这个 run 不属于当前会话')
  noteRun(run)
  if (TERMINAL_STATES.has(run.state)) fail('run-terminal', `run 已经结束：${run.state}`)
  run = await flushPending(ctx, cwd, runId, agentId, run.bookId ?? bookId)
  if (TERMINAL_STATES.has(run.state)) fail('run-terminal', '流程已结束')
  if (run.state === 'failed') fail('run-failed', '请先 cue_run resume，再重试失败的步骤')
  if (run.state === 'awaiting_author') {
    fail('awaiting-author', 'run 正在等待作者；先 cue_run({action:"resume"})，再提交步骤')
  }
  const fingerprint = fingerprintOf({ stepId, status, artifact, note })
  const cached = idempotencyKey ? run.idempotency?.[idempotencyKey] : null
  if (cached && cached.stepId === stepId && Number(cached.generation ?? 0) === Number(run.generation ?? 0)) {
    if (cached.fingerprint && cached.fingerprint !== fingerprint) {
      fail('idempotency-conflict', '同一个 idempotencyKey 被用在不同参数上')
    }
    return { ...cached.result, idempotent: true, run: runSheet(run) }
  }
  if (run.currentStep !== stepId) {
    fail('wrong-step', `当前步骤是 ${run.currentStep}，不能提交 ${stepId}`)
  }
  const step = run.steps.find((item) => item.id === stepId)
  if (!step) fail('bad-step', `未知步骤：${stepId}`)

  let result
  if (status === 'failed') {
    markFailed(run, step, 'author-or-model-failed', note ?? '步骤被标记为失败')
    run.state = 'failed'
    result = { ok: false, code: 'step-failed', step: stepId, note }
  } else if (status === 'needs_author') {
    step.state = 'needs_author'
    step.note = note ?? '等待作者'
    run.state = 'awaiting_author'
    run.pendingAuthor = { reason: 'step-needs-author', stepId, note, at: nowIso() }
    result = { ok: true, waiting: true, step: stepId, pendingAuthor: run.pendingAuthor }
  } else if (status === 'skipped') {
    if (!step.optional) fail('cannot-skip', `${stepId} 是必需步骤，不能 skipped`)
    step.state = 'skipped'
    step.endedAt = nowIso()
    step.note = note ?? null
    advance(run)
    result = { ok: true, skipped: true, step: stepId }
  } else if (status === 'done') {
    try {
      if (stepId === 'write') result = await completeWrite(ctx, run, step, { artifact })
      else if (stepId === 'segment') result = await completeSegment(ctx, run, step, { artifact })
      else if (stepId === 'verify') result = await completeVerify(ctx, run, step)
      else if (stepId === 'digest') result = await completeDigest(ctx, run, step, { artifact })
      else if (stepId === 'close') result = await completeClose(ctx, run, step)
      else fail('bad-step', `步骤 ${stepId} 不能由 cue_step 完成`)
    } catch (error) {
      if (error?.name !== 'ConductorError') throw error
      markFailed(run, step, error.code ?? 'step-error', error.message)
      result = { ok: false, code: error.code ?? 'step-error', message: error.message, step: stepId }
    }

    if (result.ok !== false) advance(run)
  } else {
    fail('bad-status', `未知 status：${status}`)
  }

  if (idempotencyKey && result.ok !== false) {
    run.idempotency = { ...(run.idempotency ?? {}) }
    run.idempotency[idempotencyKey] = {
      at: nowIso(),
      stepId,
      fingerprint,
      generation: Number(run.generation ?? 0),
      result: { ok: result.ok !== false, step: stepId },
    }
    const keys = Object.keys(run.idempotency)
    if (keys.length > 20) delete run.idempotency[keys[0]]
  }
  await commitRun(cwd, run)
  await appendEvent(cwd, run.runId, { kind: 'step', step: stepId, status, state: run.state, ok: result.ok !== false }, run.bookId ?? null)
  return { ...result, run: runSheet(run) }
}

async function beatReverted(ctx, run) {
  if (!run.requiredCapabilities.includes('beat')) return false
  const status = await beatStatus(ctx, { cwd: run.cwd, book: run.book, chapter: run.chapter })
  if (!status) return false
  const committed = run.committedArtifacts.find((artifact) => artifact.kind === 'beat')
  if (!committed) return false
  if (status.lastSegment === undefined) return false
  const last = status.lastSegment?.id ?? null
  return last !== committed.artifactId
}

export async function resumeRun(ctx, { cwd, runId, bookId = null, agentId } = {}) {
  const run = await readRun(cwd, runId, bookId)
  if (run.agentId !== agentId) fail('wrong-agent', '这个 run 不属于当前会话')
  noteRun(run)
  if (TERMINAL_STATES.has(run.state)) fail('run-terminal', `run 已经结束：${run.state}`)

  if (run.state === 'awaiting_author' && run.currentStep === 'write' && run.requiredCapabilities.includes('beat')) {
    const status = await beatStatus(ctx, { cwd: run.cwd, book: run.book, chapter: run.chapter })
    const stillPending = pendingFromBeat(status, true)
    if (stillPending) {
      if (stillPending.reason === 'beat-unavailable') {
        return { ok: false, code: 'beat-unavailable', waiting: true, run: runSheet(run) }
      }
      run.pendingAuthor = stillPending
      await commitRun(cwd, run)
      return { ok: true, waiting: true, run: runSheet(run) }
    }
    run.pendingAuthor = null
    run.generation = Number(run.generation ?? 0) + 1
    const write = run.steps.find((step) => step.id === 'write')
    if (write && write.state !== 'done') {
      markRunning(write, run.receiptSeq)
      run.currentStep = 'write'
      run.state = 'writing'
    }
    await commitRun(cwd, run)
    await appendEvent(cwd, runId, { kind: 'resume', state: run.state, step: run.currentStep }, run.bookId ?? null)
    return { ok: true, waiting: false, run: runSheet(run) }
  }

  if (run.state === 'awaiting_author') {
    const step = run.steps.find((item) => item.id === run.pendingAuthor?.stepId)
    if (step) {
      markRunning(step, run.receiptSeq)
      run.currentStep = step.id
      run.state = stepStateFor(step.id)
    }
    run.pendingAuthor = null
    run.generation = Number(run.generation ?? 0) + 1
    await commitRun(cwd, run)
    return { ok: true, waiting: false, run: runSheet(run) }
  }

  if (run.state === 'failed') {
    run.generation = Number(run.generation ?? 0) + 1
    const step = run.steps.find((item) => item.id === run.currentStep)
    if (step) {
      markRunning(step, run.receiptSeq)
      run.state = stepStateFor(step.id)
    }
    await commitRun(cwd, run)
    return { ok: true, waiting: false, run: runSheet(run) }
  }

  const reverted = await beatReverted(ctx, run)
  if (reverted) {
    const segment = run.steps.find(step => step.id === 'segment')
    if (segment) rewindTo(run, segment)
    await commitRun(cwd, run)
  }
  return { ok: true, waiting: false, reverted, run: runSheet(run) }
}

export async function abortRun(cwd, { runId, bookId = null, agentId, reason } = {}) {
  const run = await readRun(cwd, runId, bookId)
  if (run.agentId !== agentId) fail('wrong-agent', '这个 run 不属于当前会话')
  if (TERMINAL_STATES.has(run.state)) return { ok: true, run: runSheet(run) }
  run.state = 'aborted'
  run.abortedReason = reason ?? null
  run.abortedAt = nowIso()
  await commitRun(cwd, run)
  await appendEvent(cwd, runId, { kind: 'abort', reason: reason ?? null }, run.bookId ?? null)
  return { ok: true, run: runSheet(run) }
}

export async function getRunStatus(cwd, { runId, bookId = null, agentId } = {}) {
  if (runId) {
    const run = await readRun(cwd, runId, bookId)
    if (run.agentId !== agentId) fail('wrong-agent', '这个 run 不属于当前会话')
    noteRun(run)
    return run
  }
  const active = await findActiveRun(cwd, agentId, bookId)
  if (active) { noteRun(active); return active }
  const latest = await findLatestRun(cwd, agentId, bookId)
  if (!latest) fail('no-run', '还没有任何 run；先 cue_run start')
  return latest
}

export { readReceipts, readRun, writeRun, listRuns, appendReceipt, normalizeReceipt, matchesRun }
