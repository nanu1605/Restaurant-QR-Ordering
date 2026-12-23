/**
 * wa.me opens WhatsApp with the text filled in: the chat with that Indian mobile (10 digits), or,
 * without one, the sender's own chats to pick from. Nothing is sent until they press send.
 */
export function whatsappUrl(text: string, mobile: string | null = null): string {
  return `https://wa.me/${mobile ? `91${mobile}` : ''}?text=${encodeURIComponent(text)}`;
}
