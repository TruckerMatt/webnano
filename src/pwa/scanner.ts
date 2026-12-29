import jsQR from "jsqr";

interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<Array<{ rawValue?: string }>>;
}

declare global {
  interface Window {
    BarcodeDetector?: new (opts: { formats: string[] }) => BarcodeDetectorLike;
  }
}

export interface QrScannerSession {
  stop: () => void;
}

export async function startQrScanner(
  video: HTMLVideoElement,
  onResult: (rawText: string) => void,
  onError: (message: string) => void
): Promise<QrScannerSession> {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
    throw new Error("Camera access is not supported in this browser.");
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: "environment" } },
    audio: false,
  });

  video.srcObject = stream;
  video.setAttribute("playsinline", "true");
  video.muted = true;
  await video.play();

  let stopped = false;
  let rafId = 0;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (rafId) cancelAnimationFrame(rafId);
    for (const track of stream.getTracks()) {
      track.stop();
    }
    video.srcObject = null;
  };

  let detector: BarcodeDetectorLike | null = null;
  if (typeof window.BarcodeDetector === "function") {
    try {
      detector = new window.BarcodeDetector({ formats: ["qr_code"] });
    } catch {
      detector = null;
    }
  }

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  let lastScanMs = 0;

  const tick = async (nowMs: number) => {
    if (stopped) return;
    if (video.readyState >= 2 && nowMs - lastScanMs >= 160) {
      lastScanMs = nowMs;
      try {
        if (detector) {
          const codes = await detector.detect(video);
          const hit = codes.find((c) => typeof c.rawValue === "string" && c.rawValue.trim().length > 0);
          if (hit?.rawValue && !stopped) {
            const val = hit.rawValue.trim();
            stop();
            onResult(val);
            return;
          }
        } else if (ctx && video.videoWidth > 0 && video.videoHeight > 0) {
          const maxSide = 640;
          const scale = Math.min(1, maxSide / Math.max(video.videoWidth, video.videoHeight));
          const w = Math.max(1, Math.round(video.videoWidth * scale));
          const h = Math.max(1, Math.round(video.videoHeight * scale));
          canvas.width = w;
          canvas.height = h;
          ctx.drawImage(video, 0, 0, w, h);
          const imageData = ctx.getImageData(0, 0, w, h);
          const code = jsQR(imageData.data, w, h, { inversionAttempts: "dontInvert" });
          if (code?.data && !stopped) {
            const val = code.data.trim();
            stop();
            onResult(val);
            return;
          }
        }
      } catch (err) {
        if (!detector) {
          onError(err instanceof Error ? err.message : "QR scan error");
        }
        // If BarcodeDetector fails on this platform, silently fall back to jsQR next frame
        detector = null;
      }
    }
    if (!stopped) {
      rafId = requestAnimationFrame((t) => {
        void tick(t);
      });
    }
  };

  rafId = requestAnimationFrame((t) => {
    void tick(t);
  });

  return { stop };
}
