"""What the voice AI can find out about the infrastructure, in sentences ready to be read aloud.

Reads the vigía (status, incidents, cerebro) and does read-only checks: the Docker socket is only
ever sent GETs and service names come from the cerebro, never straight from the caller or the LLM.
"""

from __future__ import annotations

import asyncio
import difflib
import functools
import logging
import os
import re
import unicodedata
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import httpx

from ..i18n import language, t
from .tools import Tool

log = logging.getLogger("agentring.voice.ops")

MAX_MATCHES = 12
MAX_WORDS = 12
MAX_ANSWER_CHARS = 2000
SPOKEN_LOG_CHARS = 120
TEXT_LOG_LINES = 4
TEXT_LOG_CHARS = 200
DEFAULT_VIGIA_URL = "http://127.0.0.1:8097"
# The vigía's worker matches this exact value to tell a live call from other requesters.
CALL_REQUESTER = "llamada"
# Common self-hosted names the STT has never heard: "estupa base" is supabase, "trait" is traefik.
# AGENTRING_LOCAL_KNOWN_NAMES (comma-separated) adds the operator's own.
DEFAULT_KNOWN_NAMES = ("supabase", "traefik", "grafana", "gitlab", "proxmox", "nextcloud", "jellyfin", "portainer",
                       "cloudflared", "postgres", "docker", "nginx")
SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.@-]*$")
ERRORISH = re.compile(r"error|fail|fatal|panic|exception|denied|refused|timeout", re.I)
SECRETISH = re.compile(r"(password|passwd|token|secret|api[_-]?key|authorization)\S*\s*[=:]\s*(?:bearer\s+)?\S+|bearer\s+\S+|eyJ[\w-]{10,}\.\S+",
                       re.I)
ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]|\[\d{1,3}(;\d{1,3})*m")
TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}\S*\s*")
NOISE = re.compile(r"https?://\S+|\b[0-9a-f]{12,}\b|\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b|/\S+")


# What the LLM may never state, nor be asked: it only sees small talk. Also the test of its output.
INFRA_WORDS = {
    "es": (r"servicios?|servidor(es)?|contenedor(es)?|vms?|maquinas? virtual(es)?"
           r"|nas|discos?|memoria|ram|cpu|backups?|copias? de seguridad|caid[oa]s?|caer|cayo|incidencias?|vigia|cerebro"
           r"|logs?|registros?|puertos?|tunel(es)?|cloudflare|despliegues?|desplegad[oa]s?|dominios?|certificados?"
           r"|bases? de datos|infraestructura|red|ips?|uptime|reinici\w*|funciona\w*|repar\w*|arregl\w*|solucion\w*"
           r"|levantad[oa]s?|arrancad[oa]s?|recuperad[oa]s?|resuelt[oa]s?|errore?s?|fallos?|fall[oa]\w*|sistemas?"
           r"|todo (?:esta |va )?(?:bien|correcto|en orden|perfecto)"),
    "en": (r"services?|servers?|containers?|vms?|virtual machines?"
           r"|nas|disks?|drives?|memory|ram|cpu|backups?|down|outages?|crash\w*|incidents?|vigia|cerebro"
           r"|logs?|ports?|tunnels?|cloudflare|deploy\w*|domains?|certificates?|certs?"
           r"|databases?|infrastructure|network\w*|ips?|uptime|restart\w*|reboot\w*|running|working|works?"
           r"|repair\w*|fix\w*|solved|resolved|recovered|restored|back up|errors?|failures?|fail\w*|systems?"
           r"|(?:everything|all) (?:is |looks )?(?:fine|ok|okay|good|well|in order|healthy|perfect)|all good"),
}


def known_names() -> tuple[str, ...]:
    extra = [plain(n.strip()) for n in os.environ.get("AGENTRING_LOCAL_KNOWN_NAMES", "").split(",") if n.strip()]
    return DEFAULT_KNOWN_NAMES + tuple(n for n in extra if n not in DEFAULT_KNOWN_NAMES)


@functools.lru_cache(maxsize=8)
def _infra(lang: str, names: tuple[str, ...], host: str) -> re.Pattern[str]:
    words = [re.escape(n) for n in names] + ([re.escape(host)] if host else [])
    return re.compile(r"\b(" + "|".join(words) + "|" + INFRA_WORDS[lang] + r")\b")


def infra_pattern() -> re.Pattern[str]:
    """The guard for the active language, with the known service names and the host's own name."""
    return _infra(language(), known_names(), plain(os.environ.get("VIGIA_HOST_NAME", "").strip()))


def about_infrastructure(text: str) -> bool:
    return bool(infra_pattern().search(plain(text)))


def plain(text: str) -> str:
    """Lowercase without accents: STT output differs in both."""
    text = unicodedata.normalize("NFD", text.lower())
    return "".join(c for c in text if unicodedata.category(c) != "Mn")


def speak_log(lines: list[str]) -> str:
    """The lines worth saying out loud from a log: the last errors, or else the last line."""
    lines = [TIMESTAMP.sub("", ANSI.sub("", ln)).strip() for ln in lines if ln.strip()]
    if not lines:
        return t("ops.log_empty")
    errors = [ln for ln in lines if ERRORISH.search(ln)]
    # Over the phone one short line is all anyone follows, and numbers read aloud are noise.
    picked = (errors or lines)[-1]
    clean = re.sub(r"\d+", "", NOISE.sub("", SECRETISH.sub("", picked)))
    clean = re.sub(r"[^\w\s.,:áéíóúñÁÉÍÓÚÑ-]|\s+", " ", clean)[:SPOKEN_LOG_CHARS].strip(" :-.,")
    return t("ops.log_last_error" if errors else "ops.log_last_line", line=clean)


def text_log(lines: list[str]) -> str:
    """The same choice as `speak_log` for a text message: a few lines, numbers kept, secrets, links and paths out."""
    lines = [TIMESTAMP.sub("", ANSI.sub("", ln)).strip() for ln in lines if ln.strip()]
    if not lines:
        return t("ops.log_empty")
    errors = [ln for ln in lines if ERRORISH.search(ln)]
    picked = [NOISE.sub("", SECRETISH.sub("", ln)).strip()[:TEXT_LOG_CHARS] for ln in (errors or lines)[-TEXT_LOG_LINES:]]
    intro = t("ops.log_errors" if errors else "ops.log_lines")
    return "\n".join([intro, *filter(None, picked)])


def demux_docker(raw: bytes) -> list[str]:
    """Docker's log stream: 8-byte header per frame, unless the container has a TTY."""
    if not raw or raw[0] not in (0, 1, 2) or raw[1:4] != b"\0\0\0":
        return raw.decode("utf-8", "replace").splitlines()
    out, i = bytearray(), 0
    while i + 8 <= len(raw):
        size = int.from_bytes(raw[i + 4 : i + 8], "big")
        out += raw[i + 8 : i + 8 + size]
        i += 8 + size
    return out.decode("utf-8", "replace").splitlines()


@dataclass
class RepairAsk:
    """What came of asking for a repair. `repair_id` is set only if the worker has it: a call can then follow it."""

    say: str
    repair_id: str | None = None
    incident_id: str = ""
    already_running: bool = False


@dataclass
class Target:
    """How to look at a service directly, taken from its `check` fact in the cerebro."""

    kind: str  # docker | systemd | none
    name: str = ""


def target_of(facts: dict[str, Any]) -> Target:
    check = str(facts.get("check") or "")
    m = re.match(r"(?:sudo )?systemctl is-active (\S+)$", check)
    if m and SAFE_NAME.match(m[1]):
        return Target("systemd", m[1])
    m = re.match(r"(?:sudo )?docker inspect .* (\S+)$", check)
    if m and SAFE_NAME.match(m[1]):
        return Target("docker", m[1])
    return Target("none")


class Ops:
    def __init__(self, vigia_url: str, api_key: str, brain_token: str, *,
                 docker_socket: str = "/var/run/docker.sock", transport: httpx.AsyncBaseTransport | None = None,
                 docker_transport: httpx.AsyncBaseTransport | None = None):
        self.url = vigia_url.rstrip("/")
        self.api_key, self.brain_token = api_key, brain_token
        self._http = httpx.AsyncClient(transport=transport, timeout=4)
        self._docker = httpx.AsyncClient(
            transport=docker_transport or httpx.AsyncHTTPTransport(uds=docker_socket),
            base_url="http://docker", timeout=4)

    @classmethod
    def from_env(cls) -> Ops:
        return cls(os.environ.get("AGENTRING_LOCAL_VIGIA_URL") or DEFAULT_VIGIA_URL,
                   os.environ.get("VIGIA_API_KEY") or "", os.environ.get("VIGIA_BRAIN_TOKEN") or "")

    async def aclose(self) -> None:
        await self._http.aclose()
        await self._docker.aclose()

    async def _vigia(self, path: str, **params: Any) -> Any:
        r = await self._http.get(f"{self.url}{path}", params=params,
                                 headers={"authorization": f"Bearer {self.api_key}"})
        r.raise_for_status()
        return r.json()

    async def _brain(self, path: str, **params: Any) -> Any:
        r = await self._http.get(f"{self.url}/v1/brain{path}", params=params,
                                 headers={"authorization": f"Bearer {self.brain_token}"})
        r.raise_for_status()
        return r.json()

    async def status(self) -> str:
        return (await self._vigia("/v1/status"))["summary"]

    async def open_incidents(self) -> list[dict[str, Any]]:
        return (await self._vigia("/v1/status"))["open"]

    async def incidents(self) -> str:
        """Answer to "what is down?"."""
        return await self.status()

    async def find(self, name: str) -> list[str]:
        return (await self._lookup(name))[1]

    async def _lookup(self, name: str) -> tuple[str, list[str]]:
        """The name as it should be said, and the services it means, best match first."""
        words = [w for w in re.split(r"\s+", plain(name).strip(" .,;:?!¿¡")) if w]
        whole = " ".join(words)
        for q in (whole, "".join(words), *reversed(words)):
            if len(q) < 3:
                continue
            found = await self._services(q)
            exact = [s for s in found if plain(s) == q]
            if exact or found:
                return q, (exact or found)[:MAX_MATCHES]
            close = difflib.get_close_matches(q, known_names(), n=1, cutoff=0.5)
            if close:
                found = await self._services(close[0])
                if found:
                    return close[0], ([s for s in found if plain(s) == close[0]] or found)[:MAX_MATCHES]
        return name, []

    async def _services(self, q: str) -> list[str]:
        return [s["name"] for s in (await self._brain("/search", q=q)).get("services", [])]

    async def _target(self, service: str) -> Target:
        detail = await self._brain(f"/service/{service}")
        return target_of(detail["node"].get("facts") or {})

    async def _alive(self, t: Target) -> bool | None:
        """True or False from a direct look; None if it can't be checked from here."""
        try:
            if t.kind == "docker":
                r = await self._docker.get(f"/containers/{t.name}/json")
                r.raise_for_status()
                state = r.json()["State"]
                health = (state.get("Health") or {}).get("Status")
                return state.get("Status") == "running" and health != "unhealthy"
            if t.kind == "systemd":
                proc = await asyncio.create_subprocess_exec(
                    "systemctl", "is-active", t.name, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
                out, _ = await asyncio.wait_for(proc.communicate(), 3)
                return out.decode().strip() == "active"
        except (httpx.HTTPError, OSError, asyncio.TimeoutError, KeyError) as e:
            log.warning("check of %s failed: %s", t.name, e)
        return None

    async def service_status(self, name: str) -> str:
        said, found = await self._lookup(name)
        if not found:
            return t("ops.not_found", name=name)
        incidents = {i["service"]: i for i in await self.open_incidents()}
        if len(found) == 1:
            s = found[0]
            alive = await self._alive(await self._target(s))
            incident = incidents.get(s)
            if incident:
                return t("ops.open_incident", service=s, cause=incident["cause"])
            if alive is None:
                return t("ops.unverified", service=s)
            return t("ops.running" if alive else "ops.not_running", service=s)
        results = await asyncio.gather(*[self._one_alive(s) for s in found])
        down = [s for s, alive in results if alive is False or s in incidents]
        if down:
            return t("ops.family_down", count=len(found), name=said, down=", ".join(down))
        return t("ops.family_ok", count=len(found), name=said)

    async def _one_alive(self, service: str) -> tuple[str, bool | None]:
        return service, await self._alive(await self._target(service))

    async def mentions_service(self, text: str) -> bool:
        """Whether a word of `text` is part of a service's name in the cerebro."""
        words = [w for w in re.findall(r"[a-z0-9_-]{4,}", plain(text))][:MAX_WORDS]
        for w in words:
            if any(w in plain(s) for s in await self._services(w)):
                return True
        return False

    async def logs(self, name: str, render: Callable[[list[str]], str] = speak_log) -> str:
        found = await self.find(name)
        if not found:
            return t("ops.not_found", name=name)
        s = found[0]
        target = await self._target(s)
        try:
            lines = await self._log_lines(target)
        except (httpx.HTTPError, OSError, asyncio.TimeoutError) as e:
            log.warning("logs of %s failed: %s", s, e)
            lines = None
        if lines is None:
            return t("ops.logs_unreadable", service=s)
        return t("ops.logs_of", service=s, log=render(lines))

    async def _log_lines(self, t: Target) -> list[str] | None:
        if t.kind == "docker":
            r = await self._docker.get(f"/containers/{t.name}/logs",
                                       params={"stdout": 1, "stderr": 1, "tail": 30})
            r.raise_for_status()
            return demux_docker(r.content)
        if t.kind == "systemd":
            proc = await asyncio.create_subprocess_exec(
                "journalctl", "-u", t.name, "-n", "30", "--no-pager", "-o", "cat",
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
            out, _ = await asyncio.wait_for(proc.communicate(), 3)
            return out.decode("utf-8", "replace").splitlines()
        return None

    async def repair_state(self) -> dict[str, Any]:
        """The worker's side of the vigía's status: who is working, and on what."""
        return (await self._vigia("/v1/status")).get("repair") or {}

    async def answer_repair(self, incident_id: str, answer: str) -> bool:
        """Passes the user's words to Claude's open question. False if nothing is waiting any more."""
        r = await self._http.post(f"{self.url}/v1/incidents/{incident_id}/answer", headers=self._bearer(),
                                  json={"answer": answer[:MAX_ANSWER_CHARS], "answered_by": CALL_REQUESTER})
        if r.status_code == 409:
            return False
        r.raise_for_status()
        return True

    async def request_repair(self, name: str | None, note: str, requested_by: str) -> RepairAsk:
        """Asks the vigía's worker to repair. Says only that it was asked: whether it worked is the
        worker's to report. A service named is taken at its word: it never lands on another service's
        incident, and with none open it gets a manual one. The note is the request, never an approval."""
        incidents = await self.open_incidents()
        if not name:
            if not incidents:
                return RepairAsk(t("ops.no_incidents"))
            if len(incidents) > 1:
                return RepairAsk(t("ops.several_incidents", services=", ".join(i["service"] for i in incidents)))
            return await self._request_repair(incidents[0], note, requested_by)
        found = await self._named(name)
        if not found:
            return RepairAsk(t("ops.not_found", name=name))
        if len(found) > 1:
            return RepairAsk(t("ops.which", services=", ".join(found)))
        service = found[0]
        incident = next((i for i in incidents if i["service"] == service or service in (i.get("affected") or [])), None)
        if incident is None:
            r = await self._http.post(f"{self.url}/v1/incidents", headers=self._bearer(),
                                      json={"service": service, "note": note[:2000], "requested_by": requested_by})
            if r.status_code in (404, 422):
                return RepairAsk(t("ops.nothing_to_check", service=service))
            r.raise_for_status()
            incident = r.json()
        return await self._request_repair(incident, note, requested_by)

    async def _named(self, name: str) -> list[str]:
        said, found = await self._lookup(name)
        return [s for s in found if plain(said) in plain(s)]  # the search also matches facts about a service

    async def guess(self, name: str) -> dict[str, Any] | None:
        """What a name that matches no service could mean: the service it sounds like, or else the only
        incident open. A guess, because the recogniser mishears names and a repair costs money: it has
        to be confirmed before it runs."""
        said, found = await self._lookup(name)
        named = [s for s in found if plain(said) in plain(s)]
        if len(named) == 1 and plain(said) not in plain(name).replace(" ", ""):
            return {"service": named[0], "id": None}
        if named:
            return None
        incidents = await self.open_incidents()
        return incidents[0] if len(incidents) == 1 else None

    async def repair_incident(self, incident_id: str, note: str, requested_by: str) -> RepairAsk:
        """The very incident the user said yes to, if it is still open."""
        incident = next((i for i in await self.open_incidents() if i["id"] == incident_id), None)
        if incident is None:
            return RepairAsk(t("ops.incident_gone"))
        return await self._request_repair(incident, note, requested_by)

    def _bearer(self) -> dict[str, str]:
        return {"authorization": f"Bearer {self.api_key}"}

    async def _request_repair(self, incident: dict[str, Any], note: str, requested_by: str) -> RepairAsk:
        service = incident["service"]
        r = await self._http.post(f"{self.url}/v1/incidents/{incident['id']}/repair", headers=self._bearer(),
                                  json={"requested_by": requested_by, "note": note[:2000]})
        if r.status_code in (409, 503):
            if r.status_code == 503:
                return RepairAsk(t("ops.repairs_disabled"))
            if (r.json().get("error") or {}).get("code") == "monthly_budget_exhausted":
                return RepairAsk(t("ops.budget_exhausted"))
            return RepairAsk(t("ops.incident_closed", service=service))
        r.raise_for_status()
        repair_id, incident_id = (r.json().get("repair") or {}).get("id"), incident["id"]
        if r.status_code == 200:
            return RepairAsk(t("ops.already_asked", service=service), repair_id, incident_id, True)
        return RepairAsk(t("ops.asked", service=service), repair_id, incident_id)


def ops_tools(ops: Ops) -> list[Tool]:
    """Read-only, flat, and few: every tool description is prefill on a slow CPU.

    `repair` isn't here on purpose: it spends money, so only the router's phrases reach it.
    `verbatim`: these answers are read out as they are, so the model can't retell them wrong.
    """
    name = {"type": "object", "properties": {"name": {"type": "string", "description": t("ops.tool_name")}},
            "required": ["name"]}
    return [
        Tool("overall_status", t("ops.tool_status"), ops.status, verbatim=True),
        Tool("service_status", t("ops.tool_service_status"), ops.service_status, name, timeout_s=8, verbatim=True),
        Tool("service_logs", t("ops.tool_service_logs"), ops.logs, name, timeout_s=8, verbatim=True),
    ]
