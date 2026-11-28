"""The hosted model endpoint refuses a tool_choice sent without tools (HTTP 400), which broke every call that
asks the model without tools, such as the public "Ask my persona" answer."""
from types import SimpleNamespace

from agent.orchestrator import OpenAIProvider


class _Completions:
    def __init__(self):
        self.calls: list[dict] = []

    def create(self, **kwargs):
        self.calls.append(kwargs)
        message = SimpleNamespace(content="ok", tool_calls=None)
        return SimpleNamespace(choices=[SimpleNamespace(message=message, finish_reason="stop")], usage=None)


def _provider() -> tuple[OpenAIProvider, _Completions]:
    provider = OpenAIProvider(base_url="https://model.invalid/v1", api_key="test", model="test-model")
    completions = _Completions()
    provider._client = SimpleNamespace(chat=SimpleNamespace(completions=completions))
    provider._fallback_client = provider._client
    return provider, completions


def test_a_call_without_tools_sends_neither_tools_nor_tool_choice():
    provider, completions = _provider()
    provider.chat_with_tools([{"role": "user", "content": "Say ok."}], tools=[])
    assert "tool_choice" not in completions.calls[0]
    assert "tools" not in completions.calls[0]


def test_a_call_with_tools_still_lets_the_model_choose():
    provider, completions = _provider()
    tool = {"name": "lookup", "description": "Look something up.", "properties": {}}
    provider.chat_with_tools([{"role": "user", "content": "Look it up."}], tools=[tool])
    assert completions.calls[0]["tool_choice"] == "auto"
    assert completions.calls[0]["tools"]
