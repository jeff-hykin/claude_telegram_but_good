// ---------------------------------------------------------------------------
// lib/pure/jargon.js — finds the terms in an agent reply that Jeff would have
// to ask about ("what's p_world?", "what's a feature-split crate?").
//
// No model call: code identifiers (snake_case, camelCase, dotted names),
// unexplained acronyms, and terms the daily guard task has learned from past
// "what's X?" questions (the glossary). Commands Jeff should run (fenced
// blocks), URLs, paths and branch names are left alone; he needs those.
// ---------------------------------------------------------------------------

const DEFAULT_KNOWN_ACRONYMS = [
    "PR", "PRs", "CI", "GPU", "CPU", "API", "URL", "USB", "SSH", "RAM", "OS", "UI", "ID", "IDs", "JSON", "HTML", "CSV", "PDF",
    "MCP", "LCM", "SLAM", "IMU", "GPS", "ROS", "TODO", "FPS", "UTC", "PT", "AM", "PM", "OK", "LIDAR", "GT", "CLI", "SDK",
    "MB", "GB", "TB", "KB", "HTTP", "HTTPS", "WiFi", "LAN", "VPN", "IP", "PC", "TV", "FYI", "ETA", "MP4", "PNG", "JPG",
]

const IDENTIFIER = /\b(?:[a-z][a-z0-9]*_[a-z0-9_]+|[a-z]+[A-Z][A-Za-z0-9]+|[A-Za-z_][\w]*\.[a-z_][\w]*\(\)?)\b/g
const ACRONYM = /\b[A-Z][A-Z0-9]{1,6}s?\b/g

/** Remove fenced blocks, URLs, paths and branch names before scanning. */
function proseOnly(text) {
    return String(text ?? "")
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/https?:\/\/\S+/g, " ")
        .replace(/(?:~|\.{0,2})?\/?[\w.\-]+(?:\/[\w.\-]+)+/g, " ")
        .replace(/\b[\w\-]+\.(?:js|py|rs|md|json|yaml|yml|toml|html|ts|sh|cpp|hpp|h|db|mcap|rrd|jsonl|txt|png|jpg)\b/g, " ")
}

/**
 * @param {string} text the reply
 * @param {{ glossary?: Record<string, string>, knownAcronyms?: string[] }} [options] glossary maps a term to its plain-words replacement
 * @returns {{ terms: string[], glossaryHits: { term: string, plain: string }[] }}
 */
export function findJargon(text, { glossary = {}, knownAcronyms = DEFAULT_KNOWN_ACRONYMS } = {}) {
    const prose = proseOnly(text)
    const known = new Set(knownAcronyms)
    const terms = new Set()
    for (const match of prose.matchAll(IDENTIFIER)) {
        terms.add(match[0])
    }
    for (const match of prose.matchAll(ACRONYM)) {
        if (!known.has(match[0]) && !known.has(match[0].replace(/s$/, ""))) {
            terms.add(match[0])
        }
    }
    const lower = prose.toLowerCase()
    const glossaryHits = []
    for (const [term, plain] of Object.entries(glossary)) {
        const escaped = term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        if (new RegExp(`(^|[^\\w])${escaped}($|[^\\w])`).test(lower)) {
            glossaryHits.push({ term, plain })
            terms.delete(term)
        }
    }
    return { terms: [...terms], glossaryHits }
}

/** True when the reply should be bounced: any learned term, or several unexplained identifiers/acronyms. */
export function shouldBlockForJargon({ terms, glossaryHits }, minTerms = 3) {
    return glossaryHits.length > 0 || terms.length >= minTerms
}

export function jargonBlockText({ terms, glossaryHits }, minutesSinceJeff) {
    const lines = [
        `This looks like the last message of a ${minutesSinceJeff}-minute run. Jeff skips the progress messages and reads only this one, so he needs to understand it in one quick read.`,
        "Rewrite it in plain words. Replace these, or say in a few words what each one is:",
    ]
    for (const term of terms.slice(0, 10)) {
        lines.push(`- ${term}`)
    }
    for (const { term, plain } of glossaryHits) {
        lines.push(`- ${term} (Jeff has asked what this means before${plain ? `; say "${plain}"` : ""})`)
    }
    lines.push("Keep commands he should run in a ``` block, they're fine. If this isn't your final message, send it again unchanged; this check fires once per turn.")
    return lines.join("\n")
}
