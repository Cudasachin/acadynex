package com.acadynex.android.storage

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKeys
import com.acadynex.android.api.models.User
import com.google.gson.Gson

class SessionManager(context: Context) {
    private val prefs: SharedPreferences = openPrefs(context.applicationContext)
    private val gson = Gson()

    companion object {
        private const val TAG = "SessionManager"
        private const val PREFS_NAME = "acadynex_session"
        private const val ENCRYPTED_PREFS_NAME = "acadynex_session_enc"
        // The pre-Acadynex EduSuite preferences name, kept so an in-place
        // upgrade can carry the session over. The Acadynex applicationId is
        // new, so a fresh install only pays one empty-map check for it.
        private const val LEGACY_PREFS_NAME = "edusuite_session"
        private const val KEY_TOKEN = "jwt_token"
        private const val KEY_USER = "user_json"
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_DEVICE_ID = "device_id"
        private const val DEFAULT_SERVER_URL = "https://acadynex.vita-m.com"

        /**
         * Encrypted storage first (JWT + user + device id at rest), plaintext
         * only when the keystore is unusable — a broken keystore must degrade
         * the app, not brick sign-in for a student before class. The fallback
         * is logged loudly so it shows up in any bug report.
         */
        private fun openPrefs(context: Context): SharedPreferences {
            migrateLegacyPrefs(context)
            return try {
                // security-crypto 1.0.0 (stable) signatures: the MasterKey
                // builder and the reordered create() only exist in 1.1.0-alpha.
                val masterKeyAlias = MasterKeys.getOrCreate(MasterKeys.AES256_GCM_SPEC)
                val encrypted = EncryptedSharedPreferences.create(
                    ENCRYPTED_PREFS_NAME,
                    masterKeyAlias,
                    context,
                    EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                    EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
                )
                migratePlaintextToEncrypted(context, encrypted)
                encrypted
            } catch (e: Exception) {
                Log.w(TAG, "Encrypted prefs unavailable, using plaintext session storage", e)
                context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            }
        }

        /**
         * One-time move from the old plaintext file into the encrypted one.
         * Runs only when the encrypted file is still empty, so it never
         * overwrites a newer session; the plaintext is wiped afterwards so the
         * JWT does not linger in two places.
         */
        private fun migratePlaintextToEncrypted(context: Context, encrypted: SharedPreferences) {
            try {
                if (encrypted.all.isNotEmpty()) return
                val plain = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                if (plain.all.isEmpty()) return
                val edit = encrypted.edit()
                for ((k, v) in plain.all) {
                    when (v) {
                        is String -> edit.putString(k, v)
                        is Boolean -> edit.putBoolean(k, v)
                        is Int -> edit.putInt(k, v)
                        is Long -> edit.putLong(k, v)
                        is Float -> edit.putFloat(k, v)
                        is Set<*> -> edit.putStringSet(k, @Suppress("UNCHECKED_CAST") (v as Set<String>))
                    }
                }
                if (edit.commit()) plain.edit().clear().apply()
            } catch (e: Exception) {
                Log.w(TAG, "Plaintext session migration failed; signing in again resolves it", e)
            }
        }

        /**
         * One-time copy from the legacy EduSuite preferences file, so an in-place
         * upgrade keeps the JWT, user and device id instead of logging the user
         * out. The Acadynex applicationId is new, so a fresh install simply pays
         * one empty-map check here.
         */
        private fun migrateLegacyPrefs(context: Context) {
            try {
                val fresh = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                if (fresh.all.isNotEmpty()) return
                val legacy = context.getSharedPreferences(LEGACY_PREFS_NAME, Context.MODE_PRIVATE)
                if (legacy.all.isEmpty()) return
                val edit = fresh.edit()
                for ((k, v) in legacy.all) {
                    when (v) {
                        is String -> edit.putString(k, v)
                        is Boolean -> edit.putBoolean(k, v)
                        is Int -> edit.putInt(k, v)
                        is Long -> edit.putLong(k, v)
                        is Float -> edit.putFloat(k, v)
                        is Set<*> -> edit.putStringSet(k, @Suppress("UNCHECKED_CAST") (v as Set<String>))
                    }
                }
                if (edit.commit()) legacy.edit().clear().apply()
            } catch (_: Exception) {
                // Best-effort: worst case the user signs in again.
            }
        }

        @Volatile
        private var instance: SessionManager? = null

        fun getInstance(context: Context): SessionManager {
            return instance ?: synchronized(this) {
                instance ?: SessionManager(context.applicationContext).also { instance = it }
            }
        }
    }

    /**
     * A stable, per-install identifier for this app installation.
     *
     * The server locks a student account to the first `device_id` it sees and
     * refuses every later login from a different one. It used to send
     * `"android_" + Build.MODEL`, which is identical on every handset of the
     * same model — so one student's lock did not protect them, and a student
     * who changed phone was locked out of their own account. A random id
     * generated once and kept in the app's private storage is what the control
     * actually needs.
     */
    val deviceId: String
        get() {
            prefs.getString(KEY_DEVICE_ID, null)?.let { return it }
            val generated = "android_" + java.util.UUID.randomUUID().toString()
            prefs.edit().putString(KEY_DEVICE_ID, generated).apply()
            return generated
        }

    var token: String?
        get() = prefs.getString(KEY_TOKEN, null)
        set(value) = prefs.edit().putString(KEY_TOKEN, value).apply()

    var currentUser: User?
        get() {
            val json = prefs.getString(KEY_USER, null) ?: return null
            return try {
                gson.fromJson(json, User::class.java)
            } catch (e: Exception) {
                null
            }
        }
        set(value) {
            if (value == null) {
                prefs.edit().remove(KEY_USER).apply()
            } else {
                prefs.edit().putString(KEY_USER, gson.toJson(value)).apply()
            }
        }

    var serverUrl: String
        get() = prefs.getString(KEY_SERVER_URL, DEFAULT_SERVER_URL) ?: DEFAULT_SERVER_URL
        set(value) = prefs.edit().putString(KEY_SERVER_URL, value).apply()

    val isLoggedIn: Boolean
        get() = !token.isNullOrBlank() && currentUser != null

    val isTeacher: Boolean
        get() = currentUser?.role.equals("teacher", ignoreCase = true) || currentUser?.role.equals("instructor", ignoreCase = true) || currentUser?.role.equals("admin", ignoreCase = true)

    fun clear() {
        prefs.edit().clear().apply()
    }
}
