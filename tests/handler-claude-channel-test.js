// tests/handler-claude-channel-test.js
//
// Unit tests for lib/event-handlers/claude-channel.js — the shim-side
// tool dispatcher (reply / react / edit / set_title / reload /
// new_command / download_attachment).

import { assertEquals, assert } from "https://deno.land/std@0.224.0/assert/mod.ts"
import { setupTempPaths, makeCore, fakeConn, effectsOfType, get, paths } from "./_helpers.js"

setupTempPaths("cbg-chan-test-")

const mod = await import("../lib/event-handlers/claude-channel.js")
const handle = mod.default

function makeEvent(toolName, args = {}, overrides = {}) {
    return {
        type: "claude_channel_tool_request",
        ts: 1_000,
        sessionId: "sess-1",
        requestId: "req-1",
        toolName,
        args,
        _conn: fakeConn("shim"),
        ...overrides,
    }
}

Deno.test("claude-channel: reply emits send_text_to_user with recordAs metadata", () => {
    const core = makeCore()
    const action = handle(makeEvent("reply", { chat_id: "42", text: "hi" }), core)
    const sends = effectsOfType(action, "send_text_to_user")
    assertEquals(sends.length, 1)
    // Every agent reply is prepended with a /chat_<id> routing header.
    assertEquals(sends[0].text, "/chat_sess-1\n\nhi")
    assertEquals(sends[0].chatId, "42")
    assertEquals(sends[0].recordAs.from, "agent")
    assertEquals(sends[0].recordAs.kind, "regular")
    assertEquals(sends[0].recordAs.sessionId, "sess-1")
    // recordAs.text keeps the original (pre-header) text so cold storage
    // history isn't polluted with the display-only routing prefix.
    assertEquals(sends[0].recordAs.text, "hi")
})

Deno.test("claude-channel: /tldr — reply over the limit is rejected, nothing sent", () => {
    const core = makeCore({ chatState: { tldrMaxChars: 10 } })
    const action = handle(makeEvent("reply", { chat_id: "42", text: "x".repeat(50) }), core)
    // No message goes to the user.
    assertEquals(effectsOfType(action, "send_text_to_user").length, 0)
    // The agent gets an isError tool_response telling it to be concise.
    const responds = effectsOfType(action, "ipc_respond")
    assertEquals(responds.length, 1)
    assertEquals(responds[0].message.result.isError, true)
    assert(responds[0].message.result.content[0].text.includes("like a human"))
})

Deno.test("claude-channel: /tldr — reply under the limit sends normally", () => {
    const core = makeCore({ chatState: { tldrMaxChars: 100 } })
    const action = handle(makeEvent("reply", { chat_id: "42", text: "short answer" }), core)
    assertEquals(effectsOfType(action, "send_text_to_user").length, 1)
})

Deno.test("claude-channel: reply header includes session title when set", () => {
    const core = makeCore({
        chatSessions: {
            "sess-1": { id: "sess-1", title: "cbg / master" },
        },
    })
    const action = handle(makeEvent("reply", { chat_id: "42", text: "hi" }), core)
    const sends = effectsOfType(action, "send_text_to_user")
    assertEquals(sends[0].text, "/chat_sess-1 (cbg / master)\n\nhi")
})

Deno.test("claude-channel: reply markdown format leaves /chat_ bare so it stays tappable", () => {
    // The /chat_<id> must NOT be wrapped in `code` or ```pre``` — Telegram
    // auto-detects bare /command text as a bot command and makes it
    // tap-to-send. Wrapping would turn it into tap-to-copy, which is
    // not what we want.
    const core = makeCore({
        chatSessions: {
            "sess-1": { id: "sess-1", title: "cbg / master" },
        },
    })
    const action = handle(makeEvent("reply", {
        chat_id: "42",
        text: "*hi*",
        format: "markdown",
    }), core)
    const sends = effectsOfType(action, "send_text_to_user")
    assertEquals(
        sends[0].text,
        "/chat_sess-1 (_cbg / master_)\n\n*hi*",
    )
    assertEquals(sends[0].options.parse_mode, "Markdown")
})

Deno.test("claude-channel: reply with NO format defaults to markdown (rendered)", () => {
    // Agents constantly write markdown but omit format:"markdown". The
    // default is now markdown (safe — rendered to entities, see
    // lib/pure/telegram-markdown.js), so their formatting renders.
    const core = makeCore({
        chatSessions: { "sess-1": { id: "sess-1", title: "cbg / master" } },
    })
    const action = handle(makeEvent("reply", { chat_id: "42", text: "*hi*" }), core)
    const sends = effectsOfType(action, "send_text_to_user")
    assertEquals(sends[0].options.parse_mode, "Markdown")
})

Deno.test("claude-channel: reply with explicit format:text stays plain", () => {
    const core = makeCore({
        chatSessions: { "sess-1": { id: "sess-1", title: "cbg / master" } },
    })
    const action = handle(makeEvent("reply", { chat_id: "42", text: "*hi*", format: "text" }), core)
    const sends = effectsOfType(action, "send_text_to_user")
    assertEquals(sends[0].options.parse_mode, undefined)
})

// Regression: when a reply lands in the CC group's General topic (chat_id
// is the CC group AND the session has no topic-thread bound), the user has
// no thread context to identify which agent is talking. The header switches
// to a verbose form including topic, cwd, branch, pid.
Deno.test("claude-channel: reply landing in General gets verbose header (topic/cwd/branch/pid)", () => {
    Deno.writeTextFileSync(paths.ACCESS_FILE, JSON.stringify({
        dmPolicy: "pairing",
        allowFrom: ["999"],
        groups: {},
        pending: {},
        commandCenterChatId: "-100CC",
    }))
    const core = makeCore({
        chatSessions: {
            "sess-1": {
                id: "sess-1",
                title: "dimos / master",
                cwd: "/home/jeff/repos/dimos",
                gitBranch: "main",
                pid: 4321,
            },
        },
    })
    // Reply chat_id IS the CC group, AND session has no topicMap entry.
    const action = handle(makeEvent("reply", { chat_id: "-100CC", text: "build done" }), core)
    const sends = effectsOfType(action, "send_text_to_user")
    assertEquals(sends.length, 1)
    const headerPart = sends[0].text.split("\n\n")[0]
    assert(headerPart.includes("/chat_sess-1"), `header missing /chat_: ${headerPart}`)
    assert(headerPart.includes("dimos / master"), `header missing title: ${headerPart}`)
    assert(headerPart.includes("/home/jeff/repos/dimos"), `header missing cwd: ${headerPart}`)
    assert(headerPart.includes("main"), `header missing branch: ${headerPart}`)
    assert(headerPart.includes("4321"), `header missing pid: ${headerPart}`)
    assert(/landed in General/.test(headerPart), `header missing General notice: ${headerPart}`)
})

Deno.test("claude-channel: reply landing in General with markdown format preserves header field characters", () => {
    // Legacy Markdown doesn't need to escape <, >, & — they pass through
    // as-is. Only *, _, `, [, \ get backslash-escaped (none of which
    // appear in this fixture's title/cwd/branch). So the values flow
    // through verbatim.
    Deno.writeTextFileSync(paths.ACCESS_FILE, JSON.stringify({
        dmPolicy: "pairing",
        allowFrom: ["999"],
        groups: {},
        pending: {},
        commandCenterChatId: "-100CC",
    }))
    const core = makeCore({
        chatSessions: {
            "sess-1": {
                id: "sess-1",
                title: "<dangerous>",
                cwd: "/path/with<brackets>",
                gitBranch: "br&anch",
                pid: 99,
            },
        },
    })
    const action = handle(makeEvent("reply", { chat_id: "-100CC", text: "x", format: "markdown" }), core)
    const sends = effectsOfType(action, "send_text_to_user")
    const headerPart = sends[0].text.split("\n\n")[0]
    assert(headerPart.includes("<dangerous>"), `title missing: ${headerPart}`)
    assert(headerPart.includes("<brackets>"))
    assert(headerPart.includes("br&anch"))
})

Deno.test("claude-channel: reply landing in DM (not CC group) keeps terse header", () => {
    Deno.writeTextFileSync(paths.ACCESS_FILE, JSON.stringify({
        dmPolicy: "pairing",
        allowFrom: ["999"],
        groups: {},
        pending: {},
        commandCenterChatId: "-100CC",
    }))
    const core = makeCore({
        chatSessions: {
            "sess-1": { id: "sess-1", title: "x", cwd: "/x", gitBranch: "b", pid: 1 },
        },
    })
    // chat_id is a DM, not the CC group → terse header.
    const action = handle(makeEvent("reply", { chat_id: "999", text: "hi" }), core)
    const sends = effectsOfType(action, "send_text_to_user")
    assertEquals(sends[0].text, "/chat_sess-1 (x)\n\nhi")
})

Deno.test("claude-channel: reply landing in CC group with topic-thread bound keeps terse header (mirrored to topic)", () => {
    Deno.writeTextFileSync(paths.ACCESS_FILE, JSON.stringify({
        dmPolicy: "pairing",
        allowFrom: ["999"],
        groups: {},
        pending: {},
        commandCenterChatId: "-100CC",
    }))
    const core = makeCore({
        chatState: { commandCenter: { topicMap: { "sess-1": "42" }, topicNames: { "42": "mytopic" } } },
        chatSessions: {
            "sess-1": { id: "sess-1", title: "x", cwd: "/x", gitBranch: "b", pid: 1 },
        },
    })
    // Session bound to topic 42, so the un-threaded copy is suppressed
    // and the topic-mirror copy doesn't get the header anyway.
    const action = handle(makeEvent("reply", { chat_id: "-100CC", text: "hi" }), core)
    const sends = effectsOfType(action, "send_text_to_user")
    // Should ONLY emit the topic-mirror send, no DM/General copy.
    assertEquals(sends.length, 1)
    assertEquals(sends[0].options.message_thread_id, 42)
    // The topic-mirror copy is the raw text, no verbose header.
    assertEquals(sends[0].text, "hi")
})

Deno.test("claude-channel: reply to refresh/hook pseudo-chat stays in the session topic", () => {
    Deno.writeTextFileSync(paths.ACCESS_FILE, JSON.stringify({
        dmPolicy: "pairing",
        allowFrom: ["999"],
        groups: {},
        pending: {},
        commandCenterChatId: "-100CC",
    }))
    const core = makeCore({
        chatState: { commandCenter: { topicMap: { "sess-1": "42" }, topicNames: { "42": "dimSLAM" } } },
        chatSessions: {
            "sess-1": { id: "sess-1", title: "x", cwd: "/x", gitBranch: "b", pid: 1 },
        },
    })
    const action = handle(makeEvent("reply", { chat_id: "cbg-internal", text: "hook warning was a false alarm" }), core)
    const sends = effectsOfType(action, "send_text_to_user")
    assertEquals(sends.length, 1)
    assertEquals(sends[0].chatId, "-100CC")
    assertEquals(sends[0].options.message_thread_id, 42)
    assertEquals(sends[0].text, "hook warning was a false alarm")
})

Deno.test("claude-channel: reply without sessionId emits no header", () => {
    const core = makeCore()
    const event = makeEvent("reply", { chat_id: "42", text: "hi" }, { sessionId: null })
    const action = handle(event, core)
    const sends = effectsOfType(action, "send_text_to_user")
    assertEquals(sends[0].text, "hi")
})

Deno.test("claude-channel: reply without a sessionId still works (no clear_spinner)", () => {
    const core = makeCore()
    const event = makeEvent("reply", { chat_id: "42", text: "hi" }, { sessionId: null })
    const action = handle(event, core)
    assertEquals(effectsOfType(action, "clear_session_spinner").length, 0)
    assertEquals(effectsOfType(action, "send_text_to_user").length, 1)
})

Deno.test("claude-channel: reply no longer emits a spinner-clear effect (handled by spinner policy)", () => {
    // Post-Phase-B: the spinner is cleared by onEvent's built-in
    // spinner policy when it observes a claude_channel_tool_request
    // with toolName=reply. The handler itself doesn't emit any
    // clear_session_spinner effect anymore.
    const core = makeCore()
    const action = handle(makeEvent("reply", { chat_id: "42", text: "done" }), core)
    assertEquals(effectsOfType(action, "clear_session_spinner").length, 0)
})

Deno.test("claude-channel: reply records lastOutboundAt on the session", () => {
    const core = makeCore()
    const action = handle(makeEvent("reply", { chat_id: "42", text: "ok" }), core)
    const patch = get(action, "stateChanges.chatSessions.sess-1")
    assertEquals(patch.lastOutboundAt, 1_000)
})

Deno.test("claude-channel: reply clears pendingNudgeAction when it was askAgentToSendChatMessage", () => {
    const core = makeCore({
        chatSessions: {
            "sess-1": {
                id: "sess-1",
                pendingNudgeAction: "askAgentToSendChatMessage",
            },
        },
    })
    const action = handle(makeEvent("reply", { chat_id: "42", text: "ok" }), core)
    const patch = get(action, "stateChanges.chatSessions.sess-1")
    assertEquals(patch.lastOutboundAt, 1_000)
    assertEquals(patch.pendingNudgeAction, "none")
})

Deno.test("claude-channel: reply leaves pendingNudgeAction=taskCheck alone (long task takes priority)", () => {
    const core = makeCore({
        chatSessions: {
            "sess-1": {
                id: "sess-1",
                pendingNudgeAction: "taskCheck",
                longTaskId: "TaskAbc",
            },
        },
    })
    const action = handle(makeEvent("reply", { chat_id: "42", text: "ok" }), core)
    const patch = get(action, "stateChanges.chatSessions.sess-1")
    assertEquals(patch.lastOutboundAt, 1_000)
    // pendingNudgeAction stays untouched — the long task is still the
    // session's primary commitment.
    assertEquals(patch.pendingNudgeAction, undefined)
})

Deno.test("claude-channel: reply with files emits send_file_to_user per file", () => {
    const core = makeCore()
    const action = handle(makeEvent("reply", {
        chat_id: "42",
        text: "caption",
        files: ["/tmp/a.png", "/tmp/b.pdf"],
    }), core)
    const sends = effectsOfType(action, "send_file_to_user")
    assertEquals(sends.length, 2)
    // First file carries the caption (text) with the routing header prepended.
    assertEquals(sends[0].caption, "/chat_sess-1\n\ncaption")
    // Second file has no caption (undefined)
    assertEquals(sends[1].caption, undefined)
})

Deno.test("claude-channel: reply errors on missing chat_id", () => {
    const core = makeCore()
    const action = handle(makeEvent("reply", { text: "x" }), core)
    const ipc = effectsOfType(action, "ipc_respond")
    assertEquals(ipc.length, 1)
    assertEquals(ipc[0].message.result.isError, true)
    assert(ipc[0].message.result.content[0].text.includes("missing chat_id"))
})

Deno.test("claude-channel: react emits send_reaction", () => {
    const core = makeCore()
    const action = handle(makeEvent("react", {
        chat_id: "42",
        message_id: "777",
        emoji: "👍",
    }), core)
    const r = effectsOfType(action, "send_reaction")
    assertEquals(r.length, 1)
    assertEquals(r[0].emoji, "👍")
})

Deno.test("claude-channel: react errors on missing message_id", () => {
    const core = makeCore()
    const action = handle(makeEvent("react", { chat_id: "42", emoji: "👍" }), core)
    assert(effectsOfType(action, "ipc_respond")[0].message.result.isError)
})

Deno.test("claude-channel: edit_message emits edit_telegram_message", () => {
    const core = makeCore()
    const action = handle(makeEvent("edit_message", {
        chat_id: "42",
        message_id: "77",
        text: "updated",
    }), core)
    const edits = effectsOfType(action, "edit_telegram_message")
    assertEquals(edits.length, 1)
    assertEquals(edits[0].text, "updated")
})

Deno.test("claude-channel: set_title stores the trimmed title on the session", () => {
    const core = makeCore({
        chatSessions: { "sess-1": { id: "sess-1", cwd: "/home/me/proj" } },
    })
    const action = handle(makeEvent("set_title", { title: "  my task  " }), core)
    assertEquals(get(action, "stateChanges.chatSessions.sess-1.title"), "my task")
})

Deno.test("claude-channel: set_title derives a title from cwd + gitBranch when empty", () => {
    const core = makeCore({
        chatSessions: {
            "sess-1": { id: "sess-1", cwd: "/home/me/projX", gitBranch: "main" },
        },
    })
    const action = handle(makeEvent("set_title", { title: "" }), core)
    assertEquals(get(action, "stateChanges.chatSessions.sess-1.title"), "projX (main)")
})

Deno.test("claude-channel: reload emits reload_hot_commands", () => {
    const core = makeCore()
    const action = handle(makeEvent("reload"), core)
    assertEquals(effectsOfType(action, "reload_hot_commands").length, 1)
})

Deno.test("claude-channel: new_command writes the file and reloads", () => {
    const core = makeCore()
    const action = handle(makeEvent("new_command", {
        filename: "foo.js",
        code: "export const commands = {}",
    }), core)
    const writes = effectsOfType(action, "write_file")
    assertEquals(writes.length, 1)
    assert(writes[0].path.endsWith("/foo.js"))
    assertEquals(effectsOfType(action, "reload_hot_commands").length, 1)
})

Deno.test("claude-channel: new_command rejects filenames containing slashes", () => {
    const core = makeCore()
    const action = handle(makeEvent("new_command", {
        filename: "../evil.js",
        code: "x",
    }), core)
    assert(effectsOfType(action, "ipc_respond")[0].message.result.isError)
    assertEquals(effectsOfType(action, "write_file").length, 0)
})

Deno.test("claude-channel: new_command rejects non-.js filenames", () => {
    const core = makeCore()
    const action = handle(makeEvent("new_command", {
        filename: "readme.md",
        code: "x",
    }), core)
    assert(effectsOfType(action, "ipc_respond")[0].message.result.isError)
})

Deno.test("claude-channel: download_attachment emits download_telegram_file", () => {
    const core = makeCore()
    const action = handle(makeEvent("download_attachment", { file_id: "ABC123" }), core)
    const downloads = effectsOfType(action, "download_telegram_file")
    assertEquals(downloads.length, 1)
    assertEquals(downloads[0].fileId, "ABC123")
    // Follow-up event routes back through download_complete_for_tool
    assertEquals(downloads[0].followUpEvent.type, "download_complete_for_tool")
    assertEquals(downloads[0].followUpEvent.requestId, "req-1")
})

Deno.test("claude-channel: unknown tool name returns an error response", () => {
    const core = makeCore()
    const action = handle(makeEvent("made_up_tool"), core)
    const ipc = effectsOfType(action, "ipc_respond")
    assertEquals(ipc.length, 1)
    assertEquals(ipc[0].message.result.isError, true)
    assert(ipc[0].message.result.content[0].text.includes("unknown tool"))
})

// ── start_long_well_defined_task ───────────────────────────────────────
//
// This path had NO coverage, and that is how it broke: the handler
// referenced TASK_CHECKIN_MS without importing it, so every call threw a
// ReferenceError after the dbg line. The agent saw only a tool call that
// never came back, and no task was ever created. `deno check` does not
// catch an undefined identifier in plain JS, so only a test that actually
// runs the handler can.

Deno.test("claude-channel: an agent can start its own long task", () => {
    const core = makeCore({
        chatSessions: { "sess-1": { id: "sess-1" } },
        chatState: { commandCenter: { chatId: "42", topicMap: { "sess-1": 77 }, threadMap: { "77": "sess-1" } } },
    })
    const action = handle(makeEvent("start_long_well_defined_task", {
        chat_id: "42",
        description: "port the FAR planner to the new nav stack",
        definition_of_done: "## Done when\nthe planner builds and the tests pass",
    }), core)

    const tasks = get(action, "stateChanges.specialData.longTaskByChatId.42") ?? {}
    const taskId = Object.keys(tasks)[0]
    assert(taskId, "a task should have been created")
    assertEquals(tasks[taskId].state, "in_progress")
    assertEquals(tasks[taskId].workerSessionId, "sess-1")
    // Recorded at creation so orphan alerts and re-homing survive the worker.
    assertEquals(tasks[taskId].threadId, 77)
    assertEquals(get(action, "stateChanges.chatSessions.sess-1.longTaskId"), taskId)
    assertEquals(get(action, "stateChanges.chatSessions.sess-1.pendingNudgeAction"), "taskCheck")

    // The backup watchdog is armed at creation -- an agent-started task
    // used to run with no check-in chain until some other nudge path
    // happened to arm one.
    const timers = effectsOfType(action, "set_timer")
    const checkin = timers.filter((t) => t.event?.type === "task_checkin")
    assertEquals(checkin.length, 1)
    assertEquals(checkin[0].delayMs, 30 * 60 * 1000)
    assertEquals(checkin[0].event.taskId, taskId)

    // And the agent gets a real answer, not a hang.
    const responses = effectsOfType(action, "ipc_respond")
    assertEquals(responses.length, 1)
    assertEquals(responses[0].message.result.isError, undefined)
})

Deno.test("claude-channel: a second long task is refused while one is live", () => {
    const core = makeCore({
        chatSessions: { "sess-1": { id: "sess-1", longTaskId: "TaskA" } },
        chatState: { commandCenter: { chatId: "42", topicMap: { "sess-1": 77 } } },
        specialData: { longTaskByChatId: { "42": { TaskA: { id: "TaskA", state: "in_progress" } } } },
    })
    const action = handle(makeEvent("start_long_well_defined_task", {
        chat_id: "42",
        description: "something else",
        definition_of_done: "## Done when\nnever",
    }), core)

    assertEquals(get(action, "stateChanges.specialData"), undefined)
    const responses = effectsOfType(action, "ipc_respond")
    assertEquals(responses.length, 1)
    assertEquals(responses[0].message.result.isError, true)
})

// tell_session to a topic with no live session wakes it (R1, 2026-11-25)
function sessionlessTopicCore() {
    return makeCore({
        chatState: { commandCenter: { topicNames: { "77": "R1", "19": "m20" }, threadMap: { "19": "sess-1" }, topicMap: { "sess-1": "19" } } },
        chatSessions: { "sess-1": { id: "sess-1", _conn: fakeConn("me") } },
    })
}

for (const target of ["topic:R1", "cbg:R1", "r1"]) {
    Deno.test(`claude-channel: tell_session ${target} with no live session starts one and queues the message for it`, () => {
        const action = handle(makeEvent("tell_session", { target, text: "hello R1" }), sessionlessTopicCore())
        const spawn = effectsOfType(action, "spawn_dtach_session")
        assertEquals(spawn.length, 1)
        assertEquals(spawn[0].topicName, "R1")
        const queue = get(action, "stateChanges.chatState.messageQueue")
        assertEquals(queue.length, 1)
        assertEquals(queue[0].targetSessionId, spawn[0].sessionId)
        assert(queue[0].content.includes("hello R1"))
        assert(queue[0].content.includes('tell_session target="sess-1"'))
        assertEquals(effectsOfType(action, "write_inbox").length, 0)
    })
}

Deno.test("claude-channel: tell_session to a name that is no topic still goes to its inbox", () => {
    const action = handle(makeEvent("tell_session", { target: "my_cli", text: "hi" }), sessionlessTopicCore())
    assertEquals(effectsOfType(action, "spawn_dtach_session").length, 0)
    assertEquals(effectsOfType(action, "write_inbox").length, 1)
})
