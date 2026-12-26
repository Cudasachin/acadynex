# =============================================================================
# ProGuard / R8 rules
# =============================================================================
# buildTypes.release currently sets isMinifyEnabled = false, so this file is not
# consumed yet. It exists because build.gradle.kts already references it — the
# build failed from the missing file as soon as minification was switched on.
#
# The rules below are the ones that actually matter for this app: everything
# reached only through reflection or the JS bridge is silently stripped by R8
# otherwise, and the failure mode is a runtime crash or a dead
# `window.AndroidBridge` rather than a build error.
# =============================================================================

# ── Kotlin metadata ──────────────────────────────────────────────────────────
-keepattributes *Annotation*, InnerClasses, Signature, EnclosingMethod

# ── Gson: model fields are populated reflectively ────────────────────────────
# ApiClient parses every response with Gson into the classes in api/models.
# Without this, R8 renames the fields and Gson silently deserialises nulls.
-keepclassmembers,allowobfuscation class com.acadynex.android.api.models.** {
    <fields>;
    <init>();
}
-keep class com.google.gson.reflect.TypeToken { *; }
-keep class * extends com.google.gson.reflect.TypeToken
-keepclassmembers,allowobfuscation,allowshrinking class com.google.gson.reflect.TypeToken {
    com.google.gson.reflect.TypeToken$*;
}

# ── Retrofit ────────────────────────────────────────────────────────────────
# Generic signatures on suspend functions and @Query/@Path params are read from
# the bytecode, not from source, so R8 cannot see them.
-keepattributes Signature, InnerClasses, EnclosingMethod
-keep,allowobfuscation,allowshrinking interface retrofit2.Call
-keep,allowobfuscation,allowshrinking class retrofit2.Response
-keep,allowobfuscation,allowshrinking class kotlin.coroutines.Continuation
-if interface * { @retrofit2.http.* public *** *(...); }
-keep,allowobfuscation interface <1>

# ── The WebView JS bridge ────────────────────────────────────────────────────
# MeetingActivity.ClassroomBridge is called from JavaScript as
# window.AndroidBridge.isAndroidApp(). R8 cannot see that reference, so the
# class and its @JavascriptInterface methods are removed and the page throws.
-keepclassmembers class com.acadynex.android.ui.MeetingActivity$ClassroomBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.acadynex.android.ui.MeetingActivity$ClassroomBridge { *; }

# ── Views inflated from XML ──────────────────────────────────────────────────
# Layouts reference classes by name only.
-keep public class * extends android.view.View {
    public <init>(android.content.Context);
    public <init>(android.content.Context, android.util.AttributeSet);
    public <init>(android.content.Context, android.util.AttributeSet, int);
}

# ── Keep our diagnostics readable in release ────────────────────────────────
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile
