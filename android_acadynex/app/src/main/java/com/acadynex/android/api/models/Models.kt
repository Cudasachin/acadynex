package com.acadynex.android.api.models

import com.google.gson.annotations.SerializedName
import java.io.Serializable

data class User(
    val id: Long,
    val name: String,
    val email: String?,
    val phone: String?,
    val role: String,
    @SerializedName("avatar_url") val avatarUrl: String? = null
) : Serializable

data class LoginRequest(
    // The API has always accepted `email`/`device_name`; the app sent
    // `identifier`/`device_info`, so every Android login was a 400 before it
    // reached credential checking.
    val email: String,
    val password: String,
    @SerializedName("device_id") val deviceId: String? = null,
    @SerializedName("device_name") val deviceName: String? = null
)

data class AuthResponse(
    val token: String?,
    val user: User?,
    val error: String? = null,
    val message: String? = null
)

data class LiveClass(
    val id: Long,
    @SerializedName("batch_id") val batchId: Long?,
    @SerializedName("batch_name") val batchName: String?,
    val title: String,
    val description: String?,
    @SerializedName("scheduled_at") val scheduledAt: String,
    val duration: Int = 60,
    val status: String,
    @SerializedName("is_backlog") val isBacklog: Boolean = false,
    @SerializedName("is_english_class") val isEnglishClass: Boolean = false,
    @SerializedName("instructor_name") val instructorName: String? = null,
    @SerializedName("actual_duration_minutes") val actualDurationMinutes: Int? = null
) : Serializable

data class ClassesResponse(
    val classes: List<LiveClass> = emptyList()
)

data class JoinClassResponse(
    @SerializedName("mediasoup_room_id") val mediasoupRoomId: String? = null,
    @SerializedName("joinUrl") val joinUrl: String? = null,
    val token: String? = null,
    @SerializedName("is_moderator") val isModerator: Boolean = false,
    val error: String? = null
)

data class Batch(
    val id: Long,
    val name: String,
    val language: String?,
    val level: String?,
    @SerializedName("instructor_name") val instructorName: String? = null,
    @SerializedName("student_count") val studentCount: Int = 0
) : Serializable

data class BatchesResponse(
    val batches: List<Batch> = emptyList()
)
