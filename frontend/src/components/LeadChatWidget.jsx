import { useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { MessageCircle, Send, X } from 'lucide-react';
import api from '../services/api';
import { storageGet, storageSet } from '../utils/storageKeys';

const STRINGS = {
  openChat: 'Chat with us',
  closeChat: 'Close chat',
  title: 'Admissions chat',
  subtitle: 'Ask about courses or book a free demo',
  greeting: 'Hi! I can help you pick a course or book a free demo. What is your name?',
  inputPlaceholder: 'Type your message…',
  send: 'Send',
  sending: 'Sending…',
  escalatedNotice: 'A counsellor has been notified and will reach out shortly.',
  sendFailed: 'Could not send message. Please try again.',
  emptyWarning: 'Please type a message first',
};

const STORAGE_KEY = 'acadynex_lead_chat_session_id';

export function LeadChatWidget({ leadId = null, channel = 'web', endpoint = '/crm/chat/message' }) {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState([{ role: 'assistant', text: STRINGS.greeting }]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [escalated, setEscalated] = useState(false);
  const [sessionId, setSessionId] = useState(() => {
    try {
      return storageGet(STORAGE_KEY);
    } catch {
      /* private mode — chat still works without persistence */
      return null;
    }
  });
  const listRef = useRef(null);

  useEffect(() => {
    if (open && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages, open]);

  async function sendMessage(event) {
    event?.preventDefault();
    const text = input.trim();
    if (!text) {
      toast.error(STRINGS.emptyWarning);
      return;
    }
    if (sending) return;
    setSending(true);
    setMessages((prev) => [...prev, { role: 'user', text }]);
    setInput('');
    try {
      const { data } = await api.post(endpoint, {
        session_id: sessionId || undefined,
        lead_id: leadId || undefined,
        channel,
        message: text,
      });
      const reply = data?.reply || data?.message || '';
      if (data?.session_id && String(data.session_id) !== String(sessionId)) {
        setSessionId(String(data.session_id));
        try {
          storageSet(STORAGE_KEY, String(data.session_id));
        } catch {
          /* ignore quota/private-mode errors */
        }
      }
      if (data?.escalated) setEscalated(true);
      if (reply) setMessages((prev) => [...prev, { role: 'assistant', text: reply }]);
    } catch (err) {
      toast.error(err?.response?.data?.error || STRINGS.sendFailed);
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] right-4 z-50 flex flex-col items-end gap-3">
      {open && (
        <section
          aria-label={STRINGS.title}
          className="flex h-[26rem] max-h-[calc(100dvh-6rem)] w-[calc(100vw-2rem)] max-w-sm flex-col overflow-hidden rounded-modal border border-hair bg-card shadow-e-float"
        >
          <header className="flex items-center justify-between gap-2 border-b border-hair bg-slab px-4 py-3">
            <div>
              <h2 className="text-h5 font-semibold text-ink">{STRINGS.title}</h2>
              <p className="text-micro text-ink-3">{STRINGS.subtitle}</p>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label={STRINGS.closeChat}
              className="grid h-9 w-9 place-items-center rounded-ctrl text-ink-4 transition-colors duration-120 ease-soft hover:bg-inset hover:text-ink"
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </header>

          {escalated && (
            <p role="status" className="border-b border-hair bg-acc-tint px-4 py-2 text-label-sm text-acc">
              {STRINGS.escalatedNotice}
            </p>
          )}

          <div ref={listRef} className="flex-1 space-y-2 overflow-y-auto px-4 py-3">
            {messages.map((msg, index) => (
              <div key={`${index}-${msg.role}`} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                <p
                  className={`max-w-[85%] rounded-card px-3 py-2 text-body-sm leading-relaxed ${
                    msg.role === 'user' ? 'bg-acc text-on-acc' : 'bg-inset text-ink'
                  }`}
                >
                  {msg.text}
                </p>
              </div>
            ))}
            {sending && <p className="text-micro text-ink-4">{STRINGS.sending}</p>}
          </div>

          <form onSubmit={sendMessage} className="flex items-center gap-2 border-t border-hair px-3 py-2">
            <label htmlFor="lead-chat-input" className="sr-only">
              {STRINGS.inputPlaceholder}
            </label>
            <input
              id="lead-chat-input"
              value={input}
              onChange={(event) => setInput(event.target.value)}
              placeholder={STRINGS.inputPlaceholder}
              disabled={sending}
              className="h-9 flex-1 rounded-ctrl border border-hair bg-card px-3 text-sm text-ink focus:border-acc focus:outline-none focus:ring-1 focus:ring-acc"
            />
            <button
              type="submit"
              disabled={sending}
              aria-label={STRINGS.send}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-ctrl bg-acc text-on-acc transition-opacity disabled:opacity-50"
            >
              <Send className="h-4 w-4" aria-hidden="true" />
            </button>
          </form>
        </section>
      )}

      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-label={open ? STRINGS.closeChat : STRINGS.openChat}
        aria-expanded={open}
        className="grid h-12 w-12 place-items-center rounded-full bg-acc text-on-acc shadow-e-float"
      >
        {open ? <X className="h-6 w-6" aria-hidden="true" /> : <MessageCircle className="h-6 w-6" aria-hidden="true" />}
      </button>
    </div>
  );
}
