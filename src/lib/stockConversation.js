// Resolve one turn against the currently visible menu. No balances, paths from
// chat, or authority to confirm a change are carried by this conversation.
const MAX_COUNT = 1_000_000;
// A peso amount is never evidence of a stock count, even if the model says so.
const MONEY = /[₱$]|\bphp(?:\b|(?=\d))|\b(?:pesos?|piso|presyo|price)\b|\d(?:pesos?|piso|php)\b/i;
const ADD = /\b(add|added|increase|restock|replenish|received|delivered|arrived|plus|dagdag|dagdagan|idagdag|nadagdag|dumating|natanggap|nakatanggap|dugang|dugangi|idugang|niabot|miabot|nadawat)\b/;
const REMOVE = /\b(remove|subtract|deduct|reduce|decrease|minus|used|discarded|bawas|bawasi|bawasan|ibawas|binawas|kaltas|kuhaan|kuhai|buhini|ibuhin|buhinan|kuha|kuhaa|nagamit)\b/;
const SET = /\b(set|reset|gawin|gawing|itakda|himuon|himua|himoang|ihimo|make it|set total|counted)\b/;
const CHANGE = /\b(adjust|update|change|correct|palitan|baguhin|usba|ilisdi)\b/;
const LOOKUP = /\b(how many|how much|do we have|is there|check|show|left|remaining|available|on hand|what about|how about|ilan|ilang|natira(?:ng)?|natitira(?:ng)?|meron pa|mayroon pa|may pa|pila|naa pa|nahabilin|nabilin|nahibilin|kumusta|paano naman)\b/;
const STOCK = /\b(stock|inventory|supply|balance|quantity|count)\b/;
const CORRECTION = /\b(actually|instead|i meant|i mean|make that|rather|pala|diay)\b/;
const ANALYSIS = /\b(if|would|should|could i|might|suppose|imagine|hypothetically|plan|planning|forecast|predict|estimate|recommend|suggest|compare|analyze|analysis|report|sales|sold|profit|revenue|price|cost|orders?|sell|selling|popular|trend|history|last|yesterday|tomorrow|week|month|why|when|how (?:do|can|to)|low stock|out of stock|running low|kung|kapag|sakali|dapat|paano mag|pila kaha|halin|benta|baligya|kita|presyo)\b/;
const NEGATED = /\b(no|not|never|don t|dont|cancel|stop|confirm|yes|hindi|huwag|wag|ayaw|dili|wala pa)\b/;
const FILLER = /\b(a|an|the|of|from|for|to|in|at|by|on|my|our|your|we|us|i|me|it|its|is|are|be|this|that|there|now|just|more|total|new|current|please|can|could|you|have|has|do|did|what|s|with|size|item|product|po|pa|ba|bay|ng|nang|mga|ang|sa|na|ngayon|lang|lamang|yung|ito|nito|natin|namin|naman|tayong|tayo|may|paki|pak i|nga|ka|og|ug|ra|ato|atong|nato|namo|ta|ni|ani|karun|karon|palihug|i)\b/g;

const COUNTS = new Map([
  'zero', 'one isa isang usa', 'two dalawa dalawang duha', 'three tatlo tatlong tulo',
  'four apat upat', 'five lima limang', 'six anim unom', 'seven pito pitong', 'eight walo walong',
  'nine siyam', 'ten sampu sampung napulo', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen',
  'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty dalawampu',
].flatMap((words, count) => words.split(' ').map(word => [word, count])));
const UNITS = new Map([
  'unit', 'piece pc pcs piraso pirasong kabuok buok', 'cup tasa baso', 'bag', 'box', 'pack', 'packet',
  'bottle bote', 'can', 'serving', 'scoop', 'tray', 'case', 'dozen', 'kg kilo kilogram', 'g gram',
  'l liter litre litro', 'ml milliliter millilitre', 'oz ounce', 'lb pound', 'sack', 'carton', 'jar',
].flatMap(group => group.split(' ').map(word => [word, group.split(' ')[0]])));

function normalize(value) {
  return value.normalize('NFKC').toLowerCase().replace(/what['’]s/g, 'what is')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    .replace(/\b(box|dish|sandwich|batch|branch)es\b/g, '$1').replace(/\b([a-z]{3,})ies\b/g, '$1y')
    .replace(/\b(?!(?:sales|yes|its|has|kaltas|binawas|i?bawas)\b)([a-z]{2,}[^sui ])s\b/g, '$1');
}

const contains = (text, term) => term && ` ${text} `.includes(` ${term} `);
const without = (text, term) => ` ${text} `.replace(` ${term} `, ' ').trim();
const unique = values => [...new Set(values.filter(Boolean))];
const unitKey = name => UNITS.get(name) ?? name;
const clarify = text => ({ text, context: null });

// Match whole phrases, preferring "iced latte" to the contained "latte".
function extract(text, names) {
  const terms = unique(names).sort((a, b) => b.length - a.length);
  const value = terms.find(term => contains(text, term));
  const rest = value ? without(text, value) : text;
  return { value, rest, multiple: value && terms.some(term => contains(rest, term)) };
}

function catalog(inventory) {
  return Object.values(inventory ?? {}).flatMap(row => {
    if (!row) return [];
    const { _category: categoryId, _itemId: itemId, _sizeName: size, productName, unit } = row;
    if (![categoryId, itemId, size, productName, unit].every(v => typeof v === 'string' && v.trim())) return [];
    if ([categoryId, itemId, size].some(v => /[.#$[\]/\u0000-\u001f\u007f]/.test(v))) return [];
    return [{ categoryId, itemId, size, productName, unit }];
  });
}

const productKey = row => JSON.stringify([row.categoryId, row.itemId, row.productName]);

// A provider may recognize a verb we don't know. It cannot supply a missing
// name, size, count or unit, or select one of multiple matching menu rows.
function hintedOperation(hint, product, size, amount, unit) {
  if (!hint || !['add', 'set', 'remove', 'lookup', 'adjust'].includes(hint.operation)) return null;
  if (!product || typeof hint.product !== 'string' || normalize(hint.product) !== product) return null;
  if (hint.amount != null && hint.amount !== amount) return null;
  if (hint.size != null && (typeof hint.size !== 'string' || normalize(hint.size) !== size)) return null;
  if (hint.unit != null && (typeof hint.unit !== 'string' || unitKey(normalize(hint.unit)) !== unit)) return null;
  return hint.operation;
}

export function stockConversation({ text, inventory, context = null, branchLabel, hint = null }) {
  if (typeof text !== 'string' || !text.trim()) return null;
  if (context?.branchLabel !== branchLabel) context = null;
  const rows = catalog(inventory);
  const products = [...new Map(rows.map(row => [productKey(row), row])).values()];
  const nameCounts = new Map();
  for (const { productName } of products) {
    const name = normalize(productName);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const label = row => nameCounts.get(normalize(row.productName)) > 1
    ? `${row.productName} (${row.categoryId})` : row.productName;
  const selection = context?.askingProduct && products.filter(row => label(row) === text.trim());
  const chosen = selection?.length === 1 ? selection[0] : null;
  let words = normalize(chosen?.productName ?? text);
  if (!words || MONEY.test(text) || ANALYSIS.test(words) || NEGATED.test(words)) return null;

  const branch = normalize(branchLabel || '');
  if (branch && /\b(branch|at|in|sa)\b/.test(words) && contains(words, branch)) {
    words = without(words, branch).replace(/\bbranch\b/, '').trim();
  }
  const product = extract(words, products.map(row => normalize(row.productName)));
  const size = extract(product.rest, [...rows.map(row => normalize(row.size)), 'small', 'medium', 'large', 'extra large', 'regular']);
  const phrase = size.rest
    .replace(/^(?:we|i) (?:just )?got\b/, 'received')
    .replace(/\bput\b(.*)\binto stock\b/, 'add$1in stock');
  const lookup = LOOKUP.test(phrase);
  if (lookup && !product.value && !STOCK.test(phrase) && /\b(?:product|item)\b/.test(phrase)) return null;
  const correction = CORRECTION.test(phrase);
  const stock = STOCK.test(phrase);
  const changes = [ADD.test(phrase) && 'add', REMOVE.test(phrase) && 'remove', SET.test(phrase) && 'set'].filter(Boolean);
  const change = CHANGE.test(phrase);
  if (/\b(did we|did i|have we|can i|what happens|how much is|magkano)\b/.test(phrase)) return null;
  const local = changes.length || lookup || stock || change || (context && correction);
  if (!local && !hint && !product.value && !context) return null;
  if (/\b(branch|branche|outlet|location|store|transfer|lipat|balhin)\b/.test(phrase)) {
    return clarify(`I can only check or adjust stock in ${branchLabel || 'the selected branch'}. Switch branches first to work elsewhere.`);
  }
  if (product.multiple || size.multiple || changes.length > 1 || (changes.length && lookup) || /\b(and|or|then|both|each|lahat|at saka|o kaya)\b/.test(phrase)) {
    return local || context ? clarify('Please ask about one product, one size and one action at a time.') : null;
  }

  const tokens = phrase.split(' ');
  const counts = tokens.filter(word => /^\d+$/.test(word) || COUNTS.has(word));
  const number = counts.length === 1 ? COUNTS.get(counts[0]) ?? Number(counts[0]) : null;
  const badNumber = counts.length > 1 || number > MAX_COUNT || /[-−–+.₱$]\s*\d|\d\s*[,/:×-]\s*\d|[¼½¾%]|\b(?:half|negative|point|hundred|thousand|about \d|around \d)\b/i.test(text);
  if (badNumber && (local || hint || product.value || context)) return clarify('Please give one exact whole-number quantity from 0 to 1000000.');

  let rest = number == null ? phrase : without(phrase, counts[0]);
  for (const pattern of [ADD, REMOVE, SET, CHANGE, LOOKUP, CORRECTION, STOCK]) {
    rest = rest.replace(new RegExp(pattern.source, 'g'), ' ');
  }
  // "Can you ..." is not a count in cans.
  if (lookup) rest = rest.replace(/\b(kabuok|buok|tell me|any)\b/g, ' ');
  rest = rest.replace(/\bcan you\b/g, ' ').replace(/\s+/g, ' ').trim();
  const measure = extract(rest, [...UNITS.keys(), ...rows.map(row => normalize(row.unit))]);
  if (measure.multiple) return clarify('Please use a single stock unit. I can’t convert between units.');
  const unit = unitKey(measure.value);
  const leftover = measure.rest.replace(FILLER, '').trim().replace(/\s+/g, ' ');
  const inferred = !local && leftover && words.startsWith(`${leftover} `)
    ? hintedOperation(hint, product.value, size.value, number, unit) : null;
  const pending = context?.pending;
  const followUp = context && !leftover && (product.value || size.value || number != null || unit || correction);
  if (!local && !inferred && !followUp && !(product.value && number != null)) return null;

  const named = product.value || chosen;
  let matches = products.filter(row => chosen ? row === chosen : named ? normalize(row.productName) === product.value : productKey(row) === context?.product);
  const sameProduct = !named || matches.some(row => productKey(row) === context?.product);
  // Complete only an unfinished clarification. A new question or command
  // discards the old amount; only an explicit correction can reuse a verb.
  const answering = pending && !lookup && !stock && !change && !inferred && !leftover
    && (context.askingProduct || sameProduct) && (!changes.length || pending.operation === 'adjust');
  let operation = changes[0] || (lookup ? 'lookup' : inferred);
  if (!operation && change) operation = /\bto\b/.test(phrase) ? 'set' : 'adjust';
  if (!operation && correction && !stock && sameProduct) operation = pending?.operation || context?.lastOperation;
  if (!operation && answering) operation = pending.operation;
  if (!operation) operation = number != null ? 'adjust' : 'lookup';
  if (operation === 'lookup' && number != null) return clarify('Do you want to check stock or change it? Please say which.');
  if (changes.length && number != null && (operation === 'set' ? /\b(by|more)\b/.test(phrase) : contains(phrase, `to ${counts[0]}`))) {
    operation = 'adjust';
  }
  const amount = number ?? (answering ? pending.amount : null);
  const requestedUnit = unit ?? (answering ? pending.unit : null);
  const requestedSize = size.value || (answering || !named ? context?.size : null);

  // Don't let an unmatched modifier ("vanilla latte", "at Uptown") fall
  // through to a shorter product name or the last item in the conversation.
  if (leftover && !inferred) {
    if (!local) return null;
    matches = products.filter(row => contains(normalize(row.productName), leftover));
    if (!named && !stock && !changes.length && !change && !matches.length && !/\b(left|remaining|available|natira|natitira|nabilin)\b/.test(phrase)) return null;
    if (named || !matches.length) return clarify('I couldn’t match that request here. Please use the exact menu name, size and stock unit for this branch.');
  }
  return resolveStock({ rows, products, matches, label, branchLabel, operation, amount, requestedSize, requestedUnit, partial: leftover && !named });
}

// The model interprets the sentence, not the inventory keys. Re-read exact
// names, counts and units from user turns; don't use the assistant's examples.
export function stockProposal(hint, { inventory, branchLabel }, turns) {
  const { product, operation, size, unit, amount } = hint;
  if (!['lookup', 'add', 'remove', 'set', 'adjust'].includes(operation) ||
      typeof product !== 'string' || !product.trim() ||
      (size != null && typeof size !== 'string') || (unit != null && typeof unit !== 'string') ||
      (operation === 'lookup' ? amount != null : !Number.isInteger(amount) || amount < 0 || amount > MAX_COUNT)) return null;
  const rows = catalog(inventory);
  const products = [...new Map(rows.map(row => [productKey(row), row])).values()];
  const matches = products.filter(row => normalize(row.productName) === normalize(product));
  const names = products.map(row => normalize(row.productName));
  const sizes = [...rows.map(row => normalize(row.size)), 'small', 'medium', 'large', 'extra large', 'regular'];
  const units = [...UNITS.keys(), ...rows.map(row => normalize(row.unit))];
  let named, requestedSize, requestedUnit, count;
  // Start over at a new explicit request for a named item. Earlier sales
  // questions and abandoned adjustments must not supply (or veto) its count.
  const start = turns.findLastIndex(turn => {
    if (turn.role !== 'user') return false;
    const { value, rest } = extract(normalize(turn.text), names);
    return value && [ADD, REMOVE, SET, CHANGE].some(verb => verb.test(rest));
  });
  for (const { role, text } of turns.slice(Math.max(0, start))) {
    if (role !== 'user') continue;
    const item = extract(normalize(text), names);
    const variant = extract(item.rest, sizes);
    const measure = extract(variant.rest.replace(/\bcan you\b/g, ''), units);
    const words = measure.rest;
    if (item.multiple || variant.multiple || measure.multiple || /\b(branches?|outlet|transfer|location)\b/.test(words)) return null;
    named = item.value || named;
    requestedSize = variant.value || requestedSize;
    requestedUnit = unitKey(measure.value) || requestedUnit;
    if (operation === 'lookup') continue;
    if (MONEY.test(text) || /[-−–+.]\s*\d|\d\s*[,/:×-]\s*\d|[¼½¾%]|\b(half|negative|hundred|thousand)\b/i.test(text) ||
        /\b(not|never|don t|dont|cancel|stop|hindi|huwag|wag|ayaw|dili|if|should|kung)\b/.test(words)) return null;
    if ((ADD.test(words) && operation !== 'add') || (REMOVE.test(words) && operation !== 'remove') || (SET.test(words) && operation !== 'set')) return null;
    const counts = words.split(' ').filter(word => /^\d+$/.test(word) || COUNTS.has(word));
    if (counts.length > 1) return null;
    if (counts.length) count = COUNTS.get(counts[0]) ?? Number(counts[0]);
  }
  if (named !== normalize(product) || (operation !== 'lookup' && amount !== count) ||
      (size && requestedSize && normalize(size) !== requestedSize) ||
      (unit && requestedUnit && unitKey(normalize(unit)) !== requestedUnit)) return null;
  const label = row => `${row.productName} (${row.categoryId})`;
  const turn = resolveStock({ rows, products, matches, label, branchLabel, operation, amount, requestedSize, requestedUnit });
  if (turn.request && ((size && normalize(size) !== normalize(turn.request.size)) ||
      (unit && unitKey(normalize(unit)) !== unitKey(normalize(turn.request.unit))))) return null;
  return turn;
}

function resolveStock({ rows, products, matches, label, branchLabel, operation, amount, requestedSize, requestedUnit, partial }) {
  const draft = { operation, amount, unit: requestedUnit };
  const next = { branchLabel, size: requestedSize, pending: draft };
  if (matches.length !== 1 || partial) {
    const options = unique((matches.length ? matches : products).map(label));
    if (!options.length) return clarify('I don’t see any inventory items in this branch.');
    if (matches.length > 1 && options.length === 1) return clarify('Those menu items have the same name and category. Please select the item on the Inventory page.');
    return { text: 'Which product do you mean?', context: { ...next, askingProduct: true }, choices: options.slice(0, 8) };
  }
  next.product = productKey(matches[0]);
  const variants = rows.filter(row => productKey(row) === next.product);
  const candidates = requestedSize ? variants.filter(row => normalize(row.size) === requestedSize) : variants;
  if (candidates.length !== 1) {
    return { text: `Which size of ${matches[0].productName}?`, context: next, choices: unique(variants.map(row => row.size)) };
  }
  const row = candidates[0];
  next.size = normalize(row.size);
  if (operation === 'adjust') {
    return { text: `Do you want to add to ${row.productName}, set the total, or remove stock?`, context: next, choices: ['Add', 'Set total', 'Remove'] };
  }
  if (requestedUnit && unitKey(normalize(row.unit)) !== requestedUnit) {
    const message = `${row.productName} (${row.size}) is tracked in ${row.unit}. I can’t convert units.`;
    const retry = { ...next, pending: { operation, amount: null, unit: null } };
    if (operation === 'lookup') return { text: `${message} Check that count instead?`, context: retry, choices: ['Check stock'] };
    return { text: `${message} Please give the count in ${row.unit}.`, context: retry };
  }
  if (operation !== 'lookup' && (amount == null || (amount === 0 && operation !== 'set'))) {
    const action = operation === 'set' ? 'What should the new total be' : `How many ${row.unit} should I ${operation}`;
    return { text: `${action} for ${row.productName} (${row.size})?`, context: next };
  }
  return { request: { ...row, operation, amount }, context: { branchLabel, product: next.product, size: next.size, lastOperation: operation } };
}
