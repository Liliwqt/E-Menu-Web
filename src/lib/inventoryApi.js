import { ref, get, update, onValue, off } from 'firebase/database';
import { database, branchDataPath } from './firebase';
import { backendFetch } from './backendFetch';
import { catalogInventoryOperation } from './catalogInventoryApi.js';

/**
 * Convert any stock-like value to a finite non-negative number.
 * Inventory cannot go below zero; invalid or negative values clamp to 0.
 */
export function normalizeStockValue(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.max(0, numeric);
}

/**
 * Read stock from an inventory record.
 * Supports both `stock` (new) and `currentStock` (legacy) fields.
 */
export function readStock(invRecord) {
  if (typeof invRecord === 'number') return normalizeStockValue(invRecord);
  if (!invRecord) return 0;
  if (typeof invRecord.stock === 'number') return normalizeStockValue(invRecord.stock);
  if (typeof invRecord.currentStock === 'number') return normalizeStockValue(invRecord.currentStock);
  if (typeof invRecord.stock === 'string' && invRecord.stock.trim() !== '') return normalizeStockValue(invRecord.stock);
  if (typeof invRecord.currentStock === 'string' && invRecord.currentStock.trim() !== '') return normalizeStockValue(invRecord.currentStock);
  return 0;
}

// Thresholds are a typed, audited server operation, not a client stock-row write.
export function updateInventoryItem(branchId, row, { warningLevel, criticalLevel, unit }) {
  return catalogInventoryOperation(branchId, {
    action: 'thresholds', categoryId: row._category, itemId: row._itemId, size: row._sizeName,
    warningLevel, criticalLevel, unit,
  });
}

/**
 * Submit one adjustment for all edited sizes. Reuse its ID and intent if the
 * response was lost; never fall back to direct writes against the stock tree.
 */
export async function adjustStock(adjustment) {
  const lost = () => Object.assign(new Error('Save not confirmed. Retry the same stock adjustment instead of starting a new one.'), {
    retrySameAdjustment: true,
  });
  let response;
  try {
    response = await backendFetch('/api/inventory/adjustments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(adjustment),
    });
  } catch {
    throw lost();
  }
  if (response.status >= 500) throw lost();
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(typeof payload?.detail === 'string' ? payload.detail : 'Stock adjustment unavailable. No stock was changed by this request.');
  }
  if (payload?.adjustmentId !== adjustment.adjustmentId || typeof payload.duplicate !== 'boolean') throw lost();
  return payload;
}

/**
 * Fetch history for a specific item
 */
export async function getInventoryHistory(branchId, itemId) {
  const historyRef = ref(database, `${branchDataPath(branchId)}/inventoryHistory/${itemId}`);
  const snapshot = await get(historyRef);
  return snapshot.exists() ? snapshot.val() : {};
}

// Menu + Inventory merged listener

/**
 * Gather all menu items from all categories.
 * Returns { [itemId]: { name, price, available, category, ... } }
 */
export function extractMenuItems(categoriesData) {
  const items = {};
  if (!categoriesData) return items;

  Object.entries(categoriesData).forEach(([catName, catData]) => {
    if (!catData || typeof catData !== 'object') return;
    Object.entries(catData).forEach(([key, value]) => {
      // Skip metadata keys
      if (key.startsWith('_')) return;
      if (value && typeof value === 'object' && value.name) {
        const compositeKey = `${catName}___${key}`;
        items[compositeKey] = { ...value, _category: catName, _originalId: key };
      }
    });
  });

  return items;
}

/**
 * Real-time listener that merges menu items with inventory data.
 * Every menu item automatically appears in the result with stock defaulting to 1.
 *
 * Callback receives: { [itemId]: { productName, stock, category, ...inventoryFields } }
 */
export function onMenuAndInventoryChange(branchId, callback, onError) {
  const catRef = ref(database, `${branchDataPath(branchId)}/categories`);
  const invRef = ref(database, `${branchDataPath(branchId)}/inventory`);

  let latestCategories = null;
  let latestInventory = null;
  let hasReceivedCategories = false;
  let hasReceivedInventory = false;

  function merge() {
    if (!hasReceivedCategories || !hasReceivedInventory) return;

    const menuItems = extractMenuItems(latestCategories);
    const merged = {};

    // For every menu item, create a merged entry for EACH size
    Object.entries(menuItems).forEach(([compositeKey, menuData]) => {
      const itemId = menuData._originalId || compositeKey;
      const catName = menuData._category || 'Uncategorized';
      const invItem = latestInventory?.[catName]?.[itemId] || {};
      const sizesObj = invItem.sizes || { Medium: { currentStock: 1 } };

      Object.entries(sizesObj).forEach(([sizeName, sizeData]) => {
        const uniqueId = `${catName}___${itemId}_sizes_${sizeName}`;
        merged[uniqueId] = {
          productName: menuData.name || itemId,
          _sizeName: sizeName,
          _itemId: itemId, // Help UI grouping
          stock: sizeData == null ? 1 : readStock(sizeData),
          currentStock: sizeData == null ? 1 : readStock(sizeData), // backward compat
          warningLevel: sizeData?.warningLevel ?? invItem.warningLevel ?? 10,
          criticalLevel: sizeData?.criticalLevel ?? invItem.criticalLevel ?? 5,
          unit: sizeData.unit || invItem.unit || 'units',
          lastUpdated: sizeData.lastUpdated || null,
          lastModifiedBy: sizeData.lastModifiedBy || null,
          _category: catName,
          _menuAvailable: menuData.available,
          _menuPrice: menuData.price,
        };
      });
    });

    // Keep empty categories available for product creation without a second menu listener.
    callback(merged, Object.keys(latestCategories ?? {}));
  }

  const catHandler = (snapshot) => {
    latestCategories = snapshot.exists() ? snapshot.val() : null;
    hasReceivedCategories = true;
    merge();
  };

  const invHandler = (snapshot) => {
    latestInventory = snapshot.exists() ? snapshot.val() : null;
    hasReceivedInventory = true;
    merge();
  };

  onValue(catRef, catHandler, onError);
  onValue(invRef, invHandler, onError);

  return () => {
    off(catRef, 'value', catHandler);
    off(invRef, 'value', invHandler);
  };
}

/** Server-scoped, insert-only repair for existing menus missing tracked rows. */
export function initializeMissingInventory(branchId) {
  return catalogInventoryOperation(branchId, { action: 'initialize_missing' });
}

function isMenuAvailable(menuData) {
  return menuData?.available !== false && menuData?.available !== 'false';
}

/**
 * Batch-sync menu availability from already loaded category/inventory snapshots.
 * This avoids one Firebase read per item and only writes items whose availability
 * is out of sync with stock.
 */
export async function syncMenuAvailabilityFromData(branchId, categoriesData, inventoryData, itemIds = null) {
  if (!branchId || !categoriesData) return { updated: 0 };

  const updates = {};
  const allowedIds = itemIds ? new Set(Array.from(itemIds).map(String)) : null;

  Object.entries(categoriesData).forEach(([catName, catData]) => {
    if (!catData || typeof catData !== 'object') return;

    Object.entries(catData).forEach(([itemId, menuData]) => {
      if (itemId.startsWith('_') || !menuData || typeof menuData !== 'object') return;
      
      const compositeKey = `${catName}___${itemId}`;
      if (allowedIds && !allowedIds.has(compositeKey) && !allowedIds.has(itemId)) return;

      const invItem = inventoryData?.[catName]?.[itemId] || {};
      const sizesObj = invItem.sizes || {};

      let totalStock = 0;
      let hasSizes = false;
      Object.values(sizesObj).forEach(sizeData => {
        hasSizes = true;
        totalStock += readStock(sizeData);
      });

      const stock = hasSizes ? totalStock : 1;
      const shouldBeAvailable = stock > 0 && menuData.manualUnavailable !== true;

      if (isMenuAvailable(menuData) !== shouldBeAvailable) {
        updates[`${catName}/${itemId}/available`] = shouldBeAvailable;
      }
    });
  });

  if (Object.keys(updates).length === 0) return { updated: 0 };

  await update(ref(database, `${branchDataPath(branchId)}/categories`), updates);
  return { updated: Object.keys(updates).length };
}
