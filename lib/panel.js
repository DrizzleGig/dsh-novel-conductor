// A panel read must not run /cue, adopt a run, or return the raw sheet (which
// includes paths, receipts, third-party errors and arbitrary model output).
import { readBookIdentity, canonicalPath } from './scope.js'
import { stat } from 'node:fs/promises'
import { bookRunsDir, readRun, listRuns } from './run-store.js'
import { activeRunOf } from './session.js'
import { CAPABILITIES, TERMINAL_STATES } from './consts.js'

// A finished run cannot be resumed. Cache its ID (or no match for a different
// session), never its contents. New runs create subdirectories. Bound the
// lifetime too, in case another process was midway through creating a run.
const lastFinished = new WeakMap()

async function recentRun(agent, cwd, bookId, belongs) {
  const folder = bookRunsDir(cwd, bookId)
  let stamp
  try {
    stamp = (await stat(folder, { bigint: true })).mtimeNs
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    lastFinished.delete(agent)
    return null
  }
  const cached = lastFinished.get(agent)
  if (cached?.folder === folder && cached.stamp === stamp && cached.agentId === agent.id && cached.until > Date.now()) {
    if (cached.id === null) return null
    const run = await readRun(cwd, cached.id, bookId)
    if (belongs(run) && TERMINAL_STATES.has(run.state)) return run
  }
  lastFinished.delete(agent)
  const own = (await listRuns(cwd, bookId)).filter(belongs)
  const active = own.find(item => !TERMINAL_STATES.has(item.state))
  if (active) return active
  lastFinished.set(agent, { agentId: agent.id, folder, stamp, id: own[0]?.runId ?? null, until: Date.now() + 120000 })
  return own[0]
}

export async function readPanel(agent, cwd, binding) {
  if (!agent?.id) throw new Error('请重新打开会话。')
  const empty = (scope) => ({ scope, book: null, run: null })
  if (!cwd) return empty('unavailable')
  const identity = await readBookIdentity(cwd)
  if (binding && canonicalPath(binding.workspace) !== canonicalPath(cwd)) return empty('changed')
  if (identity.kind === 'none') return empty(binding ? 'changed' : 'none')
  const book = identity.kind === 'single' ? identity
    : identity.books.find(item => item.bookId === binding?.bookId)
  if (binding && (binding.bookId !== book?.bookId || binding.book !== book?.book)) return empty('changed')
  if (!book) return empty('multi')

  const belongs = run => run?.agentId === agent.id && run.bookId === book.bookId &&
    run.book === book.book && canonicalPath(run.cwd) === canonicalPath(cwd)
  const active = activeRunOf(agent.id)
  let run
  if (active && active.bookId === book.bookId && canonicalPath(active.cwd) === canonicalPath(cwd)) {
    lastFinished.delete(agent)
    run = await readRun(cwd, active.runId, book.bookId)
    if (!belongs(run)) return empty('changed')
  } else {
    run = await recentRun(agent, cwd, book.bookId, belongs)
  }
  const result = { scope: identity.kind, book: book.book, run: null }
  if (!run) return result
  const pending = run.pendingAuthor
  result.run = {
    chapter: run.chapter, state: run.state, current: run.currentStep,
    steps: run.steps.map(({ id, state, verified }) => ({ id, state, verified: verified ?? null })),
    chars: run.committedArtifacts?.find(item => item.kind === 'chapter')?.chars ?? null,
    required: CAPABILITIES.filter(key => run.requiredCapabilities.includes(key)),
    missing: CAPABILITIES.filter(key => run.blockedReason?.missing?.includes(key)),
    waiting: pending?.reason ?? null,
    decision: pending?.decisions?.[0]?.title?.slice(0, 120) || null,
    count: pending?.decisions?.length ?? 0,
    error: run.steps.some(step => step.state === 'failed') ? run.lastError?.code ?? 'step-failed' : null,
  }
  return result
}
