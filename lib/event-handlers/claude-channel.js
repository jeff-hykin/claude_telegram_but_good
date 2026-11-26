// ---------------------------------------------------------------------------
// claude_channel_tool_request handler.
//
// Fired by the IPC translator whenever a Claude session's shim invokes one
// of the MCP tools (reply, react, edit_message, download_attachment,
// new_command, reload, set_title). The handler is PURE — it returns an
// Action describing the side-effect to run plus an immediate ipc_respond
// effect that hands a tool_response back to the shim.
//
// We're optimistic: the Grammy outbound effects are queued and we reply
// "ok" immediately. If the actual Grammy call later fails, the tooling
// layer logs via dbg() but no error is propagated back to the worker.
// ---------------------------------------------------------------------------

import { versionedImport } from "../version.js"

const { dbg } = await versionedImport("../logging.js", import.meta)
const { paths } = await versionedImport("../paths.js", import.meta)
const { generateUniqueTaskId, taskCommandLinks } = await versionedImport("../long-task-actions.js", import.meta)
const { escapeMarkdown: esc } = await versionedImport("../pure/markdown.js", import.meta)
const { loadAccess } = await versionedImport("../access.js", import.meta)
const { resolveTarget: resolveTargetPrefixed, parseTargetAddress } = await versionedImport("../pure/target-resolver.js", import.meta)
const { listenBlockReason, planHeldReply } = await versionedImport("../listen-mode.js", import.meta)
const { matchHooks, replyBlockText, addHook } = await versionedImport("../memory-hooks.js", import.meta)
const { randomHex } = await versionedImport("../pure/ids.js", import.meta)
const { makeTimerRecord } = await versionedImport("../pure/agent-timers.js", import.meta)
const { newQuestionId } = await versionedImport("../pure/user-questions.js", import.meta)
const { isInternalChatId } = await versionedImport("../pure/internal-chat.js", import.meta)
const { deliverOrRefresh } = await versionedImport("../stale-chats.js", import.meta)
const { buildTopicDeliveryAction, resolveTopicThreadKey } = await versionedImport("../interval-hook-actions.js", import.meta)
const { TASK_CHECKIN_MS } = await versionedImport("../pure/long-task-ownership.js", import.meta)
const { findJargon, shouldBlockForJargon, jargonBlockText } = await versionedImport("../pure/jargon.js", import.meta)
const { isUnprovenDoneClaim, doneClaimBlockText } = await versionedImport("../pure/done-claims.js", import.meta)
const { isMissingPrLink, prLinkBlockText } = await versionedImport("../pure/pr-link.js", import.meta)

// The jargon guard's settings and learned glossary, curated by the daily guard task: $CBG_DIR/guards/jargon.json
function loadJargonConfig() {
    try {
        return JSON.parse(Deno.readTextFileSync(`${paths.CBG_DIR}/guards/jargon.json`))
    } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) {
            dbg("CHANNEL", "jargon config unreadable:", e)
        }
        return null
    }
}

export default function handle(event, core) {
    const { toolName, args = {}, requestId, _conn, sessionId } = event

    if (!toolName || typeof toolName !== "string") {
        return replyError(_conn, requestId, "missing toolName")
    }

    dbg("CHANNEL", `tool=${toolName} session=${sessionId}`)

    switch (toolName) {
        case "reply":                        return handleReply(event, core)
        case "react":                        return handleReact(event, core)
        case "edit_message":                 return handleEdit(event, core)
        case "download_attachment":          return handleDownload(event, core)
        case "new_command":                  return handleNewCommand(event, core)
        case "reload":                       return handleReload(event, core)
        case "set_title":                    return handleSetTitle(event, core)
        case "start_long_well_defined_task": return handleStartLongWellDefinedTask(event, core)
        case "get_topic_memory":             return handleGetTopicMemory(event, core)
        case "create_memory_hook":           return handleCreateMemoryHook(event, core)
        case "list_sessions":               return handleListSessions(event, core)
        case "tell_session":                return handleTellSession(event, core)
        case "set_reminder":                return handleSetReminder(event, core)
        case "set_repeat":                  return handleSetRepeat(event, core)
        case "cancel_reminder":             return handleCancelReminder(event, core)
        case "snooze_reminder":             return handleSnoozeReminder(event, core)
        case "watch_file":                  return handleWatchFile(event, core)
        case "ask_user_question":           return handleAskUserQuestion(event, core)
        default:
            dbg("CHANNEL", `unknown tool: ${toolName}`)
            return replyError(_conn, requestId, `unknown tool: ${toolName}`)
    }
}

// ── reply ──────────────────────────────────────────────────────────────

function handleReply(event, core) {
    const { args = {}, requestId, _conn, sessionId, ts } = event
    const requestedChatId = args.chat_id
    const text = args.text

    if (!requestedChatId) {
        return replyError(_conn, requestId, "reply: missing chat_id")
    }
    if (typeof text !== "string") {
        return replyError(_conn, requestId, "reply: missing text")
    }

    // Listen mode: the session reads this chat but is not allowed to post
    // in it. Refusing here (rather than in the agent's prompt) is the
    // whole point — a bot sitting in someone else's group must stay quiet
    // even when the model is convinced it should speak.
    const listenReason = listenBlockReason(core.chatSessions?.[sessionId], requestedChatId, core)
    if (listenReason) {
        // Refuse the post, but don't let the work vanish: the answer goes
        // to the session's command-center topic so the operator can see
        // that it was researched and held rather than never received.
        const held = planHeldReply(core, sessionId, requestedChatId, text)
        dbg(
            "CHANNEL",
            `listen mode blocked a reply from ${sessionId} to ${requestedChatId}` +
                (held.effects.length > 0 ? " (held copy sent to its topic)" : ""),
        )
        const refusal = replyError(_conn, requestId, listenReason + held.note)
        return {
            stateChanges: held.patch ? { chatSessions: { [sessionId]: held.patch } } : {},
            effects: [...refusal.effects, ...held.effects],
        }
    }

    // /tldr mode: if a max length is set and this reply's text exceeds it,
    // reject the reply (nothing is sent to the user) and tell the agent to
    // shorten it. The agent sees this as a tool error and retries concisely.
    const tldrMaxChars = core.chatState?.tldrMaxChars
    if (typeof tldrMaxChars === "number" && tldrMaxChars > 0 && text.length > tldrMaxChars) {
        return replyError(
            _conn,
            requestId,
            `Too long — ${text.length} chars (limit ${tldrMaxChars}). Respond like a human texting, not an essay. ` +
            `Think about what an actual person would say. E.g. to "what's the weather going to be like today?" a human says ` +
            `"Rainy" or "50% chance of rain" — NOT "At 9am there's a 38% chance of rainfall, though total volume is small; ` +
            `low of 60 so bring a jacket, high of 90." Answer the question directly in as few words as possible, then call reply again.`,
        )
    }

    // Jargon guard: a reply long after Jeff last spoke is the result of a long run, the one message he
    // actually reads. Bounce it once per turn if he'd have to ask what its terms mean.
    const alreadyFiredForJargon = core.chatSessions?.[sessionId]?.memoryHooksFired ?? []
    const jargonConfig = loadJargonConfig()
    const lastJeffTs = core.chatSessions?.[sessionId]?.lastInbound?.ts
    const minutesSinceJeff = typeof lastJeffTs === "number" ? Math.round(((ts ?? Date.now()) - lastJeffTs) / 60000) : null
    if (
        jargonConfig?.enabled && !alreadyFiredForJargon.includes("guard:jargon") && !isInternalChatId(requestedChatId) &&
        minutesSinceJeff != null && minutesSinceJeff >= (jargonConfig.minMinutesSinceJeff ?? 20)
    ) {
        const found = findJargon(text, { glossary: jargonConfig.glossary ?? {}, ...(jargonConfig.knownAcronyms ? { knownAcronyms: jargonConfig.knownAcronyms } : {}) })
        if (shouldBlockForJargon(found, jargonConfig.minTerms ?? 3)) {
            dbg("CHANNEL", `jargon guard bounced a reply from ${sessionId}: ${[...found.terms, ...found.glossaryHits.map((hit) => hit.term)].join(", ")}`)
            const bounce = replyError(_conn, requestId, jargonBlockText(found, minutesSinceJeff))
            return {
                stateChanges: { chatSessions: { [sessionId]: { memoryHooksFired: [...alreadyFiredForJargon, "guard:jargon"] } } },
                effects: [
                    ...bounce.effects,
                    { type: "cold_append", stream: "guards", entry: { ts: ts ?? Date.now(), guard: "jargon", event: "bounced", sessionId, chatId: requestedChatId, minutesSinceJeff, terms: found.terms, glossaryHits: found.glossaryHits.map((hit) => hit.term), textPreview: text.slice(0, 300) } },
                ],
            }
        }
    }

    // Done-claim guard: the "it's done" message of a long run must say what Jeff can do now and show it working
    if (
        jargonConfig?.doneClaims !== false && jargonConfig?.enabled && !alreadyFiredForJargon.includes("guard:done") && !isInternalChatId(requestedChatId) &&
        minutesSinceJeff != null && minutesSinceJeff >= (jargonConfig.minMinutesSinceJeff ?? 20) &&
        isUnprovenDoneClaim(text, { hasFiles: Array.isArray(args.files) && args.files.length > 0 })
    ) {
        dbg("CHANNEL", `done-claim guard bounced a reply from ${sessionId}`)
        const bounce = replyError(_conn, requestId, doneClaimBlockText(minutesSinceJeff))
        return {
            stateChanges: { chatSessions: { [sessionId]: { memoryHooksFired: [...alreadyFiredForJargon, "guard:done"] } } },
            effects: [
                ...bounce.effects,
                { type: "cold_append", stream: "guards", entry: { ts: ts ?? Date.now(), guard: "done", event: "bounced", sessionId, chatId: requestedChatId, minutesSinceJeff, textPreview: text.slice(0, 300) } },
            ],
        }
    }

    // PR-link guard: any reply that says it pushed or names a PR must link it, however short the run
    if (
        jargonConfig?.prLinks !== false && jargonConfig?.enabled && !alreadyFiredForJargon.includes("guard:prlink") && !isInternalChatId(requestedChatId) &&
        isMissingPrLink(text)
    ) {
        dbg("CHANNEL", `pr-link guard bounced a reply from ${sessionId}`)
        const bounce = replyError(_conn, requestId, prLinkBlockText())
        return {
            stateChanges: { chatSessions: { [sessionId]: { memoryHooksFired: [...alreadyFiredForJargon, "guard:prlink"] } } },
            effects: [
                ...bounce.effects,
                { type: "cold_append", stream: "guards", entry: { ts: ts ?? Date.now(), guard: "prlink", event: "bounced", sessionId, chatId: requestedChatId, minutesSinceJeff, textPreview: text.slice(0, 300) } },
            ],
        }
    }

    // Memory hooks: the agent is about to say something it has a standing
    // note about. Catching it here rather than after the send is the point
    // — the user never sees the uncorrected version. Each hook fires at
    // most once per turn (claude-hook-stop.js clears the set), so a hook
    // whose note doesn't apply costs one retry, not a loop.
    const alreadyFired = core.chatSessions?.[sessionId]?.memoryHooksFired ?? []
    const trippedHooks = matchHooks(text, "agent", alreadyFired)
    if (trippedHooks.length > 0) {
        dbg("CHANNEL", `memory hooks blocked a reply from ${sessionId}: ${trippedHooks.map((hook) => hook.pattern).join(", ")}`)
        return {
            ...replyError(_conn, requestId, replyBlockText(trippedHooks)),
            stateChanges: {
                chatSessions: {
                    [sessionId]: {
                        memoryHooksFired: [...alreadyFired, ...trippedHooks.map((hook) => hook.id).filter(Boolean)],
                    },
                },
            },
        }
    }

    const options = buildFormatOptions(args.format)
    if (args.reply_to) {
        options.reply_to_message_id = args.reply_to
    }

    // We need topic/CC info BEFORE building the header so we can detect
    // when the message would land in the CC group's General topic (no
    // thread_id) and emit a richer header with full session context —
    // otherwise the user has no anchor for "who is this from?".
    const cc = core.chatState?.commandCenter ?? {}
    const outputMode = isInternalChatId(requestedChatId) ? "group" : (cc.outputMode ?? "both")
    const access = loadAccess()
    const ccChatId = access.commandCenterChatId
    // Daemon events (refresh context, hooks) belong to their session's
    // topic. The pseudo-chat is not a Telegram destination.
    const replyToInternal = isInternalChatId(requestedChatId) && Boolean(ccChatId)
    const chatId = replyToInternal ? ccChatId : requestedChatId
    const inbound = core.chatSessions?.[sessionId]?.lastInbound
    const topicThreadId = sessionId ? (cc.topicMap?.[sessionId]
        ?? (String(inbound?.chatId) === String(ccChatId) ? inbound?.threadId : null)) : null
    const replyIsToCommandCenter = ccChatId && String(chatId) === String(ccChatId)

    // Will the un-threaded copy land in the CC group's General topic?
    // (CC group with no topic-thread to route to.) When true, we boost
    // the header to include topic/cwd/branch/pid so the user can tell
    // which agent is talking — there's no thread context to anchor on.
    const dmCopyWillLandInGeneral = replyIsToCommandCenter && !topicThreadId

    // Prepend a routing header so every agent message tells the user
    // which session it came from and gives them a one-tap `/chat_<id>`
    // command to reply back to that specific session. The header is
    // visual-only — specialData.telegramMessagesByChatId is still the
    // source of truth for reply-to routing.
    const headeredText = makeChatHeader(sessionId, core, args.format, { verbose: dmCopyWillLandInGeneral }) + text

    const effects = []
    // recordAs is read by the outbound tooling after Grammy returns a
    // Message; it stamps this outbound into `specialData.telegramMessagesByChatId`
    // so later reply-to routing and spinner rolling-buffer edits can
    // look up the bot's own messages by id.
    const recordAs = {
        from: "agent",
        kind: "regular",
        sessionId: sessionId ?? null,
        text: text.slice(0, 500),
        ts: ts ?? Date.now(),
    }

    // Command center dual delivery: if the session is bound to a topic,
    // also send the reply to the topic (or only to the topic, depending
    // on the outputMode config). The topic copy omits the routing header
    // since the topic IS the routing context.
    //
    // When the reply's chatId IS the command center group, the "DM" path
    // would land in the General topic (no thread_id), duplicating the
    // message. In that case, skip the un-threaded send and only deliver
    // to the bound topic.

    // Should we send the un-threaded copy? Yes unless it would land in
    // the command center's General topic (which happens when chatId IS
    // the cc group and we have a topic thread to use instead).
    const sendDmCopy = (!topicThreadId || outputMode === "dm" || outputMode === "both")
        && !(replyIsToCommandCenter && topicThreadId)

    // Only the first file gets pinned — pinning every attachment of a
    // multi-file reply would bury the chat's pin list.
    const pinRequested = args.pin === true

    if (Array.isArray(args.files) && args.files.length > 0) {
        // Send each file as its own document. Caption attached only to
        // the first file so the text isn't repeated. The first file's
        // caption ALSO carries the routing header so reply-to-file works.
        for (let i = 0; i < args.files.length; i++) {
            const filePath = args.files[i]
            if (typeof filePath !== "string" || filePath.length === 0) {
                continue
            }
            const filename = filePath.split("/").pop() || filePath
            if (sendDmCopy) {
                effects.push({
                    type: "send_file_to_user",
                    chatId,
                    filePath,
                    filename,
                    caption: i === 0 ? headeredText : undefined,
                    pin: pinRequested && i === 0,
                    recordAs,
                })
            }
            if (topicThreadId && (outputMode === "group" || outputMode === "both")) {
                if (ccChatId) {
                    effects.push({
                        type: "send_file_to_user",
                        chatId: ccChatId,
                        filePath,
                        filename,
                        caption: i === 0 ? text : undefined,
                        options: { message_thread_id: Number(topicThreadId) },
                        pin: pinRequested && i === 0,
                        recordAs: { ...recordAs, kind: "topic_mirror" },
                    })
                }
            }
        }
    } else {
        if (sendDmCopy) {
            effects.push({
                type: "send_text_to_user",
                chatId,
                text: headeredText,
                options,
                pin: pinRequested,
                recordAs,
            })
        }
        if (topicThreadId && (outputMode === "group" || outputMode === "both")) {
            if (ccChatId) {
                effects.push({
                    type: "send_text_to_user",
                    chatId: ccChatId,
                    text: text,
                    options: { ...buildFormatOptions(args.format), message_thread_id: Number(topicThreadId) },
                    pin: pinRequested,
                    recordAs: { ...recordAs, kind: "topic_mirror" },
                })
            }
        }
    }

    // Cold-storage trail of agent-side messages, capped to 500 chars so
    // the jsonl doesn't grow unbounded for verbose replies.
    effects.push({
        type: "cold_append",
        stream: "messages",
        entry: {
            from: "agent",
            chatId,
            text: text.slice(0, 500),
            sessionId,
            ts,
        },
    })

    // Write to topic inbox for persistent history
    const replyTopicName = sessionTopicName(sessionId, core)
    if (replyTopicName) {
        effects.push({
            type: "write_inbox",
            address: `topic:${replyTopicName}`,
            message: {
                ts,
                from: { type: "session", sessionId },
                text: text.slice(0, 2000),
            },
        })
    }

    // No clear_session_spinner effect emitted — the built-in spinner
    // policy in main-event-processor.js detects reply tool calls and
    // freezes the spinner after the outbound effects have fired.

    // Optimistic ipc_respond — added last so the shim sees success even
    // before Grammy fires the message.
    effects.push(...replyOk(_conn, requestId, "queued"))

    // Record the outbound so the Stop-hook nudge watchdog can tell that
    // the worker has responded since the last inbound. If the session's
    // pending nudge was a reply reminder, clear it — the worker just
    // fulfilled the reply obligation. Long-task nudges (taskCheck) are
    // left alone: the task is still running, reply tool call or not.
    const sessionPatch = sessionId
        ? { lastOutboundAt: ts }
        : null
    if (sessionPatch) {
        const existing = core?.chatSessions?.[sessionId]
        if (existing?.pendingNudgeAction === "askAgentToSendChatMessage") {
            sessionPatch.pendingNudgeAction = "none"
        }
    }
    const stateChanges = sessionPatch
        ? { chatSessions: { [sessionId]: sessionPatch } }
        : {}

    return {
        stateChanges,
        effects,
    }
}

// ── react ──────────────────────────────────────────────────────────────

function handleReact(event, _core) {
    const { args = {}, requestId, _conn } = event
    const chatId = args.chat_id
    const messageId = args.message_id
    const emoji = args.emoji

    if (!chatId) {
        return replyError(_conn, requestId, "react: missing chat_id")
    }
    if (!messageId) {
        return replyError(_conn, requestId, "react: missing message_id")
    }
    if (typeof emoji !== "string") {
        return replyError(_conn, requestId, "react: missing emoji")
    }

    return {
        stateChanges: {},
        effects: [
            {
                type: "send_reaction",
                chatId,
                messageId,
                emoji,
            },
            ...replyOk(_conn, requestId, "queued"),
        ],
    }
}

// ── edit_message ───────────────────────────────────────────────────────

function handleEdit(event, _core) {
    const { args = {}, requestId, _conn } = event
    const chatId = args.chat_id
    const messageId = args.message_id
    const text = args.text

    if (!chatId) {
        return replyError(_conn, requestId, "edit_message: missing chat_id")
    }
    if (!messageId) {
        return replyError(_conn, requestId, "edit_message: missing message_id")
    }
    if (typeof text !== "string") {
        return replyError(_conn, requestId, "edit_message: missing text")
    }

    const options = buildFormatOptions(args.format)

    return {
        stateChanges: {},
        effects: [
            {
                type: "edit_telegram_message",
                chatId,
                messageId,
                text,
                options,
            },
            ...replyOk(_conn, requestId, "queued"),
        ],
    }
}

// ── download_attachment ────────────────────────────────────────────────

function handleDownload(event, _core) {
    const { args = {}, requestId, _conn } = event
    const fileId = args.file_id

    if (typeof fileId !== "string" || fileId.length === 0) {
        return replyError(_conn, requestId, "download_attachment: missing file_id")
    }

    // Two-phase: kick off the download, then reply to Claude from the
    // follow-up handler once the bytes are local. The followUpEvent is
    // re-enqueued by `lib/effects/telegram-download.js` with `imagePath`
    // set to the saved path (or null on failure).
    const followUpEvent = {
        type: "download_complete_for_tool",
        fileId,
        requestId,
        _conn,
    }

    return {
        stateChanges: {},
        effects: [
            {
                type: "download_telegram_file",
                fileId,
                followUpEvent,
            },
        ],
    }
}

// ── new_command ────────────────────────────────────────────────────────

function handleNewCommand(event, _core) {
    const { args = {}, requestId, _conn } = event
    const filename = args.filename
    const code = args.code

    if (typeof filename !== "string" || !filename.endsWith(".js")) {
        return replyError(_conn, requestId, "new_command: filename must end in .js")
    }
    if (typeof code !== "string" || code.length === 0) {
        return replyError(_conn, requestId, "new_command: missing code")
    }
    // Reject path traversal — only a flat filename allowed under the
    // custom commands directory.
    if (filename.includes("/") || filename.includes("..")) {
        return replyError(_conn, requestId, "new_command: filename must not contain '/' or '..'")
    }

    const targetPath = `${paths.CUSTOM_COMMANDS_DIR}/${filename}`

    return {
        stateChanges: {},
        effects: [
            {
                type: "write_file",
                path: targetPath,
                content: code,
            },
            // Reload immediately so the new command becomes available
            // without the user having to send /reload manually.
            { type: "reload_hot_commands" },
            ...replyOk(
                _conn,
                requestId,
                `command written to ${targetPath} and reloaded`,
            ),
        ],
    }
}

// ── reload ─────────────────────────────────────────────────────────────

function handleReload(event, _core) {
    const { requestId, _conn } = event
    return {
        stateChanges: {},
        effects: [
            { type: "reload_hot_commands" },
            ...replyOk(_conn, requestId, "Hot commands reloaded."),
        ],
    }
}

// ── set_title ──────────────────────────────────────────────────────────

function handleSetTitle(event, core) {
    const { args = {}, requestId, _conn, sessionId } = event
    const rawTitle = args.title

    if (!sessionId) {
        return replyError(_conn, requestId, "set_title: missing sessionId on event")
    }

    // Use the supplied title only if it's a non-empty trimmed string;
    // otherwise derive one from the session's cwd basename + git branch.
    // Lets Claude call set_title with `""` to mean "pick something
    // sensible based on context."
    let title
    if (typeof rawTitle === "string" && rawTitle.trim().length > 0) {
        title = rawTitle.trim()
    } else {
        const session = core?.chatSessions?.[sessionId]
        title = deriveTitle(session)
    }

    // If the session is bound to a command center topic, sync the
    // topic name to match the new title.
    const effects = [...replyOk(_conn, requestId, `title set to "${title}"`)]
    const cc = core.chatState?.commandCenter ?? {}
    const topicThreadId = cc.topicMap?.[sessionId]
    // Only name a topic that has no real name yet; renaming an established one moved Life's memory dir to "IRS reply" (2026-10-24)
    const currentTopicName = topicThreadId ? cc.topicNames?.[String(topicThreadId)] : undefined
    const topicIsUnnamed = !currentTopicName || currentTopicName === `Topic${topicThreadId}`
    if (topicThreadId && !topicIsUnnamed) {
        dbg("CHANNEL", `set_title: kept topic ${topicThreadId} named "${currentTopicName}" (session title only → "${title}")`)
    }
    if (topicThreadId && topicIsUnnamed) {
        const access = loadAccess()
        const ccChatId = access.commandCenterChatId
        if (ccChatId) {
            effects.push({
                type: "rename_thread",
                chatId: ccChatId,
                threadId: topicThreadId,
                title,
            })
        }
    }

    return {
        stateChanges: {
            chatSessions: {
                [sessionId]: { title },
            },
        },
        effects,
    }
}

function deriveTitle(session) {
    if (!session) { return "session" }
    const cwd = session.cwd ?? ""
    const base = cwd.split("/").filter(Boolean).pop() ?? "session"
    const branch = session.gitBranch ? ` (${session.gitBranch})` : ""
    return `${base}${branch}`
}

// ── set_reminder / set_repeat / cancel / snooze / watch_file ────────
//
// The timer itself is an in-memory set_timer (a setTimeout in this process),
// so each one is mirrored by a record in specialData.agentTimers. That slice
// is persisted, and main-server.js replays it on boot — otherwise a daemon
// restart ate every pending reminder without a word.
// See lib/pure/agent-timers.js and lib/event-handlers/agent-timer-rehydrate.js.

function handleSetReminder(event, core) {
    const { args = {}, requestId, _conn, sessionId } = event
    const message = args.message
    const delaySec = args.delay_seconds
    if (!message || typeof delaySec !== "number" || delaySec <= 0) {
        return replyError(_conn, requestId, "set_reminder: missing message or delay_seconds")
    }
    const now = Date.now()
    const id = `rem_${now.toString(36)}${randomHex(2)}`
    const delayMs = delaySec * 1000
    dbg("CHANNEL", `set_reminder ${id} for ${sessionId} in ${delaySec}s`)
    return {
        stateChanges: {
            specialData: {
                agentTimers: {
                    [id]: makeTimerRecord({
                        id,
                        sessionId,
                        message,
                        kind: "reminder",
                        fireAt: now + delayMs,
                        createdAt: now,
                    }),
                },
            },
        },
        effects: [
            ...replyOk(_conn, requestId, JSON.stringify({ id, fires_in: `${delaySec}s` })),
            {
                type: "set_timer",
                delayMs,
                event: {
                    type: "agent_timer_fire",
                    sessionId,
                    timerId: id,
                    message,
                    kind: "reminder",
                },
            },
        ],
    }
}

function handleSetRepeat(event, core) {
    const { args = {}, requestId, _conn, sessionId } = event
    const message = args.message
    const intervalSec = args.interval_seconds
    const maxCount = args.max_count ?? null
    if (!message || typeof intervalSec !== "number" || intervalSec <= 0) {
        return replyError(_conn, requestId, "set_repeat: missing message or interval_seconds")
    }
    const now = Date.now()
    const id = `rpt_${now.toString(36)}${randomHex(2)}`
    const intervalMs = intervalSec * 1000
    dbg("CHANNEL", `set_repeat ${id} for ${sessionId} every ${intervalSec}s`)
    return {
        stateChanges: {
            specialData: {
                agentTimers: {
                    [id]: makeTimerRecord({
                        id,
                        sessionId,
                        message,
                        kind: "repeat",
                        fireAt: now + intervalMs,
                        intervalMs,
                        maxCount,
                        createdAt: now,
                    }),
                },
            },
        },
        effects: [
            ...replyOk(_conn, requestId, JSON.stringify({ id, interval: `${intervalSec}s`, max_count: maxCount })),
            {
                type: "set_timer",
                delayMs: intervalMs,
                event: {
                    type: "agent_timer_fire",
                    sessionId,
                    timerId: id,
                    message,
                    kind: "repeat",
                    intervalMs,
                    maxCount,
                    fireCount: 0,
                },
            },
        ],
    }
}

function handleCancelReminder(event, core) {
    const { args = {}, requestId, _conn, sessionId } = event
    const id = args.id
    if (!id) {
        return replyError(_conn, requestId, "cancel_reminder: missing id")
    }
    // Mark cancelled in session state so the fire handler skips it — the
    // in-memory setTimeout can't be unscheduled — and drop the durable
    // record so a restart doesn't re-arm what was just cancelled.
    const session = core.chatSessions?.[sessionId]
    const cancelled = { ...(session?.cancelledTimers ?? {}), [id]: true }
    dbg("CHANNEL", `cancel_reminder ${id} for ${sessionId}`)
    return {
        stateChanges: {
            chatSessions: {
                [sessionId]: { cancelledTimers: cancelled },
            },
            specialData: {
                agentTimers: { [id]: undefined },
            },
        },
        effects: replyOk(_conn, requestId, `cancelled ${id}`),
    }
}

function handleSnoozeReminder(event, core) {
    const { args = {}, requestId, _conn, sessionId } = event
    const id = args.id
    const delaySec = args.delay_seconds
    if (!id || typeof delaySec !== "number" || delaySec <= 0) {
        return replyError(_conn, requestId, "snooze_reminder: missing id or delay_seconds")
    }
    // Recover the message. The durable record is the reliable source:
    // `_lastTimerMessages` is underscore-prefixed, so the persistence layer
    // strips it and it is empty after a restart — exactly when a snooze of a
    // rehydrated reminder needs it.
    const record = core.specialData?.agentTimers?.[id]
    const lastMsg = record?.message
        ?? core.chatSessions?.[sessionId]?._lastTimerMessages?.[id]
        ?? `[snoozed reminder ${id}]`
    const now = Date.now()
    const delayMs = delaySec * 1000
    dbg("CHANNEL", `snooze_reminder ${id} for ${sessionId} by ${delaySec}s`)

    // A repeat keeps its own record (and its own cadence); the snooze is an
    // extra one-shot on top, so don't overwrite the repeat with a reminder
    // record. Only that extra nudge is lost to a restart, not the repeat.
    const stateChanges = record?.kind === "repeat"
        ? {}
        : {
            specialData: {
                agentTimers: {
                    [id]: makeTimerRecord({
                        id,
                        sessionId,
                        message: lastMsg,
                        kind: "reminder",
                        fireAt: now + delayMs,
                        createdAt: record?.createdAt ?? now,
                    }),
                },
            },
        }

    return {
        stateChanges,
        effects: [
            ...replyOk(_conn, requestId, JSON.stringify({ id, snoozed: `${delaySec}s` })),
            {
                type: "set_timer",
                delayMs,
                event: {
                    type: "agent_timer_fire",
                    sessionId,
                    timerId: id,
                    message: lastMsg,
                    kind: "reminder",
                },
            },
        ],
    }
}

// ── ask_user_question ──────────────────────────────────────────────────
//
// Thin: the id is minted here so the tool can answer with it synchronously,
// and the actual question is built by the shared ask_user_question handler
// (lib/event-handlers/ask-user-question.js) — the same path a slash command
// or the CLI takes. The answer comes back later as a channel event, so the
// tool call never blocks on a human who may be asleep or on a plane.

function handleAskUserQuestion(event, core) {
    const { args = {}, requestId, _conn, sessionId } = event
    const questionId = newQuestionId()
    dbg("CHANNEL", `ask_user_question ${questionId} from ${sessionId}`)
    return {
        stateChanges: {},
        effects: replyOk(_conn, requestId, JSON.stringify({
            question_id: questionId,
            delivery: "the answer arrives as a channel event; nothing to wait on here",
        })),
        followUpEvents: [{
            type: "ask_user_question",
            ts: event.ts ?? Date.now(),
            questionId,
            question: args.question,
            options: args.options,
            context: args.context ?? null,
            answerTo: args.answer_to ?? null,
            ttlSeconds: args.timeout_seconds ?? null,
            askedBy: { kind: "session", id: sessionId },
        }],
    }
}

function handleWatchFile(event, core) {
    const { args = {}, requestId, _conn, sessionId } = event
    const filePath = args.path
    const message = args.message ?? `[file changed: ${filePath}]`
    const timeoutSec = args.timeout_seconds ?? 3600
    if (!filePath) {
        return replyError(_conn, requestId, "watch_file: missing path")
    }
    const id = `watch_${Date.now().toString(36)}`
    dbg("CHANNEL", `watch_file ${id} for ${sessionId}: ${filePath}`)

    // Start a Deno.watchFs watcher in the background. When it detects
    // a change, enqueue a channel event and close the watcher. This
    // is a bridging concession — the watcher runs as a background
    // async loop outside the pure event handler contract.
    ;(async () => {
        const timeoutMs = timeoutSec * 1000
        const deadline = Date.now() + timeoutMs
        try {
            const watcher = Deno.watchFs(filePath)
            const timeoutId = setTimeout(() => {
                dbg("FILE-WATCH", `${id} timed out after ${timeoutSec}s`)
                watcher.close()
                const session = core.chatSessions?.[sessionId]
                if (session?.cancelledTimers?.[id]) { return }
                core.enqueueEvent?.({
                    type: "agent_file_watch_result",
                    sessionId,
                    watchId: id,
                    filePath,
                    message: `[file watch ${id} timed out after ${timeoutSec}s — no changes detected on ${filePath}]`,
                    status: "timeout",
                })
            }, timeoutMs)

            for await (const evt of watcher) {
                // Check cancellation.
                const session = core.chatSessions?.[sessionId]
                if (session?.cancelledTimers?.[id]) {
                    dbg("FILE-WATCH", `${id} cancelled`)
                    watcher.close()
                    clearTimeout(timeoutId)
                    return
                }
                dbg("FILE-WATCH", `${id} detected ${evt.kind} on ${filePath}`)
                watcher.close()
                clearTimeout(timeoutId)
                core.enqueueEvent?.({
                    type: "agent_file_watch_result",
                    sessionId,
                    watchId: id,
                    filePath,
                    message,
                    status: "changed",
                    changeKind: evt.kind,
                })
                return
            }
        } catch (e) {
            dbg("FILE-WATCH", `${id} watcher error:`, e)
            core.enqueueEvent?.({
                type: "agent_file_watch_result",
                sessionId,
                watchId: id,
                filePath,
                message: `[file watch ${id} error: ${String(e).slice(0, 200)}]`,
                status: "error",
            })
        }
    })()

    return {
        stateChanges: {},
        effects: replyOk(_conn, requestId, JSON.stringify({ id, watching: filePath, timeout: `${timeoutSec}s` })),
    }
}

// ── list_sessions ────────────────────────────────────────────────────

function handleListSessions(event, core) {
    const { requestId, _conn } = event
    const sessions = core.chatSessions ?? {}
    const cc = core.chatState?.commandCenter ?? {}
    const result = []
    for (const [sid, s] of Object.entries(sessions)) {
        if (!s) { continue }
        const threadId = cc.topicMap?.[sid] ?? null
        const topicName = threadId ? (cc.topicNames?.[threadId] ?? null) : null
        result.push({
            id: sid,
            title: s.title ?? null,
            topicName,
            status: s.status ?? "idle",
            pid: s.pid ?? null,
            cwd: s.cwd ?? null,
            gitBranch: s.gitBranch ?? null,
            connected: !!s._conn,
            lastActive: s.lastActive ?? null,
            connectedAt: s.connectedAt ?? null,
        })
    }
    // Most recently active first
    result.sort((a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0))
    return {
        stateChanges: {},
        effects: replyOk(_conn, requestId, JSON.stringify({ sessions: result })),
    }
}

// ── tell_session ─────────────────────────────────────────────────────

/**
 * Inbox-only delivery path used when the target is either an explicit
 * `inbox:<addr>` or a bare address that didn't resolve to any live
 * session. Writes the message to the inbox, wakes up any parked
 * ask_sync waiter, and logs the inter-session hop.
 */
function inboxOnlyDelivery(address, text, fromSessionId, core, _conn, requestId) {
    const fromTopic = sessionTopicName(fromSessionId, core) || "_unbound"
    const inboxMsg = {
        ts: Date.now(),
        from: { type: "session", sessionId: fromSessionId, topicName: fromTopic },
        text,
    }
    return {
        stateChanges: {},
        effects: [
            ...replyOk(_conn, requestId, `message written to inbox "${address}" (no live session)`),
            { type: "write_inbox", address, message: inboxMsg },
            { type: "notify_inbox_waiter", address, message: inboxMsg },
            {
                type: "log_inter_session_message",
                entry: {
                    ts: new Date().toISOString(),
                    from: { sessionId: fromSessionId, topicName: fromTopic },
                    to: { inboxAddress: address },
                    text,
                    source: "tell_session_inbox",
                },
                topicNames: [fromTopic],
            },
        ],
    }
}

/**
 * Look up the topic name for a session (or null if unbound).
 */
function sessionTopicName(sessionId, core) {
    const cc = core.chatState?.commandCenter ?? {}
    const threadId = cc.topicMap?.[sessionId] ?? null
    return threadId ? (cc.topicNames?.[threadId] ?? null) : null
}

/** Deliver to a topic with no connected session, resurrecting its session first. */
function wakeTopicDelivery(topic, text, fromSessionId, core, _conn, requestId) {
    const fromTopic = sessionTopicName(fromSessionId, core) || "_unbound"
    const delivery = buildTopicDeliveryAction(
        core,
        topic,
        `[from ${fromTopic}/${fromSessionId} — reply with: tell_session target="${fromSessionId}" text="..."]\n${text}`,
        { source: "tell_session", fromSession: fromSessionId, fromTopic },
    )
    return {
        stateChanges: delivery.stateChanges ?? {},
        effects: [
            ...replyOk(_conn, requestId, `topic "${topic}" had no connected session — starting one and delivering the message to it`),
            ...(delivery.effects ?? []),
            {
                type: "log_inter_session_message",
                entry: {
                    ts: new Date().toISOString(),
                    from: { sessionId: fromSessionId, topicName: fromTopic },
                    to: { topicName: topic },
                    text,
                    source: "tell_session_wake",
                },
                topicNames: [...new Set([fromTopic, topic])],
            },
        ],
    }
}

function handleTellSession(event, core) {
    const { args = {}, requestId, _conn, sessionId } = event
    // support both old "target_session_id" and new "target" param
    const address = args.target || args.target_session_id
    const text = args.text

    if (!address) {
        return replyError(_conn, requestId, "tell_session: missing target (session:<id>, topic:<name>, title:<sub>, inbox:<addr>, cbg:<x>, or bare fuzzy)")
    }
    if (!text) {
        return replyError(_conn, requestId, "tell_session: missing text")
    }

    const resolved = resolveTargetPrefixed(address, core)
    const { mode } = parseTargetAddress(address)

    // inbox:<addr> — skip session resolution, write straight to inbox.
    if (resolved.inbox) {
        return inboxOnlyDelivery(resolved.inbox, text, sessionId, core, _conn, requestId)
    }

    // Resolution failed. For explicit modes (session:/topic:/title:), that's
    // an error — we don't silently write to some inbox named the raw string.
    // For auto mode (bare string or cbg:<x>), fall back to inbox-only using
    // the unwrapped value so legacy `tell_session target="my_cli"` keeps
    // writing to `my_cli` inbox.
    if (resolved.error) {
        const { value } = parseTargetAddress(address)
        // A known topic with no live session is woken the way a Telegram message in it would be.
        if ((mode === "topic" || mode === "auto") && resolveTopicThreadKey(core.chatState?.commandCenter, value)) {
            return wakeTopicDelivery(value, text, sessionId, core, _conn, requestId)
        }
        if (mode === "auto") {
            return inboxOnlyDelivery(value, text, sessionId, core, _conn, requestId)
        }
        return replyError(_conn, requestId, `tell_session: ${resolved.error}`)
    }

    const target = resolved.session

    const targetId = target.id
    const fromTopic = sessionTopicName(sessionId, core) || "_unbound"
    const toTopic = sessionTopicName(targetId, core) || "_unbound"

    const logEntry = {
        ts: new Date().toISOString(),
        from: { sessionId, topicName: fromTopic },
        to: { sessionId: targetId, topicName: toTopic },
        text,
        source: "tell_session",
    }

    // deduplicate topic names for logging (don't double-log if same topic)
    const logTopics = [...new Set([fromTopic, toTopic])]

    // A stale target is refreshed first and the message goes to its successor.
    const delivery = deliverOrRefresh(
        core,
        targetId,
        `[from ${fromTopic}/${sessionId} — reply with: tell_session target="${sessionId}" text="..."]\n${text}`,
        { source: "tell_session", fromSession: sessionId, fromTopic },
    )
    const deliveredTo = delivery.refreshedTo
        ? `${delivery.refreshedTo} (it refreshed stale ${targetId} first)`
        : targetId

    return {
        stateChanges: delivery.stateChanges,
        effects: [
            ...replyOk(_conn, requestId, `message delivered to ${deliveredTo} (resolved from "${address}")`),
            ...delivery.effects,
            {
                type: "log_inter_session_message",
                entry: logEntry,
                topicNames: logTopics,
            },
        ],
    }
}

// ── get_topic_memory ──────────────────────────────────────────────────

function handleGetTopicMemory(event, core) {
    const { requestId, _conn, sessionId } = event
    if (!sessionId) {
        return replyError(_conn, requestId, "get_topic_memory: missing sessionId")
    }

    const cc = core.chatState?.commandCenter ?? {}
    const threadId = cc.topicMap?.[sessionId]
    const topicName = threadId ? (cc.topicNames?.[threadId] ?? null) : null

    if (!topicName) {
        return {
            stateChanges: {},
            effects: replyOk(_conn, requestId, JSON.stringify({
                found: false,
                message: "This session is not bound to a command center topic.",
                tip: "Topic memory is created when a session is spawned via /refresh in a command center topic.",
            })),
        }
    }

    const memoryFile = paths.topicMemoryFile(topicName)
    let content = null
    try {
        content = Deno.readTextFileSync(memoryFile)
    } catch (e) {
        if (e.code !== "ENOENT") {
            dbg("CHANNEL", `get_topic_memory read failed:`, e)
        }
    }

    // Ensure the topic directory exists so the session can write.
    try {
        Deno.mkdirSync(paths.topicDir(topicName), { recursive: true })
    } catch (e) {
        dbg("CHANNEL", `get_topic_memory mkdir failed:`, e)
    }

    return {
        stateChanges: {},
        effects: replyOk(_conn, requestId, JSON.stringify({
            found: true,
            topicName,
            path: memoryFile,
            content: content ?? "",
            tip: "Update this file regularly as you work. It persists across session refreshes.",
        })),
    }
}

// ── create_memory_hook ────────────────────────────────────────────────

function handleCreateMemoryHook(event, _core) {
    const { args = {}, requestId, _conn } = event
    const result = addHook({ pattern: args.pattern, hint: args.hint, on: args.on })
    if (result.error) {
        return replyError(_conn, requestId, `create_memory_hook: ${result.error}`)
    }
    dbg("CHANNEL", `memory hook ${result.updated ? "updated" : "created"}: ${result.hook.pattern}`)
    return {
        stateChanges: {},
        effects: replyOk(_conn, requestId, JSON.stringify({
            created: !result.updated,
            updated: result.updated,
            hook: result.hook,
            totalHooks: result.total,
        })),
    }
}

// ── start_long_well_defined_task ───────────────────────────────────────
//
// Agent-initiated long task. Unlike the user-driven `/task` flow (which
// creates a task in state="defining" and asks the worker to draft a DoD),
// this tool locks the definition at creation time — the agent already has
// a concrete DoD in mind, that's the whole point of calling THIS tool
// instead of /task. Task lands in state="in_progress" immediately.
//
// Same one-task-per-session invariant as the /task flow: refuse if the
// session already owns an active long task (the caller should finish or
// cancel the existing one first). Errors return via tool_response with
// isError=true so the agent can catch+retry without taking the session
// down.

function handleStartLongWellDefinedTask(event, core) {
    const { args = {}, requestId, _conn, sessionId, ts } = event
    const chatId = typeof args.chat_id === "string" ? args.chat_id.trim() : ""
    const description = typeof args.description === "string" ? args.description.trim() : ""
    const definition = typeof args.definition_of_done === "string" ? args.definition_of_done.trim() : ""

    if (!sessionId) {
        return replyError(_conn, requestId, "start_long_well_defined_task: no sessionId on event")
    }
    if (!chatId) {
        return replyError(_conn, requestId, "start_long_well_defined_task: chat_id is required")
    }
    if (!description) {
        return replyError(_conn, requestId, "start_long_well_defined_task: description is required")
    }
    if (!definition) {
        return replyError(_conn, requestId, "start_long_well_defined_task: definition_of_done is required and must be non-empty markdown")
    }

    // One-task-per-session invariant. Matches /task behavior in
    // chat-user.js. Dangling-pointer defense: if longTaskId is set but
    // the task entry is missing from specialData, treat the pointer as
    // stale and fall through (the new task overwrites it).
    const session = core.chatSessions?.[sessionId]
    const existingTaskId = session?.longTaskId
    if (existingTaskId) {
        const existing = core.specialData?.longTaskByChatId?.[chatId]?.[existingTaskId]
        if (existing) {
            return replyError(
                _conn,
                requestId,
                `Session ${sessionId} already owns task ${existingTaskId} (state=${existing.state}). ` +
                `Finish or cancel it before starting a new one.`,
            )
        }
        dbg("CHANNEL", `stale longTaskId=${existingTaskId} on session ${sessionId}; overwriting with new task`)
    }

    const taskId = generateUniqueTaskId(core)
    const title = description.split(/\s+/).slice(0, 6).join(" ")
    const createdAt = new Date().toISOString()
    const taskDirAbs = paths.longTaskDir(taskId)

    // The agent calls this from inside its session, so there's no inbound
    // message to read a thread off. Its topic is the right answer and is
    // recorded on the task so orphan alerts and re-homing survive the
    // worker (see lib/pure/long-task-ownership.js).
    const ccTopic = core.chatState?.commandCenter?.topicMap?.[sessionId] ?? null

    const newTask = {
        id: taskId,
        title,
        originalPrompt: description,
        threadId: ccTopic != null ? Number(ccTopic) : null,
        createdAt,
        // Skip the "defining" state entirely — the agent committed the
        // DoD as part of the call, so we jump straight to in_progress.
        state: "in_progress",
        workerSessionId: sessionId,
        definition,
        consecutiveIdleStops: 0,
        totalNudges: 0,
        lastNudgeAt: null,
        criticCallCount: 0,
        criticLastCallAt: null,
    }

    // Flip the session into taskCheck mode so the Stop-hook nudge
    // watchdog starts watching it. We don't need the full
    // activateWaitingState dance — the session is currently mid-tool
    // call (status=working), and setting pendingNudgeAction here is
    // what activateWaitingState would do in that branch anyway.
    const sessionPatch = {
        longTaskId: taskId,
        pendingNudgeAction: "taskCheck",
    }

    dbg("CHANNEL", `agent-initiated long task ${taskId} for session ${sessionId} in chat ${chatId}`)

    // Response text for the agent — explains the deliverables it's
    // expected to write and the channel-delivered critic verdict that
    // will land later. Keep this terse but unambiguous: the agent will
    // not be reminded of these paths after the call returns.
    const agentInstructions = [
        `Long task ${taskId} started.`,
        ``,
        `Definition of done is locked. State is now "in_progress".`,
        ``,
        `Write your working notes as you go:`,
        `  context.md  → ${taskDirAbs}/context.md`,
        `  progress.md → ${taskDirAbs}/progress.md`,
        ``,
        `When you believe you're done, write your final report to:`,
        `  report.md   → ${taskDirAbs}/report.md`,
        ``,
        `Once report.md exists, a critic will independently review it against your`,
        `definition of done. The critic's verdict (certified, needs-revision, or`,
        `other) will be delivered back to you as a message via the channel`,
        `notifications system — the same way inbound Telegram messages arrive.`,
        `Keep working until you receive a "certified" verdict from the channel.`,
        ``,
        `Status command for the user: /task_status_${taskId}`,  // plain text prompt to Claude, not Telegram
    ].join("\n")

    const stateChanges = {
        specialData: {
            longTaskByChatId: {
                [chatId]: {
                    [taskId]: newTask,
                },
            },
        },
        chatSessions: {
            [sessionId]: sessionPatch,
        },
    }

    const effects = [
        // Pre-create the task working directory so the agent's first
        // Write tool call doesn't have to mkdir its own parent.
        { type: "mkdir", path: taskDirAbs },
        // Backup the definition to disk, same as long-task-definition-submitted.js.
        {
            type: "write_file",
            path: paths.longTaskDefinitionBackupFile(taskId),
            content: definition,
        },
        // User-facing Telegram confirmation. Mirrors the "Task confirmed
        // to be understood" message from long-task-definition-submitted.js
        // since we're skipping that handler entirely.
        {
            type: "send_text_to_user",
            chatId,
            text:
                `Agent started long task ${taskId}:` +
                `\n\n${title}` +
                `\n\n` +
                taskCommandLinks(taskId),
            options: {},
        },
        // Cold-storage trail — two entries (created + definition_locked)
        // so downstream history queries see the same events they'd see
        // for the /task flow.
        {
            type: "cold_append",
            stream: "long-tasks",
            entry: {
                event: "created",
                taskId,
                chatId,
                sessionId,
                title,
                triggeredBy: "agent",
            },
        },
        {
            type: "cold_append",
            stream: "long-tasks",
            entry: {
                event: "definition_locked",
                taskId,
                chatId,
                sessionId,
                definitionLength: definition.length,
                triggeredBy: "agent",
            },
        },
        // Arm the 30-minute check-in chain. The /task flow gets this from
        // long-task-definition-submitted.js, which this path skips
        // entirely — so an agent-started task used to run with no backup
        // watchdog at all until some other nudge path happened to arm one.
        {
            type: "set_timer",
            delayMs: TASK_CHECKIN_MS,
            event: { type: "task_checkin", sessionId, taskId },
        },
        ...replyOk(_conn, requestId, agentInstructions),
    ]

    return { stateChanges, effects }
}

// ── helpers ────────────────────────────────────────────────────────────

/**
 * Build a Grammy sendMessage `options` object from the requested format.
 * Default is plain text (no parse_mode). Markdown uses parse_mode: "Markdown"
 * (legacy Markdown, see CLAUDE.md). HTML is accepted as a back-compat
 * value — existing Claude Code sessions cached the old MCP tool schema
 * at startup, which had `enum: ["text", "html", "markdownv2"]`, and
 * cannot pass "markdown" until they restart. Keeping the HTML path so
 * those sessions render formatted output instead of silently degrading
 * to plain text.
 */
function buildFormatOptions(format) {
    // Explicit plain-text escape hatch. It has to say so out loud: a bare
    // `{}` now means "caller never thought about formatting" and defaults to
    // markdown in toAbstractOptions (lib/effects/telegram-outbound.js).
    if (format === "text" || format === "plain") {
        return { format: "plain" }
    }
    if (format === "html") {
        return { parse_mode: "HTML" }
    }
    // Everything else — INCLUDING an omitted format — renders as markdown.
    // Agents constantly write markdown but forget to set format:"markdown",
    // so the old plain-text default left their `*bold*`/`_italic_`/`` `code` ``
    // showing as literal markers. Defaulting to markdown is safe now: we
    // render it to explicit Telegram entities ourselves (lib/pure/telegram-
    // markdown.js) — never 400s, and unmatched/intraword markers degrade to
    // literal text. "markdownv2" maps here too (nothing writes real V2).
    return { parse_mode: "Markdown" }
}

/**
 * Produce the routing-header line prepended to every agent reply.
 *
 * Shape:
 *   /chat_<sessionId> (<title>)\n\n
 *
 * The `/chat_<id>` part is emitted as PLAIN text (never wrapped in
 * `code` or ```pre```) so Telegram auto-detects it as a bot command and
 * makes it tappable — tapping sends it as a message. Wrapping it in
 * `code` would turn it into tap-to-copy, which is not what we want.
 *
 * If the session has no distinct title, the parenthetical is omitted
 * so we don't render a redundant `/chat_CalmLion (CalmLion)`. In Markdown
 * format the title is escaped + italicized for a subtle visual tag.
 *
 * Returns "" when there's no sessionId to route to — the header would
 * be useless in that case.
 */
function makeChatHeader(sessionId, core, format, opts = {}) {
    if (!sessionId) { return "" }
    const session = core?.chatSessions?.[sessionId]
    const rawTitle = typeof session?.title === "string" ? session.title : ""
    const hasDistinctTitle = rawTitle.length > 0 && rawTitle !== sessionId

    // Verbose mode: the message is going to land in the CC group's
    // General topic (no topic thread anchoring it). The user has no
    // visual context for which agent is talking, so dump everything we
    // know. Keeps the same /chat_<id> handle on the first line so the
    // tap-to-route shortcut still works.
    if (opts.verbose) {
        const cc = core?.chatState?.commandCenter ?? {}
        const threadId = cc.topicMap?.[sessionId] ?? null
        const topicName = threadId ? cc.topicNames?.[threadId] : null
        const cwd = typeof session?.cwd === "string" ? session.cwd : null
        const gitBranch = typeof session?.gitBranch === "string" ? session.gitBranch : null
        const pid = session?.pid

        if (format === "markdown") {
            const lines = [
                `*/chat_${sessionId}*${hasDistinctTitle ? ` _${esc(rawTitle)}_` : ""}`,
            ]
            if (topicName) { lines.push(`topic: \`${esc(topicName)}\``) }
            if (cwd) { lines.push(`cwd: \`${esc(cwd)}\``) }
            if (gitBranch) { lines.push(`branch: \`${esc(gitBranch)}\``) }
            if (pid) { lines.push(`pid: ${pid}`) }
            lines.push("⚠️ _landed in General — no topic thread bound_")
            return lines.join("\n") + "\n\n"
        }
        const lines = [
            `/chat_${sessionId}${hasDistinctTitle ? ` (${rawTitle})` : ""}`,
        ]
        if (topicName) { lines.push(`topic: ${topicName}`) }
        if (cwd) { lines.push(`cwd: ${cwd}`) }
        if (gitBranch) { lines.push(`branch: ${gitBranch}`) }
        if (pid) { lines.push(`pid: ${pid}`) }
        lines.push("(landed in General — no topic thread bound)")
        return lines.join("\n") + "\n\n"
    }

    if (format === "markdown") {
        const titlePart = hasDistinctTitle ? ` (_${esc(rawTitle)}_)` : ""
        return `/chat_${sessionId}${titlePart}\n\n`
    }
    const titlePart = hasDistinctTitle ? ` (${rawTitle})` : ""
    return `/chat_${sessionId}${titlePart}\n\n`
}

function replyError(conn, requestId, text) {
    return {
        stateChanges: {},
        effects: [
            {
                type: "ipc_respond",
                conn,
                message: {
                    type: "tool_response",
                    requestId,
                    result: {
                        content: [{ type: "text", text }],
                        isError: true,
                    },
                },
            },
        ],
    }
}

function replyOk(conn, requestId, text) {
    return [
        {
            type: "ipc_respond",
            conn,
            message: {
                type: "tool_response",
                requestId,
                result: {
                    content: [{ type: "text", text }],
                },
            },
        },
    ]
}
