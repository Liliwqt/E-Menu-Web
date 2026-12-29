// A single local menu operation. Never infer a product from part of its name,
// a stock size, or the latest price/availability copied into the browser.
const key = text => text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const same = (left, right) => key(left) === key(right);
const unique = values => [...new Set(values)];
const named = value => typeof value === 'string' && value.length > 0 && value.length <= 120 &&
  value === value.trim() && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value);
const catalogKey = value => named(value) && !/[.#$[\]/]/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
export const catalogItemKey = value => catalogKey(value) && !value.startsWith('_');
export const catalogPrice = value => typeof value === 'number' && value >= 0 && value <= 1_000_000 && Number(value.toFixed(2)) === value;
const analysis = /\b(?:sales?|revenue|profit|forecast|suggest|recommend|if|should|would|orders?|customers?|how (?:do|can|to|many)|compare|average|total|yesterday|today|week|month|stock|inventory|left|remaining|ilang?|pila pa|benta|halin|kung|dapat)\b/i;
const unsafe = /\b(?:and|or|then|both|each|lahat|at saka|din|ug usab|also|next|branch(?:es)?|location|outlet|store|no|never|not|don['’]?t|stop|cancel|confirm|yes|hindi|huwag|wag|ayaw|dili)\b|[;&+]|,(?!\d)/i;
const otherCommand = /^(?:(?:we|i) (?:just )?)?(?:add|set|make|put|remove|restock|received|got|deduct|subtract|increase|update|change|check|show|what|why|how|who|where|when|is|are|can|did|do|please|thank you|thanks|hi|hello|help|dagdag(?:an)?|bawas(?:an|i)?|dugang(?:i)?|niabot|salamat)\b/i;
const correction = /^(?:(?:actually|i meant|i mean|instead|pala|diay)[, ]+)?(?:make that[, ]+)?/i;

function amount(text) {
  const match = /^(?:₱|PHP)?\s*((?:\d{1,7}|\d{1,3}(?:,\d{3}){1,2})(?:\.\d{1,2})?)(?: pesos?)?$/i.exec(text);
  const value = match ? Number(match[1].replaceAll(',', '')) : null;
  return catalogPrice(value) ? value : null;
}

function menuItems(inventory) {
  // A product may appear once per size. Its identity is the category and item ID.
  const items = new Map();
  for (const row of Object.values(inventory ?? {})) {
    if (!row) continue;
    const { _category: categoryId, _itemId: itemId, productName } = row;
    if (catalogKey(categoryId) && catalogItemKey(itemId) && named(productName)) {
      items.set(JSON.stringify([categoryId, itemId]), { categoryId, itemId, productName });
    }
  }
  return [...items.values()];
}

// A complete, priced menu instruction is unambiguous even without the word
// “item”. Only accept simple labels and an explicit currency, never a count.
function pricedCreation(text) {
  const money = / (?:at|for) ((?:₱|PHP)\s*[\d,.]+|[\d,.]+ pesos?)$/i.exec(text);
  if (!money || amount(money[1]) == null) return null;
  const subject = text.slice(0, money.index);
  const add = /^(?:add|create) (?:(?:a |an )?(?:menu item|item|product) )?(.+?) (?:in|under|to) ((?:(?:a |the )?new )?category )?(.+)$/i.exec(subject);
  const use = !add && /^use (.+?) as (?:the |a )?new category for (.+)$/i.exec(subject);
  if (!add && !use) return null;
  const productName = add ? add[1] : use[2];
  const categoryId = add ? add[3] : use[1];
  for (const label of [productName, categoryId]) {
    if (!/^[\p{L}][\p{L}\p{M}\d '’-]{0,119}$/u.test(label) ||
        /\b(?:in|to|under|category|new|for|at|instead|unless|except|called|named|it|menu|item|price|please|add|remove|set|create)\b/i.test(label)) return null;
  }
  return { operation: 'create', productName, categoryId, price: amount(money[1]), createCategory: !!use || /new/i.test(add[2] || '') };
}

export function directCreation({ text, branchLabel, inventory, categories }) {
  const words = text.trim().replace(/\s+/g, ' ').replace(/[.!]$/, '');
  if (unsafe.test(words) || analysis.test(words)) return null;
  const draft = pricedCreation(words);
  return draft && resolveDraft(draft, { branchLabel, inventory, categories });
}

function createDraft(text) {
  const priced = pricedCreation(text);
  if (priced) return priced;
  // Otherwise require an explicit menu/product cue. "Add 5 more" belongs to stock.
  const explicit = /^(?:create|add|make|gumawa ng|magdagdag ng|himo og|pagdugang og) (?:(?:a|an|the) )?(?:(?:new|bagong|bag-ong) )?(?:product|item|menu item|produkto)\b/i;
  const menu = / (?:to (?:the |our |my )?menu|sa menu)\b/i;
  const add = /^(?:add|idagdag ang|i-add ang|dugangi ang|pagdugang og) /i;
  if (!explicit.test(text) && !(add.test(text) && menu.test(text))) return null;
  let rest = text.replace(explicit, '').replace(add, '').replace(menu, '').trim().replace(/^(?:called|named|na) /i, '');
  const draft = { operation: 'create' };
  // The two optional qualifiers can occur in either order.
  const price = /(?:^| )(?:for|at|priced at|sa halagang|price) ((?:₱|PHP)?\s*\d[\d.,]*(?: pesos?)?)(?= |$)/i.exec(rest);
  if (price) {
    draft.price = amount(price[1]);
    rest = rest.replace(price[0], '').trim();
  }
  const category = /(?:^| )(?:under|in|sa) (?:(?:the |a )?(new )?category )?(.+)$/i.exec(rest);
  if (category) {
    if (category[1]) draft.createCategory = true;
    draft.categoryId = category[2];
    rest = rest.replace(category[0], '').trim();
  }
  draft.productName = rest;
  return draft;
}

function command(text) {
  const create = createDraft(text);
  if (create) return create;
  let match = /^(?:how much is|what['’]s (?:the )?price of|what is (?:the )?price of|check (?:the )?price of|magkano(?: po)? (?:ang|yung)(?: presyo ng)?|pila (?:ang )?presyo (?:sa|ng)) (.+)$/i.exec(text)
    ?? /^is (.+) (?:available|unavailable|sold out)$/i.exec(text)
    ?? /^how much does (.+) cost$/i.exec(text);
  if (match) return { operation: 'lookup', productName: match[1] };

  match = /^(?:make|mark|set) (.+?) (?:as )?(available|unavailable|sold out)$/i.exec(text);
  const local = /^(?:gawing|gawin(?: mong)?|himua(?: nga)?) (available|unavailable|sold out) (?:ang )?(.+)$/i.exec(text);
  if (match || local) return { operation: 'availability', productName: match?.[1] ?? local[2], available: /^available$/i.test(match?.[2] ?? local[1]) };

  match = /^(?:gawing|gawin(?: mong)?|himua(?: nga)?) (.+?) (?:ang )?presyo (?:ng|sa) (.+)$/i.exec(text);
  if (match) return { operation: 'price', productName: match[2], price: amount(match[1]) };
  const verb = /^(?:change|set|update|adjust|baguhin|palitan|usba) /i;
  if (!verb.test(text) || !/\b(?:price|presyo)\b/i.test(text)) return null;
  const body = text.replace(verb, '').replace(/^(?:the|ang) /i, '');
  const tail = / (?:to|at|sa|ng|og|ug) ((?:₱|PHP)?\s*[-+\d.].*)$/i.exec(body);
  const subject = tail ? body.slice(0, tail.index) : body;
  const product = /^(?:base )?(?:price|presyo)(?: (?:of|for|ng|sa) (.+))?$/i.exec(subject)
    ?? /^(.+?)(?:['’]s)? (?:base )?price$/i.exec(subject);
  return product && { operation: 'price', productName: product[1], price: amount(tail?.[1]) };
}

// Rebuild a draft from specific fields, never forwarding IDs or balances from
// an old preview as a new create request. A saved receipt is not a draft.
function answer(text, context, preview) {
  const pending = context?.pending;
  if (preview?.operation === 'price' || preview?.operation === 'create') text = text.replace(/^make it (?=₱|PHP|\d)/i, '');
  if ((!pending && !preview) || otherCommand.test(text) || unsafe.test(text)) return null;
  if (pending?.asking === 'category') return { ...pending, categoryId: text.replace(/^(?:in|under|sa) /i, '') };
  if (pending?.asking === 'product') return { ...pending, productName: text.replace(/^(?:called|named) /i, '') };
  if (pending?.asking === 'price') return { ...pending, price: amount(text) };
  if (preview.operation === 'create') {
    const draft = { operation: 'create', createCategory: preview.createCategory, productName: preview.productName, categoryId: preview.categoryId, price: preview.after.price };
    if (/^(?:in|under|sa) /i.test(text)) return { ...draft, categoryId: text.replace(/^\S+ /, '') };
    if (/^(?:named|called) /i.test(text)) return { ...draft, productName: text.replace(/^\S+ /, '') };
    if (amount(text) != null) return { ...draft, price: amount(text) };
  }
  if (preview.operation === 'price' && amount(text) != null) return { operation: 'price', productName: 'it', price: amount(text) };
  if (preview.operation === 'availability' && /^(?:available|unavailable|sold out)$/i.test(text)) {
    return { operation: 'availability', productName: 'it', available: /^available$/i.test(text) };
  }
  return null;
}

export function catalogConversation({ text, branchLabel, inventory, categories = [], context, preview }) {
  if (typeof text !== 'string' || !text.trim()) return null;
  if (context?.branchLabel !== branchLabel) { context = null; preview = null; }
  const words = text.trim().replace(/\s+/g, ' ').replace(/[?!.]+$/, '')
    .replace(/^(?:(?:can|could|would) you )?(?:please |paki[- ]|palihug )?/i, '')
    .replace(/ (?:please|po|palihug)$/i, '').replace(correction, '');
  if (!words || analysis.test(words)) return null;
  const draft = command(words) || answer(words, context, preview);
  if (!draft) return null;
  if (unsafe.test(words)) return { text: `Please ask for one menu change at a time in ${branchLabel}.` };
  return resolveDraft(draft, { branchLabel, inventory, categories, context });
}

function operatorPrice(users, product, category) {
  // Don't count the 1 in “Combo 1” as a price. Check the latest numeric
  // reply even if malformed, rather than falling back to a rejected price.
  const labels = [product, category].filter(name => name && /\d/.test(name))
    .map(name => key(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const numbered = labels.length && new RegExp(`(?<![\\p{L}\\p{N}])(?:${labels.join('|')})(?![\\p{L}\\p{N}])`, 'gu');
  const latest = users.map(text => numbered ? key(text).replace(numbered, ' ') : text).findLast(text => /\d/.test(text));
  if (!latest || /[+\-−–]\s*(?:₱|PHP)?\s*\d|\d\s*%/i.test(latest)) return null;
  const values = latest.match(/[.,]?\d+(?:[.,]\d+)*/g);
  return values?.length === 1 ? amount(values[0]) : null;
}

// A suggestion can supply a category only when the user accepted it. Prices
// and product names must come from the operator, never a generated example.
export function catalogProposal(hint, { branchLabel, inventory, categories }, turns) {
  const { operation, product, category, price, available, createCategory } = hint;
  if (!named(product)) return null;
  const mentions = (text, label) => (` ${key(text).replace(/[^\p{L}\p{N}]+/gu, ' ')} `)
    .includes(` ${key(label).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `);
  // A new named request must not inherit unrelated prices or categories.
  const start = turns.findLastIndex(t => t.role === 'user' && mentions(t.text, product) &&
    /\b(?:add|create|make|set|change|update|gawing|gumawa|baguhin|usba|himua)\b/i.test(t.text));
  const recent = turns.slice(Math.max(0, start));
  const users = recent.filter(t => t.role === 'user').map(t => t.text);
  if (!['create', 'price', 'lookup', 'availability'].includes(operation) ||
      !users.some(text => mentions(text, product)) ||
      (category !== null && !catalogKey(category)) || typeof createCategory !== 'boolean' ||
      (createCategory && operation !== 'create') || (operation === 'create' && !category) ||
      (operation === 'availability' ? typeof available !== 'boolean' : available !== null)) return null;
  if (category && !users.some(text => mentions(text, category))) {
    const accepted = recent.some((t, i) => t.role === 'assistant' && mentions(t.text, category) &&
      recent[i+1]?.role === 'user' && /^(?:yes|okay|ok|sure|sige|oo|opo|go ahead)(?:,? (?:please|po|go ahead))?[.!]*$/i.test(recent[i+1].text.trim()));
    if (!accepted && (createCategory || operation === 'create' ||
        menuItems(inventory).filter(row => same(row.productName, product)).length !== 1)) return null;
  }
  if (operation === 'create' || operation === 'price') {
    if (!catalogPrice(price) || operatorPrice(users, product, category) !== price) return null;
  } else if (price !== null) return null;
  return resolveDraft({ operation, productName: product, categoryId: category, price, available, createCategory },
    { branchLabel, inventory, categories, structured: true });
}

function resolveDraft(draft, { branchLabel, inventory, categories, context, structured }) {
  const { operation, available, price } = draft;
  const ask = (asking, text, choices) => ({ text, choices: choices?.slice(0, 8), context: { branchLabel,
    categoryId: draft.categoryId, itemId: draft.itemId, productName: draft.productName, pending: { ...draft, asking } } });
  let target;
  if (operation === 'create') {
    const options = unique((categories ?? []).filter(catalogKey));
    if (!named(draft.productName) || !structured && /\b(?:at|for|in|under|to|from|available|unavailable|price)\b|[₱$]/i.test(draft.productName)) {
      return ask('product', 'What should I call the new product? Please give just its name.');
    }
    const matches = options.filter(name => draft.categoryId && same(name, draft.categoryId));
    // Category data sent to the model may be incomplete. A named category
    // already present in the live menu needs no creation. In an empty menu
    // the same preview must explicitly include creation of the chosen category.
    if (!matches.length && (draft.createCategory || !options.length)) {
      if (!catalogKey(draft.categoryId)) return ask('category', `What category should I create for ${draft.productName}?`);
      draft.createCategory = true;
    } else {
      if (matches.length !== 1) return ask('category', `Which existing category should ${draft.productName} go in?`, options);
      draft.categoryId = matches[0];
      draft.createCategory = false;
    }
    if (menuItems(inventory).some(row => row.categoryId === draft.categoryId && same(row.productName, draft.productName))) {
      return { text: `${draft.productName} already exists in ${draft.categoryId}. What would you like to change?` };
    }
    target = { categoryId: draft.categoryId, productName: draft.productName };
  } else {
    const products = menuItems(inventory);
    const pronoun = /^(?:it|its|that|this|ito|iyan|niya|siya|kini)$/i.test(draft.productName);
    if (!structured && pronoun) Object.assign(draft, { productName: context?.productName, categoryId: context?.categoryId, itemId: context?.itemId });
    const matches = products.filter(row => draft.productName && same(row.productName, draft.productName));
    if (draft.itemId && !matches.some(row => row.itemId === draft.itemId && row.categoryId === draft.categoryId)) {
      return { text: 'That menu item changed. Please ask again using the current product name.' };
    }
    if (!matches.length) {
      if (!products.length) return { text: 'I can’t find any products in this branch’s menu.' };
      return ask('product', 'Which menu product do you mean?', unique(products.map(row => row.productName)));
    }
    const selected = draft.categoryId ? matches.filter(row => same(row.categoryId, draft.categoryId)) : matches;
    if (selected.length !== 1) {
      const options = unique(matches.map(row => row.categoryId));
      if (options.length < matches.length) return { text: 'Those products share a name and category. Please choose the item directly in Menu.' };
      return ask('category', `Which category is ${draft.productName} in?`, options);
    }
    target = selected[0];
    Object.assign(draft, target);
  }
  const request = { ...target, operation };
  if (draft.createCategory) request.createCategory = true;
  if (operation === 'create' || operation === 'price') {
    if (!catalogPrice(price)) return ask('price', `What base price should I use for ${target.productName}? Enter ₱0 to ₱1,000,000 with up to two decimal places.`);
    request.price = price;
  }
  if (operation === 'availability') request.available = available;
  return { request, context: { ...target, branchLabel } };
}
