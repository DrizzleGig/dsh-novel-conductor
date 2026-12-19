// lib/session.js — bind an agent to the cwd/run it is actually using.
//
// `workingDirectory.ensure(agent)` returns the session's default workspace, but
// a tool call may pass an explicit `cwd`. The receipt bus must follow the run,
// not the session default. This in-process map is the bridge; after a host
// restart it is rebuilt by the next cue_run/cue_step/cue_status call.

import { TERMINAL_STATES } from './consts.js'

const KEY = Symbol.for('dsh-novel-conductor.sessions')

function sessions() {
  let map = globalThis[KEY]
  if (!(map instanceof Map)) {
    map = new Map()
    globalThis[KEY] = map
  }
  return map
}

export function noteRun(run) {
  const { agentId, cwd, runId, bookId, currentStep, generation, state, stateVersion } = run
  if (!agentId || !cwd || !runId) return
  const saved = activeRunOf(agentId)
  if (saved?.runId === runId && saved.stateVersion > (stateVersion ?? 0)) return
  if (TERMINAL_STATES.has(state)) {
    if (saved?.runId === runId) clearRun(agentId)
    return
  }
  sessions().set(agentId, {
    cwd, runId, bookId, currentStep, generation, state, stateVersion,
    fanficProject: run.fanficProject ?? run.capabilityMatrix?.fanfic?.project ?? null,
    chapter: run.committedArtifacts?.find(item => item.kind === 'chapter') ?? null,
  })
}

export function activeRunOf(agentId) {
  return sessions().get(agentId) ?? null
}

export function clearRun(agentId) {
  if (agentId) sessions().delete(agentId)
}
