import test from 'node:test';
import assert from 'node:assert/strict';
import { stockConversation } from './stockConversation.js';

const row = (productName, _itemId, _sizeName, unit = 'cups', _category = 'Drinks') =>
  Object.freeze({ productName, _itemId, _sizeName, unit, _category, currentStock: 9, stock: 9 });
const inventory = Object.freeze({
  a: row('Latte', 'l', 'Small'), b: row('Latte', 'l', 'Large'),
  c: row('Coffee Beans', 'b', 'Regular', 'cups', 'Pantry'),
  d: row('Iced Latte', 'ic', 'Large'), e: row('Tea', 't', '12 oz', 'bags'),
});
const turn = (text, previous, overrides) => stockConversation({
  text, inventory, branchLabel: 'Downtown', context: previous?.context, ...overrides,
});
const coffee = { categoryId: 'Pantry', itemId: 'b', size: 'Regular', productName: 'Coffee Beans', unit: 'cups' };
const latte = { categoryId: 'Drinks', itemId: 'l', size: 'Large', productName: 'Latte', unit: 'cups' };
const hint = { operation: 'add', product: 'Latte', size: 'Large', amount: 5, unit: 'cups' };

test('receiving stock resolves one actual merged menu row, without a balance or confirmation', () => {
  const result = turn('We just received 20 more cups of coffee beans.');
  assert.deepEqual(result.request, { ...coffee, operation: 'add', amount: 20 });
  assert.equal(turn('yes', result), null);
  assert.equal(turn('confirm', result), null);
  assert.equal(turn('cancel', result), null);
});

test('conversational requests keep the same target without stealing sales questions', () => {
  for (const text of ['Can you tell me how many cups of coffee beans we have?',
    'Do we have any coffee beans left?', 'Could you please check my coffee beans?']) {
    assert.deepEqual(turn(text)?.request, { ...coffee, operation: 'lookup', amount: null }, text);
  }
  for (const text of ['We just got 20 cups of coffee beans', 'Please put 20 more cups of coffee beans into stock']) {
    assert.deepEqual(turn(text)?.request, { ...coffee, operation: 'add', amount: 20 }, text);
  }
  for (const text of ['How many products do we have?', 'What are my available products?', 'What got sold today?']) {
    assert.equal(turn(text), null, text);
  }
});

test('size choice, relative amount, immediate correction, absolute total and fresh lookup', () => {
  const question = turn('how many lattes are left?');
  assert.deepEqual(question.choices, ['Small', 'Large']);
  const large = turn('large', question);
  assert.deepEqual(large.request, { ...latte, operation: 'lookup', amount: null });
  const added = turn('add 5 more', large);
  assert.deepEqual(added.request, { ...latte, operation: 'add', amount: 5 });
  const corrected = turn('actually make that 10', added);
  assert.deepEqual(corrected.request, { ...latte, operation: 'add', amount: 10 });
  const total = turn('set it to 5', corrected);
  assert.deepEqual(total.request, { ...latte, operation: 'set', amount: 5 });
  assert.deepEqual(turn('what about small?', total).request, { ...latte, size: 'Small', operation: 'lookup', amount: null });
  assert.deepEqual(turn('small', added).request, { ...latte, size: 'Small', operation: 'lookup', amount: null });
});

test('an unfinished adjustment is not an instruction to reuse it on the next question', () => {
  const pending = turn('add 5 lattes');
  assert.deepEqual(turn('stock of coffee beans?', pending).request, { ...coffee, operation: 'lookup', amount: null });
  assert.deepEqual(turn('what about large?', pending).request, { ...latte, operation: 'lookup', amount: null });
  assert.deepEqual(turn('Coffee Beans', pending).request, { ...coffee, operation: 'lookup', amount: null });
  assert.equal(turn('add coffee beans', pending).request, undefined);
});

test('clarifications round trip as literal text, including add vs. total and zero', () => {
  const item = turn('adjust stock by 5');
  const size = turn(item.choices.find(name => name === 'Latte'), item);
  const action = turn(size.choices[1], size);
  assert.deepEqual(action.choices, ['Add', 'Set total', 'Remove']);
  for (const [index, operation] of ['add', 'set', 'remove'].entries()) {
    assert.deepEqual(turn(action.choices[index], action).request, { ...latte, operation, amount: 5 });
  }
  const missing = turn('remove large latte');
  assert.match(missing.text, /how many/i);
  assert.deepEqual(turn('3 cups', missing).request, { ...latte, operation: 'remove', amount: 3 });
  assert.deepEqual(turn('set large latte stock to zero').request, { ...latte, operation: 'set', amount: 0 });
  for (const text of ['increase large latte to 5', 'set large latte by 5', 'stock large latte 5', '5 large lattes']) {
    assert.deepEqual(turn(text).choices, action.choices, text);
  }
});

test('common Filipino, Cebuano and mixed phrases', () => {
  for (const [text, operation, amount] of [
    ['Ilan pa ang natitirang large latte?', 'lookup', null], ['Pila pa ka large latte?', 'lookup', null],
    ['May large latte pa ba?', 'lookup', null], ['Naa pa bay large latte?', 'lookup', null],
    ['Pila na lang ka buok ang large latte?', 'lookup', null], ['Bawasi ug duha ang large latte', 'remove', 2],
    ['Dagdagan ng limang tasa ang large latte', 'add', 5], ['Paki-add 5 sa large latte', 'add', 5],
    ['Dugangi og 5 ka large latte', 'add', 5], ['Niabot ang 5 ka large latte', 'add', 5],
    ['Ibawas ang dalawa sa large latte', 'remove', 2], ['Kuhaa ang 2 ka large latte', 'remove', 2],
    ['Gawing sampu ang stock ng large latte', 'set', 10], ['I-set ang large latte sa 10', 'set', 10],
  ]) assert.deepEqual(turn(text)?.request, { ...latte, operation, amount }, text);
});

test('unit mismatch discards the count rather than converting it', () => {
  const question = turn('add 50 grams of coffee beans');
  assert.match(question.text, /cups/);
  assert.equal(turn('cups', question).request, undefined);
  assert.deepEqual(turn('2 cups', question).request, { ...coffee, operation: 'add', amount: 2 });
  assert.equal(turn('remove 1 cup of large latte').request.amount, 1);
  assert.equal(turn('add 2 bags of 12 oz tea').request.amount, 2);
  const mismatch = turn('how many bags of coffee beans are left?');
  assert.deepEqual(turn(mismatch.choices[0], mismatch).request, { ...coffee, operation: 'lookup', amount: null });
});

test('longer names, missing variants, duplicate names and partial matches', () => {
  assert.equal(turn('add two iced lattes').request.itemId, 'ic');
  assert.deepEqual(turn('add 2 medium lattes').choices, ['Small', 'Large']);
  assert.equal(turn('add 2 vanilla lattes')?.request, undefined);
  const options = { inventory: { ...inventory, f: row('Latte', 'f', 'Large', 'cups', 'Specials') } };
  const which = turn('add 5 large lattes', null, options);
  assert.deepEqual(which.choices, ['Latte (Drinks)', 'Latte (Specials)']);
  assert.equal(turn(which.choices[1], which, options).request.itemId, 'f');
  const partial = turn('add 2 mochas', null, { inventory: [row('Iced Mocha', 'a', 'Large'), row('Hot Mocha', 'b', 'Large')] });
  assert.deepEqual(partial.choices, ['Iced Mocha', 'Hot Mocha']);
});

test('invalid, mixed, qualified, negative and branch-changing commands never resolve', () => {
  for (const text of [
    'add -5 large lattes', 'remove 0 large lattes', 'add 1.5 large lattes', 'add .5 large lattes',
    'add ½ cup of large latte', 'remove 2 or 3 large lattes', 'set large latte to 1000001',
    'add 5 small and large lattes', 'add 5 large latte, tea', 'add 5 large latte and set coffee beans to 3',
    'add 5 large lattes to all branches', 'add 5 large lattes in Uptown', 'add 5 large lattes at West branch',
    'do not add 5 large lattes', 'huwag dagdagan ng 5 ang large latte', 'add 5 cups bags large latte',
  ]) assert.equal(turn(text, null, { hint })?.request, undefined, text);
  assert.equal(turn('add 5 large lattes at Downtown branch').request.itemId, 'l');
});

test('context is scoped and targets are re-read from live rows', () => {
  const previous = turn('check large latte stock');
  assert.equal(turn('add 5 more', previous, { branchLabel: 'Uptown' })?.request, undefined);
  assert.equal(turn('add 5 more', previous, { inventory: [inventory.a] })?.request, undefined);
  assert.equal(turn('add 5 more', previous, { inventory: [row('Other', 'l', 'Large')] })?.request, undefined);
  assert.equal(turn('add 5 large lattes', null, { inventory: [row('Latte', '../else', 'Large')] })?.request, undefined);
  assert.equal(turn('add 5 large lattes', null, { inventory: null })?.request, undefined);
});

test('analysis and hypotheticals pass through, even with context and a bad hint', () => {
  const previous = turn('add 5 lattes');
  for (const text of ['hello', 'what are our top sellers?', 'show sales for large latte', 'how many orders today?',
    'how many customers?', 'what if we add 5 large lattes?', 'should I add 5 large lattes?',
    'Did we add 5 large lattes?', 'how much is a large latte?', 'can I add 5 large lattes?',
    'kung dagdagan ng 5 ang large latte', 'what is running low?', 'what stock should I reorder?',
    'how much did we sell today?', 'forecast next week', 'how do I add 5 large lattes?']) {
    assert.equal(turn(text, previous, { hint }), null, text);
  }
});

test('model interpretation cannot invent a product, path, variant, amount or unit, or overrule local intent', () => {
  const text = 'Ipasok 5 cups large latte';
  assert.deepEqual(turn(text, null, { hint: { ...hint, itemId: '../other', categoryId: 'x' } }).request,
    { ...latte, operation: 'add', amount: 5 });
  for (const bad of [{ operation: 'confirm' }, { product: '../x' }, { size: 'Small' }, { unit: 'kg' }, { amount: 10 }, { amount: '5' }]) {
    assert.equal(turn(text, null, { hint: { ...hint, ...bad } })?.request, undefined);
  }
  assert.equal(turn('Ipasok 5 cups latte', null, { hint })?.request, undefined);
  assert.equal(turn('Ipasok large latte', null, { hint })?.request, undefined);
  assert.equal(turn('5 large lattes', null, { hint })?.request, undefined);
  assert.deepEqual(turn('check large latte', null, { hint }).request, { ...latte, operation: 'lookup', amount: null });
});
