import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const menu = fs.readFileSync(new URL('./menuApi.js', import.meta.url), 'utf8');
const stock = fs.readFileSync(new URL('./inventoryApi.js', import.meta.url), 'utf8');
const transport = fs.readFileSync(new URL('./catalogInventoryApi.js', import.meta.url), 'utf8');
const body = (source, name) => {
  const match = source.match(new RegExp('export (?:async )?function ' + name + '\\([\\s\\S]*?\\n\\}'));
  assert.ok(match, name);
  return match[0];
};

test('catalog operations use their audited server route and never write counts in the browser', () => {
  const actions = {
    addCategory: 'create_category', removeCategory: 'delete_category', renameCategory: 'rename_category',
    addItemToFirebase: 'create_item', deleteItem: 'delete_item', updateItem: 'edit_item', setBestSeller: 'best_seller',
  };
  for (const [name, action] of Object.entries(actions)) {
    const fn = body(menu, name);
    assert.match(fn, /catalogInventoryOperation\(/);
    if (name === 'addItemToFirebase') {
      assert.match(fn, /action: createCategory \? 'create_item_with_category' : 'create_item'/);
    } else {
      assert.ok(fn.includes("action: '" + action + "'"));
    }
    assert.doesNotMatch(fn, /menuWrite|fetchWithAppCheck|update\(/);
  }
  for (const name of ['updateInventoryItem', 'initializeMissingInventory']) {
    assert.match(body(stock, name), /catalogInventoryOperation\(/);
  }
  assert.match(transport, /backendFetch\('\/api\/inventory\/catalog', options\)/);
});

test('availability updates remain field-scoped', () => {
  assert.match(body(menu, 'setItemAvailability'), /JSON\.stringify\(\{ available: Boolean\(available\), manualUnavailable: !available \}\)/);
  assert.match(body(stock, 'syncMenuAvailabilityFromData'), /\/available/);
  assert.doesNotMatch(body(stock, 'syncMenuAvailabilityFromData'), /\/inventory/);
});
