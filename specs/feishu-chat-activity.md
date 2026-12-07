# Feishu Chat Activity Specification

| Field | Value |
|-------|-------|
| **Version** | 0.2.0 |
| **Status** | Living |
| **Date** | 2026-12-07 |
| **Parent Specs** | [External Channel Adapter](https://github.com/DotHarness/dotcraft/blob/main/specs/protocols/external-channel-adapter.md) |

Purpose: define what the Feishu Channel shows in a chat around a Turn, besides the agent's own messages.

## 1. Working reaction

The adapter adds the `OnIt` reaction to each inbound message it forwards as Turn input. A message that is only a channel command gets none. The reaction stays until a Turn the adapter observes for that chat ends, however it ends, and is then removed. Stopping the Channel removes every reaction it still holds.

A reaction that cannot be added or removed is logged and never delays the message or the Turn.

## 2. Reply footer

When a Turn the adapter started ends as `completed`, `failed`, or `cancelled`, and that Turn delivered text to its originating chat, the adapter updates the last card of that delivery to append a divider and one small grey line, such as `example-model xhigh · context 10% · cache 98% · $0.08`. The line holds, in order and each only when known:

- the model and reasoning effort of the Turn's final `tokenUsage`.
- `context N%`, the Thread's `contextUsage` tokens over its context window, capped at 100, when the window is known.
- `cache N%`, the final `tokenUsage` cache hit rate, when the Turn had input tokens.
- the final `tokenUsage` cost in US dollars to two decimals, or `<$0.01` for a smaller positive cost.

An empty line leaves the card unchanged. Reply cards are sent updatable, and the update notifies no one. A Turn that ends `disconnected`, or that delivered nothing to its originating chat, gets no footer. `feishu.replyFooter` set to `false` turns the footer off, and it defaults to `true`.

## 3. Failure notice

A Turn the adapter started that ends `failed` without having delivered text to its originating chat gets the Channel SDK's one generic failure notice. A Turn that already replied there gets none.
