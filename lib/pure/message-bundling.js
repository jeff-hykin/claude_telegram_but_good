// Telegram splits a long paste or a forward+comment into messages ms apart; these helpers decide what bundles into one prompt.

/** How long a plain-text message waits for the next one before going on alone. */
export const BUNDLE_WAIT_MS = 50

/** Messages from the same sender in the same chat/topic bundle together. */
export function conversationKey(event) {
    return `${event.chatId}:${event.threadId ?? ""}:${event.userId ?? ""}`
}

/** Only plain text bundles; commands (/, #, !) and attachments go on at once. */
export function isBundleable(event) {
    if (event?.type !== "chat_user_message" || event.attachment || !event.text) {
        return false
    }
    if (event.forwarded) {
        return true
    }
    return !/^\s*[\/#!]/.test(event.text)
}

/** One message for a held run: the first decides routing, the last one's id gets the replies. */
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
