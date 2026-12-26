import { useState, useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { io } from 'socket.io-client';
import toast from 'react-hot-toast';
import { MessageSquareText, FileText, Hash, Plus, SendHorizontal, Trash2, Reply, Copy, Users, ArrowDown } from 'lucide-react';
import api from '../services/api';
import { fileUrl, useFileUrl } from '../utils/fileUrl';
import { socketOrigin } from '../utils/socketOrigin';
import { useAuthStore } from '../stores/authStore';
import Modal from './Modal';
import { useConfirm } from '../hooks/useConfirm';
import { ShieldIcon, UserTeacherIcon, GraduationIcon } from './Icon';

// Slash commands offered by the composer. `roles` is the visibility rule from
// the product spec; sub_admin is normalised to admin below.
const CHAT_COMMANDS = [
  { name: '/doubt', roles: ['student', 'teacher'], hint: 'Post a doubt to the batch board' },
  { name: '/solved', roles: ['student', 'teacher'], hint: 'Pick a doubt and mark it solved' },
  { name: '/assignment', roles: ['teacher', 'admin'], hint: 'Share an existing assignment' },
  { name: '/study-material', roles: ['teacher', 'admin'], hint: 'Share a study material' },
];

// Deep links use the query parameter each destination page understands.
function referenceHref(reference) {
  if (!reference || !reference.id) return null;
  if (reference.type === 'doubt') return `/dashboard/doubts?doubt=${reference.id}`;
  if (reference.type === 'assignment') return `/dashboard/assignments?assignment=${reference.id}`;
  if (reference.type === 'study_material') return `/dashboard/study-materials?material=${reference.id}`;
  return null;
}

function referenceLabel(reference) {
  if (reference?.type === 'assignment') return 'Assignment';
  if (reference?.type === 'study_material') return 'Material';
  return 'Doubt';
}

// Deterministic Discord-style avatar palette for readable initials.
const AVATAR_TONES = [
  'bg-[#5865F2] text-white',
  'bg-[#10B981] text-white',
  'bg-[#F59E0B] text-white',
  'bg-[#EF4444] text-white',
  'bg-[#8B5CF6] text-white',
  'bg-[#0EA5E9] text-white',
  'bg-[#EC4899] text-white',
  'bg-[#14B8A6] text-white',
];

function avatarClassFor(seed) {
  const s = String(seed || 'U');
  let hash = 0;
  for (let i = 0; i < s.length; i += 1) {
    hash = ((hash << 5) - hash + s.charCodeAt(i)) | 0;
  }
  return AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length];
}

function userInitials(name) {
  const parts = String(name || 'U').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'U';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function dayKey(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function formatDayDivider(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const today = dayKey(Date.now());
  const yesterday = dayKey(Date.now() - 86400000);
  const key = dayKey(ts);
  if (key === today) return 'Today';
  if (key === yesterday) return 'Yesterday';
  return d.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

function formatDiscordTimestamp(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const timeStr = d.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
  const today = dayKey(Date.now());
  const yesterday = dayKey(Date.now() - 86400000);
  const key = dayKey(ts);
  if (key === today) return `Today at ${timeStr}`;
  if (key === yesterday) return `Yesterday at ${timeStr}`;
  const dateStr = d.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
  });
  return `${dateStr} at ${timeStr}`;
}

function formatShortClock(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function ChatMedia({ mediaUrl, mediaType, mediaName }) {
  const signedSrc = useFileUrl(mediaUrl) || fileUrl(mediaUrl);
  if (!signedSrc) {
    return (
      <div className="h-24 w-44 rounded-lg bg-inset animate-pulse flex items-center justify-center text-micro text-ink-4 border border-hair">
        Loading attachment…
      </div>
    );
  }
  if (mediaType === 'image') {
    return (
      <a href={signedSrc} target="_blank" rel="noopener noreferrer" className="block w-fit max-w-full">
        <img
          src={signedSrc}
          alt={mediaName}
          className="max-h-72 max-w-full sm:max-w-md w-auto object-contain rounded-lg border border-hair bg-inset hover:opacity-95 transition-opacity"
        />
      </a>
    );
  }
  if (mediaType === 'video') {
    return <video src={signedSrc} controls playsInline className="max-h-72 w-full sm:max-w-md rounded-lg border border-hair bg-black" />;
  }
  return (
    <a
      href={signedSrc}
      target="_blank"
      rel="noopener noreferrer"
      className="flex items-center gap-2.5 p-3 rounded-lg bg-inset hover:bg-tile text-ink border border-hair transition-colors w-fit max-w-full sm:max-w-sm"
    >
      <div className="w-9 h-9 rounded-md bg-acc-tint text-acc-ink flex items-center justify-center shrink-0">
        <FileText className="w-4 h-4" />
      </div>
      <div className="min-w-0">
        <span className="block text-xs font-semibold text-ink truncate max-w-[200px] sm:max-w-[240px]">{mediaName}</span>
        <span className="block text-micro text-ink-4">Open attachment</span>
      </div>
    </a>
  );
}

// Doubt titles are short and single-line; the full text stays in description.
function doubtTitleFrom(text) {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > 80 ? `${oneLine.slice(0, 77).trimEnd()}...` : oneLine;
}

// Parse optional Discord-style reply prefix (`> @Name: snippet\nbody`).
function parseReplyPrefix(text) {
  const raw = String(text || '');
  const m = raw.match(/^>\s*@([^:\n]{1,60}):\s*([^\n]*)\n([\s\S]*)$/);
  if (!m) return { reply: null, body: raw };
  return { reply: { name: m[1].trim(), snippet: m[2].trim() }, body: m[3] };
}

export default function BatchChat({ batchId, batchKey, batchName, memberCount, type, courseId }) {
  const confirm = useConfirm();
  const [messages, setMessages] = useState([]);
  const [newMessage, setNewMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [isTyping, setIsTyping] = useState(false);
  const [typingUsers, setTypingUsers] = useState(new Set());
  const [tick, setTick] = useState(0); // increments every minute to refresh relative timestamps
  const [showCommands, setShowCommands] = useState(false);
  const [activeCommandIndex, setActiveCommandIndex] = useState(0);
  const [pendingReference, setPendingReference] = useState(null);
  const [replyingTo, setReplyingTo] = useState(null); // { user_name, snippet }
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const scrollContainerRef = useRef(null);
  const [picker, setPicker] = useState(null); // 'solved' | 'assignment' | 'study-material'
  const [pickerItems, setPickerItems] = useState([]);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerError, setPickerError] = useState('');
  const [pickerSelection, setPickerSelection] = useState(null);
  const [pickerBusy, setPickerBusy] = useState(false);
  const messagesEndRef = useRef(null);
  const socketRef = useRef(null);
  const typingTimeoutRef = useRef(null);
  const fileInputRef = useRef(null);
  const inputRef = useRef(null);
  const sendLockRef = useRef(false); // synchronous double-submit guard
  const user = useAuthStore((state) => state.user);
  const isViewOnly = user?.role === 'channel_partner' && type !== 'internal';
  const commandRole = user?.role === 'sub_admin' ? 'admin' : user?.role;
  // Staff read and moderate cohort chat without being enrolled. Internal chat is
  // staff-only already, so the composer is only labelled in standard chat.
  const isStaffPoster = ['admin', 'sub_admin'].includes(user?.role) && type !== 'internal';
  const canModerate = ['admin', 'sub_admin'].includes(user?.role);
  // REST calls use the opaque key; the socket room still uses the numeric id
  // because server.js validates membership against batches.id.
  const chatRef = batchKey || batchId;
  
  function initializeSocket() {
    // Same-origin by default: a build with no VITE_API_URL, or with the relative
    // "/api" the deploy writes, must not connect the socket to the developer's
    // laptop. nginx proxies /socket.io to the Node process on this same host.
    // socketOrigin() also handles a cross-origin VITE_API_URL correctly.
    const socketUrl = socketOrigin();
    // The server rejects tokenless handshakes (server.js io.use). Without auth
    // this socket never connected and batch chat was silently dead.
    socketRef.current = io(socketUrl, { auth: { token: localStorage.getItem('token') } });

    socketRef.current.on('connect', () => {
      console.log('Connected to batch chat');
      // Register user for single-session enforcement
      if (user?.id) {
        socketRef.current.emit('register-user', user.id);
      }
      socketRef.current.emit('join-batch-chat', { batchId, type });
    });

    // Session invalidated by new login on another device
    socketRef.current.on('session-invalidated', () => {
      toast.error('You have been logged in on another device. Please log in again.', { duration: 8000 });
      setTimeout(() => {
        useAuthStore.getState().logout();
        window.location.href = '/login';
      }, 2000);
    });

    // Message blocked by content filter
    socketRef.current.on('message-blocked', (data) => {
      toast.error(data.reason || 'Message blocked: contact info not allowed.', { duration: 5000 });
    });

    socketRef.current.on('new-batch-message', (data) => {
      // Isolate messages by type
      const messageType = data.type || null;
      const currentType = type || null;
      if (messageType !== currentType) return;

      // Ensure proper type comparison (user_id might be string or number)
      const messageUserId = data.message.user_id;
      const currentUserId = user?.id;
      
      if (!currentUserId) return; // Wait for user to be available
      
      const isOwnMessage = String(messageUserId) === String(currentUserId);
      
      if (!isOwnMessage) {
        toast.success(`New message from ${data.message.user_name}`, {
          duration: 3000,
          position: 'top-right',
        });
      }
      setMessages((prev) => [...prev, data.message]);
    });

    socketRef.current.on('user-typing-batch', (data) => {
      if (data.userId !== user?.id) {
        setTypingUsers((prev) => new Set(prev).add(data.userName));
        setTimeout(() => {
          setTypingUsers((prev) => {
            const newSet = new Set(prev);
            newSet.delete(data.userName);
            return newSet;
          });
        }, 3000);
      }
    });
  }
  
  /** Pure loader — no state, so the mount effect can await it behind a guard. */
  async function loadMessages(ref, kind) {
    const response = await api.get(`/batch-chat/${ref}/messages?limit=100${kind ? `&type=${kind}` : ''}`);
    // Messages are already in chronological order (oldest first) from backend
    return response.data.messages || [];
  }
  
  const handleTyping = () => {
    if (!isTyping && user?.id) {
      setIsTyping(true);
      socketRef.current?.emit('batch-typing', {
        batchId,
        type,
        userId: user.id,
        userName: user.name
      });
    }
    
    clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = setTimeout(() => {
      setIsTyping(false);
    }, 1000);
  };
  
  const closeCommands = () => {
    setShowCommands(false);
    setActiveCommandIndex(0);
  };

  const closePicker = () => {
    setPicker(null);
    setPickerItems([]);
    setPickerSelection(null);
    setPickerError('');
  };

  const openPicker = async (kind) => {
    setPicker(kind);
    setPickerItems([]);
    setPickerSelection(null);
    setPickerError('');
    setPickerLoading(true);
    try {
      let items = [];
      if (kind === 'solved') {
        // No status filter: both open and resolved doubts are selectable.
        const res = await api.get(`/doubts/batch/${batchId}`);
        items = res.data.doubts || [];
      } else if (kind === 'assignment') {
        if (!courseId) throw new Error('This batch has no course attached');
        const res = await api.get(`/assignments/course/${courseId}`, { params: { batchId } });
        items = res.data.assignments || [];
      } else if (kind === 'study-material') {
        const res = await api.get(`/study-materials/batch/${batchId}`);
        items = res.data.materials || [];
      }
      setPickerItems(items);
    } catch (error) {
      setPickerError(error.response?.data?.error || error.message || 'Failed to load');
    } finally {
      setPickerLoading(false);
    }
  };

  const selectCommand = (command) => {
    closeCommands();
    if (!command) return;

    if (command.name === '/doubt') {
      // The text after the command becomes the doubt.
      setNewMessage('/doubt ');
      requestAnimationFrame(() => inputRef.current?.focus());
      return;
    }

    setNewMessage('');
    setPendingReference(null);
    openPicker(
      command.name === '/solved'
        ? 'solved'
        : command.name === '/assignment'
          ? 'assignment'
          : 'study-material'
    );
  };

  const postChatMessage = async (text, reference) => {
    const response = await api.post(`/batch-chat/${chatRef}/messages${type ? `?type=${type}` : ''}`, {
      message: text,
      ...(reference ? { reference } : {}),
    });

    socketRef.current?.emit('send-batch-message', {
      batchId,
      type,
      message: response.data.message
    });
    return response.data.message;
  };

  const handleSendMessage = async (e) => {
    e.preventDefault();

    if (isViewOnly || sendLockRef.current) return;

    const raw = newMessage.trim();
    if (!raw) {
      if (pendingReference) toast.error('Write a message for the attached item');
      return;
    }

    closeCommands();

    // A bare command typed and submitted (e.g. selection skipped) must never be
    // posted as text — open its picker instead.
    const bareCommand = raw.match(/^\/(doubt|solved|assignment|study-material)$/i);
    if (bareCommand) {
      if (pendingReference) {
        toast.error('Send or remove the attached item first');
        return;
      }
      const command = CHAT_COMMANDS.find((c) => c.name === `/${bareCommand[1].toLowerCase()}`);
      if (!command || !command.roles.includes(commandRole)) {
        toast.error('That command is not available for your role');
        return;
      }
      if (command.name === '/doubt') {
        toast.error('Add your doubt after /doubt');
        return;
      }
      setNewMessage('');
      openPicker(
        command.name === '/solved'
          ? 'solved'
          : command.name === '/assignment'
            ? 'assignment'
            : 'study-material'
      );
      return;
    }

    // Outstanding assignment/material attachment: this message carries it.
    if (pendingReference) {
      sendLockRef.current = true;
      setSending(true);
      try {
        await postChatMessage(raw, pendingReference);
        setNewMessage('');
        setPendingReference(null);
        setIsTyping(false);
      } catch (error) {
        console.error('Error sending message:', error);
        toast.error(error.response?.data?.error || 'Failed to send message');
      } finally {
        sendLockRef.current = false;
        setSending(false);
      }
      return;
    }

    // /doubt <text>: create exactly one doubt, then post the chat message with
    // the reference the server stored. The lock above is set synchronously, so
    // a double Enter cannot create two doubts.
    const doubtCommand = raw.match(/^\/doubt\s+([\s\S]+)$/i);
    if (doubtCommand) {
      const text = doubtCommand[1].trim();
      if (!text) {
        toast.error('Add your doubt after /doubt');
        return;
      }

      sendLockRef.current = true;
      setSending(true);
      try {
        const title = doubtTitleFrom(text) || 'Doubt from batch chat';
        const created = await api.post(`/doubts/batch/${batchId}`, {
          title,
          description: text,
        });
        const doubt = created.data.doubt;
        await postChatMessage(text, {
          type: 'doubt',
          id: doubt.id,
          title: doubt.title || title,
        });
        setNewMessage('');
        setIsTyping(false);
        toast.success('Doubt posted to the batch board');
      } catch (error) {
        console.error('Error posting doubt:', error);
        toast.error(error.response?.data?.error || 'Failed to post doubt');
      } finally {
        sendLockRef.current = false;
        setSending(false);
      }
      return;
    }

    sendLockRef.current = true;
    setSending(true);
    try {
      const payloadText = replyingTo
        ? `> @${replyingTo.user_name}: ${replyingTo.snippet}\n${raw}`
        : raw;
      await postChatMessage(payloadText, null);

      setNewMessage('');
      setReplyingTo(null);
      setIsTyping(false);
    } catch (error) {
      console.error('Error sending message:', error);
      toast.error(error.response?.data?.error || 'Failed to send message');
    } finally {
      sendLockRef.current = false;
      setSending(false);
    }
  };
  
  const handleFileUpload = async (e) => {
    const file = e.target.files[0];
    if (!file) return;

    const isImage = file.type.startsWith('image/');
    const maxImageSize = 25 * 1024 * 1024; // 25MB
    const maxDocSize = 50 * 1024 * 1024; // 50MB

    if (isImage && file.size > maxImageSize) {
      toast.error('Image file too large (max 25MB)');
      return;
    }

    if (!isImage && file.size > maxDocSize) {
      toast.error('Document file too large (max 50MB)');
      return;
    }

    setSending(true);
    const formData = new FormData();
    formData.append('file', file);

    try {
      const response = await api.post(`/batch-chat/${chatRef}/upload${type ? `?type=${type}` : ''}`, formData, {
        headers: {
          'Content-Type': 'multipart/form-data'
        }
      });
      
      // Emit to socket for real-time update
      socketRef.current?.emit('send-batch-message', {
        batchId,
        type,
        message: response.data.message
      });
      
    } catch (error) {
      console.error('Error uploading file:', error);
      toast.error(error.response?.data?.error || 'Failed to upload media');
    } finally {
      setSending(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };
  
  const attachPickerSelection = () => {
    const item = pickerItems.find((i) => String(i.id) === String(pickerSelection));
    if (!item) return;
    setPendingReference({
      type: picker === 'assignment' ? 'assignment' : 'study_material',
      id: item.id,
      title: item.title,
    });
    closePicker();
    toast.success('Attached — write your message and send');
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const confirmSolved = async () => {
    const doubt = pickerItems.find((i) => String(i.id) === String(pickerSelection));
    if (!doubt || pickerBusy) return;

    const isStaff = ['teacher', 'admin', 'sub_admin'].includes(user?.role);
    const canResolve = isStaff || String(doubt.student_id) === String(user?.id);
    const alreadyResolved = doubt.status === 'resolved';

    setPickerBusy(true);
    try {
      // Only call the solve endpoint when the caller actually has permission;
      // everyone else simply shares the doubt in chat.
      if (!alreadyResolved && canResolve) {
        await api.put(`/doubts/${doubt.id}/resolve`);
      }
      const resolved = alreadyResolved || canResolve;
      await postChatMessage(
        resolved ? `Doubt resolved: ${doubt.title}` : `Doubt: ${doubt.title}`,
        { type: 'doubt', id: doubt.id, title: doubt.title }
      );
      toast.success(!alreadyResolved && canResolve ? 'Doubt marked solved' : 'Doubt shared in chat');
      closePicker();
    } catch (error) {
      console.error('Error sharing solved doubt:', error);
      toast.error(error.response?.data?.error || 'Failed to share doubt');
    } finally {
      setPickerBusy(false);
    }
  };

  const handleDeleteMessage = async (messageId) => {
    if (
      !(await confirm({
        title: 'Delete this message?',
        message: 'It is removed for everyone in the batch.',
        confirmLabel: 'Delete',
      }))
    ) {
      return;
    }
    
    try {
      await api.delete(`/batch-chat/${chatRef}/messages/${messageId}${type ? `?type=${type}` : ''}`);
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
      toast.success('Message deleted');
    } catch (error) {
      console.error('Error deleting message:', error);
      toast.error('Failed to delete message');
    }
  };
  
  const getRoleColor = (role) => {
    switch (role) {
      case 'admin':
      case 'sub_admin': return 'text-bad';
      case 'teacher': return 'text-acc-ink';
      case 'student': return 'text-ok-ink';
      default: return 'text-ink-2';
    }
  };
  
  const getRoleBadge = (role) => {
    switch (role) {
      case 'admin':
      case 'sub_admin': return <ShieldIcon className="w-3.5 h-3.5" />;
      case 'teacher': return <UserTeacherIcon className="w-3.5 h-3.5" />;
      case 'student': return <GraduationIcon className="w-3.5 h-3.5" />;
      default: return null;
    }
  };
  
  useEffect(() => {
    let cancelled = false;
    
    loadMessages(chatRef, type)
      .then((list) => {
        if (!cancelled) setMessages(list);
      })
      .catch((error) => {
        if (!cancelled) {
          console.error('Error fetching messages:', error);
          toast.error('Failed to load messages');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    
    initializeSocket();
    
    // Refresh the relative timestamps ("5m ago") once a minute, and re-sync missed
    // messages whenever the mobile/PWA tab returns to foreground or regains network.
    const interval = setInterval(() => setTick((t) => t + 1), 60000);
    const syncMissed = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (socketRef.current?.connected) {
        socketRef.current.emit('get-batch-history', { batchId, type, limit: 150 });
      } else {
        loadMessages(chatRef, type).then((list) => { if (!cancelled) setMessages(list); }).catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', syncMissed);
    window.addEventListener('online', syncMissed);

    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener('visibilitychange', syncMissed);
      window.removeEventListener('online', syncMissed);
      if (socketRef.current) {
        socketRef.current.emit('leave-batch-chat', { batchId, type });
        socketRef.current.disconnect();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batchId, batchKey, type]);
  
  // Auto-grow composer textarea smoothly up to 128px, hiding scrollbar on 1-line.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    if (!newMessage) {
      el.style.height = '36px';
      el.style.overflowY = 'hidden';
      return;
    }
    el.style.height = 'auto';
    const nextH = Math.min(el.scrollHeight, 128);
    el.style.height = `${Math.max(36, nextH)}px`;
    el.style.overflowY = el.scrollHeight > 128 ? 'auto' : 'hidden';
  }, [newMessage]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);
  
  // Plain derivations (no useMemo): the component early-returns while loading.
  const commandToken = /^\/[^\s]*$/.test(newMessage) ? newMessage.toLowerCase() : null;
  const visibleCommands = commandToken && !isViewOnly
    ? CHAT_COMMANDS.filter(
        (command) => command.roles.includes(commandRole) && command.name.startsWith(commandToken)
      )
    : [];
  const commandsOpen = showCommands && visibleCommands.length > 0;
  const activeCommand = commandsOpen
    ? visibleCommands[Math.min(activeCommandIndex, visibleCommands.length - 1)]
    : null;
  const pickerItem = pickerItems.find((item) => String(item.id) === String(pickerSelection));
  const pickerTitle =
    picker === 'solved'
      ? 'Share a solved doubt'
      : picker === 'assignment'
        ? 'Share an assignment'
        : 'Share a study material';
  const pickerEmpty =
    picker === 'solved'
      ? 'No doubts have been posted in this batch yet.'
      : picker === 'assignment'
        ? 'No assignments have been published for this batch yet.'
        : 'No study materials have been published for this batch yet.';

  const channelSlug = String(batchName || 'cohort-chat')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'cohort-chat';

  const shortChannelLabel = String(batchName || 'chat').trim();

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full bg-card">
        <div className="text-center">
          <MessageSquareText className="w-10 h-10 text-acc mx-auto mb-2 animate-pulse" />
          <div className="text-ink-3 text-sm">Loading channel…</div>
        </div>
      </div>
    );
  }
  
  return (
    <div className="flex flex-col h-full min-h-0 min-w-0 bg-card">
      {/* Discord-style channel header */}
      <div className="hidden lg:flex px-4 h-12 border-b border-hair bg-card items-center justify-between gap-3 shrink-0 min-w-0">
        <div className="flex items-center gap-2 min-w-0">
          <Hash className="w-5 h-5 text-ink-3 shrink-0" aria-hidden="true" />
          <h3 className="font-bold text-sm text-ink truncate">{batchName}</h3>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {Number.isFinite(Number(memberCount)) && (
            <span className="inline-flex items-center gap-1 rounded-md bg-inset border border-hair px-2 py-0.5 text-[11px] font-medium text-ink-3 tabular-nums">
              <Users className="w-3 h-3" aria-hidden="true" />
              {memberCount}
            </span>
          )}
          <span className="rounded-md bg-inset border border-hair px-2 py-0.5 text-[11px] font-mono text-ink-3 tabular-nums">
            {messages.length} msg{messages.length === 1 ? '' : 's'}
          </span>
        </div>
      </div>
      
      {/* Discord-style grouped message feed */}
      <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={scrollContainerRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          setShowJumpBottom(el.scrollHeight - el.scrollTop - el.clientHeight > 160);
        }}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain py-3 bg-card"
      >
        {messages.length === 0 ? (
          <div className="px-4 sm:px-6 pt-12 pb-6 flex flex-col justify-end min-h-full">
            <div className="w-14 h-14 bg-tile text-ink rounded-full flex items-center justify-center mb-3 border border-hair">
              <Hash className="w-8 h-8" aria-hidden="true" />
            </div>
            <p className="font-bold text-ink text-xl sm:text-2xl tracking-tight break-words">
              Welcome to #{channelSlug}!
            </p>
            <p className="text-xs sm:text-sm text-ink-3 mt-1">
              This is the start of the {shortChannelLabel} channel. Say hello or type <span className="font-mono font-semibold text-ink-2">/</span> for commands.
            </p>
          </div>
        ) : (
          <div className="pb-1">
            {messages.map((message, idx) => {
              const isOwn = user?.id && String(message.user_id) === String(user.id);
              const messageRole = message.user_role || (isOwn ? user?.role : null);
              const isStaffMessage = messageRole === 'admin' || messageRole === 'sub_admin';
              const isTeacherMessage = messageRole === 'teacher';
              const prev = idx > 0 ? messages[idx - 1] : null;
              const currentDay = dayKey(message.created_at);
              const prevDay = prev ? dayKey(prev.created_at) : null;
              const showDayDivider = !prev || currentDay !== prevDay;
              const prevTime = prev ? new Date(prev.created_at).getTime() : 0;
              const curTime = new Date(message.created_at).getTime();
              const parsedMsg = parseReplyPrefix(message.message);
              const isGrouped =
                !showDayDivider &&
                !parsedMsg.reply &&
                prev &&
                String(prev.user_id) === String(message.user_id) &&
                (prev.user_role || null) === (message.user_role || null) &&
                curTime - prevTime < 5 * 60 * 1000 &&
                !Number.isNaN(curTime - prevTime);
              const canDelete = isOwn || canModerate;
              const copyText = parsedMsg.body || message.message || '';

              return (
                <div key={message.id}>
                  {showDayDivider && (
                    <div className="flex items-center gap-3 px-3.5 sm:px-4 my-3 select-none" role="separator">
                      <span className="h-px flex-1 bg-hair" />
                      <span className="text-[11px] font-semibold text-ink-4 shrink-0">
                        {formatDayDivider(message.created_at)}
                      </span>
                      <span className="h-px flex-1 bg-hair" />
                    </div>
                  )}

                  <div
                    className={`group relative flex flex-col px-3.5 sm:px-4 hover:bg-inset/70 transition-colors min-w-0 ${
                      isGrouped ? 'py-0.5' : 'pt-2.5 pb-0.5 mt-1'
                    }`}
                  >
                    {/* Discord-style curved reply reference line */}
                    {parsedMsg.reply && (
                      <div className="flex items-center gap-1.5 pl-[18px] mb-1 min-w-0 text-[11px] text-ink-3">
                        <span className="w-5 h-2.5 border-t-2 border-l-2 border-hairS rounded-tl-md shrink-0 mt-1" aria-hidden="true" />
                        <span className="font-semibold text-ink-2 shrink-0">@{parsedMsg.reply.name}</span>
                        <span className="truncate opacity-80">{parsedMsg.reply.snippet || 'Attachment'}</span>
                      </div>
                    )}
                    <div className="flex items-start gap-3 min-w-0">
                    {/* Left gutter: avatar on group start, hover timestamp on follow-ups */}
                    <div className="w-9 shrink-0 flex justify-center">
                      {isGrouped ? (
                        <span
                          className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 text-[10px] font-mono text-ink-4 leading-[22px] select-none transition-opacity"
                          aria-hidden="true"
                        >
                          {formatShortClock(message.created_at)}
                        </span>
                      ) : (
                        <div
                          className={`mt-0.5 w-9 h-9 rounded-full flex items-center justify-center text-xs font-bold select-none shadow-xs ${avatarClassFor(message.user_name || message.user_id)}`}
                          aria-hidden="true"
                        >
                          {userInitials(message.user_name)}
                        </div>
                      )}
                    </div>

                    {/* Message body */}
                    <div className="min-w-0 flex-1 pr-8 sm:pr-10">
                      {!isGrouped && (
                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 mb-0.5">
                          <span className={`text-[15px] sm:text-sm font-semibold leading-tight ${getRoleColor(messageRole)}`}>
                            {message.user_name}
                          </span>
                          {isStaffMessage && (
                            <span className="inline-flex items-center gap-0.5 text-[10px] font-bold uppercase tracking-wider bg-bad-tint text-bad-ink border border-bad-hair px-1.5 py-px rounded">
                              {getRoleBadge(messageRole)}
                              Staff
                            </span>
                          )}
                          {!isStaffMessage && isTeacherMessage && type !== 'internal' && (
                            <span className="inline-flex items-center gap-0.5 text-[10px] font-bold uppercase tracking-wider bg-[#5865F2]/15 text-[#5865F2] dark:text-[#A5B4FC] border border-[#5865F2]/25 px-1.5 py-px rounded">
                              {getRoleBadge(messageRole)}
                              Teacher
                            </span>
                          )}
                          <span
                            className="text-[11px] text-ink-4 font-normal"
                            title={new Date(message.created_at).toLocaleString('en-IN', {
                              timeZone: 'Asia/Kolkata',
                              hour: '2-digit',
                              minute: '2-digit',
                              day: '2-digit',
                              month: 'short',
                              hour12: true,
                            })}
                          >
                            {formatDiscordTimestamp(message.created_at)}
                            <span className="sr-only">{tick}</span>
                          </span>
                        </div>
                      )}

                      {parsedMsg.body && (
                        <p className="text-[15px] sm:text-sm text-ink whitespace-pre-wrap break-words leading-[1.45]">
                          {parsedMsg.body}
                        </p>
                      )}

                      {message.media_url && (
                        <div className="mt-1.5 max-w-full">
                          <ChatMedia
                            mediaUrl={message.media_url}
                            mediaType={message.media_type}
                            mediaName={message.media_name}
                          />
                        </div>
                      )}

                      {message.reference && referenceHref(message.reference) && (
                        <Link
                          to={referenceHref(message.reference)}
                          className="mt-1.5 block w-full max-w-sm rounded-r-lg rounded-l-sm border border-hair border-l-[3px] border-l-[#5865F2] bg-inset/80 hover:bg-tile px-3 py-2 transition-colors"
                          title={`Open ${referenceLabel(message.reference).toLowerCase()}`}
                        >
                          <span className="block text-[10px] font-bold uppercase tracking-wider text-ink-4">
                            {referenceLabel(message.reference)}
                          </span>
                          <span className="mt-0.5 flex items-center justify-between gap-2 text-xs sm:text-sm font-semibold text-ink">
                            <span className="truncate">
                              {message.reference.title || `#${message.reference.id}`}
                            </span>
                            <svg className="w-3.5 h-3.5 text-ink-4 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M7 17L17 7m0 0H8m9 0v9" />
                            </svg>
                          </span>
                        </Link>
                      )}
                    </div>

                    {/* Discord-style floating action bar (Reply, Copy, Delete) */}
                    <div className="absolute right-2.5 sm:right-3 -top-2.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 max-sm:opacity-80 max-sm:top-1 transition-opacity flex items-center rounded-md border border-hair bg-card shadow-e-card z-10 overflow-hidden">
                      {!isViewOnly && (
                        <button
                          type="button"
                          onClick={() => {
                            const snippet = (parsedMsg.body || message.media_name || 'Message')
                              .replace(/\s+/g, ' ')
                              .trim()
                              .slice(0, 72);
                            setReplyingTo({ user_name: message.user_name, snippet });
                            requestAnimationFrame(() => inputRef.current?.focus());
                          }}
                          title="Reply"
                          aria-label="Reply to message"
                          className="p-1.5 text-ink-3 hover:text-ink hover:bg-inset transition-colors cursor-pointer"
                        >
                          <Reply className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      )}
                      {copyText && (
                        <button
                          type="button"
                          onClick={() => {
                            navigator.clipboard?.writeText(copyText)
                              .then(() => toast.success('Copied', { duration: 1500, position: 'bottom-center' }))
                              .catch(() => {});
                          }}
                          title="Copy text"
                          aria-label="Copy message text"
                          className="hidden sm:inline-flex p-1.5 text-ink-3 hover:text-ink hover:bg-inset transition-colors cursor-pointer"
                        >
                          <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      )}
                      {canDelete && (
                        <button
                          type="button"
                          onClick={() => handleDeleteMessage(message.id)}
                          title={isOwn ? 'Delete message' : 'Remove message (staff)'}
                          aria-label={isOwn ? 'Delete message' : 'Remove message as staff'}
                          className="p-1.5 text-ink-3 hover:text-bad hover:bg-bad-tint/60 transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        
        {typingUsers.size > 0 && (
          <div className="flex items-center gap-2 text-xs text-ink-3 px-4 py-1.5">
            <div className="flex gap-0.5">
              <span className="w-1.5 h-1.5 bg-ink-3 rounded-full animate-bounce" style={{ animationDuration: '1s' }} />
              <span className="w-1.5 h-1.5 bg-ink-3 rounded-full animate-bounce" style={{ animationDuration: '1s', animationDelay: '0.2s' }} />
              <span className="w-1.5 h-1.5 bg-ink-3 rounded-full animate-bounce" style={{ animationDuration: '1s', animationDelay: '0.4s' }} />
            </div>
            <span className="truncate font-medium">
              <strong className="text-ink-2">{Array.from(typingUsers).join(', ')}</strong> {typingUsers.size === 1 ? 'is' : 'are'} typing…
            </span>
          </div>
        )}
        
        <div ref={messagesEndRef} />
      </div>
      {showJumpBottom && (
        <button
          type="button"
          onClick={() => messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10 inline-flex items-center gap-1.5 rounded-full border border-hair bg-card px-3 py-1.5 text-xs font-semibold text-ink shadow-e-float hover:bg-inset cursor-pointer"
        >
          <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
          Jump to latest
        </button>
      )}
      </div>
      
      {/* Discord-style unified composer bar */}
      <div className="relative px-3 sm:px-4 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] bg-card border-t border-hair shrink-0 min-w-0">
        {replyingTo && (
          <div className="flex items-center justify-between gap-2 mb-1.5 rounded-t-lg border border-b-0 border-hair bg-inset/80 px-3 py-1.5 text-xs min-w-0">
            <span className="truncate text-ink-3">
              Replying to <strong className="text-ink font-semibold">@{replyingTo.user_name}</strong>
              {replyingTo.snippet ? ` — “${replyingTo.snippet}”` : ''}
            </span>
            <button
              type="button"
              onClick={() => setReplyingTo(null)}
              aria-label="Cancel reply"
              className="text-ink-3 hover:text-ink font-bold shrink-0 cursor-pointer px-1"
            >
              ×
            </button>
          </div>
        )}
        {commandsOpen && (
          <div
            id="batch-chat-command-list"
            role="listbox"
            aria-label="Chat commands"
            className="absolute bottom-full left-3 right-3 sm:left-4 sm:right-4 mb-2 z-sticky bg-card border border-hair rounded-xl shadow-e-float overflow-hidden py-1"
          >
            {visibleCommands.map((command, index) => {
              const isActive = index === Math.min(activeCommandIndex, visibleCommands.length - 1);
              return (
                <button
                  key={command.name}
                  type="button"
                  role="option"
                  id={`chat-cmd-${command.name.slice(1)}`}
                  aria-selected={isActive}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setActiveCommandIndex(index)}
                  onClick={() => selectCommand(command)}
                  className={`w-full text-left px-3.5 py-2.5 flex items-center justify-between gap-3 cursor-pointer transition-colors ${
                    isActive ? 'bg-acc-tint' : 'hover:bg-tile'
                  }`}
                >
                  <span className="min-w-0">
                    <span className={`block font-mono text-xs font-bold ${isActive ? 'text-acc-ink' : 'text-ink'}`}>
                      {command.name}
                    </span>
                    <span className="block text-micro text-ink-3 truncate">{command.hint}</span>
                  </span>
                  {isActive && (
                    <span className="hidden sm:inline text-micro font-mono text-ink-4 shrink-0">Enter</span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {pendingReference && (
          <div className="flex items-center gap-2 mb-2 rounded-lg border border-acc-hair bg-acc-tint px-3 py-1.5 text-micro text-acc-ink min-w-0">
            <span className="uppercase tracking-wider text-micro font-bold opacity-75 shrink-0">
              {referenceLabel(pendingReference)}
            </span>
            <span className="truncate flex-1 font-semibold">{pendingReference.title}</span>
            <button
              type="button"
              onClick={() => setPendingReference(null)}
              className="text-ink-3 hover:text-bad font-bold shrink-0 cursor-pointer px-1"
              aria-label="Remove attached item"
            >
              ×
            </button>
          </div>
        )}

        {isStaffPoster && (
          <div className="flex items-center gap-1.5 mb-1.5 px-1">
            <span className="text-[10px] font-bold uppercase tracking-wider bg-bad-tint text-bad-ink border border-bad-hair px-1.5 py-px rounded">
              Staff
            </span>
            <span className="text-micro text-ink-4">
              Posting as staff
            </span>
          </div>
        )}

        <form
          onSubmit={handleSendMessage}
          className="flex items-end gap-1.5 sm:gap-2 rounded-2xl border border-hair bg-inset px-2 py-1.5 focus-within:border-acc/60 focus-within:ring-2 focus-within:ring-acc/15 transition-all min-w-0"
        >
          <input
            type="file"
            ref={fileInputRef}
            onChange={handleFileUpload}
            className="hidden"
            accept="image/*,video/*,.pdf,.doc,.docx,.txt"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={sending || isViewOnly}
            className="w-9 h-9 rounded-full bg-card hover:bg-tile text-ink-2 disabled:opacity-40 transition-colors shrink-0 flex items-center justify-center border border-hair/70 cursor-pointer"
            title="Upload file"
            aria-label="Attach file"
          >
            <Plus className="w-5 h-5" aria-hidden="true" />
          </button>
          
          <textarea
            ref={inputRef}
            rows={1}
            value={newMessage}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={commandsOpen}
            aria-controls="batch-chat-command-list"
            aria-activedescendant={activeCommand ? `chat-cmd-${activeCommand.name.slice(1)}` : undefined}
            onChange={(e) => {
              const value = e.target.value;
              setNewMessage(value);
              if (/^\/[^\s]*$/.test(value)) {
                setShowCommands(true);
                setActiveCommandIndex(0);
              } else {
                setShowCommands(false);
              }
              handleTyping();
            }}
            onKeyDown={(e) => {
              if (commandsOpen) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setActiveCommandIndex((index) => (index + 1) % visibleCommands.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setActiveCommandIndex((index) => (index - 1 + visibleCommands.length) % visibleCommands.length);
                  return;
                }
                if (e.key === 'Enter') {
                  e.preventDefault();
                  selectCommand(activeCommand);
                  return;
                }
                if (e.key === 'Escape' || e.key === 'Tab') {
                  if (e.key === 'Escape') e.preventDefault();
                  closeCommands();
                  return;
                }
              }
              if (e.key === 'Escape') {
                closeCommands();
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSendMessage(e);
              }
            }}
            placeholder={isViewOnly
              ? 'View-only channel'
              : 'Message…'}
            aria-label={isStaffPoster ? 'Post as staff' : 'Message'}
            autoComplete="off"
            maxLength={2000}
            className="min-w-0 flex-1 h-9 min-h-[36px] max-h-32 overflow-hidden resize-none border-0 bg-transparent px-2 py-[7px] text-[16px] sm:text-sm leading-[20px] text-ink placeholder:text-ink-4 placeholder:truncate focus:outline-none focus:ring-0 disabled:opacity-60 scrollbar-none"
            style={{ minHeight: '36px' }}
            disabled={sending || isViewOnly}
          />
          
          <button
            type="submit"
            disabled={!newMessage.trim() || sending || isViewOnly}
            className="h-9 w-9 rounded-full bg-acc hover:bg-acc-ink text-on-acc flex items-center justify-center disabled:opacity-35 disabled:cursor-not-allowed transition-all shrink-0 cursor-pointer"
            title="Send message"
            aria-label="Send message"
          >
            {sending ? (
              <span className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" />
            ) : (
              <SendHorizontal className="w-4 h-4" aria-hidden="true" />
            )}
          </button>
        </form>

        <div className="hidden sm:flex items-center justify-between gap-2 mt-1.5 px-1 text-micro text-ink-4">
          <span>Type <span className="font-mono font-semibold text-ink-3">/</span> for commands · Shift+Enter for new line</span>
          <span className={newMessage.length > 1800 ? 'text-warn-ink font-semibold' : ''}>{newMessage.length}/2000</span>
        </div>
        {newMessage.length > 1600 && (
          <div className="flex sm:hidden justify-end mt-1 px-1 text-micro font-mono text-warn-ink">
            {newMessage.length}/2000
          </div>
        )}
      </div>

      <Modal open={picker !== null} onClose={closePicker} title={pickerTitle} subtitle="Only items from this batch are shown." size="md">
        <div className="space-y-3">
          {pickerLoading ? (
            <div className="py-8 text-center text-xs text-ink-3">Loading...</div>
          ) : pickerError ? (
            <div className="py-6 text-center text-xs text-bad">{pickerError}</div>
          ) : pickerItems.length === 0 ? (
            <div className="py-6 text-center text-xs text-ink-3">{pickerEmpty}</div>
          ) : (
            <div role="listbox" aria-label={pickerTitle} className="max-h-72 overflow-y-auto space-y-1.5 pr-1">
              {pickerItems.map((item) => {
                const selected = String(pickerSelection) === String(item.id);
                const canResolve =
                  ['teacher', 'admin', 'sub_admin'].includes(user?.role) ||
                  String(item.student_id) === String(user?.id);
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => setPickerSelection(item.id)}
                    className={`w-full text-left rounded-inner border px-3 py-2.5 text-xs transition-colors cursor-pointer ${
                      selected
                        ? 'border-acc bg-acc-tint text-acc-ink'
                        : 'border-hair bg-card text-ink hover:bg-tile'
                    }`}
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span className="font-semibold truncate">{item.title}</span>
                      {picker === 'solved' && (
                        <span
                          className={`text-micro font-bold uppercase px-1.5 py-0.5 rounded-full shrink-0 ${
                            item.status === 'resolved'
                              ? 'bg-ok-tint text-ok-ink'
                              : 'bg-warn-tint text-warn-ink'
                          }`}
                        >
                          {item.status === 'resolved' ? 'Resolved' : 'Open'}
                        </span>
                      )}
                    </span>
                    {picker === 'solved' && (
                      <span className="block text-micro text-ink-3 mt-0.5 truncate">
                        {item.subject || 'General'} · by {item.author_name}
                        {!canResolve ? ' · share only' : ''}
                      </span>
                    )}
                    {picker === 'assignment' && (
                      <span className="block text-micro text-ink-3 mt-0.5">
                        {item.due_date
                          ? `Due ${new Date(item.due_date).toLocaleDateString('en-IN')}`
                          : 'No due date'}{' '}
                        · {item.points ?? item.max_score ?? 0} pts
                      </span>
                    )}
                    {picker === 'study-material' && (
                      <span className="block text-micro text-ink-3 mt-0.5 uppercase tracking-wide">
                        {item.type || 'file'}
                        {item.batch_name ? ` · ${item.batch_name}` : ''}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2 border-t border-hair">
            <button
              type="button"
              onClick={closePicker}
              className="h-9 px-3.5 rounded-ctrl border border-hair bg-card text-ink-2 text-xs font-semibold hover:bg-tile cursor-pointer"
            >
              Cancel
            </button>
            {picker === 'solved' ? (
              <button
                type="button"
                onClick={confirmSolved}
                disabled={!pickerItem || pickerBusy}
                className="h-9 px-3.5 rounded-ctrl bg-acc text-on-acc text-xs font-semibold hover:bg-acc-ink disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                {pickerBusy ? 'Sending...' : 'Confirm & send'}
              </button>
            ) : (
              <button
                type="button"
                onClick={attachPickerSelection}
                disabled={!pickerItem || pickerBusy}
                className="h-9 px-3.5 rounded-ctrl bg-acc text-on-acc text-xs font-semibold hover:bg-acc-ink disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                Attach
              </button>
            )}
          </div>
        </div>
      </Modal>
    </div>
  );
}
