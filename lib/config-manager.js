// ---------------------------------------------------------------------------
// lib/config-manager.js — the single source of truth for runtime tunables.
//
// Config file: paths.CONFIG_FILE (JSON). Always read fresh from disk on
// every access, so editing the file hot-reloads the value on the next
// getter call. When the file can't be parsed, we write the in-RAM snapshot
// back to heal the corruption and continue serving the last known good.
//
// Callers should use the typed accessors below (getEventQueueMax,
// getHandlerWarnMs, getToolCallTimeoutMs, getPersistenceDebounceMs,
// getBotToken, getPermissionArgs) so the list of keys stays discoverable.
//
// There is NO caching on reads — every call hits the disk. JSON.parse on
// a small file is sub-millisecond, and the fresh-read semantics are
// load-bearing: they're how hot-reload works for tunables without having
// to bump cbgVersion.
// ---------------------------------------------------------------------------

import { versionedImport } from "./version.js"
import { parseYaml } from "../imports.js"

const { dbg } = await versionedImport("./logging.js", import.meta)
const { paths } = await versionedImport("./paths.js", import.meta)

// ── Defaults / in-RAM snapshot ─────────────────────────────────────────
// Seeded from DEFAULTS at module load. Updated on every successful
// read (so the in-RAM copy always reflects the last known good value).
// Used as the auto-heal target when the file can't be parsed.

const DEFAULTS = Object.freeze({
    // Event loop back-pressure + slow-handler warning.
    event_queue_max: 128,
    handler_warn_ms: 20_000,

    // Shim → server tool call timeout.
    tool_call_timeout_ms: 60_000,

    // Debounced persistence writer (specialData/chatState/chatSessions).
    persistence_debounce_ms: 500,

    // Cold-storage archival of per-chat Telegram hook traffic
    // (Pre/PostToolUse + Stop). Off by default — hooks.jsonl grows fast
    // and the spinner rolling buffer is the primary UX surface for this
    // data. Flip to true for diagnostics or audit-trail use cases.
    hooks_archive: false,

    // ── Stall detection / nudge watchdog ──────────────────────────────
    // Screen-buffer-based liveness check. A session is "stalled" when its
    // dtach log tail hasn't changed for `stall_detected_ms` — measured
    // against a ring buffer of `tail -c screen_snapshot_tail_bytes`
    // snapshots taken every `screen_snapshot_interval_ms`. When a stall
    // is detected, a synthetic `claude_hook_stop` event is enqueued so
    // the same Stop-handler dispatch path runs as for a real hook fire.
    stall_detected_ms: 60_000,                  // 1 min
    // An idle topic session past this is "stale": its prompt cache has expired,
    // so the next message re-pays its whole context. 0 turns both features off.
    stale_chat_after_ms: 60 * 60_000,           // the 1 h prompt-cache TTL
    // Reminders, interval hooks and tell_session refresh a stale session first.
    stale_chat_auto_refresh: true,
    // Type a channel message that lands mid-turn into a claude session's terminal instead
    // of sending an MCP notification, which Claude Code marks "untrusted" then.
    channel_events_as_typed_input: true,
    // Under this many GB free on disk_guard_path, every connected session is warned
    // every disk_guard_interval_ms until space is back. 0 turns the guard off.
    disk_guard_min_free_gb: 50,
    disk_guard_interval_ms: 30_000,
    disk_guard_path: Deno.build.os === "darwin" ? "/System/Volumes/Data" : "/",
    // A spawned session that hasn't registered (its Telegram shim connected)
    // after this long is killed and its topic respawned once.
    session_connect_timeout_ms: 3 * 60_000,
    stall_check_interval_ms: 30_000,            // 30 s between checks
    screen_snapshot_interval_ms: 20_000,        // 20 s between snapshots
    screen_snapshot_tail_bytes: 300,            // bytes hashed per snapshot

    // ── Slow-tool watchdog ────────────────────────────────────────────
    // A tool call still running after this long is moved to the
    // background (backend.runInBackground — Ctrl+B for Claude Code) so
    // the session stays responsive instead of sitting inside one system
    // call for minutes. On by default; `/auto_background off` disables it
    // per topic, `/auto_background 30` overrides the threshold per topic.
    slow_tool_background_ms: 10_000,

    // ── Long-run warning ──────────────────────────────────────────────
    // A Bash tool command still running after this long gets one
    // "[automated reminder]" in its session about iteration time and
    // working in parallel (lib/pure/long-runs.js). A session hears at most
    // one per cooldown. 0 turns it off.
    long_run_warn_after_ms: 5 * 60_000,
    long_run_warn_cooldown_ms: 15 * 60_000,

    // ── Voice transcription ───────────────────────────────────────────
    // Inbound voice/audio/video-note files are run through this command
    // (`<cmd> <file>`, faster-whisper JSON/JSONL on stdout) and the text is
    // handed to the agent alongside the file. Missing command, failure, or
    // timeout ⇒ the agent just gets the file. null/"" disables it.
    voice_transcribe_command: "transcribe",
    voice_transcribe_timeout_ms: 180_000,

    // Onboarding-managed.
    telegram_bot_token: null,
    permission_mode: null,

    // Chat adapter selection. "telegram" is the default / fully-featured
    // adapter; "discord" is a minimal hand-rolled adapter useful mostly
    // for validating the Bot abstraction (see lib/bot/discord-bot.js).
    bot_platform: "telegram",
    discord_bot_token: null,

    // Long-task critic model selection. The critic is the claude -p
    // subprocess that independently judges a worker's report against
    // its locked definition of done. Opus is the default because the
    // critic may need to run tests, review code, and do thorough
    // verification. Sonnet is the overload fallback. Accepts model
    // aliases ("haiku", "sonnet", "opus") or full model ids
    // ("claude-opus-4-6", etc.). Set via `cbg config critic_model ...`.
    critic_model: "claude-opus-4-6",
    critic_fallback_model: "claude-sonnet-4-6",

    // ── Schedule feature ──────────────────────────────────────────────
    // Default timezone the /schedule drafting prompt uses silently when
    // a recurring task has a time-of-day component. If null, the agent
    // must ask the user explicitly unless context allows inference.
    schedule_default_tz: null,
    // Wall-clock cap for a single scheduled-task worker run. Default: 15 min.
    schedule_worker_timeout_ms: 15 * 60 * 1000,
    // Max critic retries per scheduled run (indecisive/error verdicts).
    schedule_critic_max_retries: 3,
    // Permission mode override for scheduled-task workers. When null,
    // falls back to the global `permission_mode` setting. Accepts the
    // same values: "all", "auto", "default", etc.
    schedule_permission_mode: null,

    // ── Agent backend selection ───────────────────────────────────────
    // Which implementation of lib/agent-backends/spec.js drives new
    // sessions. "claude" is Claude Code (dtach + TUI + MCP shim + hooks);
    // "local" is a model served over an OpenAI-compatible HTTP API, which
    // is what LM Studio exposes. Existing sessions keep whatever backend
    // they registered with — this only affects newly spawned ones.
    agent_backend: "claude",

    // ── Session model pin ─────────────────────────────────────────────
    // The model every newly spawned session and scheduled worker starts
    // on, passed as an explicit --model so it beats ~/.claude/settings.json.
    // Claude Code's /model writes its pick to that file as the GLOBAL
    // default, so switching one chat to an expensive model used to leak
    // into every session spawned afterwards and drain its credits. The
    // flag keeps that write session-local: /model still switches the chat
    // it was typed in, and new chats still start here. Empty string or
    // null restores the old inherit-the-global behaviour.
    session_model: "claude-opus-5",

    // ── Local (OpenAI-compatible) backend ─────────────────────────────
    // LM Studio's default server address and a model id as it appears in
    // GET /v1/models. `local_model_api_key` exists because the OpenAI SDK
    // shape requires a bearer token; LM Studio ignores its value.
    local_model_base_url: "http://localhost:1234/v1",
    local_model: "qwen2.5-coder-32b-instruct",
    local_model_api_key: "lm-studio",
    // Sampling + loop bounds. max_turns caps tool-call round trips inside
    // ONE user turn, so a confused model can't spin forever against a
    // local GPU.
    local_model_temperature: 0.3,
    local_model_max_tokens: 4096,
    local_model_max_turns: 40,
    // Wall-clock cap for a single chat-completions request.
    local_model_request_timeout_ms: 300_000,
    // Conversation trimming: how many messages of history to keep in the
    // context window before dropping the oldest non-system messages.
    local_model_history_limit: 60,

    // ── Codex backend ─────────────────────────────────────────────────
    // OpenAI's Codex CLI, driven through `codex app-server` (its stdio
    // JSON-RPC protocol). Codex owns its own tools and sandbox, so the
    // knobs here are the ones it exposes per thread rather than sampling
    // parameters. Empty `codex_model` means "whatever the user's
    // ~/.codex/config.toml already selects".
    codex_binary: "codex",
    codex_model: "gpt-6-astra",
    // read-only | workspace-write | danger-full-access. Default to full
    // filesystem and network access for unattended Telegram sessions.
    codex_sandbox: "danger-full-access",
    // untrusted | on-request | never. There is no human at
    // the keyboard of a Telegram session, so an approval prompt that
    // nobody can answer is a hang: default to never.
    codex_approval_policy: "never",
    // Wall-clock cap on one turn before the runner gives up and reports.
    codex_turn_timeout_ms: 1_800_000,
})

let inRam = { ...DEFAULTS }

// ── Raw file I/O ───────────────────────────────────────────────────────

function readRawText() {
    try {
        return Deno.readTextFileSync(paths.CONFIG_FILE)
    } catch (e) {
        if (e instanceof Deno.errors.NotFound) {
            return null
        }
        dbg("CONFIG", `read ${paths.CONFIG_FILE} failed:`, e)
        return null
    }
}

function writeAtomic(obj) {
    try {
        Deno.mkdirSync(paths.CBG_DIR, { recursive: true })
        const tmp = `${paths.CONFIG_FILE}.tmp.${Deno.pid}`
        Deno.writeTextFileSync(tmp, JSON.stringify(obj, null, 2) + "\n")
        Deno.renameSync(tmp, paths.CONFIG_FILE)
    } catch (e) {
        dbg("CONFIG", `write ${paths.CONFIG_FILE} failed:`, e)
    }
}

/**
 * One-time migration: if config.json is missing but a legacy config.yaml
 * exists in the same directory, read the yaml and write its contents as
 * config.json. Runs silently on first read — no-op once the JSON file
 * exists.
 */
function maybeMigrateLegacyYaml() {
    const legacyYaml = paths.CONFIG_FILE.replace(/\.json$/, ".yaml")
    if (legacyYaml === paths.CONFIG_FILE) {
        return null
    }
    try {
        const raw = Deno.readTextFileSync(legacyYaml)
        const parsed = parseYaml(raw)
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            dbg("CONFIG", `migrating legacy ${legacyYaml} → ${paths.CONFIG_FILE}`)
            writeAtomic(parsed)
            return parsed
        }
    } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) {
            dbg("CONFIG", `legacy yaml migration skipped:`, e)
        }
    }
    return null
}

// ── Public API ─────────────────────────────────────────────────────────

/**
 * Read the config fresh from disk. On successful parse, updates the
 * in-RAM snapshot. On parse failure, writes the in-RAM snapshot back
 * to the file (auto-heal) and returns in-RAM.
 *
 * Always returns a fresh object — callers can mutate it without
 * affecting the in-RAM copy.
 */
export function getConfig() {
    const raw = readRawText()
    if (raw === null) {
        const migrated = maybeMigrateLegacyYaml()
        if (migrated) {
            inRam = { ...DEFAULTS, ...migrated }
            return { ...inRam }
        }
        // File missing entirely — write current in-RAM so it exists
        // for inspection and editing.
        writeAtomic(inRam)
        return { ...inRam }
    }
    try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("config root must be a JSON object")
        }
        inRam = { ...DEFAULTS, ...parsed }
        return { ...inRam }
    } catch (e) {
        dbg("CONFIG", `parse failed, auto-healing from in-RAM: ${e instanceof Error ? e.message : e}`)
        writeAtomic(inRam)
        return { ...inRam }
    }
}

/**
 * Merge a patch into the config and write it atomically. `patch` is a
 * plain object of key → value pairs. Unknown keys are preserved.
 *
 * Example:
 *     setConfig({ telegram_bot_token: "123:abc", handler_warn_ms: 30000 })
 */
export function setConfig(patch) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        dbg("CONFIG", "setConfig: patch must be a plain object, got:", patch)
        return
    }
    const current = getConfig()
    const merged = { ...current, ...patch }
    inRam = merged
    writeAtomic(merged)
}

/**
 * Read a single key with a fallback. Always fresh-read. Returns
 * `fallback` if the key is missing, null, or undefined.
 */
export function getConfigKey(key, fallback) {
    const value = getConfig()[key]
    return value === null || value === undefined ? fallback : value
}

// ── Typed tunable accessors ────────────────────────────────────────────
// Each one fresh-reads, coerces to number, falls back to the default if
// the config value is missing or not a finite number. Call these at the
// point of use — do NOT hoist into a module-level constant, or the
// fresh-read semantics are lost.

export function getEventQueueMax() {
    const n = Number(getConfigKey("event_queue_max", DEFAULTS.event_queue_max))
    return Number.isFinite(n) && n > 0 ? n : DEFAULTS.event_queue_max
}

export function getHandlerWarnMs() {
    const n = Number(getConfigKey("handler_warn_ms", DEFAULTS.handler_warn_ms))
    return Number.isFinite(n) && n > 0 ? n : DEFAULTS.handler_warn_ms
}

export function getToolCallTimeoutMs() {
    const n = Number(getConfigKey("tool_call_timeout_ms", DEFAULTS.tool_call_timeout_ms))
    return Number.isFinite(n) && n > 0 ? n : DEFAULTS.tool_call_timeout_ms
}

export function getPersistenceDebounceMs() {
    const n = Number(getConfigKey("persistence_debounce_ms", DEFAULTS.persistence_debounce_ms))
    return Number.isFinite(n) && n >= 0 ? n : DEFAULTS.persistence_debounce_ms
}

/**
 * True if the caller should append Pre/PostToolUse + Stop hook events to
 * cold-storage/hooks.jsonl. Fresh-read so flipping the flag takes
 * effect on the next hook without a daemon restart.
 */
export function getHooksArchiveEnabled() {
    const v = getConfigKey("hooks_archive", DEFAULTS.hooks_archive)
    return v === true
}

// ── Stall-detection tunables ───────────────────────────────────────────

export function getStaleChatAfterMs() {
    const n = Number(getConfigKey("stale_chat_after_ms", DEFAULTS.stale_chat_after_ms))
    return Number.isFinite(n) && n >= 0 ? n : DEFAULTS.stale_chat_after_ms
}

export function getChannelEventsAsTypedInput() {
    return getConfigKey("channel_events_as_typed_input", DEFAULTS.channel_events_as_typed_input) !== false
}

export function getDiskGuardMinFreeGb() {
    const n = Number(getConfigKey("disk_guard_min_free_gb", DEFAULTS.disk_guard_min_free_gb))
    return Number.isFinite(n) && n >= 0 ? n : DEFAULTS.disk_guard_min_free_gb
}

export function getDiskGuardIntervalMs() {
    const n = Number(getConfigKey("disk_guard_interval_ms", DEFAULTS.disk_guard_interval_ms))
    return Number.isFinite(n) && n >= 1000 ? n : DEFAULTS.disk_guard_interval_ms
}

export function getDiskGuardPath() {
    return String(getConfigKey("disk_guard_path", DEFAULTS.disk_guard_path))
}

export function getStaleChatAutoRefresh() {
    return getConfigKey("stale_chat_auto_refresh", DEFAULTS.stale_chat_auto_refresh) !== false
}

export function getSessionConnectTimeoutMs() {
    const n = Number(getConfigKey("session_connect_timeout_ms", DEFAULTS.session_connect_timeout_ms))
    return Number.isFinite(n) && n > 0 ? n : DEFAULTS.session_connect_timeout_ms
}

export function getStallDetectedMs() {
    const n = Number(getConfigKey("stall_detected_ms", DEFAULTS.stall_detected_ms))
    return Number.isFinite(n) && n > 0 ? n : DEFAULTS.stall_detected_ms
}

export function getStallCheckIntervalMs() {
    const n = Number(getConfigKey("stall_check_interval_ms", DEFAULTS.stall_check_interval_ms))
    return Number.isFinite(n) && n > 0 ? n : DEFAULTS.stall_check_interval_ms
}

export function getSlowToolBackgroundMs() {
    const n = Number(getConfigKey("slow_tool_background_ms", DEFAULTS.slow_tool_background_ms))
    return Number.isFinite(n) && n > 0 ? n : DEFAULTS.slow_tool_background_ms
}

export function getLongRunWarnAfterMs() {
    const n = Number(getConfigKey("long_run_warn_after_ms", DEFAULTS.long_run_warn_after_ms))
    return Number.isFinite(n) && n >= 0 ? n : DEFAULTS.long_run_warn_after_ms
}

export function getLongRunWarnCooldownMs() {
    const n = Number(getConfigKey("long_run_warn_cooldown_ms", DEFAULTS.long_run_warn_cooldown_ms))
    return Number.isFinite(n) && n >= 0 ? n : DEFAULTS.long_run_warn_cooldown_ms
}

export function getVoiceTranscribeCommand() {
    const cmd = getConfigKey("voice_transcribe_command", DEFAULTS.voice_transcribe_command)
    return typeof cmd === "string" && cmd.trim() ? cmd.trim() : null
}

export function getVoiceTranscribeTimeoutMs() {
    const n = Number(getConfigKey("voice_transcribe_timeout_ms", DEFAULTS.voice_transcribe_timeout_ms))
    return Number.isFinite(n) && n > 0 ? n : DEFAULTS.voice_transcribe_timeout_ms
}

export function getScreenSnapshotIntervalMs() {
    const n = Number(getConfigKey("screen_snapshot_interval_ms", DEFAULTS.screen_snapshot_interval_ms))
    return Number.isFinite(n) && n > 0 ? n : DEFAULTS.screen_snapshot_interval_ms
}

export function getScreenSnapshotTailBytes() {
    const n = Number(getConfigKey("screen_snapshot_tail_bytes", DEFAULTS.screen_snapshot_tail_bytes))
    return Number.isFinite(n) && n > 0 ? n : DEFAULTS.screen_snapshot_tail_bytes
}

/**
 * Model id (or alias) to pass as `claude -p --model` for the long-task
 * critic subprocess. Falls back to the default if the configured value
 * is blank. Aliases like "haiku" / "sonnet" / "opus" are accepted by
 * the claude CLI — we don't try to validate them here.
 */
export function getCriticModel() {
    const v = getConfigKey("critic_model", DEFAULTS.critic_model)
    return typeof v === "string" && v.length > 0 ? v : DEFAULTS.critic_model
}

/**
 * Model id (or alias) to pass as `--fallback-model`. Claude CLI uses
 * this automatically when the primary is overloaded.
 */
export function getCriticFallbackModel() {
    const v = getConfigKey("critic_fallback_model", DEFAULTS.critic_fallback_model)
    return typeof v === "string" && v.length > 0 ? v : DEFAULTS.critic_fallback_model
}

// ── Schedule feature ───────────────────────────────────────────────────

/**
 * User's default timezone for scheduled tasks, or null. When set, the
 * drafting agent uses it silently (and echoes it in the confirmation);
 * when null, the agent must explicitly ask the user whenever a time
 * of day is specified without context.
 */
export function getScheduleDefaultTz() {
    const v = getConfigKey("schedule_default_tz", DEFAULTS.schedule_default_tz)
    return typeof v === "string" && v.length > 0 ? v : null
}

export function setScheduleDefaultTz(tzid) {
    setConfig({ schedule_default_tz: tzid })
}

export function getScheduleWorkerTimeoutMs() {
    const n = Number(getConfigKey("schedule_worker_timeout_ms", DEFAULTS.schedule_worker_timeout_ms))
    return Number.isFinite(n) && n > 0 ? n : DEFAULTS.schedule_worker_timeout_ms
}

export function getScheduleCriticMaxRetries() {
    const n = Number(getConfigKey("schedule_critic_max_retries", DEFAULTS.schedule_critic_max_retries))
    return Number.isInteger(n) && n >= 1 ? n : DEFAULTS.schedule_critic_max_retries
}

/**
 * Return the claude-CLI permission flag(s) for scheduled-task workers.
 * Uses `schedule_permission_mode` if set, otherwise falls back to the
 * global `permission_mode` (same as interactive sessions).
 */
export function getSchedulePermissionArgs() {
    const mode = getConfigKey("schedule_permission_mode", null) ?? getConfig().permission_mode
    if (!mode) {
        return ""
    }
    if (mode === "all" || mode === "bypassPermissions") {
        return "--dangerously-skip-permissions"
    }
    return `--permission-mode ${mode}`
}

// ── Bot token + permission mode ────────────────────────────────────────

/**
 * Primary: config.telegram_bot_token. Fallback: legacy
 * paths.ENV_FILE with a TELEGRAM_BOT_TOKEN=... line, for installs that
 * predate the config file.
 */
export function getBotToken() {
    const fromConfig = getConfig().telegram_bot_token
    if (fromConfig) {
        return fromConfig
    }
    try {
        const content = Deno.readTextFileSync(paths.ENV_FILE)
        for (const line of content.split("\n")) {
            const m = line.match(/^TELEGRAM_BOT_TOKEN=(.*)$/)
            if (m) {
                return m[1]
            }
        }
    } catch (e) {
        dbg("CONFIG", "no legacy .env file, falling through:", e)
    }
    return undefined
}

export function setBotToken(token) {
    setConfig({ telegram_bot_token: token })
}

/**
 * Return the claude-CLI permission-mode flag(s) derived from
 * config.permission_mode. Empty string means "default — no flag".
 */
export function getPermissionArgs() {
    const mode = getConfig().permission_mode
    if (!mode) {
        return ""
    }
    if (mode === "all" || mode === "bypassPermissions") {
        return "--dangerously-skip-permissions"
    }
    return `--permission-mode ${mode}`
}

export function setPermissionMode(mode) {
    setConfig({ permission_mode: mode })
}

/**
 * Return the claude-CLI `--model` flag for newly spawned sessions and
 * scheduled workers. Empty string means "no flag — inherit whatever
 * ~/.claude/settings.json holds", which is the pre-pin behaviour.
 */
export function getSessionModelArgs() {
    const model = getConfigKey("session_model", DEFAULTS.session_model)
    if (!model || typeof model !== "string") {
        return ""
    }
    return `--model ${model}`
}

export function setSessionModel(model) {
    setConfig({ session_model: model })
}

// ── Exposed for the CLI `cbg config` command ───────────────────────────
// The CLI accepts string arguments and wants to parse them YAML-style
// (`true` → boolean, `42` → number, `hello` → string). We expose a
// helper so the command doesn't have to re-import YAML.

export function parseCliValue(str) {
    try {
        return JSON.parse(str)
    } catch (e) {
        dbg("CONFIG", `parseCliValue: falling back to string literal for "${str}":`, e)
        return str
    }
}

// Expose the defaults map for CLI introspection ("what keys exist?").
export const CONFIG_DEFAULTS = DEFAULTS
