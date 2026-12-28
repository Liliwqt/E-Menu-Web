import { assistantCatalog } from './assistantCatalog.js';
import { assistantOrders } from './assistantOrders.js';
import { assistantStock } from './assistantStock.js';

const stop = /^(?:no(?:,? thanks)?|cancel|stop|never ?mind|hindi|wag|huwag|ayaw|dili)[.!]*$/i;
const next = /^(?:next(?: step)?|continue|go on)[.!]*$/i;
const reply = (text, state = {}) => ({ text, state });

export const awaitingReply = state => !!(state.preview || state.context?.pending || state.asking || state.next);

function preferencesFor(text, preferences) {
  const name = text.match(/^(?:please )?call me\s+([\p{L}][\p{L}\p{M} ’'-]{0,29})[.!]?$/iu)?.[1]?.trim();
  if (name) return { text: `Okay, ${name}. I’ll use that name in this chat.`, preferences: { ...preferences, name } };
  if (/^(?:please )?call me\b/i.test(text)) return { text: 'What name should I use? Try “Call me Sam” (up to 30 letters).' };
  if (/^(?:keep it (?:short|brief)|short (?:answers|replies)|be brief)[.!]*$/i.test(text)) {
    return { text: 'I’ll keep order summaries short. Ask for “items” for the full list.', preferences: { ...preferences, brief: true } };
  }
  if (/^(?:reset (?:my )?preferences|forget my name|detailed (?:answers|replies))[.!]*$/i.test(text)) {
    const revised = /^forget/i.test(text) ? { brief: preferences.brief } : /^detailed/i.test(text) ? { name: preferences.name } : {};
    return { text: 'Done. This only affects our chat, not your account.', preferences: revised };
  }
  if (/^(?:hi|hey|hello|kumusta|good (?:morning|afternoon|evening))[!.?]*$/i.test(text) && preferences.name) {
    return { text: `Hi, ${preferences.name}! What can I help you with?` };
  }
  return null;
}

// Translate only an exact, current product identity across topics. Never copy an
// amount, pending verb, or a server preview into a different operation.
function contextFor(state, domain, inventory, branchLabel) {
  const ctx = state.context;
  if (state.domain === domain) return ctx;
  if (!ctx || ctx.pending || ctx.branchLabel !== branchLabel) return undefined;
  if (domain === 'stock' && ctx.itemId) return { branchLabel, product: JSON.stringify([ctx.categoryId, ctx.itemId, ctx.productName]) };
  if (domain === 'catalog' && ctx.product) {
    const row = Object.values(inventory ?? {}).find(r => r && JSON.stringify([r._category, r._itemId, r.productName]) === ctx.product);
    if (row) return { branchLabel, categoryId: row._category, itemId: row._itemId, productName: row.productName };
  }
}

async function operation(options, domain) {
  const { state, inventory, branchLabel, transports } = options;
  const handler = domain === 'catalog' ? assistantCatalog : assistantStock;
  const localState = state.domain === domain ? state : { context: contextFor(state, domain, inventory, branchLabel) };
  const result = await handler({ ...options, state: localState, post: transports[domain] });
  if (!result) return null;
  return { ...result, state: { domain, ...result.state } };
}

// A plan is just a short list of user-authored requests. Saving one step can
// offer the next request, never run it. A refusal/cancel discards the remainder.
export async function assistantConversation({ text, state = {}, preferences = {}, ...options }) {
  text = text.trim();
  if (!text || text.length > 2000) return reply('Please send a message between 1 and 2,000 characters.', state);
  if (options.hint && awaitingReply(state)) return reply('Please finish the current request first.', state);
  let plan = state.plan;
  const locked = state.preview || state.uncertain;
  if (!locked) {
    if (stop.test(text) && (awaitingReply(state) || plan)) return reply('Okay, I stopped. Earlier saves are unchanged.');
    const preference = preferencesFor(text, preferences);
    if (preference) return { ...preference, state };
    if (state.next) {
      if (!next.test(text)) return reply('Choose Next step to review it, or Cancel to stop here.', state);
      text = plan.rest[0];
      plan = { ...plan, rest: plan.rest.slice(1) };
      state = { domain: state.domain, context: state.context };
    } else {
      const order = assistantOrders({ ...options, text, state, brief: preferences.brief });
      if (order) return order;
      const steps = text.split(/\s*(?:,\s*)?\b(?:and\s+)?then\b\s*/i);
      if (steps.length > 1 && !/\b(?:if|sales|profit|would|forecast|compare|why|should)\b/i.test(text)) {
        if (steps.length > 3 || steps.some(s => !s.trim() || /^(?:yes|confirm|retry|cancel|no|next|sige|go ahead)\b/i.test(s))) {
          return reply('Give me up to three menu or stock changes separated by “then”. Confirm each one after its preview.');
        }
        plan = { total: steps.length, rest: steps.slice(1) };
        text = steps[0];
      }
    }
  }
  const turn = { ...options, text, state };
  // The module that issued a preview owns every reply to it, including retries.
  // An unfinished question also stays local, even if the answer isn't understood.
  const result = locked || state.context?.pending || options.hint
    ? await operation(turn, options.hint ? 'stock' : state.domain)
    : await operation(turn, 'catalog') ?? await operation(turn, 'stock');
  if (!result) {
    if (awaitingReply(state)) return reply('I didn’t catch that. Please answer the last question or choose Cancel.', state);
    return plan ? reply('I stopped the sequence. Try one menu or stock change at a time.') : null;
  }
  if (!plan) return result;
  const position = plan.total - plan.rest.length;
  const prefix = `Step ${position} of ${plan.total}. `;
  if (awaitingReply(result.state)) return reply(prefix + result.text, { ...result.state, plan });
  if (!result.saved) return reply(`${prefix}${result.text} I stopped the sequence.`);
  if (!plan.rest.length) return reply(`${prefix}${result.text} That’s the last step.`, result.state);
  return reply(`${prefix}${result.text}\nNext: “${plan.rest[0]}”. Ready to review it?`, { ...result.state, plan, next: true, choices: ['Next step'] });
}
