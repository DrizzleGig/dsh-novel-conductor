/**
 * Host half of the composer "故事总控" button.
 *
 * The Client half cannot call a Host command directly with a session id; it
 * mounts this Typert remote instead.
 *
 * status: read-only. It asks the `novelConductor` service — never the /cue
 * command — because `commands.execute()` appends `command/run` + `command/done`
 * to the session log on every call (see @deepseek-ai/dsh-commands src/index.ts).
 * The client polls this every 10s, so routing it through the command painted a
 * "cue" row into every open conversation every 10 seconds (0.1.3 bug).
 *
 * setMode: a real author action, so it still delegates to /cue on|off — one
 * implementation, and one audit row per click. The new state is read back from
 * the service, not from a second command execution.
 */
var __runInitializers = (this && this.__runInitializers) || function (thisArg, initializers, value) {
  var useValue = arguments.length > 2
  for (var i = 0; i < initializers.length; i++) {
    value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg)
  }
  return useValue ? value : void 0
}
var __esDecorate = (this && this.__esDecorate) || function (ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
  function accept(f) { if (f !== void 0 && typeof f !== 'function') throw new TypeError('Function expected') ; return f }
  var kind = contextIn.kind, key = kind === 'getter' ? 'get' : kind === 'setter' ? 'set' : 'value'
  var target = !descriptorIn && ctor ? contextIn['static'] ? ctor : ctor.prototype : null
  var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {})
  var _, done = false
  for (var i = decorators.length - 1; i >= 0; i--) {
    var context = {}
    for (var p in contextIn) context[p] = p === 'access' ? {} : contextIn[p]
    for (var p in contextIn.access) context.access[p] = contextIn.access[p]
    context.addInitializer = function (f) { if (done) throw new TypeError('Cannot add initializers after decoration has completed') ; extraInitializers.push(accept(f || null)) }
    var result = (0, decorators[i])(kind === 'accessor' ? { get: descriptor.get, set: descriptor.set } : descriptor[key], context)
    if (kind === 'accessor') {
      if (result === void 0) continue
      if (result === null || typeof result !== 'object') throw new TypeError('Object expected')
      if (_ = accept(result.get)) descriptor.get = _
      if (_ = accept(result.set)) descriptor.set = _
      if (_ = accept(result.init)) initializers.unshift(_)
    } else if (_ = accept(result)) {
      if (kind === 'field') initializers.unshift(_)
      else descriptor[key] = _
    }
  }
  if (target) Object.defineProperty(target, contextIn.name, descriptor)
  done = true
}

import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { SessionId } from '@deepseek-ai/dsh-session'
import { DESCRIPTORS } from './remote-contract.js'
import { readDriving } from './cue-mode.js'

let CueRemote = (() => {
  let _classSuper = TypertRemoteService
  let _instanceExtraInitializers = []
  let _status_decorators
  let _panel_decorators
  let _setMode_decorators
  return class CueRemote extends _classSuper {
    static {
      const _metadata = typeof Symbol === 'function' && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0
      _status_decorators = [Remote('status')]
      _panel_decorators = [Remote('panel')]
      __esDecorate(this, null, _panel_decorators, { kind: 'method', name: 'panel', static: false, private: false, access: { has: (obj) => 'panel' in obj, get: (obj) => obj.panel }, metadata: _metadata }, null, _instanceExtraInitializers)
      _setMode_decorators = [Remote('setMode')]
      __esDecorate(this, null, _status_decorators, { kind: 'method', name: 'status', static: false, private: false, access: { has: (obj) => 'status' in obj, get: (obj) => obj.status }, metadata: _metadata }, null, _instanceExtraInitializers)
      __esDecorate(this, null, _setMode_decorators, { kind: 'method', name: 'setMode', static: false, private: false, access: { has: (obj) => 'setMode' in obj, get: (obj) => obj.setMode }, metadata: _metadata }, null, _instanceExtraInitializers)
      if (_metadata) Object.defineProperty(this, Symbol.metadata, { enumerable: true, configurable: true, writable: true, value: _metadata })
    }

    static inject = ['agents', 'commands', 'typert']

    constructor(ctx) {
      super(ctx, 'cueMode')
      __runInitializers(this, _instanceExtraInitializers)
      ctx.typert.register({
        package: 'dsh-novel-conductor',
        face: 'host',
        schemas: [],
        model: { services: [], events: [], objects: [] },
        invocations: DESCRIPTORS,
      })
    }

    agent(id) {
      const agent = this.ctx.agents.get(SessionId(id))
      if (!agent) throw new Error('会话尚未加载或已关闭，请重新打开会话后重试。')
      return agent
    }

    async runCommand(id, line) {
      const agent = this.agent(id)
      const result = await this.ctx.commands.execute(agent, line, [], new AbortController().signal)
      if (!result) throw new Error('/cue 命令未注册，请重载后端。')
      const text = String(result.result?.text ?? '')
      if (result.result?.kind !== 'success') throw new Error(text || '/cue 命令执行失败。')
      return text
    }

    async panel(id) {
      const service = this.ctx.get('novelConductor')
      if (!service?.panel) throw new Error('故事总控面板未就绪，请重载后端。')
      return service.panel(this.agent(id))
    }

    async status(id) {
      const read = readDriving(this.ctx, id)
      if (!read.ok) throw new Error(read.reason)
      return { on: read.on }
    }

    async setMode(id, on) {
      if (typeof on !== 'boolean') throw new Error('on 必须是布尔值。')
      await this.runCommand(id, on ? '/cue on' : '/cue off')
      return await this.status(id)
    }
  }
})()

export default CueRemote
