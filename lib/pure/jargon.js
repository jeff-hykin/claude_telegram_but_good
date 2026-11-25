// Finds the terms in a reply Jeff would have to ask about (code names, odd acronyms, learned terms); no model call.

const DEFAULT_KNOWN_ACRONYMS = [
    "PR", "PRs", "CI", "GPU", "CPU", "API", "URL", "USB", "SSH", "RAM", "OS", "UI", "ID", "IDs", "JSON", "HTML", "CSV", "PDF",
    "MCP", "LCM", "SLAM", "IMU", "GPS", "ROS", "TODO", "FPS", "UTC", "PT", "AM", "PM", "OK", "LIDAR", "GT", "CLI", "SDK",
    "MB", "GB", "TB", "KB", "kHz", "macOS", "iOS", "HTTP", "HTTPS", "WiFi", "LAN", "VPN", "IP", "PC", "TV", "FYI", "ETA", "MP4", "PNG", "JPG",
]

const IDENTIFIER = /\b(?:[a-z][a-z0-9]*_[a-z0-9_]+|[a-z]+[A-Z][A-Za-z0-9]+|[A-Za-z_][\w]*\.[a-z_][\w]*\(\)?)\b/g
const ACRONYM = /\b[A-Z][A-Z0-9]{1,6}s?\b/g

function proseOnly(text) {
    return String(text ?? "")
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/https?:\/\/\S+/g, " ")
        .replace(/(?:~|\.{0,2})?\/?[\w.\-]+(?:\/[\w.\-]+)+/g, " ")
        .replace(/\b[\w\-]+\.(?:js|py|rs|md|json|yaml|yml|toml|html|ts|sh|cpp|hpp|h|db|mcap|rrd|jsonl|txt|png|jpg)\b/g, " ")
}

export function findJargon(text, { glossary = {}, knownAcronyms = DEFAULT_KNOWN_ACRONYMS } = {}) {
    const prose = proseOnly(text)
    const known = new Set(knownAcronyms)
    const terms = new Set()
    for (const match of prose.matchAll(IDENTIFIER)) {
        if (!known.has(match[0])) {
            terms.add(match[0])
        }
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
