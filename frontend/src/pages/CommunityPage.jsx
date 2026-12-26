import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { MessagesSquare } from 'lucide-react';
import DashboardLayout from '../layouts/DashboardLayout';
import EmptyState from '../components/EmptyState';
import LoadingSpinner from '../components/LoadingSpinner';
import api from '../services/api';

const STRINGS = {
  title: 'Community',
  subtitle: 'Batch threads, replies and reactions',
  batchPlaceholder: 'Batch ID',
  load: 'Load',
  newThreadPlaceholder: 'Start a new thread…',
  post: 'Post',
  replyPlaceholder: 'Write a reply…',
  send: 'Send',
  noBatch: 'Enter a batch ID to load threads',
  noThreads: 'No threads yet',
  noThreadsHint: 'Start the first thread for this batch.',
  noMessages: 'No messages yet',
  noMessagesHint: 'Select a thread, then send the first reply.',
  selectThread: 'Select a thread to read replies',
  attachments: 'Attachments',
};

const EMOJIS = ['👍', '❤️', '🎉'];

function asArray(value) {
  if (Array.isArray(value)) return value;
  return value?.threads || value?.messages || value?.rows || [];
}

function threadKey(thread) {
  return thread?.id ?? thread?.root?.id ?? thread?.thread_id;
}

export default function CommunityPage() {
  const [batchId, setBatchId] = useState('');
  const [threads, setThreads] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [messages, setMessages] = useState([]);
  const [loading, setLoading] = useState(false);
  const [msgLoading, setMsgLoading] = useState(false);
  const [threadDraft, setThreadDraft] = useState('');
  const [replyDraft, setReplyDraft] = useState('');
  const [sending, setSending] = useState(false);

  const loadThreads = useCallback(async () => {
    if (!batchId) return;
    setLoading(true);
    try {
      const res = await api.get('/community/threads', { params: { batch_id: batchId } });
      const list = asArray(res.data);
      setThreads(list);
      if (activeId == null && list.length > 0) {
        setActiveId(threadKey(list[0]) ?? null);
        setMsgLoading(true);
      }
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to load threads');
    } finally {
      setLoading(false);
    }
  }, [batchId, activeId]);

  const selectThread = (id) => {
    setActiveId(id);
    setMsgLoading(true);
  };

  useEffect(() => {
    if (!batchId || activeId == null) return undefined;
    let cancelled = false;
    api.get('/community/messages', { params: { batch_id: batchId, thread_id: activeId } })
      .then((res) => { if (!cancelled) setMessages(asArray(res.data)); })
      .catch((error) => { if (!cancelled) toast.error(error.response?.data?.error || 'Failed to load messages'); })
      .finally(() => { if (!cancelled) setMsgLoading(false); });
    return () => { cancelled = true; };
  }, [batchId, activeId]);

  const postThread = async () => {
    if (!threadDraft.trim() || !batchId) return;
    setSending(true);
    try {
      const res = await api.post('/community/threads', { batch_id: batchId, message: threadDraft.trim() });
      setThreads((prev) => [res.data, ...prev]);
      setThreadDraft('');
      toast.success('Thread posted');
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to post thread');
    } finally {
      setSending(false);
    }
  };

  const postReply = async () => {
    if (!replyDraft.trim() || activeId == null) return;
    setSending(true);
    try {
      const res = await api.post('/community/threads', { batch_id: batchId, message: replyDraft.trim(), thread_id: activeId });
      setMessages((prev) => [...prev, res.data]);
      setReplyDraft('');
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to send reply');
    } finally {
      setSending(false);
    }
  };

  const toggleReaction = async (messageId, emoji) => {
    try {
      await api.post(`/community/messages/${messageId}/reactions`, { emoji });
      setMessages((prev) => prev.map((m) => (m?.id === messageId ? { ...m, reacted: emoji } : m)));
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to toggle reaction');
    }
  };

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6">
        <h1 className="text-page-title font-bold tracking-tight text-ink font-display">{STRINGS.title}</h1>
        <p className="text-xs text-ink-3 mt-1">{STRINGS.subtitle}</p>
        <div className="mt-4 flex flex-col gap-2 sm:flex-row">
          <input value={batchId} onChange={(e) => setBatchId(e.target.value)} placeholder={STRINGS.batchPlaceholder} aria-label={STRINGS.batchPlaceholder} className="h-9 w-full sm:w-40 rounded-inner border border-hair bg-card px-3 text-sm text-ink" />
          <button type="button" onClick={loadThreads} disabled={!batchId || loading} className="h-9 px-4 rounded-inner bg-acc text-on-acc text-sm font-semibold disabled:opacity-50 cursor-pointer">{STRINGS.load}</button>
          <input value={threadDraft} onChange={(e) => setThreadDraft(e.target.value)} placeholder={STRINGS.newThreadPlaceholder} aria-label={STRINGS.newThreadPlaceholder} className="h-9 flex-1 rounded-inner border border-hair bg-card px-3 text-sm text-ink" />
          <button type="button" onClick={postThread} disabled={sending || !threadDraft.trim()} className="h-9 px-4 rounded-inner border border-hair bg-card text-sm font-semibold text-ink-2 disabled:opacity-50 cursor-pointer">{STRINGS.post}</button>
        </div>
        {loading ? <LoadingSpinner message="Loading threads..." /> : (
          <div className="mt-4 grid grid-cols-1 lg:grid-cols-[minmax(260px,320px)_minmax(0,1fr)] gap-4">
            <div className="rounded-card border border-hair bg-card shadow-e-card overflow-hidden">
              <h2 className="px-4 py-3 text-label-sm font-bold text-ink border-b border-hair">Threads</h2>
              {threads.length === 0 ? (
                <EmptyState icon={MessagesSquare} title={batchId ? STRINGS.noThreads : STRINGS.noBatch} helper={batchId ? STRINGS.noThreadsHint : undefined} />
              ) : (
                <ul className="divide-y divide-hair max-h-[60vh] overflow-y-auto">
                  {threads.map((thread, i) => {
                    const key = threadKey(thread) ?? `thread-${i}`;
                    const active = String(key) === String(activeId);
                    return (
                      <li key={key}>
                        <button type="button" onClick={() => selectThread(key)} aria-current={active ? 'true' : undefined} className={`w-full text-left px-4 py-3 text-sm cursor-pointer ${active ? 'bg-acc-tint text-ink font-semibold' : 'text-ink-2 hover:bg-tile'}`}>
                          <span className="block truncate">{thread?.root?.message || thread?.message || thread?.text || 'Untitled thread'}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            <div className="rounded-card border border-hair bg-card shadow-e-card overflow-hidden flex flex-col">
              <h2 className="px-4 py-3 text-label-sm font-bold text-ink border-b border-hair">Messages</h2>
              {activeId == null ? (
                <EmptyState icon={MessagesSquare} title={STRINGS.selectThread} />
              ) : msgLoading ? <LoadingSpinner message="Loading messages..." /> : messages.length === 0 ? (
                <EmptyState icon={MessagesSquare} title={STRINGS.noMessages} helper={STRINGS.noMessagesHint} />
              ) : (
                <ul className="divide-y divide-hair max-h-[50vh] overflow-y-auto">
                  {messages.map((message, i) => (
                    <li key={message?.id ?? `msg-${i}`} className="px-4 py-3">
                      <p className="text-sm text-ink">{message?.message || message?.text || ''}</p>
                      {(message?.attachments || message?.stored_names || message?.files || []).length > 0 && (
                        <div className="mt-1.5">
                          <span className="text-micro font-semibold text-ink-3">{STRINGS.attachments}: </span>
                          {(message?.attachments || message?.stored_names || message?.files || []).map((file, index) => (
                            <a key={`${typeof file === 'string' ? file : file?.name || file?.stored_name || 'file'}-${index}`} href={typeof file === 'string' ? file : file?.url || file?.path || '#'} target="_blank" rel="noreferrer" className="text-xs text-acc underline mr-2">{typeof file === 'string' ? file : file?.name || file?.stored_name || 'file'}</a>
                          ))}
                        </div>
                      )}
                      <div className="mt-1.5 flex items-center gap-1.5">
                        {EMOJIS.map((emoji) => (
                          <button key={emoji} type="button" onClick={() => toggleReaction(message?.id, emoji)} aria-pressed={message?.reacted === emoji} className={`h-7 px-2 rounded-full border text-xs cursor-pointer ${message?.reacted === emoji ? 'border-acc bg-acc-tint' : 'border-hair bg-card'}`}>{emoji}</button>
                        ))}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {activeId != null && (
                <div className="mt-auto flex items-center gap-2 border-t border-hair p-3">
                  <input value={replyDraft} onChange={(e) => setReplyDraft(e.target.value)} placeholder={STRINGS.replyPlaceholder} aria-label={STRINGS.replyPlaceholder} className="h-9 flex-1 rounded-inner border border-hair bg-card px-3 text-sm text-ink" />
                  <button type="button" onClick={postReply} disabled={sending || !replyDraft.trim()} className="h-9 px-4 rounded-inner bg-acc text-on-acc text-sm font-semibold disabled:opacity-50 cursor-pointer">{STRINGS.send}</button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
