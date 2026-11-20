import asyncio
from types import SimpleNamespace

from agent.orchestrator import OpenAIProvider, RunOnGuard, _turn_text


def test_plain_answer_is_not_a_run_on():
    guard = RunOnGuard()
    text = "Concordium opened the Trusted Agents hackathon on 2 Nov. Sources: concordium.com/article/x. " * 1
    assert not guard.feed(text)


def test_repeated_drafting_is_caught_and_cut_at_the_first_repeat():
    guard = RunOnGuard()
    loop = "No em dashes, use plain punctuation. Write it. Also mention the caveat sentence about built-in search. "
    caught = False
    for _ in range(20):
        if guard.feed(loop):
            caught = True
            break
    assert caught
    assert len(guard.kept()) < 4 * len(loop)


def test_overlong_reply_is_caught():
    guard = RunOnGuard()
    words = " ".join(f"w{i}" for i in range(5000))
    assert guard.feed(words)
    assert len(guard.kept()) == RunOnGuard.MAX_CHARS


class _Provider:
    def __init__(self, answer):
        self.answer = answer
        self.asked = 0

    def finish_answer(self, messages):
        self.asked += 1
        return self.answer


def test_run_on_turn_is_replaced_by_the_clean_answer():
    provider = _Provider("9.9 is bigger.")
    text = asyncio.run(_turn_text(provider, [], {"text": "draft draft", "ran_on": True}))
    assert text == "9.9 is bigger."
    assert provider.asked == 1


def test_run_on_turn_keeps_the_cut_text_when_no_clean_answer_comes():
    text = asyncio.run(_turn_text(_Provider(None), [], {"text": "<think>x</think>kept part", "ran_on": True}))
    assert text == "kept part"


def test_normal_turn_is_left_alone():
    provider = _Provider("never used")
    assert asyncio.run(_turn_text(provider, [], {"text": "fine"})) == "fine"
    assert provider.asked == 0


def _chunk(content):
    delta = SimpleNamespace(content=content, tool_calls=None)
    return SimpleNamespace(choices=[SimpleNamespace(delta=delta, finish_reason=None)])


def test_stream_stops_on_run_on_and_drops_tool_calls(monkeypatch):
    loop = "Write it. Also cite addresses as required by search guidance, citing sources is the ask anyway. "
    closed = []

    class _Stream:
        def __iter__(self):
            for _ in range(500):
                yield _chunk(loop)

        def close(self):
            closed.append(True)

    provider = OpenAIProvider.__new__(OpenAIProvider)
    provider._model = "m"
    calls = []

    class _Completions:
        def create(self, **kwargs):
            calls.append(kwargs)
            return _Stream()

    client = SimpleNamespace(chat=SimpleNamespace(completions=_Completions()))
    monkeypatch.setattr(provider, "_models_to_try", lambda: [("m", client)], raising=False)
    events = list(provider.chat_with_tools_stream([{"role": "user", "content": "q"}], []))
    done = events[-1]
    assert done["type"] == "turn_done" and done["ran_on"] and done["tool_calls"] is None
    texts = [e for e in events if e["type"] == "text"]
    assert len(texts) < 20
    assert closed
    assert calls[0]["max_tokens"] > 0


def test_table_rows_and_repeated_short_lines_are_not_a_run_on():
    guard = RunOnGuard()
    rows = "".join(f"| Meeting {i} | 10:00 | Busy | Room A |\n" for i in range(300))
    sign = "\n\nBest,\nSahil\n" * 20
    assert not guard.feed(rows + sign)


def test_long_essay_of_distinct_text_is_not_a_run_on():
    guard = RunOnGuard()
    essay = " ".join(f"Sentence {i} talks about point {i * 7} of the plan." for i in range(300))
    assert not guard.feed(essay)


def test_one_repeated_paragraph_is_allowed_but_a_third_copy_is_not():
    paragraph = "The hackathon build window opened on 19 November and submissions close on 9 December, per the official page. " * 2
    guard = RunOnGuard()
    assert not guard.feed(paragraph + "\n\n" + paragraph)
    assert guard.feed("\n\n" + paragraph)
