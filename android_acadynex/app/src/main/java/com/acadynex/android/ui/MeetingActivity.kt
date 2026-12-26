package com.acadynex.android.ui

import android.Manifest
import android.annotation.SuppressLint
import android.content.pm.PackageManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.acadynex.android.R
import com.acadynex.android.api.ApiClient
import com.acadynex.android.databinding.ActivityMeetingBinding
import com.acadynex.android.storage.SessionManager
import kotlinx.coroutines.launch

/**
 * MeetingActivity - hosts the Acadynex live classroom on Android.
 *
 * The classroom is plugNmeet, embedded by the LMS page inside an <iframe>. This
 * activity is deliberately a thin, correct WebView host:
 *
 *   - nested iframes + getUserMedia work because the LMS page is HTTPS and
 *     onPermissionRequest grants video/audio capture to the frame that asks;
 *   - fullscreen video works because onShowCustomView is forwarded to the window;
 *   - the screen stays awake (see android:keepScreenOn in the layout);
 *   - only ONE native action remains: leave / end class. Mic, camera, screen
 *     share, chat, participants and raise-hand all live inside plugNmeet's own
 *     toolbar, so the old native mic/cam/screen buttons were removed — they
 *     called window.toggleMic()/toggleCamera(), functions that only existed in
 *     the removed mediasoup room and are now no-ops.
 *
 * Screen sharing is intentionally NOT offered natively: Android WebView does not
 * implement getDisplayMedia, so plugNmeet's share button cannot work here, and
 * the old native MediaProjection relay (ScreenStreamService) published into the
 * removed /mobile-share socket namespace, which plugNmeet does not speak. Screen
 * share is available from the web app.
 */
class MeetingActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMeetingBinding
    private lateinit var sessionManager: SessionManager

    private var classId: Long = 0
    private var classTitle: String = "Classroom"
    private var isModerator: Boolean = false

    /** Fullscreen video <video> element requested by plugNmeet. */
    private var customView: View? = null
    private var sessionSeeded = false
    // A WebView permission request that is waiting on the OS camera prompt.
    private var pendingPermissionRequest: PermissionRequest? = null
    private var pendingPermissionResources: Array<String> = emptyArray()
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null

    private val requestPermissionsLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { permissions ->
        // The MICROPHONE is what a class needs; the camera is optional.
        //
        // Both used to be mandatory, so a student who declined the camera — or
        // a device with no camera at all — could never join, not even to listen.
        // The camera is requested separately, lazily, when the user turns video
        // on inside the classroom.
        val audioGranted = permissions[Manifest.permission.RECORD_AUDIO] ?: false
        if (audioGranted) {
            setupMeetingWebView()
        } else {
            showError(
                "Microphone access is required to join a live class.\n\n" +
                "Grant it in Settings → Apps → Acadynex → Permissions."
            )
        }
    }

    /**
     * The camera is requested lazily, when the classroom turns the video on.
     * The held WebView request is then granted (video only, if the user said
     * no) or denied.
     */
    private val requestCameraPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val req = pendingPermissionRequest
        val resources = pendingPermissionResources
        pendingPermissionRequest = null
        pendingPermissionResources = emptyArray()
        if (req == null) return@registerForActivityResult
        if (granted) {
            Log.i(TAG, "Camera permission granted — granting the classroom request")
            req.grant(resources)
        } else {
            Log.w(TAG, "Camera permission denied — granting audio only")
            val audioOnly = resources.filter { it == PermissionRequest.RESOURCE_AUDIO_CAPTURE }
            if (audioOnly.isNotEmpty()) req.grant(audioOnly.toTypedArray()) else req.deny()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMeetingBinding.inflate(layoutInflater)
        setContentView(binding.root)

        sessionManager = SessionManager.getInstance(this)

        classId = intent.getLongExtra("class_id", 0L)
        classTitle = intent.getStringExtra("class_title") ?: "Live Classroom"
        isModerator = intent.getBooleanExtra("is_moderator", false)

        binding.tvMeetingTitle.text = classTitle
        binding.tvMeetingSubtitle.text =
            intent.getStringExtra("batch_name") ?: "Acadynex Live Classroom"

        if (classId <= 0L) {
            showError("This classroom link is not valid. Please reopen it from your class list.")
            return
        }

        setupControls()
        setupBackHandling()
        checkAndRequestPermissions()
    }

    // ── Permissions ───────────────────────────────────────────────────────────

    private fun checkAndRequestPermissions() {
        // The microphone is required to join; the camera is NOT — a student on a
        // device without one, or one who simply does not want to be on video,
        // must still be able to attend. The camera is requested when they turn
        // video on inside the room.
        val permissions = mutableListOf(
            Manifest.permission.RECORD_AUDIO
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            permissions.add(Manifest.permission.POST_NOTIFICATIONS)
        }

        val needed = permissions.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }

        if (needed.isNotEmpty()) {
            requestPermissionsLauncher.launch(needed.toTypedArray())
        } else {
            setupMeetingWebView()
        }
    }

    // ── WebView host ──────────────────────────────────────────────────────────

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupMeetingWebView() {
        val webView = binding.webViewMeeting
        val settings = webView.settings

        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        // plugNmeet attaches remote media streams; a user gesture must not gate it.
        settings.mediaPlaybackRequiresUserGesture = false
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.setSupportZoom(false)
        settings.builtInZoomControls = false
        settings.displayZoomControls = false
        // The LMS page embeds plugNmeet in a nested iframe.
        settings.setSupportMultipleWindows(true)
        settings.javaScriptCanOpenWindowsAutomatically = true
        // Mixed content is never used (both the LMS and plugNmeet are HTTPS), but
        // leaving this at its strict default is correct — do not relax it.
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW

        webView.addJavascriptInterface(ClassroomBridge(), "AndroidBridge")

        webView.webChromeClient = object : WebChromeClient() {

            /**
             * plugNmeet calls getUserMedia from inside its iframe. The WebView
             * routes that request here, keyed by the requesting frame's origin.
             *
             * Two rules matter:
             *  - grant ONLY camera/mic, never `request.resources` wholesale
             *    (that would hand over geolocation etc. to any frame that asks);
             *  - grant only to our own origin. The page hosts a cross-origin
             *    plugNmeet iframe, and that iframe's origin must be allowed too
             *    (it is the same site, via nginx `/meet/`), but a third-party
             *    origin must never be able to switch the user's camera on.
             */
            override fun onPermissionRequest(request: PermissionRequest) {
                val wanted = request.resources.filter {
                    it == PermissionRequest.RESOURCE_VIDEO_CAPTURE ||
                        it == PermissionRequest.RESOURCE_AUDIO_CAPTURE
                }
                if (wanted.isEmpty()) {
                    request.deny()
                    return
                }
                if (!isTrustedOrigin(request.origin?.toString())) {
                    Log.w(TAG, "Denied camera/mic to untrusted origin: ${request.origin}")
                    request.deny()
                    return
                }

                // The camera is no longer requested up-front (a student may
                // attend audio-only), so the OS permission is asked for HERE —
                // at the moment the classroom actually turns the camera on. The
                // request is held until the user answers, then granted or
                // denied accordingly.
                val needsCamera = wanted.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                val cameraGranted = ContextCompat.checkSelfPermission(
                    this@MeetingActivity, Manifest.permission.CAMERA
                ) == PackageManager.PERMISSION_GRANTED

                if (needsCamera && !cameraGranted) {
                    Log.i(TAG, "The classroom asked for the camera — requesting the OS permission")
                    pendingPermissionRequest = request
                    pendingPermissionResources = wanted.filterNotNull().toTypedArray()
                    runOnUiThread {
                        requestCameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                    }
                    return
                }

                runOnUiThread { request.grant(wanted.filterNotNull().toTypedArray()) }
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                super.onPermissionRequestCanceled(request)
            }

            /** Fullscreen video inside plugNmeet. */
            override fun onShowCustomView(view: View?, callback: WebChromeClient.CustomViewCallback?) {
                if (customView != null) {
                    callback?.onCustomViewHidden()
                    return
                }
                customView = view
                customViewCallback = callback
                // Reuse the WebView's container so the video truly fills the screen.
                binding.meetingContainer.addView(
                    view,
                    ViewGroup.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                    )
                )
                enterImmersiveMode()
            }

            override fun onHideCustomView() {
                exitCustomView()
            }

            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                if (newProgress >= 90) binding.meetingLoading.visibility = View.GONE
            }

            override fun onConsoleMessage(msg: ConsoleMessage?): Boolean {
                // Surface web-side failures; the classroom is otherwise a black box.
                Log.d(TAG, "web[${msg?.messageLevel()}] ${msg?.message()} @${msg?.sourceId()}:${msg?.lineNumber()}")
                return true
            }
        }

        webView.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                // Seed the session into the WebView BEFORE the app route renders.
                //
                // The LMS keeps its session in localStorage ('token' plus the
                // zustand 'auth-storage' blob). The WebView has its own profile
                // and started with nothing in it, so /dashboard/classes was
                // guarded by ProtectedRoute and redirected to /login — the
                // native user had to sign in a second time, inside the WebView,
                // before any classroom appeared.
                seedSessionAndReload(view, url)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                binding.meetingLoading.visibility = View.GONE
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                // Only surface failures of the main document, not of a sub-resource.
                if (request?.isForMainFrame == true) {
                    binding.meetingLoading.visibility = View.GONE
                    showError(
                        "Could not load the classroom.\n\n" +
                        "Check your connection and that the server URL is correct, then reopen the class."
                    )
                }
            }
        }

        val url = "${sessionManager.serverUrl.trimEnd('/')}/dashboard/classes?id=$classId"
        Log.i(TAG, "Loading classroom: $url")
        webView.loadUrl(url)
    }

    /**
     * Write the native session into the WebView's localStorage, then reload the
     * page so the app's route guards see a signed-in user.
     *
     * The LMS stores its session in two places:
     *   - `token`  — the raw JWT, read by services/api.js on every request
     *   - `auth-storage` — the zustand/persist blob, read by the auth store
     *                 (shape: `{ state: { user, token, isAuthenticated }, version: 0 }`)
     *
     * Both are written here. The reload happens exactly once per Activity; the
     * guard flag stops a loop.
     */
    private fun seedSessionAndReload(view: WebView?, url: String?) {
        if (view == null || url == null) return
        if (sessionSeeded) return
        val token = sessionManager.token
        if (token.isNullOrBlank()) {
            // No native session — the WebView will land on the login page, which
            // is the correct outcome. Nothing to seed.
            return
        }
        sessionSeeded = true

        // Gson, not toString(): the User model is a Kotlin data class, whose
        // toString() is a debug string, not JSON.
        val userJson = try {
            val gson = com.google.gson.Gson()
            val user = sessionManager.currentUser
            org.json.JSONObject().apply {
                put("user", if (user != null) gson.toJsonTree(user) else org.json.JSONObject.NULL)
                put("token", token)
                put("isAuthenticated", true)
            }.toString()
        } catch (e: Exception) {
            Log.w(TAG, "Could not serialise the session user: ${e.message}")
            null
        }

        val js = buildString {
            append("try {")
            append("localStorage.setItem('token', ").append(jsQuote(token)).append(");")
            if (userJson != null) {
                append("localStorage.setItem('auth-storage', ")
                    .append(jsQuote("""{"state":$userJson,"version":0}"""))
                    .append(");")
            }
            append("} catch (e) { console.error('Acadynex: session seed failed', e); }")
        }

        Log.i(TAG, "Seeding the classroom session and reloading")
        view.evaluateJavascript(js) {
            view.post { view.loadUrl(url) }
        }
    }

    /** JSON-encode a string as a JavaScript literal. */
    private fun jsQuote(value: String): String =
        org.json.JSONObject.quote(value)

    private fun exitCustomView() {
        val view = customView ?: return
        binding.meetingContainer.removeView(view)
        customView = null
        customViewCallback?.onCustomViewHidden()
        customViewCallback = null
        leaveImmersiveMode()
    }

    /**
     * Fullscreen video needs the system bars hidden. Uses the modern
     * WindowInsetsController on API 30+ and the legacy flags below that.
     */
    private fun enterImmersiveMode() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false)
            window.insetsController?.let {
                it.hide(android.view.WindowInsets.Type.systemBars())
                it.systemBarsBehavior =
                    android.view.WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            }
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = LEGACY_FULLSCREEN_FLAGS
        }
    }

    private fun leaveImmersiveMode() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(true)
            window.insetsController?.show(android.view.WindowInsets.Type.systemBars())
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_VISIBLE
        }
    }

    /**
     * Is this frame's origin ours?
     *
     * The classroom page is served from the configured server, and the plugNmeet
     * client is served from the same origin under `/meet/`, so comparing against
     * the configured server's host covers both. Anything else is refused.
     *
     * Both sides are compared by EFFECTIVE port (443 for https, 80 for http):
     * `Uri.parse("https://h").port` is -1 while `Uri.parse("https://h:443").port`
     * is 443, so a server URL written with an explicit `:443` used to reject the
     * legitimate classroom frame and deny camera/mic.
     */
    private fun isTrustedOrigin(origin: String?): Boolean {
        val raw = origin?.takeIf { it.isNotBlank() } ?: return false
        return try {
            val uri = Uri.parse(raw)
            val expected = Uri.parse(sessionManager.serverUrl.trimEnd('/'))
            val hostMatches = uri.host != null && uri.host == expected.host
            val portMatches = effectivePort(uri) == effectivePort(expected)
            hostMatches && portMatches
        } catch (e: Exception) {
            Log.w(TAG, "Could not parse permission origin '$raw': ${e.message}")
            false
        }
    }

    /** The port a URI actually resolves to, with the scheme's default filled in. */
    private fun effectivePort(uri: Uri): Int {
        if (uri.port != -1) return uri.port
        return when (uri.scheme?.lowercase()) {
            "https", "wss" -> 443
            "http", "ws" -> 80
            else -> -1
        }
    }

    // ── Controls ──────────────────────────────────────────────────────────────

    private fun setupControls() {
        binding.btnLeaveClass.setOnClickListener { handleLeaveOrEnd() }

        binding.btnEndClass.visibility = if (isModerator) View.VISIBLE else View.GONE
        binding.btnEndClass.setOnClickListener { confirmEndClass() }
    }

    private fun setupBackHandling() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    customView != null -> exitCustomView()
                    binding.webViewMeeting.canGoBack() -> binding.webViewMeeting.goBack()
                    else -> {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                    }
                }
            }
        })
    }

    private fun confirmEndClass() {
        AlertDialog.Builder(this)
            .setTitle("End class for everyone?")
            .setMessage(
                "This disconnects every student, stops the recording, and applies the " +
                "normal end-of-class credit deduction."
            )
            .setPositiveButton("End class") { _, _ ->
                lifecycleScope.launch {
                    try {
                        ApiClient.getService(this@MeetingActivity).endClass(classId)
                        Toast.makeText(
                            this@MeetingActivity,
                            "Class ended for everyone",
                            Toast.LENGTH_SHORT
                        ).show()
                    } catch (e: Exception) {
                        Toast.makeText(
                            this@MeetingActivity,
                            "Could not end the class: ${e.message}",
                            Toast.LENGTH_LONG
                        ).show()
                        return@launch
                    }
                    finish()
                }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun handleLeaveOrEnd() {
        if (isModerator) {
            AlertDialog.Builder(this)
                .setTitle("Classroom")
                .setMessage("Leave the room, or end the class for everyone?")
                .setPositiveButton("End for everyone") { _, _ -> confirmEndClass() }
                .setNeutralButton("Leave room") { _, _ -> finish() }
                .setNegativeButton("Cancel", null)
                .show()
        } else {
            AlertDialog.Builder(this)
                .setTitle("Leave classroom")
                .setMessage("Are you sure you want to exit the live class?")
                .setPositiveButton("Leave") { _, _ -> finish() }
                .setNegativeButton("Cancel", null)
                .show()
        }
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    private fun showError(message: String) {
        binding.meetingLoading.visibility = View.GONE
        binding.tvMeetingError.text = message
        binding.tvMeetingError.visibility = View.VISIBLE
        binding.btnLeaveClass.visibility = View.VISIBLE
    }

    override fun onPause() {
        super.onPause()
        // A backgrounded WebView keeps the mic hot.
        //
        // `WebView.onPause()` only pauses JS timers and rendering — it does NOT
        // stop the getUserMedia tracks. The mic stayed open, the student stayed
        // present in the room (so attendance rows were written for a session
        // they were not in) and the battery drained. The tracks are stopped
        // explicitly.
        if (::binding.isInitialized) {
            stopMediaTracks()
            binding.webViewMeeting.onPause()
        }
        restoreAudioMode()
    }

    override fun onResume() {
        super.onResume()
        // Route the call as a communication stream. Without this, WebRTC audio
        // is treated as media: it plays at media volume, the volume keys
        // control the wrong stream, and the mic is not routed as a
        // communication source on a handset.
        useCommunicationAudioMode()
        if (::binding.isInitialized) binding.webViewMeeting.onResume()
    }

    /** Stop every camera/microphone track the classroom opened. */
    private fun stopMediaTracks() {
        try {
            binding.webViewMeeting.evaluateJavascript(
                "try{" +
                    "document.querySelectorAll('video').forEach(function(v){" +
                    "if(v.srcObject){v.srcObject.getTracks().forEach(function(t){t.stop();});}" +
                    "});" +
                    "if(window.__acadynexMute){window.__acadynexMute(true);}" +
                "}catch(e){}"
            ) { }
        } catch (e: Exception) {
            Log.w(TAG, "Could not stop the media tracks: ${e.message}")
        }
    }

    private fun useCommunicationAudioMode() {
        try {
            val am = getSystemService(AudioManager::class.java) ?: return
            am.mode = AudioManager.MODE_IN_COMMUNICATION
            val speaker = am.getStreamVolume(AudioManager.STREAM_VOICE_CALL)
            if (speaker == 0) {
                am.setStreamVolume(
                    AudioManager.STREAM_VOICE_CALL,
                    (am.getStreamMaxVolume(AudioManager.STREAM_VOICE_CALL) * 0.5).toInt(),
                    0
                )
            }
        } catch (e: Exception) {
            Log.w(TAG, "Could not switch to the communication audio mode: ${e.message}")
        }
    }

    private fun restoreAudioMode() {
        try {
            getSystemService(AudioManager::class.java)?.mode = AudioManager.MODE_NORMAL
        } catch (e: Exception) {
            Log.w(TAG, "Could not restore the audio mode: ${e.message}")
        }
    }

    override fun onDestroy() {
        exitCustomView()
        if (::binding.isInitialized) {
            binding.webViewMeeting.apply {
                stopLoading()
                loadUrl("about:blank")
                removeJavascriptInterface("AndroidBridge")
                destroy()
            }
        }
        super.onDestroy()
    }

    /**
     * Minimal bridge: the web app uses it to detect that it is running inside the
     * native app (and to hide browser-only affordances such as the floating
     * back button). All meeting controls live inside the plugNmeet iframe, so
     * there is nothing else to proxy.
     */
    inner class ClassroomBridge {
        @JavascriptInterface
        fun isAndroidApp(): Boolean = true

        @JavascriptInterface
        /**
         * The install id, identical to the one the native login sends.
         *
         * It used to return the *user id*, which is not a device identifier at
         * all: a login performed inside the WebView would present a different
         * value from the native app, and the server's device lock would refuse
         * the very student who was already signed in.
         */
        fun getDeviceId(): String = sessionManager.deviceId

        /**
         * The device name shown on the admin's device-lock screen.
         *
         * The web login page calls this and falls back to "Android App" when it
         * is missing — so the institute's admin saw "Android App" for every
         * student instead of the handset model, which is the whole point of the
         * device-lock feature.
         */
        @JavascriptInterface
        fun getDeviceName(): String =
            "${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}".trim()

        /**
         * The classroom's live state, pushed from the web app.
         *
         * The web app calls `AndroidBridge.updateClassState(classId, {title,
         * recording, connected})` to drive the native overlay. The method did
         * not exist, so the optional call was a no-op and the native bar never
         * learned the session title or the recording state — the app showed the
         * title it was launched with and nothing else.
         *
         * The argument arrives as a JSON string (the WebView bridge only
         * marshals primitives), so it is parsed here.
         */
        @JavascriptInterface
        fun updateClassState(classId: String?, stateJson: String?) {
            if (stateJson.isNullOrBlank()) return
            try {
                val state = org.json.JSONObject(stateJson)
                val title = state.optString("title")
                val recording = state.optBoolean("recording")
                val connected = state.optBoolean("connected")

                // The bridge is called on the WebView's JavaBridge thread, so
                // the UI must be touched on the main thread.
                this@MeetingActivity.runOnUiThread {
                    if (!this@MeetingActivity::binding.isInitialized) return@runOnUiThread
                    if (title.isNotBlank()) this@MeetingActivity.binding.tvMeetingTitle.text = title
                    this@MeetingActivity.binding.tvMeetingSubtitle.text = when {
                        !connected -> "Reconnecting to the classroom…"
                        recording -> "Recording in progress"
                        else -> "Live classroom"
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "Could not read the classroom state from the page: ${e.message}")
            }
        }
    }

    companion object {
        private const val TAG = "MeetingActivity"

        @Suppress("DEPRECATION")
        private val LEGACY_FULLSCREEN_FLAGS: Int =
            View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_FULLSCREEN or
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
    }
}
