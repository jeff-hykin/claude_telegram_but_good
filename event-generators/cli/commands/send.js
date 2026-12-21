import { versionedImport } from "../../../lib/version.js"

const [
    { colors },
] = await Promise.all([
    versionedImport("../../../imports.js", import.meta),
])
const c = colors

/** `cbg send` — a session posts text and/or files to its own chat; for agents with no reply tool (codex). */
export async function runSend(args) {
    const messageIndex = args.findIndex((arg) => arg === "-m" || arg === "--message")
    const text = messageIndex >= 0 ? (args[messageIndex + 1] ?? "") : ""
    const files = args.filter((_, index) => messageIndex < 0 || (index !== messageIndex && index !== messageIndex + 1))
    const sessionId = Deno.env.get("CBG_SESSION_ID")

    if (!sessionId || (files.length === 0 && !text)) {
        console.log()
        console.log(c.bold.white("  Usage:") + c.dim(" cbg send [-m <message>] [file ...]"))
        console.log()
        console.log(c.dim("  Sends files (images go as photos) and/or a message to the chat of the"))
        console.log(c.dim("  cbg session this runs inside (needs CBG_SESSION_ID, set in every session)."))
        console.log()
        Deno.exit(1)
    }

    const absoluteFiles = []
    for (const file of files) {
        const absolute = file.startsWith("/") ? file : `${Deno.cwd()}/${file}`
        try {
            if (!Deno.statSync(absolute).isFile) { throw new Error("not a file") }
        } catch (e) {
            console.error(c.red(`  ${file}: ${e.message}`))
            Deno.exit(1)
        }
        absoluteFiles.push(absolute)
    }

    const { sendCliCommand } = await versionedImport("../helpers.js", import.meta)
    let reply
    try {
        reply = await sendCliCommand("session_reply", { sessionId, text, files: absoluteFiles }, { timeoutMs: 30_000 })
    } catch (e) {
        console.error(c.red(`  ${e.message}`))
        Deno.exit(1)
    }
    const detail = reply?.result?.content?.map((part) => part.text).join("\n") ?? reply?.error ?? ""
    if (reply?.ok === false || reply?.result?.isError) {
        console.error(c.red(`  ${detail || "send failed"}`))
        Deno.exit(1)
    }
    console.log(c.green(`  ${detail || "sent"}`))
}
