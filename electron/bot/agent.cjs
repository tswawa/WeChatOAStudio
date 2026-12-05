// Run one persistent Bot for desktop and scheduled work with observable model/tool steps.
const { completion } = require('../ops/model.cjs')
const { createContext, signature } = require('./context.cjs')
const { normalizeBot } = require('./config.cjs')
const { MEMORY_TOOL } = require('./memory.cjs')
const { estimate } = require('./tokens.cjs')
const { encodeResult, parseResult, storedReference, modelToolContent, exchangeSummary, toolError } = require('./tool-records.cjs')

function createBotAgent({ store, sessions, memory, settings, notify, say, tools, prompt, operate, attachments, authorize,
  complete = completion }) {
  const busy = new Set()
  const controllers = new Map()
  // One run per account at a time; records which session it writes to so the UI can show it.
  const running = new Map()
  const pending = new Set()
  let closed = false
  function track(promise) {
    pending.add(promise)
    promise.then(() => pending.delete(promise), () => pending.delete(promise))
    return promise
  }
  function save(accountId, message) {
    store.put('messages', accountId, message)
    notify(accountId)
  }
  async function send(accountId, { text = '', focusDraftId, attachmentIds = [], channel = 'desktop' }, scheduled = null) {
    if (closed) throw new Error('应用正在关闭')
    scheduled?.signal?.throwIfAborted()
    if (!Array.isArray(attachmentIds)) throw new Error('附件列表格式无效')
    if (typeof text !== 'string' || (!text.trim() && !attachmentIds.length)) throw new Error('请输入消息或添加附件')
    if (busy.has(accountId)) {
      const current = running.get(accountId)
      throw new Error(current?.kind === 'schedule'
        ? `定时任务「${current.taskName}」正在执行，完成后再发送，或先停止它`
        : 'Bot 正在回复，请稍等')
    }
    const savedSettings = settings.private()
    if (!attachments && attachmentIds.length) throw new Error('当前环境未启用聊天附件')
    const attached = attachments ? await attachments.validate(accountId, attachmentIds, savedSettings.model) : []
    if (closed) throw new Error('应用正在关闭')
    scheduled?.signal?.throwIfAborted()
    if (busy.has(accountId)) throw new Error('Bot 正在回复，请稍等')
    const controller = new AbortController()
    const signal = scheduled?.signal ? AbortSignal.any([controller.signal, scheduled.signal]) : controller.signal
    const session = scheduled ? sessions.scheduled(accountId) : sessions.conversation(accountId)
    const turnSettings = { private: () => savedSettings }
    const context = createContext({ sessions, memory, settings: turnSettings, attachments, complete })
    const config = normalizeBot(savedSettings.bot)
    const definitions = config.memoryEnabled ? [...tools, MEMORY_TOOL] : tools
    const first = say(accountId, {
      role: 'user', text: text.trim() || '请查看附件。', channel: scheduled ? 'schedule' : channel, sessionId: session.id,
      ...(attached.length ? { attachments: attached } : {}),
      ...(scheduled ? { taskId: scheduled.taskId, runId: scheduled.runId, scheduledAt: scheduled.slot } : {}),
    })
    if (session.title === '新会话') sessions.update(accountId, session.id, { title: (text.trim() || attached[0]?.name || '附件对话').slice(0, 32) })
    const created = [first], acceptedCalls = new Map()
    const run = { sessionId: session.id, kind: scheduled ? 'schedule' : 'chat', taskName: scheduled?.taskName || '' }
    let output, authorization, settled = false, toolDispatched = false
    let modelCalls = 0
    const ownsTurn = () => !settled && controllers.get(accountId) === controller && running.get(accountId) === run
    const canUpdate = message => ownsTurn() && !signal.aborted && message === output
      && !['done', 'stopped', 'error'].includes(message.state)
    function assertActive(message) {
      signal.throwIfAborted()
      if (!ownsTurn() || message && !canUpdate(message)) throw Object.assign(
        new Error('本轮执行已经结束，未接受迟到的回调'), { code: 'AGENT_TURN_CLOSED' })
    }
    const beforeModelCall = () => {
      assertActive()
      if (modelCalls >= config.maxSteps) throw Object.assign(
        new Error(`已达到本轮 ${config.maxSteps} 次模型调用上限`), { code: 'MODEL_CALL_LIMIT' })
      modelCalls += 1
    }
    busy.add(accountId)
    running.set(accountId, run)
    controllers.set(accountId, controller)
    try {
      if (authorize && !scheduled && channel === 'desktop') authorization = await authorize(accountId, {
        text, focusDraftId, sessionId: session.id, currentMessageId: first.id, signal, settings: turnSettings, beforeModelCall,
      })
      for (let turn = 0; turn < config.maxSteps; turn += 1) {
        signal.throwIfAborted()
        output = say(accountId, { role: 'bot', text: '', reasoning: '', state: 'compacting',
          activity: [], sessionId: session.id })
        created.push(output)
        const message = output
        let prepared, reply, contextLimitError
        for (let attempt = 0; attempt < 2; attempt += 1) {
          prepared = await context.prepare(accountId, session.id, {
            system: prompt(accountId, focusDraftId, scheduled, config, authorization), tools: definitions, signal,
            currentMessageId: first.id, beforeModelCall, forceCompact: attempt > 0,
            onProgress: label => {
              if (canUpdate(message)) { message.progress = label; save(accountId, message) }
            },
          })
          assertActive(message)
          if (attempt > 0 && !prepared.compactedRecords && !prepared.summaryUpdated) throw contextLimitError
          output.state = 'streaming'
          output.progress = '等待模型响应'
          output.protocol = signature(prepared.model)
          save(accountId, output)
          let flushedAt = 0
          const scope = { active: true }
          beforeModelCall()
          try {
            reply = await complete(turnSettings, prepared.messages, {
              tools: definitions, signal, requireComplete: true,
              onEvent(event) {
                if (!scope.active || !canUpdate(message)) return
                if (event.type === 'reasoning') message.reasoning += event.delta
                if (event.type === 'text') message.text += event.delta
                message.progress = event.type === 'reasoning' ? '正在思考' : '正在回复'
                if (Date.now() - flushedAt > 180) { flushedAt = Date.now(); save(accountId, message) }
              },
            })
            break
          } catch (error) {
            if (signal.aborted || error?.code !== 'MODEL_CONTEXT_LIMIT' || error?.unsafeToReplay || toolDispatched || attempt > 0) throw error
            contextLimitError = error
            output.state = 'compacting'
            output.text = ''; output.reasoning = ''; output.progress = '正在整理上下文'
            save(accountId, output)
          } finally {
            scope.active = false
          }
        }
        assertActive(message)
        output.text = reply.content || output.text
        output.reasoning = reply.reasoning_content || reply.reasoning || output.reasoning
        output.usage = reply.usage
        const { usage, reasoning, ...apiReply } = reply
        output.apiMessages = [apiReply]
        output.state = 'working'
        save(accountId, output)
        sessions.update(accountId, session.id, { usage: reply.usage, context: prepared.usage })
        const callIds = new Set()
        for (const call of reply.tool_calls || []) {
          if (typeof call.id !== 'string' || !call.id || callIds.has(call.id)
            || typeof call.function?.name !== 'string' || typeof call.function?.arguments !== 'string') {
            throw Object.assign(new Error('模型返回了无效或重复的工具调用编号'), { code: 'MODEL_TOOL_CALL_INVALID' })
          }
          callIds.add(call.id)
        }
        for (const call of (reply.tool_calls || [])) {
          assertActive(message)
          const step = { id: call.id, name: call.function.name, state: 'running', at: Date.now(),
            arguments: call.function.arguments.slice(0, 4000) }
          let input, argumentError
          try { input = JSON.parse(call.function.arguments) } catch (error) { argumentError = error }
          const exchange = { requestId: call.id, name: call.function.name, rawArguments: call.function.arguments,
            arguments: input ?? null, state: 'running', transport: 'api', startedAt: step.at }
          output.toolExchanges ||= []
          output.toolExchanges.push(exchange)
          output.activity.push(step)
          output.progress = `正在执行 ${call.function.name}`
          save(accountId, output)
          const operationScope = { active: true }
          let result
          try {
            if (argumentError) throw argumentError
            const accepted = acceptedCalls.get(call.id)
            if (accepted) {
              if (accepted.name !== call.function.name || accepted.rawArguments !== call.function.arguments) {
                throw Object.assign(new Error('已处理的工具调用编号不能更换参数'), { code: 'TOOL_CALL_CONFLICT' })
              }
              result = JSON.parse(accepted.result)
              step.state = accepted.state
              exchange.reused = true
            } else if (call.function.name === 'memory') {
              toolDispatched = true
              if (!config.memoryEnabled) throw new Error('长期记忆已关闭')
              if (input.operation === 'search') result = memory.list(accountId, input.query)
              else if (input.operation === 'save') {
                if (!config.autoRemember && !/记住|记一下|记下来|remember/i.test(text)) {
                  throw new Error('自动记忆已关闭，只有用户明确要求记住时才能保存')
                }
                result = memory.save(accountId, { ...input, sourceMessageId: first.id }, 'bot')
              } else if (input.operation === 'delete') {
                if (!/忘记|忘掉|删除.{0,12}记忆|清除.{0,12}记忆|forget/i.test(text)) {
                  throw new Error('只有用户明确要求忘记这条记忆时才能删除')
                }
                result = memory.remove(accountId, input.id)
              } else throw new Error('记忆操作无效')
            } else {
              toolDispatched = true
              result = await operate(accountId, call.function.name, input, {
                scheduled, text, signal, created, focusDraftId, sessionId: session.id, currentMessageId: first.id,
                authorization, settings: turnSettings,
                beforeModelCall() {
                  if (!operationScope.active) throw Object.assign(new Error('工具调用已经结束'), { code: 'AGENT_TURN_CLOSED' })
                  assertActive(message)
                  beforeModelCall()
                },
                progress: label => {
                  if (operationScope.active && canUpdate(message)) { message.progress = label; save(accountId, message) }
                },
              })
            }
            if (step.state === 'running') step.state = result?.error ? 'error' : 'done'
          } catch (error) {
            console.warn('Bot 工具执行失败', call.function.name, error?.name)
            result = toolError(error)
            step.state = signal.aborted ? 'stopped' : 'error'
          } finally {
            operationScope.active = false
          }
          exchange.result = encodeResult(result)
          exchange.state = step.state
          exchange.endedAt = Date.now()
          // Persist accepted receipts before any model-visible projection, including after cancellation.
          save(accountId, output)
          if (!acceptedCalls.has(call.id)) acceptedCalls.set(call.id, { name: call.function.name,
            rawArguments: call.function.arguments, result: exchange.result, state: exchange.state })
          const availableTokens = prepared.limits.input - estimate([...prepared.messages, ...output.apiMessages], definitions)
          const visibleLimit = Math.max(512, availableTokens)
          const reference = call.function.name === 'read_workspace' && input?.kind === 'stored_result' && !result?.error
            ? storedReference(result.messageId, result.requestId, { part: result.part, pointer: result.pointer,
              offset: result.offset, length: result.length }) : storedReference(output.id, call.id)
          const content = modelToolContent(parseResult(exchange), reference, visibleLimit)
          exchange.modelResult = content
          output.apiMessages.push({ role: 'tool', tool_call_id: call.id, content })
          step.result = content.slice(0, 4000)
          step.endedAt = exchange.endedAt
          save(accountId, output)
          signal.throwIfAborted()
        }
        signal.throwIfAborted()
        output.state = 'done'
        output.progress = ''
        save(accountId, output)
        if (!reply.tool_calls?.length || created.some((item) => item.card && (['open', 'failed'].includes(item.card.state)
          || (item.card.action === 'draft.publish' && item.card.apiResult && (!authorization?.remaining
            || !['submitted','succeeded'].includes(item.card.apiResult.status)))))) {
          return { messages: created }
        }
      }
      created.push(say(accountId, { role: 'bot', state: 'done', sessionId: session.id,
        text: `已达到本轮 ${config.maxSteps} 次模型调用上限，已完成的结果已保留，可继续发送消息。` }))
      return { messages: created, limited: true }
    } catch (error) {
      if (output) {
        output.state = signal.aborted ? 'stopped' : 'error'
        output.progress = ''
        output.error = signal.aborted ? '已停止生成' : error.message
        if (error?.code) output.errorCode = error.code
        const accepted = (output.toolExchanges || []).filter(exchange => exchange.result !== undefined)
        if (accepted.length) output.interruptedToolResults = accepted.map(exchange => exchangeSummary(exchange, output.id))
        for (const step of output.activity || []) {
          if (step.state === 'running') step.state = 'stopped'
        }
        save(accountId, output)
      }
      if (signal.aborted) return { messages: created, stopped: true }
      throw error
    } finally {
      if (authorization) authorization.active = false
      settled = true
      if (controllers.get(accountId) === controller) controllers.delete(accountId)
      if (running.get(accountId) === run) { busy.delete(accountId); running.delete(accountId) }
      notify(accountId)
    }
  }
  async function sendScheduled(accountId, task) {
    while (busy.has(accountId)) {
      if (closed) throw new Error('应用正在关闭')
      task.signal?.throwIfAborted()
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    task.signal?.throwIfAborted()
    return send(accountId, { text: task.text, channel: 'schedule' }, task)
  }
  return {
    busy, running, track,
    send: (...args) => track(send(...args)),
    sendScheduled: (...args) => track(sendScheduled(...args)),
    stop(accountId) {
      controllers.get(accountId)?.abort(new Error('已停止生成'))
      return { stopping: busy.has(accountId) }
    },
    async close() {
      closed = true
      for (const controller of controllers.values()) controller.abort(new Error('应用正在关闭'))
      await Promise.allSettled([...pending])
    },
  }
}

module.exports = { createBotAgent }
