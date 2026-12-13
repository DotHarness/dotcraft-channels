import assert from "node:assert/strict";
import test from "node:test";

import { UnaddressedMessageBuffer } from "./chatContext.js";

test("unaddressed buffer keeps the newest messages per scope and consumes only its snapshot", () => {
  const buffer = new UnaddressedMessageBuffer(2);
  buffer.remember("chat:1", { messageId: "m1", senderName: "A", text: "first" });
  buffer.remember("chat:1", { messageId: "m2", senderName: "B", text: "second" });
  buffer.remember("chat:1", { messageId: "m3", senderName: "C", text: "third" });
  buffer.remember("chat:2", { messageId: "m4", senderName: "D", text: "other chat" });

  const snapshot = buffer.snapshot("chat:1");
  assert.ok(snapshot);
  const text = String(snapshot.part.text);
  assert.match(text, /second/);
  assert.match(text, /third/);
  assert.doesNotMatch(text, /first/);
  assert.match(text, /did not address you/);

  buffer.remember("chat:1", { messageId: "m5", senderName: "E", text: "fourth" });
  snapshot.consume();
  snapshot.consume();
  const next = buffer.snapshot("chat:1");
  assert.ok(next);
  assert.doesNotMatch(String(next.part.text), /third/);
  assert.match(String(next.part.text), /fourth/);

  buffer.remove("m5");
  assert.equal(buffer.snapshot("chat:1"), undefined);
  assert.ok(buffer.snapshot("chat:2"));
  buffer.reset("chat:2");
  assert.equal(buffer.snapshot("chat:2"), undefined);
});
