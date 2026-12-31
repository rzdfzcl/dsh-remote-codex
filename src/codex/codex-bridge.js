// @local/dsh-remote-codex/codex-bridge
// A DSH LLM adapter whose provider is Codex CLI running on the SSH remote host
// that owns the current remote workspace. DSH sends the ordinary agent-loop
// request; this adapter ignores DSH's system prompt and tool schemas and lets
// Codex use its own remote Codex configuration, tools, MCP servers and model.
// Tool activity uses log-only session records so DSH never executes remote tools twice.

import { resolveRemoteTarget, discoverCodexCommand, resolveSessionCwd } from '../remote/remote-context.js'
import { enterTask, taskStatus } from '../tasks/task-workspaces.js'
import { submitManaged } from '../managed/managed-client.js'
import { observedThreadRequest } from './codex-approvals.js'
import { cliActivity, sessionActivity } from './codex-activity.js'
import { pendingInterrupt, runAppTurn, turnSnapshot } from './codex-turns.js'
import { sessionProjectDirectory, mappedRemoteThread, rememberRemoteTurn } from './codex-sessions.js'
import { openThreadConnection, operateLiveTurn, questionText } from '../remote/remote-projects.js'
import { sharedThreadStore } from './codex-threads.js'
import { runSshLines, cmdQuote, posixQuote } from '../remote/remote-ssh.js'
import { getCodexModelCatalog, getActiveModelCatalog, findCatalogModel, FALLBACK_MODEL } from '../remote/remote-models.js'
import { resolveCodexPermissions } from '../server/dsh-sync.js'
import { uploadRemoteImages, removeRemoteImages } from './codex-images.js'

export const REMOTE_CODEX_PROVIDER = 'remote-codex'
export const REMOTE_CODEX_MODEL = FALLBACK_MODEL

// Only a missing endpoint or an idle thread may fall through to codex exec.
export async function steerComposerText(target, threadId, text, signal, connect = openThreadConnection, stoppedId, pendingTurnId) {
  signal?.throwIfAborted()
  let connection
  try {
    connection = await connect(target, threadId, { existingOnly: true })
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code === 'THREAD_UNAVAILABLE') return false
    throw error
  }
  try {
    const { turnId } = await operateLiveTurn(connection.request, threadId, { action: 'status', cwd: target.remotePath })
    signal?.throwIfAborted()
    if (!turnId || turnId === stoppedId) return false
    // Subscribe before steering our own detached turn so a fast reply cannot be lost.
    if (turnId === pendingTurnId) return { resumeTurnId: turnId }
    await operateLiveTurn(connection.request, threadId, { action: 'steer', turnId, text, cwd: target.remotePath }, signal)
    return true
  } finally {
    await connection.close()
  }
}

function llmError(message, code) {
  const error = new Error(message)
  error.code = code || 'UNKNOWN'
  return error
}

function isCodexThreadBusyFailure(message) {
  const text = String(message || '')
  return /already has an active writer/i.test(text) || /thread-store conflict/i.test(text)
}

function messageText(message) {
  if (!message || !Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block && block.type === 'image' && block.offloaded) parts.push('[图片已卸载]')
  }
  return parts.join('\n')
}

function messageImages(message) {
  if (!message || !Array.isArray(message.content)) return []
  const images = []
  for (const block of message.content) {
    if (block && block.type === 'image' && block.attachment && !block.offloaded) images.push(block.attachment)
  }
  return images
}

// User-role messages include DSH-injected runtime context, notices and
// checkpoints. Only these producers represent an actual prompt/task that Codex
// should receive; request-only inputs (no source) count as prompts too.
const PROMPT_SOURCE_KINDS = new Set([
  'user',
  'schedule',
  'goal',
  'skill-invocation',
  'agent-message',
  'team-message',
])

function modelInputModalities(model) {
  // Some DSH clients require an explicit image declaration. When discovery
  // is incomplete, expose the bridge's inputs and let Codex validate them.
  return [...(model?.inputModalities ?? ['text', 'image'])]
}

export function isPromptMessage(message) {
  if (!message || message.role !== 'user') return false
  const kind = message.source && message.source.kind
  return kind === undefined || PROMPT_SOURCE_KINDS.has(kind)
}

function promptEntryText(entry) {
  return entry.text || '[图片]'
}

/**
 * Prompt messages that belong to this request: every prompt for a new thread,
 * and only prompt messages after the last assistant reply for a continuation.
 */
function promptEntries(messages, hasThread) {
  const list = Array.isArray(messages) ? messages : []
  const entries = []
  for (let i = 0; i < list.length; i++) {
    const message = list[i]
    if (!isPromptMessage(message)) continue
    const text = messageText(message).trim()
    const images = messageImages(message)
    if (!text && images.length === 0) continue
    entries.push({ index: i, text, images })
  }
  if (entries.length === 0 || !hasThread) return entries

  let lastAssistant = -1
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i] && list[i].role === 'assistant') {
      lastAssistant = i
      break
    }
  }
  const recent = entries.filter((entry) => entry.index > lastAssistant)
  return recent.length > 0 ? recent : [entries[entries.length - 1]]
}

/** Build the text sent as Codex's stdin prompt for this DSH request. */
export function buildCodexPrompt(messages, hasThread) {
  const list = Array.isArray(messages) ? messages : []
  const userEntries = promptEntries(list, hasThread)
  if (userEntries.length === 0) return ''

  if (hasThread) return userEntries.map(promptEntryText).join('\n\n')

  let assistantCount = 0
  const transcript = []
  for (const message of list) {
    if (isPromptMessage(message)) {
      const text = messageText(message).trim()
      const images = messageImages(message)
      if (text || images.length > 0) transcript.push('User: ' + (text || '[图片]'))
    } else if (message && message.role === 'assistant') {
      const text = messageText(message).trim()
      if (text) {
        assistantCount += 1
        transcript.push('Assistant: ' + text)
      }
    }
  }
  if (userEntries.length === 1 && assistantCount === 0) return promptEntryText(userEntries[0])
  return 'Continue this conversation as the assistant and reply to the last user message.\n\n' + transcript.join('\n\n')
}

/** Image attachments that belong to the same request prompt as buildCodexPrompt. */
export function collectPromptImages(messages, hasThread) {
  const images = []
  for (const entry of promptEntries(messages, hasThread)) {
    images.push(...entry.images)
  }
  return images
}

/**
 * Compose the remote shell command. The prompt travels over ssh stdin, so it
 * is never placed in a command line and does not need temporary files.
 */
export function buildCodexRemoteScript(target, command, options = {}) {
  const { json = false, threadId, extraArgs = [] } = options
  const args = ['exec']
  if (threadId) args.push('resume')
  if (json) args.push('--json')
  args.push('--skip-git-repo-check')
  if (!threadId) args.push('--color', 'never')
  if (Array.isArray(extraArgs)) args.push(...extraArgs.map(String))
  // End variadic --image values before the resume ID and stdin prompt.
  if (args.includes('--image') || args.includes('-i')) args.push('--')
  if (threadId) args.push(String(threadId))
  args.push('-')

  const cmd = String(command || 'codex').trim()
  if (target.isWindows) {
    const prefix = target.remotePath ? `cd /d ${cmdQuote(target.remotePath)} && ` : ''
    return `${prefix}${cmdQuote(cmd)} ${args.map(cmdQuote).join(' ')}`
  }
  const prefix = target.remotePath ? `cd ${posixQuote(target.remotePath)} && ` : ''
  return `${prefix}${posixQuote(cmd)} ${args.map(posixQuote).join(' ')}`
}

// A session can be imported after this process loaded threads.json.
// Resolve it before deciding whether to replay the conversation history.
export function resolveConversation(sessionId, target, threads) {
  const cached = sessionId ? threads.get(sessionId) : undefined
  const mapping = mappedRemoteThread(sessionId)
  const threadId = cached || mapping?.threadId
  const cwd = sessionProjectDirectory(sessionId, target, mapping, threadId)
  if (!cached && mapping && (!cwd || !mapping.remoteCwd || typeof threadId !== 'string')) {
    throw new Error('Cannot verify the imported session binding.')
  }
  return { threadId, mapping, cwd }
}

export class RemoteCodexAdapter {
  constructor(ctx) {
    this.ctx = ctx
    this.threads = sharedThreadStore()
  }

  providerInfo(provider) {
    return { id: provider, name: provider === REMOTE_CODEX_PROVIDER ? 'Remote Codex' : provider }
  }

  providerRetryPolicy() {
    return undefined
  }

  imageRequestPricing() {
    return undefined
  }

  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
  }

  async prepareCodexImages(model, references, signal) {
    const attachments = this.ctx.get?.('attachments')
    if (!attachments || typeof attachments.readImageRequest !== 'function') {
      throw llmError('Remote Codex image input requires the DSH attachment service.', 'UNSUPPORTED_CONTENT')
    }
    const images = []
    for (const ref of references) {
      const prepared = await attachments.readImageRequest(
        ref,
        this.imageRequestTarget(REMOTE_CODEX_PROVIDER, model, ref),
        signal,
      )
      images.push({ mediaType: prepared.mediaType, data: prepared.data })
    }
    return images
  }

  async loadCatalog() {
    try {
      return await getCodexModelCatalog(this.ctx)
    } catch {
      return getActiveModelCatalog()
    }
  }

  async listModels(provider) {
    const current = await this.loadCatalog()
    if (!current || current.models.length === 0) return []
    return current.models.map((model) => ({
      provider,
      id: model.id,
      name: model.name,
      description: model.description,
      inputModalities: modelInputModalities(model),
    }))
  }

  async resolveModel(provider, model) {
    // DSH can resolve a restored selection before opening the model picker.
    const active = getActiveModelCatalog()
    const current = active.models.length ? active : await this.loadCatalog()
    const entry = current?.models.find((candidate) => candidate.id === model)
    const reasoning = entry && entry.efforts && entry.efforts.length > 0
      ? {
          efforts: entry.efforts,
          ...(entry.defaultEffort ? { defaultEffort: entry.defaultEffort } : {}),
        }
      : undefined
    return {
      provider,
      id: model,
      name: entry?.name || model,
      ...(entry?.description ? { description: entry.description } : {}),
      inputModalities: modelInputModalities(entry),
      context: { contextWindow: entry?.contextWindow || 200000 },
      defaultMaxTokens: entry?.defaultMaxTokens || 16384,
      ...(reasoning ? { reasoning } : {}),
    }
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  async *stream(options) {
    const ctx = this.ctx
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId : ''
    const sessionCwd = resolveSessionCwd(ctx, sessionId)
    let target = await resolveRemoteTarget(ctx, { sessionId, sessionCwd, requireMount:true })
    if (target?.mountSignal) {
      if (taskStatus(sessionId, target)) throw new Error('Mapped workspaces require a direct session.')
      options = { ...options, signal: AbortSignal.any([target.mountSignal, options.signal].filter(Boolean)) }
    }
    if (!target) {
      throw llmError('Remote Codex needs a remote workspace or a configured SSH host.', 'MODEL_UNSUPPORTED')
    }

    const pending = pendingInterrupt(sessionId)
    if (pending) await pending
    options.signal?.throwIfAborted()
    const { threadId, mapping, cwd } = resolveConversation(sessionId, target, this.threads)
    const previous = turnSnapshot(sessionId)
    const stoppedId = previous?.threadId === threadId && previous?.status === 'interrupted'
      ? previous.turnId : undefined
    const prompt = buildCodexPrompt(options.messages, Boolean(threadId))
    if (!prompt.trim()) throw llmError('Remote Codex received no user message.', 'INVALID_REQUEST')
    const catalog = getActiveModelCatalog()
    const selectedEntry = findCatalogModel(options.model)
    const selectedModel = selectedEntry && !catalog.fallback ? options.model : ''
    const selectedEffort = options.reasoningEffort
      || (selectedEntry && selectedEntry.defaultEffort)
      || ''
    const permissions = resolveCodexPermissions(ctx, sessionId, catalog.permissions)
    const extraArgs = []
    if (selectedModel) extraArgs.push('--model', selectedModel)
    if (selectedEffort) extraArgs.push('--effort', String(selectedEffort))
    if (permissions.sandbox) extraArgs.push('-c', `sandbox_mode='${permissions.sandbox}'`)
    if (permissions.approval) extraArgs.push('-c', `approval_policy='${permissions.approval}'`)
    if (permissions.reviewer) extraArgs.push('--approvals-reviewer', permissions.reviewer)
    const promptImages = collectPromptImages(options.messages, Boolean(threadId))
    if (promptImages.length > 0 && !modelInputModalities(selectedEntry).includes('image')) {
      throw llmError(`Remote Codex model "${options.model}" does not support image input.`, 'UNSUPPORTED_CONTENT')
    }
    const observed = mapping && observedThreadRequest(sessionId, threadId)
    const managed = sessionId && taskStatus(sessionId, target)?.managed
    if (managed && promptImages.length) throw new Error('Managed tasks currently require text input.')
    const steering = !managed && !promptImages.length && mapping && mapping.threadId === threadId &&
      mapping.serverId === target.serverId && await steerComposerText(
        { ...target, remotePath: cwd }, threadId, prompt, options.signal,
        observed ? async () => ({ request: observed, close() {} }) : undefined, stoppedId,
        process.env.DSH_REMOTE_CODEX_TRANSPORT === 'exec' ? undefined : mapping.pendingTurnId)
    if (steering === true) {
      const text = '已将指令发送到正在运行的远程轮次。'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const lease = await enterTask(sessionId, target, { signal: options.signal })
    if (managed) {
      let job
      try {
        job = await submitManaged(sessionId,target,{ threadId,prompt,model:selectedModel,
          effort:selectedEffort,permissions,signal:options.signal })
      } finally { lease.release() }
      if (job.phase === 'failed') throw new Error('托管任务未能启动，请检查会话中的环境配置和权限提示。')
      const text = '任务已提交到远端队列（' + job.id + '）。可以关闭客户端，重新打开此会话后会自动同步答复。'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    target = { ...target, remotePath: lease.cwd }
    let completed = false
    let remoteImages
    try {
      if (promptImages.length > 0) {
        let images
        try {
          images = await this.prepareCodexImages(options.model, promptImages, options.signal)
        } catch (error) {
          if (error?.code === 'UNSUPPORTED_CONTENT') throw error
          throw llmError(`Cannot prepare images for Remote Codex: ${error?.message || error}`, 'IMAGE_PREPARE_FAILED')
        }
        try {
          remoteImages = await uploadRemoteImages(target, images, { signal: options.signal })
        } catch (error) {
          throw llmError(error?.message || String(error), 'IMAGE_UPLOAD_FAILED')
        }
        for (const imagePath of remoteImages.paths) extraArgs.push('--image', imagePath)
      }
      const lineState = { exitCode: null, stderr: '', aborted: false, timedOut: false }
      const itemStates = new Map()
      let text = ''
      let reasoning = ''
      let textIndex = -1
      let reasoningIndex = -1
      let nextIndex = 0
      let textOpen = false
      let reasoningOpen = false
      let usage
      let failure = ''
      let failureCode = 'UNKNOWN'
      let lastErrorEvent = ''

      const activity = sessionActivity(ctx, sessionId, target)
      const prepareSteerImages = async references => {
        if (!modelInputModalities(selectedEntry).includes('image')) throw new Error('Image input unavailable.')
        const images = await this.prepareCodexImages(options.model, references, options.signal)
        return images.map(image => ({
          type: 'image', url: 'data:' + image.mediaType + ';base64,' + Buffer.from(image.data).toString('base64'),
        }))
      }
      const threads = this.threads
      async function* events() {
        const handled = yield* runAppTurn({
          target, sessionId, threadId, prompt, signal: options.signal,
          activity, prepareSteerImages, resumeTurnId: steering?.resumeTurnId,
          ctx,
          images: remoteImages?.paths, model: selectedModel, effort: selectedEffort, permissions,
          onThread(id) {
            threads.set(sessionId, id)
            return rememberRemoteTurn(sessionId, target, id)
          },
          onStarted(id, turnId) {
            // Failure to checkpoint must not detach a submitted turn.
            void rememberRemoteTurn(sessionId, target, id, turnId, true).catch(() => {})
          },
          onComplete(id, turnId) {
            if (text) return rememberRemoteTurn(sessionId, target, id, turnId)
          },
        })
        if (handled) {
          lineState.exitCode = 0
          return
        }
        options.signal?.throwIfAborted()
        if (target.mappingId) throw new Error('Mapped workspaces require Codex app-server with directory verification.')
        const command = await discoverCodexCommand(ctx, target)
        const script = buildCodexRemoteScript(target, command, { json: true, threadId, extraArgs })
        try {
          for await (const line of runSshLines(target, script, {
            signal: options.signal, timeoutMs: target.timeoutMs, input: prompt, state: lineState,
          })) {
            let event
            try { event = JSON.parse(line) } catch { continue }
            if (event?.item?.type === 'agent_message' || event?.item?.type === 'reasoning') {
              if (activity?.stage(event.item, event.type === 'item.completed')) continue
            }
            if (event?.type === 'turn.completed') {
              const reply = activity?.takeReply()
              if (reply) yield { type: 'item.completed', item: reply }
            }
            cliActivity(activity, event)
            yield event
          }
        } finally {
          activity?.finish('', lineState.aborted ? 'interrupted' : 'closed')
        }
      }
      try {
        for await (const event of events()) {
          if (event?.type === 'turn.interrupted') lineState.aborted = true
          if (!event || typeof event !== 'object') continue

          if (event.type === 'thread.started' && typeof event.thread_id === 'string' && event.thread_id) {
            if (sessionId) this.threads.set(sessionId, event.thread_id)
            continue
          }
          const question = questionText(event.item || event)
          if (question || event.type === 'item.updated' || event.type === 'item.completed') {
            const item = question
              ? { id: event.item?.id || event.id, type: 'agent_message', text: question }
              : event.item
            if (!item || typeof item !== 'object') continue
            const kind = item.type
            if (kind !== 'agent_message' && kind !== 'reasoning') continue
            const full = typeof item.text === 'string' ? item.text : ''
            if (!full) continue
            const itemId = typeof item.id === 'string' && item.id ? item.id : kind
            let entry = itemStates.get(itemId)
            if (!entry || entry.kind !== kind) {
              entry = { kind, emitted: '', fresh: true }
              itemStates.set(itemId, entry)
            }
            const delta = full.startsWith(entry.emitted) ? full.slice(entry.emitted.length) : full
            if (!delta) continue
            if (kind === 'reasoning') {
              if (!reasoningOpen) {
                reasoningIndex = nextIndex++
                reasoningOpen = true
                yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
              }
              reasoning += delta
              yield { type: 'reasoning-delta', index: reasoningIndex, text: delta }
            } else {
              if (!textOpen) {
                textIndex = nextIndex++
                textOpen = true
                yield { type: 'block-start', index: textIndex, blockType: 'text' }
              } else if (entry.fresh && text.length > 0 && !/\n$/.test(text)) {
                const separator = '\n\n'
                text += separator
                yield { type: 'text-delta', index: textIndex, text: separator }
              }
              text += delta
              yield { type: 'text-delta', index: textIndex, text: delta }
            }
            entry.emitted = full
            entry.fresh = false
            continue
          }
          if (event.type === 'turn.completed') {
            if (event.usage && typeof event.usage === 'object') usage = event.usage
            continue
          }
          if (event.type === 'turn.failed') {
            const message = event.error && typeof event.error.message === 'string' ? event.error.message : ''
            if (message) failure = message
            continue
          }
          if (event.type === 'error' && typeof event.message === 'string') {
            lastErrorEvent = event.message
          }
        }
      } catch (error) {
        failure = failure || String(error?.message || error)
      }

      const closeOpenBlocks = function* closeBlocks() {
        if (reasoningOpen) {
          reasoningOpen = false
          yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoning } }
        }
        if (textOpen) {
          textOpen = false
          yield { type: 'block-end', index: textIndex, block: { type: 'text', text } }
        }
      }

      if (options.signal?.aborted || lineState.aborted) {
        yield* closeOpenBlocks()
        if (target.mountSignal?.aborted) {
          throw new Error('Local mapping disconnected. Check the original files and remote turn before retrying.')
        }
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Remote Codex execution cancelled.', code: 'ABORTED' } } }
        return
      }

      if (lineState.timedOut) {
        failure = `Remote Codex timed out after ${target.timeoutMs} ms.`
      } else if (!failure && lineState.exitCode !== 0) {
        const stderrTail = String(lineState.stderr || '').trim().slice(-2000)
        failure = lastErrorEvent || stderrTail || `Remote Codex exited with code ${lineState.exitCode}.`
      } else if (!failure && !text) {
        failure = 'Remote Codex returned no assistant message.'
      }

      if (failure && isCodexThreadBusyFailure(failure)) {
        failure = `其他客户端正在运行远程 Codex 会话${threadId ? ' ' + threadId : ''}。可在那里继续操作，或等它释放线程后重试。`
        failureCode = 'CODEX_THREAD_BUSY'
      }

      yield* closeOpenBlocks()
      if (failure) {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: failure, code: failureCode } } }
        return
      }

      if (usage) {
        const input = Number(usage.input_tokens)
        const cached = Number(usage.cached_input_tokens)
        const output = Number(usage.output_tokens)
        if (Number.isFinite(input) || Number.isFinite(output)) {
          const inputTokens = Number.isFinite(input) ? Math.max(0, input - (Number.isFinite(cached) ? cached : 0)) : 0
          const outputTokens = Number.isFinite(output) ? output : 0
          yield {
            type: 'usage',
            usage: {
              inputTokens,
              outputTokens,
              ...(Number.isFinite(cached) ? { cacheReadTokens: cached } : {}),
              totalTokens: (Number.isFinite(input) ? input : 0) + outputTokens,
            },
          }
        }
      }
      completed = true
      yield { type: 'finish', reason: { kind: 'stop' } }
    } finally {
      lease.release(completed)
      if (remoteImages) await removeRemoteImages(target, remoteImages.dir)
    }
  }
}

