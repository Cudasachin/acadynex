import { useId, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import Button from '../components/Button';
import Input from '../components/Input';
import { LogoFull } from '../components/Logo';
import { useThemeStore } from '../stores/themeStore';
import { authService } from '../services/authService';

const RULES = [
  { id: 'len', label: 'At least 8 characters', test: (p) => p.length >= 8 },
  { id: 'case', label: 'A capital and a lowercase letter', test: (p) => /[a-z]/.test(p) && /[A-Z]/.test(p) },
  { id: 'num', label: 'A number', test: (p) => /\d/.test(p) },
];

export default function ResetPasswordPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  // The lockup artwork is drawn for one surface: navy on light, light on dark.
  const { theme } = useThemeStore();
  const variant = theme === 'dark' ? 'dark' : 'light';
  const token = params.get('token') || '';

  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  // The link is the only credential here. With no token in the URL the visitor
  // got here by typing the address, so surface the error immediately instead of
  // showing a form that cannot possibly succeed.
  const [error, setError] = useState(() =>
    !token ? 'This reset link is incomplete. Please request a new one.' : ''
  );

  const passwordId = useId();
  const confirmId = useId();

  const satisfied = useMemo(
    () => RULES.map((r) => ({ ...r, ok: r.test(password) })),
    [password],
  );
  const allOk = satisfied.every((r) => r.ok);

  const submit = async (e) => {
    e.preventDefault();
    if (!token) return;
    if (password !== confirm) {
      setError('The two passwords do not match.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await authService.resetPassword(token, password);
      setDone(true);
      // A reset invalidates nothing the visitor held, but their old session is
      // stale and the next page they ask for is the sign-in.
      navigate('/login', { replace: true, state: { justReset: true } });
    } catch (err) {
      setError(err?.response?.data?.error || 'Could not reset the password. Please request a new link.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-dvh bg-canvas text-ink antialiased flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-md">
        <div className="flex justify-center mb-6">
          <LogoFull variant={variant} width={168} />
        </div>

        <div className="bg-card rounded-modal p-6 sm:p-8 shadow-e-card border border-hair">
          {done ? (
            <div className="space-y-4 text-center">
              <h2 className="text-h4 font-bold text-ink">Password changed</h2>
              <p className="text-sm text-ink-3">Sign in with your new password.</p>
              <Button type="button" variant="primary" className="w-full" onClick={() => navigate('/login')}>
                Go to sign in
              </Button>
            </div>
          ) : (
            <form onSubmit={submit} className="space-y-4">
              <div>
                <h2 className="text-h4 font-bold text-ink">Choose a new password</h2>
                <p className="text-sm text-ink-3 mt-1">
                  This link works once. If it has expired, request a new one instead.
                </p>
              </div>

              <Input
                id={passwordId}
                label="New password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="new-password"
                required
              />

              <ul className="space-y-1 -mt-2">
                {satisfied.map((r) => (
                  <li
                    key={r.id}
                    className={`text-xs flex items-center gap-1.5 ${r.ok ? 'text-ok-ink' : 'text-ink-3'}`}
                  >
                    <span aria-hidden="true">{r.ok ? '✓' : '•'}</span>
                    {r.label}
                  </li>
                ))}
              </ul>

              <Input
                id={confirmId}
                label="Confirm new password"
                type="password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                autoComplete="new-password"
                required
              />

              {error && <p className="text-xs text-bad-ink">{error}</p>}

              <Button
                type="submit"
                variant="primary"
                className="w-full"
                loading={busy}
                disabled={!token || !allOk || !confirm}
              >
                Reset password
              </Button>

              <p className="text-xs text-ink-3 text-center">
                <Link to="/login" className="font-semibold text-ink-2">Back to sign in</Link>
              </p>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
