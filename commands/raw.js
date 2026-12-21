// commands/raw.js — Action-returning hot commands.
//
// Streams text straight into a session's dtach socket character-by-character
// (with a slight pause between each char) and a trailing Enter, as if it
// were typed at the attached terminal. Useful for feeding input to whatever
// program is currently running in the session — a shell, a REPL, a prompt —
// not just Claude's TUI.
//
// /raw_up, /raw_down, /raw_left, /raw_right send the corresponding arrow
// keystroke instead: one atomic write, no Enter.

import { versionedImport } from "../lib/version.js"
const { dbg } = await versionedImport("../lib/logging.js", import.meta)
const { resolveCommandSession, peekTimerEffect } = await versionedImport("../lib/command-session.js", import.meta)
const { sendEffect } = await versionedImport("../lib/pure/reply-to.js", import.meta)
const { backendForSession } = await versionedImport("../lib/agent-backends/index.js", import.meta)

// No terminal (Codex/local): /raw text becomes a message, Ctrl+C an interrupt, other keys are refused.
const hasTerminal = (session) => backendForSession(session).capabilities.rawInput && Boolean(session.dtachSocket)
const noKeysEffect = (replyTo, session, what) =>
    sendEffect(replyTo, `Session "${session.id}" runs on ${backendForSession(session).name}, which has no terminal to press ${what} in.`)

export const tips = [
    "/raw <text> types text into the focused session char-by-char, then presses Enter.",
    "/raw feeds input to whatever program is attached — a shell, a REPL, a prompt — not just Claude.",
    "/raw_up, /raw_down, /raw_left, /raw_right press arrow keys — handy for picking from a TUI menu.",
    "/ctrl+<letter> presses a control key in the session's terminal — /ctrl+b, /ctrl+c, ...",
    "//foo is shorthand for /raw /foo — the way to reach a slash command that belongs to the session's own TUI.",
]

export const descriptions = {
    raw: "Type text into a session's terminal char-by-char, then Enter",
    raw_up: "Press the up arrow key in a session's terminal",
    raw_down: "Press the down arrow key in a session's terminal",
    raw_left: "Press the left arrow key in a session's terminal",
    raw_right: "Press the right arrow key in a session's terminal",
    ctrl: "Press Ctrl+<letter> in a session's terminal, e.g. /ctrl+b",
}

// The bytes a terminal emulator sends for the arrow keys in normal
// (non-application) cursor mode.
const ARROW_KEYS = {
    raw_up: "\x1b[A",
    raw_down: "\x1b[B",
    raw_right: "\x1b[C",
    raw_left: "\x1b[D",
}

const makeArrowCommand = (cmdName) => (event, core) => {
    const { action, session, replyTo } = resolveCommandSession(event, core, `cmd/${cmdName}`, { needsTerminal: false })
    if (action) { return action }
    if (!hasTerminal(session)) { return { effects: [noKeysEffect(replyTo, session, "arrow keys")] } }

    dbg("RAW", `sending ${cmdName} to session ${session.id}`)
    return {
        effects: [
            // atomic: an arrow key is an escape SEQUENCE — split across
            // reads, the lone ESC reads as the Escape key instead.
            { type: "send_raw_input_to_claude", sessionId: session.id, text: ARROW_KEYS[cmdName], submit: false, atomic: true },
            peekTimerEffect(event, cmdName),
        ],
    }
}

// `/ctrl+b`, `/ctrl b` and `/ctrl_b` all press Ctrl+B. The command parser
// only captures `\w+`, so "/ctrl+b" arrives as command "ctrl" with "+b"
// still in the text — the argument is parsed from the raw text here.
const ctrlCommand = (event, core) => {
    const { action, session, replyTo } = resolveCommandSession(event, core, "cmd/ctrl", { needsTerminal: false })
    if (action) { return action }

    const arg = (event.text ?? "").replace(/^\/\w+/, "").replace(/^[+\s_-]+/, "").trim().toLowerCase()
    if (!/^[a-z]$/.test(arg)) {
        return { effects: [sendEffect(replyTo, "Usage: /ctrl+<letter> — e.g. /ctrl+b or /ctrl c")] }
    }

    // Ctrl+letter is the letter's alphabet position as a raw byte (Ctrl+A
    // = 0x01 ... Ctrl+Z = 0x1a).
    if (!hasTerminal(session)) {
        if (arg !== "c") { return { effects: [noKeysEffect(replyTo, session, `Ctrl+${arg.toUpperCase()}`)] } }
        dbg("RAW", `ctrl+c on terminal-less session ${session.id} → interrupt`)
        return { effects: [{ type: "interrupt_session", sessionId: session.id }, peekTimerEffect(event, "ctrl")] }
    }
    const byte = String.fromCharCode(arg.charCodeAt(0) - 96)
    dbg("RAW", `sending ctrl+${arg} to session ${session.id}`)
    return {
        effects: [
            { type: "send_raw_input_to_claude", sessionId: session.id, text: byte, submit: false, atomic: true },
            peekTimerEffect(event, "ctrl"),
        ],
    }
}

export const commands = {
    ctrl: ctrlCommand,
    crtl: ctrlCommand,
    raw: (event, core) => {
        const { action, session, replyTo } = resolveCommandSession(event, core, "cmd/raw", { needsTerminal: false })
        if (action) { return action }

        // Everything after the command name is the literal text to inject.
        // Preserve it verbatim — no trimming of internal whitespace. With no
        // argument the text is empty, which just sends the trailing Enter.
        const text = (event.text ?? "").replace(/^\/raw\s?/, "")

        if (!hasTerminal(session)) {
            if (text.trim() === "") { return { effects: [noKeysEffect(replyTo, session, "Enter")] } }
            dbg("RAW", `sending ${text.length} chars to terminal-less session ${session.id} as a message`)
            return {
                effects: [
                    { type: "send_text_to_claude", sessionId: session.id, text, kind: "prompt" },
                    peekTimerEffect(event, "raw"),
                ],
            }
        }

        dbg("RAW", `injecting ${text.length} chars to session ${session.id}`)
        return {
            effects: [
                { type: "send_raw_input_to_claude", sessionId: session.id, text },
                peekTimerEffect(event, "raw"),
            ],
        }
    },
    raw_up: makeArrowCommand("raw_up"),
    raw_down: makeArrowCommand("raw_down"),
    raw_left: makeArrowCommand("raw_left"),
    raw_right: makeArrowCommand("raw_right"),
}
