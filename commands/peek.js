// commands/peek.js — Action-returning hot command.
//
// Asks the session's agent backend for its current screen and sends it
// back as a fenced block. What "screen" means is the backend's business:
// Claude replays raw pty bytes through a VT100 emulator, a local-model
// session returns the tail of its transcript.

import { existsSync } from "node:fs"
import { versionedImport } from "../lib/version.js"
const { loadAccess } = await versionedImport("../lib/access.js", import.meta)
const { commandScope } = await versionedImport("../lib/command-scope.js", import.meta)
const { dbg } = await versionedImport("../lib/logging.js", import.meta)
const { paths } = await versionedImport("../lib/paths.js", import.meta)
const { escapeMarkdown: escMd } = await versionedImport("../lib/pure/markdown.js", import.meta)
const { backendForSession } = await versionedImport("../lib/agent-backends/index.js", import.meta)
const { replyToFromEvent, sendEffect } = await versionedImport("../lib/pure/reply-to.js", import.meta)
const { listensToChat, heldReplyTarget } = await versionedImport("../lib/listen-mode.js", import.meta)

export const tips = [
    "/peek shows what a session is doing right now — no need to attach.",
    "/peek w=60 h=40 resizes the virtual screen; /peek <session_id> peeks at a specific session.",
    "/peek lines=1000 ingests more raw log history before replaying.",
]

const DEFAULT_WIDTH = 80
const DEFAULT_HEIGHT = 50
// Peek starts by replaying the last DEFAULT_HISTORY_START lines of raw
// dtach log bytes through the VT100 emulator. If the rendered virtual
// screen ends up shorter than the target height (e.g. a short session
// or a recent clear-screen), we double the history window and re-render
// until either the screen fills up or we've consumed the entire log.
const DEFAULT_HISTORY_START = 3000

// Claude Code's TUI refuses to render below ~60 cols, so that's the
// min virtual screen width we can ask for. But Telegram on narrow
// phones is happier with ~50-char lines, so after rendering we run
// each line through a word-wrapper that preserves the original
// leading indent on wrapped continuation lines.
const SMART_WRAP_WIDTH = 40

// Telegram caps a single message at 4096 characters. Our reply wraps
// the rendered screen in `<header>\n\`\`\`...\`\`\``, so we reserve a
// small overhead budget for the markdown fence, the separating newline,
// and any expansion from escapeMarkdown (e.g. `*` → `\*`).
const TELEGRAM_MAX_MESSAGE_CHARS = 4096
const MD_WRAPPER_OVERHEAD_CHARS = 20
const TRUNCATION_PREFIX = "...\n"

// Jeff's spec: after sending, keep editing the screen in every 5s for 10-20s.
const LIVE_REFRESH_INTERVAL_MS = 5000
const LIVE_WATCH_MS = 15000
const LIVE_REFRESH_COUNT = LIVE_WATCH_MS / LIVE_REFRESH_INTERVAL_MS

/** The synthetic /peek that re-renders into the message the last one sent. */
function liveRefreshTimer(event, refreshesLeft) {
    return {
        delayMs: LIVE_REFRESH_INTERVAL_MS,
        event: {
            type: "chat_user_message",
            chatId: event.chatId,
            threadId: event.threadId ?? null,
            chatType: event.chatType,
            userId: event.userId,
            username: event.username ?? null,
            messageId: `peek_live_${Date.now()}`,
            text: event.text,
            peekRefreshesLeft: refreshesLeft,
            sentMessageId: event.sentMessageId,
            sentChatId: event.sentChatId,
        },
    }
}

/**
 * Wrap a single line to `maxWidth` columns, preserving its original
 * leading whitespace indent on continuation lines. Breaks at the last
 * space within the window when possible, hard-cuts otherwise.
 */
function smartWrapLine(line, maxWidth) {
    const stripped = line.replace(/\s+$/, "")
    if (stripped.length <= maxWidth) { return stripped }
    const indent = stripped.match(/^\s*/)[0]
    // If the indent is too deep, truncate it so we still have room for
    // content. Reserve at least half of maxWidth for the body text,
    // otherwise deeply-indented lines degenerate to one char per line.
    const maxIndent = Math.floor(maxWidth / 2)
    const effectiveIndent = indent.length > maxIndent ? indent.slice(0, maxIndent) : indent
    const bodyWidth = Math.max(1, maxWidth - effectiveIndent.length)
    let remaining = stripped.slice(indent.length)
    const pieces = []
    while (remaining.length > bodyWidth) {
        let breakAt = remaining.lastIndexOf(" ", bodyWidth)
        if (breakAt <= 0) {
            breakAt = bodyWidth
        }
        pieces.push(remaining.slice(0, breakAt).replace(/\s+$/, ""))
        remaining = remaining.slice(breakAt).replace(/^\s+/, "")
    }
    if (remaining.length > 0) { pieces.push(remaining) }
    return pieces.map((p) => effectiveIndent + p).join("\n")
}

function smartWrap(text, maxWidth) {
    return text.split("\n").map((l) => smartWrapLine(l, maxWidth)).join("\n")
}

export const descriptions = {
    peek: "Show the current virtual screen of a session",
}

export const commands = {
    peek: async (event, core) => {
        const access = loadAccess()
        const scope = commandScope(event, core, access)
        if (!scope.allowed) { return { effects: [] } }

        const replyTo = replyToFromEvent(event, "cmd/peek")
        // A live refresh edits the first /peek's message, silently skipping a session that went away.
        const isRefresh = event.sentMessageId != null && typeof event.peekRefreshesLeft === "number"
        if (isRefresh) {
            const out = await renderPeek(event, core, replyTo, scope)
            if (!out.text) { return { effects: [] } }
            const effects = [{
                type: "edit_telegram_message",
                chatId: event.sentChatId,
                messageId: event.sentMessageId,
                text: out.text,
                options: { parse_mode: "Markdown" },
            }]
            if (event.peekRefreshesLeft > 1) {
                effects.push({ type: "set_timer", ...liveRefreshTimer(event, event.peekRefreshesLeft - 1) })
            }
            return { effects }
        }
        const out = await renderPeek(event, core, replyTo, scope)
        if (!out.text) { return { effects: out.effects } }
        const send = sendEffect(out.replyTo, out.text, { parse_mode: "Markdown" })
        send.afterSendTimer = liveRefreshTimer(event, LIVE_REFRESH_COUNT)
        return { effects: [send] }
    },
}

/** The peeked session's screen as `{ text, replyTo }`, or `{ effects }` explaining why not. */
async function renderPeek(event, core, replyTo, scope) {
    const argText = (event.text ?? "").replace(/^\/peek\s*/, "").trim()
    const args = argText.split(/\s+/).filter(Boolean)

    let targetId = null
    let width = DEFAULT_WIDTH
    let height = DEFAULT_HEIGHT
    let historyStart = DEFAULT_HISTORY_START
    for (const arg of args) {
        const kv = arg.match(/^([whl]|w|h|lines|width|height)=(\d+)$/i)
        if (kv) {
            const key = kv[1].toLowerCase()
            const val = parseInt(kv[2], 10)
            if (key === "w" || key === "width") { width = val }
            else if (key === "h" || key === "height") { height = val }
            else if (key === "l" || key === "lines") { historyStart = val }
            continue
        }
        if (/^\d+$/.test(arg)) {
            historyStart = parseInt(arg, 10)
        } else {
            targetId = arg
        }
    }

    // A command center topic or a group chat already names its
    // session, so peek that one rather than whatever has focus.
    if (!targetId && scope.sessionId) {
        dbg("PEEK", `chat ${event.chatId}/${event.threadId ?? "-"} → session ${scope.sessionId}`)
        targetId = scope.sessionId
    }

    const sessionsMap = core.chatSessions ?? {}
    const sessions = Object.values(sessionsMap)
    let session = null
    if (targetId) {
        session = sessions.find(s => s.id === targetId)
        if (!session) {
            // The session may have just been spawned — its topic is
            // already bound to this id (so we resolved it above), but
            // its shim hasn't registered yet, so it's not in
            // chatSessions. The dtach log exists from spawn time, so
            // peek it directly by deriving the path from the id.
            const logFile = paths.dtachLogFile(targetId)
            if (existsSync(logFile)) {
                dbg("PEEK", `${targetId} not in chatSessions but log exists — peeking detached`)
                session = { id: targetId, dtachSocket: paths.dtachSockFile(targetId), title: null }
            } else {
                return { effects: [sendEffect(replyTo, `Session "${targetId}" not found. Use /list_sessions to see available sessions.`)] }
            }
        }
    } else {
        const focusedId = core.chatState?.focusedSessionId
        if (focusedId) {
            session = sessions.find(s => s.id === focusedId)
        }
        if (!session && sessions.length > 0) {
            session = sessions[0]
        }
    }
    if (!session) { return { effects: [sendEffect(replyTo, "No active sessions.")] } }

    const backend = backendForSession(session)
    if (!backend.capabilities.screen) {
        return { effects: [sendEffect(replyTo, `Session "${session.id}" runs on the "${backend.name}" backend, which has no screen to peek at.`)] }
    }

    let screen
    let historyUsed = 0
    try {
        const out = await backend.readScreen({ session, width, height, historyStart })
        if (!out.ok) {
            return { effects: [sendEffect(replyTo, `Can't peek at "${session.id}": ${out.detail}`)] }
        }
        screen = smartWrap(out.screen, SMART_WRAP_WIDTH)
        historyUsed = out.historyUsed ?? 0
    } catch (e) {
        dbg("PEEK", "readScreen failed:", e)
        return { effects: [sendEffect(replyTo, `Failed to render session "${session.id}".`)] }
    }
    if (!screen.trim()) {
        return { effects: [sendEffect(replyTo, `Session "${session.id}" rendered an empty screen.`)] }
    }
    // A screen snapshot is raw scrollback: filenames, the names of
    // people in other chats, whatever the agent was reasoning about.
    // It must never land in a chat the session is only listening to,
    // even during an unlocked turn — it goes to the session's own
    // command-center topic instead, where /peek output belongs.
    let screenReplyTo = replyTo
    if (listensToChat(session, event.chatId, core)) {
        const ccTarget = heldReplyTarget(core, session.id)
        if (ccTarget) {
            dbg("PEEK", `${session.id} listens to ${event.chatId} — screen routed to its topic`)
            screenReplyTo = ccTarget
        }
    }
    const header = `${session.id}${session.title ? ` (${session.title})` : ""} [${width}x${height}, ${historyUsed}L]:`
    let body = screen
    const bodyBudget = TELEGRAM_MAX_MESSAGE_CHARS - header.length - MD_WRAPPER_OVERHEAD_CHARS
    if (body.length > bodyBudget) {
        body = TRUNCATION_PREFIX + body.slice(-(bodyBudget - TRUNCATION_PREFIX.length))
    }

    return { replyTo: screenReplyTo, text: `${escMd(header)}\n\`\`\`\n${body}\n\`\`\`` }
}
