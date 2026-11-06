"""The router and the guard in English, the default language. test_router.py and test_truth.py cover Spanish."""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest

from agentring.i18n import EN
from agentring.voice.ops import Ops, about_infrastructure, speak_log
from agentring.voice.router import Router

CHECK = "sudo docker inspect -f '{{.State.Status}}' grafana"
GRAFANA = {"id": "inc_1", "service": "grafana", "cause": "it went down", "affected": []}
ASKED = "I've asked Claude to repair grafana. It will let you know when it finishes."


def ops(incidents=(GRAFANA,), services=("grafana", "plex"), repair_status=202):
    posts = []

    def vigia(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if request.method == "POST":
            posts.append((path, json.loads(request.content)))
        if path == "/v1/status":
            return httpx.Response(200, json={"summary": f"Open: {len(incidents)}.", "open": list(incidents)})
        if path == "/v1/brain/search":
            return httpx.Response(200, json={"services": [{"name": s} for s in services if request.url.params["q"] in s]})
        if path == "/v1/incidents":
            return httpx.Response(201, json={"id": "inc_new", "service": json.loads(request.content)["service"]})
        if path.endswith("/repair"):
            return httpx.Response(repair_status, json={"repair": {"id": "r1"}})
        return httpx.Response(200, json={"node": {"facts": {"check": CHECK}}})

    def docker(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/json"):
            return httpx.Response(200, json={"State": {"Status": "running"}})
        return httpx.Response(200, content=b"all good\n")

    return Ops("http://vigia", "k", "b", transport=httpx.MockTransport(vigia),
               docker_transport=httpx.MockTransport(docker)), posts


def talk(*lines, how="text", **kw):
    """One conversation through the same router. Returns the replies and the POSTs."""
    o, posts = ops(**kw)
    router = Router(o)
    ask = router if how == "voice" else router.text

    async def run():
        out = [await ask(line) for line in lines]
        await o.aclose()
        return out

    replies = asyncio.run(run())
    return [r.say if r else None for r in replies], posts, replies


both = pytest.mark.parametrize("how", ["voice", "text"])


@pytest.mark.parametrize("line", ["Okay, thanks, hang up.", "Bye", "That's all.", "goodbye"])
def test_goodbyes_hang_up(line):
    said, _, replies = talk(line, how="voice", incidents=())
    assert replies[0].end and said == [EN["router.goodbye"]]


@both
@pytest.mark.parametrize("line", ["Hi", "hello?", "Hey, how are you?", "good morning"])
def test_a_greeting_is_a_greeting(how, line):
    assert talk(line, how=how)[0] == [EN["router.greet"]]


@pytest.mark.parametrize("line", ["What is down?", "what's down", "Is everything ok?", "Any incidents?", "How's everything?"])
def test_what_is_down_reads_the_vigia(line):
    assert talk(line)[0] == ["Open: 1."]


@pytest.mark.parametrize("line", ["Status of plex.", "How is plex?", "how's plex doing", "plex status please",
                                  "what's the status of the service plex"])
def test_status_of_a_service(line):
    assert talk(line, incidents=())[0] == ["plex is running."]


def test_status_prefers_the_open_incident_and_unknowns_are_not_invented():
    assert talk("status of grafana")[0] == ["grafana has an open incident: it went down"]
    assert talk("status of pepito")[0] == ["I can't find pepito in the inventory."]


@pytest.mark.parametrize("line", ["Give me the logs of plex.", "the locks for plex", "plex logs", "show me plex's logs"])
def test_logs_tolerate_stt_mistakes(line):
    said = talk(line, how="voice", incidents=())[0]
    assert said == ["Logs of plex. I see no errors. The last line says: all good."]


def test_names_the_stt_mangles_are_recovered():
    assert talk("logs of trait", services=("traefik",), incidents=())[0][0].startswith("Logs of traefik")


def test_logs_strip_secrets_and_addresses():
    out = speak_log(["2026-10-31T10:00:00Z starting", "Error: password=hunter2 rejected by 203.0.113.10:5432", "end"])
    assert out.startswith("The last error says") and "hunter2" not in out and "203.0" not in out


@both
@pytest.mark.parametrize("line", ["repair it", "fix it", "restart it", "can you fix it please", "please reboot it",
                                  "Okay, could you repair it and send me an email"])
def test_every_way_of_asking_reaches_the_one_open_incident(how, line):
    said, posts, _ = talk(line, how=how)
    if how == "voice":
        assert said == [EN["router.passing_on"]]
    else:
        assert said == [ASKED]
    assert [p for p, _ in posts] == ["/v1/incidents/inc_1/repair"]


def test_a_call_is_marked_as_one_for_the_worker():
    _, posts, _ = talk("fix it", how="voice")
    assert posts[0][1]["requested_by"] == "llamada"


def test_several_open_asks_which():
    said, posts, _ = talk("fix it", incidents=(GRAFANA, {**GRAFANA, "id": "inc_2", "service": "plex"}))
    assert "grafana, plex" in said[0] and posts == []


def test_a_mangled_name_with_one_incident_asks_before_repairing_it():
    said, posts, _ = talk("fix the universe")
    assert said == ["I don't know universe. I would repair grafana. Do you want me to repair it?"] and posts == []
    said, posts, _ = talk("fix the universe", "yes")
    assert said[1] == ASKED and [p for p, _ in posts] == ["/v1/incidents/inc_1/repair"]


def test_a_no_after_the_question_touches_nothing():
    said, posts, _ = talk("fix the universe", "no thanks")
    assert said[1] == EN["router.hands_off"] and posts == []


@both
@pytest.mark.parametrize("line", ["don't repair it", "please don't restart grafana", "do not fix it yet"])
def test_a_refusal_touches_nothing(how, line):
    said, posts, _ = talk(line, how=how)
    assert said == [EN["router.hands_off"]] and posts == []


@pytest.mark.parametrize("line", ["should we restart it?", "what happens if you restart it", "how do I fix it",
                                  "would it help to restart grafana?"])
def test_wondering_asks_first(line):
    said, posts, _ = talk(line)
    assert said == [EN["router.confirm"]] and posts == []


@pytest.mark.parametrize("line", ["the repair", "it was fixed yesterday", "a fix would be nice", "restarted"])
def test_words_that_only_look_like_the_verb_request_nothing(line):
    assert talk(line)[1] == []


def test_restart_with_no_incident_opens_a_manual_one():
    said, posts, _ = talk("restart plex please", incidents=())
    assert said == ["I've asked Claude to repair plex. It will let you know when it finishes."]
    assert [p for p, _ in posts] == ["/v1/incidents", "/v1/incidents/inc_new/repair"]


@pytest.mark.parametrize("line", ["how is it now", "is it still down?", "and how is it", "is it working"])
def test_follow_ups_are_about_the_open_incident(line):
    assert talk(line)[0] == ["grafana has an open incident: it went down"]


def test_follow_ups_prefer_the_service_named_last():
    assert talk("status of plex", "how is it now", incidents=())[0] == ["plex is running."] * 2


def test_a_name_around_the_verb_is_found():
    assert talk("plex is still down", incidents=())[0] == ["plex is running."]


def test_anything_else_goes_to_the_llm():
    assert talk("Tell me a joke")[0] == [None]
    assert talk("Explain what a reverse proxy is")[0] == [None]


@pytest.mark.parametrize("claim", ["grafana is back up.", "Everything is fixed!", "I restarted it.", "The service is down.",
                                   "I saw an error in the logs.", "Everything is fine.", "It's working again.",
                                   "The failure is due to memory."])
def test_claims_about_the_infrastructure_are_caught(claim):
    assert about_infrastructure(claim)


@pytest.mark.parametrize("line", ["Hi, go ahead.", "You're welcome.", "Okay, bye for now.", "I'm here if you need anything.",
                                  "Sounds good."])
def test_small_talk_is_not(line):
    assert not about_infrastructure(line)


def test_the_operator_can_add_names_and_the_host(monkeypatch):
    assert not about_infrastructure("homebox is great") and not about_infrastructure("atlas said hi")
    monkeypatch.setenv("AGENTRING_LOCAL_KNOWN_NAMES", "homebox, paperless")
    monkeypatch.setenv("VIGIA_HOST_NAME", "atlas")
    assert about_infrastructure("homebox is great") and about_infrastructure("atlas said hi")
