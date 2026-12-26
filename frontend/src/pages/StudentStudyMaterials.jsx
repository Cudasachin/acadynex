import React, { useState, useEffect } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import DashboardLayout from '../layouts/DashboardLayout';
import MaterialCard from '../components/StudyMaterials/MaterialCard';
import Card from '../components/Card';
import EmptyState from '../components/EmptyState';
import Button from '../components/Button';
import Segmented from '../components/Segmented';
import { FolderIcon, SearchIcon, XIcon } from '../components/Icon';
import { SkeletonListPage } from '../components/Skeleton';
import api from '../services/api';
import { useAuthStore } from '../stores/authStore';

function materialType(material) {
  return String(material.type || material.category || 'file').toLowerCase();
}

function typeLabel(type) {
  return type.replace(/[_-]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function batchIsCompleted(batch) {
  return Boolean(
    batch
    && (
      batch.status === 'completed'
      || (batch.end_date && new Date(batch.end_date) < new Date())
      || (parseFloat(batch.total_units) > 0 && parseFloat(batch.used_units) >= parseFloat(batch.total_units))
    )
  );
}

export default function StudentStudyMaterials() {
  const { batchId: paramBatchId } = useParams();
  const [searchParams] = useSearchParams();
  const focusMaterialId = searchParams.get('material');
  const user = useAuthStore((state) => state.user);
  const navigate = useNavigate();

  const [batches, setBatches] = useState([]);
  const [selectedBatchId, setSelectedBatchId] = useState(paramBatchId || null);
  const [materials, setMaterials] = useState([]);
  const [loadingBatches, setLoadingBatches] = useState(true);
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState('all');
  // Which batch the current `materials` belong to. `loadingMaterials` is derived
  // from this rather than stored: setting a stored flag to `true` at the top of
  // the fetch effect was a synchronous setState (an extra render per batch
  // change), and it could get stuck `true` if the effect was cleaned up before
  // its `finally` ran.
  const [loadedForBatchId, setLoadedForBatchId] = useState(null);
  // Deep links (?material=<id>) may point into a batch other than the default
  // one; this flag makes the one-time batch lookup run at most once.
  const [focusBatchResolved, setFocusBatchResolved] = useState(!focusMaterialId);

  useEffect(() => {
    if (!user?.id) return;
    const fetchBatches = async () => {
      try {
        const res = await api.get(`/batches/student/${user.id}/batches`);
        const list = res.data.batches || [];
        setBatches(list);
        // Functional update: reads the current value without this effect having
        // to close over `selectedBatchId`, which would otherwise force the whole
        // batch list to be refetched every time the selected batch changes.
        setSelectedBatchId((prev) => (prev || (list.length > 0 ? String(list[0].id) : prev)));
      } catch (err) {
        console.error('Failed to load batches:', err);
      } finally {
        setLoadingBatches(false);
      }
    };
    fetchBatches();
  }, [user]);

  // Access state is *derived*, not stored — and it has to be known before the
  // fetch effect. The old code recomputed the same expression inline and then
  // called `setMaterials([])` synchronously for a locked batch; that write was
  // purely defensive, because the render below already branches on `isLocked`
  // before it ever looks at `materials`, so stale rows were never shown anyway.
  const selectedBatch = batches.find(b => String(b.id) === String(selectedBatchId));
  const isCompleted = batchIsCompleted(selectedBatch);
  const isLocked = selectedBatch?.access_status === 'locked' && !selectedBatch?.is_demo_batch && !selectedBatch?.name?.toLowerCase().includes('demo') && !isCompleted;
  const isDeactivated = selectedBatch?.status === 'deactivated';
  const canReadMaterials = !isLocked && !isDeactivated;
  const loadingMaterials =
    !!selectedBatchId && canReadMaterials && loadedForBatchId !== selectedBatchId;

  useEffect(() => {
    if (!selectedBatchId || loadingBatches || !canReadMaterials) return undefined;
    if (loadedForBatchId === selectedBatchId) return undefined;

    let cancelled = false;

    api.get(`/study-materials/batch/${selectedBatchId}`)
      .then((res) => { if (!cancelled) setMaterials(res.data.materials || []); })
      .catch((err) => {
        console.error('Failed to load materials:', err);
        if (!cancelled) setMaterials([]);
      })
      .finally(() => { if (!cancelled) setLoadedForBatchId(selectedBatchId); });

    return () => { cancelled = true; };
  }, [selectedBatchId, loadingBatches, canReadMaterials, loadedForBatchId]);

  // Resolve which batch owns the linked material, then switch to that batch.
  useEffect(() => {
    if (!focusMaterialId || focusBatchResolved || loadingBatches) return undefined;

    if (materials.some((m) => String(m.id) === String(focusMaterialId))) {
      // One-time flag so the deep-link lookup does not refetch on every
      // materials update; it does not feed the fetch itself.
      setFocusBatchResolved(true);
      return undefined;
    }

    let cancelled = false;
    api.get(`/study-materials/${focusMaterialId}`)
      .then((res) => {
        if (cancelled) return;
        const batchId = res.data?.material?.batch_id;
        if (batchId && batches.some((b) => String(b.id) === String(batchId))) {
          setSelectedBatchId(String(batchId));
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setFocusBatchResolved(true);
      });

    return () => { cancelled = true; };
  }, [focusMaterialId, focusBatchResolved, loadingBatches, materials, batches]);

  // Scroll the linked card into view once its batch has rendered.
  useEffect(() => {
    if (!focusMaterialId || loadingMaterials) return;
    document
      .getElementById(`material-${focusMaterialId}`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [focusMaterialId, loadingMaterials, materials]);

  if (loadingBatches) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto">
          <SkeletonListPage rows={4} />
        </div>
      </DashboardLayout>
    );
  }

  // Derived view state only — all hooks stay above the early return.
  const typeCounts = materials.reduce((counts, material) => {
    const type = materialType(material);
    counts[type] = (counts[type] || 0) + 1;
    return counts;
  }, {});
  const typeOptions = [
    { value: 'all', label: 'All', count: materials.length },
    ...Object.entries(typeCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([value, count]) => ({ value, label: typeLabel(value), count })),
  ];
  const searchTerm = query.trim().toLowerCase();
  const filteredMaterials = materials.filter((material) => {
    if (typeFilter !== 'all' && materialType(material) !== typeFilter) return false;
    if (!searchTerm) return true;
    return [
      material.title,
      material.description,
      materialType(material),
      typeLabel(materialType(material)),
      material.author_name,
      material.uploaded_by_name,
      material.batch_name,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(searchTerm);
  });
  const nextBatch = batches.find((batch) => String(batch.id) !== String(selectedBatchId));
  const clearFilters = () => {
    setQuery('');
    setTypeFilter('all');
  };
  const handleBatchChange = (value) => {
    // A cohort switch is navigation, not a reset: the typed search and the
    // type filter survive it. A filter that matches nothing in the new cohort
    // explains itself in the empty copy, and the toolbar's Clear button still
    // resets both when that is what was actually asked for.
    setSelectedBatchId(value);
  };

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* §4.7 Page Header Rhythm */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <p className="text-micro font-bold text-acc uppercase tracking-widest font-mono mb-1">
              Curriculum Repository
            </p>
            <h1 className="text-page-title font-bold text-ink tracking-tight font-display">
              Study Materials & Notes
            </h1>
            <p className="text-sm text-ink-3 mt-1">
              Handouts, presentations, and reference documents provided by your instructors
            </p>
          </div>
        </div>

        {batches.length === 0 ? (
          <Card>
            <EmptyState
              icon={FolderIcon}
              title="No cohorts yet"
              helper="Study materials are organised by cohort. Once you enrol in a course, its handouts and notes will appear here."
              action={<Button size="md" onClick={() => navigate('/dashboard/courses')}>Browse Catalog</Button>}
            />
          </Card>
        ) : (
          <>
            {/* Cohort selector — the same Segmented control used across student pages */}
            {batches.length === 1 ? (
              <p className="text-xs text-ink-3">
                Cohort <span className="font-semibold text-ink">{batches[0].name}</span>
              </p>
            ) : (
              <div className="overflow-x-auto max-w-full pb-1">
                <Segmented
                  ariaLabel="Select cohort for study materials"
                  size="sm"
                  value={String(selectedBatchId || '')}
                  onChange={handleBatchChange}
                  options={batches.map((batch) => {
                    const completed = batchIsCompleted(batch);
                    const restricted = batch.status === 'deactivated';
                    const onHold = batch.access_status === 'locked' && !completed && !restricted;
                    return {
                      value: String(batch.id),
                      label: `${batch.name}${restricted ? ' · Restricted' : onHold ? ' · On hold' : ''}`,
                      dot: restricted || onHold ? 'warn' : completed ? 'ok' : undefined,
                    };
                  })}
                />
              </div>
            )}

            {/* Content Display */}
            {!selectedBatch ? (
              <Card>
                <EmptyState
                  icon={FolderIcon}
                  title="Select a cohort"
                  helper="Choose a cohort above to see the handouts and notes published for it."
                />
              </Card>
            ) : selectedBatch.status === 'deactivated' ? (
              <div className="p-8 text-center max-w-md mx-auto space-y-2 rounded-card bg-inset border border-hair border-l-4 border-l-bad text-ink shadow-e-card">
                <p className="text-sm font-bold">Access Restricted</p>
                <p className="text-xs text-ink-3">Access to study materials for {selectedBatch.name} is currently suspended.</p>
              </div>
            ) : isLocked ? (
              <div className="p-8 text-center max-w-md mx-auto space-y-2 rounded-card bg-inset border border-hair border-l-4 border-l-warn text-ink shadow-e-card">
                <p className="text-sm font-bold">Cohort On Hold</p>
                <p className="text-xs text-ink-3">Materials are temporarily unavailable. Please settle outstanding tuition dues.</p>
              </div>
            ) : loadingMaterials ? (
              <div className="py-12 text-center text-xs text-ink-4">Loading resources...</div>
            ) : materials.length === 0 ? (
              <Card>
                <EmptyState
                  icon={FolderIcon}
                  title="No study materials yet"
                  helper={`Nothing has been published for ${selectedBatch.name} yet. Handouts, presentations, and reference notes from your instructor will appear here once they are published.`}
                  action={
                    batches.length > 1 && nextBatch ? (
                      <Button
                        size="md"
                        variant="secondary"
                        aria-label={`View study materials for ${nextBatch.name}`}
                        onClick={() => handleBatchChange(String(nextBatch.id))}
                      >
                        Check another cohort
                      </Button>
                    ) : (
                      <Button size="md" onClick={() => navigate('/dashboard/classes')}>
                        Go to Classroom
                      </Button>
                    )
                  }
                />
              </Card>
            ) : (
              <div className="space-y-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="relative w-full sm:max-w-xs">
                    <SearchIcon className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-ink-4" />
                    <input
                      type="text"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Escape') setQuery(''); }}
                      placeholder="Search resources…"
                      aria-label="Search study materials by title, description, author or type"
                      className="h-11 w-full rounded-full bg-card border border-hair pl-9 pr-11 text-body-sm text-ink placeholder:text-ink-4 transition-colors focus:outline-none focus:border-acc/40 focus-visible:ring-2 focus-visible:ring-acc/40"
                    />
                    {query && (
                      <button
                        type="button"
                        onClick={() => setQuery('')}
                        aria-label="Clear study materials search"
                        className="absolute right-0.5 top-1/2 -translate-y-1/2 h-10 w-10 grid place-items-center rounded-full text-ink-4 hover:text-ink hover:bg-inset cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 active:translate-y-0"
                      >
                        <XIcon className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                  <p className="text-micro text-ink-4" aria-live="polite">
                    Showing{' '}
                    <span className="font-semibold text-ink-3 tabular-nums">{filteredMaterials.length}</span>{' '}
                    of <span className="tabular-nums">{materials.length}</span> resources
                  </p>
                </div>

                <div className="overflow-x-auto max-w-full pb-1">
                  <Segmented
                    ariaLabel="Filter study materials by type"
                    size="sm"
                    value={typeFilter}
                    onChange={setTypeFilter}
                    options={typeOptions}
                  />
                </div>

                {filteredMaterials.length === 0 ? (
                  <Card>
                    <EmptyState
                      icon={SearchIcon}
                      title="No matching resources"
                      helper={
                        searchTerm
                          ? `Nothing in ${selectedBatch.name} matches "${query.trim()}" with the current type filter. Try another term or clear the filters.`
                          : `No ${typeLabel(typeFilter)} resources are available in ${selectedBatch.name}. Try another type or clear the filter.`
                      }
                      action={
                        <Button size="md" variant="secondary" onClick={clearFilters}>
                          Clear search & filters
                        </Button>
                      }
                    />
                  </Card>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                    {filteredMaterials.map(material => (
                      <div
                        key={material.id}
                        id={`material-${material.id}`}
                        className={`rounded-card transition-shadow focus-within:ring-2 focus-within:ring-acc/40 ${
                          String(material.id) === String(focusMaterialId)
                            ? 'ring-2 ring-acc/60 ring-offset-2 ring-offset-card'
                            : ''
                        }`}
                      >
                        <MaterialCard material={material} onDelete={null} />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
