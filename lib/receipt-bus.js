// Capture only projected evidence in the synchronous tools/result tick.
// Never queue raw tool inputs, prose, or host agent objects.
import { RECEIPT_TOOLS } from './consts.js'
import { normalizeReceipt } from './receipt.js'
import { activeRunOf } from './session.js'

const queues = new Map()
const MAX_PENDING = 128
const LOCKS = Symbol.for('dsh-novel-conductor.receipt-locks')

export function enqueueRaw(exec, result, pathHash = null) {
  const agentId = exec?.agent?.id
  const run = activeRunOf(agentId)
  if (!run || !RECEIPT_TOOLS[run.currentStep]?.includes(exec.name)) return false
  if (run.state === 'awaiting_author' || run.state === 'failed') return false
  const receipt = normalizeReceipt(exec, result, { pathHash })
  const list = queues.get(agentId) ?? []
  if (list.length >= MAX_PENDING) list.shift()
  list.push({ runId: run.runId, generation: run.generation, stepId: run.currentStep, receipt })
  queues.set(agentId, list)
  return true
}

export function drainRaw(agentId, run) {
  const list = queues.get(agentId) ?? []
  if (run && activeRunOf(agentId)?.runId !== run.runId) return []
  queues.delete(agentId)
  if (!run) return []
  return list.filter(item => item.runId === run.runId && item.generation === run.generation &&
    item.stepId === run.currentStep).map(item => item.receipt)
}

export function pendingRaw(agentId) {
  return queues.get(agentId)?.length ?? 0
}

export async function withReceiptLock(runId, fn) {
  let locks = globalThis[LOCKS]
  if (!(locks instanceof Map)) {
    locks = new Map()
    globalThis[LOCKS] = locks
  }
  const key = String(runId)
  const previous = locks.get(key) ?? Promise.resolve()
  let release
  const current = new Promise((resolveCurrent) => { release = resolveCurrent })
  const tail = previous.then(() => current)
  locks.set(key, tail)
  await previous
  try {
    return await fn()
  } finally {
    release()
    if (locks.get(key) === tail) locks.delete(key)
  }
}
