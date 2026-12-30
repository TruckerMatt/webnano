import { describe, it, expect } from "vitest";
// @ts-expect-error ESM helper script without .d.ts
import { patchAndroidManifest, patchBuildGradle } from "../scripts/configure-android.mjs";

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

  it("patches build.gradle with env-based release signing config idempotently", () => {
    const sample = `android {\n    buildTypes {\n        release {\n            minifyEnabled false\n        }\n    }\n}`;
    const once = patchBuildGradle(sample);
    expect(once).toContain("signingConfigs {");
    expect(once).toContain("ANDROID_KEYSTORE_PATH");
    expect(once).toContain("signingConfig signingConfigs.release");
    const twice = patchBuildGradle(once);
    expect(twice).toBe(once);
  });
});
