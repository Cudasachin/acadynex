package com.acadynex.android.api

import com.acadynex.android.api.models.*
import retrofit2.Response
import retrofit2.http.*

interface ApiService {

    @POST("auth/login")
    suspend fun login(@Body request: LoginRequest): Response<AuthResponse>

    @GET("auth/me")
    suspend fun getMe(): Response<AuthResponse>

    @GET("live-classes/my-classes")
    suspend fun getStudentClasses(): Response<ClassesResponse>

    @GET("live-classes/teacher-classes")
    suspend fun getTeacherClasses(): Response<ClassesResponse>

    @POST("live-classes/{id}/join")
    suspend fun joinClass(@Path("id") id: Long, @Body empty: Map<String, String> = emptyMap()): Response<JoinClassResponse>

    @POST("live-classes/{id}/end")
    suspend fun endClass(@Path("id") id: Long, @Body empty: Map<String, String> = emptyMap()): Response<Map<String, Any>>

    @GET("batches/student/{studentId}/batches")
    suspend fun getStudentBatches(@Path("studentId") studentId: Long): Response<BatchesResponse>

    @GET("batches/teacher/{teacherId}/batches")
    suspend fun getTeacherBatches(@Path("teacherId") teacherId: Long): Response<BatchesResponse>
}
