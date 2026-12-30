import { describe, it, expect } from "vitest";
// @ts-expect-error ESM helper script without .d.ts
import * as configure from "../scripts/configure-android.mjs";
import capacitorConfig from "../capacitor.config";
import workflow from "../.github/workflows/android-apk.yml?raw";

const { DATA_EXTRACTION_RULES, patchAndroidManifest, patchBuildGradle, versionCodeFor } = configure;

const SAMPLE_MANIFEST = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application android:label="@string/app_name">
        <activity
            android:name=".MainActivity"
            android:launchMode="singleTask"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
    <uses-permission android:name="android.permission.INTERNET" />
</manifest>`;

describe("configure-android patchAndroidManifest", () => {
  it("adds CAMERA permission and nano:/xrb: deep-link filter idempotently", () => {
    const once = patchAndroidManifest(SAMPLE_MANIFEST);
    expect(once).toContain('android:name="android.permission.CAMERA"');
    expect(once).toContain('android:scheme="nano"');
    expect(once).toContain('android:scheme="xrb"');
    expect(once).toContain('android:name="android.intent.category.BROWSABLE"');

    // Running a second time must not duplicate tags
    const twice = patchAndroidManifest(once);
    expect(twice).toBe(once);
    expect(twice.match(/android\.permission\.CAMERA/g)).toHaveLength(1);
    expect(twice.match(/android:scheme="nano"/g)).toHaveLength(1);
  });

  const GRADLE = `android {
    defaultConfig {
        versionCode 1
        versionName "1.0"
    }
    buildTypes {
        release {
            minifyEnabled true
        }
    }
}
`;

  it("patches build.gradle with env-based release signing config idempotently", () => {
    const once = patchBuildGradle(GRADLE, "0.1.2");
    expect(once).toContain("signingConfigs {");
    expect(once).toContain("ANDROID_KEYSTORE_PATH");
    expect(once).toMatch(/release \{\s*signingConfig signingConfigs\.release/);
    expect(once).toContain('versionName "0.1.2"');
    const twice = patchBuildGradle(once, "0.1.2");
    expect(twice).toBe(once);
  });

  it("makes a release build without the signing secrets fail", () => {
    const once = patchBuildGradle(GRADLE, "0.1.2");
    expect(once).toMatch(/packageRelease[\s\S]*throw new GradleException/);
    expect(once).not.toMatch(/signingConfigs\.debug/);
    expect(() => patchBuildGradle("android {}", "0.1.2")).toThrow(/build\.gradle/);
  });

  it("gives every version a higher versionCode than the one before, and than v0.1.1", () => {
    const versions = ["0.1.2", "0.1.10", "0.2.0", "0.10.0", "1.0.0", "1.0.1", "2.0.0"];
    const codes = versions.map((v) => versionCodeFor(v));
    expect([...codes].sort((a, b) => a - b)).toEqual(codes);
    expect(codes[0]).toBeGreaterThan(1);
    expect(patchBuildGradle(GRADLE, "0.1.2")).toContain(`versionCode ${codes[0]}\n`);
    expect(() => versionCodeFor("0.1")).toThrow();
    expect(() => versionCodeFor("0.1000.0")).toThrow();
  });

  it("keeps the vault out of backups and device transfers", () => {
    const template = SAMPLE_MANIFEST.replace("<application", '<application\n android:allowBackup="true"');
    for (const source of [template, SAMPLE_MANIFEST]) {
      const xml = patchAndroidManifest(source);
      expect(xml.match(/allowBackup="[^"]*"/g)).toEqual(['allowBackup="false"']);
      expect(xml).toContain('android:dataExtractionRules="@xml/data_extraction_rules"');
      expect(patchAndroidManifest(xml)).toBe(xml);
    }
    expect(DATA_EXTRACTION_RULES.match(/<exclude domain="root" path="\." \/>/g)).toHaveLength(2);
  });

  it("turns WebView debugging off", () => {
    expect(capacitorConfig.android?.webContentsDebuggingEnabled).toBe(false);
  });
});

describe("Android release workflow", () => {
  /** The shell code of every step. */
  const scripts = workflow
    .replaceAll("\r\n", "\n") // Git for Windows may check files out with CRLF
    .split(/^ {6}- /m)
    .map((step) => /\n {8}run: (\|\n(?: {10}.*\n?|\n)+|.*)/.exec(step)?.[1])
    .filter((run) => run !== undefined);

  it("never puts an expression into shell code, where an input could inject commands", () => {
    expect(scripts.length).toBeGreaterThan(8);
    expect(scripts.filter((run) => run.includes("${{"))).toEqual([]);
  });

  it("has no way to build or publish a debug APK, or to replace a published one", () => {
    expect(workflow).not.toMatch(/assembleDebug|allow_debug|--clobber/);
    for (const name of ["KEYSTORE_BASE64", "KEYSTORE_PASSWORD", "KEY_ALIAS", "KEY_PASSWORD"]) {
      expect(workflow).toContain(`secrets.ANDROID_${name} }}`);
    }
  });
});
