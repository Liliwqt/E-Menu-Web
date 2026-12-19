"""Canonical branch roles shared by privileged backend entry points."""
from __future__ import annotations

import re
from collections.abc import Callable
from typing import Literal, TypeGuard

BranchRole = Literal["owner", "manager", "staff"]
_UID = re.compile(r"[^.#$\[\]/\\?%\s\x00-\x1f\x7f]{1,128}")


def valid_member_uid(uid: object) -> TypeGuard[str]:
    """Keep the scoped reads on a single Firebase key."""
    return isinstance(uid, str) and _UID.fullmatch(uid) is not None


def snapshot_value(snapshot: object, path: str) -> object:
    """Use the same policy with a transaction snapshot or scoped RTDB reads."""
    for segment in path.split("/"):
        snapshot = snapshot.get(segment) if isinstance(snapshot, dict) else None
    return snapshot


def _active(member: object, uid: str) -> TypeGuard[dict]:
    if not isinstance(member, dict) or not member or member.get("uid", uid) != uid:
        return False
    # Older active roster records omit the flag. Explicit false or malformed
    # values always disable the grant.
    enabled = member.get("isActive")
    return enabled is None or enabled is True


def active_branch_role(
    read: Callable[[str], object], *, uid: str, company: str, branch: str
) -> BranchRole | None:
    """Check current membership; the caller still enforces feature policies.

    Owners are company-wide. A delegated team's scope comes from its company
    membership and branch roster, plus the branch's current manager pointer.
    The account's active-branch preference is not an authorization grant.
    """
    if not valid_member_uid(uid):
        return None
    member = read(f"{company}/users/{uid}")
    if not _active(member, uid) or member.get("companyId", company) != company:
        return None
    if read(f"{company}/companyProfile/ownerUids/{uid}") is True:
        return "owner"

    # Some older workspaces don't have this index. If populated, it must agree
    # with the selected branch: an old branch row cannot outlive reassignment.
    assigned_branches = member.get("branchIds")
    if assigned_branches is not None and (
        not isinstance(assigned_branches, dict) or assigned_branches.get(branch) is not True
    ):
        return None
    scope = f"{company}/branches/{branch}"
    roster = read(f"{scope}/users/{uid}")
    if not _active(roster, uid):
        return None
    role = roster.get("role")
    if role == "staff":
        return "staff"
    if role == "manager" and read(f"{scope}/branchProfile/managerUid") == uid:
        return "manager"
    return None
