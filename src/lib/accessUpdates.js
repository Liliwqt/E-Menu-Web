import { ref, update } from 'firebase/database';

function branchScope(companyId, branchId) {
  if (!/^company-[a-z0-9-]+$/.test(companyId) || !/^branch-[a-z0-9-]+$/.test(branchId)) {
    throw new Error('A valid company and branch are required.');
  }
  return `${companyId}/branches/${branchId}`;
}

function checkUid(uid) {
  if (typeof uid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) {
    throw new Error('Enter a valid device or account ID.');
  }
}

/**
 * The anonymous client discovers its branch from the root pointer; the branch
 * roster gives the manager its device list. Both must agree before access.
 * Write the two authoritative records in one multi-location update, not a
 * series of toggles (and do not depend on legacy informational copies).
 */
export function writeDeviceEnrollment(db, { companyId, branchId, deviceUid, isActive, name, timestamp }) {
  const branch = branchScope(companyId, branchId);
  checkUid(deviceUid);
  if (typeof isActive !== 'boolean') throw new Error('Select whether the device is active.');
  const device = `${branch}/kiosks/${deviceUid}`;
  const pointer = `kioskEnrollments/${deviceUid}`;
  const changes = {
    [`${device}/isActive`]: isActive,
    [`${device}/lastActiveAt`]: timestamp,
    [`${pointer}/companyId`]: companyId,
    [`${pointer}/branchId`]: branchId,
    [`${pointer}/isActive`]: isActive,
    [`${pointer}/updatedAt`]: timestamp,
  };
  if (name !== undefined) {
    changes[`${device}/kioskUid`] = deviceUid;
    changes[`${device}/name`] = name;
    changes[`${device}/registeredAt`] = timestamp;
  }
  return update(ref(db), changes);
}

export function writeTeamAssignment(db, {
  companyId, branchId, memberUid, actorUid, email, displayName, role,
  workspace, timestamp, replacedManagerUid,
}) {
  const branch = branchScope(companyId, branchId);
  checkUid(memberUid);
  if (role !== 'manager' && role !== 'staff') throw new Error('Select a team role.');
  const changes = {
    [`${branch}/users/${memberUid}`]: {
      uid: memberUid, email, role, addedBy: actorUid || '', addedAt: timestamp,
    },
    [`${companyId}/users/${memberUid}`]: {
      uid: memberUid, email, displayName, companyId, companyRole: role, role,
      branchIds: { [branchId]: true }, workspace, createdAt: timestamp, updatedAt: timestamp,
    },
    [`accounts/${memberUid}`]: { uid: memberUid, companyId, activeBranchId: branchId, role, updatedAt: timestamp },
  };
  if (role === 'manager') {
    changes[`${branch}/branchProfile/managerUid`] = memberUid;
    if (replacedManagerUid && replacedManagerUid !== memberUid) {
      checkUid(replacedManagerUid);
      const oldBranchUser = `${branch}/users/${replacedManagerUid}`;
      const oldCompanyUser = `${companyId}/users/${replacedManagerUid}`;
      const oldAccount = `accounts/${replacedManagerUid}`;
      Object.assign(changes, {
        [`${oldBranchUser}/role`]: 'staff',
        [`${oldBranchUser}/updatedAt`]: timestamp,
        [`${oldCompanyUser}/role`]: 'staff',
        [`${oldCompanyUser}/companyRole`]: 'staff',
        [`${oldCompanyUser}/updatedAt`]: timestamp,
        [`${oldAccount}/role`]: 'staff',
        [`${oldAccount}/updatedAt`]: timestamp,
      });
    }
  }
  return update(ref(db), changes);
}

export function writeTeamRemoval(db, { companyId, branchId, memberUid, clearManager }) {
  const branch = branchScope(companyId, branchId);
  checkUid(memberUid);
  const changes = {
    [`${branch}/users/${memberUid}`]: null,
    [`${companyId}/users/${memberUid}`]: null,
    [`accounts/${memberUid}`]: null,
  };
  if (clearManager) changes[`${branch}/branchProfile/managerUid`] = null;
  return update(ref(db), changes);
}
