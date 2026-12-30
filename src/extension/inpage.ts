// Injected into the webpage MAIN world by the WebNano extension.
// Exposes a frozen, minimal `window.nano` provider inspired by WebLN (Alby).

(function () {
  // Bail out on opaque ("null") origins (e.g. sandboxed iframes/pages without allow-same-origin).
  if (window.location.origin === "null") {
    return;
  }
  if ((window as unknown as { nano?: { isWebNano?: boolean } }).nano?.isWebNano) {
    return;
  }

  const CHANNEL = "webnano-provider-v1";
  const VERSION = "0.1.0";
  const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

  interface PendingCall {
    resolve: (value: unknown) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }

  const pending = new Map<string, PendingCall>();

  function generateRequestId(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `wn_${crypto.randomUUID()}`;
    }
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return `wn_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  }

  window.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== window || event.origin !== window.location.origin) {
      return;
    }
    const data = event.data as
      | {
          channel?: string;
          direction?: string;
          id?: string;
          ok?: boolean;
          result?: unknown;
          error?: { code?: string; message?: string; hash?: string };
        }
      | null;

    if (
      !data ||
      data.channel !== CHANNEL ||
      data.direction !== "from-extension" ||
      typeof data.id !== "string"
    ) {
      return;
    }

    const entry = pending.get(data.id);
    if (!entry) return;
    pending.delete(data.id);
    clearTimeout(entry.timer);

    if (data.ok) {
      entry.resolve(data.result);
    } else {
      const err = new Error(
        data.error?.message ?? "WebNano request failed"
      ) as Error & { code?: string; hash?: string };
      err.code = data.error?.code ?? "WEBNANO_ERROR";
      if (data.error?.hash) err.hash = data.error.hash;
      entry.reject(err);
    }
  });

  function call(method: string, params?: unknown): Promise<unknown> {
    const id = generateRequestId();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        const err = new Error(
          method === "send"
            ? "WebNano request timed out. The payment may still be made: do not repeat it unchecked."
            : "WebNano request timed out"
        ) as Error & {
          code?: string;
        };
        err.code = "TIMEOUT";
        reject(err);
      }, REQUEST_TIMEOUT_MS);

      pending.set(id, { resolve, reject, timer });

      window.postMessage(
        {
          channel: CHANNEL,
          direction: "to-extension",
          id,
          method,
          params,
        },
        window.location.origin
      );
    });
  }

  const provider = Object.freeze({
    isWebNano: true,
    version: VERSION,
    enable(): Promise<{ address: string; enabled: boolean }> {
      return call("enable") as Promise<{ address: string; enabled: boolean }>;
    },
    isEnabled(): Promise<{ enabled: boolean }> {
      return call("isEnabled") as Promise<{ enabled: boolean }>;
    },
    getAccount(): Promise<{ address: string; publicKey: string }> {
      return call("getAccount") as Promise<{
        address: string;
        publicKey: string;
      }>;
    },
    send(params: {
      to: string;
      amountRaw?: string;
      amountXno?: string;
      memo?: string;
    }): Promise<{
      hash: string;
      block: Record<string, string>;
      amountRaw: string;
      to: string;
      from: string;
    }> {
      return call("send", params) as Promise<{
        hash: string;
        block: Record<string, string>;
        amountRaw: string;
        to: string;
        from: string;
      }>;
    },
  });

  try {
    Object.defineProperty(window, "nano", {
      value: provider,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  } catch {
    (window as unknown as { nano: typeof provider }).nano = provider;
  }

  window.dispatchEvent(new CustomEvent("nano#initialized"));
})();
