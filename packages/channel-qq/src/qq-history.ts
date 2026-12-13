import { quotedMessagePart, type ChannelToolDescriptor, type InputPart } from "@dotcraft/channel";

import {
  getSenderName,
  isActionOk,
  normalizeMessageSegments,
  type OneBotMessageEvent,
  type OneBotMessageSegment,
  type OneBotReverseWsServer,
} from "./onebot.js";
import { downloadQQImage } from "./qq-image.js";
import { parseQQTarget, type QQTarget } from "./target.js";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

export const qqReadHistoryTool: ChannelToolDescriptor = {
  name: "QQReadHistory",
  requiresChatContext: true,
  description: "Read the current QQ chat oldest first. Use the returned before cursor for older messages, or pass a message ID to view one image without paging.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT },
      before: { type: "string", pattern: "^-?[0-9]+$", description: "Exclusive cursor from a previous page." },
      imageMessageId: { type: "string", pattern: "^-?[0-9]+$", description: "Message ID to inspect instead of limit and before." },
      imageIndex: { type: "integer", minimum: 1, default: 1, description: "One-based image number within imageMessageId." },
    },
  },
};

type HistoryMessage = {
  text: string;
  messageId?: string;
  imageCount?: number;
  senderName: string;
  senderId?: string;
  sentAt?: string;
  fromBot?: boolean;
};

export type QQHistoryResult =
  | { success: false; errorCode: string; errorMessage: string }
  | {
      success: true;
      contentItems: [{ type: "text"; text: string }, { type: "image"; mediaType: string; dataBase64: string }?];
      structuredResult: { messages: HistoryMessage[]; before?: string };
    };

type ActionSender = Pick<OneBotReverseWsServer, "sendAction">;

type HistoryEvent = OneBotMessageEvent & { message_seq?: number; target_id?: number };

const HISTORY_TIMEOUT_MS = 19_000;
const MAX_HISTORY_IMAGE_BYTES = 8 * 1024 * 1024;

const PLACEHOLDERS: Record<string, string> = {
  image: "[image]",
  record: "[voice]",
  video: "[video]",
  file: "[file]",
  face: "[emoji]",
  mface: "[sticker]",
  forward: "[forwarded messages]",
  json: "[card]",
  xml: "[card]",
};

export function describeSegments(message: OneBotMessageSegment[] | string): string {
  return normalizeMessageSegments(message)
    .map((segment) => {
      if (segment.type === "text") return String(segment.data?.text ?? "");
      if (segment.type === "at") return `@${String(segment.data?.name ?? segment.data?.qq ?? "")}`;
      if (segment.type === "reply") return "";
      return PLACEHOLDERS[segment.type] ?? `[${segment.type}]`;
    })
    .join("")
    .trim();
}

function getReplyMessageId(message: OneBotMessageSegment[] | string): string | undefined {
  const reply = normalizeMessageSegments(message).find((segment) => segment.type === "reply");
  return String(reply?.data?.id ?? "") || undefined;
}

function matchChat(event: HistoryEvent, target: QQTarget, selfId?: string): "match" | "mismatch" | "unknown" {
  if (selfId && event.self_id != null && String(event.self_id) !== selfId) return "mismatch";
  if (target.kind === "group") {
    if (event.message_type && event.message_type !== "group") return "mismatch";
    if (event.group_id == null) return "unknown";
    return String(event.group_id) === target.id ? "match" : "mismatch";
  }

  if (event.group_id || (event.message_type && event.message_type !== "private")) return "mismatch";
  const bot = selfId ?? String(event.self_id ?? "");
  const sender = String(event.sender?.user_id ?? event.user_id ?? "");
  const recipient = String(event.target_id ?? "");
  if (!sender) return "unknown";
  const userId = String(event.user_id ?? sender);
  const outgoingToPeer = sender === bot && userId === target.id;
  if (userId !== sender && !outgoingToPeer) return "mismatch";
  if (!event.message_type) return "unknown";
  if (sender === target.id) {
    if (recipient && !bot) return "unknown";
    return !recipient || recipient === bot ? "match" : "mismatch";
  }
  if (!bot) return "unknown";
  if (sender !== bot) return "mismatch";
  if (!recipient) return "unknown";
  return recipient === target.id ? "match" : "mismatch";
}

async function lookupMessage(
  server: ActionSender,
  id: string,
  target: QQTarget,
  selfId: string | undefined,
  timeoutMs: number,
) {
  const response = await server.sendAction({ action: "get_msg", params: { message_id: toActionId(id) } }, timeoutMs);
  if (!isActionOk(response)) return undefined;
  const event = response.data as HistoryEvent | undefined;
  if (!event?.message || (event.message_id != null && String(event.message_id) !== id)) return undefined;
  const chat = matchChat(event, target, selfId);
  if (chat === "mismatch") return undefined;
  return { event, verified: chat === "match" && event.message_id != null };
}

function imageSegments(event: HistoryEvent): OneBotMessageSegment[] {
  return normalizeMessageSegments(event.message ?? "").filter((segment) => segment.type === "image");
}

export async function resolveQuote(
  server: ActionSender,
  message: OneBotMessageSegment[] | string,
  target: QQTarget,
  selfId: string | undefined,
): Promise<{ part: InputPart; images: OneBotMessageSegment[] } | undefined> {
  const replyId = getReplyMessageId(message);
  if (!replyId) return undefined;
  try {
    const quoted = await lookupMessage(server, replyId, target, selfId, 10_000);
    if (!quoted) return undefined;
    const text = describeSegments(quoted.event.message);
    if (!text) return undefined;
    return {
      part: quotedMessagePart(getSenderName(quoted.event), text),
      images: quoted.verified ? imageSegments(quoted.event) : [],
    };
  } catch {
    return undefined;
  }
}

function failure(errorCode: string, errorMessage: string): QQHistoryResult {
  return { success: false, errorCode, errorMessage };
}

function formatMessage(message: HistoryMessage): string {
  const { sentAt, senderName, senderId, fromBot, messageId, imageCount, text } = message;
  const sender = senderId && senderId !== senderName ? `${senderName} (${senderId})` : senderName;
  const fields = [
    sentAt, fromBot ? `${sender} [bot]` : sender,
    messageId && `messageId=${messageId}`, imageCount && `imageCount=${imageCount}`,
  ];
  return `[${fields.filter(Boolean).join(" | ")}] ${text}`;
}

function isQQSequence(value: unknown): value is string {
  return typeof value === "string" && /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value));
}

export async function readQQHistory(
  server: ActionSender | null,
  channelContext: unknown,
  args: unknown,
  selfId: string | undefined,
): Promise<QQHistoryResult> {
  if (typeof channelContext !== "string" || !channelContext.trim()) {
    return failure("MissingChatContext", "QQReadHistory requires a current QQ chat.");
  }
  const target = parseQQTarget(channelContext);
  if (!target) {
    return failure("UnsupportedTarget", "The current context is not a QQ chat.");
  }
  if (!args || typeof args !== "object" || Array.isArray(args) ||
      Object.keys(args).some((key) => !["limit", "before", "imageMessageId", "imageIndex"].includes(key))) {
    return failure("InvalidArguments", "Use only limit and before, or imageMessageId and imageIndex.");
  }
  const { limit = DEFAULT_LIMIT, before, imageMessageId, imageIndex = 1 } = args as Record<string, unknown>;
  if (imageMessageId !== undefined && (!isQQSequence(imageMessageId) || "limit" in args || "before" in args)) {
    return failure("InvalidArguments", "Provide a QQ imageMessageId without limit or before.");
  }
  if (typeof imageIndex !== "number" || !Number.isInteger(imageIndex) || imageIndex < 1 ||
      ("imageIndex" in args && imageMessageId === undefined)) {
    return failure("InvalidArguments", "Use a one-based imageIndex with imageMessageId.");
  }
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    return failure("InvalidArguments", `limit must be an integer from 1 to ${MAX_LIMIT}.`);
  }
  if (before !== undefined && !isQQSequence(before)) {
    return failure("InvalidCursor", "The history cursor is not a QQ message sequence.");
  }
  if (!server) return failure("HistoryUnavailable", "The QQ client is not connected.");

  try {
    if (imageMessageId !== undefined) {
      const unavailable = failure("HistoryUnavailable", "The selected QQ image is unavailable.");
      const deadline = Date.now() + HISTORY_TIMEOUT_MS;
      const result = await lookupMessage(server, imageMessageId, target, selfId, HISTORY_TIMEOUT_MS);
      if (!result?.verified) return unavailable;
      const segment = imageSegments(result.event)[imageIndex - 1];
      if (!segment) return unavailable;
      const image = await downloadQQImage(server, segment, deadline, MAX_HISTORY_IMAGE_BYTES);
      if (!image) return unavailable;
      const message = toHistoryMessage(result.event, selfId);
      return {
        success: true,
        contentItems: [
          { type: "text", text: `${formatMessage(message)}\nImage ${imageIndex} of ${message.imageCount}` },
          { type: "image", mediaType: image.mediaType, dataBase64: image.bytes.toString("base64") },
        ],
        structuredResult: { messages: [message] },
      };
    }
    return await readPage(server, target, selfId, limit, before);
  } catch {
    return failure("HistoryUnavailable", "The QQ history read failed.");
  }
}

async function readPage(
  server: ActionSender,
  target: QQTarget,
  selfId: string | undefined,
  limit: number,
  before: string | undefined,
): Promise<QQHistoryResult> {
  const count = before === undefined ? limit : limit + 1;
  const response = await server.sendAction({
    action: target.kind === "group" ? "get_group_msg_history" : "get_friend_msg_history",
    params: {
      ...(target.kind === "group" ? { group_id: Number(target.id) } : { user_id: Number(target.id) }),
      count,
      ...(before !== undefined ? { message_seq: Number(before), reverse_order: true } : {}),
    },
  }, HISTORY_TIMEOUT_MS);
  const returned = (response.data as { messages?: HistoryEvent[] } | undefined)?.messages;
  if (!isActionOk(response) || !Array.isArray(returned) ||
      returned.some((event) => event?.message == null || matchChat(event, target, selfId) === "mismatch")) {
    return failure("HistoryUnavailable", "The QQ client did not return valid history for this chat.");
  }
  const page = returned
    .filter((event) => before === undefined || Number(messageSeq(event)) !== Number(before))
    .sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || (a.message_seq ?? 0) - (b.message_seq ?? 0))
    .slice(-limit);
  const messages = page.map((event) => toHistoryMessage(event, selfId));
  const cursor = returned.length >= count && page.length ? messageSeq(page[0]) : undefined;
  const lines = messages.map(formatMessage);
  if (cursor) lines.push(`Older messages: before=${cursor}`);
  return {
    success: true,
    contentItems: [{ type: "text", text: lines.join("\n") || "No QQ messages found." }],
    structuredResult: { messages, ...(cursor ? { before: cursor } : {}) },
  };
}

function toHistoryMessage(event: HistoryEvent, selfId: string | undefined): HistoryMessage {
  const senderId = String(event.sender?.user_id ?? event.user_id ?? "");
  const messageId = String(event.message_id ?? "");
  const imageCount = messageId ? imageSegments(event).length : 0;
  return {
    text: describeSegments(event.message ?? ""),
    ...(messageId ? { messageId } : {}),
    ...(imageCount ? { imageCount } : {}),
    ...(senderId ? { senderId } : {}),
    senderName: getSenderName(event),
    ...(event.time ? { sentAt: new Date(event.time * 1000).toISOString() } : {}),
    ...(selfId && senderId === selfId ? { fromBot: true } : {}),
  };
}

function messageSeq(event: HistoryEvent): string | undefined {
  const seq = event.message_seq ?? event.message_id;
  return seq === undefined ? undefined : String(seq);
}

function toActionId(id: string): number | string {
  return /^-?\d+$/.test(id) ? Number(id) : id;
}
