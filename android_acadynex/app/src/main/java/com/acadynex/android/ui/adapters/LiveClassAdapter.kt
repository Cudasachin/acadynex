package com.acadynex.android.ui.adapters

import android.view.LayoutInflater
import android.view.ViewGroup
import androidx.recyclerview.widget.RecyclerView
import com.acadynex.android.api.models.LiveClass
import com.acadynex.android.databinding.ItemLiveClassBinding
import java.text.SimpleDateFormat
import java.util.*

class LiveClassAdapter(
    private val isTeacher: Boolean,
    private val onJoinClicked: (LiveClass) -> Unit
) : RecyclerView.Adapter<LiveClassAdapter.ViewHolder>() {

    private var items: List<LiveClass> = emptyList()

    fun submitList(newItems: List<LiveClass>) {
        items = newItems
        notifyDataSetChanged()
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): ViewHolder {
        val binding = ItemLiveClassBinding.inflate(LayoutInflater.from(parent.context), parent, false)
        return ViewHolder(binding)
    }

    override fun onBindViewHolder(holder: ViewHolder, position: Int) {
        holder.bind(items[position])
    }

    override fun getItemCount(): Int = items.size

    inner class ViewHolder(private val binding: ItemLiveClassBinding) : RecyclerView.ViewHolder(binding.root) {
        fun bind(item: LiveClass) {
            binding.tvBatchName.text = item.batchName ?: "COHORT"
            binding.tvDurationChip.text = "${item.duration} mins"
            binding.tvClassTitle.text = item.title

            binding.tvScheduledTime.text = formatIST(item.scheduledAt)

            val isLive = item.status.equals("live", ignoreCase = true)
            if (isLive) {
                binding.btnAction.text = if (isTeacher) "Enter Classroom →" else "Join Classroom Now →"
                binding.btnAction.isEnabled = true
            } else {
                binding.btnAction.text = if (isTeacher) "Launch Session" else "Waiting for Teacher"
                binding.btnAction.isEnabled = isTeacher
            }

            binding.btnAction.setOnClickListener {
                onJoinClicked(item)
            }
        }

        private fun formatIST(dateStr: String?): String {
            if (dateStr.isNullOrBlank()) return "—"
            return try {
                val inputFormat = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.getDefault())
                val outputFormat = SimpleDateFormat("MMM dd, yyyy • hh:mm a 'IST'", Locale.getDefault())
                outputFormat.timeZone = TimeZone.getTimeZone("Asia/Kolkata")
                val date = inputFormat.parse(dateStr.take(19)) ?: Date()
                outputFormat.format(date)
            } catch (e: Exception) {
                dateStr
            }
        }
    }
}
