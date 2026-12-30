// Isolated content script bridge between the webpage MAIN world and the WebNano background worker.
// Security: Never forwards any page-supplied origin; the background validates `sender.origin` / `sender.frameId`.

const CHANNEL = "webnano-provider-v1";
/** A little less than the time after which the page gives up. */
const OUTCOME_CHECK_MS = 5 * 60 * 1000 - 5000;
const ALLOWED_METHODS = new Set(["enable", "isEnabled", "getAccount", "send"]);

if (window.location.origin !== "null") {
  window.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== window || event.origin !== window.location.origin) {
      return;
    }

    const data = event.data as
      | {
          channel?: string;
          direction?: string;
          id?: string;
          method?: string;
          params?: unknown;
        }
      | null;

    if (
      !data ||
      data.channel !== CHANNEL ||
      data.direction !== "to-extension" ||
      typeof data.id !== "string" ||
      typeof data.method !== "string"
    ) {
      return;
    }

    if (!ALLOWED_METHODS.has(data.method)) {
      window.postMessage(
        {
          channel: CHANNEL,
          direction: "from-extension",
          id: data.id,
          ok: false,
          error: {
            code: "UNSUPPORTED_METHOD",
            message: `Unsupported WebNano method: ${data.method}`,
          },
        },
        window.location.origin
      );
      return;
    }

    const requestId = data.id;
    // Our own id: the page could use one twice. (randomUUID does not exist on http:// pages.)
    const sendId = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) =>
      n.toString(16)
    ).join("-");
    const reply = (error: { code?: string; message?: string; hash?: string }) =>
      window.postMessage(
        { channel: CHANNEL, direction: "from-extension", id: requestId, ok: false, error },
        window.location.origin
      );
    /** Without an answer, the page should at least learn which block may have paid. */
    const checkOutcome = (otherwise?: () => void) => {
      try {
        chrome.runtime.sendMessage(
          { type: "WEBNANO_SEND_OUTCOME", requestId: sendId },
          (found?: { code: string; message: string; hash?: string } | null) => {
            if (!chrome.runtime.lastError && found) reply(found);
            else otherwise?.();
          }
        );
      } catch {
        otherwise?.();
      }
    };
    const timer =
      data.method === "send" ? setTimeout(() => checkOutcome(), OUTCOME_CHECK_MS) : undefined;

    chrome.runtime.sendMessage(
      {
        type: "WEBNANO_PROVIDER_REQUEST",
        method: data.method,
        params: data.params,
        requestId: sendId,
      },
      (response?: {
        ok?: boolean;
        result?: unknown;
        error?: { code?: string; message?: string; hash?: string };
      }) => {
        const runtimeErr = chrome.runtime.lastError;
        clearTimeout(timer);
        if (runtimeErr) {
          const message = runtimeErr.message ?? "Extension messaging failed";
          if (data.method !== "send") {
            reply({ code: "EXTENSION_ERROR", message });
            return;
          }
          checkOutcome(() =>
            reply({
              code: "EXTENSION_ERROR",
              message: `${message} The payment may still be made: do not repeat it unchecked.`,
            })
          );
          return;
        }

        window.postMessage(
          {
            channel: CHANNEL,
            direction: "from-extension",
            id: requestId,
            ok: Boolean(response?.ok),
            result: response?.result,
            error: response?.error,
          },
          window.location.origin
        );
      }
    );
  });
}
