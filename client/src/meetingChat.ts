// Use the same short guest label in every client, even after a speaker leaves.
export function meetingName(identity: string, name?: string) {
  if (!identity.startsWith('GUEST-')) return name || identity;
  const display = name && name !== identity ? name.replace(/\s*\(Tamu\)$/i, '').trim() : '';
  let key = 0;
  for (const character of identity) key = (Math.imul(key, 31) + character.charCodeAt(0)) >>> 0;
  const tag = key.toString(36).toUpperCase().padStart(6, '0');
  return display ? `${display} (Tamu ${tag})` : `Tamu ${tag}`;
}

export const CHAT_LIMIT = 1000;

export function chatLength(text: string) {
  return Array.from(text).length;
}
