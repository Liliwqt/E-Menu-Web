"""Transactional staff stock adjustments with audit and retry protection."""
from __future__ import annotations

import hashlib
import json

from fastapi import HTTPException

from touchorders_core.api.branch_membership import active_branch_role, snapshot_value
from touchorders_core.api.lifecycle import assert_open, utc_ms
from touchorders_core.api.orders import _stock

MAX_STOCK = 1_000_000


def _authorize(root, uid, company_id, branch_id, now):
    business = root.get(company_id) or {}
    branch = (business.get("branches") or {}).get(branch_id) or {}
    profile = branch.get("branchProfile")
    role = active_branch_role(
        lambda path: snapshot_value(root, path), uid=uid, company=company_id, branch=branch_id,
    )
    if not isinstance(profile, dict) or not profile or role is None:
        raise HTTPException(403, "Stock adjustments require access to this branch")
    tombstones = (root.get("deletionTombstones") or {}).get(company_id) or {}
    if (root.get("lifecycleMaintenance") or {}).get("enabled") is True or branch_id in tombstones or "_business" in tombstones:
        raise HTTPException(403, "Branch closure or maintenance is in progress")
    assert_open(business)
    assert_open(branch)
    entitlement = ((root.get("billingEntitlements") or {}).get(company_id) or {}).get(branch_id) or {}
    period_end = entitlement.get("periodEndAt")
    if (
        entitlement.get("plan") not in {"basic", "starter", "premium"}
        or entitlement.get("subscriptionStatus") not in {"active", "trialing"}
        or type(period_end) not in {int, float} or not period_end > now
    ):
        raise HTTPException(403, "An active branch plan is required to adjust stock")
    return branch


class FirebaseStockService:
    def __init__(self, db, *, clock=utc_ms):
        self.db, self.clock = db, clock

    def adjust(self, *, uid, body):
        company, branch_id = body.companyId, body.branchId
        changes = sorted(body.changes, key=lambda line: (line.categoryId, line.itemId, line.size))
        key = hashlib.sha256(f"{uid}\0{body.adjustmentId}".encode()).hexdigest()
        encoded = json.dumps({
            "mode": body.mode, "note": body.note,
            "changes": [line.model_dump() for line in changes],
        }, sort_keys=True, separators=(",", ":")).encode()
        fingerprint = "v1:" + hashlib.sha256(encoded).hexdigest()
        outcome = {}

        def apply(root):
            # All checks and mutations use the same snapshot, including any
            # concurrent sale, membership/lifecycle change, or catalog update.
            outcome.clear()
            root = root or {}
            now = self.clock()
            branch = _authorize(root, uid, company, branch_id, now)
            existing = (branch.get("stockAdjustments") or {}).get(key)
            if existing is not None:
                if existing.get("intent") != fingerprint:
                    raise HTTPException(409, "This stock save ID belongs to a different adjustment")
                outcome.update(adjustmentId=str(body.adjustmentId), duplicate=True)
                return root

            inventory = branch.get("inventory") or {}
            categories = branch.get("categories") or {}
            mutations = []
            for line in changes:
                menu_item = (categories.get(line.categoryId) or {}).get(line.itemId)
                inv_item = (inventory.get(line.categoryId) or {}).get(line.itemId) or {}
                sizes = inv_item.get("sizes") or {}
                record = sizes.get(line.size)
                if not isinstance(menu_item, dict) or record is None:
                    raise HTTPException(409, "This inventory entry changed. Reopen the item and check stock.")
                if isinstance(record, dict):
                    previous = _stock(record.get("stock", record.get("currentStock")))
                else:
                    previous = _stock(record)
                if body.mode == "recount" and previous != line.expectedStock:
                    raise HTTPException(409, "Stock changed while you were counting. Reopen the item and count again.")
                next_stock = previous + line.amount if body.mode == "restock" else line.amount
                if not 0 <= next_stock <= MAX_STOCK:
                    raise HTTPException(409, "Updated stock exceeds the allowed range")
                mutations.append((line, sizes, record, previous, next_stock))

            # First validate every requested size, then commit all counts and history.
            audit = []
            history = branch.setdefault("inventoryHistory", {})
            for line, sizes, record, before, after in mutations:
                # Keep inventory metadata, including the QR reservation generation ID.
                sizes[line.size] = {
                    **(record if isinstance(record, dict) else {}),
                    "stock": after, "currentStock": after, "lastUpdated": now, "lastModifiedBy": uid,
                }
                entry = {
                    "type": "increase" if after > before else "decrease",
                    "quantity": abs(after - before), "previousStock": before, "newStock": after,
                    "userId": uid, "note": body.note, "timestamp": now,
                }
                history.setdefault(line.history_key, {})[key] = entry
                audit.append({"categoryId": line.categoryId, "itemId": line.itemId, "size": line.size, **entry})

            # This server-written node is distinct from the legacy dashboard history
            # that old clients can write. It is removed with the branch.
            branch.setdefault("stockAdjustments", {})[key] = {
                "intent": fingerprint, "mode": body.mode, "changes": audit,
            }
            outcome.update(adjustmentId=str(body.adjustmentId), duplicate=False)
            return root

        self.db.reference().transaction(apply)
        return outcome
