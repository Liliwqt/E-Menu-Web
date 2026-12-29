"""Exercise opt-in chat with the actual SDK over an in-process SSE transport."""
import json

import httpx
import pytest
from fastapi.testclient import TestClient

from test_ai_conversation import CREATE, chat
from test_ai_endpoint import body, send, setup
from test_ai_response_contract import provider_app
from touchorders_core.api.ai_stream import draft_text


def stream(client, data):
    response = client.post('/api/ai/analysis', json=data, headers={
        'Authorization': 'Bearer owner', 'Accept': 'application/x-ndjson',
    })
    assert response.headers['cache-control'] == 'no-store'
    assert response.headers['content-type'].startswith('application/x-ndjson')
    return [json.loads(line) for line in response.iter_lines()]


def provider_stream(result, *, finish='stop', revoke=False):
    app, service, provider, calls = provider_app('opschat')

    def transport(request):
        calls.append(json.loads(request.content))
        if revoke:
            service.db.reference('billingEntitlements/company-test/branch-test/subscriptionStatus').set('cancelled')
        raw = dict(id='chatcmpl-local', object='chat.completion.chunk', created=1, model='gpt-6-luna')
        text = json.dumps(result)
        frames = [dict(raw, choices=[dict(index=0, finish_reason=None, delta=dict(content=text[i:i+4]))])
                  for i in range(0, len(text), 4)]
        frames.append(dict(raw, choices=[dict(index=0, finish_reason=finish, delta={})]))
        frames.append(dict(raw, choices=[], usage=dict(prompt_tokens=80, completion_tokens=25, total_tokens=105)))
        return httpx.Response(200, headers={'content-type': 'text/event-stream'},
                              text=''.join('data: ' + json.dumps(f) + '\n\n' for f in frames) + 'data: [DONE]\n\n')

    provider._client._client.close()
    provider._client._client = httpx.Client(transport=httpx.MockTransport(transport))
    return app, provider, calls


def test_chat_progress_then_verified_result_and_cached_replay(monkeypatch):
    from touchorders_core.api.routes import ai
    logs = []
    monkeypatch.setattr(ai.logger, 'info', lambda event, **fields: logs.append((event, fields)))
    answer = 'Hello there, what can I help you with today?'
    app, provider, calls = provider_stream(chat(answer=answer))
    data = body('opschat', question='hello')
    try:
        with TestClient(app) as client:
            *progress, final = stream(client, data)
            assert len(progress) >= 2
            assert all(list(p) == ['draft'] and answer.startswith(p['draft']) for p in progress)
            assert final['result']['analysis']['answer'] == answer
            assert stream(client, data) == [{'result': {**final['result'], 'fromCache': True}}]
        call, = calls
        assert call['stream'] and call['stream_options']['include_usage'] and not call['store']
        fields = next(fields for event, fields in logs if event == 'ai_completed')
        assert (fields['input_tokens'], fields['output_tokens']) == (80, 25)
        marks = fields['milestones_ms']
        assert marks['provider_start_ms'] <= marks['first_content_ms'] <= marks['first_draft_ms'] <= marks['provider_end_ms'] <= fields['duration_ms']
        assert answer not in str(logs)
    finally:
        provider._client.close()


def test_proposal_has_no_draft_or_receipt_claim():
    app, provider, calls = provider_stream(chat(answer='Saved your item!', catalogIntent=CREATE))
    try:
        with TestClient(app) as client:
            event, = stream(client, body('opschat', question='create Latte'))
        assert event['result']['analysis']['catalogIntent'] == CREATE
        assert 'Saved' not in str(event) and len(calls) == 1
    finally:
        provider._client.close()


@pytest.mark.parametrize('options,code', [({'finish': 'length'}, 503), ({'revoke': True}, 403)])
def test_chat_failure_has_no_result_or_paid_retry(options, code):
    app, provider, calls = provider_stream(chat(answer='Hello there, how can I help you?'), **options)
    try:
        with TestClient(app) as client:
            *progress, last = stream(client, body('opschat', question='hello'))
        assert last == {'error': code} and len(calls) == 1
        assert not progress if code == 403 else all('draft' in p for p in progress)
    finally:
        provider._client.close()


@pytest.mark.parametrize('unsafe', ['sk-secretvalue', 'password: test', '+63 917 000 0000', 'a@b.com', 'Bearer xyz', '<script>'])
def test_incomplete_contacts_and_secrets_do_not_leak(unsafe):
    text = json.dumps(chat(answer='Please avoid ' + unsafe + ' in chat.'))
    for i in range(len(text)):
        assert draft_text(text[:i]) in ('', 'Please', 'Please avoid')


def test_item_reference_only_uses_fresh_display_labels_and_is_bound_to_request():
    app, _, gateway = setup('premium')
    ref = {'product': 'Coffee', 'category': 'Drinks'}
    data = body('opschat', question='make it available', itemReference=ref)
    with TestClient(app) as client:
        assert send(client, data).status_code == 200
        assert json.loads(gateway.calls[-1]['user_prompt'])['context']['itemReference'] == ref
        stale = {'product': 'PRIVATE_CANARY', 'category': 'Drinks'}
        assert send(client, dict(data, itemReference=stale)).status_code == 409
        assert send(client, body('opschat', question='make it available', itemReference=stale)).status_code == 200
        assert 'PRIVATE_CANARY' not in gateway.calls[-1]['user_prompt']
        assert send(client, dict(data, itemReference=dict(ref, amount=3))).status_code == 422
