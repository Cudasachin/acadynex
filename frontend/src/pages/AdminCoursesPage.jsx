import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { CheckCircle2, Pencil, Plus, Trash2, Upload } from 'lucide-react';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import StatBand from '../components/StatBand';
import EmptyState from '../components/EmptyState';
import Button from '../components/Button';
import Badge from '../components/Badge';
import Modal from '../components/Modal';
import Input from '../components/Input';
import { ChevronDownIcon, BookIcon, GraduationIcon } from '../components/Icon';
import Select from '../components/ui/Select';
import Textarea from '../components/ui/Textarea';
import Tooltip from '../components/ui/Tooltip';
import { useConfirm } from '../hooks/useConfirm';
import api from '../services/api';
import { useFileUrl } from '../utils/fileUrl';

function SignedCourseIcon({ icon, alt }) {
  const signed = useFileUrl(icon && icon.startsWith('/uploads/') ? icon : '');
  const src = icon && icon.startsWith('/uploads/') ? signed : icon;
  if (!src) {
    return (
      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-ctrl border border-hair bg-card text-ink-3">
        <GraduationIcon className="w-5 h-5" />
      </span>
    );
  }
  return <img src={src} alt={alt} className="w-10 h-10 shrink-0 rounded-ctrl border border-hair bg-card object-contain p-1" />;
}

// The delivery formats a sub-course can be sold as. They were seven inline
// `<option>` literals repeated in the one place that needed them; the payload
// is a comma-joined string, so the combinations are the real domain values.
const DELIVERY_FORMATS = [
  { value: 'Group', label: 'Group Cohort' },
  { value: 'One-on-One', label: 'One-on-One Mentoring' },
  { value: 'Special', label: 'Special / Intensive' },
  { value: 'Group, One-on-One', label: 'Group & One-on-One' },
  { value: 'Group, Special', label: 'Group & Intensive' },
  { value: 'One-on-One, Special', label: 'One-on-One & Intensive' },
  { value: 'Group, One-on-One, Special', label: 'All Formats' },
];

const emptyLevelForm = () => ({
  level: '',
  description: '',
  available_classes: 'Group',
  duration: '3 months',
  applicable_for: 'All Learners',
  modules: 'Core Concepts, Problem Solving, Assessments, Doubt Clearing',
  sort_order: 99,
});

const emptyLangForm = () => ({ name: '', icon: '🎓', description: '' });

/**
 * Loading view that keeps the settled page's shape: the same band of three
 * stat cells, the same 8/4 split, the same card heights. The band is reserved
 * with skeleton values rather than skipped, because a StatBand that appears
 * only after the fetch pushes every course card down by ~90px mid-read.
 */
function CoursesLoadingView() {
  const bar = (className) => <div className={`animate-pulse rounded bg-tile ${className}`} />;
  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
        <div className="min-w-0 space-y-2">
          {bar('h-3 w-44')}
          {bar('h-8 w-72')}
          {bar('h-4 w-96')}
        </div>
        {bar('h-9 w-28 rounded-pill')}
      </div>

      <div className="bg-card rounded-card border border-hair shadow-e-card grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-hair overflow-hidden">
        {[0, 1, 2].map((i) => (
          <div key={i} className="px-5 py-4 space-y-2">
            {bar('h-3 w-28')}
            {bar('h-7 w-14')}
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-8 space-y-3">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="bg-card rounded-card border border-hair shadow-e-card p-4 flex items-center gap-3">
              {bar('h-10 w-10 shrink-0 rounded-ctrl')}
              <div className="min-w-0 flex-1 space-y-2">
                {bar('h-4 w-1/3')}
                {bar('h-3 w-1/2')}
              </div>
              {bar('h-8 w-14 rounded-pill')}
              {bar('h-8 w-16 rounded-pill')}
              {bar('h-8 w-8 rounded-ctrl')}
            </div>
          ))}
        </div>
        <div className="lg:col-span-4 space-y-4">
          {[0, 1].map((i) => (
            <div key={i} className="bg-card rounded-card border border-hair shadow-e-card p-4 space-y-3">
              {bar('h-5 w-40')}
              {[0, 1, 2, 3].map((j) => (
                <div key={j} className="flex items-center justify-between gap-3">
                  {bar('h-3 w-28')}
                  {bar('h-4 w-8')}
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function AdminCoursesPage() {
  const navigate = useNavigate();
  const confirm = useConfirm();
  const [languages, setLanguages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [expandedLang, setExpandedLang] = useState(null);

  // Modals
  const [showLangModal, setShowLangModal] = useState(false);
  const [showLevelModal, setShowLevelModal] = useState(false);
  const [editingLang, setEditingLang] = useState(null);
  const [editingLevel, setEditingLevel] = useState(null);
  const [selectedLangId, setSelectedLangId] = useState(null);
  const [selectedFile, setSelectedFile] = useState(null);
  // A save in flight per modal. Both modals POST multipart/form-data, which
  // re-reads the file each time, so a double click really can create two
  // courses or attach the same image twice.
  const [savingLang, setSavingLang] = useState(false);
  const [savingLevel, setSavingLevel] = useState(false);
  // Which row's publish toggle is in flight — per row, so one request does not
  // grey out every other course's button.
  const [togglingPublishId, setTogglingPublishId] = useState(null);

  const [langForm, setLangForm] = useState(emptyLangForm);
  const [levelForm, setLevelForm] = useState(emptyLevelForm);

  useEffect(() => { fetchData(); }, []);

  async function fetchData() {
    try {
      const langRes = await api.get('/languages?all=true');
      setLanguages(langRes.data.languages || []);
    } catch {
      toast.error('Failed to load courses');
    } finally {
      setLoading(false);
    }
  }

  // ── Course CRUD ────────────────────────────────────────────────────────────
  const handleSaveLang = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (savingLang) return;
    setSavingLang(true);

    try {
      const data = new FormData();
      data.append('name', langForm.name);
      data.append('icon', langForm.icon);
      data.append('description', langForm.description);
      if (selectedFile) {
        data.append('file', selectedFile);
      }

      if (editingLang) {
        await api.put(`/languages/${editingLang.id}`, data, {
          headers: { 'Content-Type': 'multipart/form-data' }
        });
        toast.success('Course updated');
      } else {
        await api.post('/languages', data, {
          headers: { 'Content-Type': 'multipart/form-data' }
        });
        toast.success('Course created');
      }

      setShowLangModal(false);
      setEditingLang(null);
      setLangForm(emptyLangForm());
      setSelectedFile(null);
      await fetchData();
    } catch (e) {
      console.error('Save course error:', e);
      toast.error(e.response?.data?.error || 'Failed to save course');
    } finally {
      setSavingLang(false);
    }
  };

  const handleTogglePublish = async (lang) => {
    if (togglingPublishId) return;
    setTogglingPublishId(lang.id);
    try {
      await api.put(`/languages/${lang.id}`, { ...lang, is_published: !lang.is_published });
      toast.success(lang.is_published ? 'Course hidden' : 'Course published');
      fetchData();
    } catch {
      toast.error('Failed to update');
    } finally {
      setTogglingPublishId(null);
    }
  };

  const handleDeleteLang = async (id) => {
    if (!(await confirm({
      title: 'Delete this course?',
      message: 'Every sub-course under it is deleted too, and any batch using them loses its curriculum link.',
      confirmLabel: 'Delete course',
    }))) return;
    try {
      await api.delete(`/languages/${id}`);
      toast.success('Course deleted');
      fetchData();
    } catch (e) {
      toast.error(e.response?.data?.error || 'Failed to delete');
    }
  };

  const openEditLang = (lang) => {
    setEditingLang(lang);
    setLangForm({ name: lang.name, icon: lang.icon, description: lang.description || '' });
    setSelectedFile(null);
    setShowLangModal(true);
  };

  const openAddLang = () => {
    setEditingLang(null);
    setLangForm(emptyLangForm());
    setSelectedFile(null);
    setShowLangModal(true);
  };

  const handleFileChange = (e) => {
    if (e.target.files && e.target.files[0]) {
      setSelectedFile(e.target.files[0]);
    }
  };

  // ── Sub-Course CRUD ────────────────────────────────────────────────────────
  const handleSaveLevel = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (savingLevel) return;
    setSavingLevel(true);

    try {
      if (editingLevel) {
        await api.put(`/languages/${selectedLangId}/levels/${editingLevel.id}`, levelForm);
        toast.success('Sub-course updated');
      } else {
        await api.post(`/languages/${selectedLangId}/levels`, levelForm);
        toast.success('Sub-course added');
      }

      setShowLevelModal(false);
      setEditingLevel(null);
      setLevelForm(emptyLevelForm());
      await fetchData();
    } catch (e) {
      console.error('Save sub-course error:', e);
      toast.error(e.response?.data?.error || 'Failed to save sub-course');
    } finally {
      setSavingLevel(false);
    }
  };

  const handleDeleteLevel = async (langId, levelId) => {
    if (!(await confirm({
      title: 'Delete this sub-course?',
      message: 'Batches and lessons pointing at it will stop resolving.',
      confirmLabel: 'Delete sub-course',
    }))) return;
    try {
      await api.delete(`/languages/${langId}/levels/${levelId}`);
      toast.success('Sub-course deleted');
      fetchData();
    } catch (e) {
      toast.error(e.response?.data?.error || 'Failed to delete sub-course');
    }
  };

  const openAddLevel = (langId) => {
    setSelectedLangId(langId);
    setEditingLevel(null);
    setLevelForm(emptyLevelForm());
    setShowLevelModal(true);
  };

  const openEditLevel = (langId, lv) => {
    setSelectedLangId(langId);
    setEditingLevel(lv);
    setLevelForm({ 
      level: lv.level, 
      description: lv.description || '', 
      available_classes: lv.available_classes || 'Group', 
      duration: lv.duration || '3 months', 
      applicable_for: lv.applicable_for || 'All Learners', 
      modules: lv.modules || 'Core Concepts, Problem Solving, Assessments, Doubt Clearing', 
      sort_order: lv.sort_order 
    });
    setShowLevelModal(true);
  };

  if (loading) return (
    <DashboardLayout>
      <CoursesLoadingView />
    </DashboardLayout>
  );

  const totalLevels = languages.reduce((s, l) => s + (l.levels?.length || 0), 0);
  const publishedLanguages = languages.filter(l => l.is_published).length;
  const totalBatches = languages.reduce((s, l) => s + (l.levels?.reduce((sl, lv) => sl + (lv.batch_count || 0), 0) || 0), 0);

  const stats = {
    languages: languages.length,
    totalLevels,
    published: publishedLanguages,
    totalBatches,
  };

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">Curriculum Framework</p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">Courses & Sub-Courses</h1>
            <p className="text-body-sm text-ink-3 mt-1">Manage academic courses, sub-courses, tracks, and syllabus modules across all disciplines</p>
          </div>
          <Button onClick={openAddLang} size="sm">
            <Plus className="h-4 w-4" aria-hidden="true" />
            Add Course
          </Button>
        </div>

        {/* StatBand */}
        <StatBand
          stats={[
            { label: 'Courses / Programs', value: stats.languages, sub: `${stats.published} published` },
            { label: 'Sub-Courses & Tracks', value: stats.totalLevels },
            { label: 'Active Cohorts', value: stats.totalBatches },
          ]}
        />

        {/* Main Grid: Left = Courses List, Right = Summary Cards */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-8 space-y-3.5">
            {languages.length === 0 ? (
              <Card>
                <EmptyState
                  icon={BookIcon}
                  title="No courses created yet"
                  helper="Add your first academic course to begin defining sub-courses and cohorts."
                  action={<Button size="sm" onClick={openAddLang}>Add Course</Button>}
                />
              </Card>
            ) : (
              <div className="space-y-3">
                {languages.map(lang => {
                  const isExpanded = expandedLang === lang.id;
                  const courseLevels = lang.levels?.length || 0;
                  const courseBatches = (lang.levels || []).reduce((sum, lv) => sum + (lv.batch_count || 0), 0);
                  return (
                    <Card key={lang.id} className="overflow-hidden p-0">
                      {/* Course Row Header.
                          This used to be a `role="button"` div with three real
                          buttons inside it: a button in a button is invalid, so
                          the row toggled when anyone meant to press Edit, and a
                          screen reader announced the whole row as one control
                          with no way to reach the actions. Now the toggle is a
                          proper <button> and the actions are its siblings. */}
                      <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
                        <button
                          type="button"
                          aria-expanded={isExpanded}
                          aria-controls={`course-${lang.id}-levels`}
                          onClick={() => setExpandedLang(isExpanded ? null : lang.id)}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-ctrl text-left transition-colors duration-120 ease-soft hover:bg-inset focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
                        >
                          {lang.icon && (lang.icon.startsWith('http') || lang.icon.startsWith('/') || lang.icon.includes('.')) ? (
                            <SignedCourseIcon icon={lang.icon} alt={lang.name} />
                          ) : (
                            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-ctrl border border-acc-hair bg-acc-tint text-acc-ink">
                              {lang.icon && lang.icon !== '🎓' ? lang.icon : <GraduationIcon className="w-5 h-5" />}
                            </span>
                          )}
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-center gap-2">
                              <span className="truncate font-display text-label-sm font-semibold text-ink sm:text-base">{lang.name}</span>
                              <Badge variant={lang.is_published ? 'ok' : 'neutral'} dot={lang.is_published}>
                                {lang.is_published ? 'Published' : 'Draft'}
                              </Badge>
                            </span>
                            <span className="mt-0.5 block truncate font-mono text-xs text-ink-3">
                              {courseLevels} sub-course{courseLevels === 1 ? '' : 's'} · {courseBatches} cohort{courseBatches === 1 ? '' : 's'}
                              {lang.description ? ` • ${lang.description}` : ''}
                            </span>
                          </span>
                          <ChevronDownIcon
                            className={`h-4 w-4 shrink-0 text-ink-3 transition-transform duration-200 ease-soft ${isExpanded ? 'rotate-180' : ''}`}
                            aria-hidden="true"
                          />
                        </button>

                        <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0">
                          <Button size="xs" variant="secondary" onClick={() => openEditLang(lang)}>
                            Edit
                          </Button>
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => handleTogglePublish(lang)}
                            loading={togglingPublishId === lang.id}
                          >
                            {lang.is_published ? 'Unpublish' : 'Publish'}
                          </Button>
                          <Tooltip label={`Delete ${lang.name}`}>
                            <button
                              type="button"
                              onClick={() => handleDeleteLang(lang.id)}
                              aria-label={`Delete ${lang.name}`}
                              className="grid h-8 w-8 place-items-center rounded-ctrl text-ink-3 transition-colors duration-120 ease-soft hover:bg-bad-tint hover:text-bad-ink cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-bad"
                            >
                              <Trash2 className="h-4 w-4" aria-hidden="true" />
                            </button>
                          </Tooltip>
                        </div>
                      </div>

                      {/* Expanded: Sub-Courses List */}
                      {isExpanded && (
                        <div id={`course-${lang.id}-levels`} className="border-t border-hair bg-inset/50 p-4">
                          <div className="mb-3 flex items-center justify-between gap-2">
                            <h4 className="min-w-0 truncate font-semibold text-fine text-ink uppercase tracking-wider font-mono">Sub-Courses in {lang.name}</h4>
                            <Button
                              size="xs"
                              variant="secondary"
                              className="shrink-0"
                              onClick={() => openAddLevel(lang.id)}
                            >
                              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                              Add Sub-Course
                            </Button>
                          </div>

                          {(!lang.levels || lang.levels.length === 0) ? (
                            <p className="py-4 pl-5 text-left text-xs text-ink-3">No sub-courses created yet. Add a sub-course to start creating batches.</p>
                          ) : (
                            <div className="relative">
                              {/* Connector rail: the sub-course cards hang off the
                                  course node instead of sitting beside it, so the
                                  course -> sub-course -> cohort tree is visible
                                  rather than implied by a heading. */}
                              <span aria-hidden="true" className="absolute left-1 top-0 h-full w-0.5 rounded-full bg-hairS" />
                              <span aria-hidden="true" className="absolute left-1 top-0 h-3 w-3 -translate-x-1/2 rounded-full border-2 border-hairS bg-card" />
                              <div className="grid grid-cols-1 gap-3 pl-5 sm:grid-cols-2">
                              {lang.levels.map(lv => (
                                <div key={lv.id} className="bg-card border border-hair rounded-card p-4 text-left flex flex-col justify-between gap-3 group hover:border-acc/40 hover:shadow-e-pill transition-all">
                                  <div className="space-y-1.5">
                                    <div className="flex items-start justify-between gap-2">
                                      <div className="min-w-0">
                                        <span className="block break-words font-bold text-body-lg text-ink font-display leading-snug">
                                          {lv.level}
                                        </span>
                                        {lv.description && (
                                          <p className="text-xs text-ink-3 mt-0.5 line-clamp-2 leading-relaxed">
                                            {lv.description}
                                          </p>
                                        )}
                                      </div>
                                      <div className="flex shrink-0 items-center gap-1">
                                        <Tooltip label={`Edit ${lv.level}`}>
                                          <button
                                            type="button"
                                            onClick={() => openEditLevel(lang.id, lv)}
                                            className="grid h-7 w-7 place-items-center rounded-ctrl bg-acc-tint text-acc-ink transition-colors duration-120 ease-soft hover:bg-acc/20 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
                                            aria-label={`Edit sub-course ${lv.level}`}
                                          >
                                            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                                          </button>
                                        </Tooltip>
                                        <Tooltip label={`Delete ${lv.level}`}>
                                          <button
                                            type="button"
                                            onClick={() => handleDeleteLevel(lang.id, lv.id)}
                                            className="grid h-7 w-7 place-items-center rounded-ctrl bg-bad-tint text-bad-ink transition-colors duration-120 ease-soft hover:bg-bad/20 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-bad"
                                            aria-label={`Delete sub-course ${lv.level}`}
                                          >
                                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                                          </button>
                                        </Tooltip>
                                      </div>
                                    </div>
                                    {lv.modules && (
                                      <p className="text-micro text-ink-3 font-mono truncate">
                                        Modules: {lv.modules}
                                      </p>
                                    )}
                                  </div>
                                  <div className="pt-2.5 border-t border-hair flex items-center justify-between gap-2 flex-wrap">
                                    <div className="flex items-center gap-1.5 text-micro font-mono text-ink-2">
                                      <span>{lv.duration || 'Standard'}</span>
                                      <span>•</span>
                                      <span>{lv.available_classes || 'Group'}</span>
                                    </div>
                                    <Badge variant={lv.batch_count > 0 ? 'ok' : 'neutral'}>
                                      {lv.batch_count || 0} {lv.batch_count === 1 ? 'batch' : 'batches'}
                                    </Badge>
                                  </div>
                                </div>
                              ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </Card>
                  );
                })}
              </div>
            )}
          </div>

          {/* Right Summary Sidebar */}
          <div className="lg:col-span-4 space-y-4">
            <Card className="p-4">
              <h3 className="text-label-sm font-semibold mb-3 text-ink font-display">Curriculum Overview</h3>
              <div className="space-y-0 divide-y divide-hair">
                {[
                  { label: 'Total Courses', value: stats.languages },
                  { label: 'Published Courses', value: stats.published },
                  { label: 'Total Sub-Courses', value: stats.totalLevels },
                  { label: 'Active Cohorts', value: stats.totalBatches },
                ].map((row, idx) => (
                  <div key={idx} className="flex justify-between items-center py-2.5">
                    <span className="text-xs text-ink-3">{row.label}</span>
                    <span className="text-xs font-semibold text-ink font-mono tabular-nums">{row.value}</span>
                  </div>
                ))}
              </div>
            </Card>

            <Card className="p-4">
              <h3 className="text-label-sm font-semibold mb-3 text-ink font-display">Quick Actions</h3>
              <div className="space-y-2">
                <Button className="w-full" size="xs" onClick={openAddLang}>
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  Add Course
                </Button>
                <Button className="w-full" size="xs" variant="secondary" onClick={() => navigate('/admin/batches')}>
                  Go to Batches
                </Button>
              </div>
            </Card>
          </div>
        </div>

        {/* ── Course Modal ── */}
        <Modal
          open={showLangModal}
          onClose={() => setShowLangModal(false)}
          title={editingLang ? 'Edit Course' : 'Add Course'}
          subtitle="Configure academic course details, icon, and description"
          size="sm"
        >
          <form onSubmit={handleSaveLang} className="space-y-3.5">
            <Input
              label="Course Name"
              required
              size="sm"
              value={langForm.name}
              onChange={e => setLangForm({ ...langForm, name: e.target.value })}
              placeholder="e.g. IIT-JEE (Engineering), NEET-UG, Full-Stack AI"
            />
            {/* The placeholder used to carry three emoji as examples; a
                placeholder is not a label and an emoji in one is read out by a
                screen reader as "graduating cap". */}
            <Input
              label="Icon (emoji or image URL)"
              size="sm"
              value={langForm.icon}
              onChange={e => setLangForm({ ...langForm, icon: e.target.value })}
              hint="A single emoji, or the path of an uploaded image. Blank uses the default graduation icon."
              placeholder="https://… or an emoji"
            />
            <div className="border-t border-hair pt-3">
              <label htmlFor="course-icon-file" className="mb-1 flex items-center gap-1.5 text-label-sm font-semibold text-ink-2">
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                Or upload a custom course icon image
              </label>
              {/* The `input[type='file']` rules in index.css already paint the
                  button face; the old `file:` overrides were what made this
                  one look unlike every other control. */}
              <input
                id="course-icon-file"
                type="file"
                accept="image/*"
                onChange={handleFileChange}
                className="w-full text-fine text-ink-2"
              />
              {selectedFile && (
                <p className="mt-1.5 flex items-center gap-1 font-mono text-fine font-medium text-acc-ink">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 truncate">Selected: {selectedFile.name}</span>
                </p>
              )}
            </div>
            <Input
              label="Description"
              size="sm"
              value={langForm.description}
              onChange={e => setLangForm({ ...langForm, description: e.target.value })}
              placeholder="Short overview of this course program"
            />
            <div className="flex gap-2.5 pt-2">
              <Button type="submit" size="sm" className="flex-1" loading={savingLang}>
                {editingLang ? 'Update Course' : 'Create Course'}
              </Button>
              <Button type="button" size="sm" variant="secondary" className="flex-1" onClick={() => setShowLangModal(false)}>Cancel</Button>
            </div>
          </form>
        </Modal>

        {/* ── Sub-Course Modal ── */}
        <Modal
          open={showLevelModal}
          onClose={() => setShowLevelModal(false)}
          title={editingLevel ? 'Edit Sub-Course' : 'Add Sub-Course'}
          subtitle="Define sub-course track, duration, target learners, and syllabus modules"
          size="sm"
        >
          <form onSubmit={handleSaveLevel} className="space-y-3">
            <Input
              label="Sub-Course Name / Code"
              required
              size="sm"
              value={levelForm.level}
              onChange={e => setLevelForm({ ...levelForm, level: e.target.value })}
              placeholder="e.g. Class 12 Target, Foundation, Phase 1, B1"
            />
            <Textarea
              label="Description"
              rows={2}
              value={levelForm.description}
              onChange={e => setLevelForm({ ...levelForm, description: e.target.value })}
              placeholder="Syllabus scope and learning outcomes"
            />
            <Select
              label="Delivery Format"
              size="sm"
              value={levelForm.available_classes}
              onChange={e => setLevelForm({ ...levelForm, available_classes: e.target.value })}
              options={DELIVERY_FORMATS}
            />
            <div className="grid grid-cols-2 gap-2.5">
              <Input
                label="Duration"
                size="sm"
                value={levelForm.duration}
                onChange={e => setLevelForm({ ...levelForm, duration: e.target.value })}
                placeholder="e.g. 6 months / 120 hours"
              />
              <Input
                label="Sort Order"
                type="number"
                size="sm"
                value={levelForm.sort_order}
                onChange={e => setLevelForm({ ...levelForm, sort_order: parseInt(e.target.value) })}
              />
            </div>
            <Input
              label="Target Learners"
              size="sm"
              value={levelForm.applicable_for}
              onChange={e => setLevelForm({ ...levelForm, applicable_for: e.target.value })}
              placeholder="e.g. Class 11–12, College Undergrads, Working Professionals"
            />
            <Input
              label="Key Modules / Subjects"
              size="sm"
              value={levelForm.modules}
              onChange={e => setLevelForm({ ...levelForm, modules: e.target.value })}
              placeholder="e.g. Physics, Chemistry, Mathematics, Mock Tests"
            />
            <div className="flex gap-2.5 pt-2">
              <Button type="submit" size="sm" className="flex-1" loading={savingLevel}>
                {editingLevel ? 'Update Sub-Course' : 'Add Sub-Course'}
              </Button>
              <Button type="button" size="sm" variant="secondary" className="flex-1" onClick={() => setShowLevelModal(false)}>Cancel</Button>
            </div>
          </form>
        </Modal>
      </div>
    </DashboardLayout>
  );
}
