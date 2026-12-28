"""Transactional staff stock adjustments with audit and retry protection."""
from __future__ import annotations

import hashlib
import json

from fastapi import HTTPException

from touchorders_core.api import assistant_stock
from touchorders_core.api.assistant_stock import MAX_STOCK, StockTarget
from touchorders_core.api.branch_membership import active_branch_role, snapshot_value
from touchorders_core.api.lifecycle import assert_open, utc_ms
from touchorders_core.api.orders import _stock


def _authorize(root, uid, company_id, branch_id, now, *, assistant=False):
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
    if assistant and (role not in {"owner", "manager"} or entitlement["plan"] != "premium"):
        raise HTTPException(403, "The inventory assistant requires an owner or manager on a Premium branch")
    return branch


def _adjustment_key(uid, adjustment_id):
    return hashlib.sha256(f"{uid}\0{adjustment_id}".encode()).hexdigest()


def _commit(branch, mutations, *, uid, now, key, fingerprint, mode, note):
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
            "userId": uid, "note": note, "timestamp": now,
        }
        history.setdefault(line.history_key, {})[key] = entry
        audit.append({"categoryId": line.categoryId, "itemId": line.itemId, "size": line.size, **entry})

    # This server-written node is distinct from the legacy dashboard history
    # that old clients can write. It is removed with the branch.
    branch.setdefault("stockAdjustments", {})[key] = {
        "intent": fingerprint, "mode": mode, "changes": audit,
    }


class _ReadOnly(Exception):
    """Abort a lookup transaction before the SDK sends a root PUT."""


class FirebaseStockService:
    def __init__(self, db, *, clock=utc_ms):
        self.db, self.clock = db, clock

    def adjust(self, *, uid, body):
        company, branch_id = body.companyId, body.branchId
        changes = sorted(body.changes, key=lambda line: (line.categoryId, line.itemId, line.size))
        key = _adjustment_key(uid, body.adjustmentId)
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

            _commit(branch, mutations, uid=uid, now=now, key=key, fingerprint=fingerprint,
                    mode=body.mode, note=body.note)
            outcome.update(adjustmentId=str(body.adjustmentId), duplicate=False)
            return root

        self.db.reference().transaction(apply)
        return outcome

    def _assistant(self, uid, body, operation, *, read_only=False):
        outcome = {}

        def apply(root):
            outcome.clear()
            now = self.clock()
            branch = _authorize(root or {}, uid, body.companyId, body.branchId, now, assistant=True)
            outcome.update(operation(branch, uid, body, now))
            if read_only:
                raise _ReadOnly
            return root

        try:
            self.db.reference().transaction(apply)
        except _ReadOnly:
            pass
        return outcome

    def preview(self, *, uid, body):
        return self._assistant(uid, body, assistant_stock.preview, read_only=body.operation == "lookup")

    def cancel(self, *, uid, body):
        def cancel_pending(branch, uid, body, now):
            assistant_stock.consume(branch, uid, body, now)
            return {"adjustmentId": str(body.adjustmentId), "cancelled": True}

        return self._assistant(uid, body, cancel_pending)

    def confirm(self, *, uid, body):
        if getattr(body, "confirmed", None) is not True:
            raise HTTPException(422, "Explicit confirmation is required")

        def commit_pending(branch, uid, body, now):
            key = _adjustment_key(uid, body.adjustmentId)
            existing = (branch.get("stockAdjustments") or {}).get(key)
            if existing is not None:
                # Use only an assistant receipt, never a manual adjustment with a caller-chosen ID.
                if not existing["intent"].startswith("assistant:v1:"):
                    raise HTTPException(409, "This stock save ID belongs to a different adjustment")
                entry = existing["changes"][0]
                return {"adjustmentId": str(body.adjustmentId), "duplicate": True,
                        "before": entry["previousStock"], "after": entry["newStock"]}

            row = assistant_stock.consume(branch, uid, body, now)
            target = StockTarget(**row["target"])
            observed, version, sizes, record = assistant_stock.observe(branch, target)
            if version != row["version"]:
                raise HTTPException(409, "The item or stock changed. Request a new preview.")
            before, after = observed["before"], row["after"]
            fingerprint = "assistant:v1:" + hashlib.sha256(json.dumps(row, sort_keys=True).encode()).hexdigest()
            _commit(branch, [(target, sizes, record, before, after)], uid=uid, now=now, key=key,
                    fingerprint=fingerprint, mode="restock" if row["operation"] == "add" else "recount",
                    note=f"Inventory assistant: {row['operation']}")
            return {"adjustmentId": str(body.adjustmentId), "duplicate": False, "before": before, "after": after}

        return self._assistant(uid, body, commit_pending)
