package com.acadynex.android.ui.adapters

import android.view.LayoutInflater
import android.view.ViewGroup
import androidx.recyclerview.widget.RecyclerView
import com.acadynex.android.api.models.Batch
import com.acadynex.android.databinding.ItemBatchBinding

class BatchAdapter : RecyclerView.Adapter<BatchAdapter.ViewHolder>() {

    private var items: List<Batch> = emptyList()

    fun submitList(newItems: List<Batch>) {
        items = newItems
        notifyDataSetChanged()
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): ViewHolder {
        val binding = ItemBatchBinding.inflate(LayoutInflater.from(parent.context), parent, false)
        return ViewHolder(binding)
    }

    override fun onBindViewHolder(holder: ViewHolder, position: Int) {
        holder.bind(items[position])
    }

    override fun getItemCount(): Int = items.size

    inner class ViewHolder(private val binding: ItemBatchBinding) : RecyclerView.ViewHolder(binding.root) {
        fun bind(item: Batch) {
            binding.tvBatchTitle.text = item.name
            val lang = item.language ?: "General"
            val level = if (!item.level.isNullOrBlank()) " • ${item.level}" else ""
            val count = if (item.studentCount > 0) " • ${item.studentCount} Students" else ""
            binding.tvBatchSubtitle.text = "$lang$level$count"
        }
    }
}
