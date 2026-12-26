import { useState, useEffect } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { Hash, Search, RefreshCw, Lock } from 'lucide-react';
import DashboardLayout from '../layouts/DashboardLayout';
import BatchChat from '../components/BatchChat';
import Button from '../components/Button';
import { useAuthStore } from '../stores/authStore';
import api from '../services/api';

function userInitials(name) {
  const parts = String(name || 'U').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'U';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

// Plain helpers — no hooks, so the early-return branches below stay simple.
function formatRelativeTime(value) {
  if (!value) return '';
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return '';
  const minutes = Math.floor((Date.now() - time) / 60000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
}

function cohortSnippet(cohort) {
  if (!cohort.last_message) return 'No messages yet';
  const text = cohort.last_message.text || 'New message';
  const sender = cohort.last_message.user_name;
  return sender ? `${sender}: ${text}` : text;
}

function cohortRoleLabel(role) {
  if (role === 'teacher') return 'Teaching';
  if (role === 'admin') return 'Admin';
  if (role === 'channel_partner') return 'Partner';
  return 'Enrolled';
}

function restrictionMessage(cohort) {
  if (cohort.my_status === 'deactivated') {
    return 'You are restricted from this batch chat. Please contact us for help.';
  }
  if (cohort.is_active === false) {
    return 'This batch has been deactivated, so its chat is no longer available.';
  }
  if (cohort.my_status !== 'completed' && cohort.my_access_status === 'locked') {
    return 'Chat is unavailable while your batch is on hold. Please make a payment to continue.';
  }
  return 'You do not currently have access to this cohort chat.';
}

function LoadingPane({ label }) {
  return (
    <div className="flex-1 min-h-[320px] rounded-card border border-hair bg-card shadow-e-card flex flex-col items-center justify-center gap-3">
      <div className="w-8 h-8 border-4 border-acc-hair border-t-acc rounded-full animate-spin" />
      <p className="text-xs font-semibold text-ink-3">{label}</p>
    </div>
  );
}

export function BatchChatRedirect() {
  const { batchId } = useParams();
  const navigate = useNavigate();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const query = window.location.search || '';

    api.get(`/batch-chat/resolve/${batchId}`)
      .then((response) => {
        if (cancelled) return;
        const chatKey = response.data?.key;
        if (!chatKey) throw new Error('Missing chat key');
        navigate(`/dashboard/chat/${chatKey}${query}`, { replace: true });
      })
      .catch((error) => {
        if (cancelled) return;
        console.error('Error resolving cohort chat:', error);
        setFailed(true);
        toast.error(error.response?.data?.error || 'That cohort chat is not available');
      });

    return () => { cancelled = true; };
  }, [batchId, navigate]);

  if (failed) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-12">
          <div className="max-w-md mx-auto rounded-card border border-hair bg-card shadow-e-card p-8 text-center">
            <div className="w-14 h-14 mx-auto mb-4 rounded-card bg-bad-tint text-bad flex items-center justify-center border border-bad-hair">
              <svg className="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
              </svg>
            </div>
            <h1 className="text-h3 font-bold text-ink">Chat unavailable</h1>
            <p className="text-sm text-ink-3 mt-2">
              This cohort chat does not exist, or your account is not a member of it.
            </p>
            <Button className="mt-6" onClick={() => navigate('/dashboard/chat', { replace: true })}>
              All cohort chats
            </Button>
          </div>
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto px-4 sm:px-6 pt-10">
        <LoadingPane label="Opening cohort chat..." />
      </div>
    </DashboardLayout>
  );
}

export default function BatchChatPage() {
  const { key } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const user = useAuthStore((state) => state.user);
  const [cohorts, setCohorts] = useState([]);
  const [channelQuery, setChannelQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadToken, setReloadToken] = useState(0);

  const type = searchParams.get('type') === 'internal' ? 'internal' : null;

  useEffect(() => {
    let cancelled = false;

    api.get('/batch-chat/cohorts')
      .then((response) => {
        if (cancelled) return;
        setCohorts(Array.isArray(response.data?.cohorts) ? response.data.cohorts : []);
      })
      .catch((fetchError) => {
        if (cancelled) return;
        console.error('Error fetching cohort chats:', fetchError);
        setError(fetchError.response?.data?.error || 'Failed to load cohort chats');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => { cancelled = true; };
  }, [reloadToken]);

  const activeCohort = key
    ? cohorts.find((cohort) => cohort.key === key || String(cohort.id) === String(key)) || null
    : null;
  const activeKey = activeCohort?.key || '';
  const activeId = activeCohort?.id || null;
  const activeRestricted = Boolean(activeCohort)
    && (activeCohort.can_chat === false || activeCohort.is_active === false);
  const mobilePane = (key || activeCohort) ? 'chat' : 'list';
  // Admins and managers get every cohort from the API with role "admin"; they
  // moderate the room without being enrolled, so the member count excludes them.
  const staffViewer = cohorts.some((cohort) => cohort.role === 'admin');

  // Opening a cohort marks it read server-side (cross-device unread badge) and
  // keeps the dashboard's localStorage counter in sync.
  useEffect(() => {
    if (!activeKey || type === 'internal') return;
    localStorage.setItem(`batch_chat_seen_${activeId}`, Date.now().toString());
    api.post(`/batch-chat/${activeKey}/read`)
      .then(() => {
        setCohorts((prev) => prev.map((cohort) => (
          cohort.key === activeKey ? { ...cohort, unread_count: 0 } : cohort
        )));
      })
      .catch((readError) => {
        console.error('Error marking cohort chat read:', readError);
      });
  }, [activeKey, activeId, type]);

  const openCohort = (cohort) => {
    navigate(`/dashboard/chat/${cohort.key}`);
  };

  const reloadCohorts = () => {
    setLoading(true);
    setError('');
    setReloadToken((token) => token + 1);
  };

  const totalUnread = cohorts.reduce((sum, cohort) => sum + (Number(cohort.unread_count) || 0), 0);
  const filteredCohorts = channelQuery.trim()
    ? cohorts.filter((c) =>
        `${c.name || ''} ${c.course_title || ''}`.toLowerCase().includes(channelQuery.trim().toLowerCase())
      )
    : cohorts;
  const chatTitle = activeCohort
    ? [[activeCohort.language, activeCohort.level].filter(Boolean).join(' '), activeCohort.name]
      .filter(Boolean)
      .join(' - ')
    : '';

  if (error) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-12">
          <div className="max-w-md mx-auto rounded-card border border-hair bg-card shadow-e-card p-8 text-center">
            <h1 className="text-h3 font-bold text-ink">Cohort chats unavailable</h1>
            <p className="text-sm text-ink-3 mt-2">{error}</p>
            <Button className="mt-6" onClick={reloadCohorts}>
              Try again
            </Button>
          </div>
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      <div className="mx-auto flex h-[calc(100dvh-5.25rem)] lg:h-[calc(100dvh-5.75rem)] w-full min-w-0 max-w-7xl flex-col pb-1">
        {/* Unified Discord-style app frame: channel rail + active channel */}
        <div className="flex-1 min-h-0 min-w-0 flex overflow-hidden rounded-2xl border border-hair bg-card shadow-e-card">
          {/* Discord-style channel rail — full pane on mobile until a channel is picked */}
          <aside className={`${mobilePane === 'chat' ? 'hidden lg:flex' : 'flex'} w-full lg:w-[272px] shrink-0 flex-col min-h-0 min-w-0 bg-slab lg:border-r border-hair`}>
            {/* Server header */}
            <div className="h-12 px-3.5 border-b border-hair flex items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-bold text-sm text-ink truncate">Cohort Channels</span>
                {staffViewer && (
                  <span className="text-[10px] font-bold uppercase tracking-wider bg-bad-tint text-bad-ink border border-bad-hair px-1.5 py-px rounded shrink-0">
                    Staff
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={reloadCohorts}
                disabled={loading}
                title="Refresh channels"
                aria-label="Refresh channels"
                className="w-7 h-7 rounded-md grid place-items-center text-ink-3 hover:text-ink hover:bg-tile transition-colors cursor-pointer disabled:opacity-40"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
              </button>
            </div>

            {/* Quick channel filter */}
            <div className="px-2.5 pt-2.5 pb-1 shrink-0">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-ink-4 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true" />
                <input
                  type="search"
                  value={channelQuery}
                  onChange={(e) => setChannelQuery(e.target.value)}
                  placeholder="Find a cohort…"
                  aria-label="Find a cohort channel"
                  className="w-full h-8 pl-8 pr-2.5 rounded-md border border-hair/70 bg-card text-xs text-ink placeholder:text-ink-4 focus:outline-none focus:border-acc/50"
                />
              </div>
            </div>

            {/* Channel list */}
            <div className="flex-1 overflow-y-auto px-1.5 py-2 space-y-0.5 nav-scroll">
              <div className="px-2 pb-1 flex items-center justify-between">
                <span className="text-[10px] font-bold uppercase tracking-[0.08em] text-ink-4">
                  Text Channels — {filteredCohorts.length}
                </span>
                {totalUnread > 0 && (
                  <span className="text-[10px] font-bold font-mono text-bad-ink">
                    {totalUnread} new
                  </span>
                )}
              </div>

              {loading ? (
                <div className="space-y-1.5 px-1 pt-1" aria-hidden="true">
                  {[0, 1, 2, 3, 4].map((row) => (
                    <div key={row} className="h-9 rounded-md bg-card/70 animate-pulse flex items-center gap-2 px-2.5">
                      <div className="w-4 h-4 rounded bg-inset shrink-0" />
                      <div className="h-3 flex-1 rounded bg-inset" />
                    </div>
                  ))}
                </div>
              ) : filteredCohorts.length === 0 ? (
                <div className="px-3 py-10 text-center">
                  <p className="text-xs font-semibold text-ink-2">
                    {cohorts.length === 0 ? 'No cohort channels yet' : 'No matching cohorts'}
                  </p>
                  <p className="text-[11px] text-ink-4 mt-1">
                    {cohorts.length === 0
                      ? 'Channels appear once you join or teach a cohort.'
                      : 'Try a different search term.'}
                  </p>
                </div>
              ) : (
                filteredCohorts.map((cohort) => {
                  const isActive = activeCohort?.key === cohort.key;
                  const unread = Number(cohort.unread_count) || 0;
                  const restricted = cohort.can_chat === false || cohort.is_active === false;
                  return (
                    <button
                      key={cohort.key}
                      type="button"
                      onClick={() => openCohort(cohort)}
                      className={`group relative w-full text-left rounded-md px-2 py-2 flex items-center gap-2 transition-colors cursor-pointer ${
                        isActive
                          ? 'bg-tile text-ink'
                          : unread > 0
                            ? 'text-ink hover:bg-card/80'
                            : 'text-ink-3 hover:bg-card/70 hover:text-ink'
                      }`}
                      aria-current={isActive ? 'true' : undefined}
                      title={`${cohort.name} · ${cohort.member_count} members · ${cohortRoleLabel(cohort.role)}`}
                    >
                      {/* Discord left edge active/unread pill indicator */}
                      <span
                        className={`absolute -left-1.5 top-1/2 -translate-y-1/2 w-1 rounded-r-full bg-acc transition-all ${
                          isActive ? 'h-5 opacity-100' : unread > 0 ? 'h-2 opacity-90' : 'h-0 opacity-0 group-hover:h-3 group-hover:opacity-40'
                        }`}
                        aria-hidden="true"
                      />
                      {restricted ? (
                        <Lock className="w-4 h-4 shrink-0 text-warn-ink" aria-hidden="true" />
                      ) : (
                        <Hash className={`w-4 h-4 shrink-0 ${isActive || unread > 0 ? 'text-ink-2' : 'text-ink-4'}`} aria-hidden="true" />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className={`block text-[13px] truncate leading-tight ${isActive || unread > 0 ? 'font-semibold text-ink' : 'font-medium'}`}>
                          {cohort.name}
                        </span>
                        <span className="block text-[10px] text-ink-4 truncate mt-0.5 lg:hidden">
                          {cohortSnippet(cohort)}
                        </span>
                      </span>
                      {restricted ? (
                        <span className="shrink-0 text-[9px] font-bold uppercase tracking-wide bg-warn-tint text-warn-ink px-1.5 py-px rounded">
                          Locked
                        </span>
                      ) : unread > 0 ? (
                        <span className="shrink-0 min-w-[18px] h-[18px] px-1 rounded-full bg-bad text-white text-[10px] font-bold flex items-center justify-center tabular-nums">
                          {unread > 99 ? '99+' : unread}
                        </span>
                      ) : cohort.last_message?.created_at ? (
                        <span className="shrink-0 text-[10px] font-mono text-ink-4 lg:hidden">
                          {formatRelativeTime(cohort.last_message.created_at)}
                        </span>
                      ) : null}
                    </button>
                  );
                })
              )}
            </div>

            {/* Iconic Discord bottom user strip */}
            {user && (
              <div className="h-[52px] px-2.5 border-t border-hair bg-inset/70 flex items-center gap-2.5 shrink-0">
                <div className="relative shrink-0">
                  <div className="w-8 h-8 rounded-full bg-acc text-on-acc text-[11px] font-bold grid place-items-center select-none">
                    {userInitials(user.name)}
                  </div>
                  <span className="absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full bg-ok border-2 border-inset" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-bold text-ink truncate leading-tight">{user.name}</p>
                  <p className="text-[10px] text-ink-4 capitalize truncate leading-tight">
                    {String(user.role || 'member').replace('_', ' ')} · Online
                  </p>
                </div>
              </div>
            )}
          </aside>

          {/* Active channel pane */}
          <section className={`${mobilePane === 'chat' ? 'flex' : 'hidden lg:flex'} flex-1 flex-col min-h-0 min-w-0 bg-card`}>
            {loading ? (
              <LoadingPane label="Loading cohort channels…" />
            ) : activeCohort ? (
              <div className="flex-1 overflow-hidden min-h-0 min-w-0 flex flex-col">
                <div className="lg:hidden flex items-center gap-2 border-b border-hair bg-slab px-2.5 py-2 shrink-0 min-w-0">
                  <button
                    type="button"
                    onClick={() => navigate('/dashboard/chat')}
                    className="h-8 px-2 shrink-0 rounded-md border border-hair bg-card text-ink text-xs font-semibold inline-flex items-center gap-1 hover:bg-tile cursor-pointer"
                  >
                    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2.5">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
                    </svg>
                    Channels
                  </button>
                  <Hash className="w-4 h-4 text-ink-3 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-xs font-bold text-ink">
                    {type === 'internal' ? 'internal-staff' : activeCohort.name}
                  </span>
                </div>

                {staffViewer && type !== 'internal' && (
                  <div className="flex items-center gap-2 border-b border-hair bg-acc-tint/50 px-3.5 py-1.5 shrink-0">
                    <span className="text-[10px] font-bold uppercase tracking-wider bg-card text-acc-ink border border-acc-hair px-1.5 py-px rounded shrink-0">
                      Staff
                    </span>
                    <p className="text-[11px] leading-snug text-ink-2 truncate">
                      Moderation view — your messages show the Staff badge.
                    </p>
                  </div>
                )}

                {activeRestricted ? (
                  <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-bad-tint/20">
                    <div className="w-14 h-14 bg-bad-tint text-bad-ink rounded-full flex items-center justify-center mb-4 border border-bad-hair">
                      <Lock className="w-6 h-6" aria-hidden="true" />
                    </div>
                    <h2 className="text-h3 font-bold text-ink">Channel locked</h2>
                    <p className="text-sm text-ink-3 max-w-md mt-2">{restrictionMessage(activeCohort)}</p>
                    <Button className="mt-5" onClick={() => navigate('/dashboard/chat')}>
                      Back to channels
                    </Button>
                  </div>
                ) : (
                  <div className="flex-1 min-h-0 min-w-0">
                    <BatchChat
                      key={activeCohort.key}
                      batchId={activeCohort.id}
                      batchKey={activeCohort.key}
                      batchName={chatTitle}
                      memberCount={activeCohort.member_count}
                      type={type}
                      courseId={activeCohort.course_id}
                    />
                  </div>
                )}
              </div>
            ) : key ? (
              <div className="flex-1 min-h-0 flex flex-col items-center justify-center p-8 text-center">
                <div className="w-14 h-14 rounded-full bg-inset text-ink-4 flex items-center justify-center mb-3 border border-hair">
                  <Lock className="w-6 h-6" aria-hidden="true" />
                </div>
                <h2 className="text-h3 font-bold text-ink">Channel unavailable</h2>
                <p className="text-sm text-ink-3 max-w-sm mt-2">
                  This channel does not exist, or your account is not enrolled in it.
                </p>
                <Button className="mt-5" onClick={() => navigate('/dashboard/chat')}>
                  All channels
                </Button>
              </div>
            ) : (
              <div className="flex-1 min-h-0 flex flex-col items-center justify-center p-8 text-center">
                <div className="w-16 h-16 rounded-full bg-tile text-ink-2 flex items-center justify-center mb-4 border border-hair">
                  <Hash className="w-8 h-8" aria-hidden="true" />
                </div>
                <h2 className="text-h3 font-bold text-ink">Pick a cohort channel</h2>
                <p className="text-sm text-ink-3 max-w-sm mt-2">
                  Select a <span className="font-mono font-semibold text-ink-2">#cohort</span> on the left to chat, share doubts, assignments, and study materials.
                </p>
              </div>
            )}
          </section>
        </div>
      </div>
    </DashboardLayout>
  );
}
