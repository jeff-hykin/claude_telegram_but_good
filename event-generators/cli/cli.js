#!/usr/bin/env -S deno run -A
/**
 * cbg — CLI for Claude Telegram Bot (claude_telegram_but_good)
 */

import { colors } from "../../imports.js"
import { versionedImport } from "../../lib/version.js"

const c = colors
const [cmd, ...args] = Deno.args

function printUsage() {
    console.log()
    console.log(c.bold.cyan("  cbg") + c.dim(" — Claude Telegram But Good"))
    console.log()
    console.log(c.bold.white("  Commands:"))
    console.log()

    const cmds = [
        ["onboard",          "Full setup: dtach, bot token, plugin, pairing, shim"],
        ["start",            "Start the daemon (creates systemd/launchd service)"],
        ["stop",             "Stop the daemon"],
        ["restart",          "Stop + start"],
        ["new [name] [...]", "New dtach session (" + c.dim("-d/--detach") + " for background, prints ID)"],
        ["new --touch <p>",  "Ensure session at " + c.dim("session:|topic:|title:") + " prefix; prints JSON info"],
        ["resume [id]",      "Attach to a dtach session (interactive picker if no id)"],
        ["status",           "Show daemon status + active sessions"],
        ["config",           "Print all config as YAML"],
        ["config <key>",     "Print a single config value"],
        ["config <key> <v>", "Set a config value (value is YAML-parsed)"],
        ["sessions",         "List active sessions (IDs, topics, titles)"],
        ["tell <target> msg","Send a message to a session (by ID, topic, or title)"],
        ["send [-m msg] files","From inside a session: send files/text to its chat"],
        ["inbox latest <id>","Read latest message from an inbox (JSON output)"],
        ["task list",        "List long tasks (state, worker, orphan status)"],
        ["task cancel <id>", "Cancel a long task (same as /task_cancel_<id>)"],
        ["ask --sync ...",   "Send question and block for reply (" + c.dim("--from --to --question") + ")"],
        ["question ...",     "Ask the USER a button question (" + c.dim("--text --options [--sync]") + ")"],
        ["authorize",        "Generate a one-time pairing code for a new user"],
        ["update [ref]",     "Check out latest tag (or given tag/branch) + hot-reload daemon"],
        ["reinstall",        "Refresh plugin/hooks/CLI shim on disk + hot-reload daemon in place"],
        ["uninstall",        "Stop services and remove the claude shim"],
    ]

    for (const [name, desc] of cmds) {
        console.log(`    ${c.cyan(name.padEnd(20))}${c.dim(desc)}`)
    }

    console.log()
    console.log(c.dim("  The claude shim (installed by onboard) wraps every `claude`"))
    console.log(c.dim("  invocation with Telegram channels + dtach automatically."))
    console.log(c.dim("  Use ") + c.white("claude --no-tele") + c.dim(" to bypass."))
    console.log()
}

switch (cmd) {
    case "onboard": {
        const { runOnboard } = await versionedImport("./commands/onboard.js", import.meta)
        await runOnboard(args)
        break
    }
    case "start": {
        const { runStart } = await versionedImport("./commands/start.js", import.meta)
        await runStart(args)
        break
    }
    case "stop": {
        const { runStop } = await versionedImport("./commands/stop.js", import.meta)
        runStop(args)
        break
    }
    case "restart": {
        const { runRestart } = await versionedImport("./commands/restart.js", import.meta)
        await runRestart(args)
        break
    }
    case "new": {
        const { runNew } = await versionedImport("./commands/new.js", import.meta)
        await runNew(args)
        break
    }
    case "resume": {
        const { runResume } = await versionedImport("./commands/resume.js", import.meta)
        await runResume(args)
        break
    }
    case "status": {
        const { runStatus } = await versionedImport("./commands/status.js", import.meta)
        runStatus(args)
        break
    }
    case "config": {
        const { runConfig } = await versionedImport("./commands/config.js", import.meta)
        runConfig(args)
        break
    }
    case "sessions": {
        const { runSessions } = await versionedImport("./commands/sessions.js", import.meta)
        await runSessions(args)
        break
    }
    case "tell": {
        const { runTell } = await versionedImport("./commands/tell.js", import.meta)
        await runTell(args)
        break
    }
    case "send": {
        const { runSend } = await versionedImport("./commands/send.js", import.meta)
        await runSend(args)
        break
    }
    case "inbox": {
        const { runInbox } = await versionedImport("./commands/inbox.js", import.meta)
        await runInbox(args)
        break
    }
    case "task": {
        const { runTask } = await versionedImport("./commands/task.js", import.meta)
        await runTask(args)
        break
    }
    case "ask": {
        const { runAsk } = await versionedImport("./commands/ask.js", import.meta)
        await runAsk(args)
        break
    }
    case "question": {
        const { runQuestion } = await versionedImport("./commands/question.js", import.meta)
        await runQuestion(args)
        break
    }
    case "authorize": {
        const { runAuthorize } = await versionedImport("./commands/authorize.js", import.meta)
        runAuthorize(args)
        break
    }
    case "update": {
        const { runUpdate } = await versionedImport("./commands/update.js", import.meta)
        await runUpdate(args)
        break
    }
    case "reinstall": {
        const { runReinstall } = await versionedImport("./commands/reinstall.js", import.meta)
        await runReinstall(args)
        break
    }
    case "uninstall": {
        const { runUninstall } = await versionedImport("./commands/uninstall.js", import.meta)
        await runUninstall(args)
        break
    }
    // `cbg self-input <text>` types text into the current session's OWN
    // dtach (via CBG_DTACH_SOCKET). Intentionally NOT in printUsage(): it's
    // for running agents / skills (e.g. self_compact), not humans.
    case "self-input": {
        const { runSelfInput } = await versionedImport("./commands/self-input.js", import.meta)
        await runSelfInput(args)
        break
    }
    // `cbg claude` is the JS reimplementation of the bash shim at
    // $PATH/claude. Intentionally NOT in printUsage(): users should run
    // `claude`, which the installed shim exec's into this subcommand.
    case "claude": {
        const { runClaude } = await versionedImport("./commands/claude.js", import.meta)
        await runClaude(args)
        break
    }
    case undefined:
    case "help":
    case "--help":
    case "-h": {
        printUsage()
        break
    }
    default: {
        console.error(c.red(`  Unknown command: ${cmd}`))
        printUsage()
        Deno.exit(1)
    }
}
