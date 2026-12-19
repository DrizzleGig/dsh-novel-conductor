// lib/runbook.js — the phase plan the model reads. It is data, not a second
// state machine: the executor still walks `run.steps`; this plan explains what
// should be called, when, and which skill to load.

export const RUNBOOK_VERSION = 'chapter-write/v3'

const CAPABILITY_CALLS = {
  'beat.plan': ['beat_plan'],
  'beat.segment': ['beat_segment'],
  'beat.verify': ['beat_verify'],
  'voice.check': ['voice_check'],
  'voice.brief': ['voice_brief'],
  'fade.brief': ['memo_brief'],
  'fade.digest': ['memo_digest'],
  'fic.check': ['fic_check'],
  'fic.canon': ['fic_contract'],
}

export const DEFAULT_PHASES = Object.freeze([
  { id: 'preflight', calls: ['cue_status'], skills: [], budget: null, gate: null },
  {
    id: 'context',
    prefer: ['fade.brief', 'voice.brief', 'fic.canon'],
    calls: ['memo_brief', 'voice_brief', 'fic_contract'],
    skills: ['novel-fade', 'novel-voice'],
    budget: { memo: 1400, voice: 600, fanfic: 800 },
    gate: null,
  },
  { id: 'write', calls: ['write'], skills: ['novel-voice'], budget: null, gate: null },
  { id: 'segment', requires: ['beat.segment'], calls: ['beat_segment'], skills: ['novel-beat'], budget: null, gate: null },
  { id: 'plan', prefer: ['beat.plan'], calls: ['beat_plan'], skills: ['novel-beat'], budget: null, gate: null },
  { id: 'await_author', when: 'beat.pending', calls: [], skills: ['novel-beat'], budget: null, gate: 'author' },
  {
    id: 'verify',
    // 具体核验项由 completeVerify 按 requiredCapabilities 决定；这里不再硬绑定
    // beat.verify，否则只要求 fanfic 的 run 会在 runbook 里被误标 blocked。
    prefer: ['beat.verify', 'voice.check', 'fic.check'],
    calls: ['beat_verify', 'voice_check', 'fic_check'],
    skills: [],
    budget: null,
    gate: null,
  },
  { id: 'digest', requires: ['fade.digest'], calls: ['memo_digest'], skills: ['novel-fade'], budget: null, gate: null },
  { id: 'close', calls: ['cue_step'], skills: [], budget: null, gate: null },
])

function capabilityEntry(matrix, name) {
  const family = name.startsWith('fic.') ? 'fanfic' : name.split('.')[0]
  return matrix?.[family] ?? null
}

export function buildRunbook(matrix, { taskType = 'chapter_write', requiredCapabilities = Object.keys(matrix) } = {}) {
  const requested = new Set(requiredCapabilities)
  const selected = name => requested.has(name.startsWith('fic.') ? 'fanfic' : name.split('.')[0])
  const phases = DEFAULT_PHASES.filter(phase => {
    if (phase.id === 'await_author') return requested.has('beat')
    const capabilities = phase.requires ?? phase.prefer
    return !capabilities || capabilities.some(selected)
  }).map((phase) => {
    const required = (phase.id === 'verify' ? phase.prefer : phase.requires ?? []).filter(selected)
    const preferred = (phase.id === 'verify' ? [] : phase.prefer ?? []).filter(selected)
    const missing = required.filter((name) => {
      const entry = capabilityEntry(matrix, name)
      return !entry?.installed || !entry?.ready
    })
    const skipped = preferred.filter((name) => {
      const entry = capabilityEntry(matrix, name)
      return !entry?.installed || !entry?.ready
    })
    return {
      id: phase.id,
      status: missing.length ? 'blocked' : 'ready',
      required,
      missing,
      skipped,
      calls: (phase.calls ?? []).filter((tool) => {
        // Drop capability-backed calls that are not available, keep core calls.
        const capability = Object.keys(CAPABILITY_CALLS).find((key) => CAPABILITY_CALLS[key].includes(tool))
        if (!capability) return true
        if (!selected(capability)) return false
        const entry = capabilityEntry(matrix, capability)
        return Boolean(entry?.installed && entry.ready)
      }),
      skills: (phase.skills ?? []).filter(name => requested.has(name.replace(/^novel-/, ''))),
      budget: phase.budget ?? null,
      gate: phase.gate ?? null,
      when: phase.when ?? null,
    }
  })
  return {
    version: RUNBOOK_VERSION,
    taskType,
    phases,
    notes: [
      ...(requested.has('beat') ? [
        '已有待选项时先等作者。新章开场先展示、落稿、beat_segment 登记，再 beat_plan。',
        '分段续写时重复展示、落稿、登记、扫描。提交整章 write 后登记尾段，再提交 segment。',
        '零决策章在 verify 前执行 beat_plan，传 beats:[]、reason 和最终正文的 path 或 text。',
      ] : []),
      '技能只列本阶段需要的，不超过 3 个。',
    ],
  }
}
