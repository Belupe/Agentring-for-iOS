"""The rules that skip the LLM, and the vigía client behind them, in Spanish."""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest

pytest.importorskip("livekit")

from agentring.voice.ops import Ops, demux_docker, speak_log, target_of  # noqa: E402
from agentring.i18n import ES  # noqa: E402
from agentring.voice.router import SPOKEN_QUESTION_CHARS, CallTiming, Reply, Router, cap_question  # noqa: E402

# Spanish recognition and replies; test_router_en.py covers English.
ALREADY_ASKED, ANSWER_TAKEN, ASKS, CONFIRM, HANDS_OFF, HOLD_ON, IN_WRITING, KEEPS_GOING, NO_DOUBTS, NOT_WAITING, \
    PASSING_ON, STILL_THINKING = (ES[f"router.{k}"] for k in (
        "already_asked", "answer_taken", "asks", "confirm", "hands_off", "hold_on", "in_writing", "keeps_going",
        "no_doubts", "not_waiting", "passing_on", "still_thinking"))


@pytest.fixture(autouse=True)
def spanish(es):
    pass


GRAFANA_CHECK = "sudo docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' grafana"


def vigia(open_incidents=(), services=("grafana",), repair_status=202):
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.method, request.url.path, request.headers.get("authorization"),
                     request.content.decode()))
        path = request.url.path
        if path == "/v1/status":
            n = len(open_incidents)
            return httpx.Response(200, json={"summary": f"Hay {n} incidencias." if n else "Todo en orden.",
                                             "open": list(open_incidents)})
        if path == "/v1/brain/search":
            q = request.url.params["q"]
            return httpx.Response(200, json={"services": [{"name": s} for s in services if q in s]})
        if path.startswith("/v1/brain/service/"):
            return httpx.Response(200, json={"node": {"facts": {"check": GRAFANA_CHECK}}})
        if path.endswith("/repair"):
            return httpx.Response(repair_status, json={"repair": {"id": "r1"}})
        return httpx.Response(404, json={})

    return httpx.MockTransport(handler), seen


def docker(running=True, health=None, logs=b"todo bien\n"):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/json"):
            state = {"Status": "running" if running else "exited"}
            if health:
                state["Health"] = {"Status": health}
            return httpx.Response(200, json={"State": state})
        return httpx.Response(200, content=logs)

    return httpx.MockTransport(handler)


def route(text, *, transport=None, docker_transport=None):
    t, seen = (transport, []) if transport else vigia()

    async def run():
        ops = Ops("http://vigia", "api-key", "brain-token", transport=t, docker_transport=docker_transport or docker())
        reply = await Router(ops)(text)
        await ops.aclose()
        return reply

    return asyncio.run(run()), seen


@pytest.mark.parametrize("text", ["Vale, gracias, cuelga.", "Adiós", "Nada más.", "hasta luego"])
def test_goodbyes_hang_up(text):
    reply, _ = route(text)
    assert reply.end


@pytest.mark.parametrize("text", ["¿Qué se ha caído?", "que ha pasado", "¿Cómo está todo?", "¿Hay alguna incidencia?"])
def test_what_is_down_reads_the_vigia(text):
    reply, _ = route(text)
    assert reply.say == "Todo en orden."


@pytest.mark.parametrize("text", ["Estado de grafana.", "¿Cómo está grafana?", "¿Cómo va el grafana?", "estado del servicio grafana por favor"])
def test_status_of_a_service(text):
    reply, _ = route(text)
    assert reply.say == "grafana está funcionando."


def test_status_reports_what_it_really_sees():
    assert "no está funcionando" in route("estado de grafana", docker_transport=docker(running=False))[0].say
    assert "no está funcionando" in route("estado de grafana", docker_transport=docker(health="unhealthy"))[0].say


def test_status_prefers_the_open_incident():
    t, _ = vigia([{"id": "i1", "service": "grafana", "cause": "Sin memoria."}])
    assert "incidencia abierta: Sin memoria." in route("estado de grafana", transport=t)[0].say


def test_status_of_a_family_of_services_counts_them():
    t, _ = vigia(services=("app-supabase-db", "app-supabase-rest"))
    assert route("estado de supabase", transport=t)[0].say == "Los 2 servicios de supabase están bien."


def test_names_the_stt_mangles_are_recovered():
    t, _ = vigia(services=("app-supabase-db", "app-supabase-rest"))
    assert "supabase" in route("Estado de estupa base", transport=t)[0].say
    t, _ = vigia(services=("traefik",))
    assert route("Dame los logs de trait", transport=t)[0].say.startswith("Logs de traefik")
    t, _ = vigia(services=("traefik",))
    assert route("Dame los logs de trailpic", transport=t)[0].say.startswith("Logs de traefik")


def test_status_of_something_unknown_is_not_invented():
    assert "No encuentro" in route("estado de pepito")[0].say


def test_status_finds_the_name_inside_a_longer_phrase():
    t, _ = vigia(services=("proxmox",))
    assert route("¿Cómo está el backup de proxmox?", transport=t)[0].say.startswith("proxmox")


@pytest.mark.parametrize("text", ["Dame los logs de grafana.", "los locks de grafana", "logs del servicio grafana"])
def test_logs_tolerate_stt_mistakes(text):
    reply, _ = route(text)
    assert reply.say == "Logs de grafana. No veo errores. Lo último dice: todo bien."


def test_logs_say_the_errors_and_strip_what_must_not_be_read():
    lines = ["2026-10-31T10:00:00Z arrancando", "Error: password=hunter2 rejected by 192.168.1.10:5432", "fin"]
    out = speak_log(lines)
    assert out.startswith("Lo último con error dice") and "hunter2" not in out and "192.168" not in out


def test_logs_lose_colours_and_numbers_and_stay_short():
    out = speak_log(["\x1b[90m2026-10-31T10:00:00Z\x1b[0m \x1b[31mERR\x1b[0m error 500 " + "x" * 300, "ok"])
    assert "[" not in out and "500" not in out and len(out) < 170


def test_docker_stream_frames():
    frame = b"\x01\0\0\0" + (6).to_bytes(4, "big") + b"hola\n\n"
    assert demux_docker(frame) == ["hola", ""]
    assert demux_docker(b"plain tty\n") == ["plain tty"]


def test_target_comes_from_the_check_fact():
    assert (target_of({"check": GRAFANA_CHECK}).kind, target_of({"check": GRAFANA_CHECK}).name) == ("docker", "grafana")
    assert target_of({"check": "systemctl is-active billing.service"}).name == "billing.service"
    assert target_of({"check": "sudo docker service ps dokploy --no-trunc"}).kind == "none"
    assert target_of({"check": "systemctl is-active a;rm"}).kind == "none"
    assert target_of({}).kind == "none"


def test_repair_posts_the_only_open_incident():
    t, seen = vigia([{"id": "inc-1", "service": "traefik", "cause": "x"}])
    reply, _ = route("Repáralo tú.", transport=t)
    assert reply.say == PASSING_ON and reply.then and not reply.end
    post = next(s for s in seen if s[0] == "POST")
    assert post[1] == "/v1/incidents/inc-1/repair" and post[2] == "Bearer api-key"
    assert json.loads(post[3]) == {"requested_by": "llamada", "note": "Repáralo tú."}


def test_repair_asks_when_there_are_several():
    t, seen = vigia([{"id": "a", "service": "x", "cause": ""}, {"id": "b", "service": "y", "cause": ""}])
    assert "Dime cuál" in route("arréglalo", transport=t)[0].say
    assert not [s for s in seen if s[0] == "POST"]


def test_repair_with_nothing_open():
    assert "No hay ninguna" in route("repáralo")[0].say


def test_repair_already_requested_or_closed():
    t, _ = vigia([{"id": "a", "service": "x", "cause": ""}], repair_status=200)
    assert route("repáralo", transport=t)[0].say == ALREADY_ASKED
    t, _ = vigia([{"id": "a", "service": "x", "cause": ""}], repair_status=409)
    assert "ya está cerrada" in route("repáralo", transport=t)[0].say


def test_brain_uses_its_own_token():
    t, seen = vigia()
    route("estado de grafana", transport=t)
    tokens = {path: auth for _, path, auth, _ in seen}
    assert tokens["/v1/brain/search"] == "Bearer brain-token" and tokens["/v1/status"] == "Bearer api-key"


def test_restart_by_voice_goes_to_the_worker():
    t, seen = vigia([{"id": "a", "service": "grafana", "cause": ""}])
    assert route("Reinicia grafana", transport=t)[0].say == PASSING_ON
    assert [path for method, path, *_ in seen if method == "POST"] == ["/v1/incidents/a/repair"]


def test_anything_else_goes_to_the_llm():
    assert route("Anoche falló la copia, ¿qué hago?")[0] is None
    assert route("Explícame qué es un proxy inverso")[0] is None


GRAFANA_DOWN = [{"id": "inc-1", "service": "grafana", "cause": "x"}]
FAST = CallTiming(poll_s=0.001, deadline_s=0.05, filler_s=0.02, answer_s=0.02)


def worker(*states, repair_status=202, repair_body=None, answer_status=200):
    """A vigía whose worker goes through `states`, one per read of the status; the last one stays."""
    states, posts = list(states), []

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if request.method == "POST":
            posts.append((path, json.loads(request.content or b"{}"), request.headers.get("authorization")))
        if path == "/v1/status":
            state = states.pop(0) if len(states) > 1 else (states[0] if states else {})
            return httpx.Response(200, json={"summary": "", "open": GRAFANA_DOWN, "repair": state})
        if path == "/v1/brain/search":
            return httpx.Response(200, json={"services": [{"name": "grafana"}]})
        if path.endswith("/repair"):
            return httpx.Response(repair_status, json=repair_body or {"repair": {"id": "r1"}})
        if path.endswith("/answer"):
            return httpx.Response(answer_status, json={"ok": True})
        return httpx.Response(404, json={})

    return httpx.MockTransport(handler), posts


def phase(name, question=None, repair_id="r1"):
    return {"current": {"repair_id": repair_id, "phase": name, "question": question}, "queued": 0}


def dialogue(transport, *said):
    """Plays a call's repair: runs each `then` as the cascade would, and the user says `said` in turn."""

    async def run():
        ops = Ops("http://vigia", "api-key", "brain-token", transport=transport, docker_transport=docker())
        router = Router(ops, FAST)
        reply, heard = await router("repáralo"), []
        lines = list(said)
        while reply:
            heard.append(reply.say)
            if reply.end:
                break
            if reply.say.startswith("Claude pregunta") and lines:
                reply = await router(lines.pop(0))
                continue
            reply = await reply.then() if reply.then else None
        await ops.aclose()
        return heard

    return asyncio.run(run())


@pytest.mark.parametrize("repair_status,code,expected", [
    (503, "repair_disabled", "desactivadas"),
    (409, "monthly_budget_exhausted", "presupuesto"),
    (409, "not_open", "cerrada"),
])
def test_refused_repairs_answer_and_stay_on_the_line(repair_status, code, expected):
    t, _ = worker(repair_status=repair_status, repair_body={"error": {"code": code}})
    reply, _ = route("repáralo", transport=t)
    assert expected in reply.say and not reply.end and reply.then is None


def test_several_incidents_ask_which_and_stay_on_the_line():
    t, _ = vigia([{"id": "a", "service": "x", "cause": ""}, {"id": "b", "service": "y", "cause": ""}])
    reply, _ = route("arréglalo", transport=t)
    assert "Dime cuál" in reply.say and not reply.end and reply.then is None


def test_a_failed_request_and_a_negated_one_stay_on_the_line():
    def broken(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return httpx.Response(500, json={})
        return httpx.Response(200, json={"summary": "", "open": GRAFANA_DOWN})

    reply, _ = route("repáralo", transport=httpx.MockTransport(broken))
    assert "No he podido" in reply.say and not reply.end and reply.then is None
    reply, seen = route("no lo repares")
    assert reply.say == "Vale, no toco nada." and not reply.end and reply.then is None
    assert not [s for s in seen if s[0] == "POST"]


def test_no_doubts_says_goodbye_and_hangs_up():
    t, _ = worker(phase("checking_doubts"), phase("working"))
    assert dialogue(t) == [PASSING_ON, NO_DOUBTS]


def test_an_already_running_repair_is_followed_too():
    t, _ = worker(phase("working"), repair_status=200)
    assert dialogue(t) == [ALREADY_ASKED, NO_DOUBTS]


def test_a_question_goes_to_the_user_and_the_answer_back_until_no_doubts():
    t, posts = worker(phase("checking_doubts"), phase("question", "¿Corto\nsesiones?"), phase("checking_doubts"),
                      phase("question", "¿Y la caché?"), phase("working"))
    heard = dialogue(t, "Sí, córtalas.", "Bórrala si hace falta.")
    assert heard == [PASSING_ON, ASKS.format(question="¿Corto sesiones?"), ANSWER_TAKEN,
                     ASKS.format(question="¿Y la caché?"), ANSWER_TAKEN, NO_DOUBTS]
    answers = [(body, auth) for path, body, auth in posts if path.endswith("/inc-1/answer")]
    assert answers == [({"answer": "Sí, córtalas.", "answered_by": "llamada"}, "Bearer api-key"),
                       ({"answer": "Bórrala si hace falta.", "answered_by": "llamada"}, "Bearer api-key")]


def test_a_filler_then_the_deadline_never_leave_silence():
    t, _ = worker(phase("checking_doubts"))
    assert dialogue(t) == [PASSING_ON, STILL_THINKING, KEEPS_GOING]


def test_the_deadline_also_holds_if_the_vigia_stops_answering():
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/v1/brain/search":
            return httpx.Response(200, json={"services": []})
        if request.method == "POST":
            return httpx.Response(202, json={"repair": {"id": "r1"}})
        calls.append(path)
        if len(calls) > 1:
            return httpx.Response(500, json={})
        return httpx.Response(200, json={"summary": "", "open": GRAFANA_DOWN})

    assert dialogue(httpx.MockTransport(handler)) == [PASSING_ON, STILL_THINKING, KEEPS_GOING]


def test_a_repair_that_is_already_over_ends_the_call():
    t, _ = worker({"current": None, "queued": 0})
    assert dialogue(t) == [PASSING_ON, KEEPS_GOING]


def test_a_queued_repair_is_waited_for_up_to_the_deadline():
    t, _ = worker({"current": {"repair_id": "other", "phase": "working", "question": None}, "queued": 1})
    assert dialogue(t) == [PASSING_ON, STILL_THINKING, KEEPS_GOING]


def test_silence_after_a_question_hands_it_to_the_written_path():
    t, posts = worker(phase("question", "¿Sigo?"))
    assert dialogue(t) == [PASSING_ON, ASKS.format(question="¿Sigo?"), IN_WRITING]
    assert not [p for p in posts if p[0].endswith("/answer")]


def test_a_goodbye_is_not_an_answer():
    t, posts = worker(phase("question", "¿Sigo?"))
    assert dialogue(t, "Adiós.") == [PASSING_ON, ASKS.format(question="¿Sigo?"), IN_WRITING]
    assert not [p for p in posts if p[0].endswith("/answer")]


def test_an_answer_nobody_waits_for_moves_on():
    t, _ = worker(phase("checking_doubts"), phase("question", "¿Sigo?"), {"current": None, "queued": 0}, answer_status=409)
    assert dialogue(t, "Sí.") == [PASSING_ON, ASKS.format(question="¿Sigo?"), NOT_WAITING, KEEPS_GOING]


def test_an_answer_that_cannot_be_delivered_goes_in_writing():
    t, _ = worker(phase("question", "¿Sigo?"), answer_status=500)
    assert dialogue(t, "Sí.") == [PASSING_ON, ASKS.format(question="¿Sigo?"), IN_WRITING]


def test_what_is_said_while_waiting_never_leaves_the_repair_call():
    t, _ = worker(phase("checking_doubts"))

    async def run():
        ops = Ops("http://vigia", "k", "b", transport=t, docker_transport=docker())
        router = Router(ops, FAST)
        await router("repáralo")
        chatter = await router("cuéntame un chiste")
        bye = await router("cuelga")
        await ops.aclose()
        return chatter, bye

    chatter, bye = asyncio.run(run())
    assert chatter == Reply(HOLD_ON)
    assert bye == Reply(KEEPS_GOING, end=True)


def test_a_text_message_never_hangs_up_or_stays_waiting():
    t, _ = worker(phase("question", "¿Sigo?"))

    async def run():
        ops = Ops("http://vigia", "k", "b", transport=t, docker_transport=docker())
        router = Router(ops, FAST)
        reply = await router.text("repara grafana", "mensaje")
        await ops.aclose()
        return reply, router.repair_call

    reply, repair_call = asyncio.run(run())
    assert reply.say.startswith("Le he pedido a Claude") and not reply.end and reply.then is None
    assert repair_call is None


def test_a_long_question_is_cut_at_a_word_and_claude_is_told_what_was_heard():
    long = "¿Puedo reiniciar el servicio aunque corte sesiones? " * 20
    spoken, cut = cap_question(long)
    assert cut and len(spoken) <= SPOKEN_QUESTION_CHARS + 1 and spoken.endswith(".") and not spoken.endswith(" .")
    assert cap_question("¿Sigo?") == ("¿Sigo?", False)
    t, posts = worker(phase("checking_doubts"), phase("question", long), phase("working"))
    dialogue(t, "Sí.")
    answer = next(body["answer"] for path, body, _ in posts if path.endswith("/answer"))
    assert answer == f"(Por teléfono solo oyó: «{spoken}») Sí."


ONE_OPEN = [{"id": "inc-1", "service": "traefik", "cause": "x"}]


def posts(seen):
    return [(path, json.loads(body)) for method, path, _, body in seen if method == "POST"]


def turns(*said, incidents=ONE_OPEN, text=False, timing=None, services=("grafana",)):
    """One conversation. A turn is what was said, or (what was said, who said it) in a chat."""
    t, seen = vigia(incidents, services=services)

    async def run():
        ops = Ops("http://vigia", "api-key", "brain-token", transport=t, docker_transport=docker())
        router = Router(ops, timing)
        replies = []
        for turn in said:
            line, by = turn if isinstance(turn, tuple) else (turn, "mensaje")
            replies.append(await (router.text(line, by) if text else router(line)))
        await ops.aclose()
        return replies

    return asyncio.run(run()), seen


@pytest.mark.parametrize("text", ["podrías repararlo y mandarme un correo", "vale, repáralo tú", "arréglalo", "levántalo",
                                  "reinícialo", "¿podrías repararlo y mandarme un correo?", "repáralo tú mismo",
                                  "arréglalo cuanto antes", "sí, repáralo", "si se puede, repáralo",
                                  "como está caído, repáralo", "a ver si lo arreglas", "¿se puede reparar? pues repáralo"])
@pytest.mark.parametrize("written", [False, True])
def test_a_request_fires_at_once(text, written):
    replies, seen = turns(text, text=written)
    assert [p for p, _ in posts(seen)] == ["/v1/incidents/inc-1/repair"]
    assert posts(seen)[0][1]["note"] == text and replies[0].say != CONFIRM


QUESTIONS = ["¿se puede reparar?", "¿hay que repararlo?", "¿qué pasa si lo reinicio?", "¿tú podrías repararlo?",
             "se puede reparar", "hay que repararlo", "que pasa si lo reinicio", "tu podrias arreglarlo",
             "¿y si lo reinicias?", "¿qué pasaría si, por ejemplo, lo reinicias?", "¿se podría levantar?",
             "¿habría que reiniciarlo?", "¿cuánto cuesta repararlo?", "si lo reinicio, ¿se arregla?"]


@pytest.mark.parametrize("text", QUESTIONS)
@pytest.mark.parametrize("written", [False, True])
def test_a_question_only_asks_back(text, written):
    replies, seen = turns(text, text=written)
    assert replies[0].say == CONFIRM and posts(seen) == []


@pytest.mark.parametrize("question", QUESTIONS)
@pytest.mark.parametrize("yes", ["sí", "Sí.", "venga", "dale", "hazlo", "sí, hazlo", "venga, dale"])
def test_a_yes_fires_it_with_the_question_as_note(question, yes):
    replies, seen = turns(question, yes)
    assert posts(seen) == [("/v1/incidents/inc-1/repair", {"requested_by": "llamada", "note": question})]
    assert replies[1].say == PASSING_ON and replies[1].then


def test_a_yes_in_a_chat_is_answered_in_writing():
    replies, seen = turns(("¿se puede reparar?", "mensaje de a"), ("sí", "mensaje de a"), text=True)
    assert posts(seen) == [("/v1/incidents/inc-1/repair", {"requested_by": "mensaje de a", "note": "¿se puede reparar?"})]
    assert "Le he pedido a Claude" in replies[1].say


def test_a_question_keeps_the_service_it_named():
    replies, seen = turns("¿se puede reparar grafana?", "sí", incidents=[{"id": "g", "service": "grafana", "cause": ""}])
    assert replies[0].say == CONFIRM and posts(seen)[0][0] == "/v1/incidents/g/repair"


@pytest.mark.parametrize("between", ["no", "Anoche falló la copia, ¿qué hago?", "estado de grafana", "sí, pero luego",
                                     "¿y tú qué harías?"])
def test_the_yes_counts_only_on_the_next_turn(between):
    _, seen = turns("¿se puede reparar?", between, "sí")
    assert posts(seen) == []


def test_a_no_hears_hands_off():
    assert turns("¿hay que repararlo?", "no")[0][1].say == HANDS_OFF


def test_a_yes_with_nothing_asked_requests_nothing():
    replies, seen = turns("sí")
    assert replies[0] is None and posts(seen) == []


def test_a_yes_does_not_cross_chats():
    _, seen = turns(("¿se puede reparar?", "mensaje de a"), ("sí", "mensaje de b"), text=True)
    assert posts(seen) == []


def test_a_yes_does_not_cross_calls():
    t, seen = vigia(ONE_OPEN)

    async def run():
        ops = Ops("http://vigia", "api-key", "brain-token", transport=t, docker_transport=docker())
        await Router(ops)("¿se puede reparar?")
        await Router(ops)("sí")
        await ops.aclose()

    asyncio.run(run())
    assert posts(seen) == []


def test_a_late_yes_requests_nothing():
    _, seen = turns(("¿se puede reparar?", "mensaje"), ("sí", "mensaje"), text=True, timing=CallTiming(confirm_s=0))
    assert posts(seen) == []


def test_a_yes_stays_on_the_incident_it_was_about():
    still_open = list(ONE_OPEN)
    t, seen = vigia(still_open)

    async def run():
        ops = Ops("http://vigia", "api-key", "brain-token", transport=t, docker_transport=docker())
        router = Router(ops)
        await router("¿se puede reparar?")
        still_open[0] = {"id": "inc-2", "service": "otro", "cause": "x"}
        reply = await router("sí")
        await ops.aclose()
        return reply

    assert "ya no está abierta" in asyncio.run(run()).say and posts(seen) == []


def test_an_unknown_name_says_what_it_would_repair_and_waits():
    replies, seen = turns("reinicia grafina", "sí", services=())
    assert replies[0].say == f"No conozco grafina. Repararía traefik. {CONFIRM}"
    assert posts(seen) == [("/v1/incidents/inc-1/repair", {"requested_by": "llamada", "note": "reinicia grafina"})]


def test_a_name_that_only_sounds_like_a_service_waits_for_the_yes():
    grafana_open = [{"id": "inc-1", "service": "grafana", "cause": "x"}]
    replies, seen = turns("arregla la cosita rara", "sí", incidents=grafana_open)
    assert replies[0].say == f"No conozco cosita rara. Repararía grafana. {CONFIRM}"
    assert [p for p, _ in posts(seen)] == ["/v1/incidents/inc-1/repair"]


def test_a_guessed_service_that_is_not_the_open_incident_is_said_by_name():
    replies, seen = turns("arregla la cosita rara", incidents=ONE_OPEN)
    assert "Repararía grafana" in replies[0].say and posts(seen) == []


def test_a_name_said_right_repairs_at_once():
    grafana_open = [{"id": "inc-1", "service": "grafana", "cause": "x"}]
    _, seen = turns("arregla grafana", incidents=grafana_open)
    assert [p for p, _ in posts(seen)] == ["/v1/incidents/inc-1/repair"]


def test_an_unknown_name_in_a_question_asks_once():
    replies, seen = turns("¿se puede reparar plutón?", "sí", services=())
    assert replies[0].say.endswith(CONFIRM) and "traefik" in replies[0].say
    assert [p for p, _ in posts(seen)] == ["/v1/incidents/inc-1/repair"]


def test_an_unknown_name_with_a_no_requests_nothing():
    _, seen = turns("reinicia plutón", "no", services=())
    assert posts(seen) == []


@pytest.mark.parametrize("text", ["no hay que repararlo", "no hace falta reiniciarlo"])
def test_saying_it_is_not_needed_touches_nothing(text):
    replies, seen = turns(text)
    assert replies[0].say == HANDS_OFF and posts(seen) == []
