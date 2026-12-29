import { backendFetch } from './backendFetch';
import { aiSession } from './aiSession.js';
import { aiRefusalError, describeAiFailure } from './aiFailure';
import { readAiErrorDetail } from './aiErrorDetail';
import { canUseAiMode } from './planFeatures';

import { readChatStream } from './aiChatStream.js';

export async function generateAIAnalysis(analyticsData, branchId, forceRefresh = false, mode = 'realtime', onDraft) {
  const scope = aiSession.getScope();
  if (!scope || scope.branchId !== branchId || !canUseAiMode(scope.billing, mode)) throw new DOMException('AI session changed', 'AbortError');
  const chat = mode === 'opschat' || mode === 'simulation';
  const context = analyticsData?.reportContext || {};
  const question = chat ? String(context.scenario || '').slice(0, 2000) : '';
  const conversation = chat && Array.isArray(context.conversation)
    ? context.conversation.filter(turn => !turn.localOnly).slice(-10).map(turn => ({ role: turn.role === 'user' ? 'user' : 'assistant', text: String(turn.text || '').slice(0, 400) })) : [];
  const stream = mode === 'opschat' && typeof onDraft === 'function' && typeof ReadableStream !== 'undefined';
  const itemReference = mode === 'opschat' && scope.billing?.plan === 'premium' && context.itemReference
    ? { product: context.itemReference.product, category: context.itemReference.category } : undefined;
  const key = JSON.stringify([mode, question, conversation, itemReference, Boolean(forceRefresh)]);
  return aiSession.run(key, async ({ scope: active, requestId, signal }) => {
    let response;
    try {
      response = await backendFetch('/api/ai/analysis', {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json', Accept: stream ? 'application/x-ndjson' : 'application/json' },
        body: JSON.stringify({ companyId: active.companyId, branchId, mode, requestId, question, conversation, itemReference, forceRefresh: Boolean(forceRefresh) }),
      });
    } catch (error) {
      if (signal.aborted) throw new DOMException('AI session changed', 'AbortError');
      console.error('[AI Analysis] request failed', { category: 'transport', requestId, mode });
      throw new Error(describeAiFailure({ error }));
    }
    if (!response.ok) {
      // Never log or display arbitrary provider/backend bodies. The helper is bounded to known safe messages.
      const detail = readAiErrorDetail(await response.json().catch(() => null));
      console.error('[AI Analysis] request refused', { status: response.status, requestId, mode });
      throw aiRefusalError(response.status, detail);
    }
    const data = stream && response.headers.get('content-type')?.startsWith('application/x-ndjson')
      ? await readChatStream(response, requestId, signal, onDraft)
      : await response.json().catch(() => { throw new Error('The AI response could not be read.'); });
    if (data.mode !== mode || !data.analysis || typeof data.analysis !== 'object') throw new Error('The AI response could not be read.');
    const result = { ...data.analysis, mode, generatedAt: data.generatedAt, fromCache: data.fromCache, contextTruncated: data.contextTruncated };
    // Names are personalized locally and never transmitted to the provider.
    if (mode === 'briefing') {
      result.greeting = `${context.timeOfDayLabel || 'Hello'}, ${context.managerNickname || 'Manager'}.`;
      result.branchWelcome = `Welcome to ${context.branchLabel || 'your branch'}.`;
    }
    return result;
  });
}

// Same authenticated, abortable scope as chat. The server owns adjustment IDs;
// timeouts and unreadable receipts are unknown outcomes, not failed saves.
export function assistantTransport(branchId, domain) {
  const prefix = domain === 'catalog' ? 'catalog/' : '';
  const expected = aiSession.getScope();
  return (action, payload) => {
    if (!expected || expected !== aiSession.getScope() || expected.branchId !== branchId ||
        expected.billing?.plan !== 'premium' || !canUseAiMode(expected.billing, 'opschat') ||
        !['stock', 'catalog'].includes(domain) || !['preview', 'confirm', 'cancel'].includes(action)) {
      throw new DOMException('AI session changed', 'AbortError');
    }
    return aiSession.run(`${domain}:${action}`, async ({ scope, signal }) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      const timeout = setTimeout(abort, 20000);
      try {
        const response = await backendFetch(`/api/inventory/assistant/${prefix}${action}`, {
          method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...payload, companyId: scope.companyId, branchId }),
        });
        return { status: response.status, data: response.ok || response.status === 409 ? await response.json().catch(() => null) : null };
      } catch {
        return { status: 0 };
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
      }
    }, { deduplicate: false });
  };
}

// Report caching now belongs to the authorized backend; refresh remains subject to its cooldown.
export function clearAnalysisCache() {}
