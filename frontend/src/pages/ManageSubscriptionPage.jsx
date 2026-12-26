import { useEffect, useState } from 'react';
import api from '../services/api';
import DashboardLayout from '../layouts/DashboardLayout';
import toast from 'react-hot-toast';
import LoadingSpinner from '../components/LoadingSpinner';
import EmptyState from '../components/EmptyState';
import Modal from '../components/Modal';
import { formatMoney } from '../utils/money';

function ManageSubscriptionInner() {
  const [plans, setPlans] = useState([]);
  const [mine, setMine] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [showPlans, setShowPlans] = useState(false);
  const [mode, setMode] = useState('upgrade');

  useEffect(() => {
    let cancelled = false;
    Promise.all([api.get('/subscriptions/plans'), api.get('/subscriptions/mine')])
      .then(([p, m]) => {
        if (cancelled) return;
        setPlans(p.data?.plans || []);
        setMine(m.data?.subscription || null);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        toast.error('Failed to load subscription');
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, []);

  async function load() {
    setLoading(true);
    try {
      const [p, m] = await Promise.all([api.get('/subscriptions/plans'), api.get('/subscriptions/mine')]);
      setPlans(p.data?.plans || []);
      setMine(m.data?.subscription || null);
    } catch {
      toast.error('Failed to load subscription');
    } finally {
      setLoading(false);
    }
  }

  const act = async (fn, ok) => {
    setBusy(true);
    try {
      await fn();
      toast.success(ok);
      await load();
      setShowPlans(false);
    } catch (e) {
      toast.error(e?.response?.data?.error || 'Action failed');
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <LoadingSpinner />;
  if (!mine) {
    return (
      <div className="p-6">
        <h1 className="text-xl font-semibold text-ink mb-4">My subscription</h1>
        <EmptyState title="No active subscription" action={
          <button type="button" className="btn-primary" onClick={() => { setMode('subscribe'); setShowPlans(true); }}>View plans</button>
        } />
        <PlanPicker open={showPlans} plans={plans} busy={busy} onClose={() => setShowPlans(false)}
          onPick={(id) => act(() => api.post('/subscriptions/subscribe', { planId: id }), 'Subscribed')} />
      </div>
    );
  }

  return (
    <div className="p-6 max-w-2xl">
      <h1 className="text-xl font-semibold text-ink mb-4">My subscription</h1>
      <div className="card p-4 mb-4">
        <div className="flex justify-between items-center">
          <span className="font-medium">Plan #{mine.plan_id}</span>
          <span className="trend-pill">{mine.status}</span>
        </div>
        <p className="text-sm text-muted mt-1">Renews {mine.current_period_end?.slice(0, 10)} · Auto-renew {mine.auto_renew ? 'on' : 'off'}</p>
        <div className="flex flex-wrap gap-2 mt-4">
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => { setMode('upgrade'); setShowPlans(true); }}>Change plan</button>
          {mine.status === 'active' && <button type="button" className="btn-secondary" disabled={busy} onClick={() => act(() => api.post(`/subscriptions/${mine.id}/pause`), 'Paused')}>Pause</button>}
          {mine.status !== 'cancelled' && <button type="button" className="btn-danger" disabled={busy} onClick={() => act(() => api.post(`/subscriptions/${mine.id}/cancel`), 'Cancelled')}>Cancel</button>}
        </div>
      </div>
      <PlanPicker open={showPlans} plans={plans} busy={busy} currentId={mine.plan_id} onClose={() => setShowPlans(false)}
        onPick={(id) => act(() => api.post(`/subscriptions/${mine.id}/${mode}`, { planId: id }), 'Plan updated')} />
    </div>
  );
}

function PlanPicker({ open, plans, busy, currentId, onClose, onPick }) {
  if (!open) return null;
  return (
    <Modal title="Choose a plan" onClose={onClose}>
      <div className="space-y-2">
        {plans.filter((p) => p.id !== currentId).map((p) => (
          <div key={p.id} className="flex justify-between items-center border border-hair rounded p-3">
            <div>
              <p className="font-medium">{p.name}</p>
              <p className="text-sm text-muted">{formatMoney(p.amount_minor, p.currency)} / {p.billing_cycle}</p>
            </div>
            <button type="button" className="btn-primary" disabled={busy} onClick={() => onPick(p.id)}>Select</button>
          </div>
        ))}
        {!plans.filter((p) => p.id !== currentId).length && <EmptyState title="No other plans" />}
      </div>
    </Modal>
  );
}

export default function ManageSubscriptionPage() {
  return (
    <DashboardLayout>
      <ManageSubscriptionInner />
    </DashboardLayout>
  );
}
