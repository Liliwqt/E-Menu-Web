import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Eye, EyeOff, Chrome } from 'lucide-react';
import Modal from '../components/ui/Modal';
import AppDownload from '../components/ui/AppDownload';
import { useAuth } from '../context/AuthContext';
import { getUserBranch } from '../config/authConfig';
import { isEmbeddedInApp } from '../lib/deviceBridge';
import { PUBLICATION } from '../lib/publicSiteContent';
import '../styles/login.css';

/**
 * Sign-in support.
 *
 * This replaced three separate footer dialogs (Cookie Notice, Acceptable Use, and
 * a long Help block) that each duplicated policies now published as real pages at
 * /cookies, /acceptable-use and /help. A reader who needed the full policy had to
 * dismiss a modal to find it; now the overlay is short and the pages are the
 * source of truth.
 *
 * The overlay deliberately preserves the form behind it — entered credentials,
 * the selected sign-in mode, and the password-reset cooldown all survive opening
 * and closing it. Closing must never cost someone who half-typed a password.
 *
 * Modal handles the W3C dialog pattern: focus trap, Escape, focus return to the
 * trigger, and background scroll lock. This page's previous hand-rolled overlay
 * did none of those.
 */

export default function LoginPage({ redirectAfterLogin = true }) {
  const navigate = useNavigate();
  const {
    login, register, loginWithGoogle, isAuthenticated, loading, error, user,
    workspace, workspaceLoaded, forgotPassword,
  } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [localError, setLocalError] = useState('');
  const [staySignedIn, setStaySignedIn] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [isForgotPassword, setIsForgotPassword] = useState(false);
  // When embedded in the Android device WebView, Google OAuth popups cannot open,
  // so default to the email/password form instead of the Google button.
  const embedded = isEmbeddedInApp();
  const [mode, setMode] = useState(embedded ? 'login' : 'google');
  const [resetSuccess, setResetSuccess] = useState('');
  const [resetCooldown, setResetCooldown] = useState(0);
  const [showHelp, setShowHelp] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const helpTriggerRef = useRef(null);
  const cooldownRef = useRef(null);

  useEffect(() => () => {
    if (cooldownRef.current) clearInterval(cooldownRef.current);
  }, []);

  useEffect(() => {
    if (!redirectAfterLogin || !isAuthenticated || !user?.email || !workspaceLoaded) return;
    const branchId = getUserBranch(workspace);
    if (!branchId) {
      navigate('/setup', { replace: true });
      return;
    }
    navigate(`/home/${branchId}`, { replace: true });
  }, [isAuthenticated, user, workspace, workspaceLoaded, navigate, redirectAfterLogin]);

  async function handleSubmit(e) {
    e.preventDefault();
    setLocalError('');
    setResetSuccess('');

    if (!email.trim()) {
      setLocalError('Please enter your email');
      return;
    }

    if (isForgotPassword) {
      const success = await forgotPassword(email.trim());
      if (success) {
        setResetSuccess('Password reset link sent! Please check your email.');
        setResetCooldown(180);
        if (cooldownRef.current) clearInterval(cooldownRef.current);
        cooldownRef.current = setInterval(() => {
          setResetCooldown((prev) => {
            if (prev <= 1) {
              clearInterval(cooldownRef.current);
              cooldownRef.current = null;
              return 0;
            }
            return prev - 1;
          });
        }, 1000);
      }
      return;
    }

    if (!password) {
      setLocalError('Please enter your password');
      return;
    }

    const success = mode === 'register'
      ? await register(email.trim(), password)
      : await login(email.trim(), password);
    if (!success) setLocalError('');
  }

  async function handleGoogle() {
    setLocalError('');
    const success = await loginWithGoogle();
    if (!success) setLocalError('');
  }

  return (
    <div className="lg__page">
      <div className="lg__box">
        <div className="lg__logoSection">
          <h1 className="lg__brandName">E-Menu Portal</h1>
          <div className="lg__tagline">Ordering &amp; Operations Management Platform</div>
        </div>

        {mode === 'google' ? (
          <div className="lg__form">
            <p className="lg__googleLead">
              Use the same account on the web and in the Android app.
            </p>
            <button type="button" className="lg__google lg__google--primary" onClick={handleGoogle} disabled={loading}>
              <Chrome size={18} />
              {loading ? 'Signing in…' : 'Continue with Google'}
            </button>

            {(localError || error) && (
              <div className="lg__error" role="alert">
                {localError || (typeof error === 'object' ? error.message : error)}
              </div>
            )}

            <div className="lg__divider"><span>or</span></div>

            <button
              type="button"
              className="lg__emailChoice"
              disabled={loading}
              onClick={() => {
                setMode('login');
                setLocalError('');
              }}
            >
              Sign in with email and password
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="lg__form">
            <div className="lg__group">
              <label htmlFor="email" className="lg__label">Email</label>
              <input
                id="email"
                autoFocus={!embedded}
                type="email"
                placeholder="Enter your email"
                className="lg__input"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={loading}
                autoComplete="email"
                inputMode="email"
                autoCapitalize="none"
                autoCorrect="off"
              />
            </div>

            {!isForgotPassword && (
              <div className="lg__group">
                <label htmlFor="password" className="lg__label">Password</label>
                <div className="lg__passwordWrap">
                  <input
                    id="password"
                    type={showPassword ? 'text' : 'password'}
                    placeholder="Enter your password"
                    className="lg__input"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    disabled={loading}
                    autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                  />
                  <button
                    type="button"
                    className="lg__toggle"
                    onClick={() => setShowPassword((s) => !s)}
                    aria-label={showPassword ? 'Mask password' : 'Reveal password'}
                    aria-pressed={showPassword}
                  >
                    {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
                  </button>
                </div>
              </div>
            )}

            {(localError || error) && (
              <div className="lg__error" role="alert">
                {localError || (typeof error === 'object' ? error.message : error)}
              </div>
            )}

            {resetSuccess && <div className="lg__ok" role="status">{resetSuccess}</div>}

            {!isForgotPassword ? (
              <>
                <div className="lg__options">
                  <label className="lg__stay">
                    <input
                      type="checkbox"
                      checked={staySignedIn}
                      onChange={(e) => setStaySignedIn(e.target.checked)}
                      disabled={loading}
                    />
                    Stay signed in
                  </label>
                  <button
                    type="button"
                    className="lg__link"
                    onClick={() => {
                      setIsForgotPassword(true);
                      setLocalError('');
                      setResetSuccess('');
                    }}
                  >
                    Forgot Password?
                  </button>
                </div>

                <button type="submit" className="lg__submit" disabled={loading}>
                  {loading && <span className="lg__spinner" aria-hidden="true" />}
                  {loading ? (mode === 'register' ? 'Creating account…' : 'Logging in…') : (mode === 'register' ? 'Create account' : 'Log In')}
                </button>
                <p className="lg__switch">
                  {mode === 'register' ? 'Already have an account?' : 'New to E-Menu Portal?'}{' '}
                  <button
                    type="button"
                    className="lg__link"
                    onClick={() => { setMode((current) => current === 'register' ? 'login' : 'register'); setLocalError(''); }}
                  >
                    {mode === 'register' ? 'Log in' : 'Create an account'}
                  </button>
                </p>
                {!embedded && (
                  <button
                    type="button"
                    className="lg__link lg__link--centered"
                    onClick={() => { setMode('google'); setLocalError(''); }}
                  >
                    Back to Google sign-in
                  </button>
                )}
              </>
            ) : (
              <>
                <button type="submit" className="lg__submit" disabled={loading || resetCooldown > 0}>
                  {loading && <span className="lg__spinner" aria-hidden="true" />}
                  {loading
                    ? 'Sending…'
                    : resetCooldown > 0
                      ? `Resend in ${Math.floor(resetCooldown / 60)}:${String(resetCooldown % 60).padStart(2, '0')}`
                      : 'Send Reset Link'}
                </button>
                <button
                  type="button"
                  className="lg__back"
                  onClick={() => {
                    setIsForgotPassword(false);
                    setLocalError('');
                    setResetSuccess('');
                  }}
                >
                  Back to Login
                </button>
              </>
            )}
          </form>
        )}

        <div className="lg__footer">
          {!isForgotPassword && <AppDownload showDetails />}
          <button
            type="button"
            ref={helpTriggerRef}
            className="lg__footerLink lg__footerLink--strong"
            onClick={() => setShowHelp(true)}
          >
            Need help?
          </button>
          <Link className="lg__footerLink" to="/terms">Terms</Link>
          <Link className="lg__footerLink" to="/privacy">Privacy</Link>
          <div className="lg__more">
            <button
              type="button"
              className="lg__footerLink lg__moreToggle"
              aria-expanded={showMore}
              aria-controls="lg-more-links"
              onClick={() => setShowMore((v) => !v)}
            >
              More information
            </button>
            {/*
              The list stays mounted and is hidden with `hidden` rather than
              unmounted, so `aria-controls` always names an element that exists.
              A disclosure whose controlled element is absent while collapsed is
              announced as pointing at nothing.
            */}
            <ul className="lg__moreList" id="lg-more-links" hidden={!showMore}>
              <li><Link className="lg__footerLink" to="/about">About</Link></li>
              <li><Link className="lg__footerLink" to="/pricing">Pricing</Link></li>
              <li><Link className="lg__footerLink" to="/help">Help center</Link></li>
              <li><Link className="lg__footerLink" to="/contact">Contact</Link></li>
              <li><Link className="lg__footerLink" to="/refund-policy">Refunds</Link></li>
              <li><Link className="lg__footerLink" to="/cookies">Browser storage</Link></li>
              <li><Link className="lg__footerLink" to="/acceptable-use">Acceptable use</Link></li>
            </ul>
          </div>
        </div>
        <div className="lg__powered">Powered by Touch</div>
      </div>

      <Modal
        open={showHelp}
        onClose={() => setShowHelp(false)}
        title="Need help?"
      >
        <div className="lg__help">
          <section>
            <h3>Forgotten password</h3>
            <p>Use <strong>Forgot Password?</strong> above to email yourself a reset link. If it does not arrive, check your spam folder and wait for the cooldown before asking for another.</p>
          </section>
          <section>
            <h3>No access to your branch</h3>
            <p>Ask your business owner or a manager to add your email to the branch. Access follows your assigned role, and sign out and back in after a change.</p>
          </section>
          <section>
            <h3>Contact support</h3>
            {PUBLICATION.supportEmail ? (
              <p>
                <a className="lg__helpMail" href={`mailto:${PUBLICATION.supportEmail}`}>{PUBLICATION.supportEmail}</a>
                <br />
                <span className="lg__helpHours">{PUBLICATION.supportHours}</span>
              </p>
            ) : <p>Email E-Menu support during published support hours.</p>}
            <p className="lg__helpNote">This opens your email app. Nothing is sent until you send it.</p>
          </section>
          <Link className="lg__helpMore" to="/help" onClick={() => setShowHelp(false)}>
            Read the full Help page
          </Link>
        </div>
      </Modal>
    </div>
  );
}
