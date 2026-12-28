"""Language extraction must not authorize a write or masquerade as a receipt."""
import copy

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from test_ai_endpoint import body, send, setup
from touchorders_core.api.ai_schemas import EXAMPLES, validate_analysis

HINT = dict(operation='add', product='Coffee', size=None, amount=5, unit=None)


@pytest.mark.parametrize('plan', ['premium', 'starter'])
def test_untrusted_intent_is_not_an_action(plan):
    app, service, gateway = setup(plan)
    gateway.result = dict(copy.deepcopy(EXAMPLES['opschat']), stockIntent=HINT,
                          answer='Saved!', recommendation='Saved!', keyPoints=['Saved!'])
    ref = service.db.reference('company-test/branches/branch-test')
    before = copy.deepcopy(ref.get())
    with TestClient(app) as client:
        response = send(client, body('opschat', question='Five more coffees arrived.'))
    assert response.status_code == 200
    result = response.json()['analysis']
    assert result['stockIntent'] == (HINT if plan == 'premium' else None)
    assert 'Saved!' not in response.text
    assert ref.get() == before
    assert 'tools' not in gateway.calls[0]


@pytest.mark.parametrize('invalid', [dict(confirmed=True), dict(adjustmentId='invented'),
                                    dict(branchId='branch-evil'), dict(amount=True),
                                    dict(operation='confirm'), dict(amount=-3), dict(amount=0.4)])
def test_hint_is_bounded_to_untrusted_slots(invalid):
    data = dict(EXAMPLES['opschat'], stockIntent={**HINT, **invalid})
    with pytest.raises(ValidationError):
        validate_analysis('opschat', data)
