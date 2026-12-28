import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { initializeApp, deleteApp } from 'firebase/app';
import {
  connectDatabaseEmulator, getDatabase, get, goOffline, ref, serverTimestamp, set, update,
} from 'firebase/database';
import { writeDeviceEnrollment, writeTeamAssignment, writeTeamRemoval } from './accessUpdates.js';
import { resolveRole } from './permissions.js';

const projectId = 'demo-emenu-access';
const namespace = `${projectId}-default-rtdb`;
const emulator = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
const companyId = 'company-fixture';
const branchId = 'branch-one';
const otherBranchId = 'branch-two';
const branch = `${companyId}/branches/${branchId}`;
const otherBranch = `${companyId}/branches/${otherBranchId}`;
const ownerUid = 'owner';
const managerUid = 'manager-one';
const otherManager = 'manager-two';
const staffUid = 'staff-one';
const otherStaff = 'staff-two';
const deviceUid = 'device-one';
const myOrder = 'order-1';
const otherOrder = 'order-2';

function profile(uid, role, activeBranchId) {
  return {
    uid, email: `${uid}@example.test`, companyId, companyRole: role, role,
    workspace: { companyId, branchId: activeBranchId, onboardingComplete: true },
    branchIds: { [activeBranchId]: true },
  };
}

function billing(activeBranchId, now) {
  return { companyId, branchId: activeBranchId, plan: 'basic', subscriptionStatus: 'active',
    ownerUid, periodStartAt: now, periodEndAt: now + 86400000 };
}

function branchFixture(activeBranchId, manager, staff) {
  return {
    branchProfile: { branchId: activeBranchId, branchName: 'Cafe', companyId, ownerUid, managerUid: manager },
    users: { [ownerUid]: { uid: ownerUid, role: 'owner' },
      [manager]: { uid: manager, role: 'manager', email: 'manager@example.test' },
      [staff]: { uid: staff, role: 'staff', email: 'staff@example.test' } },
    categories: { Drinks: { tea: { name: 'Tea', price: 50 } } },
    inventory: { Drinks: { tea: { stock: 2 } } },
    appSettings: { backgroundTheme: 'Light' },
    analytics: { summary: { totalOrders: 2 } },
    menuLogs: { event1: { action: 'Added tea' } },
    lifecycle: { status: 'active' },
    logs: { [myOrder]: { submittedByUid: deviceUid }, [otherOrder]: { submittedByUid: 'device-2' } },
    paymentReservations: { pending: { customerName: 'Synthetic Example', status: 'pending' } },
    paymentStockReviews: { pending: { 'attempt-1': { status: 'open', reason: 'record_replaced' } } },
  };
}

function fixture() {
  const profiles = {
    [ownerUid]: profile(ownerUid, 'owner', branchId),
    [managerUid]: profile(managerUid, 'manager', branchId),
    [staffUid]: profile(staffUid, 'staff', branchId),
    [otherManager]: profile(otherManager, 'manager', otherBranchId),
    [otherStaff]: profile(otherStaff, 'staff', otherBranchId),
  };
  const now = Date.now();
  return {
    [companyId]: {
      companyProfile: { companyId, companyName: 'Cafe', ownerUids: { [ownerUid]: true } },
      users: profiles,
      branches: {
        [branchId]: branchFixture(branchId, managerUid, staffUid),
        [otherBranchId]: branchFixture(otherBranchId, otherManager, otherStaff),
      },
    },
    accounts: Object.fromEntries(Object.values(profiles).map(p => [
      p.uid, { uid: p.uid, companyId, activeBranchId: p.workspace.branchId, role: p.role },
    ])),
    billingEntitlements: {
      [companyId]: { [branchId]: billing(branchId, now), [otherBranchId]: billing(otherBranchId, now) },
    },
  };
}

function assign(db, memberUid, role, options = {}) {
  const toBranch = options.branchId || branchId;
  return writeTeamAssignment(db, { companyId, branchId: toBranch,
    memberUid, role, email: `${memberUid}@example.test`, displayName: 'Team member',
    workspace: profile(memberUid, role, toBranch).workspace, timestamp: serverTimestamp(),
    ...options,
  });
}

function enroll(db, options = {}) {
  return writeDeviceEnrollment(db, {
    companyId, branchId, deviceUid, isActive: true, timestamp: serverTimestamp(), ...options,
  });
}

function client(port, t, uid, provider = 'password') {
  const app = initializeApp({ projectId, databaseURL: `http://127.0.0.1:${port}?ns=${namespace}` },
    `demo-${uid}-${crypto.randomUUID()}`);
  const db = getDatabase(app);
  connectDatabaseEmulator(db, '127.0.0.1', port, {
    mockUserToken: { sub: uid, user_id: uid, firebase: { sign_in_provider: provider } },
  });
  t.after(async () => { goOffline(db); await deleteApp(app); });
  return db;
}

const denied = /permission.denied/i;

test('a missing or stale account navigation pointer does not grant a portal role', () => {
  assert.equal(resolveRole({ accountRole: 'manager' }), null);
  assert.equal(resolveRole({ accountRole: 'owner', branchRole: 'staff' }), 'staff');
  assert.equal(resolveRole({ branchRole: 'manager' }), 'manager');
  assert.equal(resolveRole({ isCompanyOwner: true }), 'owner');
});

test('scoped access and enrollment rules (loopback only)', {
  skip: emulator ? false : 'set FIREBASE_DATABASE_EMULATOR_HOST to a loopback RTDB emulator',
  timeout: 45000,
}, async t => {
  assert.match(emulator, /^127\.0\.0\.1:\d{1,5}$/, 'refusing a non-loopback Firebase host');
  const port = Number(emulator.split(':')[1]);
  assert.ok(port > 0 && port < 65536);
  const request = async (path, method = 'GET', data) => {
    const response = await fetch(`http://127.0.0.1:${port}/${path}.json?ns=${namespace}`, {
      method, headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : typeof data === 'string' ? data : JSON.stringify(data),
      signal: AbortSignal.timeout(5000), redirect: 'error',
    });
    const result = await response.json();
    assert.equal(response.ok, true, JSON.stringify(result));
    return result;
  };
  await request('.settings/rules', 'PUT', await readFile(new URL('../../database.rules.json', import.meta.url), 'utf8'));
  const reset = () => request('', 'PUT', fixture());
  const newClient = (t, uid, provider) => client(port, t, uid, provider);

  await t.test('staff reads operational resources, not full branches or private records', async t => {
    await reset();
    const staff = newClient(t, staffUid);
    for (const key of ['branchProfile', 'categories', 'inventory', 'logs', 'appSettings', 'analytics', 'lifecycle']) {
      assert.equal((await get(ref(staff, `${branch}/${key}`))).exists(), true, key);
    }
    for (const path of [branch, `${branch}/users`, `${branch}/users/${managerUid}`,
      `${branch}/paymentReservations`, `${branch}/kiosks`, `${otherBranch}/categories`]) {
      await assert.rejects(get(ref(staff, path)), denied);
    }
    assert.equal((await get(ref(staff, `${branch}/users/${staffUid}`))).exists(), true);
    await update(ref(staff, `${companyId}/users/${staffUid}`), { displayName: 'Changed name' });
    const manager = newClient(t, managerUid);
    assert.equal((await get(ref(manager, `${branch}/users`))).size, 3);
    assert.equal((await get(ref(manager, `${branch}/menuLogs`))).exists(), true);
    const owner = newClient(t, ownerUid);
    assert.equal((await get(ref(owner, `${otherBranch}/logs`))).exists(), true);
    await assert.rejects(get(ref(owner, `${otherBranch}/paymentReservations`)), denied);
  });

  await t.test('assistant previews and adjustment receipts are private even to branch owners', async t => {
    await reset();
    await request(`billingEntitlements/${companyId}/${branchId}/plan`, 'PUT', JSON.stringify('premium'));
    for (const uid of [ownerUid, managerUid, staffUid, deviceUid]) {
      const db = newClient(t, uid);
      for (const path of [`${branch}/assistantStockPreviews/${uid}`, `${branch}/stockAdjustments/receipt`,
        `${branch}/assistantCatalogPreviews/${uid}`, `${branch}/assistantCatalogReceipts/receipt`]) {
        await request(path, 'PUT', { adjustmentId: 'server-only' });
        await assert.rejects(get(ref(db, path)), denied);
        await assert.rejects(set(ref(db, path), { adjustmentId: 'client' }), denied);
        assert.deepEqual(await request(path), { adjustmentId: 'server-only' });
      }
    }
  });

  await t.test('stock and catalog structure are server-owned; staff availability still works', async t => {
    await reset();
    const before = await request(branch + '/inventory');
    for (const uid of [staffUid, managerUid, ownerUid, deviceUid]) {
      const client = newClient(t, uid);
      await assert.rejects(update(ref(client, branch + '/inventory/Drinks/tea'), { stock: 5 }), denied);
      await assert.rejects(set(ref(client, branch + '/inventoryHistory/Tea/entry'), { quantity: 5 }), denied);
      await assert.rejects(set(ref(client, branch + '/categories/Drinks/tea'), null), denied);
    }
    assert.deepEqual(await request(branch + '/inventory'), before);
    const staffView = newClient(t, staffUid);
    const ownerView = newClient(t, ownerUid);
    await update(ref(staffView, branch + '/categories/Drinks/tea'), { available: false, manualUnavailable: true });
    await update(ref(ownerView, branch + '/categories/Drinks/tea'), { available: true, manualUnavailable: false });
    await assert.rejects(set(ref(ownerView, branch + '/menuLogs/new'), { action: 'Stock changed' }), denied);
  });

  await t.test('a manager can onboard and remove staff atomically in their branch', async t => {
    await reset();
    const manager = newClient(t, managerUid);
    const memberUid = 'new-staff';
    await assign(manager, memberUid, 'staff', { actorUid: managerUid });
    assert.equal((await request(`${branch}/users/${memberUid}`)).role, 'staff');
    assert.equal((await request(`${companyId}/users/${memberUid}`)).companyRole, 'staff');
    assert.equal((await request(`accounts/${memberUid}`)).activeBranchId, branchId);
    await writeTeamRemoval(manager, { companyId, branchId, memberUid });
    assert.equal(await request(`${branch}/users/${memberUid}`), null);
    assert.equal(await request(`${companyId}/users/${memberUid}`), null);
    assert.equal(await request(`accounts/${memberUid}`), null);
  });

  await t.test('protected memberships and staff in other branches stay unchanged', async t => {
    await reset();
    const manager = newClient(t, managerUid);
    await assert.rejects(assign(manager, ownerUid, 'staff'), denied);
    await assert.rejects(assign(manager, otherStaff, 'staff'), denied);
    await assert.rejects(writeTeamRemoval(manager, { companyId, branchId: otherBranchId, memberUid: otherStaff }), denied);
    assert.equal((await request(`accounts/${otherStaff}`)).activeBranchId, otherBranchId);
    assert.equal((await request(`${branch}/users/${ownerUid}`)).role, 'owner');
    assert.equal((await request(`${otherBranch}/users/${otherStaff}`)).role, 'staff');
  });

  await t.test('an owner handover updates every role, and a stale handover stays rejected', async t => {
    await reset();
    const owner = newClient(t, ownerUid);
    await assign(owner, 'successor', 'manager', { replacedManagerUid: managerUid });
    assert.equal(await request(`${branch}/branchProfile/managerUid`), 'successor');
    for (const path of [`accounts/${managerUid}`, `${branch}/users/${managerUid}`,
      `${companyId}/users/${managerUid}`]) {
      assert.equal((await request(path)).role, 'staff');
    }
    await assert.rejects(assign(owner, 'stale-successor', 'manager', { replacedManagerUid: managerUid }), denied);
    assert.equal(await request(`accounts/stale-successor`), null);
    await writeTeamRemoval(owner, { companyId, branchId, memberUid: 'successor', clearManager: true });
    assert.equal(await request(`${branch}/branchProfile/managerUid`), null);
    assert.equal(await request(`accounts/successor`), null);
  });

  await t.test('a company owner can add a branch without a company-wide read grant', async t => {
    await reset();
    const owner = newClient(t, ownerUid);
    const newBranch = 'branch-new';
    const path = `${companyId}/branches/${newBranch}/branchProfile`;
    assert.equal((await get(ref(owner, path))).exists(), false);
    await update(ref(owner, path), { companyId, branchId: newBranch, branchName: 'New cafe', ownerUid });
    assert.equal((await get(ref(owner, path))).val().branchName, 'New cafe');
    await update(ref(owner, `accounts/${ownerUid}`), { activeBranchId: newBranch });
    assert.equal((await request(`accounts/${ownerUid}`)).activeBranchId, newBranch);
  });


  await t.test('stock review evidence is read-only for the owner and current branch manager', async t => {
    await reset();
    const path = `${branch}/paymentStockReviews/pending/attempt-1`;
    const manager = newClient(t, managerUid);
    const owner = newClient(t, ownerUid);
    for (const authorized of [owner, manager]) {
      assert.equal((await get(ref(authorized, path))).val().status, 'open');
      await assert.rejects(update(ref(authorized, path), { status: 'resolved' }), denied);
    }
    await assert.rejects(get(ref(newClient(t, staffUid), path)), denied);
    await assert.rejects(get(ref(newClient(t, otherManager), path)), denied);
    await enroll(manager, { name: 'Fixture terminal' });
    await assert.rejects(get(ref(newClient(t, deviceUid, 'anonymous'), path)), denied);
  });

  await t.test('cold owner signup and a subsequent branch use the production portal helpers on loopback', async t => {
    await reset();
    const uid = 'new-portal-owner';
    const db = newClient(t, uid);
    const { createServer } = await import('vite');
    // Substitute only the configured database instance. The actual workspace
    // module and Firebase SDK perform the same reads/writes as the signup UI.
    const name = '__testTouchMenuWorkspaceLoopbackDatabase';
    const virtual = '\u0000touchmenu-fixture-database';
    assert.equal(globalThis[name], undefined);
    globalThis[name] = db;
    t.after(() => { delete globalThis[name]; });
    const vite = await createServer({
      configFile: false, envFile: false, logLevel: 'silent',
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { middlewareMode: true, hmr: false, watch: null },
      plugins: [{
        name: 'synthetic-workspace-database',
        enforce: 'pre',
        resolveId(source, importer) {
          if (source === './firebase' && importer?.endsWith('/src/lib/workspaceApi.js')) return virtual;
        },
        load(id) {
          if (id === virtual) return `export const database = globalThis[${JSON.stringify(name)}];`;
        },
      }],
    });
    t.after(() => vite.close());
    const workspace = await vite.ssrLoadModule('/src/lib/workspaceApi.js');
    assert.equal((await workspace.loadAccessContext(uid)).workspace, null);
    const created = await workspace.createWorkspace({
      uid, email: 'new-owner@example.test', displayName: 'Fixture owner',
      companyName: 'Fixture Cafe', branchName: 'First Location', location: 'Fixture Road',
    });
    const first = await workspace.loadAccessContext(uid);
    assert.equal(first.role, 'owner');
    assert.equal(first.branchId, created.branchId);
    assert.equal(first.workspace.onboardingComplete, true);
    assert.equal((await request(`billingEntitlements/${first.companyId}/${first.branchId}`)).subscriptionStatus, 'trialing');
    const newWorkspace = await workspace.addBranchToWorkspace({
      uid, companyName: 'Fixture Cafe', branchName: 'Second Location', location: 'Second Road',
    });
    assert.notEqual(newWorkspace.branchId, first.branchId);
    const second = await workspace.loadAccessContext(uid);
    assert.equal(second.role, 'owner');
    assert.equal(second.branchId, newWorkspace.branchId);
    assert.equal((await request(`billingEntitlements/${second.companyId}/${second.branchId}`)).subscriptionStatus, 'trialing');
  });

  await t.test('the two records grant kiosk access together and revocation preserves its ID', async t => {
    await reset();
    const manager = newClient(t, managerUid);
    await enroll(manager, { name: 'Fixture terminal' });
    const kiosk = newClient(t, deviceUid, 'anonymous');
    const kioskPointer = `kioskEnrollments/${deviceUid}`;
    assert.equal((await get(ref(kiosk, kioskPointer))).val().branchId, branchId);
    for (const key of ['categories', 'inventory', 'appSettings', `logs/${myOrder}`]) {
      assert.equal((await get(ref(kiosk, `${branch}/${key}`))).exists(), true, key);
    }
    await assert.rejects(get(ref(kiosk, `${branch}/logs/${otherOrder}`)), denied);
    await assert.rejects(get(ref(kiosk, `${otherBranch}/categories`)), denied);
    const anotherManager = newClient(t, otherManager);
    await assert.rejects(enroll(anotherManager, { branchId: otherBranchId, name: 'Fixture terminal' }), denied);
    await enroll(manager, { isActive: false });
    assert.equal((await request(kioskPointer)).isActive, false);
    assert.equal((await request(`${branch}/kiosks/${deviceUid}`)).isActive, false);
    const restartingKiosk = newClient(t, deviceUid, 'anonymous');
    assert.equal((await get(ref(restartingKiosk, kioskPointer))).val().branchId, branchId);
    await assert.rejects(get(ref(restartingKiosk, `${branch}/categories`)), denied);
    await enroll(manager);
    const reenabled = newClient(t, deviceUid, 'anonymous');
    assert.equal((await get(ref(reenabled, `${branch}/categories`))).exists(), true);
  });

  await t.test('expired billing allows device shutdown, not activation', async t => {
    await reset();
    const manager = newClient(t, managerUid);
    await enroll(manager, { name: 'Fixture terminal' });
    await request(`billingEntitlements/${companyId}/${branchId}/periodEndAt`, 'PUT', 1);
    assert.equal((await get(ref(manager, `${branch}/kiosks`))).exists(), true);
    await enroll(manager, { isActive: false });
    assert.equal((await request(`kioskEnrollments/${deviceUid}`)).isActive, false);
    await assert.rejects(enroll(manager), denied);
  });

  await t.test('a legacy orphaned branch record does not grant access and can be disabled', async t => {
    await reset();
    await request(`${branch}/kiosks/${deviceUid}`, 'PUT', {
      kioskUid: deviceUid, isActive: true, name: 'Legacy fixture',
    });
    const kiosk = newClient(t, deviceUid, 'anonymous');
    for (const key of ['categories', 'inventory', 'appSettings', `logs/${myOrder}`]) {
      await assert.rejects(get(ref(kiosk, `${branch}/${key}`)), denied);
    }
    const manager = newClient(t, managerUid);
    await enroll(manager, { isActive: false });
    assert.equal((await request(`kioskEnrollments/${deviceUid}`)).isActive, false);
    assert.equal((await request(`${branch}/kiosks/${deviceUid}`)).isActive, false);
  });
});
