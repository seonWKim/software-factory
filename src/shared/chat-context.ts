// The context lines the Chat page puts before a sent question (the item it is about, the `/` command picked; design
// 09-dashboard-chat): one rule shared by the dashboard, which takes them off a message it shows, and chat.turns, which takes them off a
// session's preview.

/** `text` without the "Open page: …", "About item: …" and "Command: …" lines (each with its blank line) a sent message may start with. */
export const withoutContext = (text: string): string => text.replace(/^(?:(?:Open page|About item|Command): [^\n]*\n\n)+/, "");
