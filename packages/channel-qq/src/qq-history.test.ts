import assert from "node:assert/strict";
import test from "node:test";

import type { OneBotAction, OneBotActionResponse } from "./onebot.js";
import { QQAdapter } from "./qq-adapter.js";
import { resolveQuote } from "./qq-history.js";

function callHistory(
  server: Pick<ReturnType<typeof fakeServer>, "sendAction"> | null,
  args: unknown,
  channelContext = "group:123",
  selfId = "9",
) {
  const adapter = new QQAdapter();
  Object.assign(adapter, { oneBot: server, selfId });
  return adapter["onToolCall"]({ tool: "QQReadHistory", arguments: args, context: { channelContext } });
}

function fakeServer(responses: Record<string, OneBotActionResponse>) {
  const actions: OneBotAction[] = [];
  return {
    actions,
    async sendAction(action: OneBotAction): Promise<OneBotActionResponse> {
      actions.push(action);
      return responses[action.action] ?? { status: "failed", retcode: 1404, wording: "unsupported action" };
    },
  };
}

test("QQ history pages backwards from the cursor and marks the bot's own messages", async () => {
  const server = fakeServer({
    get_group_msg_history: {
      status: "ok",
      retcode: 0,
      data: {
        messages: [
          { message_id: 3, message_seq: 30, user_id: 7, time: 1_700_000_030, sender: { card: "Carol" }, message: [{ type: "text", data: { text: "third" } }] },
          { message_id: 2, message_seq: 20, user_id: 9, time: 1_700_000_020, message: [{ type: "text", data: { text: "second" } }] },
          { message_id: 1, message_seq: 10, user_id: 42, time: 1_700_000_010, sender: { nickname: "Bot" }, message: [{ type: "text", data: { text: "first" } }] },
        ],
      },
    },
  });

  const result = await callHistory(server, { limit: 3 }, "group:123", "42");
  assert.equal(result.success, true);
  const page = result.structuredResult;
  assert.match(result.contentItems[0].text, /first.*second.*third.*before=10/s);
  assert.deepEqual(server.actions[0], {
    action: "get_group_msg_history",
    params: { group_id: 123, count: 3 },
  });
  assert.deepEqual(page.messages.map((message) => message.text), ["first", "second", "third"]);
  assert.equal(page.messages[0].fromBot, true);
  assert.equal(page.messages[1].fromBot, undefined);
  assert.equal(page.before, "10");

  const previous = await callHistory(server, { limit: 3, before: "10" }, "group:123", "42");
  assert.equal(previous.success, true);
  const older = previous.structuredResult;
  assert.deepEqual(server.actions[1]?.params, {
    group_id: 123,
    count: 4,
    message_seq: 10,
    reverse_order: true,
  });
  assert.equal(older.messages.length, 2);
  assert.equal(older.before, undefined);
});

test("QQReadHistory routes only to the current chat and rejects missing context or overrides", async () => {
  const server = fakeServer({ get_friend_msg_history: { status: "ok", data: { messages: [] } } });
  const adapter = new QQAdapter();
  Object.assign(adapter, { oneBot: server });
  const [tool] = adapter["getChannelTools"]();
  assert.equal(tool.name, "QQReadHistory");
  assert.equal(tool.requiresChatContext, true);
  const request = { tool: tool.name, arguments: {}, context: { channelContext: "user:88", groupId: "group:123" } };
  for (const invalid of [
    { ...request, context: { groupId: "group:123", senderId: "88" } },
    { ...request, arguments: { target: "group:123", imageMessageId: "42" } },
  ]) {
    const result = await adapter["onToolCall"](invalid);
    assert.equal(result.success, false);
    assert.ok(result.errorCode && result.errorMessage);
  }
  assert.equal(server.actions.length, 0);
  const result = await adapter["onToolCall"](request);
  assert.equal(result.success, true);
  assert.deepEqual(result.structuredResult, { messages: [] });
  assert.ok(result.contentItems[0].text);
  assert.deepEqual(server.actions, [{ action: "get_friend_msg_history", params: { user_id: 88, count: 20 } }]);
});

test("QQReadHistory validates paging and image arguments before contacting OneBot", async () => {
  const server = fakeServer({});
  for (const args of [
    { limit: 0 }, { limit: 51 }, { before: "abc" }, { imageIndex: 1 },
    { imageMessageId: "abc" }, { ...selection, before: "1" }, { ...selection, imageIndex: 0 },
  ]) {
    const result = await callHistory(server, args);
    assert.equal(result.success, false);
    assert.ok(result.errorCode && result.errorMessage);
  }
  assert.equal(server.actions.length, 0);
});

test("QQReadHistory fails on disconnected, malformed or wrong-chat history without exposing client errors", async () => {
  for (const server of [
    null,
    { async sendAction(): Promise<never> { throw new Error("upstream detail"); } },
    fakeServer({ get_group_msg_history: { status: "ok", data: {} } }),
    fakeServer({ get_group_msg_history: { status: "ok", data: { messages: [{ ...groupImage, group_id: 321 }] } } }),
  ]) {
    const result = await callHistory(server, {});
    assert.equal(result.success, false);
    assert.equal(result.errorCode, "HistoryUnavailable");
    assert.doesNotMatch(JSON.stringify(result), /upstream detail/);
  }
});

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
const url = "https://media.example.invalid/selected";
const selection = { imageMessageId: "-42" };
const groupImage = {
  message_type: "group", group_id: 123, user_id: 7, message_id: -42,
  message: [{ type: "image", data: { url } }],
};

test("QQ pages without downloads and resolves only the requested image via get_image", async (t) => {
  const download = t.mock.method(globalThis, "fetch", async () => new Response(png));
  const event = {
    ...groupImage,
    message: [
      { type: "image", data: { url: "https://media.example.invalid/first" } },
      { type: "text", data: { text: " between " } },
      { type: "image", data: { file: "second.png" } },
    ],
  };
  const server = fakeServer({
    get_group_msg_history: { status: "ok", data: { messages: [event, { ...event, message_id: undefined }] } },
    get_msg: { status: "ok", data: event },
    get_image: { status: "ok", data: { url } },
  });

  const result = await callHistory(server, { limit: 5 });
  assert.equal(result.success, true);
  assert.equal(result.contentItems.length, 1);
  assert.match(result.contentItems[0].text, /messageId=-42.*imageCount=2/);
  const page = result.structuredResult;
  const message = { text: "[image] between [image]", senderName: "7", senderId: "7" };
  assert.deepEqual(page.messages, [{ ...message, messageId: "-42", imageCount: 2 }, message]);
  assert.equal(server.actions.length, 1);
  assert.equal(download.mock.callCount(), 0);

  const selected = await callHistory(server, { ...selection, imageIndex: 2 });
  assert.deepEqual(server.actions.slice(1), [
    { action: "get_msg", params: { message_id: -42 } },
    { action: "get_image", params: { file: "second.png" } },
  ]);
  assert.deepEqual(download.mock.calls.map(({ arguments: args }) => args[0]), [url]);
  assert.equal(selected.success, true);
  assert.deepEqual(selected.structuredResult, { messages: [page.messages[0]] });
  assert.equal(selected.contentItems[0].type, "text");
  assert.match(selected.contentItems[0].text, /messageId=-42.*between.*2 of 2/s);
  assert.deepEqual(selected.contentItems[1], { type: "image", mediaType: "image/png", dataBase64: png.toString("base64") });
});

test("direct images are bound to the private peer for both incoming and bot-sent messages", async (t) => {
  const download = t.mock.method(globalThis, "fetch", async () => new Response(png));
  const direct = { ...groupImage, message_type: "private", group_id: undefined };
  for (const [sender, recipient] of [[7, 9], [9, 7]]) {
    const data = { ...direct, sender: { user_id: sender }, target_id: recipient };
    const result = await callHistory(fakeServer({ get_msg: { status: "ok", data } }), selection, "user:7");
    assert.equal(result.success, true);
    assert.equal(result.contentItems[1]?.mediaType, "image/png");
    assert.equal(result.structuredResult.messages[0]?.fromBot, sender === 9 ? true : undefined);
  }

  for (const data of [
    groupImage,
    { ...direct, user_id: 8, target_id: 9 },
    { ...direct, user_id: 8, sender: { user_id: 7 }, target_id: 9 },
    { ...direct, user_id: 7, target_id: 8 },
    { ...direct, sender: { user_id: 9 }, target_id: 8 },
    { ...direct, user_id: 9 },
    { ...direct, self_id: 8 },
    { ...direct, message_type: undefined },
  ]) {
    const server = fakeServer({ get_msg: { status: "ok", data } });
    const page = await callHistory(server, selection, "user:7");
    assert.equal(page.success, false);
    assert.equal(page.errorCode, "HistoryUnavailable");
    const quote = await resolveQuote(server, [{ type: "reply", data: { id: -42 } }], { kind: "user", id: "7" }, "9");
    assert.equal(quote?.images.length ?? 0, 0);
  }
  assert.equal(download.mock.callCount(), 2);
});

test("unverified groups, mismatched IDs, bad indexes and local paths fail before downloading", async (t) => {
  const download = t.mock.method(globalThis, "fetch", async () => new Response(png));
  for (const data of [
    { ...groupImage, group_id: 321 },
    { ...groupImage, group_id: undefined },
    { ...groupImage, message_type: "private" },
    { ...groupImage, message_id: 99 },
    { ...groupImage, message_id: undefined },
    { ...groupImage, message: [{ type: "image", data: { file: "file:///fixture.png" } }] },
  ]) {
    const server = fakeServer({ get_msg: { status: "ok", data } });
    const page = await callHistory(server, selection);
    assert.equal(page.success, false);
    assert.equal(page.errorCode, "HistoryUnavailable");
    assert.deepEqual(server.actions.map((action) => action.action), ["get_msg"]);
  }
  const server = fakeServer({ get_msg: { status: "ok", data: groupImage } });
  const result = await callHistory(server, { ...selection, imageIndex: 2 });
  assert.equal(result.success, false);
  assert.equal(result.errorCode, "HistoryUnavailable");
  assert.equal(download.mock.callCount(), 0);
});

test("get_msg and get_image share the read deadline and never download after it expires", async (t) => {
  const download = t.mock.method(globalThis, "fetch", async () => new Response(png));
  const timeouts: number[] = [];
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const server = {
    async sendAction(action: OneBotAction, timeoutMs = 30_000) {
      timeouts.push(timeoutMs);
      now += 10_000;
      const data = action.action === "get_msg"
        ? { ...groupImage, message: [{ type: "image", data: { file: "photo.jpg" } }] }
        : { url };
      return { status: "ok", data };
    },
  };
  const page = await callHistory(server, selection);
  assert.equal(page.success, false);
  assert.equal(page.errorCode, "HistoryUnavailable");
  assert.equal(timeouts.length, 2);
  assert.ok(timeouts[0] <= 20_000);
  assert.ok(timeouts[1] <= 10_000);
  assert.equal(download.mock.callCount(), 0);
});

test("failed, non-image and oversized responses produce sanitized history failures", async (t) => {
  const server = fakeServer({ get_msg: { status: "ok", data: groupImage } });
  const oversized = Buffer.alloc(8 * 1024 * 1024 + 1);
  png.copy(oversized);
  const responses = [
    new Response(oversized),
    new Response("not a PNG", { headers: { "content-type": "image/png" } }),
    new Response(png, { status: 403 }),
  ];
  t.mock.method(globalThis, "fetch", async () => {
    if (responses.length) return responses.shift();
    throw new Error(url);
  });
  for (let i = 0; i < 4; i++) {
    const page = await callHistory(server, selection);
    assert.equal(page.success, false);
    assert.equal(page.errorCode, "HistoryUnavailable");
    assert.ok(!JSON.stringify(page).includes(url));
  }
});
