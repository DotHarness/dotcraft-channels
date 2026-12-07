import type { ChannelTurn, ChannelTurnOutcome, ChannelTurnUsage } from "@dotcraft/channel";

import { withReplyFooter } from "./card-builder.js";
import type { SentReplyCard } from "./card-sender.js";
import { errorMessage, logWarn, shortId } from "./logging.js";

export const WORKING_REACTION_EMOJI = "OnIt";

/** Sends from Turns this adapter never sees end (automations, queued Turns) must not pile up. */
const REMEMBERED_REPLIES = 256;

export interface ContextOccupancy {
  tokens: number;
  contextWindow: number;
}

export interface TurnMarksDeps {
  addReaction(messageId: string, emojiType: string): Promise<string>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
  updateCard(messageId: string, card: Record<string, unknown>): Promise<void>;
  readContext(threadId: string): Promise<ContextOccupancy | undefined>;
  footerEnabled(): boolean;
}

interface Mark {
  messageId: string;
  reaction: Promise<string>;
}

interface Reply {
  target: string;
  messageId: string;
  card: Record<string, unknown>;
}

export class FeishuTurnMarks {
  private readonly marks = new Map<string, Mark[]>();
  private readonly replies = new Map<string, Reply>();

  constructor(private readonly deps: TurnMarksDeps) {}

  accept(channelContext: string, messageId: string): void {
    const reaction = Promise.resolve().then(() => this.deps.addReaction(messageId, WORKING_REACTION_EMOJI)).catch((error) => {
      logWarn("turn.reaction_add_failed", { messageId: shortId(messageId), message: errorMessage(error) });
      return "";
    });
    this.marks.set(channelContext, [...(this.marks.get(channelContext) ?? []), { messageId, reaction }]);
  }

  private async release(channelContext: string): Promise<void> {
    const marks = this.marks.get(channelContext) ?? [];
    this.marks.delete(channelContext);
    await Promise.all(marks.map((mark) => this.unmark(mark)));
  }

  noteReply(target: string, last: SentReplyCard, metadata: Record<string, unknown>): void {
    const turnId = typeof metadata.turnId === "string" ? metadata.turnId : "";
    if (!turnId) return;
    this.replies.delete(turnId);
    this.replies.set(turnId, { target, messageId: last.messageId, card: last.card });
    while (this.replies.size > REMEMBERED_REPLIES) {
      const oldest = this.replies.keys().next().value;
      if (oldest === undefined) break;
      this.replies.delete(oldest);
    }
  }

  async end(turn: ChannelTurn, outcome: ChannelTurnOutcome): Promise<boolean> {
    const reply = this.replies.get(turn.turnId);
    this.replies.delete(turn.turnId);
    const answered = reply !== undefined && reply.target === turn.channelContext;
    const stamp = answered && outcome.status !== "disconnected" && this.deps.footerEnabled()
      ? this.stamp(turn, reply, outcome.usage)
      : Promise.resolve();
    await Promise.all([this.release(turn.channelContext), stamp]);
    return answered;
  }

  async stopAll(): Promise<void> {
    const contexts = [...this.marks.keys()];
    this.replies.clear();
    await Promise.all(contexts.map((context) => this.release(context)));
  }

  private async stamp(turn: ChannelTurn, reply: Reply, usage: ChannelTurnUsage | undefined): Promise<void> {
    try {
      const context = await this.deps.readContext(turn.threadId).catch(() => undefined);
      const footer = formatReplyFooter(usage, context);
      if (footer) await this.deps.updateCard(reply.messageId, withReplyFooter(reply.card, footer));
    } catch (error) {
      logWarn("turn.footer_failed", {
        threadId: shortId(turn.threadId),
        turnId: shortId(turn.turnId),
        message: errorMessage(error),
      });
    }
  }

  private async unmark(mark: Mark): Promise<void> {
    const reactionId = await mark.reaction;
    if (!reactionId) return;
    try {
      await this.deps.removeReaction(mark.messageId, reactionId);
    } catch (error) {
      logWarn("turn.reaction_remove_failed", { messageId: shortId(mark.messageId), message: errorMessage(error) });
    }
  }
}

export function formatReplyFooter(usage: ChannelTurnUsage | undefined, context: ContextOccupancy | undefined): string {
  const parts: string[] = [];
  if (usage?.model) parts.push(usage.reasoningEffort ? `${usage.model} ${usage.reasoningEffort}` : usage.model);
  if (context && context.contextWindow > 0) {
    parts.push(`context ${Math.min(100, Math.round((context.tokens * 100) / context.contextWindow))}%`);
  }
  if (usage?.inputTokens) parts.push(`cache ${Math.round((usage.cacheHitRate ?? 0) * 100)}%`);
  if (usage?.costUsd !== undefined) {
    parts.push(usage.costUsd > 0 && usage.costUsd < 0.01 ? "<$0.01" : `$${usage.costUsd.toFixed(2)}`);
  }
  return parts.join(" · ");
}
