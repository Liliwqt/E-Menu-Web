"""Chat accepts conversation before the first sale; only the app can act on hints."""
import copy
import json

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from test_ai_endpoint import body, send, setup
from touchorders_core.api.ai_schemas import EXAMPLES, INTENT_KEYS, OUTPUTS, validate_analysis
from touchorders_core.llm.structured import strict_response_format

BRANCH = "company-test/branches/branch-test"
CREATE = dict(operation="create", product="Latte", category="Drinks", price=40.25,
              available=None, createCategory=True)
ORDER = dict(target="number", number="ABCDEFAB", brief=True)


def chat(**fields):
    return {**copy.deepcopy(EXAMPLES["opschat"]), **fields}


@pytest.mark.parametrize("plan", ["starter", "premium"])
def test_new_branch_conversation_without_sales_uses_model_answer(plan):
    app, service, gateway = setup(plan)
    branch = service.db.reference(BRANCH).get()
    for field in ("analytics", "categories", "inventory", "logs"):
        branch.pop(field)
    turns = [{"role": "user", "text": "test"}, {"role": "assistant", "text": "Hello!"}]
    answer = "Unsa ang ngalan sa imong item?" if plan == "premium" else "Hello, kumusta?"
    gateway.result = chat(answer=answer, keyPoints=[], recommendation="")
    with TestClient(app) as client:
        response = send(client, body("opschat", question="add item" if plan == "premium" else "test",
                                     conversation=turns))
    assert response.status_code == 200, response.text
    result = response.json()["analysis"]
    assert result["answer"] == answer and all(result[k] is None for k in INTENT_KEYS)
    call, = gateway.calls
    payload = json.loads(call["user_prompt"])
    assert payload["conversation"] == turns and payload["context"]["summary"]["totalOrders"] == 0
    assert "exactly:" not in call["system_prompt"]
    assert "one natural clarification" in call["system_prompt"]
    assert call["max_output_tokens"] <= 1000 and "tools" not in call
    if plan == "premium":
        assert payload["context"]["categories"] == [] and "suggest one" in call["system_prompt"]
    else:
        assert "categories" not in payload["context"] and "inventory" not in payload["context"]
        assert "Starter:" in call["system_prompt"] and "Premium:" not in call["system_prompt"]


def test_chat_menu_includes_empty_categories_but_never_reads_orders_or_leaks_private_values(monkeypatch):
    app, service, gateway = setup("premium")
    branch = service.db.reference(BRANCH).get()
    branch["categories"]["New"] = {"_createdBy": "PRIVATE_OWNER"}
    branch["categories"]["password=PRIVATE"] = {}
    branch["categories"]["Drinks"].update({
        "item-PRIVATE": {"name": "Juice", "sizes": {"Large": 0}, "photo": "PRIVATE"},
        "bad": {"name": {"contact": "PRIVATE"}},
        "email": {"name": "PRIVATE@example.com"},
    })
    branch["inventory"]["Drinks"]["coffee"]["unit"] = "cups"
    branch["analytics"]["products"]["coffee"]["name"] = "PRIVATE_HISTORICAL"
    ref = service.db.reference
    paths = []

    def traced(path=""):
        paths.append(path)
        return ref(path)

    monkeypatch.setattr(service.db, "reference", traced)
    with TestClient(app) as client:
        response = send(client, body("opschat", question="Is my latest order paid?"))
    assert response.status_code == 200, response.text
    # Background retention checks the root independently of chat.
    assert not any(path.endswith("/logs") or path.startswith("premiumInsights/") for path in paths)
    raw = gateway.calls[0]["user_prompt"]
    assert not any(value in raw for value in ["PRIVATE", "CANARY", "company-test", "branch-test", "1234"])
    context = json.loads(raw)["context"]
    assert context["categories"] == ["Drinks", "New"]
    assert context["inventory"] == [
        dict(category="Drinks", name="Coffee", size="Medium", unit="cups", stock=10),
        dict(category="Drinks", name="Juice", size="Large", unit=None, stock=None),
    ]
    assert context["contextTruncated"]


def test_chat_limits_large_menus_without_dropping_totals():
    app, service, gateway = setup("premium")
    service.db.reference(BRANCH + "/categories").set({
        f"Category {i}": {"key": {"name": "N" * 120, "sizes": {"X" * 80: 0}}} for i in range(100)
    })
    with TestClient(app) as client:
        response = send(client, body("opschat", question="test"))
    assert response.status_code == 200 and response.json()["contextTruncated"]
    payload = gateway.calls[0]["user_prompt"]
    context = json.loads(payload)["context"]
    assert 0 < len(context["categories"]) <= 24 and 0 < len(context["inventory"]) <= 24
    assert context["summary"]["totalOrders"] == 24 and len(payload) < 13000


@pytest.mark.parametrize("plan", ["premium", "starter"])
@pytest.mark.parametrize("key,hint,question", [
    ("catalogIntent", CREATE, "Add Latte at 40.25 under a new Drinks category"),
    ("orderIntent", ORDER, "How much was order #abcdefab?"),
])
def test_intent_is_plan_gated_and_cannot_claim_execution(plan, key, hint, question):
    app, service, gateway = setup(plan)
    before = copy.deepcopy(service.db.reference(BRANCH).get())
    gateway.result = chat(**{key: hint}, answer="Saved!", recommendation="Saved!", keyPoints=["Saved!"])
    with TestClient(app) as client:
        response = send(client, body("opschat", question=question))
    assert response.status_code == 200 and "Saved!" not in response.text
    assert response.json()["analysis"][key] == (hint if plan == "premium" else None)
    assert service.db.reference(BRANCH).get() == before


def test_order_number_must_come_from_user_not_assistant():
    app, _, gateway = setup("premium")
    gateway.result = chat(orderIntent=ORDER)
    with TestClient(app) as client:
        response = send(client, body("opschat", question="status?", conversation=[
            {"role": "assistant", "text": "#ABCDEFAB"}]))
    assert response.status_code == 503 and "ABCDEFAB" not in response.text
    assert len(gateway.calls) == 1 and not app.state.ai_runtime.completed


@pytest.mark.parametrize("invalid", [
    {"category": None}, {"category": " "}, {"category": "a/b"}, {"category": "__proto__"},
    {"price": None}, {"price": True}, {"price": -1}, {"price": 0.001}, {"price": 1_000_001},
    {"product": ""}, {"product": " x"}, {"product": "a" * 121}, {"itemId": "123"},
    {"confirmed": True}, {"adjustmentId": "123"}, {"createCategory": "yes"}, {"available": False},
    {"operation": "price"}, {"operation": "lookup", "createCategory": False},
    {"operation": "availability", "createCategory": False, "price": None},
])
def test_incomplete_or_unauthorized_catalog_hints_are_rejected(invalid):
    with pytest.raises(ValidationError):
        validate_analysis("opschat", chat(catalogIntent={**CREATE, **invalid}))


@pytest.mark.parametrize("invalid", [
    {"target": "cancel"}, {"target": "latest"}, {"number": None}, {"brief": 1},
    {"number": "not-an-order"}, {"number": "a/b1"}, {"branchId": "123"}, {"paid": True},
])
def test_invalid_order_requests_cannot_cross_boundary(invalid):
    with pytest.raises(ValidationError):
        validate_analysis("opschat", chat(orderIntent={**ORDER, **invalid}))


def test_one_hint_max_and_old_stock_only_responses_remain_valid():
    with pytest.raises(ValidationError):
        validate_analysis("opschat", chat(orderIntent=ORDER, catalogIntent=CREATE))
    legacy = chat()
    del legacy["catalogIntent"], legacy["orderIntent"]
    assert validate_analysis("opschat", legacy) == chat()


def test_provider_schema_is_closed_required_nullable_and_has_no_unsupported_conditionals():
    schema = strict_response_format(OUTPUTS["opschat"])["json_schema"]["schema"]
    raw = json.dumps(schema)
    for keyword in ("oneOf", "if", "then", "default", "minLength", "maxLength", "const"):
        assert f'"{keyword}":' not in raw
    for obj in [schema, *schema["$defs"].values()]:
        assert obj["type"] == "object" and obj["additionalProperties"] is False
        assert set(obj["required"]) == set(obj["properties"])
    for key in INTENT_KEYS:
        assert {"type": "null"} in schema["properties"][key]["anyOf"]
