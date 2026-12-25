/**
 * Typert remote contract for the composer "故事总控" button.
 *
 * The Client half mounts this contract with ctx.remote.$mount(); the Host half
 * registers it with ctx.typert.register(). Keep this file dependency-free: the
 * registry only needs a codec whose create() returns a schema with parse().
 */

function scalar(validate) {
  return {
    parse(value) {
      validate(value)
      return value
    },
    safeParse(value) {
      try {
        validate(value)
        return { success: true, data: value }
      } catch (error) {
        return { success: false, error }
      }
    },
  }
}

const sessionIdSchema = scalar((value) => {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('sessionId must be a non-empty string')
  }
})

const booleanSchema = scalar((value) => {
  if (typeof value !== 'boolean') throw new Error('on must be a boolean')
})

const modeResultSchema = scalar((value) => {
  if (!value || typeof value.on !== 'boolean') {
    throw new Error('result must be { on: boolean }')
  }
})

const panelSchema = scalar(value => {
  if (!value || typeof value.scope !== 'string' || (value.run !== null && !Array.isArray(value.run?.steps))) {
    throw new Error('invalid chapter panel')
  }
})

function strictCodec(typeSymbol, schema) {
  return { mode: 'strict', typeSymbol, create: () => schema }
}

function parameter(name, schema) {
  return { name, wire: name, source: 'json', codec: strictCodec(name, schema) }
}

const methods = [
  ['status', [parameter('sessionId', sessionIdSchema)], modeResultSchema],
  ['setMode', [parameter('sessionId', sessionIdSchema), parameter('on', booleanSchema)], modeResultSchema],
  ['panel', [parameter('sessionId', sessionIdSchema)], panelSchema],
]

export const DESCRIPTORS = methods.map(([method, parameters, result]) => ({
  id: `dsh-novel-conductor#cueMode/${method}`,
  namespace: 'cueMode',
  service: 'cueMode',
  method,
  invocation: { kind: 'direct' },
  parameters,
  result: strictCodec(method === 'panel' ? 'CuePanel' : 'CueMode', result),
}))

export const TYPERT_REMOTE = { package: 'dsh-novel-conductor', descriptors: DESCRIPTORS }
