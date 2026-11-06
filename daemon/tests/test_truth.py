"""The lines of the first real call. Grafana was down, and the system must not be able to say otherwise."""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest

from agentring.voice.ops import Ops, about_infrastructure
from agentring.i18n import ES
from agentring.voice.router import Router

CHECK = "sudo docker inspect -f '{{.State.Status}}' grafana"
GRAFANA = {"id": "inc_1", "service": "grafana", "cause": "se ha caído", "affected": []}
ASKED = "Le he pedido a Claude que repare grafana. Te avisará cuando termine."
GREET, HANDS_OFF = ES["router.greet"], ES["router.hands_off"]


@pytest.fixture(autouse=True)
def spanish(es):
    """The first real call was in Spanish; test_router_en.py has the English lines."""


def ops(incidents=(GRAFANA,), services=("grafana", "plex")):
    posts = []

    def vigia(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if request.method == "POST":
            posts.append((path, json.loads(request.content)))
        if path == "/v1/status":
            return httpx.Response(200, json={"summary": f"Abiertas: {len(incidents)}.", "open": list(incidents)})
        if path == "/v1/brain/search":
            return httpx.Response(200, json={"services": [{"name": s} for s in services if request.url.params["q"] in s]})
        if path == "/v1/incidents":
            return httpx.Response(201, json={"id": "inc_new", "service": json.loads(request.content)["service"]})
        if path.endswith("/repair"):
            return httpx.Response(202, json={"repair": {}})
        return httpx.Response(200, json={"node": {"facts": {"check": CHECK}}})

    def docker(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"State": {"Status": "running"}})

    return Ops("http://vigia", "k", "b", transport=httpx.MockTransport(vigia),
               docker_transport=httpx.MockTransport(docker)), posts


def talk(*lines, how="voice", **kw):
    """One conversation, line by line, through the same router. Returns the replies and the POSTs."""
    o, posts = ops(**kw)
    router = Router(o)
    ask = router if how == "voice" else router.text

    async def run():
        out = [await ask(line) for line in lines]
        await o.aclose()
        return out

    return [r.say if r else None for r in asyncio.run(run())], posts


both = pytest.mark.parametrize("how", ["voice", "text"])


@both
def test_the_line_that_lied_asks_for_the_repair(how):
    line = "Vale, podrías repararlo y mandarme una notificación o, en este caso, un correo"
    said, posts = talk(line, how=how)
    assert said == [ASKED]
    assert [p for p, _ in posts] == ["/v1/incidents/inc_1/repair"]
    assert posts[0][1]["note"] == line


@both
@pytest.mark.parametrize("line", ["repara", "repáralo", "arréglalo", "arregla", "puedes repararlo", "soluciónalo", "reinícialo",
                                  "levántalo", "repáralo tú", "¿me lo arreglas?", "que lo repare Claude", "vuelve a levantarlo",
                                  "podrías arreglarlo por favor", "arregla eso ahora"])
def test_every_way_of_asking_reaches_the_one_open_incident(how, line):
    said, posts = talk(line, how=how)
    assert said == [ASKED] and len(posts) == 1


@both
def test_several_open_asks_which(how):
    said, posts = talk("arréglalo", how=how, incidents=(GRAFANA, {**GRAFANA, "id": "inc_2", "service": "plex"}))
    assert "grafana, plex" in said[0] and posts == []


@both
def test_a_mangled_name_with_one_incident_asks_before_repairing_it(how):
    said, posts = talk("arregla el universo", how=how)
    assert said == ["No conozco universo. Repararía grafana. ¿Quieres que lo repare?"] and posts == []
    said, posts = talk("arregla el universo", "sí", how=how)
    assert said[1] == ASKED and [p for p, _ in posts] == ["/v1/incidents/inc_1/repair"]


@both
@pytest.mark.parametrize("line", ["no lo repares", "no lo arregles todavía", "no reinicies grafana"])
def test_a_refusal_touches_nothing(how, line):
    said, posts = talk(line, how=how)
    assert said == [HANDS_OFF] and posts == []


@pytest.mark.parametrize("line", ["reparación", "lo han reparado", "te levantas pronto", "se levanta tarde", "no hay soluciones"])
def test_words_that_only_look_like_the_verb_request_nothing(line):
    assert talk(line)[1] == []


@both
def test_saying_it_was_asked_is_not_saying_it_is_fixed(how):
    said, _ = talk("repáralo", how=how)
    assert about_infrastructure(said[0])  # it talks about repairing; the words below are what it must not say
    assert not any(w in said[0].lower() for w in ("reparado", "arreglado", "funciona", "hecho"))


@both
@pytest.mark.parametrize("line", ["Y puedes decirme cómo está ahora", "cómo está", "cómo está ahora", "y ahora cómo está",
                                  "sigue caído", "Y ahora como está el servicio", "y cómo va eso", "con la confirmación de que ha vuelto a funcionar",
                                  "Se ha sido reparado, gracias"])
def test_follow_ups_are_about_the_open_incident(how, line):
    said, _ = talk(line, how=how)
    assert said == ["grafana tiene una incidencia abierta: se ha caído"]


def test_never_an_entity_called_ahora():
    said, _ = talk("cómo está ahora", incidents=())
    assert said == ["Abiertas: 0."]


def test_follow_ups_prefer_the_service_named_last():
    said, _ = talk("estado de plex", "y ahora cómo está", incidents=())
    assert said == ["plex está funcionando."] * 2


def test_a_failed_name_is_not_remembered():
    said, _ = talk("estado de pepito", "cómo está")
    assert "No encuentro" in said[0] and said[1].startswith("grafana")


def test_a_name_around_the_verb_is_found():
    assert talk("Necesito que me digas si funciona el servicio de plex")[0] == ["plex está funcionando."]
    assert talk("plex sigue caído")[0] == ["plex está funcionando."]


def test_logs_without_a_name_are_the_open_incident():
    said, _ = talk("dame los logs")
    assert said[0].startswith("Logs de grafana.")


@both
@pytest.mark.parametrize("line", ["Hola", "hola", "Hola?", "Buenas", "¿Hola, qué tal?", "buenos días"])
def test_a_greeting_is_a_greeting(how, line):
    assert talk(line, how=how)[0] == [GREET]


@pytest.mark.parametrize("claim", ["grafana ha vuelto a funcionar.", "¡Todo está reparado!", "Ya lo he arreglado.", "Lo he reiniciado.",
                                   "El servicio está caído.", "He visto un error en los logs.", "Todo va bien.", "Está solucionado.",
                                   "Se ha levantado.", "El fallo se debe a la memoria."])
def test_claims_about_the_infrastructure_are_caught(claim):
    assert about_infrastructure(claim)


@pytest.mark.parametrize("line", ["Hola, dime.", "De nada.", "Vale, hasta luego.", "Aquí estoy para lo que necesites.", "Está bien."])
def test_small_talk_is_not(line):
    assert not about_infrastructure(line)
