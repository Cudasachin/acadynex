# Acadynex Android — architecture & build

Status: **accurate as of the plugNmeet cutover and the Acadynex rebrand.** This file replaces
`WEBRTC_INTEGRATION.md`, `WEB_APP_INTEGRATION_VERIFICATION.md`,
`TEST_CONNECTION.md`, `BUILD_SUCCESS_ANDROID9.md` and `FIXED_DEFAULT_ACTIVITY.md`,
all of which described a *different, earlier project* (`com.example.android_queen`,
backend `https://web.queenaxe.com`, "WebRTC not included") and would have sent
anyone debugging the wrong thing.

---

## 1. What the app actually is

A **thin native shell around the Acadynex LMS**, not a native LMS:

```
SplashActivity  → 1.2 s brand splash
      ↓
LoginActivity   → native form. POST auth/login. Persists JWT in SessionManager.
      ↓
DashboardActivity → native list of upcoming/live classes + your batches
      ↓ (tap a class)
MeetingActivity → WebView loading  <server>/dashboard/classes?id=<classId>
                   └── that LMS page embeds plugNmeet in an <iframe>
```

There is **no native classroom**. plugNmeet (Go + LiveKit) provides the A/V,
chat, whiteboard, raise-hand, screen share and recording; the LMS page provides
auth, the credit gate, the class lifecycle and the recording list. The native
bar in `MeetingActivity` therefore carries exactly one action — leave, plus
"End class" for teachers — because everything else belongs to plugNmeet.

### Why there are no native mic/camera buttons

They used to exist and called `window.toggleMic()` / `window.toggleCamera()`.
Those globals were registered by the removed mediasoup meeting room
(`LegacyMeetingRoom.jsx`). Under plugNmeet the controls live inside the iframe
and are not reachable from `evaluateJavascript` (cross-origin), so native buttons
would have been dead controls. They are removed.

### Screen sharing is not available in the app

Android WebView does not implement `getDisplayMedia`, so plugNmeet's share button
cannot work inside the app. The old native alternative (`ScreenStreamService`)
captured with MediaProjection and published over a `/mobile-share` Socket.IO
namespace that only the mediasoup engine spoke — it was removed with that engine.
**Use the web app to share your screen.** Re-adding it natively would mean
publishing into the plugNmeet room itself (WHIP ingest), which is a separate piece
of work, not a bug fix.

---

## 2. Toolchain

| Component | Version | Where |
|---|---|---|
| Gradle | 8.9 | `gradle/wrapper/gradle-wrapper.properties` |
| Android Gradle Plugin | 8.7.3 | `gradle/libs.versions.toml` |
| Kotlin | 2.0.21 | `gradle/libs.versions.toml` |
| Java | 17 | `app/build.gradle.kts` (`sourceCompatibility` / `jvmTarget`) |
| compileSdk / targetSdk | 35 | `app/build.gradle.kts` |
| minSdk | 28 (Android 9) | `app/build.gradle.kts` |
| applicationId | `com.acadynex.android` | `app/build.gradle.kts` |
| Default server | `https://acadynex.vita-m.com` | `storage/SessionManager.kt` |

No Compose (`viewBinding` only), no Hilt, no DataStore, no Firebase.

### Brand identity

* **Palette** — Acadynex Navy `#2B4162` and Acadynex Light `#F5F0F6` are the brand
  pair (`values/colors.xml`: `acadynex_navy`, `acadynex_light`). The app shell is
  dark in both system themes, so surfaces and ink follow the Acadynex dark-theme
  tokens; on those surfaces the fill accent is the lightened navy `#A9BFE2` with
  `#0D1119` ink on top (`drawable/btn_gradient_primary.xml`), while brand navy
  fills badges and `colorPrimary`.
* **Launcher icon** — adaptive `mipmap-anydpi/ic_launcher*.xml` → `drawable/ic_launcher_foreground.xml`
  (the three paths of `Brand_design/Asset 3acadynexlogo.svg`, verbatim, `#F5F0F6`) over
  `drawable/ic_launcher_background.xml` (`#2B4162`). The density mipmaps and
  `drawable/logo.png` are rasterised from the same paths by
  `node Brand_design/_make-android-assets.cjs`.
* **Server & session** — default API host `https://acadynex.vita-m.com`; session
  preferences `acadynex_session` / `acadynex_session_enc`, with a one-time migration
  from the legacy `edusuite_session` file (the Acadynex `applicationId` is new, so a
  fresh install starts empty).

### `local.properties` is intentionally absent

`local.properties` is machine-local and git-ignored. Point the SDK at your
machine with **either**:

```bash
echo "sdk.dir=$HOME/Library/Android/sdk" > android_acadynex/local.properties
# or
export ANDROID_HOME="$HOME/Library/Android/sdk"
```

A stale `local.properties` pointing at another developer's home directory makes
the build fail with a confusing "SDK location not found".

### Build

```bash
cd android_acadynex
./gradlew :app:assembleDebug      # -> app/build/outputs/apk/debug/app-debug.apk
./gradlew :app:installDebug       # install on a connected device
```

Release builds currently set `isMinifyEnabled = false`, so R8 is not active yet.
`app/proguard-rules.pro` is in place and already carries the rules needed when
minification is switched on: Gson model fields, Retrofit signatures and the
`MeetingActivity.ClassroomBridge` `@JavascriptInterface` methods.

### Offline verification

With no Gradle distribution / dependency cache available the app cannot be
assembled; run the static verifier instead (no dependencies, cwd-independent):

```bash
node scripts/android-static-check.mjs
```

It covers view-binding ids, manifest activities/permissions, Kotlin package
declarations against their paths, Gradle proguard/buildConfig wiring, the
Acadynex server/session/palette identity, and the launcher drawables against
the supplied mark (paths byte-for-byte).

---

## 3. How the classroom works on Android

`MeetingActivity` is a correct WebView host. The details that actually matter:

| Concern | What we do | Why |
|---|---|---|
| `getUserMedia` in a nested iframe | `WebChromeClient.onPermissionRequest` grants **only** `RESOURCE_VIDEO_CAPTURE` / `RESOURCE_AUDIO_CAPTURE`, and only when the request contains one of them | plugNmeet calls `getUserMedia` from inside its iframe; the WebView routes that here. Granting blindly (the old code granted `request.resources` unconditionally) is a needless over-grant. |
| Nested iframes | `setSupportMultipleWindows(true)`, `javaScriptCanOpenWindowsAutomatically = true` | the LMS page embeds plugNmeet |
| Autoplay of remote media | `mediaPlaybackRequiresUserGesture = false` | otherwise no remote audio plays |
| Fullscreen video | `onShowCustomView` → reparent into the container + immersive mode; `onHideCustomView` restores | plugNmeet requests fullscreen for shared/spotlight video; without this the video stays letterboxed |
| Screen stays awake | `android:keepScreenOn="true"` on the root layout | a phone that sleeps mid-class drops the media tracks |
| Back button | `OnBackPressedCallback`: leave fullscreen → WebView history → finish | default behaviour closed the app |
| Load failures | `onReceivedError` filters to `isForMainFrame` and shows a readable message | a failed favicon must not blank the classroom |
| Diagnosability | `onConsoleMessage` → `logcat -s MeetingActivity` | the classroom is otherwise a black box |
| Mixed content | `MIXED_CONTENT_NEVER_ALLOW` | both the LMS and plugNmeet are HTTPS; do not relax |

`AndroidBridge` exposes only `isAndroidApp()` and `getDeviceId()`. The web app
uses the former to hide browser-only affordances (the floating back button).

### `is_moderator`

`DashboardActivity` passes `is_moderator = data.isModerator || sessionManager.isTeacher`.
The LMS remains the authority — the web page re-reads the role server-side on
`POST /live-classes/:id/join` and renders its own "End class" control.

### `join_url` is deliberately not passed

`DashboardActivity` used to forward the plugNmeet `joinUrl` (a short-lived token)
to `MeetingActivity`. The token would be stale by the time the WebView loaded the
page, and it is unnecessary: the LMS mints a fresh one on `join`. The extra is
gone, and the class is opened by URL only.

---

## 4. Debugging

```bash
adb logcat -c
adb logcat -s MeetingActivity:V DashboardActivity:V AndroidRuntime:E chromium:E
```

* `Loading classroom: <url>` — confirms which server the app is talking to.
  The server URL is editable from the login screen ("⚙️ Change Server Host").
* `web[LEVEL] message @source:line` — JavaScript console output from the LMS
  page and the plugNmeet iframe.
* A blank screen with no `Loading classroom` line means permissions were denied;
  the on-screen error explains it.

### Common problems

| Symptom | Cause | Fix |
|---|---|---|
| Blank / white classroom | `PLUGNMEET_API_SECRET` mismatch between the backend and `config.yaml`, so plugNmeet rejects the token | make both match (see `PLUGNMEET_INTEGRATION.md` §4) |
| Assets 404, room never loads | `PLUGNMEET_CLIENT_URL` has no trailing slash, so the client requests `/assets/...` from the site root | the adapter appends the slash; verify nginx still proxies `^~ /meet/` |
| No remote audio | remote playback gated by a user gesture | `mediaPlaybackRequiresUserGesture` must stay `false` |
| Camera/mic prompt never appears | WebView permission not granted | confirm `onPermissionRequest` runs; check `adb logcat` for the origin asking |
| Video will not go fullscreen | `onShowCustomView` not implemented | it is — confirm `configChanges` includes `screenSize\|smallestScreenSize` so the activity is not recreated mid-call |
| 401 after login | JWT expired or the session was invalidated by another device | the web app hard-redirects to `/login`; re-authenticate |

---

## 5. File map

```
app/src/main/java/com/acadynex/android/
  api/ApiClient.kt              Retrofit factory; per-request Bearer; rebuilds on server change
  api/ApiService.kt             8 endpoints (login, me, my/teacher classes, join, end, batches)
  api/models/Models.kt          DTOs
  storage/SessionManager.kt     SharedPreferences (plaintext) + Gson user
  ui/SplashActivity.kt          brand splash → dashboard or login
  ui/LoginActivity.kt           native login + server-URL override
  ui/DashboardActivity.kt       classes + batches list, join flow
  ui/MeetingActivity.kt         WebView classroom host  ← read this one
  ui/adapters/                  LiveClassAdapter, BatchAdapter

app/src/main/res/
  layout/activity_meeting.xml   classroom host layout
  values/colors.xml             Acadynex palette (Navy #2B4162 / Light #F5F0F6 + dark surfaces)
  values/themes.xml             Theme.Acadynex (navy primary, dark shell)
  values-night/themes.xml       night variant (lightened-navy accent, dark on-accent ink)
  drawable/logo.png             in-app Acadynex mark (512 px, transparent, #F5F0F6)
  drawable/ic_launcher_*.xml    adaptive launcher foreground (supplied 3-path mark) + navy background
  mipmap-*/ic_launcher*.png     legacy launcher mipmaps rasterised from the same mark
```

### Removed in the plugNmeet cutover

`service/ScreenStreamService.kt` (1296 lines), `service/ScreenCaptureActivity.kt`,
`layout/activity_main.xml`, the AS-template test sources (they asserted the old
`com.example.android_queen` package), and the eight permissions only the
foreground screen-share service needed.

---

## 6. Known gaps

1. **Screen sharing** — web app only (see §1).
2. ~~**`SessionManager` stores the JWT in plain `SharedPreferences`.**~~ Fixed:
   `EncryptedSharedPreferences` (AES256-GCM, Tink-backed MasterKey) with a
   one-time plaintext migration and a logged plaintext fallback when the
   keystore is unusable.
3. ~~**`HttpLoggingInterceptor` runs at `Level.BODY` in release builds.**~~
   Fixed: BODY in debug, BASIC in release (`ApiClient.kt`).
4. ~~**`onPermissionRequest` grants any requesting origin.**~~ Fixed: grants
   video/audio capture only to `isTrustedOrigin(request.origin)` (same host +
   effective port as the configured server URL), denies everything else.
5. **No certificate pinning yet.** `network_security_config.xml` now bans
   cleartext and gives debug builds user-CA trust; the `<pin-set>` is still
   open — add the live SPKI pins (leaf + backup) with the openssl command in
   that file's header, never guessed values.
6. **No tests.** The template tests were deleted rather than fixed; add real ones
   around `SessionManager` and the join flow.
