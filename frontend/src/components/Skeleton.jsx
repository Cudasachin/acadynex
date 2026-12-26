/**
 * Skeleton loader components.
 *
 * These replace blank screens while data is loading, giving users the
 * perception that the page is already rendering. Research consistently shows
 * skeleton screens feel faster than spinners even when load time is identical.
 *
 * Usage:
 *   <SkeletonLine />                    — single text line
 *   <SkeletonCard />                    — card-shaped block
 *   <SkeletonTable rows={5} cols={4} /> — table rows
 *   <SkeletonDashboard />               — full dashboard layout
 */

// Base shimmer animation class — reused by all skeleton shapes
const pulse = 'shimmer bg-tile rounded';

/** Single line of text */
export function SkeletonLine({ width = 'w-full', height = 'h-4', className = '' }) {
  return <div className={`${pulse} ${width} ${height} ${className}`} />;
}

/** Avatar / icon circle */
export function SkeletonCircle({ size = 'w-10 h-10' }) {
  return <div className={`${pulse} rounded-full ${size}`} />;
}

/** Generic card block */
export function SkeletonCard({ className = '' }) {
  return (
    <div className={`bg-card rounded-card p-5 shadow-e-card border border-hair ${className}`}>
      <div className="flex items-center gap-3 mb-4">
        <SkeletonCircle size="w-10 h-10" />
        <div className="flex-1 space-y-2">
          <SkeletonLine width="w-1/2" height="h-4" />
          <SkeletonLine width="w-1/3" height="h-3" />
        </div>
      </div>
      <div className="space-y-2">
        <SkeletonLine height="h-3" />
        <SkeletonLine width="w-4/5" height="h-3" />
        <SkeletonLine width="w-3/5" height="h-3" />
      </div>
    </div>
  );
}

/** Table rows skeleton */
export function SkeletonTable({ rows = 5, cols = 4 }) {
  const gridStyle = { gridTemplateColumns: `repeat(${cols}, 1fr)` };
  return (
    <div>
      {/* Header — the settled `DataGrid` header is py-2.5 over a micro label. */}
      <div className="grid h-8 items-center gap-4 border-b border-hair" style={gridStyle}>
        {Array.from({ length: cols }).map((_, i) => (
          <SkeletonLine key={i} height="h-3" width="w-3/4" />
        ))}
      </div>
      {/* Rows — h-14 (56px) is the settled default row height, and the first
          column is an identity cell, which is two lines, not one. */}
      {Array.from({ length: rows }).map((_, rowIdx) => (
        <div
          key={rowIdx}
          className="grid h-14 items-center gap-4 border-b border-hair/60"
          style={gridStyle}
        >
          {Array.from({ length: cols }).map((_, colIdx) => (
            colIdx === 0 ? (
              <div key={colIdx} className="min-w-0 space-y-1.5">
                <SkeletonLine height="h-3.5" width="w-2/3" />
                <SkeletonLine height="h-3" width="w-1/2" />
              </div>
            ) : (
              <SkeletonLine key={colIdx} height="h-3.5" width="w-2/3" />
            )
          ))}
        </div>
      ))}
    </div>
  );
}

/** Dashboard page skeleton — matches the general layout of student/teacher/admin dashboards */
export function SkeletonDashboard() {
  return (
    <div className="space-y-6">
      {/* Page title */}
      <div className="space-y-2">
        <div className={`${pulse} h-7 w-48`} />
        <div className={`${pulse} h-4 w-72`} />
      </div>
      {/* Stat band — one hairline-divided card, cells padded like StatBand
          (px-5 py-4: a micro eyebrow over a stat number), so the settled band
          lands on the same height instead of pushing the page down. */}
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-card border border-hair bg-hair shadow-e-card md:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="space-y-2 bg-card px-5 py-4">
            <div className={`${pulse} h-3 w-24`} />
            <div className={`${pulse} h-7 w-16`} />
          </div>
        ))}
      </div>
      {/* Content cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <SkeletonCard key={i} />
        ))}
      </div>
    </div>
  );
}

/** List page skeleton — for pages like AdminUsersPage, AdminBatchesPage */
export function SkeletonListPage({ rows = 6 }) {
  return (
    <div className="space-y-4">
      {/* Header + search bar */}
      <div className="flex items-center justify-between">
        <div className={`${pulse} h-7 w-40`} />
        <div className={`${pulse} h-9 w-48 rounded-inner`} />
      </div>
      {/* Filter row */}
      <div className="flex gap-3">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className={`${pulse} h-9 w-28 rounded-inner`} />
        ))}
      </div>
      {/* Table */}
      <div className="bg-card rounded-card p-5 shadow-e-card border border-hair">
        <SkeletonTable rows={rows} cols={4} />
      </div>
    </div>
  );
}
