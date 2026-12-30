import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NANO_DEEP_LINK_FILTER = `            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="nano" />
                <data android:scheme="xrb" />
            </intent-filter>`;

const CAMERA_PERMISSIONS = `    <uses-permission android:name="android.permission.CAMERA" />
    <uses-feature android:name="android.hardware.camera" android:required="false" />`;

/**
 * Idempotently patches Capacitor's generated AndroidManifest.xml to add:
 *  - CAMERA permission (for QR scanning)
 *  - nano: and xrb: OS-level deep-link intent filter
 * and to keep the encrypted vault out of cloud backups and phone-to-phone transfers.
 */
export function patchAndroidManifest(xml) {
  let out = xml;

  if (!out.includes('android:name="android.permission.CAMERA"')) {
    out = out.replace(
      /<\/manifest>/,
      `${CAMERA_PERMISSIONS}\n</manifest>`
    );
  }

  if (!out.includes('android:scheme="nano"')) {
    out = out.replace(
      /(<activity[\s\S]*?<\/intent-filter>)/,
      `$1\n${NANO_DEEP_LINK_FILTER}`
    );
  }

  const application = {
    "android:allowBackup": "false",
    "android:fullBackupContent": "false",
    "android:dataExtractionRules": "@xml/data_extraction_rules",
  };
  for (const [name, value] of Object.entries(application)) {
    out = out.replace(new RegExp(`(<application\\b[^>]*?)\\s+${name}="[^"]*"`), "$1");
    out = out.replace(/<application\b/, `<application\n        ${name}="${value}"`);
    if (!out.includes(`${name}="${value}"`)) {
      throw new Error(`Could not set ${name} in AndroidManifest.xml`);
    }
  }

  return out;
}

const DOMAINS = ["root", "file", "database", "sharedpref", "external"];
const EXCLUDE_ALL = DOMAINS.map((d) => `        <exclude domain="${d}" path="." />`).join("\n");

/** Android 12+ ignores allowBackup for phone-to-phone transfers and reads these rules instead. */
export const DATA_EXTRACTION_RULES = `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
    <cloud-backup>
${EXCLUDE_ALL}
    </cloud-backup>
    <device-transfer>
${EXCLUDE_ALL}
    </device-transfer>
</data-extraction-rules>
`;

/**
 * Android only installs an update whose versionCode is not lower, so it has to grow with every
 * release: 0.1.2 -> 1002, 1.0.0 -> 1000000. (v0.1.1 shipped with versionCode 1.)
 */
export function versionCodeFor(version) {
  const m = /^(\d+)\.(\d{1,3})\.(\d{1,3})$/.exec(version);
  if (!m) throw new Error(`Version must be x.y.z with y and z below 1000: ${version}`);
  const code = Number(m[1]) * 1_000_000 + Number(m[2]) * 1000 + Number(m[3]);
  if (code < 1 || code > 2_100_000_000) throw new Error(`Version out of range: ${version}`);
  return code;
}

const SIGNING_ENV = [
  "ANDROID_KEYSTORE_PATH",
  "ANDROID_KEYSTORE_PASSWORD",
  "ANDROID_KEY_ALIAS",
  "ANDROID_KEY_PASSWORD",
];

const RELEASE_SIGNING_BLOCK = `    signingConfigs {
        release {
            if (System.getenv("ANDROID_KEYSTORE_PATH")) {
                storeFile file(System.getenv("ANDROID_KEYSTORE_PATH"))
                storePassword System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias System.getenv("ANDROID_KEY_ALIAS")
                keyPassword System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }
`;

const SIGNING_GUARD = `
// A release without the real key must fail instead of producing an unsigned or debug-signed APK.
gradle.taskGraph.whenReady { graph ->
    if (graph.allTasks.any { it.project == project && it.name == "packageRelease" }) {
        def missing = [${SIGNING_ENV.map((n) => `"${n}"`).join(", ")}].findAll { !System.getenv(it) }
        if (missing) throw new GradleException("Release signing needs " + missing.join(", "))
    }
}
`;

/**
 * Idempotently patches Capacitor's android/app/build.gradle: version, and release signing via
 * ANDROID_KEYSTORE_* environment variables. Throws if the file does not have the expected shape.
 */
export function patchBuildGradle(gradle, version) {
  let out = gradle;
  const set = (pattern, replacement) => {
    if (!pattern.test(out)) throw new Error(`build.gradle has no match for ${pattern}`);
    out = out.replace(pattern, replacement);
  };
  set(/versionName\s+"[^"]*"/, `versionName "${version}"`);
  set(/versionCode\s+\d+/, `versionCode ${versionCodeFor(version)}`);
  if (!out.includes("ANDROID_KEYSTORE_PATH")) {
    set(/^[ \t]*buildTypes\s*\{/m, `${RELEASE_SIGNING_BLOCK}$&`);
    set(/(buildTypes\s*\{\s*release\s*\{)/, `$1\n            signingConfig signingConfigs.release`);
    out += SIGNING_GUARD;
  }
  return out;
}

async function main() {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const rootDir = path.resolve(__dirname, "..");
  const androidDir = path.join(rootDir, "android");
  const manifestPath = path.join(
    androidDir,
    "app",
    "src",
    "main",
    "AndroidManifest.xml"
  );

  const xml = await readFile(manifestPath, "utf8");
  const patched = patchAndroidManifest(xml);
  await writeFile(manifestPath, patched, "utf8");

  // Version and signing
  const pkg = JSON.parse(
    await readFile(path.join(rootDir, "package.json"), "utf8")
  );
  const gradlePath = path.join(androidDir, "app", "build.gradle");
  const gradle = await readFile(gradlePath, "utf8");
  await writeFile(gradlePath, patchBuildGradle(gradle, pkg.version), "utf8");

  const xmlDir = path.join(androidDir, "app", "src", "main", "res", "xml");
  await mkdir(xmlDir, { recursive: true });
  await writeFile(path.join(xmlDir, "data_extraction_rules.xml"), DATA_EXTRACTION_RULES, "utf8");

  // Copy WebNano 512px icon into density mipmap launcher icon slots (skip mipmap-anydpi* XML folders!)
  const iconSrc = path.join(rootDir, "dist", "pwa", "icons", "icon512.png");
  const resDir = path.join(androidDir, "app", "src", "main", "res");
  try {
    const entries = await readdir(resDir, { withFileTypes: true });
    for (const entry of entries) {
      if (
        entry.isDirectory() &&
        entry.name.startsWith("mipmap-") &&
        !entry.name.includes("anydpi")
      ) {
        const dir = path.join(resDir, entry.name);
        for (const targetName of [
          "ic_launcher.png",
          "ic_launcher_round.png",
          "ic_launcher_foreground.png",
        ]) {
          await copyFile(iconSrc, path.join(dir, targetName));
        }
      }
    }
  } catch {
    // Keep default icons if mipmap layout differs
  }

  console.log(`Configured Capacitor Android project (version ${pkg.version})`);
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
