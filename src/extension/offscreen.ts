import { generateLocalWork } from "../core/pow";
import type { BlockSubtype } from "../core/rpc";

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;
  if (message.type !== "WEBNANO_OFFSCREEN_POW") return false;
  if (sender.id !== chrome.runtime.id || sender.tab) return false;

  const hash = String(message.hash ?? "");
  const subtype: BlockSubtype =
    message.subtype === "send" || message.subtype === "open"
      ? message.subtype
      : "receive";

  void generateLocalWork(hash, subtype)
    .then((work) => sendResponse({ ok: true, work }))
    .catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : "Local PoW failed",
      })
    );

  return true;
});
