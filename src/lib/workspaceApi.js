import { get, ref, serverTimestamp, set, update } from 'firebase/database';
import { database } from './firebase';
import { PLAN_STARTER, SUBSCRIPTION_STATUS, TRIAL_DURATION_MS } from './planFeatures';
import { resolveRole } from './permissions';
import { writeDeviceEnrollment, writeTeamAssignment, writeTeamRemoval } from './accessUpdates';

export { isAiEnabled } from './planFeatures';

function cleanText(value, maxLength) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, maxLength);
}

/**
 * Retries a write once if Firebase transiently denies it (permission_denied on a
 * fresh node happens intermittently for large single-node writes; retrying after
 * the parent node exists is deterministic).
 */
async function writeWithRetry(writeFn) {
  try {
    await writeFn();
  } catch (err) {
    if (err?.code === 'PERMISSION_DENIED') {
      // Small delay so the tree state settles, then retry once.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await writeFn();
    } else {
      throw err;
    }
  }
}

export function createBranchId(companyName, branchName = '') {
  const stem = cleanText(`${companyName}-${branchName}`, 100)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 38) || 'restaurant';
  const random = Math.random().toString(36).slice(2, 8);
  return `branch-${stem}-${random}`;
}

export function createCompanyId(companyName) {
  const stem = cleanText(companyName, 80)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 42) || 'company';
  const random = Math.random().toString(36).slice(2, 8);
  return `company-${stem}-${random}`;
}

export function branchPath(companyId, branchId) {
  if (!companyId || !branchId) throw new Error('companyId and branchId are required.');
  return `${companyId}/branches/${branchId}`;
}

export async function loadWorkspace(uid) {
  if (!uid) return null;
  const accountSnapshot = await get(ref(database, `accounts/${uid}`));
  if (!accountSnapshot.exists()) return null;
  const account = accountSnapshot.val();
  const workspaceSnapshot = await get(ref(database, `${account.companyId}/users/${uid}/workspace`));
  return workspaceSnapshot.exists()
    ? { ...workspaceSnapshot.val(), companyId: account.companyId }
    : null;
}

/**
 * Everything a session needs about access: the workspace plus the caller's
 * effective role for their active branch. Role resolution is fail-closed, so a
 * missing or unreadable record yields no role rather than elevated access.
 */
export async function loadAccessContext(uid) {
  if (!uid) return { workspace: null, role: null, companyId: null, branchId: null };

  const accountSnapshot = await get(ref(database, `accounts/${uid}`));
  if (!accountSnapshot.exists()) {
    return { workspace: null, role: null, companyId: null, branchId: null };
  }

  const account = accountSnapshot.val();
  const companyId = account.companyId;
  const branchId = account.activeBranchId;

  // Each probe degrades to null on permission_denied: a record we cannot read
  // simply contributes no role instead of failing the whole sign-in.
  const [workspaceSnapshot, companySnapshot, memberSnapshot] = await Promise.all([
    get(ref(database, `${companyId}/users/${uid}/workspace`)).catch(() => null),
    get(ref(database, `${companyId}/companyProfile`)).catch(() => null),
    branchId
      ? get(ref(database, `${companyId}/branches/${branchId}/users/${uid}`)).catch(() => null)
      : Promise.resolve(null),
  ]);

  const workspace = workspaceSnapshot?.exists()
    ? { ...workspaceSnapshot.val(), companyId }
    : null;
  const isCompanyOwner = companySnapshot?.child('ownerUids')?.child(uid)?.val() === true;
  const branchRole = memberSnapshot?.child('role')?.val() || null;

  return {
    workspace,
    companyId,
    branchId,
    isCompanyOwner,
    branchRole,
    role: resolveRole({ isCompanyOwner, branchRole }),
  };
}


export async function createWorkspace({
  uid,
  email,
  displayName,
  photoURL,
  provider,
  companyName,
  branchName,
  location,
  serviceType,
  contactPhone,
  currency,
  timezone,
  operatingHours,
}) {
  if (!uid) throw new Error('A signed-in account is required.');
  const name = cleanText(branchName, 80);
  const company = cleanText(companyName, 80);
  const business = company || name;
  const branchLocation = cleanText(location, 160);
  const type = cleanText(serviceType, 40) || 'restaurant';
  const phone = cleanText(contactPhone, 30);
  const branchCurrency = cleanText(currency, 3) || 'PHP';
  const branchTimezone = cleanText(timezone, 60) || 'Asia/Manila';
  const hours = cleanText(operatingHours, 120);
  if (name.length < 2) throw new Error('Enter a branch name with at least two characters.');
  if (branchLocation.length < 2) throw new Error('Enter the branch location.');

  if (company.length < 2) throw new Error('Enter a company name with at least two characters.');
  const companyId = createCompanyId(company);
  const branchId = createBranchId(company, name);
  const now = serverTimestamp();
  const trialEndsAt = Date.now() + TRIAL_DURATION_MS;

  const workspace = {
    companyId,
    companyName: company,
    branchId,
    businessName: business,
    branchName: name,
    location: branchLocation,
    serviceType: type,
    contactPhone: phone,
    currency: branchCurrency,
    timezone: branchTimezone,
    operatingHours: hours,
    onboardingComplete: false,
    createdAt: now,
  };

  const branch = {
    branchId,
    companyId,
    name,
    location: branchLocation,
    serviceType: type,
    contactPhone: phone,
    currency: branchCurrency,
    timezone: branchTimezone,
    operatingHours: hours,
  };
  workspace.branches = { [branchId]: branch };

  const userProfile = {
    uid,
    email: email || '',
    displayName: cleanText(displayName, 80),
    photoURL: cleanText(photoURL, 500),
    provider: provider || 'google',
    companyId,
    companyRole: 'owner',
    branchIds: { [branchId]: true },
    role: 'owner',
    workspace,
    createdAt: serverTimestamp(),
    updatedAt: now,
    companyName: company,
  };

  // No preflight read here: a brand-new owner has no read access to the not-yet-existing
  // company, so reading first always fails with permission_denied. The random ID suffix
  // makes collisions negligible; duplicate writes are rejected by the owner rules instead.

  // Firebase RTDB intermittently denies large single-node writes to a
  // brand-new branchProfile (dozens of keys at once tripping rule-eval limits),
  // while small writes to the same node always succeed. So we bootstrap in two
  // stages:
  //   1. Create the company with a MINIMAL branchProfile (the 5 validated fields).
  //   2. Merge the remaining display/ops fields one at a time (each is a small,
  //      deterministic write; the node already exists so the owner .write applies).
  // Step 1a: companyProfile (creates the company; establishes ownership for rules)
  await set(ref(database, `${companyId}/companyProfile`), {
    companyId,
    companyName: company,
    ownerUids: { [uid]: true },
    createdAt: now,
  });

  // Step 1b: minimal branchProfile first (validated fields only)
  const branchProfileBase = {
    branchId,
    branchName: name,
    companyId,
    ownerUid: uid,
  };
  await set(ref(database, `${companyId}/branches/${branchId}/branchProfile`), branchProfileBase);
  // This is the only client-authorized entitlement write. Rules allow creation
  // once, for this owner and branch, with a 14-day Starter period. Paid changes
  // require the private Admin SDK operator command.
  await set(ref(database, `billingEntitlements/${companyId}/${branchId}`), {
    companyId, branchId, ownerUid: uid, plan: PLAN_STARTER,
    subscriptionStatus: SUBSCRIPTION_STATUS.TRIALING,
    periodStartAt: now, trialStartedAt: now, periodEndAt: trialEndsAt,
  });

  // Step 1c: merge the extended fields one at a time (small deterministic writes)
  const extendedFields = {
    businessName: business,
    companyName: company,
    name,
    location: branchLocation,
    serviceType: type,
    contactPhone: phone,
    currency: branchCurrency,
    timezone: branchTimezone,
    operatingHours: hours,
    createdAt: now,
  };
  for (const [field, value] of Object.entries(extendedFields)) {
    // Skip absent optional branch display fields.
    if (value === null || value === undefined) continue;
    await set(
      ref(database, `${companyId}/branches/${branchId}/branchProfile/${field}`),
      value
    );
  }

  // Step 2: Now write dependent paths (appSettings, users, etc.) - ownership exists.
  // Use single-path set() calls here too, to keep every onboarding write a leaf
  // write that only exercises the .write rules (no ancestor .read requirement).
  await set(ref(database, `${companyId}/users/${uid}`), userProfile);
  await set(ref(database, `${companyId}/branches/${branchId}/appSettings`), {
    businessName: business,
    branchLocation,
    currency: branchCurrency,
    timezone: branchTimezone,
    operatingHours: hours,
    backgroundTheme: 'Default',
  });
  // Member-scoped write (never the whole /users node) so provisioning a second
  // member later cannot clobber the first, and so the write stays a leaf write.
  await set(ref(database, `${companyId}/branches/${branchId}/users/${uid}`), {
    uid,
    email: email || '',
    role: 'owner',
    addedAt: serverTimestamp(),
  });

  // The full workspace object (including branchId and branches) is already
  // embedded in userProfile.workspace from the set() above. Do NOT overwrite it with
  // a bare { onboardingComplete: true } stub — doing so strips branchId and makes
  // getUserBranch() return null, which redirects to `/home/null` (grey screen).
  await set(ref(database, `${companyId}/users/${uid}/workspace`), {
    ...workspace,
    onboardingComplete: true,
    updatedAt: serverTimestamp(),
  });
  await set(ref(database, `accounts/${uid}`), {
    uid,
    companyId,
    activeBranchId: branchId,
    role: 'owner',
    updatedAt: serverTimestamp(),
  });

  return { ...workspace, onboardingComplete: true };
}

export async function addBranchToWorkspace({
  uid,
  email,
  companyName,
  branchName,
  location,
  serviceType,
  contactPhone,
  currency,
  timezone,
  operatingHours,
}) {
  if (!uid) throw new Error('A signed-in account is required.');
  const currentWorkspace = await loadWorkspace(uid);
  if (!currentWorkspace?.onboardingComplete || !currentWorkspace.branchId) {
    throw new Error('Complete the initial workspace setup before adding a branch.');
  }

  const name = cleanText(branchName, 80);
  const branchLocation = cleanText(location, 160);
  if (name.length < 2) throw new Error('Enter a branch name with at least two characters.');
  if (branchLocation.length < 2) throw new Error('Enter the branch location.');

  const company = cleanText(companyName || currentWorkspace.companyName || currentWorkspace.businessName, 80);
  const branchId = createBranchId(company, name);
  const companyId = currentWorkspace.companyId;
  if (!companyId) throw new Error('This workspace is missing its company ID.');
  if ((await get(ref(database, `${branchPath(companyId, branchId)}/branchProfile`))).exists()) {
    throw new Error('That branch identifier is already in use. Please try again.');
  }

  const trialEndsAt = Date.now() + TRIAL_DURATION_MS;
  const branch = {
    branchId,
    name,
    location: branchLocation,
    serviceType: cleanText(serviceType, 40) || 'restaurant',
    contactPhone: cleanText(contactPhone, 30),
    currency: cleanText(currency, 3) || 'PHP',
    timezone: cleanText(timezone, 60) || 'Asia/Manila',
    operatingHours: cleanText(operatingHours, 120),
    ownerUid: uid,
  };
  const now = serverTimestamp();

  // Same split-write pattern as createWorkspace: write the minimal validated
  // branchProfile first, then merge extended fields one at a time (avoids the
  // intermittent large-write denial on a fresh branchProfile node).
  await set(ref(database, `${companyId}/branches/${branchId}/branchProfile`), {
    branchId,
    branchName: name,
    companyId,
    ownerUid: uid,
  });
  await set(ref(database, `billingEntitlements/${companyId}/${branchId}`), {
    companyId, branchId, ownerUid: uid, plan: PLAN_STARTER,
    subscriptionStatus: SUBSCRIPTION_STATUS.TRIALING,
    periodStartAt: now, trialStartedAt: now, periodEndAt: trialEndsAt,
  });
  const branchExtras = {
    businessName: company,
    companyName: company,
    name,
    location: branchLocation,
    serviceType: branch.serviceType,
    contactPhone: branch.contactPhone,
    currency: branch.currency,
    timezone: branch.timezone,
    operatingHours: branch.operatingHours,
    createdAt: now,
  };
  for (const [field, value] of Object.entries(branchExtras)) {
    if (value === null || value === undefined) continue;
    await writeWithRetry(() =>
      set(
        ref(database, `${companyId}/branches/${branchId}/branchProfile/${field}`),
        value
      )
    );
  }
  await writeWithRetry(() =>
    set(ref(database, `${companyId}/branches/${branchId}/appSettings`), {
      businessName: company,
      branchLocation,
      currency: branch.currency,
      timezone: branch.timezone,
      operatingHours: branch.operatingHours,
      backgroundTheme: 'Default',
    })
  );
  await writeWithRetry(() =>
    set(ref(database, `${companyId}/branches/${branchId}/users/${uid}`), {
      uid,
      email: email || '',
      role: 'owner',
      addedAt: now,
    })
  );

  const existingBranches = currentWorkspace.branches || {
    [currentWorkspace.branchId]: {
      branchId: currentWorkspace.branchId,
      name: currentWorkspace.branchName,
      location: currentWorkspace.location,
      serviceType: currentWorkspace.serviceType,
    },
  };
  const updatedWorkspace = {
    ...currentWorkspace,
    companyName: company,
    branchId,
    branchName: name,
    location: branchLocation,
    serviceType: branch.serviceType,
    contactPhone: branch.contactPhone,
    currency: branch.currency,
    timezone: branch.timezone,
    operatingHours: branch.operatingHours,
    branches: { ...existingBranches, [branchId]: branch },
    updatedAt: now,
  };

  await set(ref(database, `${companyId}/users/${uid}/workspace`), updatedWorkspace);
  // Keep the flat branchIds index in step. It was only ever written at onboarding,
  // so branches added afterwards were invisible to any rule that falls back to it.
  await writeWithRetry(() =>
    update(ref(database, `${companyId}/users/${uid}/branchIds`), { [branchId]: true })
  );
  // accounts/{uid} .validate requires uid, companyId and activeBranchId —
  // omitting uid/companyId here previously caused an intermittent
  // permission_denied after the branch was created (validation failure), which
  // only appeared as "created but errored". Write the full record.
  await writeWithRetry(() =>
    set(ref(database, `accounts/${uid}`), {
      uid,
      companyId,
      activeBranchId: branchId,
      role: 'owner',
      updatedAt: serverTimestamp(),
    })
  );
  return { ...updatedWorkspace, updatedAt: Date.now() };
}

/**
 * Schedules branch closure through the trusted lifecycle service.
 * Password reauthentication happens in AuthContext.deleteBranchWithPassword.
 * Existing records and workspace references remain during the 30-day recovery
 * period; the operator job performs eventual cleanup after safety checks.
 */
export async function deleteBranchToWorkspace(uid, branchId) {
  const currentWorkspace = await loadWorkspace(uid);
  const { closeBusiness } = await import('./lifecycleApi');
  await closeBusiness(currentWorkspace.companyId, branchId);
  return currentWorkspace;
}

export async function registerDevice(uid, branchId, deviceName, deviceUid) {
  const workspace = await loadWorkspace(uid);
  return writeDeviceEnrollment(database, {
    companyId: workspace?.companyId, branchId, deviceUid, isActive: true,
    name: cleanText(deviceName, 60) || 'Device', timestamp: serverTimestamp(),
  });
}

export async function setDeviceActive(uid, branchId, deviceUid, isActive) {
  const workspace = await loadWorkspace(uid);
  return writeDeviceEnrollment(database, {
    companyId: workspace?.companyId, branchId, deviceUid, isActive,
    timestamp: serverTimestamp(),
  });
}

export async function deregisterDevice(uid, branchId, deviceUid) {
  await setDeviceActive(uid, branchId, deviceUid, false);
}

// ─── Team management ────────────────────────────────────────────────────────
//
// Accounts are provisioned by the owner (or, for staff, by the branch manager).
// The owner supplies the email and a temporary password; we create the Firebase
// Auth user and then write the three database records that give it a home:
//
//   accounts/{memberUid}                          -> companyId + activeBranchId
//   {companyId}/users/{memberUid}                 -> profile + workspace snapshot
//   {companyId}/branches/{branchId}/users/{uid}   -> branch role
//
// A manager is additionally recorded on the branch as `branchProfile.managerUid`,
// which is what makes a manager's assignment a single, unambiguous pointer.

const TEAM_ROLES = ['manager', 'staff'];

function assertTeamRole(role) {
  if (!TEAM_ROLES.includes(role)) {
    throw new Error('Role must be either "manager" or "staff".');
  }
}

/**
 * Firebase Auth creates a team sign-in first. The three RTDB membership
 * records (and any manager handover) then commit together or not at all.
 */
export async function provisionTeamMember({
  ownerUid, companyId, branchId, memberUid, email, displayName, role, branchName,
}) {
  if (!companyId || !branchId || !memberUid) {
    throw new Error('Company, branch, and member are required.');
  }
  assertTeamRole(role);
  const branch = branchPath(companyId, branchId);
  const timestamp = serverTimestamp();
  const snapshot = await get(ref(database, `${branch}/branchProfile`));
  const profile = snapshot.val() || {};
  const replacedManagerUid = role === 'manager' && profile.managerUid && profile.managerUid !== memberUid
    ? profile.managerUid : null;
  const workspace = {
    companyId,
    branchId,
    branchName: branchName || branchId,
    businessName: branchName || branchId,
    companyName: profile.companyName || '',
    onboardingComplete: true,
    createdAt: timestamp,
  };
  await writeTeamAssignment(database, {
    companyId, branchId, memberUid, actorUid: ownerUid, email: cleanText(email, 160),
    displayName: cleanText(displayName, 80), role, workspace, timestamp, replacedManagerUid,
  });
  return { memberUid, replacedManagerUid, replacedDemoted: Boolean(replacedManagerUid) };
}

export async function removeTeamMember({ companyId, branchId, memberUid, isManager }) {
  if (!companyId || !branchId || !memberUid) {
    throw new Error('Company, branch, and member are required.');
  }
  const branch = branchPath(companyId, branchId);
  const clearManager = isManager
    && (await get(ref(database, `${branch}/branchProfile/managerUid`))).val() === memberUid;
  await writeTeamRemoval(database, { companyId, branchId, memberUid, clearManager });
  return { accountRemoved: true };
}

export async function loadBranchMembers(companyId, branchId) {
  if (!companyId || !branchId) return [];
  const snapshot = await get(ref(database, `${companyId}/branches/${branchId}/users`)).catch(() => null);
  if (!snapshot?.exists()) return [];
  return Object.entries(snapshot.val()).map(([uid, data]) => ({ uid, ...data }));
}
