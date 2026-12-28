import { orderPayment, paymentReview } from './orderPayment.js';

const orderNumber = log => String(log.orderNumber || log.orderNum || '').toUpperCase();
// Current orders use the first eight hex characters of a UUID, sometimes all letters.
const currentId = /^[a-f0-9]{8}$/i;
const legacyId = /^(?=[a-z0-9-]*\d)[a-z0-9-]{1,40}$/i;
const mutation = /\b(?:mark|delete|change|remove|refund|cancel|void|trash|pay|collect|charge|archive|fulfill|serve|edit|update|place|create|submit|add|deliver|complete|approve|confirm|bayaran|kanselahin)\b/i;
const followUp = /^(?:(?:is|was) (?:it|that) paid|(?:what’s|what's|what is) in it|(?:show (?:me )?(?:the )?)?(?:items|details|payment|status|total)|paid|bayad na ba)[?.!]*$/i;
const reply = (text, state = {}) => ({ text, state });

// Use only the current authorized Orders feed. Never attach a log or a customer's
// details to the conversation state; repeat lookups recheck the current record.
export function assistantOrders({ text, state = {}, logs, logsLoaded, enabled, branchLabel, brief, intent }) {
  const prior = state.domain === 'orders' && state.branchLabel === branchLabel ? state : null;
  const asking = prior?.asking;
  const again = prior?.number && (intent ? intent.target === 'previous' : followUp.test(text));
  const tokens = text.match(/[a-z0-9-]+/ig) || [];
  const recent = intent ? intent.target === 'latest' : /\b(last|latest|most recent|pinakabago(?:ng)?)\b/i.test(text);
  const direct = /\b(order|receipt|refund|payment|paid|unpaid|bayad)\b|#/i.test(text) ||
    tokens.some(token => currentId.test(token)) || (prior && (legacyId.test(text) || (mutation.test(text) && /\b(it|that|this)\b/i.test(text))));
  if (!intent && !again && !asking && !direct && !(/\borders\b/i.test(text) && (mutation.test(text) || recent))) return null;
  const numbers = intent ? (intent.target === 'number' ? [intent.number] : []) : tokens.filter(n => currentId.test(n) || legacyId.test(n));
  if (!intent && !numbers.length && !asking && !again && !recent && !mutation.test(text) && /\b(order value|order volume|average order|order count|order trends)\b/i.test(text)) return null;
  if (!enabled) return reply('Please check individual orders on the Orders page.');
  if (mutation.test(text)) return reply('I can look up an order, but I can’t edit it, take payment or issue a refund. No order was changed.');
  if (/\b(?:branch|location|store|outlet)\b/i.test(text)) return reply(`I can only check ${branchLabel}. Switch branches to look elsewhere.`);
  if (!logsLoaded) return reply('I can’t read the orders yet. Check that Orders has loaded for this branch.');
  if (!logs?.length) return reply(`I don’t see any orders at ${branchLabel} yet.`);
  const scope = { domain: 'orders', branchLabel };
  if (numbers.length > 1 || (numbers.length && recent)) return reply('Please give one order number at a time.', { ...scope, asking: true });
  let number = numbers[0]?.toUpperCase() || (again && prior.number);
  if (recent) {
    const times = logs.map(log => Number(log.timestamp || log.createdAt));
    const latest = times.reduce((a, b) => Math.max(a, b), 0);
    if (!Number.isFinite(latest) || !latest || times.filter(t => t === latest).length !== 1) {
      return reply('I can’t identify the latest order. What’s its order number?', { ...scope, asking: true });
    }
    number = orderNumber(logs[times.indexOf(latest)]);
  }
  if (!number) return reply(`Which order at ${branchLabel}? Send its number or say “Latest order”.`, { ...scope, asking: true, choices: ['Latest order'] });
  const matches = logs.filter(log => orderNumber(log) === number);
  if (matches.length !== 1) return reply(matches.length
    ? 'More than one order has that number. Check the time and items on the Orders page.'
    : `I couldn’t find that number at ${branchLabel}. Please check the full order number.`, { ...scope, asking: true });
  const [log] = matches;
  const payment = orderPayment(log);
  const total = paymentReview([log])[0].value;
  const value = total === null ? 'Total unavailable' : `₱${total.toFixed(2)}`;
  const lines = Object.values(log.items ?? {}).filter(it => typeof it?.name === 'string');
  const items = lines.slice(0, 6).map(it => `${Number.isInteger(it.quantity) ? it.quantity : '?'}× ${it.name}${it.size ? ` (${it.size})` : ''}`);
  if (lines.length > items.length) items.push(`+${lines.length - items.length} more`);
  const showItems = items.length && (!brief || /\b(items|details|in it)\b/i.test(text));
  return reply(`Order #${number} at ${branchLabel} · ${value}. ${payment.label}. ${payment.guidance}${showItems ? `\n${items.join(', ')}` : ''}`, { ...scope, number });
}
