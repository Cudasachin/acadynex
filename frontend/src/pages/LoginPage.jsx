import { useEffect, useId, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import Button from '../components/Button';
import Input from '../components/Input';
import { LogoFull } from '../components/Logo';
import { useAuthStore } from '../stores/authStore';
import { useThemeStore } from '../stores/themeStore';
import { authService } from '../services/authService';
import { storageGet, storageSet } from '../utils/storageKeys';
import AcadynexLoader from '../components/AcadynexLoader';
import { useLocale } from '../i18n/locale';

export default function LoginPage() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();
  const { t } = useLocale();
  // The lockup artwork is drawn for one surface: navy on light, light on dark.
  const { theme } = useThemeStore();
  const variant = theme === 'dark' ? 'dark' : 'light';
  const login = useAuthStore((state) => state.login);
  const emailId = useId();
  const passwordId = useId();
  const resetEmailId = useId();
  const codeId = useId();
  const codeHintId = useId();
  const devicePanelId = useId();

  // 'signin' → the form · 'forgot' → request a reset link · 'sent' → neutral
  // confirmation. No recovery path existed at all before this.
  const [view, setView] = useState('signin');
  const [resetEmail, setResetEmail] = useState('');
  const [resetLoading, setResetLoading] = useState(false);
  // A deployment with no SMTP configured cannot mail a link at all. That is a
  // server fact, not an account fact, so saying it out loud neither enumerates
  // users nor leaves a director staring at an inbox that will never fill.
  const [mailConfigured, setMailConfigured] = useState(true);

  const [ipBlocked, setIpBlocked] = useState(false);
  const [blockedEmail, setBlockedEmail] = useState('');

  // ── New-device step-up (HTTP 428) ──
  // A second browser or a cleared site data folder used to be a hard block. It
  // is now a question: the server answers 428 with a challenge, and this panel
  // answers it inline. null = no challenge outstanding.
  const [challenge, setChallenge] = useState(null);
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState('');
  const [verifying, setVerifying] = useState(false);
  // Seconds before "Resend code" unlocks — the resend is a real login request
  // and /auth/login is limited to 12 attempts per account per 15 minutes.
  const [resendIn, setResendIn] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const codeRef = useRef(null);

  // ── Derived countdown (plain values, no hooks below this line but the two
  // effects, which stay unconditional) ──
  const expiresAtMs = challenge ? Date.parse(challenge.expiresAt) : Number.NaN;
  const msLeft = Number.isFinite(expiresAtMs) ? expiresAtMs - now : Number.NaN;
  const expired = Number.isFinite(msLeft) ? msLeft <= 0 : false;
  const msClamped = Number.isFinite(msLeft) ? Math.max(0, msLeft) : 0;
  const timeLeft = `${Math.floor(msClamped / 60000)}:${String(
    Math.floor((msClamped % 60000) / 1000)
  ).padStart(2, '0')}`;
  const ticking = (Boolean(challenge) && !expired) || resendIn > 0;
  // Only the masked address the server supplies is ever shown.
  const sentToLabel = challenge ? (challenge.channel === 'email' ? 'email address' : challenge.channel) : '';

  // One shared one-second tick for the expiry countdown and the resend
  // cooldown. It exists only while something is actually running down, and the
  // deps are booleans so the interval is not rebuilt on every second.
  useEffect(() => {
    if (!ticking) return undefined;
    const timer = window.setInterval(() => {
      setNow(Date.now());
      setResendIn((seconds) => (seconds > 0 ? seconds - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [ticking, expired]);

  // When the panel appears, focus moves to the code field — otherwise a keyboard
  // or screen-reader user stays on the Sign In button with no notice that the
  // form under them changed.
  useEffect(() => {
    if (challenge) codeRef.current?.focus();
  }, [challenge]);

  // Every hook above is unconditional and runs before the conditional returns
  // further down; a hook placed below them is React error #310 (blank page).


  const getDeviceDetails = () => {
    let fallbackId = storageGet('acadynex_device_id');
    if (!fallbackId) {
      fallbackId = 'web_' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
      storageSet('acadynex_device_id', fallbackId);
    }

    if (typeof window !== 'undefined' && window.AndroidBridge) {
      let nativeId = '';
      let nativeName = '';
      try { nativeId = window.AndroidBridge.getDeviceId(); } catch (e) { console.error('Failed to get native deviceId:', e); }
      try { nativeName = window.AndroidBridge.getDeviceName(); } catch (e) { console.error('Failed to get native deviceName:', e); }
      return { 
        deviceId: nativeId && nativeId !== 'unknown' ? nativeId : fallbackId, 
        deviceName: nativeName || 'Android App' 
      };
    }

    let devName = 'Web Browser';
    if (typeof navigator !== 'undefined') {
      const ua = navigator.userAgent;
      if (ua.includes('Chrome')) devName = 'Chrome Browser';
      else if (ua.includes('Safari')) devName = 'Safari Browser';
      else if (ua.includes('Firefox')) devName = 'Firefox Browser';
      else if (ua.includes('Edge')) devName = 'Edge Browser';
      if (ua.includes('Windows')) devName += ' (Windows)';
      else if (ua.includes('Macintosh')) devName += ' (macOS)';
      else if (ua.includes('Linux')) devName += ' (Linux)';
      else if (ua.includes('Android')) devName += ' (Android)';
      else if (ua.includes('iPhone') || ua.includes('iPad')) devName += ' (iOS)';
    }
    return { deviceId: fallbackId, deviceName: devName };
  };

  // One sign-in attempt. Returns true only when the student reached the
  // dashboard, so callers can stop touching state after the unmount.
  const attemptLogin = async ({ resend = false } = {}) => {
    const { deviceId, deviceName } = getDeviceDetails();
    try {
      const result = await authService.login(email, password, deviceId, deviceName);
      setChallenge(null);
      setCode('');
      setCodeError('');
      login(result.user, result.token);
      // Honour ?redirect= written by ProtectedRoute so an email deep link
      // (My Payments, a receipt) lands on its page after sign-in. Only
      // same-origin relative paths: anything absolute or protocol-relative
      // would make the login page an open redirect.
      const requested = new URLSearchParams(window.location.search).get('redirect') || '';
      const destination =
        /^\/[^/]/.test(requested) &&
        !requested.startsWith('/login') &&
        !requested.startsWith('/reset-password')
          ? requested
          : '/dashboard';
      navigate(destination);
      return true;
    } catch (err) {
      // The API answers `{ error, code }`; reading only `message` turned every
      // suspended/device-locked/demo-expired account into "Login failed" and
      // made the device-unlock screen unreachable.
      const data = err?.response?.data || {};
      const msg = data.error || data.message || '';

      if (err?.response?.status === 428 && data.code === 'DEVICE_VERIFICATION_REQUIRED') {
        // Persist the token the server just minted for THIS browser before
        // anything else — a reload or a slow mail must not open a second
        // challenge the student cannot answer.
        authService.saveDeviceToken(data.device_token);
        setChallenge({
          challengeId: data.challenge_id,
          sentTo: data.sent_to || '',
          channel: data.channel || 'email',
          expiresAt: data.expires_at,
        });
        setCode('');
        setNow(Date.now());
        setCodeError(resend ? 'A new code is on its way to the address above.' : '');
        if (resend) setResendIn(30);
        return false;
      }

      // "Resend" is this same login re-sent, so it can fail for its own reasons
      // (rate limit, network) without leaving the panel looking broken.
      if (resend) {
        setResendIn(30);
        setCodeError(
          err?.response
            ? msg || 'Could not send a new code right now.'
            : 'Could not reach the server. Check your connection and try again.'
        );
        return false;
      }

      const isDeviceIssue =
        data.code === 'DEVICE_ID_REQUIRED' ||
        data.code === 'DEVICE_MISMATCH' ||
        /device/i.test(msg);
      if (err?.response?.status === 403 && isDeviceIssue) {
        setIpBlocked(true);
        setBlockedEmail(email);
      } else {
        toast.error(msg || 'Login failed');
      }
      return false;
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setLoading(true);
    try {
      await attemptLogin();
    } finally {
      setLoading(false);
    }
  };

  const handleResend = async () => {
    if (loading || verifying || resendIn > 0) return;
    setLoading(true);
    setCodeError('');
    try {
      await attemptLogin({ resend: true });
    } finally {
      setLoading(false);
    }
  };

  // There is no separate "continue" endpoint and no resend endpoint: a verified
  // device makes the NEXT login return 200, so this redeems the code and then
  // re-sends the credentials the student already typed.
  const handleVerifySubmit = async (e) => {
    e.preventDefault();
    if (!challenge) return;
    const digits = code.replace(/\D/g, '');
    if (digits.length !== 6) {
      setCodeError('Enter all 6 digits of the code.');
      return;
    }
    setVerifying(true);
    setCodeError('');
    try {
      await authService.verifyDevice({
        email,
        challenge_id: challenge.challengeId,
        code: digits,
        device_token: authService.getDeviceToken(),
      });
      setLoading(true);
      await attemptLogin();
    } catch (err) {
      const data = err?.response?.data || {};
      setCodeError(data.error || data.message || 'That code is not valid for this device.');
    } finally {
      setVerifying(false);
      setLoading(false);
    }
  };

  const handleCodeChange = (e) => {
    // Paste-friendly: an SMS/autofill paste can carry surrounding text, and the
    // server only ever wants six digits.
    setCode(e.target.value.replace(/\D/g, '').slice(0, 6));
  };

  // Escape closes nothing here and must never submit the code.
  const handleCodeKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  // Shared laptop escape hatch. Forgets the token minted for this browser so the
  // next student to sign in here is issued their own instead of inheriting this
  // one, which would then collide on the server.
  const handleNotMyDevice = () => {
    authService.clearDeviceToken();
    setChallenge(null);
    setCode('');
    setCodeError('');
    setResendIn(0);
    setPassword('');
  };

  const forgotEmail = resetEmail || email;

  const handleForgotSubmit = async (e) => {
    e.preventDefault();
    if (!forgotEmail) return;
    setResetLoading(true);
    try {
      const data = await authService.requestPasswordReset(forgotEmail);
      setMailConfigured(data?.mailConfigured !== false);
    } catch (err) {
      // 4xx/2xx both land on the same neutral panel — telling the visitor
      // "no account with that email" is an account-enumeration oracle. Only a
      // request that never reached the server is worth calling out.
      if (!err?.response) toast.error('Could not reach the server. Please check your connection and try again.');
    } finally {
      setResetLoading(false);
      setView('sent');
    }
  };

  // ── Device Restriction Screen ──
  if (ipBlocked) {
    const whatsappUrl = `https://wa.me/918595623713?text=${encodeURIComponent(
      `Hi, I have an issue in logging in to my account. Email: ${blockedEmail}`
    )}`;

    return (
      <div className="min-h-dvh bg-canvas flex items-center justify-center p-4 antialiased text-ink transition-colors duration-200">
        <div className="w-full max-w-md">
          <div className="text-center mb-8">
            <Link to="/" className="inline-flex justify-center">
              <LogoFull variant={variant} width={190} />
            </Link>
          </div>
          
          <div className="bg-card rounded-modal p-6 sm:p-8 shadow-e-card border border-hair text-center">
            <div className="w-14 h-14 bg-bad-tint text-bad-ink rounded-card flex items-center justify-center mx-auto mb-5 border border-bad-hair">
              <svg className="w-7 h-7" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
              </svg>
            </div>
            
            <h2 className="text-h3 font-bold text-ink mb-1.5">Login Blocked</h2>
            <p className="text-ink-3 mb-5 text-xs sm:text-sm leading-relaxed">
              You are trying to log in from a different device. Login is restricted to your registered device. Contact the admin to reset your device lock.
            </p>
            
            <div className="bg-bad-tint rounded-ctrl p-2.5 mb-5 border border-bad-hair inline-block text-xs font-semibold text-bad-ink font-mono">
              Email: <span className="underline">{blockedEmail}</span>
            </div>
            
            <div className="space-y-2.5">
              <a 
                href={whatsappUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={`flex items-center justify-center gap-2 w-full h-11 bg-ok hover:bg-ok-ink text-on-ok font-semibold rounded-ctrl shadow-e-pill transition-colors duration-[120ms] text-sm`}
              >
                <svg className="w-4 h-4 fill-current" viewBox="0 0 24 24">
                  <path d="M.057 24l1.687-6.163c-1.041-1.804-1.588-3.849-1.587-5.946C.06 5.348 5.397.01 12.008.01c3.202.001 6.212 1.246 8.477 3.514 2.266 2.268 3.507 5.28 3.505 8.484-.004 6.657-5.34 11.997-11.953 11.997-2.005-.001-3.973-.502-5.724-1.455L0 24zm6.59-4.846c1.6.95 3.197 1.451 4.793 1.452 5.482 0 9.94-4.447 9.943-9.913 0-2.651-1.026-5.14-2.887-7.006C16.637 1.82 14.148.804 11.498.804c-5.493 0-9.952 4.453-9.955 9.922 0 1.905.524 3.766 1.517 5.395l-.995 3.634 3.73-.974.262.155zM16.58 13.06c-.3-.15-1.78-.88-2.05-.98-.28-.1-.48-.15-.68.15-.2.3-.78.98-.95 1.18-.18.2-.35.23-.65.08-1.35-.68-2.22-1.21-3.03-2.62-.22-.38.22-.35.63-1.17.06-.13.03-.25-.02-.35-.05-.1-.48-1.17-.66-1.6-.18-.43-.37-.37-.5-.38l-.43-.01c-.15 0-.38.05-.58.28-.2.23-.78.76-.78 1.86s.8 2.15.9 2.3c.1.15 1.58 2.44 3.84 3.41.54.23 1 .37 1.34.48.54.17 1.03.15 1.41.09.43-.06 1.78-.73 2.03-1.43.25-.7.25-1.29.18-1.42-.08-.13-.28-.2-.58-.35z"/>
                </svg>
                Contact Admin on WhatsApp
              </a>
              
              <p className="text-xs text-ink-3 pt-1">
                Help &amp; Support:{' '}
                <a href="mailto:business@vita-m.com?subject=Acadynex%20Login%20Support" className="text-acc hover:underline font-medium">business@vita-m.com</a>
                {' '}·{' '}
                <a href="tel:+918595623713" className="text-ink-2 hover:underline font-medium">+91 8595623713</a>
              </p>

              <button 
                onClick={() => { setIpBlocked(false); setPassword(''); }}
                className="w-full h-10 text-xs font-semibold text-ink-3 hover:text-ink hover:bg-tile rounded-ctrl transition-colors duration-[120ms] cursor-pointer"
              >
                Back to Sign In
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ── Main Login Screen ──
  return (
    <div className="min-h-dvh bg-canvas flex items-center justify-center p-4 antialiased text-ink transition-colors duration-200">
      <div className="w-full max-w-[400px]">
        {/* Logo & tagline */}
        <div className="text-center mb-6">
          <Link to="/" className="inline-flex justify-center">
            <LogoFull variant={variant} width={190} />
          </Link>
          <p className="text-ink-3 mt-2 text-xs font-medium">{t('auth.signIn', 'Sign in')}</p>
        </div>
        
        {/* Login card */}
        <div className="bg-card rounded-modal p-6 sm:p-7 shadow-e-card border border-hair">
          {view === 'sent' ? (
            <div className="text-center space-y-4">
              <div className="w-14 h-14 bg-acc-tint text-acc rounded-card flex items-center justify-center mx-auto border border-acc-hair">
                <svg className="w-7 h-7" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                </svg>
              </div>
              <div>
                <h2 className="text-h4 font-bold text-ink">Check your inbox</h2>
                {/* Deliberately non-committal: this same panel is shown whether or
                    not the address belongs to an account. */}
                <p className="text-sm text-ink-3 mt-1.5 leading-relaxed">
                  If that account exists, a reset link is on its way to{' '}
                  <span className="font-semibold text-ink-2 break-all">{forgotEmail}</span>.
                  The link expires soon, so use it as soon as it lands.
                </p>
                {!mailConfigured && (
                  <div className="mt-3 bg-bad-tint rounded-ctrl p-3 border border-bad-hair text-xs text-bad-ink text-left">
                    This institute has no email delivery configured, so the link cannot be
                    sent. Contact your office and they will set a new password for you from
                    <strong> Users</strong> &rarr; <strong>Change password</strong>.
                  </div>
                )}
              </div>
              <Button type="button" variant="secondary" className="w-full" onClick={() => setView('signin')}>
                Back to sign in
              </Button>
            </div>
          ) : view === 'forgot' ? (
            <form onSubmit={handleForgotSubmit} className="space-y-4">
              <div>
                <h2 className="text-h4 font-bold text-ink">Reset your password</h2>
                <p className="text-sm text-ink-3 mt-1">
                  Enter the email on your enrolment and we will send a reset link.
                </p>
              </div>
              <div>
                <label htmlFor={resetEmailId} className="block text-xs font-semibold mb-1.5 text-ink-2">Email</label>
                <input
                  id={resetEmailId}
                  type="email"
                  placeholder="your@email.com"
                  value={resetEmail}
                  onChange={(e) => setResetEmail(e.target.value)}
                  autoFocus
                  required
                  className="w-full h-11 px-3.5 rounded-ctrl border border-hairS bg-card text-ink text-sm focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc transition-all duration-200 placeholder:text-ink-4"
                />
              </div>
              <Button type="submit" size="lg" className="w-full h-11 text-sm font-semibold rounded-ctrl shadow-e-pill" disabled={resetLoading}>
                {resetLoading ? 'Sending…' : 'Send reset link'}
              </Button>
              <button
                type="button"
                onClick={() => setView('signin')}
                className="w-full h-9 text-xs font-semibold text-ink-3 hover:text-ink hover:bg-tile rounded-ctrl transition-colors duration-[120ms] cursor-pointer"
              >
                Back to sign in
              </button>
            </form>
          ) : challenge ? (
            <div role="group" aria-labelledby={devicePanelId} className="space-y-4">
              <div>
                <h2 id={devicePanelId} className="text-h4 font-bold text-ink">Confirm this device</h2>
                <p className="text-sm text-ink-3 mt-1.5 leading-relaxed">
                  This is normal for a new browser, a different laptop, or after
                  clearing site data — your account is not locked and nothing is
                  wrong with it. We sent a 6-digit code to the {sentToLabel} on
                  your account:{' '}
                  <span className="font-semibold text-ink-2 break-all">
                    {challenge.sentTo || 'the address on your enrolment'}
                  </span>
                  . Enter it below to finish signing in.
                </p>
              </div>

              {/* Status line. Deliberately NOT aria-live: a ticking clock
                  would be announced once a second. */}
              <div className="bg-inset border border-hair border-l-4 border-l-warn rounded-ctrl px-3 py-2.5">
                <p className="text-fine text-ink-2">
                  {expired ? (
                    <span className="font-semibold text-ink">
                      This code has expired. Send a new one below.
                    </span>
                  ) : (
                    <>
                      Code expires in{' '}
                      <span className="font-semibold text-ink tabular-nums">{timeLeft}</span>
                    </>
                  )}
                </p>
              </div>

              <form onSubmit={handleVerifySubmit} className="space-y-3">
                <label htmlFor={codeId} className="block text-xs font-semibold mb-1.5 text-ink-2">
                  6-digit code
                </label>
                <input
                  id={codeId}
                  ref={codeRef}
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  value={code}
                  onChange={handleCodeChange}
                  onKeyDown={handleCodeKeyDown}
                  placeholder="000000"
                  required
                  aria-invalid={codeError ? true : undefined}
                  aria-describedby={codeHintId}
                  className="w-full h-12 px-4 rounded-ctrl border border-hairS bg-card text-ink text-lg font-mono tracking-[0.35em] text-center focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc transition-all duration-200 placeholder:text-ink-4"
                />
                <p id={codeHintId} className="text-fine text-ink-3">You can paste the code — only the six digits are used.</p>

                {/* Announced: wrong code, expired challenge, resend results. */}
                <div aria-live="assertive" role="alert" className="min-h-[18px]">
                  {codeError && (
                    <div className="bg-inset border border-hair border-l-4 border-l-bad rounded-ctrl px-3 py-2 text-fine text-ink-2">
                      {codeError}
                    </div>
                  )}
                </div>

                <Button
                  type="submit"
                  size="lg"
                  className="w-full h-11 text-sm font-semibold rounded-ctrl shadow-e-pill"
                  disabled={verifying || loading || expired || code.length !== 6}
                >
                  {verifying ? 'Checking…' : 'Confirm device and sign in'}
                </Button>
              </form>

              <button
                type="button"
                onClick={handleResend}
                disabled={resendIn > 0 || loading || verifying}
                className="w-full h-9 text-xs font-semibold text-acc-ink hover:bg-acc-tint rounded-ctrl transition-colors duration-[120ms] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {resendIn > 0 ? `Resend code in ${resendIn}s` : 'Resend code'}
              </button>

              <div className="pt-1 border-t border-hair">
                <p className="text-fine text-ink-3">
                  Not your device? Sign out and use your own.
                </p>
                <button
                  type="button"
                  onClick={handleNotMyDevice}
                  className="mt-1.5 w-full h-9 text-xs font-semibold text-ink-3 hover:text-ink hover:bg-tile rounded-ctrl transition-colors duration-[120ms] cursor-pointer"
                >
                  Clear this device and go back
                </button>
              </div>
            </div>
          ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor={emailId} className="block text-xs font-semibold mb-1.5 text-ink-2">Email</label>
              <div className="relative">
                <div className="absolute left-3.5 top-1/2 -translate-y-1/2 text-ink-4">
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                  </svg>
                </div>
                <input
                  id={emailId}
                  type="email"
                  placeholder="your@email.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  className="w-full h-11 pl-10 pr-3.5 rounded-ctrl border border-hairS bg-card text-ink text-sm focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc transition-all duration-200 placeholder:text-ink-4"
                />
              </div>
            </div>

            <div>
              <label htmlFor={passwordId} className="block text-xs font-semibold mb-1.5 text-ink-2">Password</label>
              <Input
                id={passwordId}
                type="password"
                placeholder="••••••••"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>

            <div className="flex items-center justify-between pt-0.5">
              {/* Dead "Remember me" checkbox removed: an input that changes
                  nothing trains users to stop trusting the form. Sessions are
                  persisted by the store either way. */}
              <button
                type="button"
                onClick={() => { setResetEmail(email); setView('forgot'); }}
                className="text-xs font-semibold text-acc hover:underline cursor-pointer"
              >
                {t('auth.forgotPassword', 'Forgot password?')}
              </button>
            </div>

            <Button type="submit" size="lg" className="w-full h-11 text-sm font-semibold rounded-ctrl shadow-e-pill mt-2" disabled={loading}>
              {loading ? (
                <span className="flex items-center gap-2">
                  <AcadynexLoader size="xs" label="" tone="onAccent" />
                  Signing in...
                </span>
              ) : t('auth.signIn', 'Sign In')}
            </Button>
          </form>
          )}
        </div>

        {/* Bottom note */}
        <div className="mt-4 p-3.5 bg-card border border-hair rounded-card text-center text-xs text-ink-2 shadow-e-card">
          <p>
            Don't have an account?{' '}
            <a href="/" className="text-acc-ink font-semibold hover:underline">
              Request a Demo
            </a>
            {' '}or contact{' '}
            <a
              href="https://wa.me/918595623713?text=Hi! I need help with Acadynex."
              target="_blank"
              rel="noopener noreferrer"
              className="text-ok font-semibold hover:underline"
            >
              WhatsApp (+91 8595623713)
            </a>
            {' '}·{' '}
            <a href="mailto:business@vita-m.com" className="text-acc-ink font-semibold hover:underline">
              business@vita-m.com
            </a>
          </p>
        </div>
      </div>
    </div>
  );
}
