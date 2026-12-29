import { aiRefusalError } from './aiFailure.js';

// A draft is transient text only. Only one complete, matching terminal event
// may enter the normal analysis/preview path, even when a connection drops.
export async function readChatStream(response, requestId, signal, onDraft) {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const invalid = new Error('The AI response was interrupted. No changes were made.');
  let buffer = '', last = '', result;
  try {
    if (!reader) throw invalid;
    while (true) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw invalid;
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      if (buffer.length > 262144) throw invalid;
      for (const line of lines) {
        if (result || line.length > 262144) throw invalid;
        const event = JSON.parse(line);
        if (!event || Object.keys(event).length !== 1) throw invalid;
        if (Number.isInteger(event.error) && event.error >= 400 && event.error < 600) throw aiRefusalError(event.error);
        if (typeof event.draft === 'string' && event.draft.length <= 1600 && event.draft.startsWith(last)) {
          last = event.draft;
          onDraft(last);
        } else if (event.result?.requestId === requestId && event.result.mode === 'opschat') {
          result = event.result;
        } else throw invalid;
      }
      if (done) break;
    }
    if (buffer || !result) throw invalid;
    const { analysis } = result;
    if (last && (analysis.stockIntent || analysis.catalogIntent || analysis.orderIntent || !analysis.answer.trimStart().startsWith(last))) throw invalid;
    return result;
  } catch (error) {
    await reader?.cancel().catch(() => {});
    if (signal.aborted) throw new DOMException('AI session changed', 'AbortError');
    if (typeof error.retryWithNewId === 'boolean') throw error;
    throw invalid;
  } finally {
    reader?.releaseLock();
  }
}
