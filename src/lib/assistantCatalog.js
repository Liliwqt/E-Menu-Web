import { catalogConversation, catalogItemKey, catalogPrice } from './catalogConversation.js';

const yes = /^(?:yes(?:,? please)?|confirm|confirm menu change|confirm catalog change|go ahead|oo(?: po)?|opo|sige)[.!]*$/i;
const no = /^(?:no(?:,? thanks)?|cancel|stop|never ?mind|hindi|wag|huwag|ayaw|dili)[.!]*$/i;
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const result = (text, state = {}) => ({ text, state });
const money = n => `₱${n.toFixed(2)}`;
const availability = value => value ? 'available' : 'unavailable';
const snapshot = value => value && catalogPrice(value.price) && typeof value.available === 'boolean';
const same = (a, b) => b === null ? a === null : a?.price === b.price && a?.available === b.available;
const item = p => `${p.productName} (${p.categoryId})`;

function matchesPreview(p, request) {
  if (!p || !snapshot(p.after) || !catalogItemKey(p.itemId) ||
      ['operation', 'createCategory', 'productName', 'categoryId'].some(key => p[key] !== request[key])) return false;
  if (request.operation !== 'create' && (p.itemId !== request.itemId || !snapshot(p.before))) return false;
  if (request.operation === 'lookup') return p.adjustmentId === null && p.expiresAt === null && same(p.before, p.after);
  if (typeof p.adjustmentId !== 'string' || !uuid.test(p.adjustmentId) || !Number.isSafeInteger(p.expiresAt) || p.expiresAt <= Date.now()) return false;
  if (request.operation === 'create') return p.before === null && p.after.price === request.price && !p.after.available;
  if (same(p.before, p.after)) return false;
  if (request.operation === 'price') return p.after.price === request.price && p.after.available === p.before.available;
  return request.operation === 'availability' && p.after.available === request.available && p.after.price === p.before.price;
}

function matchesReceipt(data, preview) {
  return typeof data?.duplicate === 'boolean' && same(data.before, preview.before) && same(data.after, preview.after) &&
    ['operation', 'createCategory', 'productName', 'categoryId', 'itemId', 'adjustmentId', 'expiresAt'].every(key => data[key] === preview[key]);
}

function failure(status, data) {
  if (status === 401 || status === 403) return 'I can’t access this menu. Check your sign-in and branch permissions.';
  if (status === 409 && data?.detail === 'Add stock before making this item available.') return 'Add stock before making this item available.';
  if (status === 409) return 'I couldn’t verify that change. Check the current menu and stock, then ask for a new preview.';
  if (status === 422) return 'Check the product name, category and price in Menu, then try again.';
  return 'I couldn’t verify that menu request. Please try again.';
}

function describe(p, branchLabel) {
  const product = `${item(p)} at ${branchLabel}`;
  if (p.operation === 'lookup') return `${product} has a base price of ${money(p.after.price)} and is marked ${availability(p.after.available)}.`;
  if (p.operation === 'create') return `Create ${p.createCategory ? `the category “${p.categoryId}” and add ` : ''}${product} for ${money(p.after.price)}? It will start with Medium at no extra charge, 0 units in stock and marked unavailable.`;
  if (p.operation === 'price') return `Change the base price of ${product} from ${money(p.before.price)} to ${money(p.after.price)}? Size price adjustments will stay the same.`;
  return `Make ${product} ${availability(p.after.available)}? It’s currently ${availability(p.before.available)}. The base price will stay ${money(p.after.price)}.`;
}

// Unknown saves must reconcile the original ID, even after preview expiry. A
// fresh preview (or a generic "yes") cannot stand in for that explicit retry.
async function save(state, branchLabel, post) {
  const { preview, context, uncertain } = state;
  if (!uncertain && preview.expiresAt <= Date.now()) return result('That menu preview expired. Ask again for a fresh preview.');
  const { status, data } = await post('confirm', { adjustmentId: preview.adjustmentId, confirmed: true });
  if (status === 200 && matchesReceipt(data, preview)) {
    const { price, available } = preview.after;
    const summary = `${preview.createCategory ? `new category “${preview.categoryId}” and ` : ''}${item(preview)}, base price ${money(price)}, marked ${availability(available)}.`;
    return { text: `${data.duplicate ? 'Already saved' : 'Saved'} at ${branchLabel}: ${summary}`, state: { context }, saved: true };
  }
  if ([401, 403, 409, 422].includes(status)) {
    return result(`${failure(status, data)} ${uncertain ? 'Check the menu history before trying again.' : 'I didn’t apply this change.'}`);
  }
  return result(`I can’t verify the save for ${item(preview)}. Retry the same save to check it without applying it twice.`, { ...state, uncertain: true });
}

export async function assistantCatalog({ text, state = {}, branchLabel, inventory, inventoryLoaded, categories, enabled, post, proposal, retry = false }) {
  const { preview, context, uncertain } = state;
  const waiting = preview || context?.pending;
  if (proposal && (waiting || uncertain)) return result('Please finish the current request first.', state);
  if (waiting && (!enabled || !context || context.branchLabel !== branchLabel)) {
    return result(`${failure(403)}${uncertain ? ' Check the original menu history before trying again.' : ''}`);
  }
  text = text.trim();
  if (uncertain) return retry ? save(state, branchLabel, post) : result('Please retry the original save before making another change.', state);
  if (!proposal && yes.test(text)) {
    if (preview) return save(state, branchLabel, post);
    return waiting ? result('There’s no menu change to confirm yet. Please finish the details first.', state) : null;
  }
  if (preview) {
    const { adjustmentId } = preview;
    const { status, data } = await post('cancel', { adjustmentId });
    if (status !== 409 && !(status === 200 && data?.adjustmentId === adjustmentId && data.cancelled === true)) {
      return result('I closed that preview here but couldn’t verify cancellation. I didn’t send a menu update.');
    }
  }
  if (!proposal && no.test(text)) return waiting ? result('Okay, I won’t change the menu.') : null;
  const turn = proposal ?? catalogConversation({ text, branchLabel, inventory: enabled ? inventory : {}, categories: enabled ? categories : [], context, preview });
  if (!turn) return preview ? result('I’ve set that menu change aside. What would you like to do instead?') : null;
  if (!enabled) return result(failure(403));
  if (!inventoryLoaded) return result('I don’t have the menu yet. Please try again once Inventory has loaded.');
  if (!turn.request) return result(turn.text, { context: turn.context, choices: turn.choices });
  const { status, data } = await post('preview', turn.request);
  if (status !== 200 || !matchesPreview(data, turn.request)) return result(failure(status, data));
  const next = { context: { ...turn.context, itemId: data.itemId } };
  if (data.operation !== 'lookup') next.preview = data;
  return result(describe(data, branchLabel), next);
}
