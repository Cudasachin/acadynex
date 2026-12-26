package com.acadynex.android.ui

import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.acadynex.android.api.ApiClient
import com.acadynex.android.api.models.LoginRequest
import com.acadynex.android.databinding.ActivityLoginBinding
import com.acadynex.android.storage.SessionManager
import kotlinx.coroutines.launch

class LoginActivity : AppCompatActivity() {

    private lateinit var binding: ActivityLoginBinding
    private lateinit var sessionManager: SessionManager

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityLoginBinding.inflate(layoutInflater)
        setContentView(binding.root)

        sessionManager = SessionManager.getInstance(this)

        binding.tvServerConfig.setOnClickListener {
            if (binding.etServerUrl.visibility == View.VISIBLE) {
                binding.etServerUrl.visibility = View.GONE
            } else {
                binding.etServerUrl.visibility = View.VISIBLE
                binding.etServerUrl.setText(sessionManager.serverUrl)
            }
        }

        binding.btnLogin.setOnClickListener {
            performLogin()
        }
    }

    private fun performLogin() {
        val identifier = binding.etIdentifier.text.toString().trim()
        val password = binding.etPassword.text.toString().trim()

        if (identifier.isBlank()) {
            binding.etIdentifier.error = "Please enter your email or phone"
            return
        }
        if (password.isBlank()) {
            binding.etPassword.error = "Please enter your password"
            return
        }

        // Only persist the override when the server field is actually open: the
        // hidden field still holds its XML default, which must not overwrite a
        // previously saved custom host on the next login.
        if (binding.etServerUrl.visibility == View.VISIBLE) {
            val serverUrl = binding.etServerUrl.text.toString().trim()
            if (serverUrl.isNotBlank() && serverUrl != sessionManager.serverUrl) {
                sessionManager.serverUrl = serverUrl
            }
        }

        binding.progressBar.visibility = View.VISIBLE
        binding.btnLogin.isEnabled = false

        lifecycleScope.launch {
            try {
                val api = ApiClient.getService(this@LoginActivity)
                val response = api.login(
                    LoginRequest(
                        email = identifier,
                        password = password,
                        deviceId = sessionManager.deviceId,
                        deviceName = "${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL} (Android ${android.os.Build.VERSION.RELEASE})"
                    )
                )

                binding.progressBar.visibility = View.GONE
                binding.btnLogin.isEnabled = true

                if (response.isSuccessful && response.body() != null) {
                    val auth = response.body()!!
                    if (!auth.token.isNullOrBlank() && auth.user != null) {
                        sessionManager.token = auth.token
                        sessionManager.currentUser = auth.user
                        Toast.makeText(this@LoginActivity, "Welcome back, ${auth.user.name}!", Toast.LENGTH_SHORT).show()
                        startActivity(Intent(this@LoginActivity, DashboardActivity::class.java))
                        finish()
                    } else {
                        Toast.makeText(this@LoginActivity, auth.error ?: "Invalid credentials", Toast.LENGTH_LONG).show()
                    }
                } else {
                    val err = response.errorBody()?.string() ?: "Login failed (${response.code()})"
                    Toast.makeText(this@LoginActivity, err, Toast.LENGTH_LONG).show()
                }
            } catch (e: Exception) {
                binding.progressBar.visibility = View.GONE
                binding.btnLogin.isEnabled = true
                Toast.makeText(this@LoginActivity, "Connection error: ${e.localizedMessage}", Toast.LENGTH_LONG).show()
            }
        }
    }
}
