/**
 * What the chat socket capability (chat-socket.ts) does with its open sockets, apart from the Workers runtime, so
 * tests can run it. Each socket carries the paired device it was opened for; a device that is no longer active (it
 * was revoked or signed out) has its sockets closed whenever one would be written to, instead of being told.
 */
export const CHAT_SOCKET_TAG = "umpi-chat";
export interface ChatAttachment { kind: typeof CHAT_SOCKET_TAG; deviceId: string }
export interface FanoutSocket { send(text: string): void; close(code?: number, reason?: string): void; deserializeAttachment(): unknown }

export function chatAttachment(socket: FanoutSocket): ChatAttachment | undefined {
  try {
    const value = socket.deserializeAttachment() as ChatAttachment | null;
    return value?.kind === CHAT_SOCKET_TAG ? value : undefined;
  } catch { return undefined; }
}

/** Sends `text` to every socket of an active device and closes the sockets of the others. Returns how many were sent. */
export function sendToActive(sockets: Iterable<FanoutSocket>, active: (deviceId: string) => boolean, text: string): number {
  let sent = 0;
  for (const socket of sockets) {
    const attachment = chatAttachment(socket);
    if (!attachment) continue;
    if (!active(attachment.deviceId)) { try { socket.close(1008, "revoked"); } catch { /* Already closed. */ } continue; }
    try { socket.send(text); sent++; } catch { /* The app reconnects and reads the chat. */ }
  }
  return sent;
}

/** Closes every open socket of one device. Returns how many were closed. */
export function closeDeviceSockets(sockets: Iterable<FanoutSocket>, deviceId: string, reason: string): number {
  let closed = 0;
  for (const socket of sockets) {
    if (chatAttachment(socket)?.deviceId !== deviceId) continue;
    try { socket.close(1008, reason); closed++; } catch { /* Already closed. */ }
  }
  return closed;
}
