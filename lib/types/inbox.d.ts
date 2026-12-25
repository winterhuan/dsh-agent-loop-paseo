/** Durable DSH-compatible agent inbox projection (`key: 'inbox'`, `stateVersion: 3`) and queue controller. */
import type { MessageId } from '@deepseek-ai/dsh-llm';
import type { Session, SessionEvent, UserMessage } from '@deepseek-ai/dsh-session';
import type { AgentEventDispatch, Inbox as InboxContract, InboxTarget, InboxWireState } from '@deepseek-ai/dsh-agent';
import { z } from 'zod';
declare const inboxStateSchema: z.ZodReadonly<z.ZodObject<{
    queues: z.ZodReadonly<z.ZodObject<{
        'next-turn': z.ZodReadonly<z.ZodArray<z.ZodCustom<UserMessage, UserMessage>>>;
        'next-step': z.ZodReadonly<z.ZodArray<z.ZodCustom<UserMessage, UserMessage>>>;
    }, z.core.$strip>>;
    claim: z.ZodReadonly<z.ZodObject<{
        pending: z.ZodReadonly<z.ZodArray<z.ZodCustom<UserMessage, UserMessage>>>;
        interrupted: z.ZodReadonly<z.ZodArray<z.ZodCustom<UserMessage, UserMessage>>>;
    }, z.core.$strip>>;
}, z.core.$strip>>;
/** Pending queues and unopened-step claims reconstructed from durable inbox splices. */
export type InboxProjectionState = z.infer<typeof inboxStateSchema>;
/** Session projection definition compatible with `@deepseek-ai/dsh-agent-loop`'s durable inbox contract. */
export declare const inboxProjectionDefinition: {
    key: "inbox";
    stateSchema: z.ZodReadonly<z.ZodObject<{
        queues: z.ZodReadonly<z.ZodObject<{
            'next-turn': z.ZodReadonly<z.ZodArray<z.ZodCustom<UserMessage, UserMessage>>>;
            'next-step': z.ZodReadonly<z.ZodArray<z.ZodCustom<UserMessage, UserMessage>>>;
        }, z.core.$strip>>;
        claim: z.ZodReadonly<z.ZodObject<{
            pending: z.ZodReadonly<z.ZodArray<z.ZodCustom<UserMessage, UserMessage>>>;
            interrupted: z.ZodReadonly<z.ZodArray<z.ZodCustom<UserMessage, UserMessage>>>;
        }, z.core.$strip>>;
    }, z.core.$strip>>;
    init: () => InboxProjectionState;
    apply(state: InboxProjectionState, event: SessionEvent): InboxProjectionState;
    wire: {
        viewSchema: z.ZodType<InboxWireState, unknown, z.core.$ZodTypeInternals<InboxWireState, unknown>>;
        view: ({ queues }: NoInfer<Readonly<{
            queues: Readonly<{
                'next-turn': readonly UserMessage[];
                'next-step': readonly UserMessage[];
            }>;
            claim: Readonly<{
                pending: readonly UserMessage[];
                interrupted: readonly UserMessage[];
            }>;
        }>>) => InboxWireState;
    };
    stateVersion: number;
};
/** Durable DSH-owned agent inbox controller shared by {@link PaseoAgent}. */
export declare class PaseoInbox implements InboxContract {
    private readonly readState;
    private readonly session;
    private readonly dispatch;
    private claimDiscarded;
    constructor(readState: () => InboxProjectionState, session: Session, dispatch: AgentEventDispatch);
    get nextTurn(): readonly UserMessage[];
    get nextStep(): readonly UserMessage[];
    /** Whether either pending queue holds messages. */
    get hasPending(): boolean;
    /** Return claims from an unopened step to `next-turn` head unless explicitly cleared. */
    returnClaims(): void;
    /** Restore claims left behind by a previously interrupted turn on resume. */
    restoreInterrupted(): void;
    private returnClaim;
    clear(): void;
    /**
     * Claim next-step messages and optionally the head of `next-turn` for one turn/step boundary.
     * @param target - Boundary to drain (`next-turn` drains `next-step` plus one queued turn).
     * @param turn - Turn number claiming these messages.
     * @returns Ordered batch of claimed messages.
     */
    claim(target: InboxTarget, turn: number): UserMessage[];
    append(target: InboxTarget, message: UserMessage): void;
    prepend(target: InboxTarget, message: UserMessage): void;
    replace(messageId: MessageId, newMessage: UserMessage): boolean;
    remove(messageId: MessageId): boolean;
    splice(target: InboxTarget, start: number, deleteCount: number, inserted: UserMessage[]): UserMessage[];
    private mutate;
}
export {};
//# sourceMappingURL=inbox.d.ts.map