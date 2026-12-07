import { threadEventIdentity, type JsonRpcMessage } from "@dotcraft/sdk/wire";

export interface ChannelTurn {
  threadId: string;
  turnId: string;
  channelContext: string;
}

export interface TurnItemActivity {
  kind: "text" | "reasoning" | "tool";
  phase: "started" | "completed";
  itemId: string;
}

export interface ChannelTurnUsage {
  model?: string;
  reasoningEffort?: string;
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheHitRate?: number;
  costUsd?: number;
}

export type ChannelTurnOutcome =
  | { status: "completed"; usage?: ChannelTurnUsage }
  | { status: "failed"; error: string; usage?: ChannelTurnUsage }
  | { status: "cancelled"; usage?: ChannelTurnUsage }
  | { status: "disconnected" };

export interface TurnStreamHandlers {
  onActivity(turn: ChannelTurn, activity: TurnItemActivity): Promise<void>;
  onTurnRetrying(turn: ChannelTurn): Promise<void>;
  onHandlerError?(hook: string, error: unknown): void;
}

export function activityKindForItemType(itemType: string): TurnItemActivity["kind"] | null {
  switch (itemType) {
    case "agentMessage":
      return "text";
    case "reasoningContent":
      return "reasoning";
    case "toolCall":
    case "mcpToolCall":
    case "dynamicToolCall":
    case "toolResult":
    case "commandExecution":
      return "tool";
    default:
      return null;
  }
}

export async function consumeTurnStream(
  eventStream: AsyncIterableIterator<JsonRpcMessage>,
  turn: ChannelTurn,
  handlers: TurnStreamHandlers,
): Promise<ChannelTurnOutcome> {
  const observe = async (hook: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      handlers.onHandlerError?.(hook, error);
    }
  };

  for await (const event of eventStream) {
    const params = (event.params as Record<string, unknown> | undefined) ?? {};
    const identity = threadEventIdentity(event.method, params);
    if (identity.threadId !== turn.threadId || identity.turnId !== turn.turnId) continue;
    switch (event.method) {
      case "item/started":
      case "item/completed": {
        const item = (params.item as Record<string, unknown> | undefined) ?? {};
        const kind = activityKindForItemType(String(item.type ?? ""));
        const itemId = String(item.id ?? "");
        if (!kind || !itemId) break;
        const phase = event.method === "item/started" ? "started" : "completed";
        await observe("onActivity", () => handlers.onActivity(turn, { kind, phase, itemId }));
        break;
      }
      case "system/event":
        if (params.kind === "streamError") {
          await observe("onTurnRetrying", () => handlers.onTurnRetrying(turn));
        }
        break;
      case "turn/completed":
        return withUsage({ status: "completed" }, params);
      case "turn/failed": {
        const failed = (params.turn as Record<string, unknown> | undefined) ?? {};
        return withUsage({ status: "failed", error: String(failed.error ?? params.error ?? "Unknown error") }, params);
      }
      case "turn/cancelled":
        return withUsage({ status: "cancelled" }, params);
    }
  }
  return { status: "disconnected" };
}

function withUsage<T extends Exclude<ChannelTurnOutcome, { status: "disconnected" }>>(
  outcome: T,
  params: Record<string, unknown>,
): T {
  const usage = readTurnUsage(params.turn);
  return usage ? { ...outcome, usage } : outcome;
}

function readTurnUsage(turn: unknown): ChannelTurnUsage | undefined {
  const raw = (turn as Record<string, unknown> | undefined)?.tokenUsage;
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  const text = (key: string): string | undefined =>
    typeof value[key] === "string" && value[key] ? (value[key] as string) : undefined;
  const number = (key: string): number | undefined =>
    typeof value[key] === "number" && Number.isFinite(value[key]) ? (value[key] as number) : undefined;
  const usage: ChannelTurnUsage = {
    model: text("model"),
    reasoningEffort: text("reasoningEffort"),
    inputTokens: number("inputTokens"),
    cachedInputTokens: number("cachedInputTokens"),
    cacheHitRate: number("cacheHitRate"),
    costUsd: number("costUsd"),
  };
  for (const key of Object.keys(usage) as (keyof ChannelTurnUsage)[]) {
    if (usage[key] === undefined) delete usage[key];
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}
