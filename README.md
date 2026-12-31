# Sound Sync Iris v2.0.4

Stream audio between Windows and Android devices. [Download the Windows portable EXE](https://github.com/Var290509/SoundSync-Iris/releases/download/v2.0.4/SoundSync-Iris-Windows-v2.0.4.exe) or [install the Android APK](https://github.com/Var290509/SoundSync-Iris/releases/download/v2.0.4/SoundSync-Iris-Android-v2.0.4.apk).

## What’s new in v2.0.4

- Broadcast and Listen have simpler layouts with help below the controls. Color choices are in Settings.
- Raise the jitter buffer if audio cuts out, or lower it for less delay. Use sync offset to align speakers.
- New local rooms use an 8-character PIN. Anywhere requires at least 12 characters. Changing the PIN disconnects current listeners.

## Build from source

Use [the build files ZIP](https://github.com/Var290509/SoundSync-Iris/releases/download/v2.0.4/SoundSync-Iris-v2.0.4-build-files.zip) or clone the main branch. Keep the directories together because Android reads shared UI assets from `windows/src/renderer`. Run the commands below from the extracted project root. The first build needs internet access to fetch dependencies.

### Windows x64

Install Node.js 24 with npm and Visual Studio Build Tools with **Desktop development with C++** and a Windows SDK. In PowerShell, run

```powershell
.\build-windows.cmd
```

The script locates MSVC, builds the WASAPI audio engine, verifies the pinned Cloudflare tunnel helper, installs locked npm dependencies, generates the web player and packages the portable app. If the compiler cannot be found, run the script from an x64 Native Tools Command Prompt.

The unsigned output is `windows/dist-iris-204/SoundSync-Iris-Windows-v2.0.4.exe`.

To run the local connection and relay tests after building, use

```powershell
node work/test.cjs
node work/relay203.cjs
```

### Android

Install JDK 17 and Android SDK Platform 34. Set `JAVA_HOME` and `ANDROID_HOME` or configure the SDK path in Android Studio. The included Gradle 8.9 wrapper checks the distribution against [Gradle's published checksums](https://gradle.org/release-checksums/).

```powershell
cd android
.\gradlew.bat :app:assembleDebug
.\gradlew.bat :app:assembleRelease
```

- Install the debug build from `app/build/outputs/apk/debug/app-debug.apk`.
- By default, the release build produces `app/build/outputs/apk/release/app-release-unsigned.apk`. Sign it with your own key before installing it.
- For automatic release signing, create a private `android/signing.local.properties` with `soundsync.storeFile`, `soundsync.storePassword`, `soundsync.keyAlias` and `soundsync.keyPassword`. Use an absolute keystore path with forward slashes. Keep the keystore and passwords private. A differently signed APK cannot update the original installation in place.

### Shared browser player

The generated player is included. After editing the renderer or `work/browser.js`, regenerate it from the project root before building Android.

```powershell
npm --prefix work ci
node work/player.cjs
```
