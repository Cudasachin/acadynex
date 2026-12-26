package com.acadynex.android.ui

import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import com.acadynex.android.api.ApiClient
import com.acadynex.android.api.models.LiveClass
import com.acadynex.android.databinding.ActivityDashboardBinding
import com.acadynex.android.storage.SessionManager
import com.acadynex.android.ui.adapters.BatchAdapter
import com.acadynex.android.ui.adapters.LiveClassAdapter
import kotlinx.coroutines.launch

class DashboardActivity : AppCompatActivity() {

    private lateinit var binding: ActivityDashboardBinding
    private lateinit var sessionManager: SessionManager
    private lateinit var liveClassAdapter: LiveClassAdapter
    private lateinit var batchAdapter: BatchAdapter

    private var activeLiveClass: LiveClass? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityDashboardBinding.inflate(layoutInflater)
        setContentView(binding.root)

        sessionManager = SessionManager.getInstance(this)
        if (!sessionManager.isLoggedIn) {
            startActivity(Intent(this, LoginActivity::class.java))
            finish()
            return
        }

        setupUI()
        setupRecyclerViews()
        loadData()
    }

    override fun onResume() {
        super.onResume()
        loadData()
    }

    private fun setupUI() {
        val user = sessionManager.currentUser
        binding.tvGreeting.text = "Hello, ${user?.name?.split(" ")?.firstOrNull() ?: "Student"}!"
        binding.tvUserName.text = user?.name ?: "User"
        binding.tvRoleBadge.text = (user?.role ?: "STUDENT").uppercase()

        binding.btnLogout.setOnClickListener {
            AlertDialog.Builder(this)
                .setTitle("Sign Out")
                .setMessage("Are you sure you want to sign out of Acadynex?")
                .setPositiveButton("Sign Out") { _, _ ->
                    sessionManager.clear()
                    startActivity(Intent(this, LoginActivity::class.java))
                    finish()
                }
                .setNegativeButton("Cancel", null)
                .show()
        }

        binding.swipeRefresh.setOnRefreshListener {
            loadData()
        }

        binding.btnJoinLive.setOnClickListener {
            activeLiveClass?.let { startMeeting(it) }
        }

        binding.btnEndLive.setOnClickListener {
            activeLiveClass?.let { endMeeting(it) }
        }
    }

    private fun setupRecyclerViews() {
        val isTeacher = sessionManager.isTeacher
        liveClassAdapter = LiveClassAdapter(isTeacher) { selectedClass ->
            startMeeting(selectedClass)
        }
        binding.rvUpcomingClasses.layoutManager = LinearLayoutManager(this)
        binding.rvUpcomingClasses.adapter = liveClassAdapter

        batchAdapter = BatchAdapter()
        binding.rvBatches.layoutManager = LinearLayoutManager(this)
        binding.rvBatches.adapter = batchAdapter
    }

    private fun loadData() {
        binding.swipeRefresh.isRefreshing = true
        lifecycleScope.launch {
            try {
                val api = ApiClient.getService(this@DashboardActivity)
                val isTeacher = sessionManager.isTeacher
                val userId = sessionManager.currentUser?.id ?: 0L

                val classesRes = if (isTeacher) api.getTeacherClasses() else api.getStudentClasses()
                val batchesRes = if (isTeacher) api.getTeacherBatches(userId) else api.getStudentBatches(userId)

                binding.swipeRefresh.isRefreshing = false

                if (classesRes.isSuccessful && classesRes.body() != null) {
                    val all = classesRes.body()!!.classes
                    val live = all.firstOrNull { it.status.equals("live", ignoreCase = true) }
                    val upcoming = all.filter { !it.status.equals("live", ignoreCase = true) && !it.status.equals("completed", ignoreCase = true) && !it.status.equals("cancelled", ignoreCase = true) }

                    activeLiveClass = live
                    if (live != null) {
                        binding.cardLiveSession.visibility = View.VISIBLE
                        binding.tvLiveBatchTag.text = live.batchName ?: "COHORT SESSION"
                        binding.tvLiveTitle.text = live.title
                        binding.tvLiveTime.text = "${live.duration} mins duration • Live Stream Ready"

                        binding.btnJoinLive.text = if (isTeacher) "Enter Classroom →" else "Join Classroom Now →"
                        binding.btnEndLive.visibility = if (isTeacher) View.VISIBLE else View.GONE
                    } else {
                        binding.cardLiveSession.visibility = View.GONE
                    }

                    liveClassAdapter.submitList(upcoming)
                    binding.tvEmptyUpcoming.visibility = if (upcoming.isEmpty()) View.VISIBLE else View.GONE
                }

                if (batchesRes.isSuccessful && batchesRes.body() != null) {
                    val batches = batchesRes.body()!!.batches
                    batchAdapter.submitList(batches)
                    binding.tvEmptyBatches.visibility = if (batches.isEmpty()) View.VISIBLE else View.GONE
                }

            } catch (e: Exception) {
                binding.swipeRefresh.isRefreshing = false
                Toast.makeText(this@DashboardActivity, "Failed to refresh: ${e.localizedMessage}", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun startMeeting(liveClass: LiveClass) {
        lifecycleScope.launch {
            try {
                val api = ApiClient.getService(this@DashboardActivity)
                val res = api.joinClass(liveClass.id)
                if (res.isSuccessful && res.body() != null) {
                    val data = res.body()!!
                    val intent = Intent(this@DashboardActivity, MeetingActivity::class.java).apply {
                        putExtra("class_id", liveClass.id)
                        putExtra("class_title", liveClass.title)
                        putExtra("batch_id", liveClass.batchId ?: 0L)
                        putExtra("batch_name", liveClass.batchName ?: "Cohort")
                        // The classroom is hosted by the LMS page, which embeds
                        // plugNmeet. We deliberately do NOT pass join_url: the LMS
                        // mints a fresh short-lived token server-side, so a token
                        // captured here would be stale by the time the WebView loads.
                        putExtra("is_moderator", data.isModerator || sessionManager.isTeacher)
                    }
                    startActivity(intent)
                } else {
                    Toast.makeText(this@DashboardActivity, "Cannot join meeting: ${res.code()}", Toast.LENGTH_SHORT).show()
                }
            } catch (e: Exception) {
                Toast.makeText(this@DashboardActivity, "Join error: ${e.localizedMessage}", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun endMeeting(liveClass: LiveClass) {
        AlertDialog.Builder(this)
            .setTitle("End Live Class")
            .setMessage("Are you sure you want to end \"${liveClass.title}\" for all participants?")
            .setPositiveButton("End Class") { _, _ ->
                lifecycleScope.launch {
                    try {
                        val api = ApiClient.getService(this@DashboardActivity)
                        api.endClass(liveClass.id)
                        Toast.makeText(this@DashboardActivity, "Class ended successfully", Toast.LENGTH_SHORT).show()
                        loadData()
                    } catch (e: Exception) {
                        Toast.makeText(this@DashboardActivity, "Failed to end class: ${e.localizedMessage}", Toast.LENGTH_SHORT).show()
                    }
                }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }
}
