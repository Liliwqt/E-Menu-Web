"""The LLM Gateway (§14): the single OpenAI chokepoint (P4).

This is the only module permitted to import the OpenAI SDK, and it never exposes a free-form
completion path (§14.5) — every call is a strict Structured Output against a Pydantic schema, with
budget gating, response caching, numeric-echo validation (A-4), and a per-agent circuit breaker.
Token/cost accounting is observable via OpenAI's own platform usage dashboard and the in-process
metrics counters; the backend deliberately persists nothing. ``FakeLLMClient`` provides canned
structured outputs so the whole system is testable and demoable without a network or an API key.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Protocol

from pydantic import BaseModel, ValidationError

from touchorders_core.domain.enums import AgentName
from touchorders_core.llm.budget import BudgetStatus, BudgetTracker, DailyBudget
from touchorders_core.llm.cache import ResponseCache
from touchorders_core.llm.structured import strict_response_format
from touchorders_core.observability.metrics import MetricsRegistry, get_metrics

ReadToolRunner = Callable[[str, dict[str, Any]], dict[str, Any]]


def canonical_json(payload: dict[str, Any]) -> str:
    """Deterministic JSON used for request hashing and prompt assembly."""

    return json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str)


class NumericEchoViolation(RuntimeError):
    """Output contained a designated numeric value not present in the input bundle (A-4)."""


class OutputRejected(RuntimeError):
    """A response failed schema or post-validation after the single corrective re-prompt (§14.4)."""


class InvalidResponse(ValueError):
    """A provider response cannot be consumed; retain only a fixed safe reason."""

    def __init__(self, reason: str, *, input_tokens: int = 0, output_tokens: int = 0):
        self.reason = reason if reason in {
            "truncated", "filtered", "refused", "invalid_json", "empty", "incomplete"
        } else "incomplete"
        self.input_tokens = input_tokens
        self.output_tokens = output_tokens
        super().__init__(self.reason)


def failed_before_transmission(exc: BaseException) -> bool:
    """Only a failed connection attempt proves the provider received no request."""
    from httpx import ConnectError

    current = exc
    for _ in range(6):
        if isinstance(current, ConnectError):
            return True
        if current.__cause__ is None:
            break
        current = current.__cause__
    return False


def describe_transport_failure(exc: BaseException, *, max_depth: int = 6) -> str:
    """Classify a bounded, cycle-safe cause chain without exposing its values."""
    import ssl
    import socket
    chain = []
    seen = set()
    current = exc
    while current is not None and len(chain) < max_depth and id(current) not in seen:
        seen.add(id(current))
        chain.append(current)
        current = current.__cause__ or (current.__context__ if len(chain) == 1 else None)
    for item in reversed(chain):
        name = type(item).__name__
        if name == 'LocalProtocolError':
            return 'invalid_header'
        if isinstance(item, (ssl.SSLError, ssl.CertificateError)):
            return 'tls'
        if isinstance(item, socket.gaierror) or getattr(item, 'errno', None) == -2:
            return 'dns'
        if isinstance(item, OSError):
            if item.errno == 101:
                return 'network_unreachable'
            if item.errno == 111:
                return 'connection_refused'
        if isinstance(item, TimeoutError) or 'Timeout' in name:
            return 'timeout'
        if name == 'AuthenticationError':
            return 'authentication'
        if name == 'RateLimitError':
            return 'quota'
    if any(type(item).__name__ in {'APIStatusError', 'InternalServerError', 'BadRequestError'} for item in chain):
        return 'provider_error'
    return 'unknown'


@dataclass
class ToolCall:
    id: str
    name: str
    arguments: dict[str, Any]


@dataclass
class RawResponse:
    content: dict[str, Any] | None = None
    tool_calls: list[ToolCall] = field(default_factory=list)
    input_tokens: int = 0
    cached_input_tokens: int = 0
    output_tokens: int = 0


class LLMClient(Protocol):
    def complete(self, *, model: str, messages: list[dict[str, Any]], response_format: dict[str, Any],
                 read_tool_specs: list[dict[str, Any]], max_output_tokens: int, temperature: float,
                 on_content: Callable[[str], None] | None = None) -> RawResponse: ...


@dataclass
class AgentCallConfig:
    model: str
    temperature: float
    max_output_tokens: int
    prompt_version: str
    system_prompt: str
    read_tool_max_rounds: int = 3


@dataclass
class GatewayResult:
    output: BaseModel
    cached: bool
    input_tokens: int
    output_tokens: int
    request_hash: str


# -- FakeLLM ---------------------------------------------------------------------------------

class FakeLLMClient:
    """Deterministic client returning canned structured outputs keyed by purpose (§20, Stage 7)."""

    def __init__(self) -> None:
        self._scripts: dict[str, list[RawResponse]] = {}

    def register(self, purpose: str, content: dict[str, Any], *, input_tokens: int = 1000, output_tokens: int = 300) -> None:
        self._scripts.setdefault(purpose, []).append(RawResponse(content=content, input_tokens=input_tokens, output_tokens=output_tokens))

    def register_tool_round(self, purpose: str, tool_calls: list[ToolCall], *, input_tokens: int = 500) -> None:
        self._scripts.setdefault(purpose, []).insert(0, RawResponse(tool_calls=tool_calls, input_tokens=input_tokens))

    def complete(self, *, model, messages, response_format, read_tool_specs, max_output_tokens, temperature, on_content=None) -> RawResponse:  # noqa: ANN001
        purpose = messages[-1].get("purpose", "default") if messages else "default"
        script = self._scripts.get(purpose)
        if not script:
            raise OutputRejected(f"FakeLLMClient has no canned response for purpose {purpose!r}.")
        return script.pop(0) if len(script) > 1 else script[0]


# -- Real OpenAI client ----------------------------------------------------------------------

class OpenAIClient:
    """Live :class:`LLMClient`. The OpenAI SDK is imported lazily so importing this module — and
    the whole ``llm`` package — never requires the SDK or an API key; only constructing the client
    (at the composition root when live LLM mode is enabled) touches it. Sole reader of OPENAI_API_KEY.

    ``base_url`` defaults to the real OpenAI endpoint. It is a parameter rather than a hardcoded
    constant because the host cannot always reach api.openai.com: when the provider's egress to
    OpenAI is blocked, every call fails with ``APIConnectionError`` — reported as a 503 by
    /api/ai/chat/completions — and the only remedy is to point at a proxy or an
    OpenAI-compatible endpoint. Without this parameter that remedy does not exist short of a
    rebuild.

    The key is stripped here, not only at the composition root. A variable pasted into a
    hosting dashboard routinely arrives with a trailing newline or space, and ``httpx``
    refuses to send it: the request never leaves the container and
    ``APIConnectionError: Connection error.`` is raised from a
    ``LocalProtocolError: Illegal header value b'Bearer ...\\n'``. That reads exactly like a
    network fault, so it is worth defending against here where the value is actually used —
    the composition root's ``.strip()`` only helps if the cleaned value is the one passed on."""

    def __init__(self, *, api_key: str | None = None, base_url: str | None = None,
                 timeout: float = 30.0, max_retries: int = 0) -> None:
        import os

        try:
            from openai import OpenAI  # lazy: not needed for FakeLLM / tests
        except ModuleNotFoundError as exc:  # pragma: no cover - only when live LLM is enabled
            raise RuntimeError("The 'openai' package is required for live LLM mode; install it or use FakeLLMClient.") from exc
        # Strip surrounding whitespace from either source. A key with a trailing newline or
        # space produces "Illegal header value" and fails as an unopenable connection.
        key = (api_key or os.environ.get("OPENAI_API_KEY") or "").strip()
        if not key or any(ord(c) < 32 or ord(c) == 127 for c in key):
            raise RuntimeError("OPENAI_API_KEY is not set; the gateway cannot reach the model.")
        # Whitespace first, then the trailing slash: rstrip("/") alone leaves a pasted
        # newline in place and httpx rejects the URL outright (InvalidURL).
        root = (base_url or os.environ.get("OPENAI_BASE_URL") or "https://api.openai.com/v1").strip().rstrip("/")
        self._client = OpenAI(api_key=key, base_url=root, timeout=timeout, max_retries=max_retries)

    def complete(self, *, model, messages, response_format, read_tool_specs, max_output_tokens, temperature, on_content=None) -> RawResponse:  # noqa: ANN001  # pragma: no cover - network path
        wire_messages = [{k: v for k, v in m.items() if k != "purpose"} for m in messages]
        kwargs: dict[str, Any] = {"model": model, "messages": wire_messages, "response_format": response_format, "max_completion_tokens": max_output_tokens, "temperature": temperature, "store": False}
        if model == "gpt-6-luna":
            # Preserve the dashboard's non-reasoning latency/output budget instead of
            # inheriting Luna's medium default. Omit legacy sampling parameters.
            kwargs.pop("temperature")
            kwargs["reasoning_effort"] = "none"
        if read_tool_specs:
            kwargs["tools"] = read_tool_specs
        if on_content is not None:
            kwargs.update(stream=True, stream_options={"include_usage": True})
        try:
            completion = self._client.chat.completions.create(**kwargs)
        except Exception as exc:
            if not failed_before_transmission(exc):
                raise
            completion = self._client.chat.completions.create(**kwargs)

        if on_content is not None:
            # Once headers arrive even an interrupted stream is potentially billable.
            # Fold it into the same completion checks as the ordinary JSON path.
            from openai.lib.streaming.chat import ChatCompletionStreamState

            state = ChatCompletionStreamState()
            received = False
            with completion as stream:
                for chunk in stream:
                    received = True
                    for event in state.handle_chunk(chunk):
                        if event.type == 'content.delta':
                            on_content(event.snapshot)
            if not received:
                raise InvalidResponse('empty')
            completion = state.get_final_completion()
        usage = completion.usage
        usage_counts = dict(input_tokens=getattr(usage, "prompt_tokens", 0) or 0,
                            output_tokens=getattr(usage, "completion_tokens", 0) or 0)
        if not completion.choices:
            raise InvalidResponse("empty", **usage_counts)
        choice = completion.choices[0]
        if choice.finish_reason == "length":
            raise InvalidResponse("truncated", **usage_counts)
        if choice.finish_reason == "content_filter":
            raise InvalidResponse("filtered", **usage_counts)
        if not choice.message:
            raise InvalidResponse("empty", **usage_counts)
        if choice.message.refusal:
            raise InvalidResponse("refused", **usage_counts)
        if choice.finish_reason not in ("stop", "tool_calls") or (
            not read_tool_specs and (choice.message.tool_calls or choice.finish_reason == "tool_calls")
        ):
            raise InvalidResponse("incomplete", **usage_counts)
        if not choice.message.content and not choice.message.tool_calls:
            raise InvalidResponse("empty", **usage_counts)
        cached = getattr(getattr(usage, "prompt_tokens_details", None), "cached_tokens", 0) or 0
        try:
            tool_calls = [ToolCall(id=tc.id, name=tc.function.name, arguments=json.loads(tc.function.arguments or "{}")) for tc in (choice.message.tool_calls or [])]
            content = json.loads(choice.message.content) if choice.message.content else None
        except (ValueError, TypeError, RecursionError):
            raise InvalidResponse("invalid_json", **usage_counts) from None
        return RawResponse(content=content, tool_calls=tool_calls, cached_input_tokens=cached, **usage_counts)


# -- Gateway ---------------------------------------------------------------------------------

class LLMGateway:
    def __init__(
        self,
        config: dict[AgentName, AgentCallConfig],
        client: LLMClient,
        *,
        cache: ResponseCache | None = None,
        budget: BudgetTracker | None = None,
        metrics: MetricsRegistry | None = None,
    ) -> None:
        self._config = config
        self._client = client
        self._cache = cache if cache is not None else ResponseCache()
        self._budget = budget if budget is not None else BudgetTracker({})
        self._metrics = metrics or get_metrics()

    @property
    def openai_base_url(self) -> str | None:
        """The endpoint the live client will actually call, for failure logs.

        Surfaced so a connection error names the host it could not reach. An
        OpenAIConnectionError is otherwise identical whether the default endpoint
        is blocked or an override is wrong, and those need different fixes.
        Returns None for a fake client, which never opens a socket.
        """
        client = self._client
        base_url = getattr(getattr(client, "_client", None), "base_url", None)
        return str(base_url) if base_url else None

    def budget_status(self, agent: AgentName) -> BudgetStatus:
        return self._budget.status(agent)

    def analysis_completion(
        self,
        *,
        agent: AgentName,
        purpose: str,
        system_prompt: str,
        user_prompt: str,
        model: str,
        max_output_tokens: int,
        temperature: float,
        output_schema: type[BaseModel],
        correlation_id: str | None = None,
        on_content: Callable[[str], None] | None = None,
    ) -> tuple[dict[str, Any], int, int]:
        """Request the endpoint's exact schema, without a paid corrective generation."""
        self._budget.ensure_available(agent)
        messages = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt, "purpose": purpose},
        ]
        try:
            response = self._client.complete(
                model=model, messages=messages, response_format=strict_response_format(output_schema),
                read_tool_specs=[], max_output_tokens=max_output_tokens, temperature=temperature,
                **({'on_content': on_content} if on_content is not None else {}),
            )
        except InvalidResponse as exc:
            # A received refusal is still billable provider work, not a network outage.
            self._budget.record_usage(agent, input_tokens=exc.input_tokens, output_tokens=exc.output_tokens)
            self._budget.record_success(agent)
            self._metrics.increment("llm_calls_total", agent=agent.value, outcome="rejected")
            raise
        except Exception:
            self._budget.record_failure(agent)
            self._metrics.increment("llm_calls_total", agent=agent.value, outcome="error")
            raise
        content = response.content or {}
        self._budget.record_usage(agent, input_tokens=response.input_tokens, output_tokens=response.output_tokens)
        self._budget.record_success(agent)
        self._metrics.increment("llm_calls_total", agent=agent.value, outcome="success")
        return content, response.input_tokens, response.output_tokens

    def structured_call(
        self,
        *,
        agent: AgentName,
        purpose: str,
        bundle: dict[str, Any],
        output_schema: type[BaseModel],
        read_tool_specs: list[dict[str, Any]] | None = None,
        read_tool_runner: ReadToolRunner | None = None,
        echo_keys: frozenset[str] = frozenset({"value"}),
        correlation_id: str | None = None,
    ) -> GatewayResult:
        config = self._config[agent]
        # 1. budget + breaker gate (raises BudgetExceeded / LLMUnavailable -> caller degrades)
        self._budget.ensure_available(agent)

        # 2. request hash + cache probe (zero tokens on hit)
        request_hash = self._request_hash(config, bundle)
        cached = self._cache.get(request_hash)
        if cached is not None:
            self._metrics.increment("llm_calls_total", agent=agent.value, outcome="cache_hit")
            return GatewayResult(output=output_schema.model_validate(cached), cached=True, input_tokens=0, output_tokens=0, request_hash=request_hash)

        allowed_numbers = _collect_numbers(bundle)
        response_format = strict_response_format(output_schema)
        messages = self._assemble(config, bundle, purpose)

        try:
            content, in_tokens, out_tokens = self._run(agent, config, messages, response_format, read_tool_specs or [], read_tool_runner, output_schema, allowed_numbers, echo_keys, purpose)
        except (InvalidResponse, OutputRejected) as exc:
            if isinstance(exc, InvalidResponse):
                self._budget.record_usage(agent, input_tokens=exc.input_tokens, output_tokens=exc.output_tokens)
            self._budget.record_success(agent)  # a rejected output is not a transport failure
            self._metrics.increment("llm_calls_total", agent=agent.value, outcome="rejected")
            raise
        except Exception:  # transport failure -> count toward the breaker, then propagate
            self._budget.record_failure(agent)
            self._metrics.increment("llm_calls_total", agent=agent.value, outcome="error")
            raise

        output = output_schema.model_validate(content)

        self._budget.record_usage(agent, input_tokens=in_tokens, output_tokens=out_tokens)
        self._budget.record_success(agent)
        self._cache.put(request_hash, content, agent)
        self._metrics.increment("llm_calls_total", agent=agent.value, outcome="success")
        self._metrics.increment("llm_tokens_total", value=in_tokens, agent=agent.value, direction="input")
        self._metrics.increment("llm_tokens_total", value=out_tokens, agent=agent.value, direction="output")
        if self._budget.warn_threshold_crossed(agent):
            self._metrics.increment("llm_budget_warning_total", agent=agent.value)
        return GatewayResult(output=output, cached=False, input_tokens=in_tokens, output_tokens=out_tokens, request_hash=request_hash)

    # -- the model round-trip (with READ-tool loop + one corrective re-prompt) -----------------

    def _run(self, agent, config, messages, response_format, read_tool_specs, read_tool_runner, output_schema, allowed_numbers, echo_keys, purpose):  # noqa: ANN001
        in_tokens = out_tokens = 0
        working = list(messages)

        for _round in range(config.read_tool_max_rounds):
            response = self._client.complete(model=config.model, messages=working, response_format=response_format, read_tool_specs=read_tool_specs, max_output_tokens=config.max_output_tokens, temperature=config.temperature)
            in_tokens += response.input_tokens
            out_tokens += response.output_tokens
            if response.tool_calls and read_tool_runner is not None:
                for call in response.tool_calls:
                    result = read_tool_runner(call.name, call.arguments)
                    working.append({"role": "tool", "tool_call_id": call.id, "name": call.name, "content": canonical_json(result), "purpose": purpose})
                continue
            content = response.content
            break
        else:  # rounds exhausted without a final content
            raise OutputRejected("READ-tool loop exhausted without a final structured output.")

        # schema + numeric-echo post-validation, with exactly one corrective re-prompt (§14.2, §8.6)
        problem = self._validate(content, output_schema, allowed_numbers, echo_keys)
        if problem is not None:
            working.append({"role": "user", "content": f"Your previous output was rejected: {problem}. Re-emit valid JSON copying numbers exactly from the input.", "purpose": purpose})
            response = self._client.complete(model=config.model, messages=working, response_format=response_format, read_tool_specs=read_tool_specs, max_output_tokens=config.max_output_tokens, temperature=config.temperature)
            in_tokens += response.input_tokens
            out_tokens += response.output_tokens
            content = response.content
            if self._validate(content, output_schema, allowed_numbers, echo_keys) is not None:
                raise OutputRejected(problem)
        return content, in_tokens, out_tokens

    @staticmethod
    def _validate(content, output_schema, allowed_numbers, echo_keys) -> str | None:  # noqa: ANN001
        if content is None:
            return "empty response"
        try:
            output_schema.model_validate(content)
        except ValidationError as exc:
            return f"schema error: {exc.errors()[0]['msg']}"
        violations = _echo_violations(content, allowed_numbers, echo_keys)
        if violations:
            return f"numeric-echo violation on fields {sorted(set(violations))}"
        return None

    def _assemble(self, config: AgentCallConfig, bundle: dict[str, Any], purpose: str) -> list[dict[str, Any]]:
        # Cache-aligned layout (§14.2): byte-stable system prefix, then the dynamic bundle.
        return [
            {"role": "system", "content": config.system_prompt},
            {"role": "user", "content": canonical_json(bundle), "purpose": purpose},
        ]

    @staticmethod
    def _request_hash(config: AgentCallConfig, bundle: dict[str, Any]) -> str:
        material = f"{config.model}|{config.prompt_version}|{canonical_json(bundle)}"
        return hashlib.sha256(material.encode()).hexdigest()


# -- numeric echo helpers (A-4) --------------------------------------------------------------

def _collect_numbers(obj: Any, acc: set[float] | None = None) -> set[float]:
    acc = acc if acc is not None else set()
    if isinstance(obj, bool):
        return acc
    if isinstance(obj, (int, float)):
        acc.add(round(float(obj), 6))
    elif isinstance(obj, dict):
        for value in obj.values():
            _collect_numbers(value, acc)
    elif isinstance(obj, list):
        for item in obj:
            _collect_numbers(item, acc)
    return acc


def _echo_violations(obj: Any, allowed: set[float], echo_keys: frozenset[str], key: str | None = None) -> list[str]:
    violations: list[str] = []
    if isinstance(obj, bool):
        return violations
    if isinstance(obj, (int, float)):
        if key in echo_keys and round(float(obj), 6) not in allowed:
            violations.append(key)  # type: ignore[arg-type]
    elif isinstance(obj, dict):
        for child_key, value in obj.items():
            violations.extend(_echo_violations(value, allowed, echo_keys, child_key))
    elif isinstance(obj, list):
        for item in obj:
            violations.extend(_echo_violations(item, allowed, echo_keys, key))
    return violations
