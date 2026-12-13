import assert from "node:assert/strict";
import test from "node:test";

import { FeishuAdapter } from "./feishu-adapter.js";
import { FeishuHistory } from "./feishu-history.js";
import type { FeishuChatMessageItem, FeishuChatMessagePage, FeishuListChatMessagesOptions } from "./feishu-types.js";

function item(messageId: string, text: string, sender: FeishuChatMessageItem["sender"], extra: Partial<FeishuChatMessageItem> = {}): FeishuChatMessageItem {
  return {
    messageId,
    chatId: "oc_group",
    messageType: "text",
    createTime: "1710000000000",
    sender,
    mentions: [],
    rawContent: JSON.stringify({ text }),
    ...extra,
  };
}

function fakeClient(pages: Record<string, FeishuChatMessagePage>, messages: Record<string, FeishuChatMessageItem> = {}) {
  const lists: Array<{ containerId: string; options: FeishuListChatMessagesOptions }> = [];
  return {
    lists,
    async getMessage(messageId: string) {
      return messages[messageId];
    },
    async listChatMessages(containerId: string, options: FeishuListChatMessagesOptions = {}) {
      lists.push({ containerId, options });
      return pages[options.pageToken ?? "first"] ?? { items: [] };
    },
  };
}

function history(client: ReturnType<typeof fakeClient>): FeishuHistory {
  return new FeishuHistory({ client: () => client, botAppId: () => "cli_bot", botOpenId: () => "ou_bot" }, 0);
}

function historyTool(reader: FeishuHistory, enabled?: boolean) {
  const adapter = new FeishuAdapter();
  Object.assign(adapter, {
    history: reader,
    loadedConfig: { feishu: { cli: { enabled } } },
  });
  return {
    adapter,
    read: (channelContext?: string, args: Record<string, unknown> = {}) =>
      adapter["onToolCall"]({
        tool: "FeishuReadHistory",
        arguments: args,
        context: { channelContext, senderId: "ou_alice", groupId: "group:oc_other" },
      }),
  };
}

test("without the CLI, FeishuReadHistory returns chronological text and structured pages for the current chat", async () => {
  const client = fakeClient({
    first: {
      items: [
        item("om_3", "newest", { senderType: "app", appId: "cli_bot" }),
        item("om_2", "middle", { senderType: "user", openId: "ou_bob" }),
      ],
      hasMore: true,
      nextPageToken: "page-2",
    },
    "page-2": {
      items: [item("om_1", "", { openId: "ou_bob" }, { messageType: "media", rawContent: JSON.stringify({ file_key: "file_clip" }) })],
      hasMore: false,
    },
  });
  const reader = history(client);
  const { adapter } = historyTool(reader);
  const tools = adapter["getChannelTools"]();
  assert.deepEqual(tools?.map((tool) => tool.name), ["FeishuReadHistory"]);
  assert.equal(tools?.[0]?.requiresChatContext, true);

  const result = await reader.read("group:oc_group", {});
  assert.ok(result.contentItems);
  assert.match(result.contentItems[0].text, /ou_bob.*middle\n.*cli_bot.*newest\n.*page-2/);
  const first = result.structuredResult;
  assert.ok(first);
  assert.deepEqual(first.messages.map((message) => message.messageId), ["om_2", "om_3"]);
  assert.equal(first.messages[1].fromBot, true);
  assert.equal(first.before, "page-2");
  assert.deepEqual(client.lists[0], {
    containerId: "oc_group",
    options: { containerType: "chat", sortType: "ByCreateTimeDesc", pageSize: 20 },
  });

  const older = await reader.read("group:oc_group", { limit: 50, before: first.before });
  assert.equal(client.lists[1].options.pageSize, 50);
  assert.equal(client.lists[1].options.pageToken, "page-2");
  const second = older.structuredResult;
  assert.ok(second);
  assert.equal(second.messages[0].text, "[video]");
  assert.equal(second.messages[0].fromBot, undefined);
  assert.equal(second.before, undefined);
});

test("history rejects supplied targets, missing context and invalid pagination without reading a chat", async () => {
  const client = fakeClient({});
  const { read } = historyTool(history(client));
  assert.equal((await read()).success, false);
  for (const args of [{ target: "dm:ou_alice" }, { limit: 0 }, { before: 1 }]) {
    assert.equal((await read("group:oc_group", args)).success, false);
  }
  assert.equal(client.lists.length, 0);
});

test("Feishu topic history reads only the current group's topic, even after caching its thread", async () => {
  const client = fakeClient(
    { first: { items: [item("om_reply", "in topic", { openId: "ou_bob" })] } },
    { om_root: item("om_root", "root", { openId: "ou_alice" }, { threadId: "omt_topic" }) },
  );

  const { read } = historyTool(history(client), false);
  const result = await read("group:oc_group/thread:om_root", { limit: 10 });
  assert.equal(result.success, true);
  assert.equal((await read("group:oc_other/thread:om_root")).success, false);
  assert.equal((await read("group:oc_group/thread:om_missing")).success, false);
  assert.equal(client.lists.length, 1);
  assert.equal(client.lists[0]?.options.pageSize, 10);
  assert.equal(client.lists[0]?.containerId, "omt_topic");
  assert.equal(client.lists[0]?.options.containerType, "thread");
});

test("Feishu direct history reads only a chat learned from a direct message", async () => {
  const client = fakeClient({ first: { items: [item("om_1", "hi", { openId: "ou_alice" })] } });
  const reader = history(client);

  const { read } = historyTool(reader);
  assert.equal((await read("dm:ou_alice")).errorCode, "UnsupportedTarget");
  reader.rememberDirectChat("ou_alice", "oc_dm_alice");
  assert.equal((await read("dm:ou_other")).success, false);
  assert.equal((await read("dm:ou_alice")).success, true);

  assert.equal(client.lists.length, 1);
  assert.equal(client.lists[0]?.containerId, "oc_dm_alice");
});

test("CLI history uses FeishuCli with its authorization policy and never falls back to native reads", async () => {
  const client = fakeClient({});
  const { adapter, read } = historyTool(history(client), true);
  const denied = { success: false, errorCode: "FeishuCliUserAuthorizationRequired", errorMessage: "Authorize first." };
  const calls: unknown[] = [];
  Object.assign(adapter, {
    userIdentity: { isConfigured: () => true },
    cliTool: { invoke: async (args: unknown) => { calls.push(args); return denied; } },
  });
  const tools = adapter["getChannelTools"]();
  assert.deepEqual(tools?.map((tool) => tool.name), ["FeishuCli", "FeishuAuthorizeUser"]);
  assert.equal(tools?.[0]?.approval?.kind, "remoteResource");
  const args = { command: "im", args: ["+chat-messages-list", "--chat-id", "oc_group"], identity: "user" };
  const result = await adapter["onToolCall"]({ tool: "FeishuCli", arguments: args, context: { channelContext: "group:oc_group" } });
  assert.deepEqual(result, denied);
  assert.deepEqual(calls, [args]);
  assert.equal((await read("group:oc_group")).success, false);
  assert.equal(client.lists.length, 0);
});

test("Feishu quotes are read by message id", async () => {
  const client = fakeClient({}, { om_parent: item("om_parent", "the build is red", { openId: "ou_bob" }) });
  const reader = history(client);

  const part = await reader.quotedPart("om_parent");

  assert.match(String(part?.text), /Quoted message from ou_bob/);
  assert.match(String(part?.text), /> the build is red/);
  assert.equal(await reader.quotedPart("om_missing"), undefined);
});
