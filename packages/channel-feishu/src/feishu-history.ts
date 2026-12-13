import {
  UnaddressedMessageBuffer,
  quotedMessagePart,
  type ChannelToolDescriptor,
  type ChatContextMessage,
  type InputPart,
} from "@dotcraft/channel";

import { formatConversationTarget, parseConversationTarget } from "./conversation-target.js";
import type { FeishuClient } from "./feishu-client.js";
import type { FeishuChatMessageItem } from "./feishu-types.js";
import { errorMessage, logWarn, shortId } from "./logging.js";
import { renderMessageContent } from "./message-parser.js";

const DEFAULT_MESSAGES = 20;
const MAX_MESSAGES = 50;

interface HistoryMessage {
  messageId: string;
  text: string;
  senderId?: string;
  sentAt?: string;
  fromBot?: boolean;
}

export const FEISHU_READ_HISTORY_TOOL: ChannelToolDescriptor = {
  name: "FeishuReadHistory",
  description: "Read earlier Feishu messages in the current chat or topic, oldest first. Pass the returned before cursor for older messages.",
  requiresChatContext: true,
  inputSchema: {
    type: "object",
    properties: {
      limit: { type: "integer", minimum: 1, maximum: MAX_MESSAGES, default: DEFAULT_MESSAGES },
      before: { type: "string", minLength: 1, description: "Cursor from the previous page." },
    },
    additionalProperties: false,
  },
};

export interface FeishuHistorySettings {
  client: () => Pick<FeishuClient, "getMessage" | "listChatMessages">;
  botAppId: () => string;
  botOpenId: () => string;
}

export class FeishuHistory {
  private readonly unaddressed: UnaddressedMessageBuffer;
  private readonly directChats = new Map<string, string>();
  private readonly topicThreads = new Map<string, string>();

  constructor(
    private readonly settings: FeishuHistorySettings,
    groupContextMessages: number,
  ) {
    this.unaddressed = new UnaddressedMessageBuffer(groupContextMessages);
  }

  /** Call only for direct messages, so a group never answers a direct chat's history read. */
  rememberDirectChat(openId: string, chatId: string): void {
    if (openId && chatId) this.directChats.set(openId, chatId);
  }

  rememberUnaddressed(channelContext: string, message: ChatContextMessage): void {
    this.unaddressed.remember(channelContext, message);
  }

  snapshot(channelContext: string): ReturnType<UnaddressedMessageBuffer["snapshot"]> {
    return this.unaddressed.snapshot(channelContext);
  }

  reset(channelContext: string): void {
    this.unaddressed.reset(channelContext);
  }

  async quotedPart(parentId: string | undefined): Promise<InputPart | undefined> {
    if (!parentId) return undefined;
    try {
      const item = await this.settings.client().getMessage(parentId);
      const text = item ? renderHistoryItem(item, this.settings.botOpenId()) : "";
      return item && text ? quotedMessagePart(senderLabel(item), text) : undefined;
    } catch (error) {
      logWarn("history.quoted_lookup_failed", { messageId: shortId(parentId), message: errorMessage(error) });
      return undefined;
    }
  }

  async read(channelContext: unknown, args: Record<string, unknown>) {
    if (typeof channelContext !== "string" || !channelContext.trim()) {
      return { success: false, errorCode: "MissingChatContext", errorMessage: "Feishu history requires a current chat." };
    }
    if (Object.keys(args).some((key) => key !== "limit" && key !== "before")) {
      return { success: false, errorCode: "InvalidArguments", errorMessage: "Only limit and before are allowed. The current chat is selected automatically." };
    }
    const { limit = DEFAULT_MESSAGES, before } = args;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
      return { success: false, errorCode: "InvalidArguments", errorMessage: "limit must be a positive integer." };
    }
    if (before !== undefined && (typeof before !== "string" || !before.trim())) {
      return { success: false, errorCode: "InvalidArguments", errorMessage: "before must be a non-empty cursor." };
    }

    const target = parseConversationTarget(channelContext);
    if (!target) {
      return { success: false, errorCode: "UnsupportedTarget", errorMessage: "The current target is not a Feishu chat." };
    }

    try {
      const container = await this.resolveContainer(target);
      if (!container) {
        return { success: false, errorCode: "UnsupportedTarget", errorMessage: "This chat has no readable history yet." };
      }

      const page = await this.settings.client().listChatMessages(container.id, {
        containerType: container.type,
        sortType: "ByCreateTimeDesc",
        pageSize: Math.min(limit, MAX_MESSAGES),
        ...(before ? { pageToken: before } : {}),
      });
      const messages = page.items
        .map((item) => this.toHistoryMessage(item))
        .filter((message) => message !== undefined)
        .reverse();
      const cursor = page.hasMore ? page.nextPageToken : undefined;
      const lines = messages.map(({ sentAt, senderId, fromBot, text }) =>
        `${sentAt ? `[${sentAt}] ` : ""}${senderId ?? "Unknown sender"}${fromBot ? " (bot)" : ""}: ${text}`,
      );
      if (!lines.length) lines.push("No messages on this page.");
      if (cursor) lines.push(`Older messages: before=${JSON.stringify(cursor)}`);
      return {
        success: true,
        contentItems: [{ type: "text", text: lines.join("\n") }],
        structuredResult: { messages, before: cursor },
      };
    } catch (error) {
      return { success: false, errorCode: "HistoryUnavailable", errorMessage: errorMessage(error) };
    }
  }

  private async resolveContainer(
    target: NonNullable<ReturnType<typeof parseConversationTarget>>,
  ): Promise<{ type: "chat" | "thread"; id: string } | undefined> {
    if (target.kind === "dm") {
      const chatId = this.directChats.get(target.id);
      return chatId ? { type: "chat", id: chatId } : undefined;
    }
    if (!target.threadKey) return { type: "chat", id: target.id };

    const topic = formatConversationTarget(target);
    let threadId = this.topicThreads.get(topic);
    if (!threadId) {
      const root = await this.settings.client().getMessage(target.threadKey);
      if (root?.chatId !== target.id) return undefined;
      threadId = root.threadId;
      if (threadId) this.topicThreads.set(topic, threadId);
    }
    return threadId ? { type: "thread", id: threadId } : undefined;
  }

  private toHistoryMessage(item: FeishuChatMessageItem): HistoryMessage | undefined {
    const text = renderHistoryItem(item, this.settings.botOpenId());
    if (!text) return undefined;
    const senderId = senderLabel(item);
    const appId = this.settings.botAppId();
    return {
      messageId: item.messageId,
      text,
      ...(senderId ? { senderId } : {}),
      ...(item.createTime ? { sentAt: new Date(Number(item.createTime)).toISOString() } : {}),
      ...(appId && item.sender.appId === appId ? { fromBot: true } : {}),
    };
  }
}

function senderLabel(item: FeishuChatMessageItem): string {
  return item.sender.openId ?? item.sender.appId ?? item.sender.userId ?? "";
}

export function renderHistoryItem(item: FeishuChatMessageItem, botOpenId: string): string {
  return renderMessageContent(item.messageType, item.rawContent, item.mentions, botOpenId).replace(/\s+$/u, "");
}
