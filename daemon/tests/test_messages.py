"""Text messages in `serve --ai`: which ones get an answer, and how. No models, no network."""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from agentring import cli
from agentring.relay_client import RelayError
from agentring.store import Store
from agentring.i18n import t
from agentring.voice.messages import TextLlm, TextResponder, text_system
from agentring.voice.ops import Ops, text_log
from agentring.voice.router import Router

CHECK = "sudo docker inspect -f '{{.State.Status}}' grafana"


class Relay:
    """The relay as the responder sees it. Like the real one, a repeated client_msg_id posts nothing."""

    def __init__(self, active_call=None, fail_posts=0):
        self.sent, self.read, self.active_call, self.fail_posts = {}, [], active_call, fail_posts

    def mark_read(self, msg_id):
        self.read.append(msg_id)

    def get_message(self, msg_id):
        return {"msg_id": msg_id, "device_id": "dev_1"}

    def status(self):
        return {"active_call": self.active_call}

    def post_message(self, text, *, reply_to=None, client_msg_id=None):
        if self.fail_posts:
            self.fail_posts -= 1
            raise RelayError(0, "unreachable", "down")
        return self.sent.setdefault(client_msg_id, {"text": text, "reply_to": reply_to})

    def texts(self):
        return [m["text"] for m in self.sent.values()]


class Llm:
    def __init__(self, answer="Hi there.", error=None):
        self.answer, self.error, self.asked = answer, error, []
        self.gate = None  # an Event: stay "thinking" until it is set

    async def __call__(self, text):
        self.asked.append(text)
        if self.gate:
            await self.gate.wait()
        if self.error:
            raise self.error
        return self.answer


def vigia_ops(*, down=False, services=("grafana", "plex"), incidents=(), repair_status=202, repair_error=None):
    posts = []

    def vigia(request: httpx.Request) -> httpx.Response:
        if request.method != "GET":
            posts.append((request.url.path, json.loads(request.content)))
        if down:
            return httpx.Response(500, json={})
        path = request.url.path
        if path == "/v1/status":
            return httpx.Response(200, json={"summary": "1 open incident. grafana (t1): down", "open": list(incidents)})
        if path == "/v1/brain/search":
            return httpx.Response(200, json={"services": [{"name": s} for s in services if request.url.params["q"] in s]})
        if path == "/v1/incidents":
            return httpx.Response(201, json={"id": "inc_new", "service": json.loads(request.content)["service"]})
        if path.endswith("/repair"):
            return httpx.Response(repair_status, json={"error": {"code": repair_error}} if repair_error else {"repair": {}})
        return httpx.Response(200, json={"node": {"facts": {"check": CHECK}}})

    def docker(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/json"):
            return httpx.Response(200, json={"State": {"Status": "running"}})
        return httpx.Response(200, content=b"2026-01-01T00:00:00Z error: db down 42\nok\n2026-01-01T00:00:01Z fatal: Bearer abc\n")

    return Ops("http://vigia", "k", "b", transport=httpx.MockTransport(vigia),
               docker_transport=httpx.MockTransport(docker)), posts


def event(seq=1, text="Tell me a joke", *, age_ms=0, msg_id=None):
    return {"type": "msg.new", "seq": seq, "ts": int(time.time() * 1000) - age_ms, "id": f"evt_{seq}",
            "msg_id": msg_id or f"msg_{seq}", "from": "user", "text": text}


def responder(relay=None, llm=None, *, store=None, ops=None, **kw):
    ops = ops or vigia_ops()[0]
    return TextResponder(relay or Relay(), store or Store(":memory:"), Router(ops), llm or Llm(), ops, retries_s=(0, 0),
                         poll_s=0.01, **kw)


async def drain(r):
    while not r._queue.empty():
        await r.handle(r._queue.get_nowait())


async def until(condition):
    for _ in range(500):
        if condition():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("never happened")


def test_llm_path_marks_read_and_replies_to_the_message():
    relay, llm = Relay(), Llm()
    r = responder(relay, llm)
    assert r.offer(event(text="Tell me a joke", msg_id="msg_A"))
    asyncio.run(drain(r))
    assert relay.read == ["msg_A"]
    assert relay.sent == {"reply-msg_A": {"text": "Hi there.", "reply_to": "msg_A"}}
    assert llm.asked == ["Tell me a joke"]


def test_replay_of_old_messages_is_not_answered():
    relay, llm, store = Relay(), Llm(), Store(":memory:")
    r = responder(relay, llm, store=store)
    assert not r.offer(event(1, age_ms=3_600_000))
    asyncio.run(drain(r))
    assert relay.sent == {} and relay.read == [] and llm.asked == []


def test_a_recent_message_answered_before_a_restart_is_not_answered_again(tmp_path: Path):
    relay, db = Relay(), tmp_path / "a.db"
    store = Store(db)
    first = responder(relay, store=store)
    first.offer(event(7))
    asyncio.run(drain(first))
    store.close()

    store = Store(db)
    assert not responder(relay, store=store).offer(event(7))
    assert not responder(relay, store=store).offer(event(6))
    assert responder(relay, store=store).offer(event(8))
    store.close()


def test_duplicate_event_gives_one_reply():
    relay, llm = Relay(), Llm()
    r = responder(relay, llm)
    assert r.offer(event(3))
    assert not r.offer(event(3))
    asyncio.run(drain(r))
    assert len(relay.sent) == 1 and len(llm.asked) == 1


def test_retrying_a_failed_send_uses_the_same_id():
    relay = Relay(fail_posts=1)
    r = responder(relay)
    r.offer(event(1))
    asyncio.run(drain(r))
    assert relay.texts() == ["Hi there."]


def test_router_answers_without_the_llm():
    relay, llm = Relay(), Llm()
    r = responder(relay, llm)
    r.offer(event(1, "What is down?"))
    r.offer(event(2, "Status of grafana"))
    asyncio.run(drain(r))
    assert relay.texts() == ["1 open incident. grafana (t1): down", "grafana is running."]
    assert llm.asked == []


def test_logs_by_text_are_longer_and_keep_no_secrets():
    relay = Relay()
    r = responder(relay)
    r.offer(event(1, "logs of grafana"))
    asyncio.run(drain(r))
    text = relay.texts()[0]
    assert text.startswith("Logs of grafana. Latest errors:\n")
    assert "db down 42" in text and "fatal" in text and "abc" not in text


def answer(text, **vigia):
    ops, posts = vigia_ops(**vigia)
    relay, llm = Relay(), Llm()
    r = responder(relay, llm, ops=ops)
    r.offer(event(1, text))
    asyncio.run(drain(r))
    assert llm.asked == []
    return relay.texts()[0], posts


INCIDENT = {"id": "inc_1", "service": "grafana", "cause": "down", "affected": []}


@pytest.mark.parametrize("text", ["repair it", "fix it", "can you fix it, claude", "restart it please"])
def test_repair_by_text_on_the_open_incident(text):
    said, posts = answer(text, incidents=[INCIDENT])
    assert said == "I've asked Claude to repair grafana. It will let you know when it finishes."
    assert posts == [("/v1/incidents/inc_1/repair", {"requested_by": "mensaje de dev_1", "note": text})]


def test_repair_by_text_with_no_incident_and_no_service_opens_nothing():
    said, posts = answer("repair it")
    assert "for example" in said and posts == []


def test_repair_by_text_asks_which_of_several():
    said, posts = answer("repair it", incidents=[INCIDENT, {**INCIDENT, "id": "inc_2", "service": "plex"}])
    assert "grafana, plex" in said and posts == []


def test_restart_with_no_incident_opens_a_manual_one_and_goes_through_repair():
    said, posts = answer("restart grafana please")
    assert said.startswith("I've asked Claude")
    assert [p for p, _ in posts] == ["/v1/incidents", "/v1/incidents/inc_new/repair"]
    assert posts[0][1] == {"service": "grafana", "note": "restart grafana please", "requested_by": "mensaje de dev_1"}


def test_a_named_service_never_lands_on_another_incident():
    said, posts = answer("restart plex", incidents=[INCIDENT])
    assert said.startswith("I've asked Claude") and "plex" in said
    assert posts[0][0] == "/v1/incidents"


def test_a_service_inside_an_incident_repairs_that_incident():
    said, posts = answer("restart plex", incidents=[{**INCIDENT, "affected": ["plex"]}])
    assert "grafana" in said and [p for p, _ in posts] == ["/v1/incidents/inc_1/repair"]


def test_repair_of_something_unknown_requests_nothing():
    said, posts = answer("restart the universe")
    assert said == "I can't find universe in the inventory." and posts == []


def test_a_negated_request_touches_nothing():
    said, posts = answer("please don't restart grafana, leave it", incidents=[INCIDENT])
    assert said == t("router.hands_off") and posts == []


@pytest.mark.parametrize("status,code,part", [(409, "monthly_budget_exhausted", "budget"), (503, "repair_disabled", "turned off"),
                                              (409, "not_open", "already closed")])
def test_a_refused_repair_is_explained(status, code, part):
    said, _ = answer("repair it", incidents=[INCIDENT], repair_status=status, repair_error=code)
    assert part in said


@pytest.mark.parametrize("text", ["do you have a backup of the disk?", "is plex ok?"])
def test_infrastructure_the_router_missed_never_reaches_the_llm(text):
    relay, llm = Relay(), Llm()
    r = responder(relay, llm)
    r.offer(event(1, text))
    asyncio.run(drain(r))
    assert relay.texts() == [t("messages.dont_know")] and llm.asked == []


def test_invented_infrastructure_from_the_llm_is_not_sent():
    relay = Relay()
    r = responder(relay, Llm("Your server has three containers."))
    r.offer(event(1, "Say something nice"))
    asyncio.run(drain(r))
    assert relay.texts() == [t("messages.dont_know")]


def test_llm_failure_gets_an_apology_and_the_queue_goes_on():
    relay = Relay()
    r = responder(relay, Llm(error=httpx.ConnectError("no")))
    r.offer(event(1))
    r.offer(event(2, "what is down"))
    asyncio.run(drain(r))
    assert relay.texts()[0] == t("messages.sorry") and len(relay.sent) == 2


def test_vigia_failure_gets_an_apology():
    relay, llm = Relay(), Llm()
    r = responder(relay, llm, ops=vigia_ops(down=True)[0])
    r.offer(event(1, "status of grafana"))
    asyncio.run(drain(r))
    assert relay.texts() == [t("messages.sorry")] and llm.asked == []


def test_a_message_waits_for_the_call_and_the_router_does_not():
    relay, llm = Relay(), Llm()

    async def run():
        r = responder(relay, llm)
        worker = asyncio.create_task(r.run())
        r.call_started()
        r.offer(event(1, "status of grafana"))
        await until(lambda: relay.sent)
        r.offer(event(2, "Tell me a joke"))
        await asyncio.sleep(0.05)
        assert llm.asked == [] and len(relay.sent) == 1
        r.call_ended()
        await until(lambda: len(relay.sent) == 2)
        worker.cancel()

    asyncio.run(run())
    assert llm.asked == ["Tell me a joke"]


def test_a_call_seen_only_by_the_relay_also_holds_the_llm():
    relay, llm = Relay(active_call={"call_id": "call_1"}), Llm()

    async def run():
        r = responder(relay, llm)
        worker = asyncio.create_task(r.run())
        r.offer(event(1))
        await asyncio.sleep(0.05)
        assert llm.asked == []
        relay.active_call = None
        await until(lambda: relay.sent)
        worker.cancel()

    asyncio.run(run())


def test_a_call_takes_the_llm_from_a_message():
    relay, llm = Relay(), Llm()

    async def run():
        llm.gate = asyncio.Event()
        r = responder(relay, llm)
        worker = asyncio.create_task(r.run())
        r.offer(event(1))
        await until(lambda: llm.asked)
        r.call_started()
        await asyncio.sleep(0.05)
        llm.gate.set()
        await asyncio.sleep(0.05)
        assert relay.sent == {} and len(llm.asked) == 1
        r.call_ended()
        await until(lambda: relay.sent)
        worker.cancel()

    asyncio.run(run())
    assert len(llm.asked) == 2 and relay.texts() == ["Hi there."]


def test_text_llm_uses_the_call_prompt_with_the_line_and_no_tools():
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content))
        return httpx.Response(200, json={"choices": [{"message": {"content": " Hi. "}}]})

    async def run():
        llm = TextLlm("http://llm", "local", text_system("You are the assistant."), transport=httpx.MockTransport(handler))
        assert await llm("Tell me a joke") == "Hi."
        await llm.aclose()

    asyncio.run(run())
    assert seen[0]["messages"][0]["content"] == "You are the assistant." + t("voice.text_line")
    assert seen[0]["messages"][1] == {"role": "user", "content": "Tell me a joke"} and "tools" not in seen[0]


def test_text_log_says_when_there_is_nothing():
    assert text_log([]) == "The log is empty."
    assert text_log(["all good"]) == "I see no errors. Latest lines:\nall good"


def test_serve_ai_answers_live_messages_and_tracks_calls(tmp_path: Path, monkeypatch):
    relay, llm = Relay(), Llm()
    relay.close = lambda: None
    ops = vigia_ops()[0]

    async def build(*_args):
        async def aclose():
            pass

        return SimpleNamespace(agent=SimpleNamespace(tools=[]), router=Router(ops), text_llm=llm, ops=ops, aclose=aclose)

    async def run_ws(_client, _key, _store, on_event, *, stop):
        on_event({**event(1, age_ms=3_600_000), "from": "user"})
        on_event({**event(2), "from": "agent"})
        on_event(event(3, "Tell me a joke"))
        await until(lambda: relay.sent)

    monkeypatch.setattr(cli, "_settings", lambda: SimpleNamespace(db_path=tmp_path / "s.db", api_key="k", relay_url="http://r"))
    monkeypatch.setattr(cli, "_client", lambda _s: relay)
    monkeypatch.setattr(cli, "_build_ai", build)
    monkeypatch.setattr(cli, "run_ws", run_ws)
    cli.serve(ai=True)
    assert relay.sent == {"reply-msg_3": {"text": "Hi there.", "reply_to": "msg_3"}}


def test_spanish_router_and_repairs(es):
    relay, llm = Relay(), Llm()
    r = responder(relay, llm)
    r.offer(event(1, "¿Qué se ha caído?"))
    r.offer(event(2, "Estado de grafana"))
    r.offer(event(3, "logs de grafana"))
    asyncio.run(drain(r))
    texts = relay.texts()
    assert texts[:2] == ["1 open incident. grafana (t1): down", "grafana está funcionando."]
    assert texts[2].startswith("Logs de grafana. Últimos errores:\n") and llm.asked == []


@pytest.mark.parametrize("text", ["repáralo tú", "arréglalo", "que lo arregle claude", "reinícialo"])
def test_spanish_repair_by_text_on_the_open_incident(es, text):
    said, posts = answer(text, incidents=[INCIDENT])
    assert said == "Le he pedido a Claude que repare grafana. Te avisará cuando termine."
    assert posts == [("/v1/incidents/inc_1/repair", {"requested_by": "mensaje de dev_1", "note": text})]


def test_spanish_refusals_and_fallbacks(es):
    assert answer("no lo reinicia nadie, no reinicia grafana", incidents=[INCIDENT])[0] == "Vale, no toco nada."
    assert answer("reinicia el universo")[0] == "No encuentro universo en el inventario."
    relay, llm = Relay(), Llm()
    r = responder(relay, llm)
    r.offer(event(1, "¿tienes copia de seguridad del disco?"))
    asyncio.run(drain(r))
    assert relay.texts() == ["No lo sé, y prefiero no inventármelo. Prueba con «qué se ha caído», «estado de grafana» o «logs de traefik»."]
    assert text_log([]) == "El log está vacío."
