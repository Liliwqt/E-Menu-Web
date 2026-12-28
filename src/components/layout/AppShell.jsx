import '../../styles/workflows.css';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import {
  LayoutDashboard, TrendingUp, Boxes, ReceiptText, UtensilsCrossed,
  FileBarChart, History, Sun, Moon, Sparkles, Coffee, HelpCircle,
  Monitor, CreditCard, ShieldCheck, MoreHorizontal, Users, User,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useTheme } from '../../context/ThemeContext';
import { useBranchData } from '../../context/BranchDataContext';
import { useLiveAnalyst } from '../../context/LiveAnalystProvider';
import { branchLabel } from '../../lib/branchLabel';
import { useAiAccess } from '../../hooks/useAiAccess';
import { useSubscription } from '../../context/SubscriptionContext';
import { canUseAiMode } from '../../lib/planFeatures';
import { isEmbeddedInApp, enterMenuMode, getDeviceUid } from '../../lib/deviceBridge';
import { CAP } from '../../lib/permissions';
import SettingsModal from './SettingsModal';
import DeviceRegisterDialog from './DeviceRegisterDialog';
import AINotificationPanel from '../ai/AINotificationPanel';
import HelpCenter from '../help/HelpCenter';
import Modal from '../ui/Modal';
import ContentSkeleton from '../ui/ContentSkeleton';
import AppDownload from '../ui/AppDownload';
import BranchSwitcher from './BranchSwitcher';
import LifecycleBanner from '../ui/LifecycleBanner';

const AIAnalystDrawer = lazy(() => import('../ai/AIAnalystDrawer'));

const NAV = [
  { key: 'home', label: 'Dashboard', icon: LayoutDashboard, path: (b) => `/home/${b}` },
  { key: 'orders', label: 'Orders', icon: ReceiptText, path: (b) => `/orders/${b}` },
  { key: 'menu', label: 'Menu', icon: UtensilsCrossed, path: (b) => `/menu/${b}`, cap: CAP.TOGGLE_AVAILABILITY },
  { key: 'inventory', label: 'Inventory', icon: Boxes, path: (b) => `/inventory/${b}` },
];

const NAV_INSIGHTS = [
  { key: 'analytics', label: 'Analytics', icon: TrendingUp, path: (b) => `/analytics/${b}`, cap: CAP.VIEW_ANALYTICS },
  { key: 'reports', label: 'Reports', icon: FileBarChart, path: (b) => `/reports/${b}`, cap: CAP.EXPORT_REPORTS },
  { key: 'history', label: 'Order History', icon: History, path: (b) => `/analytics-history/${b}`, cap: CAP.CORRECT_ANALYTICS },
];

const NAV_SETTINGS = [
  { key: 'team', label: 'Team', icon: Users, path: (b) => `/team/${b}`, cap: CAP.MANAGE_STAFF },
  { key: 'devices', label: 'Devices', icon: Monitor, path: (b) => `/devices/${b}`, cap: CAP.MANAGE_DEVICES },
  { key: 'subscription', label: 'Subscription', icon: CreditCard, path: (b) => `/subscription/${b}` },
  { key: 'manual-qr', label: 'Manual payment QR', icon: ShieldCheck, path: (b) => `/manual-qr/${b}`, cap: CAP.MANAGE_MANUAL_QR },
  { key: 'payments', label: 'Customer payments', icon: ShieldCheck, path: (b) => `/payments/${b}`, cap: CAP.MANAGE_BILLING },
];

// Bottom bar shows the four daily tools plus a "More" entry that opens the rest.
const NAV_MOBILE = [
  ...NAV.map(item => ({ ...item, label: ({ home: 'Home', inventory: 'Stock' })[item.key] || item.label })),
  { key: 'more', label: 'More', icon: MoreHorizontal, path: null },
];

function activeKeyFor(pathname) {
  if (pathname.includes('/analytics-history/')) return 'history';
  if (pathname.includes('/analytics/')) return 'analytics';
  if (pathname.includes('/inventory/')) return 'inventory';
  if (pathname.includes('/orders/')) return 'orders';
  if (pathname.includes('/menu/')) return 'menu';
  if (pathname.includes('/reports/')) return 'reports';
  if (pathname.includes('/devices/')) return 'devices';
  if (pathname.includes('/team/')) return 'team';
  if (pathname.includes('/subscription/')) return 'subscription';
  if (pathname.includes('/manual-qr/')) return 'manual-qr';
  if (pathname.includes('/payments/')) return 'payments';
  return 'home';
}

export default function AppShell({ children, title }) {
  const navigate = useNavigate();
  const location = useLocation();
  const { branchId: branchRef } = useParams();
  const { user, workspace, can } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const { branchId, aiAnalyticsData, hasOrders } = useBranchData();
  const { setBranchData } = useLiveAnalyst();
  // Lazy until first use; keep an uncertain stock receipt recoverable across closes.
  const [aiOpen, setAiOpen] = useState(null);
  const [aiAction, setAiAction] = useState(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [deviceDialogOpen, setDeviceDialogOpen] = useState(false);
  const [deviceUid, setDeviceUid] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const shellRef = useRef(null);
  const bottomNavRef = useRef(null);
  useEffect(() => {
    const nav = bottomNavRef.current;
    if (!nav) return undefined;
    const measure = () => shellRef.current?.style.setProperty('--shell-bottom-nav-h', `${Math.ceil(nav.getBoundingClientRect().height)}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(nav);
    return () => observer.disconnect();
  }, []);
  // Role and plan together. isAiEnabled() alone is only the plan half.
  const aiEnabled = useAiAccess();
  const { billing } = useSubscription();

  // Feed branch data to the LiveAnalystProvider (which sits above the router)
  // so it can generate AI analyses with current branch analytics.
  useEffect(() => {
    setBranchData({ branchId, aiAnalyticsData, hasOrders });
  }, [branchId, aiAnalyticsData, hasOrders, setBranchData]);

  // Lets any page open the AI Assistant pre-loaded with a module action
  // (e.g. the dashboard's AI suite cards): dispatch 'emp:open-ai'.
  useEffect(() => {
    if (!aiEnabled) return undefined;
    const handler = (e) => {
      if (e.detail?.mode && !canUseAiMode(billing, e.detail.mode)) return;
      setAiAction(e.detail || null);
      setAiOpen(true);
    };
    window.addEventListener('emp:open-ai', handler);
    return () => window.removeEventListener('emp:open-ai', handler);
  }, [aiEnabled, billing]);

  const activeKey = activeKeyFor(location.pathname);
  const branchName = branchLabel({ workspace, branchId });
  const embeddedInApp = isEmbeddedInApp();

  // Navigation is filtered by capability, so a staff account never sees a door
  // it cannot open. The rules enforce the same matrix server-side.
  const allowed = useCallback((item) => !item.cap || can(item.cap), [can]);
  const navPrimary = useMemo(() => NAV.filter(allowed), [allowed]);
  const navInsights = useMemo(() => NAV_INSIGHTS.filter(allowed), [allowed]);
  const navSettings = useMemo(() => NAV_SETTINGS.filter(allowed), [allowed]);
  const navMobile = useMemo(() => NAV_MOBILE.filter(allowed), [allowed]);
  const inMore = [...navInsights, ...navSettings].some(item => item.key === activeKey);
  const mobileKey = inMore ? 'more' : activeKey;

  const pageTitle = useMemo(() => {
    const all = [...NAV, ...NAV_INSIGHTS, ...NAV_SETTINGS];
    return title || all.find((n) => n.key === activeKey)?.label || 'Dashboard';
  }, [title, activeKey]);

  const go = (item) => navigate(item.path(branchRef));

  /**
   * Device header toggle handler.
   * Reads the device's anonymous Firebase UID from the Android bridge. If present,
   * opens the registration dialog (asks only for a name, auto-registers the UID
   * under the signed-in account, then enters device mode). If the bridge does not
   * provide a UID (fallback), enters device mode directly with existing state.
   */
  function handleDeviceClick() {
    const uid = getDeviceUid();
    if (uid) {
      setDeviceUid(uid);
      setDeviceDialogOpen(true);
      return;
    }
    // Fallback: no UID available (older bridge) — go straight to device.
    enterMenuMode({ companyId: workspace?.companyId, branchId });
  }

  return (
    <div className="shell" ref={shellRef}>
      {/* ── Desktop sidebar ── */}
      <aside className="shell__sidebar">
        <div className="shell__brand">
          <div className="shell__brandMark"><Coffee size={20} /></div>
          <div>
            <div className="shell__brandName">E-Menu Portal</div>
            <div className="shell__brandSub">Powered by Touch</div>
          </div>
        </div>
        <BranchSwitcher branchId={branchId} />

        <nav className="shell__nav" aria-label="Primary">
          <div className="shell__navLabel">Daily work</div>
          {navPrimary.map((item) => (
            <button
              key={item.key}
              className={`shell__navItem ${activeKey === item.key ? 'is-active' : ''}`}
              onClick={() => go(item)}
              aria-current={activeKey === item.key ? 'page' : undefined}
            >
              <item.icon size={18} strokeWidth={activeKey === item.key ? 2.4 : 2} />
              {item.label}
            </button>
          ))}
          {navInsights.length > 0 && (
            <>
              <div className="shell__navLabel">Reports & insights</div>
              {navInsights.map((item) => (
                <button
                  key={item.key}
                  className={`shell__navItem ${activeKey === item.key ? 'is-active' : ''}`}
                  onClick={() => go(item)}
                  aria-current={activeKey === item.key ? 'page' : undefined}
                >
                  <item.icon size={18} strokeWidth={activeKey === item.key ? 2.4 : 2} />
                  {item.label}
                </button>
              ))}
            </>
          )}
          {navSettings.length > 0 && (
            <>
              <div className="shell__navLabel">Administration</div>
              {navSettings.map((item) => (
                <button
                  key={item.key}
                  className={`shell__navItem ${activeKey === item.key ? 'is-active' : ''}`}
                  onClick={() => go(item)}
                  aria-current={activeKey === item.key ? 'page' : undefined}
                >
                  <item.icon size={18} strokeWidth={activeKey === item.key ? 2.4 : 2} />
                  {item.label}
                </button>
              ))}
            </>
          )}
          {aiEnabled && (
            <button className="shell__navItem" onClick={() => setAiOpen(true)}>
              <Sparkles size={18} />
              AI Assistant
            </button>
          )}
        </nav>
      </aside>

      {/* ── Main column ── */}
      <div className="shell__main">
        <header className="shell__topbar">
          <div className="flex gap-3" style={{ alignItems: 'center' }}>
            <h1 className="shell__pageTitle">{pageTitle}</h1>
            <span className="pill pill--brand">{branchName}</span>

          </div>
          <div className="shell__topActions">
            <AppDownload />
            <button className="btn btn--ghost btn--icon" onClick={() => setHelpOpen(true)} aria-label="Help Center" title="Help Center">
              <HelpCircle size={18} />
            </button>
            {/* Theme toggle sits in the header, matching the mobile header, rather
                than in the sidebar footer. */}
            <button
              className="btn btn--ghost btn--icon"
              onClick={toggleTheme}
              aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
              title={theme === 'light' ? 'Dark mode' : 'Light mode'}
            >
              {theme === 'light' ? <Moon size={18} /> : <Sun size={18} />}
            </button>
            {embeddedInApp && (
              <button
                className="btn btn--ghost btn--icon"
                onClick={handleDeviceClick}
                aria-label="Enter device mode"
                title="Register this device as a device and enter device mode"
              >
                <Monitor size={18} />
              </button>
            )}
            {aiEnabled && (
              <button className="shell__aiBtn" onClick={() => setAiOpen(true)}>
                <Sparkles size={15} />
                Ask AI Assistant
              </button>
            )}
            {/* Account sits in the header corner, matching the mobile header.
                Sign out lives inside the panel it opens (SettingsModal). */}
            <button
              className="btn btn--ghost btn--icon"
              onClick={() => setSettingsOpen(true)}
              aria-label="Account settings"
              title="Account settings"
            >
              <User size={18} />
            </button>
          </div>
        </header>

        {/* Mobile header: actions remain reachable without crowding the branch selector. */}
        <header className="shell__mobileHeader">
          <h1 className="shell__mobileTitle">{pageTitle}</h1>
          <div className="shell__mobileActions">
            <AppDownload />
            <button className="btn btn--ghost btn--icon" onClick={toggleTheme} aria-label="Toggle theme">
              {theme === 'light' ? <Moon size={18} /> : <Sun size={18} />}
            </button>
            {embeddedInApp && (
              <button className="btn btn--ghost btn--icon" onClick={handleDeviceClick} aria-label="Enter device mode">
                <Monitor size={18} />
              </button>
            )}
            <button className="btn btn--ghost btn--icon" onClick={() => setSettingsOpen(true)} aria-label="Account settings">
              <User size={18} />
            </button>
          </div>
          <BranchSwitcher branchId={branchId} compact />
        </header>

        {/* The page's lazy chunk suspends here, so the shell above stays mounted
            and only the content area is replaced while it downloads. */}
        <main className="shell__content page-enter" key={location.pathname}>
          <Suspense fallback={<ContentSkeleton />}>
            <LifecycleBanner />
            {children}
          </Suspense>
        </main>
      </div>

      {/* ── Mobile bottom nav ── */}
      <nav className="shell__bottomNav" aria-label="Primary" ref={bottomNavRef}>
        {navMobile.map((item) => (
          <button
            key={item.key}
            className={`shell__bottomItem ${mobileKey === item.key ? 'is-active' : ''}`}
            onClick={() => (item.path ? go(item) : setMoreOpen(true))}
            aria-current={mobileKey === item.key ? (item.path ? 'page' : 'location') : undefined}
            aria-haspopup={item.path ? undefined : 'dialog'}
            aria-expanded={item.path ? undefined : moreOpen}
          >
            <item.icon size={19} strokeWidth={mobileKey === item.key ? 2.4 : 2} />
            {item.label}
          </button>
        ))}
      </nav>

      <Modal open={moreOpen} onClose={() => setMoreOpen(false)} title="More navigation">
            <button className="shell__navItem" onClick={() => { setMoreOpen(false); setHelpOpen(true); }}>
              <HelpCircle size={18} /> Help & support
            </button>
            {navInsights.length > 0 && (
              <>
                <div className="shell__navLabel">Reports & insights</div>
                {navInsights.map((item) => (
                  <button
                    key={item.key}
                    className={`shell__navItem ${activeKey === item.key ? 'is-active' : ''}`}
                    aria-current={activeKey === item.key ? 'page' : undefined}
                    onClick={() => { go(item); setMoreOpen(false); }}
                  >
                    <item.icon size={18} />
                    {item.label}
                  </button>
                ))}
              </>
            )}
            {navSettings.length > 0 && (
              <>
                <div className="shell__navLabel">Administration</div>
                {navSettings.map((item) => (
                  <button
                    key={item.key}
                    className={`shell__navItem ${activeKey === item.key ? 'is-active' : ''}`}
                    aria-current={activeKey === item.key ? 'page' : undefined}
                    onClick={() => { go(item); setMoreOpen(false); }}
                  >
                    <item.icon size={18} />
                    {item.label}
                  </button>
                ))}
              </>
            )}
            {aiEnabled && (
              <button className="shell__navItem" onClick={() => { setMoreOpen(false); setAiOpen(true); }}>
                <Sparkles size={18} />
                AI Assistant
              </button>
            )}
      </Modal>

      {aiEnabled && aiOpen !== null && (
        <Suspense fallback={null}>
          <AIAnalystDrawer
            key={JSON.stringify([user?.uid, workspace?.companyId, branchId, billing?.plan])}
            open={aiOpen}
            initialAction={aiAction}
            onClose={() => { setAiOpen(false); setAiAction(null); }}
          />
        </Suspense>
      )}

      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />

      <DeviceRegisterDialog
        open={deviceDialogOpen}
        onClose={() => setDeviceDialogOpen(false)}
        deviceUid={deviceUid}
        companyId={workspace?.companyId}
        branchId={branchId}
      />

      <HelpCenter open={helpOpen} onClose={() => setHelpOpen(false)} />

      {/* Gated like every other AI surface. It is invisible without aiEnabled
          today, because every trigger in LiveAnalystProvider is gated, but that
          left one AI element mounted for users who cannot use it — and the only
          thing keeping it off the screen was an opacity rule driven by state that
          happened to stay closed. */}
      {aiEnabled && <AINotificationPanel />}
    </div>
  );
}
