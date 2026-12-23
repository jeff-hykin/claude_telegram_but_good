// ---------------------------------------------------------------------------
// lib/spinner.js — session spinner policy + IO.
//
// The spinner is the single "processing..." Telegram message a session
// shows between a user's inbound text and the agent's first `reply`.
// Pre/PostToolUse hooks edit the spinner in place (rolling buffer of
// the last N tool-call lines) so we don't pile up a new notification
// per tool call. When the agent finally calls `reply`, the spinner is
// "frozen" — the next user message starts a brand-new one.
//
// ── Why this file exists (vs. a tooling effect module) ────────────────
//
// An earlier iteration had three effect types — start_session_spinner,
// append_tool_to_spinner, clear_session_spinner — dispatched through
// lib/apply-effect.js. Handlers had to know about the spinner and emit the
// right effect at the right time. The policy was therefore scattered:
// chat-user.js knew "user messages start spinners", claude-hook-*.js
// knew "hooks append", claude-channel.js knew "reply clears". That's
// a cross-cutting concern pretending to be three unrelated handler
// decisions.
//
// The current design makes the spinner a BUILT-IN behavior of
// `onEvent`. After the main handler runs and its effects apply, the
// event-loop dispatcher calls `applySpinnerPolicy(event, action,
// core)` in this file; the policy inspects the event type + the
// action's effects and decides what to do. Handlers never touch the
// spinner explicitly. The only place that mutates spinner state is
// inside onEvent's call chain, so the "only onEvent writes state"
// invariant is preserved.
//
// ── Why direct mutation (bridging concession) ─────────────────────────
//
// Grammy's `sendMessage` returns the newly-assigned `message_id` as a
// Promise. The spinner needs that id recorded in state BEFORE the
// next event is dispatched (otherwise the next Pre/PostToolUse hook
// won't find a spinner to edit — there's a race window). Returning a
// stateChanges patch from a handler wouldn't work because the handler
// can't know the id yet. So the policy mutates `core.chatSessions`
// and `core.specialData` directly, through the core setters, after
// awaiting each Grammy call.
//
// The mutation is documented in main-event-processor.js and CLAUDE.md
// as the ONE approved direct-write site post-Phase-B.
// ---------------------------------------------------------------------------

import { versionedImport } from "./version.js"

const { dbg } = await versionedImport("./logging.js", import.meta)
const { formatPreToolUse, formatPostToolUse } = await versionedImport("./pure/hook-format.js", import.meta)
const { renderMarkdownToEntities } = await versionedImport("./pure/telegram-markdown.js", import.meta)
const { getRandomTip } = await versionedImport("./hot-commands.js", import.meta)
const { recordOutboundMessage, applyMessageRecord } = await versionedImport("./effects/telegram-state.js", import.meta)
const { schedulePersist } = await versionedImport("./effects/persistence.js", import.meta)
const { maybePrependGeneralHeader } = await versionedImport("./effects/telegram-outbound.js", import.meta)
const { applyOutputReplace } = await versionedImport("./output-replace.js", import.meta)
const { paths } = await versionedImport("./paths.js", import.meta)

const ITEMS_CAP = 10
const MAX_MESSAGE_CHARS = 4096

const SPINNER_VERBS = [
    "Accomplishing", "Architecting", "Beboppin'", "Blanching", "Bloviating",
    "Boondoggling", "Bootstrapping", "Brewing", "Canoodling", "Caramelizing",
    "Cascading", "Cerebrating", "Churning", "Clauding", "Cogitating",
    "Combobulating", "Composing", "Computing", "Concocting", "Contemplating",
    "Cooking", "Crafting", "Crunching", "Crystallizing", "Cultivating",
    "Deliberating", "Dilly-dallying", "Discombobulating", "Doodling",
    "Effecting", "Elucidating", "Enchanting", "Envisioning", "Fermenting",
    "Finagling", "Flambéing", "Flibbertigibbeting", "Flummoxing",
    "Forging", "Frolicking", "Gallivanting", "Garnishing", "Generating",
    "Gesticulating", "Germinating", "Grooving", "Harmonizing", "Hatching",
    "Hullaballooing", "Ideating", "Imagining", "Improvising", "Incubating",
    "Inferring", "Infusing", "Jitterbugging", "Julienning", "Kneading",
    "Leavening", "Lollygagging", "Manifesting", "Marinating", "Meandering",
    "Metamorphosing", "Moonwalking", "Moseying", "Mulling", "Musing",
    "Noodling", "Orchestrating", "Osmosing", "Percolating", "Philosophising",
    "Pondering", "Pontificating", "Puttering", "Puzzling",
    "Razzle-dazzling", "Recombobulating", "Reticulating", "Ruminating",
    "Sautéing", "Scampering", "Schlepping", "Seasoning", "Shenaniganing",
    "Shimmying", "Simmering", "Skedaddling", "Spelunking", "Sprouting",
    "Stewing", "Sublimating", "Swirling", "Synthesizing", "Tempering",
    "Thinking", "Tinkering", "Tomfoolering", "Transmuting", "Undulating",
    "Unfurling", "Vibing", "Waddling", "Wandering", "Whirring",
    "Whisking", "Wibbling", "Wrangling", "Zesting", "Zigzagging",
]

let shuffledVerbIndices = []
let verbShufflePos = 0

function refillVerbShuffle() {
    shuffledVerbIndices = SPINNER_VERBS.map((_, i) => i)
    for (let i = shuffledVerbIndices.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[shuffledVerbIndices[i], shuffledVerbIndices[j]] = [shuffledVerbIndices[j], shuffledVerbIndices[i]]
    }
    verbShufflePos = 0
}

function randomVerb() {
    if (verbShufflePos >= shuffledVerbIndices.length) {
        refillVerbShuffle()
    }
    return SPINNER_VERBS[shuffledVerbIndices[verbShufflePos++]]
}

// ── Rendering ────────────────────────────────────────────────────────

function renderHeader() {
    const tip = getRandomTip()
    // Tips are trusted authored markdown (some contain intentional `code`
    // spans). Don't escape — the whole header is rendered to entities, so
    // escaping would turn the tip's backticks into literal characters.
    const tipLine = tip ? `\n\n_did you know:_ ${tip}` : ""
    return `_${randomVerb()}..._${tipLine}`
}

function renderSpinner(headerHtml, items, { latestOnly = false } = {}) {
    // Items are joined with a single newline — no blank-line padding
    // between tool-call lines so the spinner stays compact.
    const shown = items.map(i => i.rendered).filter(Boolean)
    const body = (latestOnly ? shown.slice(-1) : shown).join("\n")
    const combined = body ? `${headerHtml}\n\n${body}` : headerHtml
    if (combined.length <= MAX_MESSAGE_CHARS) {
        return combined
    }
    return combined.slice(0, MAX_MESSAGE_CHARS - 32) + "\n_[truncated]_"
}

// ── State helpers (direct mutation — see file header) ───────────────

function setSessionSpinner(core, sessionId, spinner) {
    const prev = core.chatSessions?.[sessionId]
    if (!prev) { return }
    core.chatSessions = {
        ...core.chatSessions,
        [sessionId]: { ...prev, activeSpinner: spinner },
    }
}

function mutateSpinnerItems(core, sessionId, mutator) {
    const prev = core.chatSessions?.[sessionId]
    const spinner = prev?.activeSpinner
    if (!prev || !spinner) { return null }
    const nextItems = mutator([...(spinner.items ?? [])])
    const nextSpinner = { ...spinner, items: nextItems }
    core.chatSessions = {
        ...core.chatSessions,
        [sessionId]: { ...prev, activeSpinner: nextSpinner },
    }
    return nextSpinner
}

function updateStoredSpinnerEntry(core, chatId, messageId, patch) {
    const byChat = core.specialData?.telegramMessagesByChatId ?? {}
    const chatMap = byChat[String(chatId)] ?? {}
    const prev = chatMap[String(messageId)]
    if (!prev) { return }
    const nextChat = applyMessageRecord(chatMap, { ...prev, ...patch, id: String(messageId) })
    core.specialData = {
        ...(core.specialData ?? {}),
        telegramMessagesByChatId: {
            ...byChat,
            [String(chatId)]: nextChat,
        },
    }
}

function clearSessionSpinner(core, sessionId) {
    const prev = core.chatSessions?.[sessionId]
    if (!prev?.activeSpinner) { return }
    const { activeSpinner: _dropped, ...rest } = prev
    core.chatSessions = {
        ...core.chatSessions,
        [sessionId]: rest,
    }
    try { schedulePersist?.("chatSessions") } catch (e) { dbg("SPINNER", "schedulePersist:", e) }
}

// ── Collapse / expand ────────────────────────────────────────────────
//
// When a new spinner starts in a thread, the previous one in that thread is
// shrunk to one line with a "show details" button, so old tool-call lists
// don't bury the conversation. Its items are kept on disk (they outlive the
// 100-message record cap) and the button edits the message back in place.

const DETAILS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

function spinnerThreadKey(chatId, threadId) {
    return `${chatId}:${threadId ?? ""}`
}

function saveSpinnerDetails(spinner) {
    const file = paths.spinnerDetailsFile(spinner.chatId, spinner.messageId)
    try {
        Deno.mkdirSync(file.slice(0, file.lastIndexOf("/")), { recursive: true })
        Deno.writeTextFileSync(file, JSON.stringify({ items: spinner.items.filter(i => i.rendered), threadId: spinner.threadId ?? null }))
    } catch (e) { dbg("SPINNER", "saveSpinnerDetails failed:", e) }
}

function loadSpinnerDetails(chatId, messageId) {
    try {
        return JSON.parse(Deno.readTextFileSync(paths.spinnerDetailsFile(chatId, messageId)))
    } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) { dbg("SPINNER", "loadSpinnerDetails failed:", e) }
        return null
    }
}

function pruneSpinnerDetails(chatId) {
    const file = paths.spinnerDetailsFile(chatId, "x")
    const dir = file.slice(0, file.lastIndexOf("/"))
    try {
        for (const entry of Deno.readDirSync(dir)) {
            const entryPath = `${dir}/${entry.name}`
            if (Date.now() - (Deno.statSync(entryPath).mtime?.getTime() ?? Date.now()) > DETAILS_RETENTION_MS) {
                Deno.removeSync(entryPath)
            }
        }
    } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) { dbg("SPINNER", "pruneSpinnerDetails failed:", e) }
    }
}

// A live spinner's view: "latest" (only the newest tool call, the default), "all", or "collapsed".
function spinnerView(spinner) {
    return spinner.view ?? (spinner.collapsed ? "collapsed" : "latest")
}

function spinnerButtons(messageId, view) {
    const hide = { label: "hide", callbackData: `spin:hide:${messageId}` }
    return view === "all" ? [[hide]] : [[{ label: "show all", callbackData: `spin:show:${messageId}` }, hide]]
}

/** A live spinner remembers a hide/show tap, so its next tool call doesn't undo it. */
function rememberView(core, chatId, messageId, view) {
    for (const [sessionId, session] of Object.entries(core.chatSessions ?? {})) {
        const spinner = session?.activeSpinner
        if (spinner && String(spinner.chatId) === String(chatId) && String(spinner.messageId) === String(messageId)) {
            setSessionSpinner(core, sessionId, { ...spinner, view })
        }
    }
}

function toolCountLabel(items) {
    return `🔧 ${items.length} tool call${items.length === 1 ? "" : "s"}`
}

async function collapseSpinner(core, chatId, messageId) {
    const details = loadSpinnerDetails(chatId, messageId)
    try {
        // A spinner that never showed a tool call holds nothing worth keeping.
        if (!details?.items?.length) {
            await core.bot.deleteMessage(chatId, messageId)
            return
        }
        await core.bot.editText(chatId, messageId, toolCountLabel(details.items), {
            format: "plain",
            buttons: [[{ label: "show details", callbackData: `spin:show:${messageId}` }]],
        })
    } catch (e) {
        const desc = String(e?.description ?? e?.message ?? e)
        if (/message is not modified|message to (edit|delete) not found/i.test(desc)) { return }
        dbg("SPINNER", "collapseSpinner failed:", e)
    }
}

/**
 * Effect: a spinner's "show all" / "show details" / "hide" button.
 * Edits the same message in place; never sends a new one.
 */
export async function toggleSpinnerDetails(effect, core) {
    const { chatId, messageId, expand } = effect
    if (!core.bot) { return }
    rememberView(core, chatId, messageId, expand ? "all" : "collapsed")
    const details = loadSpinnerDetails(chatId, messageId)
    if (!details?.items?.length) {
        await core.bot.answerCallback(effect.queryId, "details expired")
        return
    }
    try {
        if (expand) {
            const text = applyOutputReplace(renderSpinner(toolCountLabel(details.items), details.items))
            const { text: bodyText, entities } = renderMarkdownToEntities(text)
            await core.bot.editText(chatId, messageId, bodyText, {
                format: "plain",
                entities,
                buttons: spinnerButtons(messageId, "all"),
            })
        } else {
            await collapseSpinner(core, chatId, messageId)
        }
    } catch (e) {
        const desc = String(e?.description ?? e?.message ?? e)
        if (!desc.includes("message is not modified")) { dbg("SPINNER", "toggleSpinnerDetails failed:", e) }
    }
    await core.bot.answerCallback(effect.queryId)
}

// ── IO: send + edit ──────────────────────────────────────────────────

async function sendSpinnerMessage(core, chatId, sessionId, threadId) {
    if (!core.bot) {
        dbg("SPINNER", "no bot — skipping spinner start")
        return
    }
    const threadKey = spinnerThreadKey(chatId, threadId)
    const previousMessageId = core.specialData?.lastSpinnerByThread?.[threadKey]
    if (previousMessageId != null) {
        await collapseSpinner(core, chatId, previousMessageId)
        pruneSpinnerDetails(chatId)
    }
    const headerHtml = applyOutputReplace(renderHeader())
    // Apply the General-bound guard before sending. This path bypasses
    // sendTextMessageToUser (it needs the messageId synchronously to
    // store activeSpinner.messageId), so we call the guard directly so
    // the prepended-header invariant still holds for unbound sessions.
    const guardedHeader = maybePrependGeneralHeader(
        headerHtml,
        chatId,
        threadId,
        { sessionId },
        { parse_mode: "Markdown" },
        core,
    )
    // Render the markdown header to Telegram entities and send with no
    // parse_mode (see lib/pure/telegram-markdown.js). The spinner body is
    // full of code fences + arbitrary command output; entity rendering is
    // the only thing that survives that without mangling.
    const { text: hdrText, entities: hdrEntities } = renderMarkdownToEntities(guardedHeader)
    const opts = { format: "plain", entities: hdrEntities, silent: true }
    if (threadId != null) { opts.threadId = threadId }
    let sent
    try {
        sent = await core.bot.sendText(chatId, hdrText, opts)
    } catch (e) {
        dbg("SPINNER", "sendText failed:", e)
        return
    }
    if (!sent?.messageId) { return }
    const messageId = sent.messageId

    recordOutboundMessage(core, {
        id: messageId,
        chatId: String(chatId),
        from: "agent",
        kind: "spinner",
        sessionId,
        text: guardedHeader.slice(0, 500),
        items: [],
        headerHtml,
    })

    setSessionSpinner(core, sessionId, {
        chatId: String(chatId),
        messageId,
        threadId: threadId ?? null,
        headerHtml,
        items: [],
        createdAt: Date.now(),
    })
    core.specialData = {
        ...(core.specialData ?? {}),
        lastSpinnerByThread: { ...(core.specialData?.lastSpinnerByThread ?? {}), [threadKey]: messageId },
    }
    try {
        schedulePersist?.("chatSessions")
        schedulePersist?.("specialData")
    } catch (e) { dbg("SPINNER", "schedulePersist:", e) }
}

/**
 * Push a new tool-call line onto the spinner (or replace an existing
 * one in place when `toolUseId` matches). Pre/PostToolUse hooks share
 * a `toolUseId`, so the PostTool event finds its own PreTool item and
 * overwrites it — the reader sees the tool transition from
 * "Reading foo.js" → "☑️ Read foo.js" in the same slot instead of
 * both lines stacking.
 */
async function appendSpinnerItem(core, sessionId, rendered, ts, toolUseId) {
    if (!core.bot) { return }
    const nextSpinner = mutateSpinnerItems(core, sessionId, (items) => {
        if (toolUseId) {
            const idx = items.findIndex((it) => it.toolUseId === toolUseId)
            if (idx >= 0) {
                items[idx] = { ...items[idx], rendered, ts: ts ?? Date.now() }
                return items
            }
        }
        items.push({ rendered, ts: ts ?? Date.now(), toolUseId: toolUseId ?? null })
        while (items.length > ITEMS_CAP) {
            items.shift()
        }
        return items
    })
    if (!nextSpinner) { return }

    const view = spinnerView(nextSpinner)
    const rawText = applyOutputReplace(renderSpinner(nextSpinner.headerHtml, nextSpinner.items, { latestOnly: view === "latest" }))
    // Same General-bound guard as sendSpinnerMessage. We need the threadId
    // that the original spinner-send used; mirror it on the spinner state
    // so future edits target the same thread (and so the guard's "is this
    // landing in General?" check sees the same routing). Stored as
    // `threadId` on activeSpinner — see setSessionSpinner.
    const editThreadId = nextSpinner.threadId ?? null
    const text = maybePrependGeneralHeader(
        rawText,
        nextSpinner.chatId,
        editThreadId,
        { sessionId },
        { parse_mode: "Markdown" },
        core,
    )
    // Render markdown → entities and edit with no parse_mode (see the send
    // path above and lib/pure/telegram-markdown.js).
    const { text: bodyText, entities: bodyEntities } = renderMarkdownToEntities(text)
    saveSpinnerDetails(nextSpinner)
    try {
        if (view === "collapsed") {
            await collapseSpinner(core, nextSpinner.chatId, nextSpinner.messageId)
        } else {
            await core.bot.editText(
                nextSpinner.chatId,
                nextSpinner.messageId,
                bodyText,
                { format: "plain", entities: bodyEntities, buttons: spinnerButtons(nextSpinner.messageId, view) },
            )
        }
    } catch (e) {
        const desc = String(e?.description ?? e?.message ?? e)
        if (desc.includes("message is not modified")) { return }
        dbg("SPINNER", "editText failed:", e)
    }

    updateStoredSpinnerEntry(core, nextSpinner.chatId, nextSpinner.messageId, {
        items: nextSpinner.items,
        headerHtml: nextSpinner.headerHtml,
    })
    try {
        schedulePersist?.("chatSessions")
        schedulePersist?.("specialData")
    } catch (e) { dbg("SPINNER", "schedulePersist:", e) }
}

// ── Policy ───────────────────────────────────────────────────────────

/**
 * Called by `onEvent` in lib/main-event-processor.js after the main
 * handler's stateChanges + effects have been applied. The policy
 * decides what (if anything) to do with the spinner based on the
 * event type and the handler's returned action.
 *
 * @param {object} event — the dequeued event
 * @param {object|null} action — the handler's returned Action
 * @param {object} core — the shell kernel
 */
export async function applySpinnerPolicy(event, action, core) {
    if (!event || !event.type) { return }

    // ── Start: a chat user message routed to a live session ────────
    if (event.type === "chat_user_message" && action?.effects) {
        // Actions can opt out of the spinner via `noSpinner: true`.
        // This is what /task_cancel_<id> and similar "system control"
        // commands use — they emit a deliver_channel_event to tell the
        // worker what happened, but they're NOT waiting for a reply so
        // a "processing..." spinner would be misleading (and never
        // clear, because the worker doesn't call `reply` to ACK).
        if (action.noSpinner) {
            // Also drop any existing spinner on the target session so
            // a stale one from before the cancel doesn't linger.
            const deliver = action.effects.find(e => e?.type === "deliver_channel_event")
            if (deliver?.sessionId) {
                clearSessionSpinner(core, deliver.sessionId)
            }
            return
        }
        // The handler signals "this event reached a session" by
        // emitting a `deliver_channel_event` effect. That's the
        // cleanest cross-check: we don't need to re-run the routing
        // logic here; the action tells us which sessionId won.
        const deliver = action.effects.find(e => e?.type === "deliver_channel_event")
        if (deliver?.sessionId) {
            // If the message came from a command center topic, send the
            // spinner into that topic (not the General topic).
            const threadId = event.threadId ?? null
            await sendSpinnerMessage(core, event.chatId, deliver.sessionId, threadId)
        }
        return
    }

    // ── Start: queue-drained messages ─────────────────────────────────
    // When a queued message is drained (either from messageQueue on
    // session_register, or from pendingQueue on claude_hook_stop), the
    // event type is NOT chat_user_message, so the spinner start above
    // doesn't fire. We detect queue drains via the _queueDrain flag
    // on the deliver effect and create a spinner using the original
    // chatId/threadId from the queued entry.
    // ── Clear: agent finished its turn ────────────────────────────────
    // claude_hook_stop is the real end-of-turn signal. Clear here (NOT
    // on `reply`) so the spinner survives intermediate replies and keeps
    // showing tool activity for the whole turn. Done before the drain
    // below so a queued next-turn message gets a fresh spinner.
    if (event.type === "claude_hook_stop" && event.sessionId) {
        const finished = core.chatSessions?.[event.sessionId]?.activeSpinner
        clearSessionSpinner(core, event.sessionId)
        // A finished request's tool calls fold away to a "show details" button.
        if (finished?.messageId != null && core.bot) {
            await collapseSpinner(core, finished.chatId, finished.messageId)
        }
    }

    if ((event.type === "session_register" || event.type === "claude_hook_stop") && action?.effects) {
        const drainedDelivers = action.effects.filter(
            e => e?.type === "deliver_channel_event" && e._queueDrain
        )
        for (const deliver of drainedDelivers) {
            if (deliver.sessionId && deliver._chatId) {
                await sendSpinnerMessage(core, deliver._chatId, deliver.sessionId, deliver._threadId)
            }
        }
        // Don't return — fall through so other spinner policies can
        // still run for the same event if needed.
    }

    // ── Append: Pre/PostToolUse hook on sessions with active spinners ─
    // In command center mode multiple sessions run concurrently in
    // different topics, so we update any session that has an active
    // spinner — not just the focused one.
    if (event.type === "claude_hook_pre_tool_use" || event.type === "claude_hook_post_tool_use") {
        if (!event.sessionId) { return }
        // Process spinners for all sessions — each session's topic gets its own updates.
        const session = core.chatSessions?.[event.sessionId]
        // The spinner lives for the whole turn (created on the user
        // message, cleared on claude_hook_stop). An intermediate `reply`
        // no longer clears it, so a live spinner is always present while
        // the agent is doing tool work — just append to it.
        if (!session?.activeSpinner) { return }

        const format = event.type === "claude_hook_pre_tool_use"
            ? formatPreToolUse
            : formatPostToolUse
        const rendered = format({
            tool_name: event.toolName,
            input_preview: event.inputPreview,
            output_preview: event.outputPreview,
            is_error: event.isError,
        })
        if (rendered === null) { return }

        await appendSpinnerItem(core, event.sessionId, rendered, event.ts, event.toolUseId ?? null)
        return
    }
}
