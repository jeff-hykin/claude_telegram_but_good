// tests/message-bundling-test.js — lib/pure/message-bundling.js

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts"
import { conversationKey, isBundleable, mergeBundledMessages } from "../lib/pure/message-bundling.js"

function message(overrides = {}) {
    return { type: "chat_user_message", chatId: "42", threadId: 7, userId: "42", messageId: 1, text: "hi", attachment: null, ...overrides }
}

Deno.test("message-bundling: plain text and forwards bundle; commands and attachments don't", () => {
    assertEquals(isBundleable(message()), true)
    assertEquals(isBundleable(message({ text: "/list" })), false)
    assertEquals(isBundleable(message({ text: "!ls" })), false)
    assertEquals(isBundleable(message({ text: "/list", forwarded: true })), true)
    assertEquals(isBundleable(message({ attachment: { kind: "photo" } })), false)
})

Deno.test("message-bundling: same sender + chat + topic share a key", () => {
    assertEquals(conversationKey(message()), conversationKey(message({ messageId: 2 })))
    assertEquals(conversationKey(message()) === conversationKey(message({ threadId: 8 })), false)
    assertEquals(conversationKey(message()) === conversationKey(message({ userId: "9" })), false)
})

Deno.test("message-bundling: merge joins text, keeps the first's routing and the last's id", () => {
    const merged = mergeBundledMessages([
        message({ text: "part one", replyToMessageId: 50, forwarded: true }),
        message({ text: "part two", messageId: 2 }),
    ])
    assertEquals(merged.text, "part one\n\npart two")
    assertEquals(merged.messageId, 2)
    assertEquals(merged.replyToMessageId, 50)
    assertEquals(merged.forwarded, true)
    assertEquals(merged.bundledMessageIds, [1, 2])
})
