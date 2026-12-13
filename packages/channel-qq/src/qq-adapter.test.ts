import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  APPROVAL_REPLY_PENDING_NOTICE,
  APPROVAL_REPLY_TIMEOUT_NOTICE,
  type ApprovalReplyTracker,
  type InputPart,
} from "@dotcraft/channel";

import { QQPermissionService } from "./permission.js";
import { QQAdapter } from "./qq-adapter.js";
import { channelContextForQQEvent, parseQQTarget } from "./target.js";
import type { OneBotMessageEvent } from "./onebot.js";

test("QQ permissions, targets, and channel contexts follow native QQ semantics", () => {
  const permissions = new QQPermissionService({
    adminUsers: [1],
    whitelistedUsers: [2],
    whitelistedGroups: [10],
  });

  assert.equal(permissions.getUserRole(1), "admin");
  assert.equal(permissions.getUserRole(2), "user");
  assert.equal(permissions.getUserRole(3, 10), "user");
  assert.equal(permissions.getUserRole(3, 11), "unauthorized");

  assert.deepEqual(parseQQTarget("group:123"), { kind: "group", id: "123" });
  assert.deepEqual(parseQQTarget("user:456"), { kind: "user", id: "456" });
  assert.deepEqual(parseQQTarget("789"), { kind: "user", id: "789" });
  assert.equal(parseQQTarget("group:abc"), null);
  assert.equal(channelContextForQQEvent(true, 123, 456), "group:123");
  assert.equal(channelContextForQQEvent(false, undefined, 456), "user:456");
});

test("QQAdapter uses group thread identity and real sender context", async () => {
  const groupOpts = await captureHandleMessageOptions({
    post_type: "message",
    message_type: "group",
    user_id: 456,
    group_id: 123,
    sender: { card: "Alice" },
    message: [{ type: "text", data: { text: "hello" } }],
  });

  assert.equal(groupOpts.userId, "group:123");
  assert.equal(groupOpts.channelContext, "group:123");
  assert.deepEqual(groupOpts.sender, {
    senderId: "456",
    senderName: "Alice",
    senderRole: "admin",
    groupId: "group:123",
  });
  assert.equal(groupOpts.omitSenderGroupId, false);
  assert.equal(groupOpts.directTarget, "user:456");

  const privateOpts = await captureHandleMessageOptions({
    post_type: "message",
    message_type: "private",
    user_id: 456,
    sender: { nickname: "Alice" },
    message: [{ type: "text", data: { text: "hello" } }],
  });

  assert.equal(privateOpts.userId, "456");
  assert.equal(privateOpts.channelContext, "user:456");
  assert.deepEqual(privateOpts.sender, {
    senderId: "456",
    senderName: "Alice",
    senderRole: "admin",
  });
  assert.equal(privateOpts.omitSenderGroupId, true);
  assert.equal(privateOpts.directTarget, "user:456");
});

test("QQAdapter forwards whitelisted senders as users and drops unauthorized senders", async () => {
  const adapter = new QQAdapter() as unknown as {
    permission: QQPermissionService;
    requireMentionInGroups: boolean;
    handleMessage: (opts: Record<string, unknown>) => Promise<void>;
    handleOneBotMessage: (evt: OneBotMessageEvent) => Promise<void>;
  };
  const forwarded: Record<string, unknown>[] = [];
  adapter.permission = new QQPermissionService({ adminUsers: [1], whitelistedUsers: [2] });
  adapter.requireMentionInGroups = false;
  adapter.handleMessage = async (opts) => {
    forwarded.push(opts);
  };
  const privateText = (userId: number): OneBotMessageEvent => ({
    post_type: "message",
    message_type: "private",
    user_id: userId,
    message: [{ type: "text", data: { text: "hello" } }],
  });

  await adapter.handleOneBotMessage(privateText(1));
  await adapter.handleOneBotMessage(privateText(2));
  await adapter.handleOneBotMessage(privateText(3));

  assert.deepEqual(
    forwarded.map((opts) => (opts.sender as Record<string, unknown>).senderRole),
    ["admin", "user"],
  );
});

type ApprovalTestAdapter = {
  context: { craftPath: string };
  client: { commandList: () => Promise<Record<string, unknown>[]> };
  oneBot: { sendAction: (action: Record<string, unknown>) => Promise<Record<string, unknown>> } | null;
  permission: QQPermissionService;
  approvalTimeoutMs: number;
  threadContextMap: Map<string, string>;
  approvalReplies: ApprovalReplyTracker;
  handleMessage: (opts: Record<string, unknown>) => Promise<void>;
  handleOneBotMessage: (evt: OneBotMessageEvent) => Promise<void>;
  onApprovalRequest: (request: Record<string, unknown>) => Promise<string>;
};

function createApprovalTestAdapter(): {
  adapter: ApprovalTestAdapter;
  sentTexts: string[];
  forwarded: Record<string, unknown>[];
} {
  const adapter = new QQAdapter() as unknown as ApprovalTestAdapter;
  const sentTexts: string[] = [];
  const forwarded: Record<string, unknown>[] = [];
  adapter.oneBot = {
    sendAction: async (action) => {
      const params = action.params as { message: Array<{ type: string; data: { text?: string } }> };
      sentTexts.push(params.message.filter((segment) => segment.type === "text").map((segment) => segment.data.text).join("").trim());
      return { status: "ok", retcode: 0 };
    },
  };
  adapter.permission = new QQPermissionService({ adminUsers: [10, 20, 456, 789] });
  adapter.client.commandList = async () => [{ name: "/new", aliases: [] }];
  adapter.handleMessage = async (opts) => {
    forwarded.push(opts);
  };
  return { adapter, sentTexts, forwarded };
}

function groupText(userId: number, groupId: number, text: string, mentionSelf = false): OneBotMessageEvent {
  return {
    post_type: "message",
    message_type: "group",
    user_id: userId,
    group_id: groupId,
    self_id: 999,
    message: [
      ...(mentionSelf ? [{ type: "at", data: { qq: "999" } }] : []),
      { type: "text", data: { text } },
    ],
  };
}

test("a mentioned reply attaches the quoted images in order and keeps the question when one download fails", async (t) => {
  const { adapter, forwarded } = createApprovalTestAdapter();
  const craftPath = await mkdtemp(join(tmpdir(), "dotcraft-qq-quote-"));
  t.after(() => rm(craftPath, { recursive: true, force: true }));
  adapter.context = { craftPath };
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const download = t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("expired")) throw new Error(url);
    return new Response(url.endsWith("first") ? gif : png);
  });
  const actions: unknown[] = [];
  let groupId: number | undefined = 123;
  adapter.oneBot = {
    async sendAction(action) {
      actions.push(action);
      return {
        status: "ok",
        data: {
          message_id: 42, message_type: "group", group_id: groupId, sender: { nickname: "Bob" },
          message: [
            { type: "text", data: { text: "screenshots" } },
            ...["first", "expired", "last"].map((id) => ({ type: "image", data: { url: "https://media.example.invalid/" + id } })),
          ],
        },
      };
    },
  };
  const message = groupText(456, 123, "what changed?");
  assert.ok(Array.isArray(message.message));
  message.message.unshift({ type: "reply", data: { id: "42" } });
  await adapter.handleOneBotMessage(message);
  assert.deepEqual(actions, []);
  message.message.splice(1, 0, { type: "at", data: { qq: "999" } });
  await adapter.handleOneBotMessage(message);
  assert.deepEqual(actions, [{ action: "get_msg", params: { message_id: 42 } }]);
  const parts = forwarded[0].inputParts as InputPart[];
  assert.deepEqual(parts.map((part) => part.type), ["text", "localImage", "localImage", "text"]);
  assert.match(String(parts[0].text), /Bob.*\n> screenshots\[image\]\[image\]\[image\]/);
  assert.deepEqual(await readFile(String(parts[1].path)), gif);
  assert.deepEqual(await readFile(String(parts[2].path)), png);
  assert.equal(parts[3].text, "what changed?");
  assert.doesNotMatch(JSON.stringify(parts), /example\.invalid/);

  groupId = undefined;
  await adapter.handleOneBotMessage(message);
  const fallback = forwarded[1].inputParts as InputPart[];
  assert.deepEqual(fallback, [parts[0], parts[3]]);
  groupId = 321;
  await adapter.handleOneBotMessage(message);
  assert.deepEqual(forwarded[2].inputParts, [parts[3]]);
  assert.equal(download.mock.callCount(), 3);

  groupId = 123;
  message.message.pop();
  await adapter.handleOneBotMessage(message);
  const mentionOnly = forwarded[3].inputParts as InputPart[];
  assert.deepEqual(mentionOnly.map((part) => part.type), ["text", "localImage", "localImage"]);
});

test("QQAdapter resolves approvals only for the matching sender and chat", async () => {
  const { adapter, forwarded } = createApprovalTestAdapter();
  const first = adapter.approvalReplies.wait("req-1", { channelContext: "group:1", userId: "10" }, 10_000);
  const second = adapter.approvalReplies.wait("req-2", { channelContext: "group:2", userId: "20" }, 10_000);

  await adapter.handleOneBotMessage(groupText(10, 2, "yes"));
  await adapter.handleOneBotMessage(groupText(20, 2, "/yes"));
  assert.equal(await second, "accept");
  assert.deepEqual(forwarded, []);

  adapter.approvalReplies.resolveAll("cancel");
  assert.equal(await first, "cancel");
});

test("QQAdapter holds the approver's messages except commands while an approval is pending", async () => {
  const { adapter, sentTexts, forwarded } = createApprovalTestAdapter();
  const decision = adapter.approvalReplies.wait("req-1", { channelContext: "group:123", userId: "456" }, 10_000);

  await adapter.handleOneBotMessage(groupText(456, 123, "/new", true));
  await adapter.handleOneBotMessage(groupText(456, 123, "chatting with friends", true));
  await adapter.handleOneBotMessage(groupText(789, 123, "hello bot", true));

  assert.deepEqual(sentTexts, [APPROVAL_REPLY_PENDING_NOTICE]);
  assert.deepEqual(forwarded.map((opts) => opts.text), ["/new", "hello bot"]);

  await adapter.handleOneBotMessage(groupText(456, 123, "/no"));
  assert.equal(await decision, "decline");
});

test("QQAdapter tells the approver when an approval times out", async () => {
  const { adapter, sentTexts } = createApprovalTestAdapter();
  adapter.approvalTimeoutMs = 5;
  adapter.threadContextMap.set("thread-1", "user:42");

  const decision = await adapter.onApprovalRequest({
    threadId: "thread-1",
    requestId: "req-1",
    approvalType: "shell",
    operation: "rm -rf build",
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(decision, "cancel");
  assert.equal(sentTexts.length, 2);
  assert.match(sentTexts[0] ?? "", /rm -rf build/);
  assert.equal(sentTexts[1], APPROVAL_REPLY_TIMEOUT_NOTICE);
});

test("QQAdapter consumes pending user-input replies before group mention gating", async () => {
  type PendingUserInput = {
    channelContext: string;
    userId: string;
    request: Record<string, unknown>;
    resolve: (response: Record<string, unknown>) => void;
  };
  const adapter = new QQAdapter() as unknown as {
    pendingUserInputs: Map<string, PendingUserInput>;
    handleOneBotMessage: (evt: OneBotMessageEvent) => Promise<void>;
  };
  const resolved: Record<string, unknown>[] = [];
  adapter.pendingUserInputs.set("req-1", {
    channelContext: "group:123",
    userId: "456",
    request: {
      requestId: "req-1",
      questions: [
        {
          id: "mode",
          header: "Pick a mode",
          question: "Which mode?",
          options: [{ label: "Auto" }, { label: "Manual" }],
        },
      ],
    },
    resolve: (response) => resolved.push(response),
  });

  await adapter.handleOneBotMessage({
    post_type: "message",
    message_type: "group",
    user_id: 456,
    group_id: 123,
    self_id: 999,
    message: [{ type: "text", data: { text: "2" } }],
  });

  assert.deepEqual(resolved, [{ answers: { mode: { answers: ["Manual"] } } }]);
  assert.equal(adapter.pendingUserInputs.size, 0);
});

async function captureHandleMessageOptions(evt: OneBotMessageEvent): Promise<Record<string, unknown>> {
  const adapter = new QQAdapter() as unknown as {
    permission: QQPermissionService;
    requireMentionInGroups: boolean;
    handleMessage: (opts: Record<string, unknown>) => Promise<void>;
    handleOneBotMessage: (evt: OneBotMessageEvent) => Promise<void>;
  };
  let captured: Record<string, unknown> | null = null;
  adapter.permission = new QQPermissionService({ adminUsers: [456, 789] });
  adapter.requireMentionInGroups = false;
  adapter.handleMessage = async (opts: Record<string, unknown>) => {
    captured = opts;
  };

  await adapter.handleOneBotMessage(evt);

  assert.ok(captured);
  return captured;
}

test("QQAdapter marks forwarded messages with the ack reaction and forwards even when it fails", async () => {
  const adapter = new QQAdapter() as unknown as {
    oneBot: { sendAction: (action: Record<string, unknown>) => Promise<Record<string, unknown>> } | null;
    permission: QQPermissionService;
    ackReactionEmoji: string;
    handleMessage: (opts: Record<string, unknown>) => Promise<void>;
    handleOneBotMessage: (evt: OneBotMessageEvent) => Promise<void>;
  };
  const events: string[] = [];
  let failure: "none" | "retcode" | "throw" = "none";
  adapter.oneBot = {
    sendAction: async (action) => {
      events.push(`${action.action}:${JSON.stringify(action.params)}`);
      if (failure === "throw") throw new Error("not supported");
      return failure === "retcode" ? { status: "failed", retcode: 1200 } : { status: "ok", retcode: 0 };
    },
  };
  adapter.permission = new QQPermissionService({ adminUsers: [456] });
  adapter.handleMessage = async () => {
    events.push("forwarded");
  };
  const privateText = (messageId: number): OneBotMessageEvent => ({
    post_type: "message",
    message_type: "private",
    message_id: messageId,
    user_id: 456,
    message: [{ type: "text", data: { text: "hello" } }],
  });

  await adapter.handleOneBotMessage(privateText(1));
  failure = "retcode";
  await adapter.handleOneBotMessage(privateText(2));
  failure = "throw";
  await adapter.handleOneBotMessage(privateText(3));
  adapter.ackReactionEmoji = "GLANCE";
  await adapter.handleOneBotMessage(privateText(4));

  assert.deepEqual(events, [
    'set_msg_emoji_like:{"message_id":1,"emoji_id":"128064","set":true}',
    "forwarded",
    'set_msg_emoji_like:{"message_id":2,"emoji_id":"128064","set":true}',
    "forwarded",
    'set_msg_emoji_like:{"message_id":3,"emoji_id":"128064","set":true}',
    "forwarded",
    "forwarded",
  ]);
});
