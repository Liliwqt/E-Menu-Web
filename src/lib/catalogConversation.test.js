import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogConversation } from './catalogConversation.js';

const row = (productName, _itemId, _category = 'Drinks', _sizeName = 'Medium') => ({ productName, _category, _itemId, _sizeName });
const inventory = { a: row('Coffee', 'c'), b: row('Coffee', 'c', 'Drinks', 'Large'), t: row('Milk Tea', 't') };
const coffee = { categoryId: 'Drinks', itemId: 'c', productName: 'Coffee' };
const create = { operation: 'create', categoryId: 'Drinks', productName: 'Mango Tea', price: 95.5 };
const turn = (text, previous, overrides) => catalogConversation({ text, context: previous?.context,
  categories: ['Drinks', 'Snacks'], branchLabel: 'Main', inventory, ...overrides });

test('new item asks only for missing fields, in an existing category, and never invents an id', () => {
  const name = turn('Create a product');
  assert.equal(name.context.pending.asking, 'product');
  const category = turn('Mango Tea', name);
  assert.deepEqual(category.choices, ['Drinks', 'Snacks']);
  const unknown = turn('Downtown', category);
  assert.equal(unknown.context.pending.asking, 'category');
  const price = turn('drinks', unknown);
  assert.equal(price.context.pending.asking, 'price');
  assert.deepEqual(turn('₱95.50', price).request, create);
  assert.deepEqual(turn('Add Mango Tea to the menu').choices, category.choices);
  for (const text of ['Add Mango Tea to the menu under Drinks for ₱95.50',
    'Please create a product called Mango Tea for PHP 95.50 in Drinks',
    'Idagdag ang Mango Tea sa menu sa Drinks sa halagang 95.50']) {
    assert.deepEqual(turn(text)?.request, create, text);
  }
  const first = turn('Create a product', null, { categories: [] });
  assert.equal(first.context.pending.asking, 'product');
  const empty = { categories: [], inventory: {} };
  const missing = turn('Mango Tea', first, empty);
  assert.equal(missing.context.pending.asking, 'category');
  assert.deepEqual(turn('95.50', turn('Drinks', missing, empty), empty).request, { ...create, createCategory: true });
  assert.equal(turn('create a product called Coffee in Drinks for 100').request, undefined);
});

test('base price, availability and lookups resolve only exact current menu identities', () => {
  for (const text of ['Set the price of Coffee to 95', 'Change Coffee price to 95', 'Could you please set Coffee’s price to PHP 95?',
    'Gawing 95 ang presyo ng Coffee', 'Usba ang presyo sa Coffee sa 95']) {
    assert.deepEqual(turn(text)?.request, { ...coffee, operation: 'price', price: 95 }, text);
  }
  for (const text of ['How much is Coffee?', 'What’s the price of Coffee?', 'Magkano ang Coffee?', 'Pila ang presyo sa Coffee?', 'Is Coffee available?']) {
    const lookup = turn(text);
    assert.deepEqual(lookup?.request, { ...coffee, operation: 'lookup' }, text);
    assert.deepEqual(turn('Make it available', lookup).request, { ...coffee, operation: 'availability', available: true });
    assert.deepEqual(turn('Set its price to 0', lookup).request, { ...coffee, operation: 'price', price: 0 });
    assert.equal(turn('Make it available', lookup, { branchLabel: 'Other' }).request, undefined);
    assert.equal(turn('Make it available', lookup, { inventory: [row('Coffee', 'replaced')] }).request, undefined);
  }
  for (const text of ['Make Coffee unavailable', 'Mark Coffee as sold out', 'Gawing unavailable ang Coffee', 'Himua nga unavailable ang Coffee']) {
    assert.deepEqual(turn(text)?.request, { ...coffee, operation: 'availability', available: false }, text);
  }
});

test('ambiguous or missing targets require an explicit choice; size rows are not duplicate products', () => {
  const menu = { inventory: { ...inventory, other: row('Coffee', 'snack', 'Snacks') } };
  const choose = turn('Set the price of Coffee to 12', null, menu);
  assert.deepEqual(choose.choices, ['Drinks', 'Snacks']);
  assert.deepEqual(turn('Snacks', choose, menu).request,
    { operation: 'price', productName: 'Coffee', categoryId: 'Snacks', itemId: 'snack', price: 12 });
  assert.equal(turn('Make Coffee unavailable', null, { inventory: [row('Coffee', '1'), row('Coffee', '2')] }).request, undefined);
  const which = turn('Make it available');
  assert.deepEqual(which.choices, ['Coffee', 'Milk Tea']);
  assert.deepEqual(turn('Coffee', which).request, { ...coffee, operation: 'availability', available: true });
  const price = turn('Change the price of coffee');
  assert.equal(price.context.pending.asking, 'price');
  assert.deepEqual(turn('95', price).request, { ...coffee, operation: 'price', price: 95 });
  const missing = turn('Set the price of Vanilla Coffee to 100');
  assert.equal(missing.request, undefined);
  for (const id of ['../bad', '__proto__', '_private', 'constructor', ' spaced ', 'line\nbreak']) {
    assert.equal(turn('set the price of coffee to 95', null, { inventory: [row('Coffee', id)] }).request, undefined);
  }
  assert.equal(turn('Set the price of Coffee to ₱1,000,000.00').request.price, 1_000_000);
  assert.equal(turn('Magkano ang presyo ng Coffee?').request.operation, 'lookup');
  assert.equal(turn('Gawin mong available ang Coffee').request.available, true);
});

test('rejects malformed monetary and combined changes rather than guessing', () => {
  const pending = turn('Set the price of Coffee');
  for (const price of ['-10', '1.001', '10.1230', '2,5', '1e3', '₱12 to ₱13', '1000001', '99%', '10 20']) {
    assert.equal(turn(`Set the price of Coffee to ${price}`)?.request, undefined, price);
    assert.equal(turn(price, pending)?.request, undefined, price);
  }
  for (const text of ['Set the price of Coffee to 50 and mark it sold out', 'Make Coffee and Milk Tea available',
    'Make Coffee unavailable at West branch', 'Make Coffee at West unavailable',
    'Create a product called Mango Tea at Downtown under Drinks for 95', 'Create a product called Mango and Coffee in Drinks for 90',
    'Don’t make Coffee unavailable', 'Huwag gawing available ang Coffee', 'Set the price of Coffee to 25, confirm',
    'Set the price of Coffee to 95 then add 5 more', 'Make Coffee unavailable, yes']) {
    assert.equal(turn(text)?.request, undefined, text);
  }
});

test('stock commands, analytics and unrelated dialogue fall through even during a clarification', () => {
  for (const previous of [null, turn('Create a product'), turn('Set the price of Coffee'), turn('How much is Coffee?')]) {
    for (const text of ['Add 5 more', 'add 4 medium coffee', 'How many coffees are left?', 'What are my available products?',
      'Make it 3', 'Is Coffee in stock?', 'Set my stock to 20', 'How are sales?', 'What if I change Coffee price to 20?',
      'How much is my revenue?', 'How much did we sell?', 'What should I price Coffee at?', 'Pila pa ka large latte?', 'hello', 'thanks']) {
      assert.equal(turn(text, previous), null, text);
    }
  }
});
