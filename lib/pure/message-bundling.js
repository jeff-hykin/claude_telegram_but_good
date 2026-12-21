/**
 * Back-to-back message bundling.
 *
 * Telegram splits a long paste, or a forward plus a comment, into several
 * messages that arrive milliseconds apart. main-server.js holds plain-text
 * messages briefly and hands them on as one prompt; these pure helpers
 * decide what can be held and how held messages merge.
 */

/** How long a plain-text message waits for the next one before going on alone. */
export const BUNDLE_WAIT_MS = 50

/** Messages from the same sender in the same chat/topic bundle together. */
export function conversationKey(event) {
    return `${event.chatId}:${event.threadId ?? ""}:${event.userId ?? ""}`
}

/**
 * Only plain text bundles. Commands (/, #, !) and attachments go on at once,
 * so a command's arguments never swallow the next message.
 */
export function isBundleable(event) {
    if (event?.type !== "chat_user_message" || event.attachment || !event.text) {
        return false
    }
    if (event.forwarded) {
        return true
    }
    return !/^\s*[\/#!]/.test(event.text)
}

/**
 * One chat_user_message for a run of held messages. The first message decides
 * routing (reply-to, forwarded); the last one's id is the one replies attach to.
 */
export function mergeBundledMessages(events) {
    if (events.length === 1) {
        return events[0]
    }
    const first = events[0]
    const last = events[events.length - 1]
    return {
        ...first,
        text: events.map((event) => event.text).join("\n\n"),
        messageId: last.messageId,
        bundledMessageIds: events.map((event) => event.messageId),
    }
}
