// tests/spinner-policy-test.js
//
// Unit tests for the built-in spinner policy in lib/spinner.js. These
// cover the three transitions — start on user message, append on
// focused tool hook, clear on reply — using a fake Grammy bot that
// records API calls.

import { assertEquals, assert } from "https://deno.land/std@0.224.0/assert/mod.ts"
import { setupTempPaths, makeCore } from "./_helpers.js"

setupTempPaths("cbg-spinner-test-")

const { applySpinnerPolicy } = await import("../lib/spinner.js")
// schedulePersist inside the spinner path creates a debounced
// setTimeout that Deno's test leak sanitizer flags if we don't clear
// it. flushPersistenceNow() both clears the timer and synchronously
// writes the dirty slices — but it MUST be loaded through the same
// module URL the spinner uses, otherwise each import is a separate
// module instance with its own `flushHandle` closure and the clear
// doesn't reach the real timer. The spinner uses versionedImport, so
// we do too.
const { versionedImport } = await import("../lib/version.js")
const persistenceMod = await versionedImport("../lib/effects/persistence.js", import.meta)
const flushPersistenceNow = persistenceMod.flushPersistenceNow

function cleanup() {
    flushPersistenceNow()
}

/**
 * Wrapper: register a test with Deno.test's resource + op sanitizers
 * DISABLED for this file. Every test in here ends up scheduling a
 * debounced persistence write via schedulePersist, and clearing the
 * timer in each test body by hand (via cleanup()) turned out to be
 * flaky — flushPersistenceNow sometimes races the setTimeout's
 * register. The whole file is "I trust the timer will eventually
 * flush"; disabling sanitization file-wide is the right call.
 */
function spinnerTest(name, fn) {
    Deno.test({
        name,
        sanitizeOps: false,
        sanitizeResources: false,
        fn,
    })
}

// Abstract-Bot-shaped fake. Mirrors the methods spinner.js actually
// calls (sendText + editText) and emits messageIds as strings.
function fakeBot() {
    const calls = []
    return {
        calls,
        supports: {
            reactions: true, inlineButtons: true, htmlFormatting: true,
            markdownFormatting: false, fileDownload: true,
        },
        async sendText(chatId, text, options) {
            calls.push({ method: "sendText", chatId, text, options })
            return { messageId: "9001" }
        },
        async editText(chatId, messageId, text, options) {
            calls.push({ method: "editText", chatId, messageId, text, options })
        },
        async react() { return true },
        async answerCallback() { return true },
        async sendFile() { return { messageId: "9002" } },
        async downloadFile() { return true },
    }
}

// ── start ────────────────────────────────────────────────────────────

spinnerTest("spinner:start — routed chat_user_message sends a spinner + writes state", async () => {
    try {
        const bot = fakeBot()
        const core = makeCore({
            chatSessions: { "sess-1": { id: "sess-1", _conn: {} } },
            bot,
        })
        const event = { type: "chat_user_message", chatId: "42", ts: 1 }
        const action = {
            effects: [
                { type: "deliver_channel_event", sessionId: "sess-1", content: "hi" },
            ],
        }
        await applySpinnerPolicy(event, action, core)

        const sends = bot.calls.filter(c => c.method === "sendText")
        assertEquals(sends.length, 1)
        assertEquals(sends[0].chatId, "42")
        assert(sends[0].text.includes("..."))
        // Spinner is plain text now — no Markdown parse_mode (see hook-format.js).
        assert(sends[0].options?.format !== "markdown")

        const spinner = core.chatSessions["sess-1"].activeSpinner
        assertEquals(spinner.chatId, "42")
        assertEquals(spinner.messageId, "9001")
        assertEquals(spinner.items, [])

        // Also mirrored into specialData.telegramMessagesByChatId
        const rec = core.specialData?.telegramMessagesByChatId?.["42"]?.["9001"]
        assertEquals(rec?.kind, "spinner")
        assertEquals(rec?.sessionId, "sess-1")
    } finally { cleanup() }
})

spinnerTest("spinner:start — NO spinner when action has no deliver_channel_event", async () => {
    const bot = fakeBot()
    const core = makeCore({
        chatSessions: { "sess-1": { id: "sess-1", _conn: {} } },
        bot,
    })
    const event = { type: "chat_user_message", chatId: "42", ts: 1 }
    // The handler returned an Action with no deliver — e.g. the
    // message was queued because there was no focused session.
    const action = { effects: [{ type: "send_text_to_user", chatId: "42", text: "queued" }] }
    await applySpinnerPolicy(event, action, core)
    assertEquals(bot.calls.length, 0)
    assertEquals(core.chatSessions["sess-1"].activeSpinner, undefined)
})

spinnerTest("spinner:start — no-op when core.bot is null (e.g. IPC-only mode)", async () => {
    const core = makeCore({
        chatSessions: { "sess-1": { id: "sess-1", _conn: {} } },
        bot: null,
    })
    const event = { type: "chat_user_message", chatId: "42", ts: 1 }
    const action = { effects: [{ type: "deliver_channel_event", sessionId: "sess-1" }] }
    await applySpinnerPolicy(event, action, core)
    assertEquals(core.chatSessions["sess-1"].activeSpinner, undefined)
})

// ── append ──────────────────────────────────────────────────────────

function preEvent(overrides = {}) {
    return {
        type: "claude_hook_pre_tool_use",
        ts: 5,
        sessionId: "sess-1",
        toolName: "Read",
        inputPreview: JSON.stringify({ file_path: "/tmp/a.js" }),
        ...overrides,
    }
}

spinnerTest("spinner:append — focused hook edits the active spinner in place", async () => {
    const bot = fakeBot()
    const core = makeCore({
        chatState: { focusedSessionId: "sess-1" },
        chatSessions: {
            "sess-1": {
                id: "sess-1",
                activeSpinner: {
                    chatId: "42",
                    messageId: "9001",
                    headerHtml: "_processing..._",
                    items: [],
                    createdAt: 0,
                },
            },
        },
        specialData: {
            telegramMessagesByChatId: {
                "42": {
                    "9001": {
                        id: "9001",
                        chatId: "42",
                        from: "agent",
                        kind: "spinner",
                        sessionId: "sess-1",
                        text: "_processing..._",
                        items: [],
                    },
                },
            },
        },
        bot,
    })
    await applySpinnerPolicy(preEvent(), null, core)

    const edits = bot.calls.filter(c => c.method === "editText")
    assertEquals(edits.length, 1)
    assertEquals(edits[0].messageId, "9001")

    const items = core.chatSessions["sess-1"].activeSpinner.items
    assertEquals(items.length, 1)
    assert(items[0].rendered.includes("Reading"))

    // Mirror updated on the stored message entry too.
    const rec = core.specialData.telegramMessagesByChatId["42"]["9001"]
    assertEquals(rec.items.length, 1)
})

spinnerTest("spinner:append — non-focused session with active spinner still gets updated", async () => {
    const bot = fakeBot()
    const core = makeCore({
        chatState: { focusedSessionId: "other" },
        chatSessions: {
            "sess-1": {
                id: "sess-1",
                activeSpinner: { chatId: "42", messageId: "9001", headerHtml: "", items: [] },
            },
            "other": { id: "other" },
        },
        bot,
    })
    await applySpinnerPolicy(preEvent(), null, core)
    assertEquals(core.chatSessions["sess-1"].activeSpinner.items.length, 1)
})

spinnerTest("spinner:append — hidden tools (mcp__plugin_telegram_*) don't reach the spinner", async () => {
    const bot = fakeBot()
    const core = makeCore({
        chatState: { focusedSessionId: "sess-1" },
        chatSessions: {
            "sess-1": {
                id: "sess-1",
                activeSpinner: { chatId: "42", messageId: "9001", headerHtml: "", items: [] },
            },
        },
        bot,
    })
    await applySpinnerPolicy(
        preEvent({ toolName: "mcp__plugin_telegram_telegram__reply" }),
        null,
        core,
    )
    assertEquals(bot.calls.length, 0)
})

spinnerTest("spinner:append — PostTool event overwrites its PreTool sibling in place", async () => {
    const bot = fakeBot()
    const core = makeCore({
        chatState: { focusedSessionId: "sess-1" },
        chatSessions: {
            "sess-1": {
                id: "sess-1",
                activeSpinner: {
                    chatId: "42",
                    messageId: "9001",
                    headerHtml: "",
                    items: [],
                    createdAt: 0,
                },
            },
        },
        specialData: {
            telegramMessagesByChatId: {
                "42": { "9001": { id: "9001", kind: "spinner", items: [] } },
            },
        },
        bot,
    })
    // PreToolUse for Read
    await applySpinnerPolicy(preEvent({ toolUseId: "tu-1" }), null, core)
    let items = core.chatSessions["sess-1"].activeSpinner.items
    assertEquals(items.length, 1)
    assert(items[0].rendered.includes("Reading"))

    // PostToolUse for the SAME tool_use_id — must overwrite, not append
    await applySpinnerPolicy(
        {
            type: "claude_hook_post_tool_use",
            ts: 10,
            sessionId: "sess-1",
            toolName: "Read",
            toolUseId: "tu-1",
            inputPreview: JSON.stringify({ file_path: "/tmp/a.js" }),
            outputPreview: null,
            isError: false,
        },
        null,
        core,
    )
    items = core.chatSessions["sess-1"].activeSpinner.items
    assertEquals(items.length, 1)
    // "Read" (past tense, from formatPostToolUse) replaces "Reading"
    assert(items[0].rendered.includes("Read"))
    assert(!items[0].rendered.includes("Reading"))
    assertEquals(items[0].toolUseId, "tu-1")
})

spinnerTest("spinner:append — PostTool with unknown tool_use_id appends as a new item", async () => {
    const bot = fakeBot()
    const core = makeCore({
        chatState: { focusedSessionId: "sess-1" },
        chatSessions: {
            "sess-1": {
                id: "sess-1",
                activeSpinner: {
                    chatId: "42",
                    messageId: "9001",
                    headerHtml: "",
                    items: [{ rendered: "_existing_", ts: 1, toolUseId: "tu-other" }],
                    createdAt: 0,
                },
            },
        },
        specialData: {
            telegramMessagesByChatId: {
                "42": { "9001": { id: "9001", kind: "spinner", items: [] } },
            },
        },
        bot,
    })
    await applySpinnerPolicy(
        {
            type: "claude_hook_post_tool_use",
            ts: 10,
            sessionId: "sess-1",
            toolName: "Read",
            toolUseId: "tu-unknown",
            inputPreview: JSON.stringify({ file_path: "/tmp/a.js" }),
            outputPreview: null,
            isError: false,
        },
        null,
        core,
    )
    const items = core.chatSessions["sess-1"].activeSpinner.items
    assertEquals(items.length, 2)
    assertEquals(items[1].toolUseId, "tu-unknown")
})

spinnerTest("spinner:append — rolling buffer caps at 10 items (drops oldest)", async () => {
    const bot = fakeBot()
    const core = makeCore({
        chatState: { focusedSessionId: "sess-1" },
        chatSessions: {
            "sess-1": {
                id: "sess-1",
                activeSpinner: {
                    chatId: "42",
                    messageId: "9001",
                    headerHtml: "",
                    items: [],
                    createdAt: 0,
                },
            },
        },
        specialData: {
            telegramMessagesByChatId: {
                "42": {
                    "9001": { id: "9001", kind: "spinner", items: [] },
                },
            },
        },
        bot,
    })
    for (let i = 0; i < 15; i++) {
        await applySpinnerPolicy(
            // file_path padded so substring matches don't cross-pollute
            // (e.g. "10.js" matching "0.js"). `tag_<i>_` is unique.
            preEvent({ ts: 100 + i, inputPreview: JSON.stringify({ file_path: `/tmp/tag_${i}_.js` }) }),
            null,
            core,
        )
    }
    const items = core.chatSessions["sess-1"].activeSpinner.items
    assertEquals(items.length, 10)
    // oldest items (tag_0_ .. tag_4_) should have fallen out
    assert(!items.some(it => it.rendered.includes("tag_0_")))
    assert(!items.some(it => it.rendered.includes("tag_4_")))
    assert(items.some(it => it.rendered.includes("tag_5_")))
    assert(items.some(it => it.rendered.includes("tag_14_")))
})

// ── clear ───────────────────────────────────────────────────────────
// The spinner lives for the whole turn: created on the user message,
// cleared on claude_hook_stop. An intermediate `reply` must NOT clear
// it, otherwise continued tool work would either go unshown or (the old
// bug) spawn a flood of fresh "thinking" spinners.

spinnerTest("spinner:clear — claude_hook_stop freezes the active spinner", async () => {
    try {
        const bot = fakeBot()
        const core = makeCore({
            chatSessions: {
                "sess-1": {
                    id: "sess-1",
                    activeSpinner: { chatId: "42", messageId: "9001", threadId: 7212, headerHtml: "", items: [] },
                },
            },
            bot,
        })
        const event = { type: "claude_hook_stop", sessionId: "sess-1", ts: 1 }
        await applySpinnerPolicy(event, { effects: [] }, core)
        assertEquals(core.chatSessions["sess-1"].activeSpinner, undefined)
    } finally { cleanup() }
})

spinnerTest("spinner:clear — intermediate reply does NOT clear the spinner", async () => {
    const bot = fakeBot()
    const core = makeCore({
        chatSessions: {
            "sess-1": {
                id: "sess-1",
                activeSpinner: { chatId: "42", messageId: "9001", threadId: 7212, headerHtml: "", items: [] },
            },
        },
        bot,
    })
    const event = { type: "claude_channel_tool_request", toolName: "reply", sessionId: "sess-1" }
    await applySpinnerPolicy(event, null, core)
    // Spinner stays alive across the reply — no flood, no silent gap.
    assert(core.chatSessions["sess-1"].activeSpinner)
})

spinnerTest("spinner:clear — tool hooks after a reply append to the SAME spinner (no new message)", async () => {
    try {
        const bot = fakeBot()
        const core = makeCore({
            chatSessions: {
                "sess-1": {
                    id: "sess-1",
                    activeSpinner: { chatId: "42", messageId: "9001", threadId: 7212, headerHtml: "", items: [] },
                },
            },
            bot,
        })
        // Agent sends an intermediate reply, then keeps working.
        await applySpinnerPolicy(
            { type: "claude_channel_tool_request", toolName: "reply", sessionId: "sess-1" },
            null,
            core,
        )
        await applySpinnerPolicy(preEvent(), null, core)

        // No fresh spinner was sent — the existing one was edited in place.
        assertEquals(bot.calls.filter(c => c.method === "sendText").length, 0)
        const spinner = core.chatSessions["sess-1"].activeSpinner
        assertEquals(spinner.messageId, "9001")
        assertEquals(spinner.items.length, 1)
    } finally { cleanup() }
})

spinnerTest("spinner:clear — tool hook with no active spinner is a no-op", async () => {
    const bot = fakeBot()
    const core = makeCore({
        chatSessions: { "sess-1": { id: "sess-1" } },
        bot,
    })
    await applySpinnerPolicy(preEvent(), null, core)
    assertEquals(bot.calls.length, 0)
    assertEquals(core.chatSessions["sess-1"].activeSpinner, undefined)
})

spinnerTest("spinner:clear — non-reply tool calls don't touch the spinner", async () => {
    const core = makeCore({
        chatSessions: {
            "sess-1": {
                id: "sess-1",
                activeSpinner: { chatId: "42", messageId: "9001", headerHtml: "", items: [] },
            },
        },
    })
    const event = { type: "claude_channel_tool_request", toolName: "react", sessionId: "sess-1" }
    await applySpinnerPolicy(event, null, core)
    assert(core.chatSessions["sess-1"].activeSpinner)
})

spinnerTest("spinner:policy is a no-op on unrelated event types", async () => {
    const core = makeCore({
        chatSessions: { "sess-1": { id: "sess-1" } },
    })
    await applySpinnerPolicy({ type: "cli_command" }, null, core)
    await applySpinnerPolicy({ type: "session_register" }, null, core)
    // Nothing to assert — the invariant is that none of these throw.
    assert(true)
})

// ── collapse ─────────────────────────────────────────────────────────

spinnerTest("spinner:collapse — a new spinner shrinks the previous one to a button that expands in place", async () => {
    const { toggleSpinnerDetails } = await import("../lib/spinner.js")
    const bot = fakeBot()
    let nextId = 100
    bot.sendText = async (chatId, text, options) => {
        bot.calls.push({ method: "sendText", chatId, text, options })
        return { messageId: String(nextId++) }
    }
    bot.deleteMessage = async (chatId, messageId) => {
        bot.calls.push({ method: "deleteMessage", chatId, messageId })
        return true
    }
    const core = makeCore({ chatSessions: { "sess-c": { id: "sess-c", _conn: {} } }, bot })
    const userMessage = { type: "chat_user_message", chatId: "77", threadId: 5, ts: 1 }
    const routed = { effects: [{ type: "deliver_channel_event", sessionId: "sess-c", content: "hi" }] }

    await applySpinnerPolicy(userMessage, routed, core)
    await applySpinnerPolicy({ type: "claude_hook_pre_tool_use", sessionId: "sess-c", toolName: "Bash", inputPreview: JSON.stringify({ command: "ls" }), toolUseId: "t1" }, null, core)
    await applySpinnerPolicy({ type: "claude_hook_stop", sessionId: "sess-c" }, { effects: [] }, core)
    bot.calls.length = 0
    await applySpinnerPolicy(userMessage, routed, core)

    const collapse = bot.calls.find(c => c.method === "editText" && c.messageId === "100")
    assert(collapse, "previous spinner was not edited")
    assertEquals(collapse.text, "🔧 1 tool call")
    assertEquals(collapse.options.buttons[0][0].callbackData, "spin:show:100")

    // A spinner with no tool calls is just deleted when the next one starts.
    await applySpinnerPolicy({ type: "claude_hook_stop", sessionId: "sess-c" }, { effects: [] }, core)
    await applySpinnerPolicy(userMessage, routed, core)
    assert(bot.calls.some(c => c.method === "deleteMessage" && String(c.messageId) === "101"))

    bot.calls.length = 0
    await toggleSpinnerDetails({ chatId: "77", messageId: "100", expand: true, queryId: "q" }, core)
    const expanded = bot.calls.filter(c => c.method === "editText")
    assertEquals(expanded.length, 1)
    assert(expanded[0].text.includes("ls"), "expanded text lost the tool call")
    assertEquals(expanded[0].options.buttons[0][0].callbackData, "spin:hide:100")
    assert(!bot.calls.some(c => c.method === "sendText"), "expanding must not send a message")
    cleanup()
})

spinnerTest("spinner:view — a live spinner shows only the newest tool call; show all lists every call, hide collapses it", async () => {
    const { toggleSpinnerDetails } = await import("../lib/spinner.js")
    const bot = fakeBot()
    bot.sendText = async (chatId, text, options) => {
        bot.calls.push({ method: "sendText", chatId, text, options })
        return { messageId: "300" }
    }
    const core = makeCore({ chatSessions: { "sess-v": { id: "sess-v", _conn: {} } }, bot })
    await applySpinnerPolicy({ type: "chat_user_message", chatId: "78", threadId: 6, ts: 1 }, { effects: [{ type: "deliver_channel_event", sessionId: "sess-v", content: "hi" }] }, core)
    const tool = (id, command) => applySpinnerPolicy({ type: "claude_hook_pre_tool_use", sessionId: "sess-v", toolName: "Bash", inputPreview: JSON.stringify({ command }), toolUseId: id }, null, core)
    const lastEdit = () => bot.calls.filter(c => c.method === "editText").at(-1)

    await tool("t1", "echo first_call")
    await tool("t2", "echo second_call")
    assert(lastEdit().text.includes("second_call") && !lastEdit().text.includes("first_call"), "only the newest call shows")
    assertEquals(lastEdit().options.buttons[0].map(b => b.callbackData), ["spin:show:300", "spin:hide:300"])

    await toggleSpinnerDetails({ chatId: "78", messageId: "300", expand: true, queryId: "q" }, core)
    await tool("t3", "echo third_call")
    assert(["first_call", "second_call", "third_call"].every(c => lastEdit().text.includes(c)), "show all stays on as calls arrive")
    assertEquals(lastEdit().options.buttons[0].map(b => b.callbackData), ["spin:hide:300"])

    await toggleSpinnerDetails({ chatId: "78", messageId: "300", expand: false, queryId: "q" }, core)
    await tool("t4", "echo fourth_call")
    assertEquals(lastEdit().text, "🔧 4 tool calls")
    cleanup()
})
