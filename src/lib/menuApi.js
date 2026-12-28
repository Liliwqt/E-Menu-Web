import { fetchWithAppCheck, dbUrl as baseDbUrl, branchDataPath } from './firebase';
import { catalogInventoryOperation } from './catalogInventoryApi.js';

// Builds a branch-scoped REST path for fetchWithAppCheck.
function dbUrl(path, branchId) {
  const finalPath = branchId ? `${branchDataPath(branchId)}/${path}` : path;
  return baseDbUrl(finalPath);
}

/**
 * A database write that reports being refused.
 *
 * fetchWithAppCheck() resolves for every HTTP status, so a write turned down by
 * the rules is indistinguishable from one that worked: nothing throws, the promise
 * resolves, and the screen reports the change. Every mutation in this file ignored
 * the response, so "the database refused this" was displayed as success.
 *
 * That is the same mismatch between what the UI offers and what the rules allow
 * that has caused several bugs here, except silent — and worst on the destructive
 * actions, where believing a delete happened when it did not is the difference
 * between a tidied menu and one nobody can correct.
 *
 * Reads deliberately keep calling fetchWithAppCheck directly: a node that is not
 * there is an ordinary answer, not a failure.
 */
/**
 * The single voice for a refused write.
 *
 * Two paths used to own this copy independently (menuWrite's throw and
 * saveUserNickname's read rejection). One helper so a rewording can never
 * fix one and orphan the other.
 */
export function refusedChangeError() {
  return new Error(
    'The database refused this change — this account may not have permission for it.'
  );
}

async function menuWrite(url, options = {}) {
  const res = await fetchWithAppCheck(url, options);
  if (res.ok) return res;

  let detail = '';
  try {
    const body = await res.json();
    detail = body?.error || '';
  } catch {
    // No JSON body; the status on its own will have to do.
  }

  const refused = res.status === 401 || res.status === 403;
  const error = refused
    ? refusedChangeError()
    : new Error(`The change could not be saved (HTTP ${res.status}).`);
  error.status = res.status;
  error.detail = detail;
  throw error;
}

// A catalog mutation and its inventory effects are one authenticated operation.
export function addCategory(branchId, categoryName) {
  return catalogInventoryOperation(branchId, { action: 'create_category', categoryId: categoryName.trim() });
}

export function removeCategory(branchId, categoryName) {
  return catalogInventoryOperation(branchId, { action: 'delete_category', categoryId: categoryName });
}

export function renameCategory(branchId, oldName, newName) {
  return catalogInventoryOperation(branchId, {
    action: 'rename_category', categoryId: oldName, newCategoryId: newName.trim(),
  });
}

export function addItemToFirebase(branchId, categoryId, itemId, item, createCategory = false) {
  return catalogInventoryOperation(branchId, {
    ...item, action: createCategory ? 'create_item_with_category' : 'create_item', categoryId, itemId,
  });
}

export function deleteItem(branchId, categoryId, itemId) {
  return catalogInventoryOperation(branchId, { action: 'delete_item', categoryId, itemId });
}

// Patch only availability so staff cannot overwrite pricing or menu content.
export async function setItemAvailability(branchId, category, itemKey, available) {
  await menuWrite(dbUrl(`categories/${category}/${itemKey}`, branchId), {
    method: 'PATCH',
    body: JSON.stringify({ available: Boolean(available), manualUnavailable: !available }),
    headers: { 'Content-Type': 'application/json' },
  });
}

export function updateItem(branchId, categoryId, itemId, item) {
  return catalogInventoryOperation(branchId, { action: 'edit_item', categoryId, itemId, ...item });
}

export function setBestSeller(branchId, categoryId, itemId, enabled) {
  return catalogInventoryOperation(branchId, { action: 'best_seller', categoryId, itemId, enabled });
}

export function compressImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onerror = () => reject(new Error('This image could not be opened.'));
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        for (const max of [1000, 800, 600]) {
          const scale = Math.min(1, max / Math.max(img.width, img.height));
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          for (const quality of [0.8, 0.65, 0.5]) {
            const compressed = canvas.toDataURL('image/jpeg', quality);
            if (compressed.startsWith('data:image/jpeg;base64,') && compressed.length <= 400000) {
              resolve(compressed);
              return;
            }
          }
        }
        reject(new Error('That photo is too large. Try a smaller image.'));
      } catch {
        reject(new Error('This image could not be opened.'));
      }
    };
    img.src = dataUrl;
  });
}

// User Nickname Management
export async function loadUserNickname(uid) {
  if (!uid) return '';
  try {
    const accountRes = await fetchWithAppCheck(baseDbUrl(`accounts/${uid}`));
    const account = await accountRes.json();
    if (!account?.companyId) return '';
    const res = await fetchWithAppCheck(baseDbUrl(`${account.companyId}/users/${uid}/nickname`));
    const data = await res.json();
    if (data && !data.error && typeof data === 'string') {
      return data;
    }
    return '';
  } catch (e) {
    console.error('Error loading user nickname:', e);
    return '';
  }
}

export async function saveUserNickname(uid, email, nickname) {
  if (!uid) return;
  try {
    const accountRes = await fetchWithAppCheck(baseDbUrl(`accounts/${uid}`));
    if (!accountRes.ok) {
      throw refusedChangeError();
    }
    const account = await accountRes.json();
    if (!account?.companyId) throw new Error('Company account is not configured.');
    await menuWrite(baseDbUrl(`${account.companyId}/users/${uid}/nickname`), {
      method: 'PUT',
      body: JSON.stringify(nickname),
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (e) {
    console.error('Error saving user nickname:', e);
    throw e;
  }
}

// Real-time listeners using Firebase SDK
import { ref, onValue, off } from 'firebase/database';
import { database } from './firebase';

function parseLogsSnapshot(snapshot) {
  const data = snapshot.val();
  if (!data) return [];
  return Object.entries(data)
    .map(([key, value]) => ({ orderNum: key, ...value }))
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
}

// Subscribe to real-time logs updates. Returns an unsubscribe function.
export function onLogsChange(branchId, callback, onError) {
  const logsRef = ref(database, `${branchDataPath(branchId)}/logs`);
  const handler = (snapshot) => {
    callback(parseLogsSnapshot(snapshot));
  };
  onValue(logsRef, handler, onError);
  return () => off(logsRef, 'value', handler);
}

// Subscribe to real-time categories + items updates. Returns an unsubscribe function.
export function onCategoriesChange(branchId, callback, onError) {
  const catRef = ref(database, `${branchDataPath(branchId)}/categories`);
  const handler = (snapshot) => {
    const data = snapshot.val();
    if (!data) {
      callback([], {});
      return;
    }
    const categoryNames = Object.keys(data);
    const categoryItems = {};
    for (const cat of categoryNames) {
      const catData = data[cat];
      if (catData && typeof catData === 'object') {
        const filtered = {};
        for (const [key, value] of Object.entries(catData)) {
          if (!key.startsWith('_')) {
            filtered[key] = value;
          }
        }
        categoryItems[cat] = filtered;
      } else {
        categoryItems[cat] = {};
      }
    }
    callback(categoryNames, categoryItems);
  };
  onValue(catRef, handler, onError);
  return () => off(catRef, 'value', handler);
}

// Subscribe to real-time deletedLogs updates. Returns an unsubscribe function.
export function onDeletedLogsChange(branchId, callback, onError) {
  const deletedRef = ref(database, `${branchDataPath(branchId)}/deletedLogs`);
  const handler = (snapshot) => {
    callback(parseLogsSnapshot(snapshot));
  };
  onValue(deletedRef, handler, onError);
  return () => off(deletedRef, 'value', handler);
}

// Moves a log from '{branchId}/logs' to '{branchId}/deletedLogs'
export async function deleteLogToBin(branchId, orderNum, logData) {
  if (logData?.orderSource === 'android_kiosk') {
    throw new Error('Device orders are immutable and cannot be moved to trash from the portal.');
  }

  try {
    // 1. Write to deletedLogs. This is the half the rules can refuse (owner, branch
    // owner or manager), and it used to resolve either way: a refused copy looked
    // exactly like a move that worked, so the page reported an order in the bin that
    // was never put there. menuWrite() reports the refusal.
    await menuWrite(dbUrl(`deletedLogs/${orderNum}`, branchId), {
      method: 'PUT',
      body: JSON.stringify(logData),
      headers: { 'Content-Type': 'application/json' },
    });
    // 2. Delete from logs. Its refusal is deliberate and stays unguarded: the `logs`
    // rule requires !data.exists(), so the ledger row is meant to stay put and the
    // order keeps counting in analytics until it is excluded in Order History.
    // Checking this step would report a working move as a failure.
    await fetchWithAppCheck(dbUrl(`logs/${orderNum}`, branchId), {
      method: 'DELETE',
    });
  } catch (e) {
    console.error('Error moving log to trash bin:', e);
    throw e;
  }
}

// Clear all deleted logs
export async function clearDeletedLogs(branchId) {
  try {
    await menuWrite(dbUrl('deletedLogs', branchId), {
      method: 'DELETE',
    });
  } catch (e) {
    console.error('Error clearing trash bin:', e);
    throw e;
  }
}

// ===== Menu Audit Logs =====

// Real-time listener for menu audit logs. Returns unsubscribe function.
export function onMenuLogsChange(branchId, callback, onError) {
  const logsRef = ref(database, `${branchDataPath(branchId)}/menuLogs`);
  const handler = (snapshot) => {
    const data = snapshot.val();
    if (!data) { callback([]); return; }
    const entries = Object.entries(data)
      .map(([key, value]) => ({ id: key, ...value }))
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    callback(entries);
  };
  onValue(logsRef, handler, onError);
  return () => off(logsRef, 'value', handler);
}
