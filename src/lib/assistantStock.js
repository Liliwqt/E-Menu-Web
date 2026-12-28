import { stockConversation } from './stockConversation.js';

const count = n => Number.isInteger(n) && n >= 0 && n <= 1_000_000;
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const yes = /^(?:yes(?:,? please)?|confirm|confirm stock change|go ahead|oo(?: po)?|sige|opo)[.!]*$/i;
const no = /^(?:no(?:,? thanks)?|cancel|stop|never ?mind|hindi|wag|huwag|ayaw|dili)[.!]*$/i;
const item = p => `${p.productName} (${p.size})`;
const result = (text, state = {}) => ({ text, state });

function matchesPreview(p, request) {
  if (!p || !count(p.before) || !count(p.after) ||
      ['productName', 'unit', 'size', 'operation'].some(key => p[key] !== request[key])) return false;
  if (p.operation === 'lookup') return p.after === p.before && p.adjustmentId === null && p.expiresAt === null;
  const expected = p.operation === 'set' ? request.amount : p.before + (p.operation === 'add' ? 1 : -1) * request.amount;
  return expected === p.after && p.before !== p.after && typeof p.adjustmentId === 'string' && uuid.test(p.adjustmentId)
    && Number.isSafeInteger(p.expiresAt) && p.expiresAt > Date.now();
}

function failure(status) {
  if (status === 401 || status === 403) return 'I couldn’t access stock. Check your sign-in and branch permissions.';
  if (status === 409) return 'That stock request is no longer valid. Check the item, count and size, then ask for a fresh preview.';
  if (status === 422) return 'Please check the product, size and whole-number quantity in Inventory.';
  return 'I couldn’t check Inventory. Please try again.';
}

// A model hint can only go through the ordinary resolver and preview path.
// The only transition into confirm is a separate, explicit reply to a visible preview.
export async function assistantStock({ text, state = {}, branchLabel, inventory, inventoryLoaded, enabled, post, hint = null, retry = false }) {
  const { preview, context, uncertain } = state;
  if ((!enabled && (preview || context)) || (preview && context?.branchLabel !== branchLabel)) {
    return result(`${failure(403)}${uncertain ? ' Check the original stock history before trying again.' : ''}`);
  }
  if (!hint && (uncertain || yes.test(text))) {
    if (!preview) {
      if (!context && !/^confirm/i.test(text)) return null;
      return result('There’s no stock change waiting for confirmation. What would you like to do?', state);
    }
    if (uncertain && !retry) return result('Please retry the original save before making another change.', state);
    if (!uncertain && preview.expiresAt <= Date.now()) return result('That stock preview expired. Ask again for a fresh preview.');
    const { adjustmentId, before, after } = preview;
    const { status, data } = await post('confirm', { adjustmentId, confirmed: true });
    if (status === 200 && data?.adjustmentId === adjustmentId && data.before === before && data.after === after && typeof data.duplicate === 'boolean') {
      // Keep the item, not the verb. “Actually 3” after a save is not another delivery.
      return {
        saved: true, state: { context: { ...context, lastOperation: null } },
        text: `${data.duplicate ? 'Already saved' : 'Saved'} at ${branchLabel}: ${item(preview)} went from ${before} to ${after} ${preview.unit}.`,
      };
    }
    if ([401, 403, 409, 422].includes(status)) {
      return result(`${failure(status)} ${uncertain ? 'Check the stock history before trying again.' : 'I didn’t apply this change.'}`);
    }
    return result(`I can’t verify the save for ${item(preview)} (${before} to ${after} ${preview.unit}). Retry the same save to check it without applying it twice.`, { ...state, uncertain: true });
  }
  if (preview) {
    const { status, data } = await post('cancel', { adjustmentId: preview.adjustmentId });
    if (status !== 409 && !(status === 200 && data?.cancelled === true && data.adjustmentId === preview.adjustmentId)) {
      return result('I closed that preview here but couldn’t verify cancellation. I didn’t send a stock update.');
    }
  }
  if (!hint && no.test(text)) {
    if (!preview && !context && /^no[.!]*$/i.test(text)) return null;
    return result('Okay, I won’t change anything.');
  }
  if (!hint && /^(?:help|what can you do(?: for me)?|how can you help(?: me)?)[!?.]*$/i.test(text)) {
    return result(enabled
      ? `At ${branchLabel}, I can check orders, explain sales, update stock, add products and change prices or availability. Try “Create a product” or “Show the latest order”. For a few changes, separate them with “then”. I’ll ask before each save.`
      : 'I can help you understand sales and product performance. What would you like to know?');
  }
  if (!hint && /^(?:hi|hey|hello|kumusta|good (?:morning|afternoon|evening))[!.?]*$/i.test(text)) {
    return result(`Hi! What would you like to check at ${branchLabel}?`);
  }
  if (!hint && /^(?:thanks|thank you|salamat)(?: po)?[!.]*$/i.test(text)) return result('You’re welcome!');
  const command = text.replace(/^(?:(?:can|could|would) you )?(?:please )?/i, '');
  if (!hint && (/^(?:delete|rename|publish|refund|cancel|create)\s/i.test(command) ||
      /^(?:change|set|update|mark|make)\b.*\b(?:price|name|menu|order|sold out|unavailable|available)\b/i.test(command) ||
      /^(?:add|remove) (?:a |an )?(?:new )?(?:product|item|menu item|order|branch)\b/i.test(command) ||
      /^(?:add|remove)\b.*\b(?:to|from) (?:the )?menu\b/i.test(command))) {
    return result(enabled ? 'I can’t make that change as written. Try one stock or menu change at a time, or say “help”.'
      : 'I can explain how to do that, but I can’t make changes here.');
  }
  const turn = stockConversation({ text, inventory: enabled ? inventory : {}, context, branchLabel, hint });
  if (!turn) {
    if (hint) return result('Which menu item and size did you mean? Please include the stock action too.');
    if (preview) return result('I’ve set that change aside. What would you like to do instead?');
    return null;
  }
  if (!enabled) return result('I can help with sales and product analysis here. Use Inventory to check or change stock.');
  if (!inventoryLoaded) return result('I don’t have the inventory list yet. Try again once Inventory has loaded.');
  if (!turn.request) return result(turn.text, { context: turn.context, choices: turn.choices });
  const { status, data: p } = await post('preview', turn.request);
  if (status !== 200 || !matchesPreview(p, turn.request)) return result(failure(status));
  const current = `${item(p)} at ${branchLabel} has ${p.before} ${p.unit} in stock.`;
  if (p.operation === 'lookup') return result(current, { context: turn.context });
  const action = p.operation === 'set' ? 'Set the total' : `${p.operation === 'add' ? 'Add' : 'Remove'} ${turn.request.amount} ${p.unit}`;
  return result(`${current} ${action}? The new total would be ${p.after} ${p.unit}.`, { context: turn.context, preview: p });
}
