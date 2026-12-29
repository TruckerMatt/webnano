export interface SenderLike {
  id?: string;
  frameId?: number;
  origin?: string;
  url?: string;
  tab?: { url?: string };
}

export function normalizeHttpOrigin(raw: string | undefined): string | null {
  if (!raw || raw === "null") return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Validates a website-facing provider message sender.
 * Requires matching extension ID, top-level frame (frameId === 0), and non-opaque http(s) origin.
 * Prefers sender.origin -> sender.url -> sender.tab.url (never trusts page-supplied origins).
 */
export function validateProviderSender(
  sender: SenderLike,
  extensionId: string
): string | null {
  if (!sender || sender.id !== extensionId) return null;
  if (sender.frameId !== 0) return null;

  if (sender.origin) {
    return normalizeHttpOrigin(sender.origin);
  }
  if (sender.url) {
    return normalizeHttpOrigin(sender.url);
  }
  if (sender.tab?.url) {
    return normalizeHttpOrigin(sender.tab.url);
  }
  return null;
}

export function isExtensionUiSender(
  sender: SenderLike,
  extensionId: string,
  extensionOriginPrefix: string
): boolean {
  return (
    sender.id === extensionId &&
    typeof sender.url === "string" &&
    sender.url.startsWith(extensionOriginPrefix)
  );
}
