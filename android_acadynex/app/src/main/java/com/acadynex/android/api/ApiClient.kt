package com.acadynex.android.api

import android.content.Context
import com.acadynex.android.BuildConfig
import com.acadynex.android.storage.SessionManager
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.logging.HttpLoggingInterceptor
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory
import java.util.concurrent.TimeUnit

object ApiClient {

    private var retrofit: Retrofit? = null
    private var currentBaseUrl: String? = null

    private class AuthInterceptor(private val context: Context) : Interceptor {
        override fun intercept(chain: Interceptor.Chain): Response {
            val sessionManager = SessionManager.getInstance(context)
            val requestBuilder = chain.request().newBuilder()

            sessionManager.token?.let { token ->
                if (token.isNotBlank()) {
                    requestBuilder.addHeader("Authorization", "Bearer $token")
                }
            }

            requestBuilder.addHeader("Accept", "application/json")
            requestBuilder.addHeader("User-Agent", "Acadynex-Android-Native/2.0")

            return chain.proceed(requestBuilder.build())
        }
    }

    fun getService(context: Context): ApiService {
        val sessionManager = SessionManager.getInstance(context)
        val baseUrl = (sessionManager.serverUrl.trimEnd('/') + "/api/").trim()

        if (retrofit == null || currentBaseUrl != baseUrl) {
            currentBaseUrl = baseUrl

            // Never log bodies in a release build: responses carry the JWT, the
            // user's name/email and the session payload, and logcat is readable
            // by other apps on older Android versions and by anyone with adb.
            // BASIC in release keeps the request line and status only.
            val logging = HttpLoggingInterceptor().apply {
                level = if (BuildConfig.DEBUG) {
                    HttpLoggingInterceptor.Level.BODY
                } else {
                    HttpLoggingInterceptor.Level.BASIC
                }
                // Belt and braces: redact the header even if the level changes.
                redactHeader("Authorization")
            }

            val okHttpClient = OkHttpClient.Builder()
                .addInterceptor(AuthInterceptor(context))
                .addInterceptor(logging)
                .connectTimeout(30, TimeUnit.SECONDS)
                .readTimeout(30, TimeUnit.SECONDS)
                .writeTimeout(30, TimeUnit.SECONDS)
                .build()

            retrofit = Retrofit.Builder()
                .baseUrl(baseUrl)
                .client(okHttpClient)
                .addConverterFactory(GsonConverterFactory.create())
                .build()
        }

        return retrofit!!.create(ApiService::class.java)
    }
}
