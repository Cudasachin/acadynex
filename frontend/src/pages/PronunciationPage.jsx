import { useCallback, useEffect, useRef, useState } from 'react';
import PageShell from '../components/PageShell';
import toast from 'react-hot-toast';
import { Mic, RefreshCw, Square, Volume2 } from 'lucide-react';
import api from '../services/api';
import LoadingSpinner from '../components/LoadingSpinner';
import EmptyState from '../components/EmptyState';

const STRINGS = {
  title: 'Pronunciation practice',
  subtitle: 'Read the prompt aloud, record, then submit for a score.',
  promptLabel: 'Prompt', promptPlaceholder: 'e.g. The quick brown fox jumps over the lazy dog.',
  start: 'Start recording', stop: 'Stop', submit: 'Submit attempt', submitting: 'Scoring…',
  retry: 'Try again', loading: 'Loading attempts…', loadFailed: 'Could not load attempts.',
  unsupported: 'Recording is not supported in this browser. Use Chrome or Edge over HTTPS.',
  needPrompt: 'Enter a prompt first.', needAudio: 'Record audio before submitting.',
  recordFailed: 'Could not access the microphone.', submitFailed: 'Could not score attempt.',
  submitted: 'Attempt scored.',
  audioNote: 'Audio stays in your browser; only a reference is sent with the attempt.',
  playback: 'Your recording', latest: 'Latest score', history: 'History',
  historyEmpty: 'No attempts yet — record your first one above.',
  bands: { great: 'Excellent', good: 'Good', fair: 'Fair', weak: 'Needs practice' },
};

const DEFAULT_PROMPT = 'The quick brown fox jumps over the lazy dog.';

function bandFor(score) {
  const s = Number(score);
  if (!Number.isFinite(s)) return null;
  if (s >= 85) return { label: STRINGS.bands.great, cls: 'bg-emerald-500/10 text-emerald-600' };
  if (s >= 70) return { label: STRINGS.bands.good, cls: 'bg-sky-500/10 text-sky-600' };
  if (s >= 50) return { label: STRINGS.bands.fair, cls: 'bg-amber-500/10 text-amber-600' };
  return { label: STRINGS.bands.weak, cls: 'bg-rose-500/10 text-rose-600' };
}

export default function PronunciationPage({ embedded = false } = {}) {
  const [prompt, setPrompt] = useState(DEFAULT_PROMPT);
  const [recording, setRecording] = useState(false);
  const [audioUrl, setAudioUrl] = useState('');
  const [result, setResult] = useState(null);
  const [history, setHistory] = useState([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const recorderRef = useRef(null);
  const streamRef = useRef(null);
  const chunksRef = useRef([]);

  const supported = typeof window !== 'undefined' && typeof window.MediaRecorder !== 'undefined'
    && Boolean(navigator?.mediaDevices?.getUserMedia);

  const fetchHistory = useCallback(async () => {
    const { data } = await api.get('/pronunciation/mine', { params: { limit: 20 } });
    return Array.isArray(data) ? data : data?.attempts || data?.items || [];
  }, []);

  const loadHistory = useCallback(async () => {
    setLoading(true);
    try {
      setHistory(await fetchHistory());
    } catch { toast.error(STRINGS.loadFailed); } finally { setLoading(false); }
  }, [fetchHistory]);

  useEffect(() => {
    let cancelled = false;
    fetchHistory()
      .then((items) => { if (!cancelled) setHistory(items); })
      .catch(() => { if (!cancelled) toast.error(STRINGS.loadFailed); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => {
      cancelled = true;
      streamRef.current?.getTracks()?.forEach((t) => t.stop());
    };
  }, [fetchHistory]);

  const startRecording = async () => {
    if (!supported) { toast.error(STRINGS.unsupported); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];
      const preferredTypes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
      const supportedType = typeof window.MediaRecorder?.isTypeSupported === 'function'
        ? preferredTypes.find((t) => window.MediaRecorder.isTypeSupported(t))
        : '';
      const rec = supportedType
        ? new window.MediaRecorder(stream, { mimeType: supportedType })
        : new window.MediaRecorder(stream);
      rec.ondataavailable = (e) => { if (e.data?.size) chunksRef.current.push(e.data); };
      rec.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: rec.mimeType || supportedType || 'audio/webm' });
        setAudioUrl((prev) => { if (prev) URL.revokeObjectURL(prev); return URL.createObjectURL(blob); });
        stream.getTracks().forEach((t) => t.stop());
      };
      recorderRef.current = rec;
      rec.start();
      setRecording(true);
    } catch { toast.error(STRINGS.recordFailed); }
  };

  const stopRecording = () => { recorderRef.current?.stop(); setRecording(false); };

  const submitAttempt = async () => {
    if (!prompt.trim()) { toast.error(STRINGS.needPrompt); return; }
    if (!audioUrl) { toast.error(STRINGS.needAudio); return; }
    setSubmitting(true);
    try {
      const { data } = await api.post('/pronunciation/attempt', {
        prompt: prompt.trim(), audio_path: `browser-recording-${Date.now()}.webm`,
      });
      setResult(data?.attempt || data);
      toast.success(STRINGS.submitted);
      loadHistory();
    } catch (err) { toast.error(err?.response?.data?.error || STRINGS.submitFailed); }
    finally { setSubmitting(false); }
  };

  const band = bandFor(result?.score);

  return (
    <PageShell embedded={embedded}>
      <div className="mx-auto max-w-4xl space-y-6">
        <div className="flex flex-col gap-2 border-b border-hair pb-4">
          <h1 className="text-h3 font-semibold text-ink">{STRINGS.title}</h1>
          <p className="text-label text-ink-3">{STRINGS.subtitle}</p>
        </div>

        <section className="rounded-tile border border-hair bg-card p-5 space-y-4">
          <label className="block">
            <span className="text-label-sm font-medium text-ink">{STRINGS.promptLabel}</span>
            <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)}
              placeholder={STRINGS.promptPlaceholder} rows={2}
              className="mt-1 w-full rounded-tile border border-hair bg-tile p-3 text-body text-ink" />
          </label>
          <p className="text-h4 font-medium text-ink">&ldquo;{prompt || STRINGS.promptPlaceholder}&rdquo;</p>

          {!supported && <p className="text-label-sm text-amber-600">{STRINGS.unsupported}</p>}
          <div className="flex flex-wrap items-center gap-2">
            {recording ? (
              <button type="button" onClick={stopRecording} className="rounded-tile bg-rose-600 px-4 py-2 text-label-sm font-medium text-white">
                <Square className="mr-1 inline h-4 w-4" />{STRINGS.stop}
              </button>
            ) : (
              <button type="button" onClick={startRecording} disabled={!supported} className="rounded-tile bg-acc px-4 py-2 text-label-sm font-medium text-on-acc disabled:opacity-50">
                <Mic className="mr-1 inline h-4 w-4" />{STRINGS.start}
              </button>
            )}
            <button type="button" onClick={submitAttempt} disabled={submitting || recording} className="rounded-tile border border-hair px-4 py-2 text-label-sm font-medium text-ink disabled:opacity-50">
              {submitting ? STRINGS.submitting : STRINGS.submit}
            </button>
          </div>

          {audioUrl && (
            <div className="space-y-1">
              <p className="text-label-sm font-medium text-ink">{STRINGS.playback}</p>
              <audio controls src={audioUrl} className="w-full" />
              <p className="text-label-sm text-ink-3">{STRINGS.audioNote}</p>
            </div>
          )}

          {result && (
            <div className="flex items-center gap-3 rounded-tile bg-tile p-3">
              <Volume2 className="h-5 w-5 text-acc" />
              <p className="text-label-sm text-ink">{STRINGS.latest}: <strong>{result.score ?? '—'}</strong></p>
              {band && <span className={`rounded-full px-2.5 py-1 text-label-sm font-medium ${band.cls}`}>{band.label}</span>}
            </div>
          )}
        </section>

        <section className="rounded-tile border border-hair bg-card p-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-h5 font-semibold text-ink">{STRINGS.history}</h2>
            <button type="button" onClick={loadHistory} className="text-label-sm text-acc">
              <RefreshCw className="mr-1 inline h-3.5 w-3.5" />{STRINGS.retry}
            </button>
          </div>
          {loading ? (
            <LoadingSpinner message={STRINGS.loading} />
          ) : history.length === 0 ? (
            <EmptyState title={STRINGS.history} helper={STRINGS.historyEmpty} />
          ) : (
            <ul className="divide-y divide-hair">
              {history.map((h, i) => {
                const b = bandFor(h.score);
                return (
                  <li key={h.id || i} className="flex items-center justify-between gap-3 py-2.5">
                    <p className="min-w-0 flex-1 truncate text-label text-ink">{h.prompt || '—'}</p>
                    <span className="text-label-sm font-semibold text-ink">{h.score ?? '—'}</span>
                    {b && <span className={`rounded-full px-2 py-0.5 text-label-sm ${b.cls}`}>{b.label}</span>}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </PageShell>
  );
}
