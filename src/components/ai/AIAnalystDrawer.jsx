import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Sparkles, SendHorizonal, X, Sunrise, SearchCheck, FlaskConical, Radio, Mic } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useBranchData } from '../../context/BranchDataContext';
import { branchLabel as branchNameFor } from '../../lib/branchLabel';
import { generateAIAnalysis, assistantTransport } from '../../lib/aiAnalystService';
import { assistantConversation, assistantProposal, assistantReference, awaitingReply } from '../../lib/assistantConversation';
import AssistantVoice from './AssistantVoice';
import { useSubscription } from '../../context/SubscriptionContext';
import { canUseAiMode } from '../../lib/planFeatures';
import '../../styles/ai.css';

let msgId = 0;
const nextId = () => `m${msgId += 1}`;

function timeOfDayLabel() {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

function AiMessage({ msg }) {
  if (msg.role === 'user') {
    return (
      <div className="ai-msg ai-msg--user">
        <div className="ai-msg__bubble">{msg.text}</div>
      </div>
    );
  }

  const { data } = msg;
  return (
    <div className="ai-msg ai-msg--ai">
      <div className="ai-msg__bubble">
        {msg.text && <p style={{ margin: 0 }}>{msg.text}</p>}

        {data?.keyPoints?.length > 0 && (
          <div className="ai-msg__points">
            {data.keyPoints.map((p, i) => <div className="ai-msg__point" key={i}><span>{p}</span></div>)}
          </div>
        )}

        {data?.leaks?.length > 0 && (
          <div className="ai-msg__points">
            {data.leaks.map((l, i) => (
              <div className="ai-msg__point" key={i}>
                <span><strong>{l.category}:</strong> {l.finding} {l.estimatedLoss && l.estimatedLoss !== 'Insufficient data' ? `(~${l.estimatedLoss})` : ''} — {l.recommendedAction}</span>
              </div>
            ))}
          </div>
        )}

        {data?.shiftHandoff && (
          <div className="ai-msg__points">
            {[
              ['Yesterday', data.shiftHandoff.yesterdayRevenue],
              ['Top product', data.shiftHandoff.topProduct],
              ['Trending', data.shiftHandoff.fastestGrowingProduct],
              ['Insight', data.shiftHandoff.operationalInsight],
              ['Opportunity', data.shiftHandoff.potentialRevenueOpportunity],
            ].filter(([, v]) => v).map(([k, v], i) => (
              <div className="ai-msg__point" key={i}><span><strong>{k}:</strong> {v}</span></div>
            ))}
            {data.shiftHandoff.inventoryRisks?.length > 0 && (
              <div className="ai-msg__point"><span><strong>Inventory risks:</strong> {data.shiftHandoff.inventoryRisks.join('; ')}</span></div>
            )}
          </div>
        )}

        {data?.simulation?.scenario && (
          <div className="ai-sim">
            <div className="ai-sim__row"><b>Revenue</b><span>{data.simulation.revenueImpact || '—'}</span></div>
            <div className="ai-sim__row"><b>Stockout risk</b><span>{data.simulation.stockoutRisk || '—'}</span></div>
            <div className="ai-sim__row"><b>Customers</b><span>{data.simulation.customerSatisfaction || '—'}</span></div>
            <div className="ai-sim__row"><b>Op. risk</b><span>{data.simulation.operationalRisk || '—'}</span></div>
          </div>
        )}

        {(data?.recommendation || data?.insight?.action) && (
          <div className="ai-msg__rec">
            → {typeof data.recommendation === 'string' ? data.recommendation : data.insight?.action || data.shiftHandoff?.recommendation || ''}
          </div>
        )}

        {data?.mode !== 'opschat' && typeof data?.confidenceScore === 'number' && data.confidenceScore > 0 && (
          <div style={{ marginTop: 8 }}>
            <span className="pill pill--neutral num">{data.confidenceScore}% confidence</span>
          </div>
        )}
      </div>
    </div>
  );
}

const MAX_CONTEXT_TURNS = 10;

export default function AIAnalystDrawer({ open, onClose, initialAction = null }) {
  const { nickname, user, workspace } = useAuth();
  const { branchId, aiAnalyticsData, hasOrders, inventory, inventoryLoaded, categories, logs, logsLoaded } = useBranchData();
  const { billing } = useSubscription();
  const operationsEnabled = billing?.plan === 'premium';
  const [dialog, setDialog] = useState({});
  const [preferences, setPreferences] = useState({});
  const [voiceOpen, setVoiceOpen] = useState(false);
  const pending = awaitingReply(dialog);
  const confirmLabel = dialog.domain === 'catalog' ? 'Confirm menu change' : 'Confirm stock change';
  const [inputMode, setInputMode] = useState('opschat');
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState('');
  const pendingRef = useRef(false);
  const bodyRef = useRef(null);
  const inputRef = useRef(null);

  const branchLabel = branchNameFor({ workspace, branchId });
  const managerNickname = nickname || user?.email?.split('@')[0] || 'Manager';
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => inputRef.current?.focus(), 250);
    return () => clearTimeout(timer);
  }, [open]);

  // Auto-run a module action when opened from an AI suite card.
  useEffect(() => {
    if (open && initialAction?.mode && (hasOrders || initialAction.mode === 'opschat') && !pending) {
      runMode(initialAction.mode, {
        userText: initialAction.userText,
        scenario: initialAction.scenario || initialAction.userText,
      });
    }
  }, [open, initialAction]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const log = bodyRef.current;
    if (!log) return;
    const showLatest = () => { log.scrollTop = log.scrollHeight; };
    showLatest();
    // Local voices can appear after the panel opens and wrap the controls onto another line.
    if (!voiceOpen || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(showLatest);
    observer.observe(log);
    return () => observer.disconnect();
  }, [messages, draft, busy, open, voiceOpen]);

  useEffect(() => {
    if (!open) { setVoiceOpen(false); return undefined; }
    const onKey = (e) => { if (e.key === 'Escape') onClose?.(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  function reportContext(extra = {}) {
    return {
      asOfLabel: new Date().toLocaleString('en-US', { hour: 'numeric', minute: '2-digit', month: 'short', day: 'numeric' }),
      managerNickname: preferences.name || managerNickname,
      branchLabel,
      timeOfDayLabel: timeOfDayLabel(),
      ...extra,
    };
  }

  async function runMode(mode, { userText, scenario, retry = false } = {}) {
    if (pendingRef.current || busy || !canUseAiMode(billing, mode)) return;
    pendingRef.current = true;
    setVoiceOpen(false);

    const turn = { id: nextId(), role: 'user', text: userText, localOnly: true };
    if (userText) setMessages(prev => [...prev, turn]);
    setBusy(true);
    function replyLocal({ text, state = {}, preferences: revised }) {
      if (revised) setPreferences(revised);
      setDialog(state);
      const reply = { id: nextId(), role: 'ai', text, localOnly: true, endRequest: true };
      setMessages(prev => [...prev, reply].slice(-12));
    }
    try {
      const request = {
        text: userText, inventory, inventoryLoaded, categories, logs, logsLoaded, branchLabel,
        state: dialog, preferences, retry, enabled: operationsEnabled,
        transports: { stock: assistantTransport(branchId, 'stock'), catalog: assistantTransport(branchId, 'catalog') },
      };
      if (mode === 'opschat') {
        const local = await assistantConversation(request);
        if (local) return replyLocal(local);
      }
      if (mode !== 'opschat' && !hasOrders) return;
      // Chat modes carry recent turns so follow-ups resolve in context; one-click reports don't.
      const isChat = mode === 'opschat' || mode === 'simulation';
      const conversation = isChat
        ? messages.slice(messages.findLastIndex(m => m.endRequest) + 1)
          .filter((m) => (m.role === 'user' || m.role === 'ai') && m.text && !m.localOnly)
          .slice(-MAX_CONTEXT_TURNS)
          .map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', text: m.text }))
        : undefined;
      const extra = { ...(scenario || userText ? { scenario: scenario || userText } : {}), ...(conversation ? { conversation } : {}) };
      if (mode === 'opschat' && operationsEnabled && inventoryLoaded) {
        extra.itemReference = assistantReference(dialog, userText, categories, inventory, branchLabel);
      }
      const payload = { ...aiAnalyticsData, reportContext: reportContext(extra) };
      // Question-specific modes (chat/simulation) are always fresh; the fixed one-click modes
      // (live/briefing/leak) are cache-first — the service cooldown guards repeat clicks.
      const result = await generateAIAnalysis(payload, branchId, isChat, mode, mode === 'opschat' ? setDraft : undefined);
      if (mode === 'opschat') {
        const action = await assistantProposal(request, result, conversation);
        if (action) return replyLocal(action);
      }
      setDialog({});
      const text = result.answer
        || result.summary
        || result.greeting
        || (result.insight?.message)
        || '';
      // Never forward personalized briefing greetings or one-click reports into chat.
      const reply = { id: nextId(), role: 'ai', text, data: result, localOnly: !isChat };
      setMessages(prev => [...prev.map(m => isChat && m.id === turn.id ? { ...m, localOnly: false } : m), reply].slice(-12));
    } catch (err) {
      // The service already worked out what went wrong — aiFailure.js maps a transport
      // error, a 402, a 429 and a 5xx to distinct, accurate sentences. Swallowing that
      // and printing one generic line here is what made a fixed host still *look* broken:
      // every 401, 429, 503 and 404 read identically as "I hit a problem reaching the AI
      // service", so there was no way to tell a bad host from a spent budget.
      if (err?.name === 'AbortError') return;
      console.error('[AI Analyst] request failed', { category: 'request' });
      const message = typeof err?.message === 'string' ? err.message.trim() : '';
      setMessages((prev) => [...prev, {
        id: nextId(),
        role: 'ai',
        localOnly: true,
        // A missing key is the one case worth naming outright, because no amount of
        // retrying fixes it. Everything else keeps the reason the service gave.
        text: /api key/i.test(message)
          ? 'The AI service is not configured — the OpenAI key is missing.'
          : message || 'I hit a problem reaching the AI service. Try again in a moment.',
      }]);
    } finally {
      pendingRef.current = false;
      setDraft('');
      setBusy(false);
    }
  }

  function send(text = input.trim(), retry = false) {
    if (!text || busy) return;
    setInput('');
    runMode(inputMode, { userText: text, scenario: text, retry });
    setInputMode('opschat');
  }

  if (!open) return null;

  return createPortal(
    <>
      <div className="ai-drawer__scrim" onClick={onClose} />
      <aside className="ai-drawer" role="dialog" aria-modal="true" aria-label="E-Menu AI Assistant">
        <header className="ai-drawer__head">
          <div className="ai-drawer__title">
            <div className="shell__brandMark" style={{ width: 34, height: 34, borderRadius: 10 }}>
              <Sparkles size={17} />
            </div>
            <div>
              <div style={{ fontWeight: 700, fontFamily: 'var(--font-display)', fontSize: '0.98rem' }}>E-Menu AI Assistant</div>
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-3)', fontWeight: 600 }}>{branchLabel}</div>
            </div>
          </div>
          <button className="btn btn--ghost btn--icon btn--sm" onClick={onClose} aria-label="Close assistant">
            <X size={18} />
          </button>
        </header>

        <div className="ai-drawer__body" role="log" aria-label="Conversation" ref={bodyRef}>
          {!messages.length && <p style={{ color: 'var(--text-3)', margin: 0 }}>
            {operationsEnabled ? 'Ask about your branch or request a change. You’ll review each change before saving.' : 'Ask about your products or sales.'}
          </p>}
          {messages.map((m) => <AiMessage key={m.id} msg={m} />)}
          {!busy && (pending || dialog.choices?.length > 0) && (
            <div className="ai-stock-actions">
              {dialog.uncertain ? (
                <button className="btn btn--primary" onClick={() => send('Retry same save', true)}>Retry same save</button>
              ) : <>
                {dialog.preview ? (
                  <button className="btn btn--primary" disabled={!!input.trim()} onClick={() => send(confirmLabel)}>{confirmLabel}</button>
                ) : dialog.choices?.map(choice => (
                  <button className="btn btn--outline" key={choice} disabled={!!input.trim()} onClick={() => send(choice)}>{choice}</button>
                ))}
                <button className="btn btn--ghost" onClick={() => send('Cancel')}>Cancel</button>
              </>}
            </div>
          )}
          {busy && draft && <AiMessage msg={{ role: 'ai', text: draft }} />}
          {busy && !draft && (
            <div className="ai-msg ai-msg--ai">
              <div className="ai-msg__bubble ai-typing" aria-label="Assistant is thinking">
                <span /><span /><span />
              </div>
            </div>
          )}
        </div>

        {voiceOpen && !busy && <AssistantVoice
          disabled={!!input || !!dialog.uncertain}
          reply={messages.at(-1)?.role === 'ai' ? messages.at(-1).text : ''}
          onDraft={draft => { setInput(draft); setVoiceOpen(false); inputRef.current?.focus(); }}
        />}
        {hasOrders && !pending && !voiceOpen && <div className="ai-drawer__tools">
          <button
            className="ai-tool"
            disabled={busy || !hasOrders || !canUseAiMode(billing, 'live')}
            onClick={() => runMode('live', { userText: 'Give me a live operations update.' })}
          >
            <Radio size={13} /> Live ops pulse
          </button>
          <button
            className="ai-tool"
            disabled={busy || !hasOrders || !canUseAiMode(billing, 'briefing')}
            onClick={() => runMode('briefing', { userText: 'Give me my shift briefing.' })}
          >
            <Sunrise size={13} /> Shift briefing
          </button>
          <button
            className="ai-tool"
            disabled={busy || !hasOrders}
            onClick={() => runMode('leak', { userText: 'Where am I losing revenue?' })}
          >
            <SearchCheck size={13} /> Find revenue leaks
          </button>
          <button
            className="ai-tool"
            disabled={busy || !hasOrders || !canUseAiMode(billing, 'simulation')}
            onClick={() => {
              setInputMode('simulation');
              setInput('What happens if ');
              inputRef.current?.focus();
            }}
          >
            <FlaskConical size={13} /> What-if simulator
          </button>
        </div>}

        <div className="ai-drawer__input">
          <button className="btn btn--ghost btn--icon" aria-label="Voice options" aria-expanded={voiceOpen}
            disabled={busy || !!dialog.uncertain} onClick={() => setVoiceOpen(value => !value)}>
            <Mic size={18} />
          </button>
          <input
            ref={inputRef}
            className="input"
            value={input}
            onChange={(e) => {
              setVoiceOpen(false);
              setInput(e.target.value);
              if (!e.target.value.trim()) setInputMode('opschat');
            }}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
            placeholder={dialog.preview ? 'Confirm, cancel or correct…' : operationsEnabled ? 'Ask or request a change…' : 'Ask about sales or products…'}
            maxLength={2000}
            disabled={busy || !!dialog.uncertain}
            aria-label="Message the AI assistant"
          />
          <button className="btn btn--primary btn--icon" onClick={() => send()} disabled={busy || !!dialog.uncertain || !input.trim()} aria-label="Send">
            <SendHorizonal size={17} />
          </button>
        </div>
      </aside>
    </>,
    document.body
  );
}
