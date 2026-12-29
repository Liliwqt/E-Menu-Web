import { catalogConversation, catalogProposal, directCreation } from './catalogConversation.js';
import { stockConversation, stockProposal } from './stockConversation.js';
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

// A completed lookup/save can identify “it” for one new request. Resolve the
// user's current words against the live item, not a prior size, verb or count.
function followUp(state, text, categories, inventory, branchLabel) {
  if (!state?.context || state.context.branchLabel !== branchLabel || awaitingReply(state) || state.uncertain ||
      !/\b(?:it|its|this|that|more|left|remaining|ito|iyan|niya|siya|kini)\b/i.test(text)) return null;
  const identity = contextFor(state, 'catalog', inventory, branchLabel);
  if (!identity?.itemId || !categories?.includes(identity.categoryId)) return null;
  const input = { text, inventory, categories, branchLabel };
  const menu = catalogConversation({ ...input, context: identity });
  const stock = contextFor({ domain: 'catalog', context: identity }, 'stock', inventory, branchLabel);
  const turn = menu ?? stockConversation({ ...input, context: stock });
  const row = turn?.request;
  if (!row || row.itemId !== identity.itemId || row.categoryId !== identity.categoryId || row.productName !== identity.productName) return null;
  return { domain: menu ? 'catalog' : 'stock', turn };
}

// Only display labels go to chat. Recompute the resolved operation locally
// from the current branch when the interpretation comes back.
export function assistantReference(state, text, categories, inventory, branchLabel) {
  const row = followUp(state, text, categories, inventory, branchLabel)?.turn.request;
  return row ? { product: row.productName, category: row.categoryId } : null;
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
      if (state.asking) return assistantOrders({ ...options, text, state, brief: preferences.brief });
      const steps = text.split(/\s*(?:,\s*)?\b(?:and\s+)?then\b\s*/i);
      if (options.enabled && steps.length > 1 && /^(?:add|create|remove|set|change|make|restock|adjust|mark)\b/i.test(text) && !/\b(?:if|sales|profit|would|forecast|compare|why|should)\b/i.test(text)) {
        if (steps.length > 3 || steps.some(s => !s.trim() || /^(?:yes|confirm|retry|cancel|no|next|sige|go ahead)\b/i.test(s))) {
          return reply('Give me up to three menu or stock changes separated by “then”. Confirm each one after its preview.');
        }
        plan = { total: steps.length, rest: steps.slice(1) };
        text = steps[0];
      }
    }
  }
  if (!plan && !awaitingReply(state) && !locked) {
    if (!options.enabled || !options.inventoryLoaded) return null;
    const proposal = directCreation({ ...options, text });
    return proposal ? operation({ ...options, text, state: {}, proposal }, 'catalog') : null;
  }
  const turn = { ...options, text, state };
  // The module that issued a preview owns every reply to it, including retries.
  // An unfinished question also stays local, even if the answer isn't understood.
  const result = locked || state.context?.pending
    ? await operation(turn, state.domain)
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

// This entry point can request a lookup or a preview, never a save. In
// particular, “yes” to an AI clarification is not a confirmation token.
export async function assistantProposal(request, result, conversation = []) {
  const { state = {}, text, enabled, inventoryLoaded, preferences } = request;
  const { stockIntent, catalogIntent, orderIntent } = result;
  const count = [stockIntent, catalogIntent, orderIntent].filter(Boolean).length;
  if (!count) return null;
  if (awaitingReply(state) || state.uncertain) return reply('Please finish the current request first.', state);
  if (!enabled || count !== 1) return reply('I can’t verify that request. Nothing was changed.');
  const turns = [...conversation.slice(-10), { role: 'user', text }];
  if (orderIntent) {
    const { target, number, brief } = orderIntent;
    if (!['latest', 'number', 'previous'].includes(target) || (target === 'number' &&
        (typeof number !== 'string' || !turns.some(t => t.role === 'user' &&
          t.text.toUpperCase().match(/[A-Z0-9-]+/g)?.includes(number.toUpperCase()))))) {
      return reply('Which order number should I check?');
    }
    return assistantOrders({ ...request, intent: orderIntent, brief: preferences?.brief || brief });
  }
  if (!inventoryLoaded) return reply('The menu is still loading. Please try again in a moment.');
  const prior = followUp(state, text, request.categories, request.inventory, request.branchLabel);
  let proposal;
  if (prior) {
    const row = prior.turn.request;
    const hint = prior.domain === 'catalog' ? catalogIntent : stockIntent;
    if (hint && !hint.createCategory && hint.product === row.productName && hint.operation === row.operation &&
        (hint.category == null || hint.category === row.categoryId) && (hint.size == null || hint.size === row.size) &&
        (hint.unit == null || hint.unit === row.unit) && ['amount', 'price', 'available'].every(key => (hint[key] ?? null) === (row[key] ?? null))) {
      proposal = prior.turn;
    }
  } else {
    proposal = catalogIntent ? catalogProposal(catalogIntent, request, turns) : stockProposal(stockIntent, request, turns);
  }
  if (!proposal) return reply(catalogIntent
    ? 'I couldn’t verify the menu details. Please include the exact name, category and any price in one message.'
    : 'I couldn’t verify the stock details. Please include the item, size and exact quantity in one message.');
  return operation({ ...request, proposal, state: {}, retry: false }, catalogIntent ? 'catalog' : 'stock');
}
