"""Operator-only billing projection. Never fetch whole businesses or AI request bodies."""
from __future__ import annotations

import re
import time
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from zoneinfo import ZoneInfoNotFoundError

from touchorders_core.api.admin_changes import eligibility, revision
from touchorders_core.api.branch_membership import active_branch_role, valid_member_uid
from touchorders_core.billing import AI_ALLOWANCE, PRICES_PHP, current_period_start


def _map(value):
    return value if isinstance(value, dict) else {}


def _name(value, fallback):
    return value.strip()[:100] if isinstance(value, str) and value.strip() else fallback


def _rate(raw):
    # A planning assumption, not an OpenAI invoice. Missing pricing must not mean free.
    try:
        rate = Decimal(raw)
        if rate.is_finite() and 0 < rate <= 1_000_000:
            return rate
    except (InvalidOperation, ValueError, TypeError):
        pass
    return None


def _history(audit):
    result = []
    for company, branches in _map(audit).items():
        for branch, events in _map(branches).items():
            for event in _map(events).values():
                row = _map(event)
                if row.get('action') not in ('subscription_cancelled', 'admin_payment', 'admin_extendTrial'):
                    continue
                if (type(row.get('at')) is not int or not 0 < row['at'] < 253402300800000
                        or not valid_member_uid(row.get('actorUid'))):
                    continue
                event = {'companyId': company, 'branchId': branch, 'action': row['action'],
                         'actorUid': row['actorUid'], 'at': row['at']}
                if isinstance(row.get('plan'), str) and row['plan'] in PRICES_PHP:
                    event['plan'] = row['plan']
                for field in ('periodEndAt', 'amountPhp', 'days'):
                    if type(row.get(field)) is int and 0 < row[field] < 253402300800000:
                        event[field] = row[field]
                result.append(event)
    return sorted(result, key=lambda row: row['at'], reverse=True)[:100]


class SubscriberAdmin:
    def __init__(self, db, operator_uid: str, cost_per_request: str = '', *, clock=None):
        self.db = db
        self.operator_uid = operator_uid.strip()
        self.rate = _rate(cost_per_request)
        self.clock = clock or (lambda: int(time.time() * 1000))

    def allows(self, uid: str) -> bool:
        return bool(valid_member_uid(uid) and re.fullmatch(r'[A-Za-z0-9_-]{1,128}', self.operator_uid)
                    and uid == self.operator_uid)

    def _get(self, path):
        return self.db.reference(path).get()

    def _keys(self, path, prefix):
        return sorted(k for k in _map(self.db.reference(path).get(shallow=True))
                      if re.fullmatch(prefix + r'-[a-z0-9-]+', k))

    def _usage(self, company, branch, bill, profile, now):
        try:
            window = current_period_start(bill, now, profile.get('timezone') or 'Asia/Manila')
        except (ValueError, TypeError, OverflowError, OSError, ZoneInfoNotFoundError):
            return None, None
        count = self._get(f'aiUsage/{company}/{branch}/{window}/count')
        if count is None:
            count = 0
        if type(count) is not int or not 0 <= count <= 1_000_000:
            return None, None
        estimate = None
        if self.rate is not None:
            estimate = float((self.rate * count).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP))
        return count, estimate

    def _company(self, company, bills, tombstones, now, maintenance):
        business = _map(self._get(f'{company}/companyProfile'))
        state = self._get(f'{company}/lifecycle')
        closed = (maintenance or business.get('companyId') != company or '_business' in tombstones
                  or (state is not None and not isinstance(state, dict))
                  or _map(state).get('status', 'active') != 'active'
                  or _map(state).get('billingBlocked', False) is not False)
        rows = []
        for branch in self._keys(f'{company}/branches', 'branch'):
            path = f'{company}/branches/{branch}'
            profile = _map(self._get(f'{path}/branchProfile'))
            lifecycle = self._get(f'{path}/lifecycle')
            if lifecycle is None:
                lifecycle = {}
            bill = _map(bills.get(branch))
            can_pay, can_extend = eligibility(company, branch, profile, bill, lifecycle, now)
            if (not can_pay or closed or branch in tombstones
                    or active_branch_role(self._get, uid=profile.get('ownerUid'), company=company,
                                          branch=branch) != 'owner'):
                can_pay = can_extend = False
            plan = bill.get('plan') if bill.get('plan') in tuple(PRICES_PHP) else None
            end = bill.get('periodEndAt')
            if type(end) is not int or not 0 < end < 253402300800000:
                end = None
            if not bill:
                status = 'missing'
            elif not can_pay or not end:
                status = 'blocked'
            elif bill.get('subscriptionStatus') == 'cancelled':
                status = 'cancelled'
            elif end <= now:
                status = 'expired'
            else:
                status = bill['subscriptionStatus']
            used = cost = None
            if status in ('active', 'trialing') and plan in AI_ALLOWANCE:
                used, cost = self._usage(company, branch, bill, profile, now)
            rows.append({
                'companyId': company, 'companyName': _name(business.get('companyName'), company),
                'branchId': branch, 'branchName': _name(profile.get('branchName'), branch),
                'plan': plan, 'status': status, 'periodEndAt': end,
                'revision': revision(bill, _map(lifecycle)), 'canPay': can_pay, 'canExtend': can_extend,
                'aiUsed': used, 'aiLimit': AI_ALLOWANCE.get(plan, 0), 'aiCostPhp': cost,
            })
        return rows

    def report(self):
        now = self.clock()
        companies = self._keys('/', 'company')
        bills = _map(self._get('billingEntitlements'))
        tombstones = _map(self._get('deletionTombstones'))
        maintenance = self._get('lifecycleMaintenance/enabled') is True

        def load(company):
            return self._company(company, _map(bills.get(company)), _map(tombstones.get(company)), now, maintenance)

        with ThreadPoolExecutor(max_workers=4) as pool:
            rows = [row for branches in pool.map(load, companies) for row in branches]
        return {
            'asOf': now, 'prices': PRICES_PHP, 'companyCount': len(companies),
            'mrrPhp': sum(PRICES_PHP[r['plan']] for r in rows if r['status'] == 'active'),
            'rows': rows, 'activity': _history(self._get('lifecycleAudit')),
        }
