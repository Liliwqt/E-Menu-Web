"""Chat-only transport. Drafts contain plain prose, never executable instructions."""
import json
import re

import anyio
from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from pydantic_core import from_json

from touchorders_core.observability.privacy import safe_input

# A provider that changes field order simply gets buffered. Don't search arbitrary
# nested JSON or quoted model text for a convincing-looking 'answer' key.
_PROSE = re.compile(
    r'^\s*\{\s*"mode"\s*:\s*"opschat"\s*,\s*"stockIntent"\s*:\s*null\s*,'
    r'\s*"catalogIntent"\s*:\s*null\s*,\s*"orderIntent"\s*:\s*null\s*,'
    r'\s*"answer"\s*:\s*(?=")'
)


def draft_text(snapshot):
    match = _PROSE.match(snapshot)
    if not match or len(snapshot) > 12000:
        return ''
    try:
        text = from_json(snapshot[match.end():], allow_partial='trailing-strings', cache_strings=False)
        # Keep the unfinished word and possible split credentials/phone numbers
        # private. Sensitive or numeric answers wait for full validation/redaction.
        if len(text) > 1600 or re.search(r'[\d@=+<>/\\_]|-----|\b(?:bearer|password|token|secret|pin|api[ -]?key|sk-)', text, re.I):
            return ''
        if safe_input(text) != text.strip():
            return ''
        return re.sub(r'\S+$', '', text).strip()
    except ValueError:
        return ''


def stream_chat(run):
    async def lines():
        # Use the same bounded worker pool as sync FastAPI handlers. Drop stale
        # drafts for a slow reader, never the final envelope. A disconnect must
        # not interrupt the worker's reservation/accounting cleanup.
        sender, receiver = anyio.create_memory_object_stream(4)

        def draft(text):
            try:
                anyio.from_thread.run_sync(sender.send_nowait, {'draft': text})
            except (anyio.WouldBlock, anyio.BrokenResourceError, anyio.ClosedResourceError):
                pass

        async def produce():
            async with sender:
                try:
                    event = {'result': await anyio.to_thread.run_sync(run, draft)}
                except HTTPException as exc:
                    event = {'error': exc.status_code}
                try:
                    await sender.send(event)
                except anyio.BrokenResourceError:
                    pass

        async with anyio.create_task_group() as tasks, receiver:
            tasks.start_soon(produce)
            async for event in receiver:
                yield json.dumps(event, separators=(',', ':')) + '\n'

    return StreamingResponse(lines(), media_type='application/x-ndjson',
                             headers={'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no'})
