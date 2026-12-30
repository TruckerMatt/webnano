// Isolated content script bridge between the webpage MAIN world and the WebNano background worker.
// Security: Never forwards any page-supplied origin; the background validates `sender.origin` / `sender.frameId`.

const CHANNEL = "webnano-provider-v1";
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

    chrome.runtime.sendMessage(
      {
        type: "WEBNANO_PROVIDER_REQUEST",
        method: data.method,
        params: data.params,
      },
      (response?: {
        ok?: boolean;
        result?: unknown;
        error?: { code?: string; message?: string; hash?: string };
      }) => {
        const runtimeErr = chrome.runtime.lastError;
        if (runtimeErr) {
          window.postMessage(
            {
              channel: CHANNEL,
              direction: "from-extension",
              id: requestId,
              ok: false,
              error: {
                code: "EXTENSION_ERROR",
                message:
                  (runtimeErr.message ?? "Extension messaging failed") +
                  (data.method === "send"
                    ? " The payment may still be made: do not repeat it unchecked."
                    : ""),
              },
            },
            window.location.origin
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
