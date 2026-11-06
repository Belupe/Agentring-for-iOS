"""agentring command-line interface."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import signal
import sys
import time
from datetime import datetime, timezone
from typing import Annotated, Any, Optional

import segno
import typer

from . import __version__
from .i18n import t
from .config import ConfigError, Settings, home_dir, load_settings, voice_ai_enabled, write_settings
from .relay_client import RelayClient, RelayError
from .store import Store
from .sync import FatalSyncError, catch_up, run_ws

app = typer.Typer(
    help="Let your AI agent call and message your phone.",
    no_args_is_help=True,
    add_completion=False,
    pretty_exceptions_enable=False,
)
devices_app = typer.Typer(help="List or revoke paired phones.", no_args_is_help=False)
app.add_typer(devices_app, name="devices")
agents_app = typer.Typer(help="Your agents the voice AI can consult (agents.yaml).", no_args_is_help=False)
app.add_typer(agents_app, name="agents")

JsonOpt = Annotated[bool, typer.Option("--json", help="Machine-readable JSON output.")]
AiOpt = Annotated[bool, typer.Option("--ai", help="The local voice AI (llama-server, whisper-server and Piper) talks on the call.")]
InstructionsOpt = Annotated[
    Optional[str], typer.Option("--instructions", help="--ai: system prompt, or @file to read it from a file.")
]
McpOpt = Annotated[Optional[list[str]], typer.Option("--mcp", help="--ai: MCP server URL whose tools the AI may use (repeatable).")]
ToolsOpt = Annotated[Optional[str], typer.Option("--tools", help="--ai: comma-separated allowlist of MCP tools.")]
ModelOpt = Annotated[Optional[str], typer.Option("--model", help="--ai: llama-server model alias.")]
AgentsFileOpt = Annotated[
    Optional[str],
    typer.Option("--agents", help="--ai: agents.yaml with your agents and MCP servers (default ~/.agentring/agents.yaml "
                 "if it exists; 'none' to skip it)."),
]


def _agents_config(path: str | None, *, required: bool = False) -> Any:
    from .voice.agents import AgentsConfigError, load_agents

    if path == "none":
        return None
    file = path or str(home_dir() / "agents.yaml")
    if path is None and not (home_dir() / "agents.yaml").exists():
        if required:
            raise _fail(t("cli.no_agents", file=file))
        return None
    try:
        return load_agents(file)
    except AgentsConfigError as e:
        raise _fail(str(e)) from None


async def _build_ai(instructions: str | None, mcp: list[str] | None, tools: str | None, model: str | None,
                    voice: str | None, agents_file: str | None = None) -> Any:
    try:
        from .voice.quick import build_agent
    except ImportError:
        raise _fail(t("cli.no_voice")) from None
    allow = [t.strip() for t in tools.split(",") if t.strip()] if tools else None
    agents = _agents_config(agents_file)
    try:
        return await build_agent(instructions=instructions, mcp=mcp, allow=allow, agents=agents, model=model,
                                 voice=voice)
    except OSError as e:
        raise _fail(t("cli.bad_instructions", error=e)) from None


def _print_result(r: Any) -> None:
    for role, text in r.transcript:
        typer.echo(f"  {t('cli.you') if role == 'user' else t('cli.agent')}: {text}")
    for tool in r.tools:
        typer.echo(f"  [tool] {tool['name']} {json.dumps(tool['args'], ensure_ascii=False)} → {tool['output'][:120]}")
    typer.echo(t("cli.call_answered", reason=r.end_reason, seconds=r.duration_s) if r.answered
               else t("cli.call_unanswered", reason=r.end_reason))
    if r.fallback_msg_id:
        typer.echo(t("cli.fallback_sent", msg_id=r.fallback_msg_id))


def _signals(stop: asyncio.Event) -> None:
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop.set)
        except NotImplementedError:  # Windows
            pass


def _now_ms() -> int:
    return int(time.time() * 1000)


def _fail(msg: str, code: int = 1) -> typer.Exit:
    typer.secho(t("cli.error", message=msg), fg=typer.colors.RED, err=True)
    return typer.Exit(code)


def _settings() -> Settings:
    try:
        return load_settings()
    except ConfigError as e:
        raise _fail(str(e)) from None


def _client(s: Settings) -> RelayClient:
    return RelayClient(s.relay_url, s.api_key)


def _emit_json(obj: Any) -> None:
    typer.echo(json.dumps(obj, ensure_ascii=False, indent=2))


def _fmt_ts(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000).strftime("%Y-%m-%d %H:%M:%S")


_DURATION = re.compile(r"^(\d+)\s*([smhd])$")


def parse_since(value: str, now_ms: int | None = None) -> int:
    """Accepts a relative duration (30s, 10m, 2h, 1d), epoch milliseconds, or an ISO-8601 datetime."""
    now_ms = now_ms if now_ms is not None else _now_ms()
    v = value.strip()
    m = _DURATION.match(v)
    if m:
        mult = {"s": 1, "m": 60, "h": 3600, "d": 86400}[m.group(2)]
        return now_ms - int(m.group(1)) * mult * 1000
    if v.isdigit():
        return int(v)
    try:
        dt = datetime.fromisoformat(v.replace("Z", "+00:00"))
    except ValueError:
        raise typer.BadParameter(t("cli.bad_since")) from None
    if dt.tzinfo is None:
        dt = dt.astimezone()  # local time
    return int(dt.timestamp() * 1000)


@app.callback()
def _root(
    verbose: Annotated[bool, typer.Option("--verbose", "-v", help="Debug logging.")] = False,
) -> None:
    logging.basicConfig(
        level=logging.DEBUG if verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        stream=sys.stderr,
    )
    logging.getLogger("httpx").setLevel(logging.WARNING)


@app.command()
def version() -> None:
    """Print the version."""
    typer.echo(__version__)


@app.command()
def init(
    relay: Annotated[str, typer.Option("--relay", help="Relay base URL, e.g. https://relay.example.com")],
    api_key: Annotated[str, typer.Option("--api-key", help="Relay API key (ak_...)")],
) -> None:
    """Configure the relay URL and API key (stored in ~/.agentring)."""
    if not relay.startswith(("https://", "http://")):
        raise _fail(t("cli.relay_url"))
    if not api_key.startswith("ak_"):
        raise _fail(t("cli.api_key"))
    with RelayClient(relay, api_key) as c:
        try:
            st = c.status()
        except RelayError as e:
            raise _fail(str(e)) from None
    home = write_settings(relay, api_key)
    typer.echo(t("cli.connected", relay_id=st["relay_id"], agent_name=st["agent_name"], home=home))


@app.command()
def pair(
    wait: Annotated[bool, typer.Option("--wait/--no-wait", help="Wait until the phone pairs.")] = True,
    json_out: JsonOpt = False,
) -> None:
    """Show a QR code to pair the Android app (single use, valid 10 minutes)."""
    s = _settings()
    with _client(s) as c:
        try:
            known = {d["device_id"] for d in c.list_devices()}
            tok = c.create_pairing_token()
        except RelayError as e:
            raise _fail(str(e)) from None

        if json_out:
            _emit_json(tok)
        else:
            qr = segno.make(tok["qr_payload"], error="m")
            qr.terminal(compact=True, border=2)
            typer.echo(t("cli.scan_qr"))
            typer.echo(t("cli.no_camera"))
            typer.echo(f"  {tok['qr_payload']}\n")
            typer.echo(t("cli.valid_until", when=_fmt_ts(tok["expires_at"])))
        if not wait:
            return

        if not json_out:
            typer.echo(t("cli.waiting_phone"))
        try:
            while _now_ms() < tok["expires_at"]:
                time.sleep(2)
                new = [d for d in c.list_devices() if d["device_id"] not in known]
                if new:
                    d = new[0]
                    if json_out:
                        _emit_json({"paired": True, "device": d})
                    else:
                        typer.secho(t("cli.paired", name=d["name"], device_id=d["device_id"]) + " ✓",
                                    fg=typer.colors.GREEN)
                    return
        except KeyboardInterrupt:
            raise typer.Exit(130) from None
        except RelayError as e:
            raise _fail(str(e)) from None
        raise _fail(t("cli.pairing_expired"))


_TERMINAL = {"ended", "missed", "declined", "canceled"}


@app.command()
def call(
    reason: Annotated[str, typer.Argument(help="Why you're calling; shown on the phone (max 500 chars).")],
    urgent: Annotated[bool, typer.Option("--urgent", help="Ring like an alarm, bypassing Do Not Disturb if allowed.")] = False,
    agent_name: Annotated[Optional[str], typer.Option("--agent-name", help="Caller name shown for this call.")] = None,
    greeting: Annotated[
        Optional[str], typer.Option("--greeting", help="What the agent says when the user answers (default: the reason).")
    ] = None,
    voice: Annotated[
        Optional[str], typer.Option("--voice", help="With --ai a Piper voice (.onnx); otherwise the macOS `say` voice.")
    ] = None,
    ai: AiOpt = False,
    instructions: InstructionsOpt = None,
    mcp: McpOpt = None,
    tools: ToolsOpt = None,
    model: ModelOpt = None,
    agents_file: AgentsFileOpt = None,
    fallback: Annotated[bool, typer.Option("--fallback/--no-fallback",
                                           help="--ai: if nobody answers, send the reason as a message.")] = True,
    json_out: JsonOpt = False,
) -> None:
    """Call the phone. Rings until answered (30 s). With --ai a voice AI talks to you; otherwise the agent greets and echoes you (audio test)."""
    if ai:
        if not voice_ai_enabled():
            raise _fail(t("cli.voice_disabled"))
        return _ai_call(reason, urgent, agent_name, instructions, mcp, tools, model, voice, agents_file, fallback,
                        json_out)
    try:
        from .voice.echo import EchoWorker, synthesize
    except ImportError:
        raise _fail(t("cli.no_voice")) from None

    s = _settings()
    log = logging.getLogger("agentring")
    client = _client(s)

    async def run() -> dict:
        after = (await asyncio.to_thread(client.list_events, 0, 1))["last_seq"]
        try:
            created = await asyncio.to_thread(
                client.create_call, reason, priority="urgent" if urgent else "normal", agent_name=agent_name
            )
        except RelayError as e:
            raise _fail(str(e)) from None
        c, join = created["call"], created["join"]
        t0 = c["created_at"]
        call_id = c["call_id"]
        if not json_out:
            typer.echo(t("cli.calling", call_id=call_id))

        text = greeting if greeting is not None else f"{c['agent_name']}. {reason}"
        pcm = await asyncio.to_thread(synthesize, text, voice)
        user_left = asyncio.Event()
        worker = EchoWorker(pcm, user_left)
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, stop.set)
            except NotImplementedError:
                pass

        def say(line: str) -> None:
            if not json_out:
                typer.echo(f"  +{(_now_ms() - t0) / 1000:5.1f}s  {line}")

        # Join the room while the phone rings; the user shouldn't wait for us after answering.
        joining = asyncio.create_task(worker.start(join["livekit_url"], join["livekit_token"]))
        joined = False
        try:
            state = c["state"]
            while state not in _TERMINAL:
                if joining.done() and not joined:
                    joined = True
                    if joining.exception():
                        log.error("could not join the call's room: %s", joining.exception())
                        typer.secho(t("cli.no_livekit"), fg=typer.colors.RED, err=True)
                        stop.set()
                    else:
                        say(t("cli.agent_in_room"))
                if user_left.is_set() and not stop.is_set():
                    # The room emptied. In a group call another phone may still answer
                    # while it rings: the relay decides when the call is over.
                    user_left.clear()
                    c = await asyncio.to_thread(client.get_call, call_id)
                    if c["state"] == "active":
                        say(t("cli.everyone_left"))
                    state = c["state"]
                    continue
                if stop.is_set():
                    c = await asyncio.to_thread(client.end_call, call_id)
                    state = c["state"]
                    break
                page = await asyncio.to_thread(client.list_events, after, 100)
                for e in page["events"]:
                    after = e.get("seq", after)
                    if e.get("call_id") != call_id:
                        continue
                    etype = e["type"]
                    if etype == "call.ringing":
                        say(t("cli.ringing_on", device=e["device_id"]))
                    elif etype == "call.accept":
                        # Group calls: later phones join while the call is active.
                        key = "cli.joined_on" if state == "active" else "cli.answered_on"
                        say(t(key, device=e.get("device_id") or t("cli.the_phone")))
                        state = "active"
                    elif etype == "call.decline":
                        # Group calls: one phone declining doesn't end the call.
                        say(t("cli.declined_on", device=e.get("device_id") or t("cli.the_phone")))
                        state = (await asyncio.to_thread(client.get_call, call_id))["state"]
                    elif etype == "call.missed":
                        say(t("cli.no_answer"))
                        state = "missed"
                    elif etype == "call.end":
                        say(t("cli.ended_by", by=e["by"], reason=e["reason"]))
                        state = "ended"
                try:
                    await asyncio.wait_for(asyncio.shield(stop.wait()), 0.3)
                except asyncio.TimeoutError:
                    pass
        finally:
            if not joining.done():
                joining.cancel()
            await asyncio.gather(joining, return_exceptions=True)
            await worker.stop()
        return await asyncio.to_thread(client.get_call, call_id)

    try:
        final = asyncio.run(run())
    finally:
        client.close()
    if json_out:
        _emit_json(final)
    else:
        dur = t("cli.duration", seconds=f"{final['duration_ms'] / 1000:.0f}") if final.get("duration_ms") is not None else ""
        typer.echo(t("cli.call_state", state=final["state"], duration=dur))
    log.debug("call finished: %s", final)


@app.command()
def msg(
    text: Annotated[str, typer.Argument(help="Message text (max 4000 chars).")],
    reply_to: Annotated[Optional[str], typer.Option("--reply-to", help="msg_id or call_id this answers.")] = None,
    json_out: JsonOpt = False,
) -> None:
    """Send a message to the phone. Prints the msg_id."""
    s = _settings()
    with _client(s) as c:
        try:
            m = c.post_message(text, reply_to=reply_to)
        except RelayError as e:
            raise _fail(str(e)) from None
    store = Store(s.db_path)
    store.upsert_message(m["msg_id"], "agent", m["text"], m["created_at"], m.get("reply_to"))
    store.close()
    if json_out:
        _emit_json({"msg_id": m["msg_id"]})
    else:
        typer.echo(m["msg_id"])


@app.command()
def replies(
    since: Annotated[
        Optional[str], typer.Option("--since", help="Show all replies since: 10m, 2h, 1d, epoch ms or ISO date.")
    ] = None,
    all_: Annotated[bool, typer.Option("--all", help="Show all replies, not just new ones.")] = False,
    peek: Annotated[bool, typer.Option("--peek", help="Don't mark the replies as seen.")] = False,
    limit: Annotated[int, typer.Option("--limit", min=1, max=500)] = 100,
    json_out: JsonOpt = False,
) -> None:
    """Show the user's replies. By default only new ones (not shown before), which are then marked as seen."""
    s = _settings()
    store = Store(s.db_path)
    with _client(s) as c:
        try:
            catch_up(c, store)
        except RelayError as e:
            raise _fail(str(e)) from None

        since_ms = parse_since(since) if since else None
        undelivered_only = since is None and not all_
        rows = store.replies(since=since_ms, undelivered_only=undelivered_only, limit=limit)
        if rows and not peek:
            store.mark_delivered([r["msg_id"] for r in rows], _now_ms())
            for r in rows:
                if r["read_at"] is None:
                    try:
                        c.mark_read(r["msg_id"])
                    except RelayError:
                        pass  # best effort; the read receipt is cosmetic
    store.close()

    out = [
        {"msg_id": r["msg_id"], "text": r["text"], "created_at": r["created_at"], "reply_to": r["reply_to"]}
        for r in rows
    ]
    if json_out:
        _emit_json({"replies": out})
        return
    if not out:
        typer.echo(t("cli.no_new_replies" if undelivered_only else "cli.no_replies"))
        return
    for r in out:
        typer.echo(f"[{_fmt_ts(r['created_at'])}] {r['text']}")


@app.command()
def status(json_out: JsonOpt = False) -> None:
    """Relay connection and paired devices."""
    s = _settings()
    with _client(s) as c:
        try:
            st = c.status()
            devs = c.list_devices()
        except RelayError as e:
            if json_out:
                _emit_json({"relay_url": s.relay_url, "reachable": False, "error": str(e)})
            raise _fail(str(e)) from None
    if json_out:
        _emit_json({"relay_url": s.relay_url, "reachable": True, **st, "devices": devs})
        return
    typer.echo(t("cli.status_relay", url=s.relay_url, relay_id=st["relay_id"], version=st["version"]))
    typer.echo(t("cli.status_agent", name=st["agent_name"]))
    typer.echo(t("cli.status_daemon", state=t("cli.daemon_connected" if st["agent_online"] else "cli.daemon_offline")))
    typer.echo(t("cli.status_push", provider=st["push_provider"]))
    if not devs:
        typer.echo(t("cli.status_no_devices"))
    for d in devs:
        seen = _fmt_ts(d["last_seen_at"]) if d.get("last_seen_at") else t("cli.never")
        push = t("cli.push_ok" if d["has_push_token"] else "cli.push_missing")
        typer.echo(t("cli.status_device", name=d["name"], device_id=d["device_id"], push=push, seen=seen))


@devices_app.callback(invoke_without_command=True)
def devices_list(
    ctx: typer.Context,
    include_revoked: Annotated[bool, typer.Option("--include-revoked")] = False,
    json_out: JsonOpt = False,
) -> None:
    """List paired devices."""
    if ctx.invoked_subcommand:
        return
    s = _settings()
    with _client(s) as c:
        try:
            devs = c.list_devices(include_revoked=include_revoked)
        except RelayError as e:
            raise _fail(str(e)) from None
    if json_out:
        _emit_json({"devices": devs})
        return
    if not devs:
        typer.echo(t("cli.no_devices"))
    for d in devs:
        state = t("cli.revoked_at", when=_fmt_ts(d["revoked_at"])) if d.get("revoked_at") else t("cli.active")
        typer.echo(t("cli.device_row", device_id=d["device_id"], name=d["name"], when=_fmt_ts(d["created_at"]), state=state))


def _ai_call(reason: str, urgent: bool, agent_name: str | None, instructions: str | None, mcp: list[str] | None,
             tools: str | None, model: str | None, voice: str | None, agents_file: str | None, fallback: bool,
             json_out: bool) -> None:
    from .voice import CallInfo

    s = _settings()
    client = _client(s)

    async def run() -> Any:
        built = await _build_ai(instructions, mcp, tools, model, voice, agents_file)
        agent = built.agent
        try:
            created = await asyncio.to_thread(
                client.create_call, reason, priority="urgent" if urgent else "normal", agent_name=agent_name
            )
        except RelayError as e:
            raise _fail(str(e)) from None
        if not json_out:
            typer.echo(t("cli.calling", call_id=created["call"]["call_id"]))
        stop = asyncio.Event()
        _signals(stop)
        try:
            result = await agent.run(CallInfo(created["call"]["call_id"], reason), created["join"], relay=client, stop=stop)
            if fallback and not result.answered and not stop.is_set():
                from .voice.quick import missed_call_message

                try:
                    result.fallback_msg_id = await asyncio.to_thread(missed_call_message, client, result.call_id, reason)
                except RelayError as e:
                    logging.getLogger("agentring").warning("could not send the missed-call message: %s", e)
            if built.consultations and built.consultations.pending and not stop.is_set():
                if not json_out:
                    typer.echo(t("cli.waiting_agents"))
                stop_wait = asyncio.create_task(stop.wait())
                drain = asyncio.create_task(built.consultations.drain())
                await asyncio.wait({stop_wait, drain}, return_when=asyncio.FIRST_COMPLETED)
                stop_wait.cancel()
                drain.cancel()
            return result
        finally:
            await built.aclose()

    try:
        result = asyncio.run(run())
    finally:
        client.close()
    if json_out:
        from dataclasses import asdict

        _emit_json(asdict(result))
    else:
        _print_result(result)


@devices_app.command("revoke")
def devices_revoke(device_id: Annotated[str, typer.Argument(help="Device id (dev_...).")]) -> None:
    """Revoke a device: its credentials stop working immediately."""
    s = _settings()
    with _client(s) as c:
        try:
            c.revoke_device(device_id)
        except RelayError as e:
            raise _fail(str(e)) from None
    typer.echo(t("cli.revoked", device_id=device_id))


@agents_app.callback(invoke_without_command=True)
def agents_list(
    ctx: typer.Context,
    agents_file: Annotated[Optional[str], typer.Option("--agents", help="agents.yaml (default ~/.agentring/agents.yaml).")] = None,
    json_out: JsonOpt = False,
) -> None:
    """List the agents and MCP servers in agents.yaml (and check the file)."""
    if ctx.invoked_subcommand is not None:
        ctx.obj = agents_file  # `agentring agents --agents X ask ...`
        return
    cfg = _agents_config(agents_file, required=True)
    if json_out:
        from dataclasses import asdict

        _emit_json(asdict(cfg))
        return
    for a in cfg.agents:
        where = t("cli.agent_cwd", cwd=a.cwd) if a.cwd else ""
        typer.echo(f"{a.name}: {a.description}\n  $ {' '.join(a.command)}{where}")
    for m in cfg.mcp:
        typer.echo(f"MCP {m.url}" + (t("cli.mcp_tools", tools=", ".join(m.tools)) if m.tools is not None
                                     else t("cli.mcp_all_tools")))
    if not cfg.agents and not cfg.mcp:
        typer.echo(t("cli.agents_empty"))


@agents_app.command("ask")
def agents_ask(
    ctx: typer.Context,
    name: Annotated[str, typer.Argument(help="The agent's name in agents.yaml.")],
    task: Annotated[str, typer.Argument(help="What to ask it, as the voice AI would.")],
    agents_file: Annotated[Optional[str], typer.Option("--agents", help="agents.yaml (default ~/.agentring/agents.yaml).")] = None,
) -> None:
    """Ask one agent something without a call: checks that consult_agent will work."""
    cfg = _agents_config(agents_file or ctx.obj, required=True)
    agent = next((a for a in cfg.agents if a.name == name), None)
    if agent is None:
        raise _fail(t("cli.no_such_agent", name=name, agents=", ".join(a.name for a in cfg.agents) or t("cli.none")))
    try:
        typer.echo(asyncio.run(agent.ask(task)))
    except (OSError, RuntimeError, TimeoutError) as e:
        raise _fail(str(e)) from None


@app.command()
def mcp(
    agent_name: Annotated[Optional[str], typer.Option("--agent-name", help="Caller name the phone shows for this agent's calls.")] = None,
    device: Annotated[Optional[list[str]], typer.Option("--device", help="Ring only this phone (device id); repeat for several.")] = None,
) -> None:
    """Run as an MCP server over stdio, for agents: `claude mcp add agentring -- agentring mcp`."""
    from .mcp_server import run_stdio

    run_stdio(_settings(), agent_name=agent_name, device_ids=device or None)


def _describe(event: dict[str, Any]) -> str | None:
    t = event.get("type")
    if t == "msg.new":
        who = "you" if event["from"] == "agent" else "user"
        return f"msg.new from {who}: {event['text']}"
    if t == "msg.read":
        return f"msg.read {event['msg_id']} by {event['by']}"
    if t == "ws.hello":
        return None
    return t


@app.command()
def serve(
    ai: Annotated[bool, typer.Option("--ai", help="Take calls with the local voice AI: the phone's, and those placed through the relay API.")] = False,
    instructions: InstructionsOpt = None,
    mcp: McpOpt = None,
    tools: ToolsOpt = None,
    model: ModelOpt = None,
    voice: Annotated[Optional[str], typer.Option("--voice", help="--ai: a Piper voice (.onnx).")] = None,
    agents_file: AgentsFileOpt = None,
) -> None:
    """Run the daemon: keeps a live connection to the relay. With --ai, a voice AI takes the calls."""
    s = _settings()
    store = Store(s.db_path)
    client = _client(s)
    log = logging.getLogger("agentring")
    if ai and not voice_ai_enabled():
        log.warning(t("cli.serving_without_ai"))
        ai = False

    calls: set[asyncio.Task] = set()
    voice_agent: Any = None
    responder: Any = None

    def call_done(t: asyncio.Task) -> None:
        calls.discard(t)
        if responder is not None and not calls:
            responder.call_ended()

    async def answer(e: dict[str, Any], stop: asyncio.Event) -> None:
        from .voice import accept_incoming, is_incoming_call, join_outgoing

        if calls - {asyncio.current_task()}:
            log.info("already on a call; not answering %s", e["call_id"])
            return
        take = accept_incoming if is_incoming_call(e) else join_outgoing
        accepted = await asyncio.to_thread(take, client, e)
        if not accepted:
            return
        info, join = accepted
        log.info("answering %s", info.call_id)
        try:
            r = await voice_agent.run(info, join, relay=client, stop=stop)
        except Exception:
            # Setting up the session failed, so nobody is in the room: end the call rather than leave silence.
            log.exception("could not take call %s", info.call_id)
            await asyncio.to_thread(client.end_call, info.call_id)
            return
        log.info("call %s: %s, %d s, %d turns", info.call_id, r.end_reason, r.duration_s, len(r.transcript))

    def on_event(e: dict[str, Any], stop: asyncio.Event | None = None) -> None:
        d = _describe(e)
        if d:
            log.info(d)
        if responder is not None and e.get("type") == "msg.new" and e.get("from") == "user":
            responder.offer(e)
        if voice_agent is not None and stop is not None and e.get("type") == "call.invite":
            from .voice import is_incoming_call, is_outgoing_call

            if is_incoming_call(e) or is_outgoing_call(e):
                t = asyncio.get_running_loop().create_task(answer(e, stop))
                calls.add(t)
                t.add_done_callback(call_done)
                if responder is not None:
                    responder.call_started()

    async def main() -> None:
        nonlocal voice_agent, responder
        stop = asyncio.Event()
        _signals(stop)
        built: Any = None
        worker: asyncio.Task | None = None
        if ai:
            from .voice.messages import TextResponder

            built = await _build_ai(instructions, mcp, tools, model, voice, agents_file)
            voice_agent = built.agent
            responder = TextResponder(client, store, built.router, built.text_llm, built.ops)
            worker = asyncio.create_task(responder.run())
            log.info("answering calls with %d tools, and text messages", len(voice_agent.tools))
        log.info("agentring %s serving; relay %s", __version__, s.relay_url)
        try:
            await run_ws(client, s.api_key, store, lambda e: on_event(e, stop), stop=stop)
            await asyncio.gather(*calls, return_exceptions=True)
        finally:
            if worker is not None:
                worker.cancel()
                await asyncio.gather(worker, return_exceptions=True)
            if built is not None:
                await built.aclose()

    try:
        asyncio.run(main())
    except FatalSyncError as e:
        raise _fail(str(e)) from None
    finally:
        client.close()
        store.close()
    log.info("stopped")


def main() -> None:
    app()


if __name__ == "__main__":
    main()
