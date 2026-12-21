#!/usr/bin/env -S deno run -A
/**
 * main-server.js — the event-loop shell for the CBG daemon.
 *
 * This is the long-lived process that owns:
 *   - The Grammy Telegram bot
 *   - The Unix-socket IPC listener (shims, hook scripts, CLI clients)
 *   - The event queue
 *   - The central state objects (chatState, chatSessions, specialData)
 *
 * Boot-time modules are plain static imports: main-server.js runs once
 * per daemon process and never hot-reloads, so versionedImport at the
 * top level was a no-op. Hot reload is still available to modules
 * loaded INSIDE callbacks (eventLoop, IPC read loop, bot.onMessage,
 * shutdown) — those still use versionedImport so a `cbgVersion` bump
 * cascades through the event-processor graph on the next event.
 */

import { fromFileUrl } from "./imports.js"
// lib/version.js self-initializes globalThis.cbgVersion on import.
import { versionedImport } from "./lib/version.js"

// main-server.js is the shell — it runs once per daemon process and
// NEVER hot-reloads itself. This is the one place where top-level
// versionedImport calls are no-ops (they can't run more than once),
// so every boot-time module is a plain static import. Modules loaded
// inside callbacks (eventLoop, onMessage, IPC read, shutdown) still
// use versionedImport — that's where hot reload actually takes effect.
import { paths } from "./lib/paths.js"
import { dbg } from "./lib/logging.js"
import {
    getBotToken,
    getConfig,
    getEventQueueMax,
    getHandlerWarnMs,
} from "./lib/config-manager.js"
// persistence.js must also be loaded via versionedImport for the same
// reason as hot-commands.js: the event loop's main-event-processor.js
// imports it versioned, so setCoreRef must target the same instance.
const { loadPersistedState, setCoreRef: setPersistenceCoreRef } = await versionedImport("./lib/effects/persistence.js", import.meta)
import { stripFieldsResetOnRestartFromAllSessions } from "./lib/pure/field-stripper.js"
// hot-commands.js is loaded via versionedImport (not static import)
// because the event loop's main-event-processor.js imports it via
// versionedImport too. Static import creates a DIFFERENT module instance
// (no ?v= suffix) from the versioned one, so loadCommands would populate
// the wrong registry — the event loop would see an empty Map.
const { loadCommands, getCommandDescriptions } = await versionedImport("./lib/hot-commands.js", import.meta)
import { startShimWatcher } from "./lib/effects/shim-watcher.js"
import { TelegramBot } from "./lib/bot/telegram-bot.js"
import { DiscordBot } from "./lib/bot/discord-bot.js"
import { acceptIpcConnections } from "./lib/ipc-listener.js"

// Ensure the state directory exists — it's the parent of ipc.sock / pid file
try {
    Deno.mkdirSync(paths.STATE_DIR, { recursive: true })
} catch (e) {
    dbg("MAIN", "mkdir paths.STATE_DIR:", e)
}

// Clear any stale `server.stopped` soft-stop marker. The invariant is:
// "if main-server.js is running, server.stopped must not exist." Normally
// the CLI commands (cbg start / restart / reinstall) clear it, but any
// crash-kill-restart path that bypasses the CLI — launchctl relaunching
// the service after a crash, a manual `deno run main-server.js`, etc. —
// would otherwise leave the marker in place and block shims from
// registering (they read server.stopped and politely wait forever).
// Removing it here makes the invariant self-healing: whoever boots the
// daemon can't leave the marker behind by accident.
try {
    Deno.removeSync(paths.STOPPED_FILE)
    dbg("MAIN", "cleared stale server.stopped marker on boot")
} catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) {
        dbg("MAIN", "remove STOPPED_FILE on boot:", e)
    }
}

// ── Central state ──────────────────────────────────────────────────────
// ONLY onEvent writes to these. Handlers return descriptions; onEvent
// applies them via mergeSessionData and the tooling layer.
//
// On boot we try to load chatState.json / chatSessions.json / specialData.json
// from disk (written by flushPersistenceNow on a previous shutdown). Any
// slice that can't be loaded defaults to the empty shape below. IPC
// connections (`_conn`) are NOT persisted; sessions show as "disconnected"
// until their shim re-registers.
const _defaultChatState = {
    focusedSessionId: null,
    pendingFocusId: null,
    pendingOtps: {},
    pendingPermissions: {},
    // Button questions awaiting a tap. Unlike pendingPermissions these carry
    // NO _conn — the answer is routed by address at answer time — so they are
    // kept across a restart rather than discarded on load.
    pendingQuestions: {},
    commandCenter: null,
    stats: { eventsProcessed: 0, queueDepth: 0 },
}
const _defaultSpecialData = {
    longTaskByChatId: {},
    telegramMessagesByChatId: {},
}

let chatState = { ..._defaultChatState }
let chatSessions = {}
let specialData = { ..._defaultSpecialData }

try {
    const loaded = loadPersistedState()
    if (loaded.chatState && typeof loaded.chatState === "object") {
        chatState = { ..._defaultChatState, ...loaded.chatState }
        // pendingPermissions and pendingOtps are intrinsically tied to the
        // IPC conn of the process that registered them. The persistence
        // layer strips `_conn` on write, so any entry loaded here has no
        // way to reply to its worker — a tap on an Allow/Deny button
        // would try to write to `undefined` and the tool call would hang
        // forever. Discard them on load; the worker/CLI can re-issue.
        chatState.pendingPermissions = {}
        chatState.pendingOtps = {}
    }
    if (loaded.chatSessions && typeof loaded.chatSessions === "object") {
        // Strip live-runtime fields from every persisted session. The
        // canonical list lives in lib/pure/field-stripper.js
        // so any new live-runtime field added to the session shape has
        // exactly one place to register itself. Currently drops:
        //   _conn, activeSpinner, status, agentRequest, agentRequestStartedAt,
        //   pendingNudgeAction, screenBufferRecord.
        // Persistent fields (id, pid, cwd, title, gitBranch, dtachSocket,
        // longTaskId, lastInbound/lastOutboundAt/lastStopAt/lastActive)
        // survive — the reconnecting shim and any still-live long task
        // continue from where they left off.
        chatSessions = stripFieldsResetOnRestartFromAllSessions(loaded.chatSessions)

        // Liveness probe. A session that made it into chatSessions.json
        // belonged to a shim that was alive at last persist. On reload,
        // the shim is either (a) still running with its dtach socket
        // intact and will reconnect, (b) still running but with a dead
        // socket file (shim crashed / dtach force-killed), or (c) fully
        // gone. Drop (b) and (c) here so /list doesn't accumulate
        // zombies forever. The reconnect loop in mcp-shim.js handles
        // (a) — it'll re-register and show up again.
        for (const [sid, sess] of Object.entries(chatSessions)) {
            if (!sess) { continue }
            const sock = sess.dtachSocket
            if (typeof sock !== "string" || sock.length === 0) {
                dbg("MAIN", `liveness probe: ${sid} has no dtachSocket — dropping zombie`)
                delete chatSessions[sid]
                continue
            }
            try {
                Deno.statSync(sock)
            } catch (e) {
                if (e instanceof Deno.errors.NotFound) {
                    dbg("MAIN", `liveness probe: ${sid} dtach socket missing (${sock}) — dropping zombie`)
                    delete chatSessions[sid]
                    continue
                }
                dbg("MAIN", `liveness probe: ${sid} stat ${sock} failed:`, e)
            }
        }
    }
    if (loaded.specialData && typeof loaded.specialData === "object") {
        specialData = { ..._defaultSpecialData, ...loaded.specialData }
    }
    dbg("MAIN", `loaded persisted state: ${Object.keys(chatSessions).length} sessions, ${Object.keys(specialData.longTaskByChatId ?? {}).length} chats with tasks`)
} catch (e) {
    dbg("MAIN", "persistence load failed, using defaults:", e)
}

// ── Event queue ────────────────────────────────────────────────────────
// MAX_QUEUE and the slow-handler warning threshold are fresh-read from
// config-manager at every point of use, so editing config.json hot-reloads
// the value without bouncing the daemon.

const eventQueue = []
let wakeup = null

function wake() {
    if (wakeup) {
        const w = wakeup
        wakeup = null
        w()
    }
}

const TIMER_FIRE_EVENT_TYPES = new Set(["interval_hook_fire", "scheduled_task_fire"])

function enqueueEvent(event) {
    if (!event || typeof event.type !== "string") {
        dbg("QUEUE", "refusing to enqueue malformed event:", event)
        return
    }
    const maxQueue = getEventQueueMax()
    if (eventQueue.length >= maxQueue) {
        const before = eventQueue.length
        for (let i = eventQueue.length - 1; i >= 0; i--) {
            const t = eventQueue[i].type
            if (t === "claude_hook_pre_tool_use" || t === "claude_hook_post_tool_use") {
                eventQueue.splice(i, 1)
            }
        }
        const purged = before - eventQueue.length
        dbg("QUEUE", `ALERT: queue at cap (${before}/${maxQueue}), purged ${purged} tool-call events, depth=${eventQueue.length}`)
        // a dropped timer fire is never rearmed, so the hook or task would silently stop for good
        if (eventQueue.length >= maxQueue && !TIMER_FIRE_EVENT_TYPES.has(event.type)) {
            dbg("QUEUE", `ALERT: queue still full after purge, dropping event type=${event.type}`)
            return
        }
        if (eventQueue.length >= maxQueue) {
            dbg("QUEUE", `ALERT: queue still full after purge, keeping timer event type=${event.type} past the cap`)
        }
    }
    event.ts = event.ts ?? Date.now()
    eventQueue.push(event)
    wake()
}

/**
 * Insert an event at the FRONT of the queue. Used by timers that want
 * their fired event to jump past other queued events ("high priority").
 */
function enqueueEventFront(event) {
    if (!event || typeof event.type !== "string") {
        dbg("QUEUE", "refusing to front-enqueue malformed event:", event)
        return
    }
    event.ts = event.ts ?? Date.now()
    eventQueue.unshift(event)
    wake()
}

// ── Core kernel ────────────────────────────────────────────────────────
// Handed to onEvent and to handlers. Getters/setters for mutable state
// so applyAction can re-assign when mergeSessionData returns a new object.
const core = {
    get chatState() { return chatState },
    set chatState(v) { chatState = v },
    get chatSessions() { return chatSessions },
    set chatSessions(v) { chatSessions = v },
    get specialData() { return specialData },
    set specialData(v) { specialData = v },
    bot: null,          // set after bot is created
    ipcListener: null,  // set after listener is created
    ipcConns: new Map(),
    inboxWaiters: new Map(),  // address -> { conn, askedAt } for event-driven cbg ask --sync
    enqueueEvent,
    enqueueEventFront,
    get version() { return globalThis.cbgVersion },
}

// ── Wire persistence tooling to the core ──────────────────────────────
setPersistenceCoreRef(core)

// ── Load hot-reloadable Telegram commands ─────────────────────────────
// Walks <repo>/commands/*.js + ~/.claude/telegram/custom_commands/*.js
// and populates the in-memory command registry. `/reload` + `new_command`
// re-invoke this.
const COMMANDS_DIR = (() => {
    const here = fromFileUrl(new URL(".", import.meta.url))
    return here.replace(/\/+$/, "") + "/commands"
})()
// Expose so the reload_hot_commands effect can find the dir.
core.commandsDir = COMMANDS_DIR
try {
    const { loaded, errors } = await loadCommands(COMMANDS_DIR)
    dbg("MAIN", `hot commands: ${loaded} loaded, ${errors.length} errors`)
    if (errors.length > 0) {
        for (const err of errors) {
            dbg("MAIN", "hot-command load error:", err)
        }
    }
} catch (e) {
    dbg("MAIN", "hot-command load failed:", e)
}

// ── Event loop ─────────────────────────────────────────────────────────
async function eventLoop() {
    while (true) {
        while (eventQueue.length === 0) {
            await new Promise(r => { wakeup = r })
        }
        const event = eventQueue.shift()
        chatState = { ...chatState, stats: { ...chatState.stats, queueDepth: eventQueue.length } }

        // Re-import onEvent every iteration so a version bump cascades
        // through the whole module graph on the NEXT event. This is the
        // core of hot reload.
        let onEvent
        try {
            const mod = await versionedImport("./lib/main-event-processor.js", import.meta)
            onEvent = mod.onEvent
        } catch (e) {
            dbg("MAIN", "failed to load main-event-processor:", e)
            continue
        }

        if (typeof onEvent !== "function") {
            dbg("MAIN", "main-event-processor.js has no onEvent export")
            continue
        }

        const start = Date.now()
        const warnMs = getHandlerWarnMs()
        const warnTimer = setTimeout(() => {
            dbg("MAIN", `WARN: handler for ${event.type} taking >${warnMs}ms`)
        }, warnMs)

        try {
            await onEvent(event, core)
        } catch (e) {
            dbg("MAIN", `onEvent threw for ${event.type}:`, e)
        } finally {
            clearTimeout(warnTimer)
            const elapsed = Date.now() - start
            if (elapsed > warnMs) {
                dbg("MAIN", `SLOW: ${event.type} took ${elapsed}ms`)
            }
        }
    }
}

// ── IPC listener ───────────────────────────────────────────────────────
// Unix socket. Shim connections (long-lived) + hook scripts (one-shot) +
// CLI clients (one-shot) all arrive here. We read newline-delimited JSON
// and dynamically import the translator to produce events.
let ipcStopping = false
function openIpcListener() {
    try { Deno.removeSync(paths.IPC_SOCK) } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) { dbg("IPC", "remove stale socket:", e) }
    }
    core.ipcListener = Deno.listen({ transport: "unix", path: paths.IPC_SOCK })
    dbg("MAIN", "IPC listening on", paths.IPC_SOCK)
    return core.ipcListener
}

acceptIpcConnections({
    listener: openIpcListener(),
    reopen: openIpcListener,
    onConnection: spawnIpcReadLoop,
    isStopping: () => ipcStopping,
}).catch(e => dbg("IPC", "accept loop failed:", e))

function spawnIpcReadLoop(conn) {
    ;(async () => {
        const buf = new Uint8Array(8192)
        // Stateful: reuse across chunks so a multi-byte UTF-8 glyph
        // split across a read boundary reassembles correctly.
        const decoder = new TextDecoder("utf-8")
        let pending = ""
        while (true) {
            let n
            try {
                n = await conn.read(buf)
            } catch (e) {
                dbg("IPC", "read error:", e)
                break
            }
            if (n == null) { break }
            const chunk = decoder.decode(buf.subarray(0, n), { stream: true })
            const { parseIpcMessages } = await versionedImport("./lib/ipc.js", import.meta)
            const { messages, remaining } = parseIpcMessages(pending, chunk)
            pending = remaining
            for (const msg of messages) {
                await enqueueIpcMessage(msg, conn)
            }
        }
        try { conn.close() } catch (e) { dbg("IPC", "close failed:", e) }
        enqueueEvent({ type: "ipc_connection_closed", _conn: conn })
    })()
}

async function enqueueIpcMessage(msg, conn) {
    try {
        const { translateIpcMessage } = await versionedImport("./lib/pure/ipc-inbound.js", import.meta)
        const events = translateIpcMessage(msg, conn, core) ?? []
        for (const ev of events) { enqueueEvent(ev) }
    } catch (e) {
        dbg("IPC", "translator failed:", e)
    }
}

// ── Live shim file watcher ────────────────────────────────────────────
// Deno.watchFs() on the parent dir of $PATH/claude — when Claude Code
// auto-updates and clobbers our shim, we reinstall within ~200 ms.
// The safety-net poller in lib/shim-health.js (throttled to 5 min) is
// the fallback if the watcher crashes or the platform misbehaves. See
// lib/effects/shim-watcher.js.
dbg("MAIN", `shim watcher: ${startShimWatcher(core).enabled ? "started" : "disabled"}`)

// ── Chat bot ───────────────────────────────────────────────────────────
// Everything goes through the abstract Bot / TelegramBot split in
// lib/bot/. Effects and event handlers call `core.bot.sendText(...)`,
// `core.bot.editText(...)`, etc. — the platform-specific calls are
// contained inside each adapter (TelegramBot / DiscordBot / ...).
//
// The adapter is picked by `config.bot_platform` (default "telegram").
const platform = getConfig().bot_platform ?? "telegram"
const bot = await startChatBot(platform)
if (bot) {
    core.bot = bot
    // Publish the current slash-command menu to the platform.
    // Replacement-style: whatever's in the registry right now IS the
    // menu after this call, so stale commands from older versions
    // (including anything a previous BotFather session added by hand)
    // get cleaned up on every boot.
    try {
        const entries = [...getCommandDescriptions().entries()].map(
            ([command, description]) => ({ command, description }),
        )
        if (entries.length > 0) {
            const ok = await bot.setCommands(entries)
            dbg("MAIN", `published ${entries.length} slash commands to ${platform} (ok=${ok})`)
        }
    } catch (e) {
        dbg("MAIN", "setCommands failed:", e)
    }
}

async function startChatBot(platform) {
    // IMPORTANT: both TelegramBot.start() and DiscordBot.start() resolve
    // when their respective "ready" signal fires (Grammy's `onStart`, the
    // Discord gateway's READY dispatch) — not when the underlying poll/
    // websocket eventually closes. So we can `await` them inline: by the
    // time this function returns the bot, it's guaranteed connected and
    // ready to receive `sendText` calls. If we fire-and-forgot `start()`
    // instead, an inbound IPC event arriving during the connect window
    // would hit `core.bot.sendText()` before the adapter was ready and
    // trip the `_assertStarted` guard.
    if (platform === "discord") {
        const token = getConfig().discord_bot_token
        if (!token) {
            dbg("MAIN", "bot_platform=discord but discord_bot_token is unset — IPC-only mode")
            return null
        }
        const bot = new DiscordBot({ token })
        bot.onMessage(async (ctx) => {
            try {
                const { translateTelegramMessage } = await versionedImport("./lib/pure/telegram-translator.js", import.meta)
                const events = translateTelegramMessage(ctx) ?? []
                for (const ev of events) { enqueueEvent(ev) }
            } catch (e) {
                dbg("DISCORD", "translator failed:", e)
            }
        })
        try {
            await bot.start()
            dbg("MAIN", "Discord bot started")
        } catch (e) {
            dbg("MAIN", "Discord bot failed:", e)
            return null
        }
        return bot
    }

    // Default: Telegram.
    const token = getBotToken()
    if (!token) {
        dbg("MAIN", "no bot token — starting in IPC-only mode")
        return null
    }
    const bot = new TelegramBot({ token })
    // Plain text waits briefly for a back-to-back message and goes on as one prompt (lib/pure/message-bundling.js).
    const heldByConversation = new Map()
    const releaseHeld = (key, mergeBundledMessages) => {
        const held = heldByConversation.get(key)
        if (!held) { return }
        heldByConversation.delete(key)
        clearTimeout(held.timer)
        enqueueEvent(mergeBundledMessages(held.events))
    }
    bot.onMessage(async (ctx) => {
        try {
            const { translateTelegramMessage } = await versionedImport("./lib/pure/telegram-translator.js", import.meta)
            const { BUNDLE_WAIT_MS, conversationKey, isBundleable, mergeBundledMessages } = await versionedImport("./lib/pure/message-bundling.js", import.meta)
            const events = translateTelegramMessage(ctx) ?? []
            for (const ev of events) {
                if (ev.type !== "chat_user_message") {
                    enqueueEvent(ev)
                    continue
                }
                const key = conversationKey(ev)
                if (!isBundleable(ev)) {
                    releaseHeld(key, mergeBundledMessages)
                    enqueueEvent(ev)
                    continue
                }
                const held = heldByConversation.get(key) ?? { events: [], timer: null }
                clearTimeout(held.timer)
                held.events.push(ev)
                held.timer = setTimeout(() => releaseHeld(key, mergeBundledMessages), BUNDLE_WAIT_MS)
                heldByConversation.set(key, held)
            }
        } catch (e) {
            dbg("TG", "translator failed:", e)
        }
    })
    try {
        await bot.start()
        dbg("MAIN", "Grammy bot started")
    } catch (e) {
        dbg("MAIN", "Grammy bot failed:", e)
        return null
    }
    return bot
}

// ── Shutdown ───────────────────────────────────────────────────────────
async function shutdown() {
    ipcStopping = true
    dbg("MAIN", "shutdown requested")
    try {
        const { flushPersistenceNow } = await versionedImport("./lib/effects/persistence.js", import.meta)
        flushPersistenceNow?.()
    } catch (e) {
        dbg("MAIN", "flush on shutdown failed:", e)
    }
    try { core.ipcListener?.close() } catch (e) { dbg("MAIN", "listener close:", e) }
    try { Deno.removeSync(paths.IPC_SOCK) } catch (e) { dbg("MAIN", "socket rm:", e) }
    try { Deno.removeSync(paths.PID_FILE) } catch (e) { dbg("MAIN", "pid rm:", e) }
    Deno.exit(0)
}
Deno.addSignalListener("SIGTERM", shutdown)
Deno.addSignalListener("SIGINT", shutdown)

// ── PID file for lifecycle management ──────────────────────────────────
Deno.writeTextFileSync(paths.PID_FILE, String(Deno.pid))

// ── Stall-detector bootstrap ───────────────────────────────────────────
// Kick off the periodic screen-snapshot tick. The handler itself
// re-schedules another tick every iteration, so this is the ONE event
// the shell needs to seed. See lib/event-handlers/screen-snapshot.js
// and lib/event-handlers/stall-check.js for the detector pair.
enqueueEvent({ type: "screen_snapshot_tick" })

// ── Bot health watchdog ──────────────────────────────────────────────
// Seed the periodic Grammy polling health check. The handler
// re-schedules itself every 60s. Detects silent polling death and
// auto-restarts the bot. See lib/event-handlers/bot-health-check.js.
enqueueEvent({ type: "bot_health_check" })

// ── Scheduled-task stuck-run watchdog ──────────────────────────────
// Seed the periodic scan for scheduled-task runs stuck in `running`
// state. The handler self-reschedules every 5 min. Reaps any run that
// has been in `running` longer than the per-task threshold (default
// 6h), synthesizes a run_complete (errored) so state resets to
// `scheduled` and the timer rearms.
// See lib/event-handlers/scheduled-task-stuck-watchdog.js.
enqueueEvent({ type: "scheduled_task_stuck_watchdog" })

// ── Stale session / task reaper ────────────────────────────────────
// Hourly: drops long-dead sessions and old cancelled/escalated tasks, and
// deletes their leftover files. See lib/event-handlers/stale-state-reaper.js.
enqueueEvent({ type: "stale_state_reaper", startup: true })

// ── Disk guard ──────────────────────────────────────────────────────
// Self-reschedules every disk_guard_interval_ms. See lib/event-handlers/disk-guard-check.js.
enqueueEvent({ type: "disk_guard_tick" })

// ── Scheduled-task rehydration ─────────────────────────────────────────
// For each non-terminal scheduled task in specialData, enqueue a
// scheduled_task_rehydrate event so the schedule_timer_set effect
// fires again and repopulates lib/scheduler/timer-registry.js's
// in-memory map. Orphaned runs (currentRun set from a daemon crash
// mid-run) get a synthetic scheduled_task_run_complete with status
// "errored" so they clean up properly.
try {
    const byChat = specialData?.scheduledTaskByChatId ?? {}
    let rehydratedCount = 0
    let orphanCount = 0
    for (const [chatId, tasks] of Object.entries(byChat)) {
        for (const [scheduleTaskId, task] of Object.entries(tasks ?? {})) {
            if (!task || typeof task !== "object") { continue }
            if (task.state === "cancelled" || task.state === "completed" || task.state === "errored") {
                continue
            }
            if (task.currentRun) {
                enqueueEvent({
                    type: "scheduled_task_run_complete",
                    chatId,
                    scheduleTaskId,
                    runIso: task.currentRun.runIso,
                    status: "errored",
                    summary: "daemon restarted mid-run; orphaned run cleaned up",
                })
                orphanCount++
            }
            enqueueEvent({
                type: "scheduled_task_rehydrate",
                chatId,
                scheduleTaskId,
                rule: task.rule,
            })
            rehydratedCount++
        }
    }
    dbg("MAIN", `scheduled-task rehydrate: ${rehydratedCount} timers queued, ${orphanCount} orphans cleaned`)
} catch (e) {
    dbg("MAIN", "scheduled-task rehydrate failed:", e)
}

// ── Interval-hook stuck-run watchdog ──────────────────────────────────
// Seed the periodic scan for hook runs whose currentRun lingered past a
// threshold (self-reschedules every 5 min).
// See lib/event-handlers/interval-hook-stuck-watchdog.js.
enqueueEvent({ type: "interval_hook_stuck_watchdog" })

// ── Interval-hook rehydration ─────────────────────────────────────────
// For each active interval hook, re-arm its timer after a restart. Any
// orphaned currentRun (daemon crashed mid-run) gets a synthetic
// interval_hook_run_complete (error) so currentRun clears and the timer
// rearms cleanly.
try {
    const byChat = specialData?.intervalHookByChatId ?? {}
    let hookRehydrated = 0
    let hookOrphans = 0
    for (const [chatId, hooks] of Object.entries(byChat)) {
        for (const [hookId, hook] of Object.entries(hooks ?? {})) {
            if (!hook || typeof hook !== "object") { continue }
            if (!hook.active) { continue }
            if (hook.currentRun) {
                enqueueEvent({
                    type: "interval_hook_run_complete",
                    chatId,
                    hookId,
                    runIso: hook.currentRun.runIso,
                    status: "error",
                    error: "daemon restarted mid-run; orphaned run cleaned up",
                })
                hookOrphans++
            }
            enqueueEvent({
                type: "interval_hook_rehydrate",
                chatId,
                hookId,
                rule: hook.rule,
            })
            hookRehydrated++
        }
    }
    dbg("MAIN", `interval-hook rehydrate: ${hookRehydrated} timers queued, ${hookOrphans} orphans cleaned`)
} catch (e) {
    dbg("MAIN", "interval-hook rehydrate failed:", e)
}

// ── Long-task nudge rehydration ───────────────────────────────────────
// The 30-minute task_checkin is the restart-independent backup nudge for
// live long tasks, but it rides on an in-memory set_timer that a
// daemon restart wipes. Without this, the check-in chain dies on restart
// and the worker silently stops being nudged (a task once stalled ~5h
// unseen this way). Re-arm the check-in timer for every live task —
// `defining` as well as `in_progress`, since a task frozen mid-draft is
// just as lost and used to have no watchdog at all. task_checkin
// re-validates the session at fire time and self-reschedules.
try {
    const byChat = specialData?.longTaskByChatId ?? {}
    let taskRehydrated = 0
    for (const [chatId, tasks] of Object.entries(byChat)) {
        for (const [taskId, task] of Object.entries(tasks ?? {})) {
            if (!task || typeof task !== "object") { continue }
            if (task.state !== "in_progress" && task.state !== "defining") { continue }
            if (!task.workerSessionId) {
                dbg("MAIN", `long-task rehydrate: ${taskId} ${task.state} but no workerSessionId — skipping`)
                continue
            }
            enqueueEvent({
                type: "long_task_rehydrate",
                chatId,
                taskId,
                workerSessionId: task.workerSessionId,
            })
            taskRehydrated++
        }
    }
    dbg("MAIN", `long-task rehydrate: ${taskRehydrated} check-in timers queued`)
} catch (e) {
    dbg("MAIN", "long-task rehydrate failed:", e)
}

// ── Agent reminder / repeat rehydration ───────────────────────────────
// set_reminder and set_repeat arm bare in-memory setTimeouts, so a restart
// used to eat every pending one silently — no error, no notification. Each
// live timer now also has a record in specialData.agentTimers; re-arm one
// timer per record. agent-timer-rehydrate.js honors a fire time still in the
// future, replays one we slept through shortly, and drops stale records.
try {
    const timers = specialData?.agentTimers ?? {}
    let timerRehydrated = 0
    for (const [timerId, record] of Object.entries(timers)) {
        if (!record || typeof record !== "object") { continue }
        enqueueEvent({ type: "agent_timer_rehydrate", timerId })
        timerRehydrated++
    }
    dbg("MAIN", `agent-timer rehydrate: ${timerRehydrated} reminders/repeats queued`)
} catch (e) {
    dbg("MAIN", "agent-timer rehydrate failed:", e)
}

// ── Button-question expiry rehydration ────────────────────────────────
// A pending question survives a restart by itself: the registry lives in
// chatState and the callback handler reads state, so its buttons still work.
// Only its expiry timer was in memory — without this, an unanswered question
// would linger forever and whoever asked would never learn no answer came.
try {
    const questions = chatState?.pendingQuestions ?? {}
    let questionsRehydrated = 0
    for (const [questionId, record] of Object.entries(questions)) {
        if (!record || typeof record !== "object") { continue }
        enqueueEvent({ type: "user_question_rehydrate", questionId })
        questionsRehydrated++
    }
    dbg("MAIN", `user-question rehydrate: ${questionsRehydrated} expiry timers queued`)
} catch (e) {
    dbg("MAIN", "user-question rehydrate failed:", e)
}

// ── Go ─────────────────────────────────────────────────────────────────
dbg("MAIN", `main-server ready (cbgVersion=${globalThis.cbgVersion}, pid=${Deno.pid})`)
await eventLoop()
