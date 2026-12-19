"""Synthetic membership policy fixtures, without a network or identity provider."""
import pytest

from touchorders_core.api.branch_membership import active_branch_role, snapshot_value


C, B, U = "company-synthetic", "branch-main", "team-member"


def membership(role="manager"):
    company = {
        "companyProfile": {"ownerUids": {"owner": True}},
        "users": {
            "owner": {"uid": "owner", "branchIds": {"branch-other": True}},
            U: {"uid": U, "companyId": C, "branchIds": {B: True}},
        },
        "branches": {
            B: {
                "branchProfile": {"managerUid": U},
                "users": {U: {"uid": U, "role": role}},
            },
        },
    }
    return company, company["users"][U], company["branches"][B]


def role_at(company, uid=U):
    return active_branch_role(
        lambda path: snapshot_value({C: company}, path), uid=uid, company=C, branch=B,
    )


def test_owner_authority_is_company_wide_but_still_requires_active_membership():
    company, _, branch = membership()
    branch["users"]["owner"] = {"role": "staff", "isActive": False}
    assert role_at(company, "owner") == "owner"
    company["users"]["owner"]["isActive"] = False
    assert role_at(company, "owner") is None


@pytest.mark.parametrize("role", ["manager", "staff"])
def test_current_delegated_roles_and_legacy_membership_without_optional_index(role):
    company, member, _ = membership(role)
    assert role_at(company) == role
    member.pop("branchIds")
    assert role_at(company) == role


@pytest.mark.parametrize("and_then", [
    "company-disabled", "company-missing", "company-mismatch", "branch-disabled",
    "branch-missing", "branch-malformed", "reassigned", "manager-replaced", "owner-label-only",
])
def test_only_consistent_current_roles_have_authority(and_then):
    company, member, branch = membership()
    roster = branch["users"][U]
    if and_then == "company-disabled":
        member["isActive"] = False
    elif and_then == "company-missing":
        company["users"].pop(U)
    elif and_then == "company-mismatch":
        member["companyId"] = "company-other"
    elif and_then == "branch-disabled":
        roster["isActive"] = False
    elif and_then == "branch-missing":
        branch["users"].pop(U)
    elif and_then == "branch-malformed":
        branch["users"][U] = True
    elif and_then == "reassigned":
        member["branchIds"] = {"branch-other": True}
    elif and_then == "manager-replaced":
        branch["branchProfile"]["managerUid"] = "next-manager"
    else:
        roster["role"] = "owner"
    assert role_at(company) is None
