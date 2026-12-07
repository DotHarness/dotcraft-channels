import assert from "node:assert/strict";
import test from "node:test";

import type { ChannelTurn } from "@dotcraft/channel";

import { FeishuTurnMarks, type TurnMarksDeps } from "./turn-marks.js";

const turn: ChannelTurn = { threadId: "thread-1", turnId: "turn-1", channelContext: "group:oc_1" };
const replyCard = { schema: "2.0", body: { elements: [{ tag: "markdown", content: "answer" }] } };

function harness(overrides: Partial<TurnMarksDeps> = {}) {
  const calls: string[] = [];
  const updated: Array<{ messageId: string; card: Record<string, unknown> }> = [];
  const deps: TurnMarksDeps = {
    async addReaction(messageId, emojiType) {
      calls.push(`add:${messageId}:${emojiType}`);
      return `r-${messageId}`;
    },
    async removeReaction(messageId, reactionId) {
      calls.push(`remove:${messageId}:${reactionId}`);
    },
    async updateCard(messageId, card) {
      updated.push({ messageId, card });
    },
    async readContext() {
      return { tokens: 10_000, contextWindow: 100_000 };
    },
    footerEnabled: () => true,
    ...overrides,
  };
  return { marks: new FeishuTurnMarks(deps), calls, updated };
}

function footerOf(card: Record<string, unknown>): unknown {
  const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
  return elements[elements.length - 1];
}

test("a Turn ending removes its conversation's working reactions and stamps its last reply", async () => {
  const { marks, calls, updated } = harness();
  marks.accept(turn.channelContext, "om_1");
  marks.accept(turn.channelContext, "om_2");
  marks.accept("group:oc_other", "om_3");
  marks.noteReply(turn.channelContext, { messageId: "om_reply_1", chatId: "oc_1", card: replyCard }, { turnId: "turn-1" });
  marks.noteReply(turn.channelContext, { messageId: "om_reply_2", chatId: "oc_1", card: replyCard }, { turnId: "turn-1" });

  const answered = await marks.end(turn, {
    status: "completed",
    usage: { model: "example-model", reasoningEffort: "xhigh", inputTokens: 1000, cacheHitRate: 0.98, costUsd: 0.08 },
  });

  assert.equal(answered, true);
  assert.deepEqual(calls, [
    "add:om_1:OnIt",
    "add:om_2:OnIt",
    "add:om_3:OnIt",
    "remove:om_1:r-om_1",
    "remove:om_2:r-om_2",
  ]);
  assert.equal(updated.length, 1);
  assert.equal(updated[0]?.messageId, "om_reply_2");
  assert.deepEqual(footerOf(updated[0]!.card), {
    tag: "markdown",
    content: '<font color="grey">example-model xhigh · context 10% · cache 98% · $0.08</font>',
    text_size: "notation",
  });
});

test("a Turn that did not answer its own chat gets no footer", async () => {
  const { marks, updated } = harness();
  marks.noteReply("dm:ou_someone", { messageId: "om_elsewhere", chatId: "oc_9", card: replyCard }, { turnId: "turn-1" });
  assert.equal(await marks.end(turn, { status: "failed", error: "boom" }), false);

  const silent = harness();
  assert.equal(await silent.marks.end(turn, { status: "completed" }), false);
  assert.equal(updated.length + silent.updated.length, 0);
});

test("the footer is left off when turned off", async () => {
  const { marks, updated } = harness({ footerEnabled: () => false });
  marks.noteReply(turn.channelContext, { messageId: "om_reply", chatId: "oc_1", card: replyCard }, { turnId: "turn-1" });
  assert.equal(await marks.end(turn, { status: "completed", usage: { model: "m" } }), true);
  assert.equal(updated.length, 0);
});
