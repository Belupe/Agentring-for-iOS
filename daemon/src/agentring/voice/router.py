"""Rules that answer the usual questions without the LLM. Anything else goes to the model.

Runs on the STT text, so the patterns allow for what whisper tends to mishear ("logs" comes out
as "locks"). Asking for a repair, which costs money, lives only here: the LLM can't trigger it,
and it can't say it happened either. Voice and text share all of this except the goodbye and how
long a log may be. What a request says is only ever a request: the worker's guard, budget and
signed approvals decide what happens.

A question about a repair is not a request, and neither is a name nobody recognises: both get a
"do you want me to repair it?", and only a yes on the very next turn of that call or chat asks for it.

On a call a repair doesn't end at asking: `RepairCall` stays on the line until Claude has no doubts.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

import httpx

from ..i18n import language, t
from .messages import TEXT_REQUESTER
from .ops import CALL_REQUESTER, Ops, RepairAsk, plain, speak_log, text_log

log = logging.getLogger("agentring.voice.router")


@dataclass(frozen=True)
class Patterns:
    """How one language asks for things. Runs on `plain()` text: lowercase, no accents."""

    goodbye: re.Pattern[str]
    greeting: re.Pattern[str]
    action: re.Pattern[str]  # an order to repair; the name, if any, follows it
    negated: re.Pattern[str]  # right before the verb: "don't restart it"
    wondering: re.Pattern[str]  # before the verb, in its clause: asks whether, not that
    supposing: re.Pattern[str]
    what_if_repaired: re.Pattern[str]
    yes: re.Pattern[str]
    nay: re.Pattern[str]
    down: re.Pattern[str]
    logs: re.Pattern[str]  # group x: the name after
    status: re.Pattern[str]  # groups x or y: the name after
    still: re.Pattern[str]
    trailer: re.Pattern[str]
    clause: re.Pattern[str]
    not_a_name: frozenset[str]  # words around a name that aren't one: "how is it now" names nothing
    logs_before: re.Pattern[str] | None = None  # group y: the name before ("grafana logs")
    status_before: re.Pattern[str] | None = None


ES_WHAT_IF = r"\b(?:que (?:pasa|pasaria|ocurre|ocurriria|sucede|sucederia) si\b|y si\s|(?<!ver )si (?=l(?:o|a|os|as|e) ))"
EN_WHAT_IF = r"\b(?:what (?:happens|would happen|if)\b|suppose\b|if (?:i|we|you|someone)\s)"

SPANISH = Patterns(
    goodbye=re.compile(r"\b(cuelga|adios|hasta luego|hasta manana|nada mas|eso es todo)\b"),
    greeting=re.compile(r"^\W*(?:(?:hola|buenas|buenos dias|buenas tardes|buenas noches|hey|ey|saludos|que tal|como estas"
                        r"|como te va)\W*)+$"),
    action=re.compile(r"(?<!se )\b(?:(?:repar|arregl|reinici|rearranc)"
                      r"(?:arlos|arlas|arlo|arla|amelo|amela|alos|alas|alo|ala|ame|ar|as|a|es|en|e)"
                      r"|(?:solucion|levant|arranc|recuper)(?:arlos|arlas|arlo|arla|alos|alas|alo|ala|ar|a))\b"),
    negated=re.compile(r"\bno (?:hay que |hace falta |quiero que )?(?:lo |la |los |las |me |le )?$"),
    # "podrías repararlo" and "puedes repararlo" are how people ask for things, but "tú podrías" asks about ability.
    wondering=re.compile(r"\bse (?:puede|pueden|podria|podrian|podra)\b|\b(?:es|seria) (?:posible|necesario|bueno|mejor)\b"
                         r"|\bhay (?:que|manera|forma|modo)\b|\bhabria que\b|\b(?:hace|haria) falta\b"
                         r"|\b(?:tengo|tenemos|tendria|tendrias|tendriamos|debo|debemos|deberia|deberias|deberiamos) (?:de |que )?"
                         r"|\b(?:conviene|convendria|compensa|merece la pena|vale la pena|crees que|quieres que|no se si)\b"
                         r"|\b(?:puedo|podemos|podriamos|sabes|sabrias)\b|\btu (?:puedes|podrias|podras)\b"
                         r"|\bcomo (?:se|puedo|podemos|hay|habria|hago)\b|\bcuanto\b|\bpor que\b|\bquien\b"),
    # Across commas too: "qué pasa si, por ejemplo, lo reinicias". "sí, repáralo" comes here as "si, reparalo".
    supposing=re.compile(ES_WHAT_IF),
    # "reinicio" is no order, so `action` doesn't see it.
    what_if_repaired=re.compile(ES_WHAT_IF + r"[^.;:?!]*\b(?:repar|arregl|reinici|rearranc|solucion|levant|arranc|recuper)\w*"),
    yes=re.compile(r"^\W*(?:(?:si|venga|dale|hazlo|vale|claro|adelante|ok|okay|de acuerdo|por favor|porfa)\b\W*)+$"),
    nay=re.compile(r"^\W*(?:(?:no|mejor no|ahora no|no gracias|no hace falta|dejalo)\b\W*)+$"),
    down=re.compile(r"que (se ha caido|ha caido|esta caido|hay caido|ha pasado|esta fallando)|algo caido"
                    r"|hay (alguna )?incidencia|como (esta|va) todo|va todo bien|esta todo bien|estado general"),
    # The STT hears "logs" as "locks".
    logs=re.compile(r"\b(logs?|locks?|logos?|registros?)\b(?:\s+(?:del?\s+)?(?:servicio\s+)?(?:el\s+|la\s+)?(?P<x>.+))?"),
    status=re.compile(r"(?:\bestado\b|\bsituacion\b)(?:\s+(?:del?\s+)?(?:servicio\s+)?(?:la\s+|el\s+)?(?P<x>.+))?"
                      r"|\bcomo\s+(?:esta|va|sigue)\b(?:\s+(?:el\s+servicio\s+)?(?:del?\s+)?(?:el\s+|la\s+|los\s+|las\s+)?"
                      r"(?P<y>.+))?"),
    still=re.compile(r"\b(?:sigue|continua)\s+(?:caid[oa]|fallando|rot[oa]|mal|igual|abajo|parad[oa]|sin funcionar)\b"
                     r"|\b(?:esta|estan)\s+caid[oa]s?\b|\b(?:funciona|funcionan|funcionando|funcionar)\b"
                     r"|\b(?:reparad|arreglad|solucionad|levantad|recuperad)[oa]\b"),
    trailer=re.compile(r"[\s.,;:?!]+$|\s+(por favor|porfa)$"),
    clause=re.compile(r"[,.;:?!]|\s(?:y|e|pero|porque|para|cuando|si|con|que)\s"),
    not_a_name=frozenset(
        "a acaba ahi ahora al antes asi aun bien bueno claude cosa cuanto dale de del digas e el en enseguida entonces es "
        "esa ese eso esta este esto gracias ha hoy inmediatamente la las lo los me mi misma mismo necesito nos otra oye por "
        "porfa favor pronto pues que rapido reparacion arreglo incidencia saber sabes se seguida servicio si sido sigue tal "
        "tema todavia todo tu vale venga vez y ya".split()),
)

ENGLISH = Patterns(
    goodbye=re.compile(r"\b(hang up|bye|goodbye|good bye|see you|talk later|that'?s all|that is all|nothing else)\b"),
    greeting=re.compile(r"^\W*(?:(?:hi|hello|hey|hiya|good morning|good afternoon|good evening|greetings|how are you(?: doing)?"
                        r"|how'?s it going|what'?s up|yo)\W*)+$"),
    # Bare verbs only: "fixed" or "restarted" report, they don't ask.
    action=re.compile(r"(?<!the )(?<!a )\b(?:repair|fix|restart|reboot|recover|restore)\b"),
    negated=re.compile(r"\b(?:don'?t|do not|no need to|never)\s+(?:you\s+)?$"),
    # "can you restart it" is how people ask for things; "should we restart it" asks whether.
    wondering=re.compile(r"\b(?:should|shall|must|can|could|may|might) (?:i|we)\b"
                         r"|\b(?:is it|would it be|it would be|it'?d be) (?:possible|necessary|worth|better|a good idea)\b"
                         r"|\bdo (?:i|we|you) (?:need|have|want) to\b|\b(?:would|will) it help\b"
                         r"|\b(?:do you think|i wonder|not sure (?:if|whether)|whether|are you able to)\b"
                         r"|\bhow (?:do|can|could|would|should|to)\b|\bhow much\b|\bwhy\b|\bwho\b"),
    supposing=re.compile(EN_WHAT_IF),
    what_if_repaired=re.compile(EN_WHAT_IF + r"[^.;:?!]*\b(?:repair|fix|restart|reboot|recover|restore)\w*"),
    yes=re.compile(r"^\W*(?:(?:yes|yeah|yep|yup|sure|go ahead|do it|ok|okay|alright|all right|please|of course|go on)\b\W*)+$"),
    nay=re.compile(r"^\W*(?:(?:no|nope|not now|no thanks|no thank you|better not|leave it|don'?t)\b\W*)+$"),
    down=re.compile(r"\bwhat(?:'s| is| has)? (?:down|broken|failing|wrong)\b|\bwhat (?:happened|went down)\b"
                    r"|\b(?:anything|something) (?:down|broken)\b|\bany (?:incidents?|outages?|problems?)\b"
                    r"|\bis everything (?:ok|okay|fine|alright|all right|up|working)\b|\bhow'?s everything\b"
                    r"|\bhow is everything\b|\boverall status\b|\bgeneral status\b"),
    logs=re.compile(r"\b(?:logs?|locks?)\b(?:\s+(?:of|for|from|on)\s+(?:the\s+)?(?:service\s+)?(?P<x>.+))?"),
    status=re.compile(r"\bstatus\b(?:\s+(?:of|for|on)\s+(?:the\s+)?(?:service\s+)?(?P<x>.+))?"
                      r"|\bhow(?:'s| is| are)\s+(?:the\s+)?(?:service\s+)?(?P<y>.+?)(?:\s+doing)?$"),
    still=re.compile(r"\b(?:still|keeps?)\s+(?:down|failing|broken|crashing|not working|dead)\b"
                     r"|\b(?:is|are)\s+(?:it\s+)?down\b|\b(?:works?|working|running)\b"
                     r"|\b(?:repaired|fixed|restored|recovered|back up)\b"),
    trailer=re.compile(r"[\s.,;:?!]+$|\s+(please|thanks|thank you)$"),
    clause=re.compile(r"[,.;:?!]|\s(?:and|but|because|so|when|if|with|that|then)\s"),
    not_a_name=frozenset(
        "a again all already also am an and any anything are as at back be been bit can claude could did do does doing "
        "done for from get give going has have how i if in incident is issue it it's its just let me my need now of on "
        "one or our please problem quick quickly repair right service so some something soon still sure tell thanks "
        "that the them then there these they thing this those to up us want was we what when which will with would yet "
        "you your".split()),
    logs_before=re.compile(r"(?P<y>[\w.-]+)(?:'s)?\s+(?:logs?|locks?)\b"),
    status_before=re.compile(r"(?P<y>[\w.-]+)(?:'s)?\s+status\b"),
)


def patterns() -> Patterns:
    return SPANISH if language() == "es" else ENGLISH


SPOKEN_QUESTION_CHARS = 280


@dataclass
class Reply:
    say: str
    end: bool = False
    then: Callable[[], Awaitable[Reply | None]] | None = None  # what follows on its own once this has been said


@dataclass
class CallTiming:
    poll_s: float = 1
    deadline_s: float = 30  # with nothing from the worker, after asking or after an answer
    filler_s: float = 8
    answer_s: float = 30  # from the end of the question
    confirm_s: float = 300  # a yes older than this is about something else


@dataclass
class Unconfirmed:
    """A repair that waits for a yes: as asked, on the name said or the incident guessed."""

    note: str
    name: str | None
    incident_id: str | None
    until: float


def cap_question(question: str) -> tuple[str, bool]:
    """All of a question on one line, short enough to follow by ear, and whether anything was left out."""
    text = " ".join(question.split())
    if len(text) <= SPOKEN_QUESTION_CHARS:
        return text, False
    return text[:SPOKEN_QUESTION_CHARS].rsplit(" ", 1)[0].rstrip(" ,;:") + ".", True


class RepairCall:
    """From "repair it" to the goodbye: Claude's doubts read out as written, and the user's answers taken back.

    No LLM here. The answer is data for Claude, never an approval: only a signature on the phone approves.
    Hanging up stops only this: the repair goes on, and a question left open goes out in writing.
    """

    def __init__(self, ops: Ops, repair: RepairAsk, timing: CallTiming):
        self.ops, self.repair, self.timing = ops, repair, timing
        self.active = True
        self._since = time.monotonic()
        self._filled = False
        self._question = ""  # what the user is being asked, as it was said
        self._cut = False
        self._answered: asyncio.Event | None = None

    def start(self) -> Reply:
        return Reply(t("router.already_asked" if self.repair.already_running else "router.passing_on"), then=self.next)

    def _end(self, say: str) -> Reply:
        self.active = False
        return Reply(say, end=True)

    async def _worker(self) -> dict[str, Any] | None:
        try:
            return await self.ops.repair_state()
        except (httpx.HTTPError, ValueError, KeyError) as e:
            log.warning("could not read the repair's state: %s", e)
            return None

    def _ask(self, question: str) -> Reply:
        self._question, self._cut = cap_question(question)
        self._answered = answered = asyncio.Event()

        async def listen() -> Reply | None:
            try:
                await asyncio.wait_for(answered.wait(), self.timing.answer_s)
            except asyncio.TimeoutError:
                return self._end(t("router.in_writing"))
            return None

        return Reply(t("router.asks", question=self._question), then=listen)

    async def next(self) -> Reply | None:
        """Waits for whatever the user should hear next: a question, the goodbye or a filler."""
        while self.active:
            state = await self._worker()
            if state is not None:
                current = state.get("current") or {}
                if current.get("repair_id") == self.repair.repair_id:
                    if current.get("phase") == "question" and current.get("question"):
                        return self._ask(current["question"])
                    if current.get("phase") == "working":
                        return self._end(t("router.no_doubts"))
                elif not state.get("queued"):
                    return self._end(t("router.keeps_going"))  # it is over already: the report is on its way
            elapsed = time.monotonic() - self._since
            if elapsed >= self.timing.deadline_s:
                return self._end(t("router.keeps_going"))
            if elapsed >= self.timing.filler_s and not self._filled:
                self._filled = True
                return Reply(t("router.still_thinking"), then=self.next)
            await asyncio.sleep(self.timing.poll_s)
        return None

    def _heard_back(self) -> None:
        if self._answered:
            self._answered.set()
        self._answered = None

    async def heard(self, text: str, plain_text: str) -> Reply:
        """What the user said while this is on the line. All of it stays here, away from the LLM."""
        waiting = self._answered is not None
        if patterns().goodbye.search(plain_text):
            self._heard_back()
            return self._end(t("router.in_writing" if waiting else "router.keeps_going"))
        if not waiting:
            return Reply(t("router.hold_on"))
        self._heard_back()
        answer = t("router.heard_cut", question=self._question, text=text) if self._cut else text
        try:
            taken = await self.ops.answer_repair(self.repair.incident_id, answer)
        except httpx.HTTPError as e:
            log.warning("could not pass the answer on: %s", e)
            return self._end(t("router.in_writing"))
        self._since, self._filled = time.monotonic(), False
        return Reply(t("router.answer_taken" if taken else "router.not_waiting"), then=self.next)


def _wondering(before: str) -> bool:
    """Whether what comes before a verb makes it a question. A comma starts afresh: "if you can, restart it"."""
    p = patterns()
    sentence = re.split(r"[.;:?!]", before)[-1]
    return bool(p.supposing.search(sentence) or p.wondering.search(sentence.rsplit(",", 1)[-1]))


def _name(text: str) -> str:
    previous = None
    while previous != text:
        previous, text = text, patterns().trailer.sub("", text)
    return text.strip()


def _subject(text: str) -> str:
    """The name in a phrase, or "" if the phrase only points at what we were already talking about."""
    words = _name(text).split()
    skip = patterns().not_a_name
    while words and words[0] in skip:
        words.pop(0)
    while words and words[-1] in skip:
        words.pop()
    return " ".join(words)


def _named_before(pattern: re.Pattern[str] | None, pt: str) -> str:
    """For languages that put the name first: "grafana logs", "grafana's status"."""
    m = pattern.search(pt) if pattern else None
    return _subject(m["y"]) if m else ""


def _clause(text: str) -> str:
    """Up to where the sentence moves on: in "fix it and send me an email" nothing names a service."""
    return patterns().clause.split(f" {text.strip()} ", maxsplit=1)[0]


class Router:
    """Keeps the last service named. Voice uses one per call; text one for the whole service."""

    def __init__(self, ops: Ops, timing: CallTiming | None = None):
        self.ops = ops
        self.timing = timing or CallTiming()
        self.last: str | None = None
        self.repair_call: RepairCall | None = None
        self.unconfirmed: dict[str, Unconfirmed] = {}  # by who asked: the text router is shared by every chat

    async def __call__(self, text: str) -> Reply | None:
        pt = plain(text)
        if self.repair_call and self.repair_call.active:
            return await self.repair_call.heard(text, pt)
        if reply := await self._repair(pt, text, CALL_REQUESTER, on_call=True):
            return reply
        if patterns().goodbye.search(pt):
            return Reply(t("router.goodbye"), end=True)
        return await self._ask(pt, speak_log)

    async def text(self, text: str, requested_by: str = TEXT_REQUESTER) -> Reply | None:
        """A written message: the same rules, with room for more than a spoken line of log."""
        pt = plain(text)
        return await self._repair(pt, text, requested_by) or await self._ask(pt, text_log)

    async def _repair(self, pt: str, text: str, requested_by: str, *, on_call: bool = False) -> Reply | None:
        p = patterns()
        waiting = self.unconfirmed.pop(requested_by, None)  # it lasts one turn, whatever that turn says
        if waiting and time.monotonic() < waiting.until:
            if p.yes.match(pt):
                return await self._request(waiting.name, waiting.note, requested_by, on_call, waiting.incident_id)
            if p.nay.match(pt):
                return Reply(t("router.hands_off"))
        actions = list(p.action.finditer(pt))
        if actions and p.negated.search(pt[: actions[0].start()]):
            return Reply(t("router.hands_off"))
        request = next((m for m in actions if not _wondering(pt[: m.start()])), None)
        m = request or (actions[0] if actions else p.what_if_repaired.search(pt))
        if not m:
            return None
        name = _subject(_clause(pt[m.end() :])) or None
        try:
            guess = await self.ops.guess(name) if name else None
            if guess:
                self._hold(requested_by, text, guess["service"], guess["id"])
                return Reply(t("router.confirm_guess", name=name, service=guess["service"]))
            if request:
                return await self._request(name, text, requested_by, on_call)
            only = None if name else await self.ops.open_incidents()
        except httpx.HTTPError as e:
            log.warning("repair request failed: %s", e)
            return Reply(t("router.repair_failed"))
        # What "it" means now: by the time of the yes another incident may be the only one open.
        self._hold(requested_by, text, name, only[0]["id"] if only and len(only) == 1 else None)
        return Reply(t("router.confirm"))

    def _hold(self, requested_by: str, note: str, name: str | None, incident_id: str | None) -> None:
        self.unconfirmed[requested_by] = Unconfirmed(note, name, incident_id, time.monotonic() + self.timing.confirm_s)

    async def _request(self, name: str | None, note: str, requested_by: str, on_call: bool,
                       incident_id: str | None = None) -> Reply:
        try:
            if incident_id:
                asked = await self.ops.repair_incident(incident_id, note, requested_by)
            else:
                asked = await self.ops.request_repair(name, note, requested_by)
        except httpx.HTTPError as e:
            log.warning("repair request failed: %s", e)
            return Reply(t("router.repair_failed"))
        self._remember(name, asked.say)
        if on_call and asked.repair_id:
            self.repair_call = RepairCall(self.ops, asked, self.timing)
            return self.repair_call.start()
        return Reply(asked.say)

    async def _ask(self, pt: str, render: Callable[[list[str]], str]) -> Reply | None:
        p = patterns()
        if p.greeting.match(pt):
            return Reply(t("router.greet"))
        if p.down.search(pt):
            return Reply(await self.ops.incidents())
        if m := p.logs.search(pt):
            name = _subject(m["x"] or "") or _named_before(p.logs_before, pt)
            return await self._about(name, lambda name: self.ops.logs(name, render))
        if m := p.status.search(pt):
            name = _subject(m["x"] or m["y"] or "") or _named_before(p.status_before, pt)
            return await self._about(name, self.ops.service_status)
        if m := p.still.search(pt):
            return await self._about(await self._named_around(pt, m), self.ops.service_status)
        return None

    async def _named_around(self, pt: str, m: re.Match[str]) -> str:
        """"grafana is still down", "tell me if the ssh service works": only a service the cerebro knows."""
        name = _subject(_clause(pt[m.end() :]))
        if not name:
            before = [w for w in re.findall(r"[\w.-]+", pt[: m.start()]) if w not in patterns().not_a_name]
            name = before[-1] if before else ""
        return name if name and await self.ops.find(name) else ""

    async def _about(self, name: str, read: Callable[[str], Awaitable[str]]) -> Reply:
        name = name or await self._current()
        if not name:
            return Reply(await self.ops.incidents())
        say = await read(name)
        self._remember(name, say)
        return Reply(say)

    async def _current(self) -> str:
        """What "how is it" means: the service named last, or else the only open incident."""
        if self.last:
            return self.last
        incidents = await self.ops.open_incidents()
        return incidents[0]["service"] if len(incidents) == 1 else ""

    def _remember(self, name: str | None, say: str) -> None:
        if name and not say.startswith(t("ops.not_found").split("{", 1)[0]):
            self.last = name
