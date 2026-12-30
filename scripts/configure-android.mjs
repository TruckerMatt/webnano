import { copyFile, readdir, readFile, writeFile } from "node:fs/promises";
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

  return out;
}

const RELEASE_SIGNING_BLOCK = `    signingConfigs {
        release {
            def ksPath = System.getenv("ANDROID_KEYSTORE_PATH")
            if (ksPath) {
                storeFile file(ksPath)
                storePassword System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias System.getenv("ANDROID_KEY_ALIAS")
                keyPassword System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }
`;

/**
 * Idempotently patches Capacitor's android/app/build.gradle to configure
 * permanent release signing via ANDROID_KEYSTORE_* environment variables.
 */
export function patchBuildGradle(gradle) {
  let out = gradle;
  if (!out.includes("ANDROID_KEYSTORE_PATH")) {
    out = out.replace(
      /(buildTypes\s*\{)/,
      `${RELEASE_SIGNING_BLOCK}\n    $1`
    );
  }
  if (!out.includes("signingConfig signingConfigs.release")) {
    out = out.replace(
      /(buildTypes\s*\{[\s\S]*?release\s*\{)/,
      `$1\n            if (System.getenv("ANDROID_KEYSTORE_PATH")) {\n                signingConfig signingConfigs.release\n            }`
    );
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

  // Sync versionName from package.json into android/app/build.gradle
  const pkg = JSON.parse(
    await readFile(path.join(rootDir, "package.json"), "utf8")
  );
  const gradlePath = path.join(androidDir, "app", "build.gradle");
  try {
    let gradle = await readFile(gradlePath, "utf8");
    gradle = gradle.replace(
      /versionName\s+"[^"]+"/,
      `versionName "${pkg.version}"`
    );
    gradle = patchBuildGradle(gradle);
    await writeFile(gradlePath, gradle, "utf8");
  } catch {
    // Skip if build.gradle path differs
  }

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
