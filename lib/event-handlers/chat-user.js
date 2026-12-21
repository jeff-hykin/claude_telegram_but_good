// ---------------------------------------------------------------------------
// Handler for `chat_user_message` events.
//
// Dispatcher for user-sent chat messages, regardless of which platform
// (Telegram, Discord, …) produced them. The originating platform's
// translator module (lib/pure/telegram-translator.js or equivalent)
// normalizes its native ctx into a `chat_user_message` event before
// enqueuing. This handler only cares about the normalized shape.
//
// Handles:
//   1. Allowlist gating (plain text only; commands self-gate so public
//      commands like /start and /help reach unpaired users).
//   2. Dynamic regex commands (/switch_<id>, /chat_<id>, /task_*_<id>).
//   3. Hot-reloadable commands via dispatchHotCommand() — commands live
//      under commands/ and return Actions of their own, which we merge
//      into the surrounding Action via the `wrap` helper below.
//   4. Plain text → deliver to focused session via channel_event.
//
// Returns an Action; the event-loop dispatcher applies it.
// ---------------------------------------------------------------------------

import { versionedImport } from "../version.js"

const { dbg } = await versionedImport("../logging.js", import.meta)
const { isPidAlive } = await versionedImport("../pid.js", import.meta)
const { escapeMarkdown: esc } = await versionedImport("../pure/markdown.js", import.meta)
const { generateName, randomHex } = await versionedImport("../pure/ids.js", import.meta)
const { getHotCommands } = await versionedImport("../hot-commands.js", import.meta)
const { loadAccess, classifyGroup, isBotMentioned } = await versionedImport("../access.js", import.meta)
const { ensureGroupSession } = await versionedImport("../listen-mode.js", import.meta)
const { buildRecordPatch } = await versionedImport("../effects/telegram-state.js", import.meta)
const { paths } = await versionedImport("../paths.js", import.meta)
const { buildCancelAction, taskCommandLinks, generateUniqueTaskId } = await versionedImport("../long-task-actions.js", import.meta)
const { buildScheduleCancelAction, scheduleCommandLinks, findScheduledTask } = await versionedImport("../scheduled-task-actions.js", import.meta)
const { buildIntervalHookOffAction, buildIntervalHookViewAction } = await versionedImport("../interval-hook-actions.js", import.meta)
const { validateRule } = await versionedImport("../scheduler/index.js", import.meta)
const { replyToFromEvent, sendEffect, replyToForSession } = await versionedImport("../pure/reply-to.js", import.meta)
const { topicShellKey, parseShellMessage, resolveCdTarget } = await versionedImport("../pure/shell-cwd.js", import.meta)
const { loginTopicKey, looksLikeLoginCode } = await versionedImport("../pure/login.js", import.meta)
const { matchHooks, formatHintBlock, removeHook } = await versionedImport("../memory-hooks.js", import.meta)
const { applyInputReplace } = await versionedImport("../input-replace.js", import.meta)
const { TASK_CHECKIN_MS } = await versionedImport("../pure/long-task-ownership.js", import.meta)
const { isSessionGone, withoutGoneTargets } = await versionedImport("../session-liveness.js", import.meta)
const { respawnTopicSession, isStaleSession, deliverOrRefresh } = await versionedImport("../stale-chats.js", import.meta)

/**
 * Dispatch a /command by looking it up in the hot-command registry
 * and awaiting its returned Action. Catches thrown errors and
 * returns an error-stash Action (same shape the legacy runHotCommand
 * tooling used) so the "🔧 Ask Claude to fix" inline button still
 * works.
 *
 * Returned Action shape matches event-handlers: `{ stateChanges?,
 * effects?, followUpEvents? }`. If the command is unknown we return a
 * "not found" reply.
 */
async function dispatchHotCommand(cmdName, event, core) {
    const registry = getHotCommands()
    const handler = registry.get(cmdName)
    if (typeof handler !== "function") {
        dbg("HOT-CMD", `unknown command /${cmdName} at v=${globalThis.cbgVersion} (registry size=${registry.size})`)
        const rt = event.replyTo ?? replyToFromEvent(event, "dispatch/unknown-cmd")
        return {
            effects: [sendEffect(rt, `Unknown command: /${cmdName}. Use /help to see available commands.`)],
        }
    }

    let action
    try {
        action = await handler(event, core)
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const stack = err instanceof Error ? (err.stack ?? "") : ""
        dbg("HOT-CMD", `command ${cmdName} threw:`, err)
        const errorId = randomHex(4)
        return {
            stateChanges: {
                chatState: {
                    commandErrors: {
                        [errorId]: {
                            cmdName,
                            error: msg,
                            stack,
                            originalText: event.text ?? "",
                            createdAt: Date.now(),
                        },
                    },
                },
            },
            effects: [
                {
                    type: "send_text_to_user",
                    chatId: event.chatId,
                    text: `⚠️ /${cmdName} failed: ${msg}`,
                    options: {
                        format: "plain",
                        buttons: [[
                            { label: "🔧 Ask Claude to fix", callbackData: `cmderr:fix:${errorId}` },
                        ]],
                        ...(event.threadId != null ? { message_thread_id: Number(event.threadId) } : {}),
                    },
                },
            ],
        }
    }

    return action ?? {}
}

/**
 * Build channel event content, prepending reply-to context as XML when
 * present and appending any memory hints this message tripped (see
 * lib/memory-hooks.js). Hints go last so they read as a footnote to the
 * user's words rather than as part of them.
 */
function buildChannelContent(messageText, event, hooks = []) {
    let content = messageText
    if (event.replyToText) {
        content = `<reply_to message_id="${event.replyToMessageId}">\n${event.replyToText}\n</reply_to>\n${messageText}`
    }
    const hints = formatHintBlock(hooks)
    return hints ? `${content}\n\n${hints}` : content
}

export default async function handle(event, core) {
    const { chatId, userId, messageId, text } = event
    if (!text) {
        return { stateChanges: {}, effects: [] }
    }

    const trimmed = text.trim()
    dbg("CHAT-USER", `msg from ${userId} in ${chatId}: ${trimmed.slice(0, 80)}`)

    // Compute a record patch for `specialData.telegramMessagesByChatId`
    // so every inbound user message lands in the per-chat log. The
    // returned `wrap` helper merges it into whichever Action we build
    // below so each return path records the inbound. The patch is
    // computed once against the current state snapshot — handlers run
    // one at a time so no interleaving concerns.
    const senderId = String(userId ?? "")
    const inboundEntry = {
        id: String(messageId),
        chatId,
        from: "user",
        kind: "regular",
        ts: event.ts,
        text: trimmed.slice(0, 500),
        userId: senderId || null,
        username: event.username ?? null,
        replyToMessageId: event.replyToMessageId != null ? String(event.replyToMessageId) : null,
    }
    const existingChatMessages = core.specialData?.telegramMessagesByChatId?.[chatId] ?? {}
    const inboundPatch = buildRecordPatch(existingChatMessages, inboundEntry)
    // chatState every return path must carry regardless of which branch
    // builds the Action (currently only disarming a pending login).
    let carriedChatState = null
    function wrap(action) {
        const prev = action?.stateChanges ?? {}
        const prevSpecial = prev.specialData ?? {}
        const prevByChat = prevSpecial.telegramMessagesByChatId ?? {}
        const prevForChat = prevByChat[chatId] ?? {}
        return {
            ...action,
            effects: [...(action?.effects ?? []), ...recordEffects],
            stateChanges: {
                ...prev,
                ...(carriedChatState ? { chatState: { ...carriedChatState, ...(prev.chatState ?? {}) } } : {}),
                specialData: {
                    ...prevSpecial,
                    telegramMessagesByChatId: {
                        ...prevByChat,
                        [chatId]: { ...prevForChat, ...inboundPatch },
                    },
                },
            },
        }
    }

    // 1. Access control. Read the on-disk access.json allowlist each time
    //    so /telegram:access changes take effect without a daemon restart.
    //    We only gate PLAIN TEXT here — slash commands dispatch to the
    //    hot-command registry unconditionally and each command does its
    //    own allowlist check (public ones like /start, /help, /ping,
    //    /status, /version do not gate). This restores legacy pre-gate
    //    behavior without reopening the plain-text exfil hole.
    //
    //    Command center groups bypass the allowlist entirely — being in
    //    the group is the trust boundary.
    const access = loadAccess()
    const isCommandCenter = String(chatId) === String(access.commandCenterChatId ?? "")

    const isAllowed = isCommandCenter || (senderId && access.allowFrom?.includes(senderId))

    // 1a. Group bucket. Groups CBG was not explicitly told about are
    //     GroupChats: ordinary human conversations the bot happens to
    //     sit in. Each one gets its own session that reads the whole
    //     conversation but is held silent at the daemon level (see
    //     lib/listen-mode.js) until someone addresses the bot. Slash
    //     commands still dispatch normally for allowlisted senders so
    //     the group's session can be managed from inside the group.
    const isGroup = event.chatType === "group" || event.chatType === "supergroup"
    const isGroupChat = isGroup && classifyGroup(chatId, access) === "groupChat"
    // First sighting of a group materializes it in the GroupChats list
    // so the bucket it landed in is visible and can be promoted.
    const recordEffects = isGroupChat && !access.groupChats.includes(String(chatId))
        ? [{ type: "record_group_chat", chatId: String(chatId) }]
        : []
    // An attachment's synthesized text can be a caption starting with "/",
    // which would send it down the command path and on to the FOCUSED
    // session instead of this group's own.
    // A forwarded message is someone else's words: never a command (/, //, #, !, login code), only plain text.
    const commandText = event.forwarded ? "" : trimmed
    const isGroupSlashCommand = isAllowed && commandText.startsWith("/") && !event.attachment
    if (isGroupChat && !isGroupSlashCommand) {
        // Nothing from an unknown sender reaches an agent. A listening
        // session reads the room, but only the parts of it written by
        // people on the allowlist — an unvetted group member must not be
        // able to put words in front of the model at all, whether as a
        // command, an @mention, or ambient chatter it would read anyway.
        // Add them with `/telegram:access allow <id>` to let them in.
        if (!isAllowed) {
            dbg("CHAT-USER", `DROPPED: group ${chatId} sender ${senderId} not on allowlist (text=${trimmed.slice(0, 40)})`)
            return wrap({ stateChanges: {}, effects: [] })
        }
        return wrap(handleGroupChatMessage(event, core, trimmed, isBotMentioned(event, access)))
    }

    const isCommand = commandText.startsWith("/")
    if (!isAllowed && !isCommand) {
        dbg("CHAT-USER", `DROPPED: user ${senderId} not on allowlist (text=${trimmed.slice(0, 40)})`)
        return { stateChanges: {}, effects: [] }
    }

    // 1.5 Stamp replyTo on the event so all downstream code knows
    // where to send replies. For CC topics, also resolve the target
    // session from topicMap — CC messages should route to the topic's
    // session, not the globally focused one.
    event.replyTo = replyToFromEvent(event, "chat-user/handle")

    let ccTopicSessionId = null
    if (isCommandCenter && event.threadId) {
        const cc = core.chatState?.commandCenter ?? {}
        ccTopicSessionId = cc.threadMap?.[String(event.threadId)] ?? null
    }

    // 1.6 Attachment handling. Runs BEFORE the command-regex dispatches
    // so attachments always go to the target session instead of being
    // parsed as slash commands (their synthesized text starts with "(").
    if (event.attachment) {
        return wrap(handleAttachment(event, core))
    }

    // 1.7 A /login in this topic is waiting on the code from the browser.
    // The very next message decides: a code gets typed into the session,
    // anything else disarms and carries on as an ordinary message.
    const loginKey = loginTopicKey(chatId, event.threadId)
    if (core.chatState?.pendingLogin?.[loginKey] && !isCommand) {
        carriedChatState = { pendingLogin: { [loginKey]: undefined } }
        if (looksLikeLoginCode(commandText)) {
            return wrap(handleLoginCode(event, core, trimmed, core.chatState.pendingLogin[loginKey]))
        }
        dbg("CHAT-USER", `pending login in ${loginKey} disarmed — message isn't a code`)
    }

    // 2. Dynamic session-switch commands: /switch_<id> or /chat_<id>
    const switchMatch = /^\/(?:switch|chat)_([a-zA-Z0-9_]+)/i.exec(commandText)
    if (switchMatch) {
        return wrap(handleSwitch(event, core, switchMatch[1]))
    }
    // /close_<id> — graceful session close (types /exit in the TUI,
    // falls back to SIGTERM after a grace period if still alive).
    const closeMatch = /^\/close_([a-zA-Z0-9_]+)/i.exec(commandText)
    if (closeMatch) {
        return wrap(handleClose(event, core, closeMatch[1]))
    }
    // /connect_<id> — bind a session to the current topic.
    const connectMatch = /^\/connect_([a-zA-Z0-9_]+)/i.exec(commandText)
    if (connectMatch) {
        return wrap(handleConnect(event, core, connectMatch[1]))
    }

    // 3. Task dynamic commands.
    // Bare /task_status (no ID) — auto-resolve from topic's active task
    if (/^\/task_status(?:@\w+)?$/i.test(commandText)) {
        const resolved = resolveTaskFromTopic(event, core)
        if (resolved) {
            return wrap(handleTaskStatus(event, core, resolved))
        }
        const rt = event.replyTo ?? replyToFromEvent(event, "chat-user/task-status-auto")
        return wrap(replyPlain(rt, "No active task found for this topic. Use /task_status_<id> to specify one."))
    }
    const taskStatusMatch = /^\/task_status_(\w+)/i.exec(commandText)
    if (taskStatusMatch) {
        return wrap(handleTaskStatus(event, core, taskStatusMatch[1]))
    }
    const taskViewMatch = /^\/task_view_(\w+)/i.exec(commandText)
    if (taskViewMatch) {
        return wrap(handleTaskView(event, core, taskViewMatch[1]))
    }
    // /task_update_<id> [optional rest of message]
    const taskUpdateMatch = /^\/task_update_(\w+)(?:\s+([\s\S]*))?$/i.exec(commandText)
    if (taskUpdateMatch) {
        return wrap(handleTaskUpdate(event, core, taskUpdateMatch[1], taskUpdateMatch[2] ?? ""))
    }
    const taskCancelMatch = /^\/task_cancel_(\w+)/i.exec(commandText)
    if (taskCancelMatch) {
        return wrap(handleTaskCancel(event, core, taskCancelMatch[1]))
    }
    const taskResumeMatch = /^\/task_resume_(\w+)/i.exec(commandText)
    if (taskResumeMatch) {
        return wrap(handleTaskResume(event, core, taskResumeMatch[1]))
    }
    // /task <free-form description> — creates a new long task. Must come
    // AFTER the /task_* matchers above so they get first dibs.
    const taskNewMatch = /^\/task\s+([\s\S]+)/i.exec(commandText)
    if (taskNewMatch) {
        return wrap(handleTaskCreate(event, core, taskNewMatch[1].trim()))
    }

    // 3b. Scheduled-task dynamic commands. Same ordering rule: specific
    // /schedule_*_<id> matchers first, then the open /schedule <desc>.
    const scheduleStatusMatch = /^\/schedule_status_(\w+)/i.exec(commandText)
    if (scheduleStatusMatch) {
        return wrap(handleScheduleStatus(event, core, scheduleStatusMatch[1]))
    }
    const scheduleViewMatch = /^\/schedule_view_(\w+)/i.exec(commandText)
    if (scheduleViewMatch) {
        return wrap(handleScheduleView(event, core, scheduleViewMatch[1]))
    }
    const scheduleCancelMatch = /^\/schedule_cancel_(\w+)/i.exec(commandText)
    if (scheduleCancelMatch) {
        return wrap(buildScheduleCancelAction(core, event.chatId, scheduleCancelMatch[1]))
    }
    const schedulePauseMatch = /^\/schedule_pause_(\w+)/i.exec(commandText)
    if (schedulePauseMatch) {
        return wrap(handleSchedulePause(event, core, schedulePauseMatch[1]))
    }
    const scheduleEditMatch = /^\/schedule_edit_(\w+)(?:\s+(.+))?/i.exec(commandText)
    if (scheduleEditMatch) {
        return wrap(handleScheduleEdit(event, core, scheduleEditMatch[1], (scheduleEditMatch[2] ?? "").trim()))
    }
    const scheduleNewMatch = /^\/schedule\s+(.+)/i.exec(commandText)
    if (scheduleNewMatch) {
        return wrap(handleScheduleCreate(event, core, scheduleNewMatch[1].trim()))
    }

    // 3c. Interval-hook dynamic commands. Specific /interval_hook_*_<id>
    // matchers only — creation is agent-driven via the MCP tool.
    const intervalHookOffMatch = /^\/interval_hook_off_(\w+)/i.exec(commandText)
    if (intervalHookOffMatch) {
        return wrap(buildIntervalHookOffAction(core, event.chatId, intervalHookOffMatch[1]))
    }
    const intervalHookViewMatch = /^\/interval_hook_view_(\w+)/i.exec(commandText)
    if (intervalHookViewMatch) {
        return wrap(buildIntervalHookViewAction(core, event.chatId, intervalHookViewMatch[1]))
    }

    // 3e. /memory_hook_remove_<id> — the tappable link /memory_hooks prints.
    const memoryHookRemoveMatch = /^\/memory_hook_remove_(\w+)/i.exec(commandText)
    if (memoryHookRemoveMatch) {
        const rt = event.replyTo ?? replyToFromEvent(event, "chat-user/memory-hook-remove")
        const result = removeHook(memoryHookRemoveMatch[1])
        return wrap(replyPlain(
            rt,
            result.error
                ? result.error
                : `Removed memory hook ${result.hook.pattern}. ${result.total} left.`,
        ))
    }

    // 3d. `//foo` is shorthand for `/raw /foo` — a slash command meant for
    // the session's own TUI rather than for the bot. Without it, anything
    // Claude Code and cbg both define (/model, /compact) is unreachable.
    if (/^\/\/\S/.test(commandText)) {
        return wrap(await dispatchHotCommand("raw", { ...event, text: `/raw ${commandText.slice(1)}` }, core))
    }

    // 4. Hot-reloadable commands (e.g. /list, /new, /task, /help, ...).
    // Commands live under commands/*.js + $CUSTOM_COMMANDS_DIR and
    // return Actions of their own shape — we merge the result via
    // `wrap()` so the inbound-message record patch is preserved.
    if (commandText.startsWith("/")) {
        const cmdMatch = /^\/(\w+)/.exec(commandText)
        if (cmdMatch) {
            const cmdName = cmdMatch[1].toLowerCase()
            // Strip @BotUsername suffix that Telegram appends in groups
            // (e.g. "/peek@MyBot arg" → "/peek arg") so command handlers
            // don't have to deal with it individually.
            const stripped = commandText.replace(/^\/\w+@\w+/, "/" + cmdName)
            const cmdEvent = { ...event, text: stripped }
            const cmdAction = await dispatchHotCommand(cmdName, cmdEvent, core)
            return wrap(cmdAction)
        }
    }

    // 4.5 `#`/`!`-prefix shell commands. Per-topic pwd, hardcoded `# cd`
    // updates state without forking, anything else spawns `zsh -c`
    // via the shell_command_spawn effect. Same gating as plain text.
    if (commandText.startsWith("#") || commandText.startsWith("!")) {
        if (!isAllowed) {
            dbg("CHAT-USER", `DROPPED: shell from non-allowed user ${senderId}`)
            return wrap({ stateChanges: {}, effects: [] })
        }
        return wrap(handleShellMessage(event, core, commandText.slice(1)))
    }

    // 5. Plain text → deliver to focused (or reply-to-targeted) session.
    //
    // Command center routing: if this message comes from the command
    // center group, route by topic → session mapping instead of focus.
    // General topic (no threadId or threadId not in map) gets no routing.
    //
    // Reply-to routing: if this message is a Telegram reply to a message
    // we've previously recorded in `specialData.telegramMessagesByChatId`,
    // route the reply to whichever session that message is associated
    // with. That entry's `sessionId` field is set by the `reply` tool
    // handler so the user can answer a specific session by replying-to
    // its message even when focus has moved elsewhere.
    //
    // Fallbacks, in order: command center topic → stored entry → legacy
    // `/chat_<id>` header inside replyToText → currently focused session.
    // The user's own words, after their shorthand rules (lib/input-replace.js).
    const userText = applyInputReplace(trimmed)
    const focusedId = core.chatState?.focusedSessionId
    let targetSessionId = focusedId

    // Command center topic-based routing takes priority.
    // ccTopicSessionId was resolved at the top of handle().
    if (isCommandCenter && event.threadId) {
        if (ccTopicSessionId) {
            dbg("CHAT-USER", `command center topic routing: thread ${event.threadId} → session ${ccTopicSessionId}`)
            targetSessionId = ccTopicSessionId
        } else {
            // Orphan topic — no session bound
            return wrap({
                stateChanges: {},
                effects: [sendEffect(event.replyTo, "No session is attached to this topic. Use /refresh to spawn one.", { parse_mode: "Markdown" })],
            })
        }
    }
    const replyToMid = event.replyToMessageId != null ? String(event.replyToMessageId) : null
    if (replyToMid) {
        const prior = core.specialData?.telegramMessagesByChatId?.[chatId]?.[replyToMid]
        if (prior?.sessionId && core.chatSessions?.[prior.sessionId]) {
            dbg("CHAT-USER", `reply-to override (state): routing to ${prior.sessionId}`)
            targetSessionId = prior.sessionId
        } else if (event.replyToText) {
            const m = /^\/(?:switch|chat)_([a-zA-Z0-9_-]+)/i.exec(event.replyToText)
            if (m) {
                const candidate = m[1]
                if (core.chatSessions?.[candidate]) {
                    dbg("CHAT-USER", `reply-to override (header fallback): routing to ${candidate}`)
                    targetSessionId = candidate
                } else {
                    dbg("CHAT-USER", `reply-to header pointed at gone session ${candidate}; falling back to focused ${focusedId}`)
                }
            }
        }
    }

    if (!targetSessionId) {
        return wrap(enqueueWaitingMessage(event, core, userText))
    }

    const session = core.chatSessions?.[targetSessionId]
    if (!session?._conn) {
        // A topic whose session died (or never started) would otherwise queue
        // every message forever; start a new one and hand it the message.
        if (isCommandCenter && event.threadId && targetSessionId === ccTopicSessionId && isSessionGone(core, targetSessionId)) {
            const refresh = respawnTopicSession(core, {
                threadKey: String(event.threadId),
                deadSessionId: targetSessionId,
                followUps: [queuedUserMessage(event, userText)],
            })
            return wrap({
                stateChanges: refresh.stateChanges,
                effects: [
                    ...refresh.effects,
                    sendEffect(event.replyTo ?? replyToFromEvent(event, "chat-user/respawn"), `Session \`${esc(targetSessionId)}\` is gone — started \`${esc(refresh.sessionId)}\` and passed your message on${refresh.note}`, { parse_mode: "Markdown" }),
                ],
            })
        }
        dbg("CHAT-USER", `session ${targetSessionId} disconnected — queueing message for reconnect`)
        return wrap(enqueueWaitingMessage(event, core, userText, targetSessionId))
    }

    // `/auto_refresh on` topic: a message to a stale session goes to a fresh one instead (commands/auto_refresh.js).
    if (isCommandCenter && event.threadId && targetSessionId === ccTopicSessionId
        && core.chatState?.autoRefresh?.[topicShellKey(chatId, event.threadId)] === true && isStaleSession(session)) {
        const userHooks = matchHooks(userText, "user")
        const delivery = deliverOrRefresh(core, targetSessionId, buildChannelContent(userText, event, userHooks), {
            message_id: String(messageId), chat_id: chatId, ...senderMeta(event),
        })
        if (delivery.refreshedTo) {
            return wrap({
                stateChanges: delivery.stateChanges,
                effects: [
                    ...delivery.effects,
                    { type: "cold_append", stream: "messages", entry: { from: "user", chatId, userId, messageId, text: userText.slice(0, 500), sessionId: delivery.refreshedTo } },
                ],
            })
        }
    }

    // Schedule the stall watchdog for this new waiting state. No-op if
    // the session is already `working`.
    const activation = activateWaitingState(session, targetSessionId, event.ts, "askAgentToSendChatMessage")

    // Memory hooks tripped by what the user just said. Recording them as
    // fired starts the turn's exclusion set, so a hint delivered here
    // won't also bounce the agent's reply back at it moments later.
    const userHooks = matchHooks(userText, "user")
    const firedIds = userHooks.map((hook) => hook.id).filter(Boolean)

    // No spinner effect emitted here — the built-in spinner policy in
    // main-event-processor.js picks up the deliver_channel_event below
    // and starts a spinner for targetSessionId. See lib/spinner.js.
    return wrap({
        stateChanges: {
            chatSessions: {
                [targetSessionId]: {
                    lastInbound: {
                        messageId: String(messageId),
                        chatId,
                        threadId: event.threadId ?? null,
                        ts: event.ts,
                        text: userText.slice(0, 500),
                    },
                    ...(firedIds.length > 0 ? { memoryHooksFired: firedIds } : {}),
                    ...activation.patch,
                },
            },
        },
        effects: [
            {
                type: "deliver_channel_event",
                sessionId: targetSessionId,
                content: buildChannelContent(userText, event, userHooks),
                meta: { message_id: String(messageId), chat_id: chatId, ...senderMeta(event) },
            },
            ...activation.effects,
            {
                type: "cold_append",
                stream: "messages",
                entry: {
                    from: "user",
                    chatId,
                    userId,
                    messageId,
                    text: userText.slice(0, 500),
                    sessionId: targetSessionId,
                },
            },
        ],
    })
}

/**
 * A message in a GroupChat — a group nobody explicitly configured CBG
 * for. The group gets a session of its own that reads the entire
 * conversation; lib/listen-mode.js is what stops it from posting there
 * unless this particular message addresses the bot.
 *
 * Messages that arrive before the session finishes starting up are
 * dropped rather than queued: a group's backlog is ambient chatter, not
 * instructions waiting to be carried out.
 */
function handleGroupChatMessage(event, core, trimmed, mentionsBot) {
    const { chatId, userId, messageId } = event
    const ensured = ensureGroupSession(core, chatId, event._ctx?.chat?.title ?? null, event.ts)

    // Attachments never reached handleAttachment: §1 routes the whole
    // group bucket here first, so a photo or PDF used to arrive as its
    // caption text alone — no file on disk, no file id, and
    // download_attachment unusable in a group. Same two-phase flow as a
    // DM. The download is started even while the session is still
    // spawning: it takes longer than the fetch does.
    if (event.attachment && !event._downloaded) {
        dbg("CHAT-USER", `GroupChat ${chatId}: downloading ${event.attachment.kind} before delivery`)
        return {
            stateChanges: ensured.stateChanges,
            effects: [...ensured.effects, {
                type: "download_telegram_file",
                fileId: event.attachment.fileId,
                fileUniqueId: event.attachment.fileUniqueId,
                followUpEvent: { ...event, _downloaded: true },
            }],
        }
    }
    const content = event.attachment
        ? attachmentMessageText(event.attachment, event.imagePath, trimmed, event.transcript)
        : trimmed
    const meta = { message_id: String(messageId), chat_id: chatId, ...senderMeta(event) }
    if (event.attachment) {
        // channel-event.js carries both through to the session, so the
        // agent can Read the file directly and download_attachment works.
        meta.attachment_file_id = event.attachment.fileId
        if (event.imagePath) { meta.image_path = event.imagePath }
    }

    if (!ensured.live) {
        // A message that addresses the bot is a question someone expects
        // an answer to, so it waits for the session to finish starting.
        // Ambient chatter is dropped — a group's backlog is conversation,
        // not instructions.
        // With listen mode off for this group every message is one the
        // bot is expected to answer, so none of them are droppable.
        const groupListening = core.chatState?.groupChatSessions?.[String(chatId)]?.listenMode === true
        if ((!mentionsBot && groupListening) || !ensured.sessionId) {
            dbg("CHAT-USER", `GroupChat ${chatId}: no live session yet — dropping message`)
            return { stateChanges: ensured.stateChanges, effects: ensured.effects }
        }
        // Queued by hand rather than through enqueueWaitingMessage, which
        // posts a "message queued" notice into the chat — the bot must not
        // announce itself in a group it is only listening to.
        dbg("CHAT-USER", `GroupChat ${chatId}: queueing addressed message for starting session ${ensured.sessionId}`)
        // Start from the queue ensureGroupSession produced, not the one
        // on core: a fresh spawn puts its own handoff message in there,
        // and rebuilding from core would drop it.
        const queue = ensured.stateChanges.chatState?.messageQueue ?? core.chatState?.messageQueue ?? []
        const entry = {
            content: buildChannelContent(content, event),
            meta,
            threadId: event.threadId ?? null,
            queuedAt: event.ts,
            targetSessionId: ensured.sessionId,
        }
        const ensuredSessions = ensured.stateChanges.chatSessions ?? {}
        return {
            stateChanges: {
                chatState: {
                    ...(ensured.stateChanges.chatState ?? {}),
                    messageQueue: queue.length >= MESSAGE_QUEUE_CAP
                        ? [...queue.slice(1), entry]
                        : [...queue, entry],
                },
                chatSessions: {
                    ...ensuredSessions,
                    // Unlock the turn the session will wake up into —
                    // otherwise it starts life muzzled and cannot answer
                    // the very message that summoned it.
                    [ensured.sessionId]: {
                        ...(ensuredSessions[ensured.sessionId] ?? {}),
                        listenUnlockedAt: event.ts,
                    },
                },
            },
            effects: ensured.effects,
        }
    }

    const sessionId = ensured.sessionId
    const session = core.chatSessions[sessionId]
    const sessionPatch = {
        lastInbound: {
            messageId: String(messageId),
            chatId,
            threadId: event.threadId ?? null,
            ts: event.ts,
            text: content.slice(0, 500),
        },
    }
    // The GROUP's setting is authoritative — `/listen` in a group is a
    // decision about the room, and a session spawned under an older
    // default must follow the room rather than outlive it. So the
    // session-level flag is not kept in step with the binding, it is
    // DELETED: a copy that only reconciles on an event is a copy that
    // spends most of its life lying, and whoever debugs this next will
    // read it and conclude the gate is on when it is off. One place to
    // look. listenChatId stays — it is scope, not policy, and file
    // delivery reads it.
    const groupBinding = core.chatState?.groupChatSessions?.[String(chatId)]
    const groupListenMode = groupBinding?.listenMode === true
    if (groupBinding && (session.listenMode !== undefined || session.listenChatId !== String(chatId))) {
        sessionPatch.listenMode = undefined
        sessionPatch.listenChatId = String(chatId)
    }
    // With listen mode off for this group the bot is an ordinary member:
    // every message is one it is expected to answer, not just the ones
    // that @mention it.
    const listening = groupBinding ? groupListenMode : session.listenMode !== false
    const shouldAnswer = mentionsBot || !listening

    const userHooks = matchHooks(content, "user")
    const firedIds = userHooks.map((hook) => hook.id).filter(Boolean)
    if (firedIds.length > 0) {
        sessionPatch.memoryHooksFired = firedIds
    }

    const effects = [
        {
            type: "deliver_channel_event",
            sessionId,
            content: buildChannelContent(content, event, userHooks),
            meta,
        },
        {
            type: "cold_append",
            stream: "messages",
            entry: {
                from: "user",
                chatId,
                userId,
                messageId,
                text: content.slice(0, 500),
                sessionId,
                attachment: event.attachment?.kind ?? null,
            },
        },
    ]

    if (!shouldAnswer) {
        // Nobody is waiting on an answer, so skip the spinner (it would
        // post a visible "thinking" message into a group that expects
        // silence) and skip the waiting-state watchdog (it nudges the
        // agent to reply, which listen mode would then refuse).
        dbg("CHAT-USER", `GroupChat ${chatId}: listening via ${sessionId}`)
        return {
            stateChanges: { chatSessions: { [sessionId]: sessionPatch } },
            effects,
            noSpinner: true,
        }
    }

    // Addressed directly — unlock replies for this turn. claude-hook-stop
    // clears the unlock once the turn ends (unless the reply is still
    // owed). Harmless when listen mode is off: nothing reads the unlock.
    sessionPatch.listenUnlockedAt = event.ts
    const activation = activateWaitingState(session, sessionId, event.ts, "askAgentToSendChatMessage")
    dbg(
        "CHAT-USER",
        `GroupChat ${chatId}: ${mentionsBot ? "bot addressed" : "listen mode off"}, ${sessionId} will answer`,
    )
    return {
        stateChanges: { chatSessions: { [sessionId]: { ...sessionPatch, ...activation.patch } } },
        effects: [...effects, ...activation.effects],
    }
}

/**
 * Append a plain-text inbound message to chatState.messageQueue when no
 * session is available to deliver it. Capped at 50 entries — when full,
 * the oldest is dropped and the user is told.
 *
 * Returns a fully-formed Action. The queue array is rebuilt with a spread
 * (NOT mutated) because mergeSessionData replaces arrays wholesale.
 */
const MESSAGE_QUEUE_CAP = 50

// Who sent it, so the session sees the real sender instead of channel-event.js's "cbg" fallback.
function senderMeta(event) {
    if (event.userId == null) {
        return {}
    }
    return { user: String(event.username ?? event.userId), user_id: String(event.userId) }
}

/** The { content, meta } a session receives for this user message. */
function queuedUserMessage(event, trimmed) {
    return {
        content: buildChannelContent(trimmed, event),
        meta: { message_id: String(event.messageId), chat_id: event.chatId, ...senderMeta(event) },
    }
}

function enqueueWaitingMessage(event, core, trimmed, targetSessionId = null) {
    // Entries for sessions that can never come back would otherwise fill the
    // queue and turn every new message into "queue full".
    const existing = withoutGoneTargets(core, core.chatState?.messageQueue ?? [])
    const entry = {
        ...queuedUserMessage(event, trimmed),
        threadId: event.threadId ?? null,
        queuedAt: event.ts,
        targetSessionId,
    }
    let nextQueue
    // A recorded pid that no longer exists means the session can never
    // reconnect; saying "will deliver when it reconnects" would be a lie that
    // swallows every message the user sends here.
    const targetPid = targetSessionId ? core.chatSessions?.[targetSessionId]?.pid : null
    const processGone = typeof targetPid === "number" && !isPidAlive(targetPid)
    let userText = !targetSessionId
        ? "No session available; queued. Will deliver when a session registers."
        : processGone
            ? `Session ${targetSessionId}'s process is gone (pid ${targetPid}) — it will not reconnect. Send /refresh in this topic to start a new one, then re-send your message.`
            : `Session disconnected — message queued. Will deliver when it reconnects.`
    if (existing.length >= MESSAGE_QUEUE_CAP) {
        dbg("CHAT-USER", `messageQueue full (${existing.length}); dropping oldest`)
        nextQueue = [...existing.slice(1), entry]
        userText = "queue full, dropped oldest entry"
    } else {
        nextQueue = [...existing, entry]
    }
    const rt = event.replyTo ?? replyToFromEvent(event, "chat-user/enqueue")
    return {
        stateChanges: {
            chatState: { messageQueue: nextQueue },
        },
        effects: [sendEffect(rt, userText, {})],
    }
}

/**
 * Handle a chat_user_message that carries an attachment.
 *
 * All attachments use a two-phase download-first approach:
 *   pass 1: emit a `download_telegram_file` effect whose followUpEvent is
 *     the same event with `_downloaded: true`. The download tooling
 *     re-enqueues the event with imagePath set.
 *   pass 2: event comes back with _downloaded === true → deliver to the
 *     target session with the file path in the message text so Claude
 *     can read the file directly.
 *
 * Command center routing: uses topic→session mapping when in a CC topic,
 * falls back to focusedSessionId otherwise.
 */
function handleAttachment(event, core) {
    const { chatId, userId, messageId, text, attachment } = event
    const caption = (text ?? "").trim()

    // ── Resolve target session (CC topic routing) ────────────────────
    const access = loadAccess()
    const isCC = String(chatId) === String(access.commandCenterChatId ?? "")
    let targetId = null
    if (isCC && event.threadId) {
        const cc = core.chatState?.commandCenter ?? {}
        targetId = cc.threadMap?.[String(event.threadId)] ?? null
        if (targetId) {
            dbg("CHAT-USER", `attachment CC topic ${event.threadId} → session ${targetId}`)
        }
    }
    if (!targetId) {
        targetId = core.chatState?.focusedSessionId
    }
    const attachRt = event.replyTo ?? replyToFromEvent(event, "chat-user/attachment")
    if (!targetId) {
        return replyPlain(attachRt, "No session available. Use /new to create one.")
    }

    // Pass 1: always download first — don't need an active session for that.
    if (!event._downloaded) {
        const followUpEvent = {
            ...event,
            _downloaded: true,
        }
        return {
            stateChanges: {},
            effects: [
                {
                    type: "download_telegram_file",
                    fileId: attachment.fileId,
                    fileUniqueId: attachment.fileUniqueId,
                    followUpEvent,
                },
            ],
        }
    }

    // ── Pass 2: deliver with file path as plain text ─────────────────
    const filePath = event.imagePath
    const content = attachmentMessageText(attachment, filePath, caption, event.transcript)

    // Session may have disconnected between pass 1 and pass 2 — queue.
    const session = core.chatSessions?.[targetId]
    if (!session?._conn) {
        dbg("CHAT-USER", `session ${targetId} disconnected — queueing attachment for reconnect`)
        return enqueueWaitingMessage(event, core, content, targetId)
    }

    const meta = {
        message_id: String(messageId),
        chat_id: chatId,
        ...senderMeta(event),
    }
    if (filePath) {
        meta.image_path = filePath
    }
    return deliverAttachment(event, core, targetId, content, meta)
}

/**
 * What the agent reads for an inbound attachment: the local path the file
 * was downloaded to, plus whatever the sender wrote with it. Shared with
 * the group-chat path, which reaches its session a different way.
 */
export function attachmentMessageText(attachment, filePath, caption, transcript = null) {
    if (!filePath) { return caption || `(${attachment.kind}: download failed)` }
    const fileName = attachment.name || `${attachment.kind}`
    const parts = [`[Attached file: ${fileName}]`, `File path: ${filePath}`]
    // The default caption for a voice note is the placeholder "(voice message)" — drop it once there is real text.
    if (caption && !(transcript && /^\((voice message|video note|audio: .*)\)$/.test(caption))) { parts.push(caption) }
    if (transcript) { parts.push(`[Voice transcript (whisper)]: ${transcript}`) }
    return parts.join("\n")
}

function deliverAttachment(event, core, focusedId, content, meta) {
    const { chatId, userId, messageId } = event
    const session = core.chatSessions?.[focusedId]
    const activation = activateWaitingState(session, focusedId, event.ts, "askAgentToSendChatMessage")
    return {
        stateChanges: {
            chatSessions: {
                [focusedId]: {
                    lastInbound: {
                        messageId: String(messageId),
                        chatId,
                        threadId: event.threadId ?? null,
                        ts: event.ts,
                        text: content.slice(0, 500),
                    },
                    ...activation.patch,
                },
            },
        },
        effects: [
            {
                type: "deliver_channel_event",
                sessionId: focusedId,
                content: buildChannelContent(content, event),
                meta,
            },
            ...activation.effects,
            {
                type: "cold_append",
                stream: "messages",
                entry: {
                    from: "user",
                    chatId,
                    userId,
                    messageId,
                    text: content.slice(0, 500),
                    sessionId: focusedId,
                    attachment: event.attachment?.kind ?? null,
                },
            },
        ],
    }
}

// Typing the code char-by-char is slow, and exchanging it is a network
// round-trip, so the confirmation panel is this far out at best.
const LOGIN_CONFIRM_DELAY_MS = 2000

/**
 * Type the OAuth code the user pasted back into the session that asked for
 * it, then show what the TUI did with it. Armed by commands/login.js; the
 * caller has already disarmed it so this only ever runs once per /login.
 */
function handleLoginCode(event, core, code, pendingLogin) {
    const { sessionId } = pendingLogin
    const rt = event.replyTo ?? replyToFromEvent(event, "chat-user/login-code")
    if (!core.chatSessions?.[sessionId]?.dtachSocket) {
        return replyPlain(rt, `Session "${sessionId}" is gone — run /login again.`)
    }
    dbg("CHAT-USER", `typing login code into session ${sessionId}`)
    return {
        stateChanges: {},
        effects: [
            // This submits the code itself. What it does NOT do is get the
            // prompt back: /login parks on "Press Enter to continue…" and
            // stays there, so hand off to "/login __confirm", which watches
            // for that panel and presses Return once it's up.
            { type: "send_raw_input_to_claude", sessionId, text: code },
            {
                type: "set_timer",
                delayMs: LOGIN_CONFIRM_DELAY_MS,
                event: {
                    type: "chat_user_message",
                    chatId: event.chatId,
                    threadId: event.threadId ?? null,
                    chatType: event.chatType,
                    userId: event.userId,
                    username: event.username ?? null,
                    messageId: `login_confirm_${Date.now()}`,
                    text: "/login __confirm",
                    ts: Date.now(),
                },
            },
        ],
    }
}

// Grace period before the force-close timer fires. Gives Claude time to
// observe the `/exit` slash command and tear its TUI down cleanly.
const CLOSE_GRACE_MS = 15000

function handleClose(event, core, targetId) {
    const { chatId } = event
    const rt = event.replyTo ?? replyToFromEvent(event, "chat-user/close")
    const target = core.chatSessions?.[targetId]
    if (!target) {
        return reply(rt, `Session \`${esc(targetId)}\` not found.`)
    }
    const title = target.title ? ` (${esc(target.title)})` : ""
    const closeOpts = { parse_mode: "Markdown" }
    if (event.threadId != null) { closeOpts.message_thread_id = Number(event.threadId) }
    return {
        stateChanges: {},
        effects: [
            // Graceful path: type /exit in the Claude TUI. If the session
            // is idle at the prompt it exits cleanly; if it's mid-turn the
            // text gets queued and the force-close timer below will take
            // over.
            { type: "send_text_to_claude", sessionId: targetId, text: "/exit" },
            {
                type: "send_text_to_user",
                chatId,
                text: `Closing session \`${esc(targetId)}\`${title}… sent \`/exit\`, will SIGTERM in ${Math.round(CLOSE_GRACE_MS / 1000)}s if still alive.`,
                options: closeOpts,
            },
            // Force-close fallback. The session_force_close handler
            // no-ops if the session has already unregistered.
            {
                type: "set_timer",
                delayMs: CLOSE_GRACE_MS,
                event: {
                    type: "session_force_close",
                    sessionId: targetId,
                    requestChatId: chatId,
                },
            },
        ],
    }
}

function handleConnect(event, core, targetId) {
    const rt = event.replyTo ?? replyToFromEvent(event, "chat-user/connect")
    const threadId = event.threadId ? String(event.threadId) : null

    if (!threadId) {
        return reply(rt, "Use /connect from a topic thread, not the General chat.")
    }

    const session = core.chatSessions?.[targetId]
    if (!session) {
        return reply(rt, `Session \`${esc(targetId)}\` not found.`)
    }
    if (!session._conn) {
        return reply(rt, `Session \`${esc(targetId)}\` is disconnected.`)
    }

    const cc = core.chatState?.commandCenter ?? {}
    const topicName = cc.topicNames?.[threadId] ?? `topic_${threadId}`

    // Unbind the old session from this topic (if any)
    const oldSessionId = cc.threadMap?.[threadId] ?? null

    // Build updated maps
    const topicMap = { ...(cc.topicMap ?? {}) }
    const threadMap = { ...(cc.threadMap ?? {}) }

    // Remove old binding
    if (oldSessionId && topicMap[oldSessionId] === threadId) {
        delete topicMap[oldSessionId]
    }

    // Add new binding
    topicMap[targetId] = threadId
    threadMap[threadId] = targetId

    const title = session.title ?? targetId
    return {
        stateChanges: {
            chatState: {
                commandCenter: { ...cc, topicMap, threadMap },
            },
        },
        effects: [sendEffect(rt,
            `Connected \`${esc(targetId)}\` (${esc(title)}) to this topic.${oldSessionId ? `\nUnbound previous session \`${esc(oldSessionId)}\`.` : ""}`,
            { parse_mode: "Markdown" },
        )],
    }
}

function handleSwitch(event, core, targetId) {
    const { chatId } = event
    const rt = event.replyTo ?? replyToFromEvent(event, "chat-user/switch")
    if (!core.chatSessions?.[targetId]) {
        return reply(rt, `Session \`${esc(targetId)}\` not found.`)
    }
    const target = core.chatSessions[targetId]
    const parts = [`Switched to session \`${esc(targetId)}\``]
    if (target.title) {
        parts.push(esc(target.title))
    }
    return {
        stateChanges: {
            chatState: { focusedSessionId: targetId },
        },
        effects: [
            {
                type: "send_text_to_user",
                chatId,
                text: parts.join(" — "),
                options: { parse_mode: "Markdown", ...(event.threadId != null ? { message_thread_id: Number(event.threadId) } : {}) },
            },
        ],
    }
}

/**
 * Build a reply Action from a replyTo object.
 */
function reply(replyTo, text) {
    return {
        stateChanges: {},
        effects: [sendEffect(replyTo, text, { parse_mode: "Markdown" })],
    }
}

function replyPlain(replyTo, text) {
    return {
        stateChanges: {},
        effects: [sendEffect(replyTo, text, {})],
    }
}

// ── `#`/`!`-prefix shell handler ──────────────────────────────────────
//
// Per-topic pwd state lives at chatState.shellCwd[<key>]. `# cd <path>`
// (or `! cd …`) is hardcoded here so we don't fork — we resolve the
// new path, validate it exists, and emit a state patch. Everything
// else is dispatched as `shell_command_spawn` to lib/effects/shell-command.js.

function handleShellMessage(event, core, body) {
    const replyTo = event.replyTo ?? replyToFromEvent(event, "chat-user/shell")
    const key = topicShellKey(event.chatId, event.threadId)
    const homeDir = Deno.env.get("HOME") ?? "/"
    const currentCwd = core.chatState?.shellCwd?.[key] ?? homeDir

    const parsed = parseShellMessage(body)
    if (parsed.kind === "empty") {
        return reply(replyTo, `_cwd:_ \`${currentCwd}\``)
    }

    if (parsed.kind === "cd-home" || parsed.kind === "cd") {
        const target = parsed.kind === "cd-home" ? homeDir : resolveCdTarget(currentCwd, parsed.target, homeDir)
        let stat
        try {
            stat = Deno.statSync(target)
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e)
            return reply(replyTo, `*cd:* \`${target}\`: ${esc(msg)}`)
        }
        if (!stat.isDirectory) {
            return reply(replyTo, `*cd:* \`${target}\`: not a directory`)
        }
        return {
            stateChanges: {
                chatState: {
                    shellCwd: { [key]: target },
                },
            },
            effects: [sendEffect(replyTo, `_cwd:_ \`${target}\``, { parse_mode: "Markdown" })],
        }
    }

    return {
        stateChanges: {},
        effects: [{
            type: "shell_command_spawn",
            key,
            chatId: event.chatId,
            threadId: event.threadId ?? null,
            cmd: parsed.cmd,
            cwd: currentCwd,
            replyTo,
        }],
    }
}

// ── Waiting-state activation ────────────────────────────────────────
//
// ⚠️  This helper is the main write-site for session-level nudge state
//    (status, agentRequest, pendingNudgeAction, agentRequestStartedAt).
//    The full state machine — fields, states, transitions, invariants
//    — is documented in docs/session-state.md. Changes here need to
//    stay in sync with claude-hook-stop.js, critic-verdict.js, and
//    the daemon reload path.
//
// When a user message arrives and the receiving session is NOT already
// working on a prior request, bump `agentRequest`, flip status to
// "working", and schedule a stall_check timer. The timer carries the
// new `agentRequest` value so later stale stall_checks (from earlier
// requests) can recognize themselves and exit.
//
// If the session IS already `working`, we don't start a new request
// epoch (per the `agentRequest` rule: mid-turn inbounds don't bump
// the counter). BUT we still care about nudge tracking — consider:
//
//   1. User sends msg 1 → session goes idle → working, pendingNudgeAction
//      = askAgentToSendChatMessage.
//   2. Agent replies to msg 1 → handleReply clears pendingNudgeAction
//      to "none". Status stays "working" (only Stop → idle).
//   3. User sends msg 2 → session still "working". If we did nothing,
//      pendingNudgeAction stays "none" and the next Stop wouldn't
//      nudge even though msg 2 is unanswered.
//
// So when the session is working AND pendingNudgeAction is "none"
// (the agent answered everything prior), we REFRESH the action
// without bumping agentRequest. The in-flight stall_check keeps its
// original forAgentRequest — we don't schedule a new one — and the
// next Stop picks up the refreshed pending action. If the agent
// replies again before Stop, handleReply re-clears and the cycle
// repeats harmlessly.
//
// The caller passes `preferredNudgeAction` — the nudge-on-Stop action
// that should fire if the agent ends its turn without responding. For
// plain-text messages this is "askAgentToSendChatMessage". For /task,
// it's "taskCheck" (the task check overrides a plain reply nudge).
// When a session already has an active long task, any new request
// promotes its action to "taskCheck" regardless of caller preference
// — the long task is the primary commitment.

function activateWaitingState(session, sessionId, ts, preferredNudgeAction) {
    const hasLongTask = typeof session?.longTaskId === "string" && session.longTaskId.length > 0
    const resolvedNudgeAction = hasLongTask ? "taskCheck" : preferredNudgeAction

    if (session?.status === "working") {
        // Mid-turn inbound. Don't bump agentRequest. Only refresh the
        // nudge action if the prior one was already cleared — otherwise
        // we'd clobber a still-pending taskCheck or an already-set
        // reply-nudge that hasn't fired yet.
        if (session.pendingNudgeAction === "none" || session.pendingNudgeAction == null) {
            return { patch: { pendingNudgeAction: resolvedNudgeAction }, effects: [] }
        }
        return { patch: {}, effects: [] }
    }

    const nextAgentRequest = (session?.agentRequest ?? 0) + 1
    const patch = {
        status: "working",
        agentRequest: nextAgentRequest,
        agentRequestStartedAt: ts,
        pendingNudgeAction: resolvedNudgeAction,
    }
    const effects = [
        {
            type: "set_timer",
            delayMs: STALL_CHECK_BOOTSTRAP_MS,
            event: {
                type: "stall_check",
                sessionId,
                forAgentRequest: nextAgentRequest,
            },
        },
    ]
    return { patch, effects }
}

// Bootstrap delay for the FIRST stall_check of a new waiting state.
// Fixed rather than config-fetched: the handler itself fresh-reads the
// runtime interval on reschedule, so this just determines the initial
// lag before the first check runs. Match the default configured check
// interval so behavior is predictable.
const STALL_CHECK_BOOTSTRAP_MS = 30_000

// ── Long task helpers ───────────────────────────────────────────────


/**
 * Given a message event from a command center topic, resolve the active
 * task for that topic. Looks up threadId → session, then finds the
 * in_progress task whose workerSessionId matches.
 */
function resolveTaskFromTopic(event, core) {
    const cc = core.chatState?.commandCenter ?? {}
    const threadId = event.threadId
    if (!threadId) { return null }

    // Find the session mapped to this thread
    const sessionId = cc.threadMap?.[String(threadId)]
    if (!sessionId) { return null }

    // Search all tasks for one whose workerSessionId matches
    const allTasks = core.specialData?.longTaskByChatId ?? {}
    for (const taskMap of Object.values(allTasks)) {
        if (!taskMap || typeof taskMap !== "object") { continue }
        for (const task of Object.values(taskMap)) {
            if (task?.workerSessionId === sessionId && task?.state === "in_progress") {
                return task.id
            }
        }
    }
    return null
}

// ── Long task handlers ──────────────────────────────────────────────

/**
 * Look up a task by id within a specific chat. Returns the task object
 * or null if not found. Tasks are stored at
 * core.specialData.longTaskByChatId[chatId][taskId].
 */
function findTask(core, chatId, taskId) {
    return core?.specialData?.longTaskByChatId?.[chatId]?.[taskId] ?? null
}

/**
 * The session this topic talks to — the CC topic's mapped session, or the
 * focused session in a DM. This is who /task hands work to, and who an
 * orphaned task is reassigned to on /task_resume.
 */
function resolveTopicSessionId(event, core) {
    if (event.threadId) {
        const mapped = core.chatState?.commandCenter?.threadMap?.[String(event.threadId)]
        if (mapped) { return mapped }
    }
    return core.chatState?.focusedSessionId ?? null
}

/** Format an age string from an ISO timestamp like "12m" / "3h" / "2d". */
function formatAge(when) {
    if (when == null) {
        return "unknown"
    }
    // Accept both ISO strings (task.createdAt) and numeric ts
    // (lastNudgeAt / criticLastCallAt, written as event.ts). Date's
    // constructor handles both shapes; Date.parse only takes strings.
    const then = typeof when === "number" ? when : Date.parse(when)
    if (Number.isNaN(then)) {
        return "unknown"
    }
    const ageMs = Date.now() - then
    const m = Math.floor(ageMs / 60000)
    if (m < 1) {
        return "just now"
    }
    if (m < 60) {
        return `${m}m ago`
    }
    const h = Math.floor(m / 60)
    if (h < 24) {
        return `${h}h ago`
    }
    const d = Math.floor(h / 24)
    return `${d}d ago`
}

// `taskCommandLinks` moved to lib/long-task-actions.js and imported at
// the top of the file so it can be shared with other long-task code
// (notably long-task-definition-submitted.js, which now owns the
// "Task started" user-facing message).

/**
 * /task <description> — start a new long task.
 *
 * Generates an id, drops a task object into specialData with state
 * "defining", and tells the focused worker session to draft a definition
 * of done via the submit_long_task_definition MCP tool.
 */
function handleTaskCreate(event, core, description) {
    const { chatId } = event
    if (!description) {
        const rt0 = event.replyTo ?? replyToFromEvent(event, "task-create")
        return reply(rt0, "Usage: \`/task <description>\`")
    }

    // In CC mode, use the topic's session. In DM, use focused.
    const rt = event.replyTo ?? replyToFromEvent(event, "task-create")
    const focusedId = resolveTopicSessionId(event, core)
    if (!focusedId) {
        return reply(rt, "No focused session. Use /new to create one first.")
    }

    // One-task-per-session invariant. The terminal branches
    // (handleTaskCancel, critic-verdict certified/escalated) are
    // responsible for clearing session.longTaskId on their way out —
    // so a live longTaskId here means an actual in-flight task we
    // must not clobber.
    //
    // Dangling-pointer defense: if longTaskId is set but the task
    // entry is MISSING from specialData (bug, persistence race,
    // manual edit), we treat the pointer as stale and fall through.
    // The new task's state patch will overwrite the pointer, which
    // is the correct recovery.
    const focusedSession = core.chatSessions?.[focusedId]
    const existingTaskId = focusedSession?.longTaskId
    if (existingTaskId) {
        const existing = core.specialData?.longTaskByChatId?.[chatId]?.[existingTaskId]
        if (existing) {
            dbg(
                "CHAT-USER",
                `refusing /task: session ${focusedId} already owns ${existingTaskId} (state=${existing.state})`,
            )
            const lines = [
                `Session ${focusedId} already has an active task ` +
                `${existingTaskId} (state: ${existing.state ?? "?"}).`,
                ``,
                `Edit or cancel it first:`,
                ``,
                taskCommandLinks(existingTaskId),
            ]
            return replyPlain(rt, lines.join("\n"))
        }
        dbg(
            "CHAT-USER",
            `stale longTaskId=${existingTaskId} on session ${focusedId}; overwriting with new task`,
        )
    }

    const taskId = generateUniqueTaskId(core)
    const title = description.split(/\s+/).slice(0, 6).join(" ")
    const createdAt = new Date().toISOString()

    const newTask = {
        id: taskId,
        title,
        originalPrompt: description,
        // Stored so the task can outlive its worker: orphan alerts route
        // back into the topic the task was started in, and a replaced
        // worker (/refresh, /new) can be found by looking up whoever is
        // bound to this thread now. Deriving it from workerSessionId only
        // works while that worker exists — i.e. never when it's needed.
        threadId: event.threadId ?? null,
        createdAt,
        state: "defining",
        workerSessionId: focusedId,
        definition: null,
        // Nudge-watchdog counters — incremented by claude-hook-stop.js
        // when the task-check branch fires a "write report.md if done"
        // nudge or decides the worker is still churning.
        consecutiveIdleStops: 0,
        totalNudges: 0,
        lastNudgeAt: null,
        // Critic subprocess observability — incremented by
        // claude-hook-stop.js every time a critic run is spawned.
        // (Retry-attempt state lives on the critic_verdict event chain,
        // not on the task — see critic-verdict.js:handleRetry.)
        criticCallCount: 0,
        criticLastCallAt: null,
    }

    // Resolve the on-disk task directory once so the prompt points the
    // worker at the EXACT location the critic subprocess will later read
    // from (paths.longTaskDir(taskId)). Interpolating the literal
    // $HOME/.cbg/long-tasks/... string here silently broke the long-task
    // feature because the real layout is $CBG_DIR/long-tasks/... where
    // CBG_DIR defaults to $HOME/.local/share/cbg.
    const taskDirAbs = paths.longTaskDir(taskId)

    const prompt = [
        `The user would like to start a long task (id: ${taskId}).`,
        ``,
        `User's request:`,
        description.split("\n").map((line) => `> ${line}`).join("\n"),
        ``,
        `First, write a context.md file to ${taskDirAbs}/context.md`,
        `describing the current state: PWD, relevant files, branch, anything a reviewer`,
        `without context would need.`,
        ``,
        `Then, confirm a sufficient definition of done can be created from the user's`,
        `request. Ask clarifying questions via the Telegram reply tool but don't`,
        `bike-shed — the definition should be concrete and falsifiable but doesn't`,
        `need to be exhaustive.`,
        ``,
        `When you use the \`reply\` tool, pass \`format: "markdown"\` for any text with`,
        `formatting — Telegram is now using legacy Markdown (\`*bold*\`, \`_italic_\`,`,
        "`` `inline code` ``, ``` ```code blocks``` ```, `[text](url)`). HTML tags do",
        `NOT render — \`<b>\` etc. show up literally.`,
        ``,
        `The definition of done controls what the critic will verify. If the critic`,
        `should run tests, say so. If it should NOT run tests (e.g. no test infra`,
        `yet), say so. If it should check specific files, review code, or verify`,
        `commands succeed — state it explicitly. The critic will do exactly what the`,
        `definition tells it to and nothing more.`,
        ``,
        `DO NOT include "delivered via Telegram" or any variant as a criterion.`,
        `CBG tracks message delivery out-of-band — it is not the worker's or`,
        `critic's job to prove Telegram delivery happened.`,
        ``,
        `When no clarifications are needed, submit the definition via the`,
        "`submit_long_task_definition` MCP tool with arguments:",
        `  { "taskId": "${taskId}", "definition": "<your markdown definition>" }`,
        ``,
        `After the server locks the definition, begin work:`,
        `- Write progress notes to ${taskDirAbs}/progress.md`,
        `- When done, write ${taskDirAbs}/report.md`,
        `  (a critic will review it independently — include PWD, branch, files`,
        `  changed, and concrete evidence)`,
        ``,
        `Whenever you ask the user a question, SET A TIMER FOR 30MIN (via the`,
        "`set_reminder` MCP tool). If the question is not answered within that",
        `time, take your best guess and keep going. Don't block the whole long`,
        `task just because the user got busy.`,
        ``,
        `<user_prompt>`,
        description,
        `</user_prompt>`,
    ].join("\n")

    dbg("CHAT-USER", `creating long task ${taskId} for session ${focusedId}`)

    // Activate the waiting state for this new long task. The session now
    // "owns" the task via longTaskId, and the Stop handler's taskCheck
    // branch will watch for report.md / nudge as turns come and go.
    // Overwrite activation's pendingNudgeAction to "taskCheck" — even
    // if the activation's default was askAgentToSendChatMessage, the
    // task takes priority.
    const session = core.chatSessions?.[focusedId]
    const activation = activateWaitingState(session, focusedId, event.ts, "taskCheck")
    const sessionPatch = {
        longTaskId: taskId,
        ...activation.patch,
        // activateWaitingState may have skipped the fields (session was
        // already working) — force pendingNudgeAction to taskCheck so
        // the Stop handler sees the task even if the session was mid-turn.
        pendingNudgeAction: "taskCheck",
    }

    return {
        stateChanges: {
            specialData: {
                longTaskByChatId: {
                    [chatId]: {
                        [taskId]: newTask,
                    },
                },
            },
            chatSessions: {
                [focusedId]: sessionPatch,
            },
        },
        effects: [
            // Pre-create the task directory so the worker can write
            // context.md / progress.md / report.md immediately, without
            // the first Write tool call having to mkdir its own parent.
            // Effects run in order, and this one fires before the
            // deliver_channel_event that tells the worker about the
            // task, so the directory is always in place when the
            // worker's first Write lands.
            {
                type: "mkdir",
                path: taskDirAbs,
            },
            {
                type: "deliver_channel_event",
                sessionId: focusedId,
                content: prompt,
                meta: {},
            },
            ...activation.effects,
            sendEffect(rt, `/task_cancel_${taskId}`, {}),
            // Start the check-in chain from birth, not from the moment
            // the definition is locked. A task used to have no watchdog
            // at all while `defining`, so a worker that died (or drifted
            // off) mid-draft left it frozen forever with nobody told.
            {
                type: "set_timer",
                delayMs: TASK_CHECKIN_MS,
                event: { type: "task_checkin", sessionId: focusedId, taskId },
            },
            {
                type: "cold_append",
                stream: "long-tasks",
                entry: {
                    event: "created",
                    taskId,
                    chatId,
                    sessionId: focusedId,
                    title,
                },
            },
        ],
    }
}

function handleTaskStatus(event, core, taskId) {
    const { chatId } = event
    const rt = event.replyTo ?? replyToFromEvent(event, "chat-user/task-status")
    const task = findTask(core, chatId, taskId)
    if (!task) {
        return reply(rt, `Task \`${esc(taskId)}\` not found.`)
    }

    const definitionStatus = task.definition ? "set" : "not yet submitted"

    // formatAge() takes an ISO string OR a numeric ts. lastNudgeAt and
    // criticLastCallAt are written as numeric ts by claude-hook-stop.js;
    // formatAge handles both via its Date(...) constructor call.
    const critStr = task.criticCallCount
        ? `${task.criticCallCount} (last ${formatAge(task.criticLastCallAt)})`
        : "none"
    const nudgeStr = task.totalNudges
        ? `${task.totalNudges} (last ${formatAge(task.lastNudgeAt)})`
        : "none"

    const lines = [
        `Task: ${taskId}`,
        `Title: ${task.title ?? "(untitled)"}`,
        `State: ${task.state ?? "unknown"}`,
        `Worker: ${task.workerSessionId ?? "?"}`,
        `Created: ${formatAge(task.createdAt)}`,
        `Definition: ${definitionStatus}`,
        `Critic calls: ${critStr}`,
        `Nudges: ${nudgeStr}`,
        ``,
        taskCommandLinks(taskId),
    ]
    return replyPlain(rt, lines.join("\n"))
}

function handleTaskView(event, core, taskId) {
    const { chatId } = event
    const rt = event.replyTo ?? replyToFromEvent(event, "chat-user/task-view")
    const task = findTask(core, chatId, taskId)
    if (!task) {
        return reply(rt, `Task \`${esc(taskId)}\` not found.`)
    }
    if (!task.definition) {
        return reply(rt, `Task \`${esc(taskId)}\` has no definition yet (still in \`defining\` state).`)
    }
    // Truncate to 3000 chars; the outbound chunker handles longer messages
    // automatically but the explicit cap keeps a single /task_view from
    // dumping a runaway definition into chat.
    const def = task.definition.slice(0, 3000)
    const truncated = task.definition.length > def.length ? "\n\n[truncated]" : ""
    const text = `*Definition of done — *\`${esc(taskId)}\`\n\`\`\`\n${def}${truncated}\n\`\`\``
    return reply(rt, text)
}

function handleTaskUpdate(event, core, taskId, body) {
    const { chatId } = event
    const rt = event.replyTo ?? replyToFromEvent(event, "chat-user/task-update")
    const task = findTask(core, chatId, taskId)
    if (!task) {
        return reply(rt, `Task \`${esc(taskId)}\` not found.`)
    }

    const newDefinition = (body ?? "").trim()
    if (!newDefinition) {
        // No body — show the current definition + the usage hint.
        if (!task.definition) {
            return replyPlain(rt, `Task ${taskId} has no definition yet. Reply with /task_update_${taskId} <new text> to set one.`)
        }
        const def = task.definition.slice(0, 3000)
        const truncated = task.definition.length > def.length ? "\n\n[truncated]" : ""
        const text =
            `Current definition — ${taskId}\n\n` +
            `${def}${truncated}\n\n` +
            `Reply with /task_update_${taskId} <new text> to replace.`
        return replyPlain(rt, text)
    }

    dbg("CHAT-USER", `updating definition for task ${taskId} (${newDefinition.length} chars)`)

    const workerSessionId = task.workerSessionId

    // If the task is stuck in `awaiting_clarification` (the critic said
    // the definition was unclear), a user-supplied update is the signal
    // to resume work. Flip it back to `in_progress` and reset the nudge
    // counter so the worker isn't immediately yelled at on its next Stop.
    // Any other state is left alone — editing a definition mid-flight
    // shouldn't change its lifecycle state.
    const stateUpdate = task.state === "awaiting_clarification"
        ? { state: "in_progress", consecutiveIdleStops: 0, pendingNudgeAction: "none" }
        : {}

    const resumedFromClarification = task.state === "awaiting_clarification"
    const replyText = resumedFromClarification
        ? `Definition updated for \`${esc(taskId)}\`. Resumed.`
        : `Definition updated for \`${esc(taskId)}\`.`

    const effects = [
        {
            type: "send_text_to_user",
            chatId,
            text: replyText,
            options: { parse_mode: "Markdown", ...(event.threadId != null ? { message_thread_id: Number(event.threadId) } : {}) },
        },
        {
            type: "cold_append",
            stream: "long-tasks",
            entry: {
                event: "definition_updated",
                taskId,
                chatId,
                sessionId: workerSessionId,
                definitionLength: newDefinition.length,
                resumedFromClarification,
            },
        },
        // Rewrite the on-disk backup so restart recovery picks up the new
        // definition rather than the old one.
        {
            type: "write_file",
            path: paths.longTaskDefinitionBackupFile(taskId),
            content: newDefinition,
        },
    ]

    if (workerSessionId) {
        effects.push({
            type: "deliver_channel_event",
            sessionId: workerSessionId,
            content:
                `[long task ${taskId} — definition updated]\n` +
                `The user has updated the definition of done. Review your progress and adjust.\n\n` +
                `New definition:\n${newDefinition}`,
            meta: {},
        })
    }

    return {
        stateChanges: {
            specialData: {
                longTaskByChatId: {
                    [chatId]: {
                        [taskId]: { definition: newDefinition, ...stateUpdate },
                    },
                },
            },
        },
        effects,
    }
}

function handleTaskCancel(event, core, taskId) {
    const { chatId } = event
    const rt = event.replyTo ?? replyToFromEvent(event, "chat-user/task-cancel")
    const result = buildCancelAction(core, chatId, taskId)
    if (!result.ok) {
        return replyPlain(rt, result.reason)
    }
    return result.action
}

/**
 * /task_resume_<id> — put a stalled task back to work.
 *
 * Two ways a task gets stuck, and this handles both:
 *   - it was cancelled, and the user wants it back
 *   - it is ORPHANED: still in_progress, but the session recorded as its
 *     worker is gone or has moved on to something else. This is the state
 *     session-unregister.js tells the user to run /task_resume from, so
 *     refusing it because "state is in_progress" was a dead end.
 *
 * The task lands on the recorded worker if that session is still around
 * and free, otherwise on this topic's current session (i.e. whatever
 * /refresh just spawned). The one-task-per-session invariant holds either
 * way. Reactivates the waiting state with pendingNudgeAction: "taskCheck",
 * re-arms the check-in watchdog, and notifies the worker.
 */
function handleTaskResume(event, core, taskId) {
    const { chatId } = event
    const rt = event.replyTo ?? replyToFromEvent(event, "chat-user/task-resume")
    const task = findTask(core, chatId, taskId)
    if (!task) {
        return reply(rt, `Task \`${esc(taskId)}\` not found.`)
    }

    const recordedId = task.workerSessionId
    const recordedSession = recordedId ? core.chatSessions?.[recordedId] : null
    const recordedIsFree = recordedSession != null
        && (!recordedSession.longTaskId || recordedSession.longTaskId === taskId)
    const orphaned = !recordedIsFree

    if (task.state !== "cancelled" && !orphaned) {
        return reply(rt,
            `Task \`${esc(taskId)}\` is already running in session ` +
            `\`${esc(recordedId)}\` (state: \`${esc(task.state ?? "?")}\`). Nothing to resume.`)
    }

    const workerSessionId = recordedIsFree ? recordedId : resolveTopicSessionId(event, core)
    if (!workerSessionId) {
        return reply(rt, `No session available to take task \`${esc(taskId)}\`. Use /refresh to spawn one, then try again.`)
    }
    const workerSession = core.chatSessions?.[workerSessionId]
    if (!workerSession) {
        return reply(rt, `Session \`${esc(workerSessionId)}\` is not connected. Use /refresh to spawn one, then try again.`)
    }
    if (workerSession.longTaskId && workerSession.longTaskId !== taskId) {
        return reply(rt,
            `Session \`${esc(workerSessionId)}\` is already running ` +
            `task \`${esc(workerSession.longTaskId)}\`. Cancel that one first.`)
    }

    // A cancelled task goes back to where it was. If the worker had
    // already submitted a definition before the cancel, that's
    // "in_progress"; otherwise "defining". An orphaned task never left
    // its state, so it keeps it.
    const restoredState = task.state === "cancelled"
        ? (task.stateBeforeCancel ?? (task.definition ? "in_progress" : "defining"))
        : task.state
    const reassigned = workerSessionId !== recordedId

    dbg("CHAT-USER", `resuming long task ${taskId} → state=${restoredState} worker=${workerSessionId}${reassigned ? ` (was ${recordedId})` : ""}`)

    const activation = activateWaitingState(workerSession, workerSessionId, event.ts, "taskCheck")
    const sessionPatch = {
        longTaskId: taskId,
        ...activation.patch,
    }

    return {
        stateChanges: {
            specialData: {
                longTaskByChatId: {
                    [chatId]: {
                        [taskId]: {
                            state: restoredState,
                            workerSessionId,
                            // Record (or refresh) the topic this task
                            // answers in, so the next time it loses a
                            // worker it can still be routed and re-homed.
                            ...(event.threadId != null ? { threadId: Number(event.threadId) } : {}),
                            // Clear the cancel and orphan markers so the
                            // task looks pristine again.
                            stateBeforeCancel: undefined,
                            cancelledAt: undefined,
                            orphanedSince: undefined,
                            orphanAlertedAt: undefined,
                            orphanAlertCount: undefined,
                            orphanCheckedAt: undefined,
                            resumedAt: new Date().toISOString(),
                        },
                    },
                },
            },
            chatSessions: {
                [workerSessionId]: sessionPatch,
            },
        },
        effects: [
            {
                type: "send_text_to_user",
                chatId,
                text: reassigned
                    ? `Task \`${esc(taskId)}\` resumed in session \`${esc(workerSessionId)}\`.`
                    : `Task \`${esc(taskId)}\` resumed.`,
                options: { parse_mode: "Markdown", ...(event.threadId != null ? { message_thread_id: Number(event.threadId) } : {}) },
            },
            {
                type: "cold_append",
                stream: "long-tasks",
                entry: {
                    event: "resumed",
                    taskId,
                    chatId,
                    sessionId: workerSessionId,
                    ...(reassigned ? { previousSessionId: recordedId } : {}),
                },
            },
            {
                type: "deliver_channel_event",
                sessionId: workerSessionId,
                content: reassigned
                    ? `[long task ${taskId} — reassigned to you]\n` +
                        `The previous worker session is gone. You own this task now. ` +
                        `Read ${paths.longTaskDir(taskId)}/ (context.md, progress.md, and the definition) to pick up where it left off, then continue.`
                    : `[long task ${taskId} — resumed]\n` +
                        `The user has resumed this task. Continue working on it.`,
                meta: {},
            },
            ...(restoredState === "in_progress"
                ? [{
                    type: "set_timer",
                    delayMs: TASK_CHECKIN_MS,
                    event: { type: "task_checkin", sessionId: workerSessionId, taskId },
                }]
                : []),
            ...activation.effects,
        ],
    }
}

// buildHotCommandState (the legacy `(ctx, bot, state)` bridge) was
// removed after commands/*.js were ported to the Action-returning
// contract. See dispatchHotCommand() at the top of this file.

// ── /schedule feature handlers ────────────────────────────────────────

function generateUniqueScheduleId(core) {
    const existing = new Set()
    const byChat = core.specialData?.scheduledTaskByChatId ?? {}
    for (const tasks of Object.values(byChat)) {
        for (const id of Object.keys(tasks ?? {})) { existing.add(id) }
    }
    let id
    do { id = `sch_${randomHex(3)}` } while (existing.has(id))
    return id
}

function handleScheduleCreate(event, core, description) {
    const { chatId } = event
    const rt = event.replyTo ?? replyToFromEvent(event, "schedule-create")
    if (!description) {
        return reply(rt, "Usage: \`/schedule <description>\`")
    }
    // In CC mode, use the topic's session. In DM, use focused.
    let focusedId = null
    if (event.threadId) {
        const cc = core.chatState?.commandCenter ?? {}
        focusedId = cc.threadMap?.[String(event.threadId)] ?? null
    }
    if (!focusedId) { focusedId = core.chatState?.focusedSessionId }
    if (!focusedId) {
        return reply(rt, "No focused session. Use /new to create one first.")
    }

    const scheduleTaskId = generateUniqueScheduleId(core)
    const title = description.split(/\s+/).slice(0, 6).join(" ")
    const createdAt = new Date().toISOString()
    const newTask = {
        id: scheduleTaskId,
        title,
        originalPrompt: description,
        // Stored so every run reports back into the topic /schedule was typed
        // in, rather than the group's General.
        threadId: event.threadId ?? null,
        createdAt,
        state: "defining",
        draftingSessionId: focusedId,
        definitionOfDone: null,
        rule: null,
        tracking: {
            totalRuns: 0,
            lastRunAt: null,
            lastRunStatus: null,
            lastRunSummary: null,
            nextFireAt: null,
            skipNext: false,
            runHistory: [],
        },
        currentRun: null,
    }
    const taskDirAbs = paths.scheduledTaskDir(scheduleTaskId)

    const prompt = [
        `The user would like to schedule a RECURRING task (id: ${scheduleTaskId}).`,
        ``,
        `User's request:`,
        `> ${description}`,
        ``,
        `YOUR JOB in this phase:`,
        ``,
        `1. Clarify the RECURRENCE RULE with the user. Produce an rrule.js`,
        `   JSON object with these fields:`,
        `     freq (required): YEARLY | MONTHLY | WEEKLY | DAILY | HOURLY | MINUTELY`,
        `     interval?, byhour?, byminute?, byday? (array of "MO","TU","WE","TH","FR","SA","SU"),`,
        `     bymonth?, bymonthday?, count?, until?, tzid? (IANA string)`,
        ``,
        `   Timezone handling rules — MUST follow these before submitting:`,
        `   - If config schedule_default_tz is set, silently use it and mention`,
        `     the choice in your confirmation.`,
        `   - If the rule has NO meaningful time-of-day (e.g. a monthly or`,
        `     yearly rule with no explicit hour), silently default tzid to`,
        `     the daemon's system timezone`,
        `     (Intl.DateTimeFormat().resolvedOptions().timeZone) and say so.`,
        `   - If the user's wording carries context ("in the morning", "before`,
        `     my meeting at 2pm", "after work"), infer a concrete time + tz and`,
        `     ECHO the inference explicitly in your confirmation.`,
        `   - Otherwise ASK EXPLICITLY: "Should this fire at <time> in your`,
        `     current timezone (<sys tz>) or fixed in a specific timezone?"`,
        `   - Sunrise / sunset and "follow me while traveling" are NOT supported`,
        `     in v1 — push back if the user asks for either.`,
        ``,
        `2. Write a DEFINITION OF DONE that is concrete and falsifiable. The`,
        `   DoD MUST name the exact file path the worker should write its`,
        `   output to each run. The worker's cwd will be the task directory:`,
        `     ${taskDirAbs}`,
        `   A typical output path is \`runs/<runIso>/report.md\` under that cwd.`,
        ``,
        `3. Call the MCP tool \`submit_scheduled_task_definition\` with:`,
        `     { "scheduleTaskId": "${scheduleTaskId}",`,
        `       "rule": { ... rrule JSON ... },`,
        `       "definitionOfDone": "... markdown ...",`,
        `       "title": "... optional short name ..." }`,
        ``,
        `DO NOT include "delivered via Telegram" as a DoD criterion — the CBG`,
        `daemon sends the final telegram message itself when the critic`,
        `certifies each run.`,
        ``,
        `<user_prompt>`,
        description,
        `</user_prompt>`,
    ].join("\n")

    dbg("CHAT-USER", `creating scheduled task ${scheduleTaskId} for session ${focusedId}`)

    return {
        stateChanges: {
            specialData: {
                scheduledTaskByChatId: {
                    [chatId]: { [scheduleTaskId]: newTask },
                },
            },
        },
        effects: [
            { type: "mkdir", path: taskDirAbs },
            {
                type: "deliver_channel_event",
                sessionId: focusedId,
                content: prompt,
                meta: {},
            },
            sendEffect(rt, `Drafting scheduled task \`${esc(scheduleTaskId)}\` — clarify with the agent, then it'll be locked.`, { parse_mode: "Markdown" }),
        ],
    }
}

function handleScheduleStatus(event, core, scheduleTaskId) {
    const found = findScheduledTask(core.specialData, scheduleTaskId)
    if (!found) {
        return reply(event.chatId, `Unknown scheduled task: \`${esc(scheduleTaskId)}\``, event.threadId)
    }
    const t = found.task
    const totalRuns = t.tracking?.totalRuns ?? 0
    const maxRuns = t.rule?.count
    const runsDisplay = maxRuns != null
        ? `${totalRuns} / ${maxRuns}`
        : String(totalRuns)
    const lines = [
        `Scheduled task ${scheduleTaskId}`,
        `State: ${t.state ?? "?"}`,
        `Next fire: ${t.tracking?.nextFireAt ?? "(none)"}`,
        `Last run: ${t.tracking?.lastRunAt ?? "(never)"} — ${t.tracking?.lastRunStatus ?? "(none)"}`,
        `Runs: ${runsDisplay}${maxRuns != null ? (maxRuns === 1 ? " (once)" : ` (${maxRuns}x)`) : " (recurring)"}`,
        `Skip next: ${t.tracking?.skipNext ?? false}`,
        ``,
        scheduleCommandLinks(scheduleTaskId),
    ]
    return replyPlain(replyToFromEvent(event, "schedule"), lines.join("\n"))
}

function handleScheduleView(event, core, scheduleTaskId) {
    const found = findScheduledTask(core.specialData, scheduleTaskId)
    if (!found) {
        return reply(event.chatId, `Unknown scheduled task: \`${esc(scheduleTaskId)}\``, event.threadId)
    }
    const t = found.task
    const history = (t.tracking?.runHistory ?? []).slice(-5).map((r) =>
        `- ${r.at ?? "?"}: ${r.status ?? "?"} ${(r.summary ?? "").slice(0, 100)}`,
    )
    const lines = [
        `Scheduled task ${scheduleTaskId}`,
        `Title: ${t.title ?? ""}`,
        ``,
        `Rule:`,
        JSON.stringify(t.rule ?? {}, null, 2),
        ``,
        `Definition of done:`,
        (t.definitionOfDone ?? "(none)").slice(0, 2000),
        ``,
        `Recent runs:`,
        ...(history.length > 0 ? history : ["(none)"]),
        ``,
        scheduleCommandLinks(scheduleTaskId),
    ]
    return replyPlain(replyToFromEvent(event, "schedule"), lines.join("\n"))
}

function handleSchedulePause(event, core, scheduleTaskId) {
    const found = findScheduledTask(core.specialData, scheduleTaskId)
    if (!found) {
        return reply(event.chatId, `Unknown scheduled task: \`${esc(scheduleTaskId)}\``, event.threadId)
    }
    const prev = found.task.tracking?.skipNext ?? false
    const next = !prev
    return {
        stateChanges: {
            specialData: {
                scheduledTaskByChatId: {
                    [found.chatId]: {
                        [scheduleTaskId]: {
                            tracking: { skipNext: next },
                        },
                    },
                },
            },
        },
        effects: [
            {
                type: "send_text_to_user",
                chatId: event.chatId,
                text: `Scheduled task ${scheduleTaskId}: skipNext=${next}`,
                options: { ...(event.threadId != null ? { message_thread_id: Number(event.threadId) } : {}) },
            },
        ],
    }
}

/**
 * /schedule_edit_<id> <args>
 *
 * Accepts either:
 *   - key=value pairs: interval=4 freq=DAILY byhour=9,17 tzid=America/New_York
 *   - natural shorthand: "every 4h", "every 30m", "every 2d", "every 1w"
 *   - no args: shows usage + current rule
 *
 * Merges changes into the existing rule, validates, rearms the timer.
 */
function handleScheduleEdit(event, core, scheduleTaskId, args) {
    const found = findScheduledTask(core.specialData, scheduleTaskId)
    if (!found) {
        return reply(event.chatId, `Unknown scheduled task: \`${esc(scheduleTaskId)}\``, event.threadId)
    }
    const task = found.task
    if (task.state === "cancelled" || task.state === "completed") {
        return reply(event.chatId, `Cannot edit — task is \`${esc(task.state)}\`.`, event.threadId)
    }
    const oldRule = task.rule ?? {}

    if (!args) {
        const lines = [
            `Edit scheduled task ${scheduleTaskId}`,
            ``,
            `Current rule:`,
            JSON.stringify(oldRule, null, 2),
            ``,
            `Usage:`,
            `/schedule_edit_${scheduleTaskId} every 4h`,
            `/schedule_edit_${scheduleTaskId} interval=6`,
            `/schedule_edit_${scheduleTaskId} freq=DAILY byhour=9`,
            ``,
            `Shorthand: every Nh/Nm/Nd/Nw`,
            `Key=value: freq, interval, byhour, byminute, byday, bymonth, bymonthday, tzid, count, until`,
        ]
        return replyPlain(replyToFromEvent(event, "schedule"), lines.join("\n"))
    }

    // Try natural shorthand: "every 4h", "every 30m", etc.
    const naturalMatch = /^every\s+(\d+)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|d|day|days|w|week|weeks|s|sec|secs|second|seconds)$/i.exec(args)
    const patch = {}
    if (naturalMatch) {
        const n = parseInt(naturalMatch[1], 10)
        const unit = naturalMatch[2].toLowerCase()
        if (unit.startsWith("h")) {
            patch.freq = "HOURLY"
            patch.interval = n
        } else if (unit.startsWith("m")) {
            patch.freq = "MINUTELY"
            patch.interval = n
        } else if (unit.startsWith("d")) {
            patch.freq = "DAILY"
            patch.interval = n
        } else if (unit.startsWith("w")) {
            patch.freq = "WEEKLY"
            patch.interval = n
        } else if (unit.startsWith("s")) {
            patch.freq = "SECONDLY"
            patch.interval = n
        }
    } else {
        // Parse key=value pairs
        const parts = args.split(/\s+/)
        for (const part of parts) {
            const eqIdx = part.indexOf("=")
            if (eqIdx < 1) {
                return reply(event.chatId, `Invalid argument: \`${esc(part)}\`. Use \`key=value\` format or \`every Nh\`.`, event.threadId)
            }
            const key = part.slice(0, eqIdx).toLowerCase()
            const val = part.slice(eqIdx + 1)
            if (key === "freq") {
                patch.freq = val.toUpperCase()
            } else if (key === "interval") {
                patch.interval = parseInt(val, 10)
            } else if (key === "tzid") {
                patch.tzid = val
            } else if (key === "count") {
                patch.count = parseInt(val, 10)
            } else if (key === "until") {
                patch.until = val
            } else if (key === "byhour") {
                patch.byhour = val.split(",").map(Number)
            } else if (key === "byminute") {
                patch.byminute = val.split(",").map(Number)
            } else if (key === "byday") {
                patch.byday = val.split(",")
            } else if (key === "bymonth") {
                patch.bymonth = val.split(",").map(Number)
            } else if (key === "bymonthday") {
                patch.bymonthday = val.split(",").map(Number)
            } else {
                return reply(event.chatId, `Unknown rule key: \`${esc(key)}\``, event.threadId)
            }
        }
    }

    if (Object.keys(patch).length === 0) {
        return reply(event.chatId, `No changes parsed from: \`${esc(args)}\``, event.threadId)
    }

    const newRule = { ...oldRule, ...patch }
    const check = validateRule(newRule)
    if (!check.ok) {
        return reply(event.chatId, `Invalid rule after edit: ${esc(check.error)}`, event.threadId)
    }

    dbg("CHAT-USER", `editing scheduled task ${scheduleTaskId} rule: ${JSON.stringify(patch)}`)
    return {
        stateChanges: {
            specialData: {
                scheduledTaskByChatId: {
                    [found.chatId]: {
                        [scheduleTaskId]: {
                            rule: newRule,
                        },
                    },
                },
            },
        },
        effects: [
            { type: "schedule_timer_set", chatId: found.chatId, scheduleTaskId, rule: newRule, from: new Date().toISOString() },
            {
                type: "write_file",
                path: paths.scheduledTaskDir(scheduleTaskId) + "/rule.json",
                content: JSON.stringify(newRule, null, 2),
            },
            {
                type: "cold_append",
                stream: "scheduled-tasks",
                entry: { scheduleTaskId, chatId: found.chatId, event: "rule_edited", oldRule, newRule },
            },
            {
                type: "send_text_to_user",
                chatId: event.chatId,
                text: `Updated rule for ${scheduleTaskId}:\n${JSON.stringify(newRule, null, 2)}\n\nTimer rearmed.`,
                options: { ...(event.threadId != null ? { message_thread_id: Number(event.threadId) } : {}) },
            },
        ],
    }
}
