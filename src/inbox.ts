/** Durable DSH-compatible agent inbox projection (`key: 'inbox'`, `stateVersion: 3`) and queue controller. */
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { Session, SessionEvent, SessionEventMap, UserMessage } from '@deepseek-ai/dsh-session'
import type {
  AgentEventDispatch,
  Inbox as InboxContract,
  InboxState,
  InboxTarget,
  InboxWireState,
} from '@deepseek-ai/dsh-agent'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { isJsonValue } from '@deepseek-ai/dsh-util-values'
import { z } from 'zod'

const userMessagesSchema = z.array(z.custom<UserMessage>(
  value => typeof value === 'object' && value !== null && typeof Reflect.get(value, 'id') === 'string',
)).readonly()

const inboxProjectionSchema = z.object({
  'next-turn': userMessagesSchema,
  'next-step': userMessagesSchema,
}).readonly()

const inboxClaimSchema = z.object({
  pending: userMessagesSchema,
  interrupted: userMessagesSchema,
}).readonly()

const inboxStateSchema = z.object({
  queues: inboxProjectionSchema,
  claim: inboxClaimSchema,
}).readonly()

const wireMessagesSchema = z.array(z.custom<JsonValue>(value => isJsonValue(value))).readonly()

const inboxWireStateSchema: z.ZodType<InboxWireState> = z.object({
  'next-turn': wireMessagesSchema,
  'next-step': wireMessagesSchema,
}).readonly()

/** Pending queues and unopened-step claims reconstructed from durable inbox splices. */
export type InboxProjectionState = z.infer<typeof inboxStateSchema>

type InboxSplice = SessionEventMap['agent/inbox/spliced']

function spliceQueue(inbox: InboxState, splice: InboxSplice, removedCount: number) {
  const { target, start, inserted } = splice
  const queue = inbox[target].slice()
  const removed = queue.splice(start, removedCount, ...inserted)
  const queues: InboxState = { ...inbox, [target]: queue }
  const ids = new Set<MessageId>()
  for (const pending of [queues['next-turn'], queues['next-step']]) {
    for (const { id } of pending) {
      if (ids.has(id)) throw new Error(`message "${id}" is already pending`)
      ids.add(id)
    }
  }
  return { queues, removed }
}

function foldInboxSplice(state: InboxProjectionState, event: SessionEvent<'agent/inbox/spliced'>): InboxProjectionState {
  const { data: splice, seq } = event
  try {
    const { start, target, inserted, outcome } = splice
    const removedCount = splice.removedCount ?? 0
    const length = state.queues[target].length
    if (!Number.isSafeInteger(start) || start < 0 || start > length
      || !Number.isSafeInteger(removedCount) || removedCount < 0 || start + removedCount > length) {
      throw new Error('invalid inbox splice')
    }
    const { queues, removed } = spliceQueue(state.queues, splice, removedCount)
    if (removed.length === 0) return { ...state, queues }
    const { claim } = state
    if (outcome !== 'canceled') {
      return { queues, claim: { ...claim, pending: [...claim.pending, ...removed] } }
    }
    const discarded = new Set(removed.map(message => message.id))
    for (const { id } of inserted) discarded.delete(id)
    const keep = (message: UserMessage) => !discarded.has(message.id)
    return { queues, claim: { pending: claim.pending.filter(keep), interrupted: claim.interrupted.filter(keep) } }
  } catch (error: unknown) {
    throw new Error(`invalid persisted inbox splice at session seq ${seq}`, { cause: error })
  }
}

function toWireList(list: readonly UserMessage[]): readonly JsonValue[] {
  return list.map(item => z.json().parse(JSON.parse(JSON.stringify(item))))
}

/** Session projection definition compatible with `@deepseek-ai/dsh-agent-loop`'s durable inbox contract. */
export const inboxProjectionDefinition = {
  key: 'inbox',
  stateSchema: inboxStateSchema,
  init: (): InboxProjectionState => ({
    queues: { 'next-turn': [], 'next-step': [] },
    claim: { pending: [], interrupted: [] },
  }),
  apply(state: InboxProjectionState, event): InboxProjectionState {
    switch (event.type) {
      case 'agent/inbox/spliced':
        return foldInboxSplice(state, event)
      case 'step/start':
        if (state.claim.pending.length === 0) return state
        return { ...state, claim: { ...state.claim, pending: [] } }
      case 'turn/end': {
        const { pending, interrupted } = state.claim
        if (pending.length === 0 && interrupted.length === 0) return state
        return { ...state, claim: { pending: [], interrupted: event.data.reason.kind === 'interrupted' ? pending : [] } }
      }
      case 'session/end-seed': {
        const { pending, interrupted } = state.claim
        if (event.data.inherited !== true || (pending.length === 0 && interrupted.length === 0)) return state
        return { ...state, claim: { pending: [], interrupted: [] } }
      }
      default:
        return state
    }
  },
  wire: {
    viewSchema: inboxWireStateSchema,
    view: ({ queues }): InboxWireState => ({
      'next-turn': toWireList(queues['next-turn']),
      'next-step': toWireList(queues['next-step']),
    }),
  },
  stateVersion: 3,
} satisfies ProjectionDefinition<'inbox', InboxProjectionState>

/** Durable DSH-owned agent inbox controller shared by {@link PaseoAgent}. */
export class PaseoInbox implements InboxContract {
  private claimDiscarded = false

  constructor(
    private readonly readState: () => InboxProjectionState,
    private readonly session: Session,
    private readonly dispatch: AgentEventDispatch,
  ) {}

  get nextTurn(): readonly UserMessage[] {
    return this.readState().queues['next-turn']
  }

  get nextStep(): readonly UserMessage[] {
    return this.readState().queues['next-step']
  }

  /** Whether either pending queue holds messages. */
  get hasPending(): boolean {
    const { queues } = this.readState()
    return queues['next-turn'].length > 0 || queues['next-step'].length > 0
  }

  /** Return claims from an unopened step to `next-turn` head unless explicitly cleared. */
  returnClaims(): void {
    if (!this.claimDiscarded) this.returnClaim('pending')
  }

  /** Restore claims left behind by a previously interrupted turn on resume. */
  restoreInterrupted(): void {
    this.returnClaim('interrupted')
  }

  private returnClaim(source: keyof InboxProjectionState['claim']): void {
    const state = this.readState()
    const claims = state.claim[source]
    if (claims.length === 0) return
    const queued = new Set([...state.queues['next-turn'], ...state.queues['next-step']].map(message => message.id))
    const missing = claims.filter(message => !queued.has(message.id))
    if (missing.length > 0) this.splice('next-turn', 0, 0, missing)
  }

  clear(): void {
    this.claimDiscarded = true
    this.splice('next-step', 0, this.nextStep.length, [])
    this.splice('next-turn', 0, this.nextTurn.length, [])
  }

  /**
   * Claim next-step messages and optionally the head of `next-turn` for one turn/step boundary.
   * @param target - Boundary to drain (`next-turn` drains `next-step` plus one queued turn).
   * @param turn - Turn number claiming these messages.
   * @returns Ordered batch of claimed messages.
   */
  claim(target: InboxTarget, turn: number): UserMessage[] {
    this.claimDiscarded = false
    const claimed = this.mutate('next-step', 0, this.nextStep.length, [], false)
    if (target === 'next-turn') claimed.push(...this.mutate('next-turn', 0, 1, [], false))
    for (const message of claimed) this.dispatch.emit('agent/inbox/claimed', { message, turn })
    return claimed
  }

  append(target: InboxTarget, message: UserMessage): void {
    this.splice(target, this.readState().queues[target].length, 0, [message])
  }

  prepend(target: InboxTarget, message: UserMessage): void {
    this.splice(target, 0, 0, [message])
  }

  replace(messageId: MessageId, newMessage: UserMessage): boolean {
    for (const target of ['next-step', 'next-turn'] as const) {
      const idx = this.readState().queues[target].findIndex(item => item.id === messageId)
      if (idx >= 0) {
        this.splice(target, idx, 1, [newMessage])
        return true
      }
    }
    return false
  }

  remove(messageId: MessageId): boolean {
    for (const target of ['next-step', 'next-turn'] as const) {
      const idx = this.readState().queues[target].findIndex(item => item.id === messageId)
      if (idx >= 0) {
        this.splice(target, idx, 1, [])
        return true
      }
    }
    return false
  }

  splice(target: InboxTarget, start: number, deleteCount: number, inserted: UserMessage[]): UserMessage[] {
    return this.mutate(target, start, deleteCount, inserted, true)
  }

  private mutate(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
    isCancel: boolean,
  ): UserMessage[] {
    const queue = this.readState().queues[target]
    const normStart = start < 0 ? Math.max(0, queue.length + start) : Math.min(start, queue.length)
    const normDelete = Math.max(0, Math.min(deleteCount, queue.length - normStart))
    if (normDelete === 0 && inserted.length === 0) return []
    const removed = queue.slice(normStart, normStart + normDelete)
    this.session.append('agent/inbox/spliced', {
      target,
      start: normStart,
      ...(normDelete > 0 ? { removedCount: normDelete } : {}),
      inserted,
      ...(isCancel && normDelete > 0 ? { outcome: 'canceled' as const } : {}),
    })
    if (isCancel) {
      for (const message of removed) {
        if (!inserted.some(item => item.id === message.id)) {
          this.dispatch.emit('agent/inbox/discarded', { message })
        }
      }
    }
    for (const message of inserted) {
      this.dispatch.emit('agent/inbox/inserted', { message })
    }
    return removed
  }
}
