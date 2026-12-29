import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
const chromeDir = path.join(distDir, "chrome");
const firefoxDir = path.join(distDir, "firefox");
const pwaDir = path.join(distDir, "pwa");

// Minimal CRC32 for pure-Node PNG icon generation (zero external image dependencies).
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function renderIconPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const r = size * 0.44;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter type None
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      const nx = (x - cx) / r;
      const ny = (y - cy) / r;
      const dist = Math.hypot(nx, ny);

      if (dist > 1.0) {
        // Transparent outside circle
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      // Deep slate background circle with subtle Nano blue ring & stylized "N" / dots mark
      let R = 11;
      let G = 18;
      let B = 36;
      const A = 255;

      if (dist > 0.84) {
        R = 32;
        G = 156;
        B = 233;
      } else {
        // Crisp stylized diagonal Nano slash & horizontal bars
        const bar1 = Math.abs(ny + 0.14) < 0.08 && Math.abs(nx) < 0.48;
        const bar2 = Math.abs(ny - 0.18) < 0.08 && Math.abs(nx) < 0.48;
        const diag1 = Math.abs(ny - (nx * 1.15 - 0.02)) < 0.11 && Math.abs(nx) < 0.44 && Math.abs(ny) < 0.52;
        const diag2 = Math.abs(ny + (nx * 1.15 + 0.02)) < 0.11 && Math.abs(nx) < 0.44 && Math.abs(ny) < 0.52;
        if (bar1 || bar2 || diag1 || diag2) {
          R = 56;
          G = 189;
          B = 248;
        }
      }

      raw[px] = R;
      raw[px + 1] = G;
      raw[px + 2] = B;
      raw[px + 3] = A;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function createManifest(target) {
  const base = {
    manifest_version: 3,
    name: "WebNano",
    version: "0.1.1",
    description:
      "Lightweight pocket-change Nano (XNO) spending wallet injecting window.nano for 1-click desktop micro-payments.",
    icons: {
      16: "icons/icon16.png",
      48: "icons/icon48.png",
      128: "icons/icon128.png",
    },
    action: {
      default_title: "WebNano",
      default_popup: "popup.html",
      default_icon: {
        16: "icons/icon16.png",
        48: "icons/icon48.png",
        128: "icons/icon128.png",
      },
    },
    permissions: target === "chrome" ? ["storage", "alarms", "offscreen"] : ["storage", "alarms"],
    content_security_policy: {
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
    },
    host_permissions: [
      "https://rainstorm.city/*",
      "https://app.natrium.io/*",
      "https://rpc.nano.to/*",
    ],
    optional_host_permissions: [
      "https://*/*",
      "http://localhost/*",
      "http://127.0.0.1/*",
    ],
    content_scripts: [
      {
        matches: ["http://*/*", "https://*/*"],
        js: ["inpage.js"],
        run_at: "document_start",
        world: "MAIN",
        all_frames: false,
      },
      {
        matches: ["http://*/*", "https://*/*"],
        js: ["content.js"],
        run_at: "document_start",
        all_frames: false,
      },
    ],
  };

  if (target === "firefox") {
    return {
      ...base,
      background: {
        scripts: ["background.js"],
        type: "module",
      },
      browser_specific_settings: {
        gecko: {
          id: "webnano@nano402.org",
          strict_min_version: "128.0",
        },
      },
    };
  }

  return {
    ...base,
    background: {
      service_worker: "background.js",
      type: "module",
    },
  };
}

async function bundleEntry(entry, outfile, format) {
  await esbuild.build({
    entryPoints: [path.join(rootDir, entry)],
    bundle: true,
    format,
    platform: "browser",
    target: "es2022",
    minify: true,
    outfile,
  });
}

async function main() {
  await rm(distDir, { recursive: true, force: true });

  for (const dir of [chromeDir, firefoxDir, pwaDir]) {
    await mkdir(path.join(dir, "icons"), { recursive: true });
  }

  // Bundle once into chromeDir, then copy to firefoxDir
  await bundleEntry("src/extension/background.ts", path.join(chromeDir, "background.js"), "esm");
  await bundleEntry("src/extension/offscreen.ts", path.join(chromeDir, "offscreen.js"), "esm");
  await copyFile(path.join(rootDir, "src", "extension", "offscreen.html"), path.join(chromeDir, "offscreen.html"));
  await bundleEntry("src/extension/content.ts", path.join(chromeDir, "content.js"), "iife");
  await bundleEntry("src/extension/inpage.ts", path.join(chromeDir, "inpage.js"), "iife");
  await bundleEntry("src/ui/popup.ts", path.join(chromeDir, "popup.js"), "iife");
  await bundleEntry("src/ui/approve.ts", path.join(chromeDir, "approve.js"), "iife");

  // Bundle WebNano Web + Mobile PWA
  await bundleEntry("src/pwa/app.ts", path.join(pwaDir, "app.js"), "esm");
  for (const file of ["index.html", "pwa.css", "manifest.webmanifest", "sw.js", "_headers"]) {
    await copyFile(path.join(rootDir, "src", "pwa", file), path.join(pwaDir, file));
  }
  for (const size of [192, 512]) {
    await writeFile(path.join(pwaDir, "icons", `icon${size}.png`), renderIconPng(size));
  }

  const staticFiles = [
    ["src/ui/popup.html", "popup.html"],
    ["src/ui/approve.html", "approve.html"],
    ["src/ui/styles.css", "styles.css"],
  ];

  for (const [src, dest] of staticFiles) {
    await copyFile(path.join(rootDir, src), path.join(chromeDir, dest));
  }

  for (const size of [16, 48, 128]) {
    const png = renderIconPng(size);
    await writeFile(path.join(chromeDir, "icons", `icon${size}.png`), png);
    await writeFile(path.join(firefoxDir, "icons", `icon${size}.png`), png);
  }

  const copyList = [
    "background.js",
    "content.js",
    "inpage.js",
    "popup.js",
    "approve.js",
    "popup.html",
    "approve.html",
    "styles.css",
  ];
  for (const file of copyList) {
    await copyFile(path.join(chromeDir, file), path.join(firefoxDir, file));
  }

  await writeFile(
    path.join(chromeDir, "manifest.json"),
    JSON.stringify(createManifest("chrome"), null, 2) + "\n",
    "utf8"
  );
  await writeFile(
    path.join(firefoxDir, "manifest.json"),
    JSON.stringify(createManifest("firefox"), null, 2) + "\n",
    "utf8"
  );

  console.log("Built WebNano MV3 extensions (dist/chrome, dist/firefox) and PWA (dist/pwa)");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
