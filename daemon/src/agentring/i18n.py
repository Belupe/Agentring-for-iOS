"""Every sentence a person reads or hears, in English and Spanish.

`LANGUAGE=es` selects Spanish; anything else, or nothing, selects English. The language is read on
every lookup, so a test can switch it with monkeypatch. Templates use str.format placeholders.
"""

from __future__ import annotations

import os

EN: dict[str, str] = {
    # Voice AI system prompt. Short on purpose: it is prefill on every call and must stay cached.
    "voice.instructions": (
        "You are an operations assistant talking with the operator on the phone. Always answer in English, in "
        "one or two short sentences. Never read out identifiers, paths or links. You don't know the state of "
        "any service and you don't repair or restart anything: never say that something works, is down or has "
        "been fixed, and don't talk about logs. For status or logs use the tools; otherwise say you don't know. "
        "When they say goodbye, say goodbye and use end_call."
    ),
    "voice.text_line": (
        " Now they are writing to you by text message: you are not on a call and you have no tools. Answer "
        "briefly, in two or three sentences."
    ),
    "voice.call_context": "\n\nWhat whoever asked for this call wants to tell or ask:\n{context}",
    "voice.missed_call": "Missed call: {reason}",
    "voice.call_disabled": "The voice AI is off, so this comes as a message instead of a call: {reason}",
    "voice.stt_prompt": "Services: {names}. Logs.",

    # What the call session says or tells the model when something happens on the call.
    "prompts.answered": "Hi. {first_reason}",
    "prompts.incoming": "Hi, go ahead.",
    "prompts.context": "You called the user about this: {reason}",
    "prompts.joined": "({name} just joined the call.) Greet them by name and catch them up in one sentence, then carry on.",
    "prompts.left": "({name} hung up; still on the call: {others}.)",
    "prompts.end_call": "End the call once the user says goodbye or asks you to hang up (say goodbye first).",
    "prompts.tool_timeout": "Still running after {seconds} s; it carries on in the background. Tell the user.",
    "prompts.someone": "the user",
    "prompts.joiner": " and ",
    "session.hanging_up": "Hanging up. If you already said goodbye, say nothing more.",
    "session.no_such_tool": "No such tool: {name}.",
    "session.did_you_mean": "Did you mean {tool}? Call it again with that exact name.",
    "session.available_tools": "Available tools: {tools}.",
    "session.tool_error": "Error: {error}",

    # Local cascade.
    "local.filler": "One moment.",
    "local.not_heard": "Sorry, I didn't catch that.",
    "local.llm_down": "I can't work out an answer right now. Try again, or ask me for the status of a service.",
    "local.system_note": "(System note: {text})",
    "local.link": "the link",
    "local.test_phrase": "Test.",

    # The user's own agents (consult_agent).
    "agents.description": (
        "Ask one of the user's own AI agents to find out or do something, in plain words. Agents can take "
        "minutes: tell the user you're asking, then keep talking; you will be given the answer when it comes. "
        "Agents:\n{agents}"
    ),
    "agents.task": "What you need from the agent: complete and self-contained, it doesn't hear the call.",
    "agents.working": "{agent} is working on it; its answer will come to you in a note. Tell the user and carry on, don't make it up.",
    "agents.answer": "({agent} answered “{task}”:)\n{answer}\n(Tell the user the gist, briefly.)",
    "agents.failed": "({agent} could not answer “{task}”: {answer}) Tell the user.",
    "agents.busy": "{agent} is still busy with “{task}”; ask again when that one answers.",
    "agents.message": "{agent} answered “{task}” after the call:\n\n{answer}",
    "agents.no_such_agent": "No such agent: {agent}. Agents: {agents}",
    "agents.no_output": "(no output)",
    "agents.timeout": "{agent} gave no answer within {seconds} s",
    "agents.exit": "{agent} failed (exit {code}): {tail}",

    # Text messages in `serve --ai`.
    "messages.dont_know": "I don't know, and I'd rather not make it up. Try \"what is down\", \"status of grafana\" or \"logs of traefik\".",
    "messages.sorry": "Sorry, something went wrong and I couldn't answer. Try again in a while.",

    # Router: fixed answers that skip the LLM.
    "router.greet": "Hi, go ahead.",
    "router.goodbye": "Okay, bye for now.",
    "router.hands_off": "Okay, I won't touch anything.",
    "router.confirm": "Do you want me to repair it?",
    "router.confirm_guess": "I don't know {name}. I would repair {service}. Do you want me to repair it?",
    "router.repair_failed": "I couldn't ask for the repair. Try again in a moment.",
    "router.passing_on": "I'm passing it to Claude, one moment.",
    "router.already_asked": "I had already asked Claude, one moment.",
    "router.still_thinking": "Claude is still thinking about it, one moment.",
    "router.hold_on": "One moment, Claude hasn't answered yet.",
    "router.asks": "Claude asks: {question}",
    "router.no_doubts": "Claude has no questions and is starting on it. It will let you know when it finishes. Bye for now.",
    "router.keeps_going": "Claude is still on it. It will let you know when it finishes. Bye for now.",
    "router.answer_taken": "I'll tell Claude, one moment.",
    "router.not_waiting": "Claude isn't waiting for that answer any more, one moment.",
    "router.in_writing": "I'll send it to you in writing. Claude will let you know when it finishes. Bye for now.",
    "router.heard_cut": "(Over the phone they only heard: “{question}”) {text}",

    # Ops: what the voice AI can say about the infrastructure.
    "ops.unknown_state": "I don't know. Ask me what is down.",
    "ops.log_empty": "The log is empty.",
    "ops.log_last_error": "The last error says: {line}.",
    "ops.log_last_line": "I see no errors. The last line says: {line}.",
    "ops.log_errors": "Latest errors:",
    "ops.log_lines": "I see no errors. Latest lines:",
    "ops.not_found": "I can't find {name} in the inventory.",
    "ops.open_incident": "{service} has an open incident: {cause}",
    "ops.unverified": "{service} has no open incidents, though I can't check it directly from here.",
    "ops.running": "{service} is running.",
    "ops.not_running": "{service} is not running, and the vigia hasn't opened an incident yet.",
    "ops.family_down": "Of the {count} {name} services, these are failing: {down}.",
    "ops.family_ok": "All {count} {name} services are fine.",
    "ops.logs_unreadable": "I can't read the logs of {service} from here.",
    "ops.logs_of": "Logs of {service}. {log}",
    "ops.no_incidents": "There are no open incidents. Tell me which service, for example \"restart grafana\".",
    "ops.several_incidents": "There are several open incidents: {services}. Tell me which one to repair.",
    "ops.which": "Which of these? {services}.",
    "ops.nothing_to_check": "I don't know what to check on {service}, so I can't ask for it.",
    "ops.incident_gone": "That incident isn't open any more, so I'm not asking for anything.",
    "ops.repairs_disabled": "I can't ask for it: repairs are turned off.",
    "ops.budget_exhausted": "I can't ask for it: this month's repair budget is used up.",
    "ops.incident_closed": "The {service} incident is already closed.",
    "ops.already_asked": "I had already asked Claude to repair {service}.",
    "ops.asked": "I've asked Claude to repair {service}. It will let you know when it finishes.",
    "ops.tool_status": "Which incidents are open.",
    "ops.tool_service_status": "Status of one service.",
    "ops.tool_service_logs": "Latest errors in one service's logs.",
    "ops.tool_name": "Name of the service",

    # CLI output for the operator.
    "cli.error": "error: {message}",
    "cli.no_agents": "no agents configured: create {file} (see docs/agents.md)",
    "cli.no_voice": "voice support is not installed: install agentring with the [voice] extra",
    "cli.bad_instructions": "cannot read the instructions: {error}",
    "cli.you": "you",
    "cli.agent": "agent",
    "cli.call_answered": "Call {reason}, {seconds} s",
    "cli.call_unanswered": "Call {reason}",
    "cli.fallback_sent": "Sent the reason as a message instead ({msg_id})",
    "cli.bad_since": "use e.g. 10m, 2h, 1d, epoch ms, or 2026-10-23T10:00:00",
    "cli.relay_url": "--relay must be an http(s) URL",
    "cli.api_key": "--api-key must start with ak_",
    "cli.connected": "Connected to relay {relay_id} (agent name: {agent_name}). Config saved in {home}",
    "cli.scan_qr": "\nScan this QR code with the agentring app (Pair → Scan QR).",
    "cli.no_camera": "No camera? Copy this pairing code into the app (Pair → Paste code):\n",
    "cli.valid_until": "Valid until {when}, single use.",
    "cli.waiting_phone": "Waiting for the phone… (Ctrl+C to stop)",
    "cli.paired": "Paired with {name} ({device_id})",
    "cli.pairing_expired": "pairing token expired; run `agentring pair` again",
    "cli.calling": "Calling… {call_id} (Ctrl+C to hang up)",
    "cli.no_livekit": "error: the agent could not join the call (LiveKit unreachable?)",
    "cli.agent_in_room": "agent in the room",
    "cli.everyone_left": "everyone left; waiting while the other phones still ring",
    "cli.ringing_on": "ringing on {device}",
    "cli.answered_on": "answered on {device}",
    "cli.joined_on": "joined on {device}",
    "cli.declined_on": "declined on {device}",
    "cli.the_phone": "the phone",
    "cli.no_answer": "no answer",
    "cli.ended_by": "ended by {by} ({reason})",
    "cli.call_state": "Call {state}{duration}",
    "cli.duration": ", {seconds} s",
    "cli.no_new_replies": "No new replies.",
    "cli.no_replies": "No replies.",
    "cli.status_relay": "Relay:       {url} ({relay_id}, v{version})",
    "cli.status_agent": "Agent name:  {name}",
    "cli.status_daemon": "Daemon:      {state}",
    "cli.daemon_connected": "connected (serve running)",
    "cli.daemon_offline": "not connected",
    "cli.status_push": "Push:        {provider}",
    "cli.status_no_devices": "Devices:     none, run `agentring pair`",
    "cli.status_device": "Device:      {name} ({device_id}), {push}, last seen {seen}",
    "cli.never": "never",
    "cli.push_ok": "push ok",
    "cli.push_missing": "NO push token",
    "cli.no_devices": "No devices paired.",
    "cli.revoked_at": "revoked {when}",
    "cli.active": "active",
    "cli.device_row": "{device_id}  {name:<24} paired {when}  {state}",
    "cli.waiting_agents": "Waiting for your agents' answers; they will arrive as messages (Ctrl+C to stop)…",
    "cli.revoked": "Revoked {device_id}",
    "cli.agent_cwd": "  (in {cwd})",
    "cli.mcp_tools": "  tools: {tools}",
    "cli.mcp_all_tools": "  (all tools)",
    "cli.agents_empty": "agents.yaml is empty.",
    "cli.no_such_agent": "no agent {name!r}; agents: {agents}",
    "cli.none": "none",
    "cli.voice_disabled": "the voice AI is turned off (VOICE_AI_ENABLED=false)",
    "cli.serving_without_ai": "VOICE_AI_ENABLED=false: serving without the voice AI",
}

ES: dict[str, str] = {
    "voice.instructions": (
        "Eres el asistente de operaciones del operador y hablas con él por teléfono. Responde siempre en español "
        "de España, con una o dos frases cortas. Nunca leas identificadores, rutas ni enlaces. Tú no sabes cómo "
        "está ningún servicio y no reparas ni reinicias nada: nunca digas que algo funciona, está caído o se ha "
        "arreglado, ni hables de logs. Para el estado o los logs usa las herramientas; si no, di que no lo sabes. "
        "Cuando se despida, despídete y usa end_call."
    ),
    "voice.text_line": (
        " Ahora te escribe por mensaje de texto, no estás en una llamada y no tienes herramientas: responde "
        "breve, en dos o tres frases."
    ),
    "voice.call_context": "\n\nLo que quiere contar o preguntar quien pidió esta llamada:\n{context}",
    "voice.missed_call": "Llamada perdida: {reason}",
    "voice.call_disabled": "La IA de voz está apagada, así que esto llega como mensaje en lugar de llamada: {reason}",
    "voice.stt_prompt": "Servicios: {names}. Logs.",

    "prompts.answered": "Hola. {first_reason}",
    "prompts.incoming": "Hola, dime.",
    "prompts.context": "Llamas al usuario por esto: {reason}",
    "prompts.joined": "({name} se ha unido a la llamada.) Salúdale y ponle al día en una frase.",
    "prompts.left": "({name} ha colgado; siguen en la llamada: {others}.)",
    "prompts.end_call": "Cuelga la llamada cuando se despida.",
    "prompts.tool_timeout": "Sigue en marcha tras {seconds} s. Díselo.",
    "prompts.someone": "el usuario",
    "prompts.joiner": " y ",
    "session.hanging_up": "Cuelgo. Si ya te has despedido, no digas nada más.",
    "session.no_such_tool": "No existe la herramienta {name}.",
    "session.did_you_mean": "¿Querías decir {tool}? Vuelve a llamarla con ese nombre exacto.",
    "session.available_tools": "Herramientas disponibles: {tools}.",
    "session.tool_error": "Error: {error}",

    "local.filler": "Un momento.",
    "local.not_heard": "Perdona, no te he oído bien.",
    "local.llm_down": "Ahora mismo no puedo pensar la respuesta. Inténtalo otra vez o pídeme el estado de un servicio.",
    "local.system_note": "(Nota del sistema: {text})",
    "local.link": "el enlace",
    "local.test_phrase": "Prueba.",

    "agents.description": (
        "Pide a uno de los agentes de IA del usuario que averigüe o haga algo, con palabras sencillas. Los "
        "agentes pueden tardar minutos: dile al usuario que lo estás preguntando y sigue hablando; te llegará la "
        "respuesta cuando esté. Agentes:\n{agents}"
    ),
    "agents.task": "Lo que necesitas del agente, completo y que se entienda solo: no oye la llamada.",
    "agents.working": "{agent} está en ello; su respuesta te llegará en una nota. Díselo al usuario y sigue, no te la inventes.",
    "agents.answer": "({agent} ha respondido a «{task}»:)\n{answer}\n(Cuéntale lo esencial al usuario, en breve.)",
    "agents.failed": "({agent} no ha podido responder a «{task}»: {answer}) Díselo al usuario.",
    "agents.busy": "{agent} sigue ocupado con «{task}»; vuelve a preguntar cuando responda a eso.",
    "agents.message": "{agent} ha respondido a «{task}» después de la llamada:\n\n{answer}",
    "agents.no_such_agent": "No existe el agente {agent}. Agentes: {agents}",
    "agents.no_output": "(sin salida)",
    "agents.timeout": "{agent} no ha respondido en {seconds} s",
    "agents.exit": "{agent} ha fallado (código {code}): {tail}",

    "messages.dont_know": "No lo sé, y prefiero no inventármelo. Prueba con «qué se ha caído», «estado de grafana» o «logs de traefik».",
    "messages.sorry": "Perdona, ha fallado algo y no he podido responderte. Inténtalo otra vez en un rato.",

    "router.greet": "Hola, dime.",
    "router.goodbye": "Vale, hasta luego.",
    "router.hands_off": "Vale, no toco nada.",
    "router.confirm": "¿Quieres que lo repare?",
    "router.confirm_guess": "No conozco {name}. Repararía {service}. ¿Quieres que lo repare?",
    "router.repair_failed": "No he podido pedir la reparación. Inténtalo otra vez en un momento.",
    "router.passing_on": "Se lo paso a Claude, un momento.",
    "router.already_asked": "Ya se lo había pedido a Claude, un momento.",
    "router.still_thinking": "Claude sigue pensándolo, un momento.",
    "router.hold_on": "Un momento, Claude todavía no ha contestado.",
    "router.asks": "Claude pregunta: {question}",
    "router.no_doubts": "Claude no tiene dudas y se pone con ello. Te avisará cuando termine. Hasta luego.",
    "router.keeps_going": "Claude sigue con ello. Te avisará cuando termine. Hasta luego.",
    "router.answer_taken": "Se lo digo a Claude, un momento.",
    "router.not_waiting": "Claude ya no espera esa respuesta, un momento.",
    "router.in_writing": "Te lo dejo por escrito. Claude te avisará cuando termine. Hasta luego.",
    "router.heard_cut": "(Por teléfono solo oyó: «{question}») {text}",

    "ops.unknown_state": "No lo sé, pregúntame qué se ha caído.",
    "ops.log_empty": "El log está vacío.",
    "ops.log_last_error": "Lo último con error dice: {line}.",
    "ops.log_last_line": "No veo errores. Lo último dice: {line}.",
    "ops.log_errors": "Últimos errores:",
    "ops.log_lines": "No veo errores. Últimas líneas:",
    "ops.not_found": "No encuentro {name} en el inventario.",
    "ops.open_incident": "{service} tiene una incidencia abierta: {cause}",
    "ops.unverified": "{service} no tiene incidencias abiertas, aunque no puedo comprobarlo directamente desde aquí.",
    "ops.running": "{service} está funcionando.",
    "ops.not_running": "{service} no está funcionando, y el vigía aún no ha abierto incidencia.",
    "ops.family_down": "De {count} servicios de {name}, fallan: {down}.",
    "ops.family_ok": "Los {count} servicios de {name} están bien.",
    "ops.logs_unreadable": "No puedo leer los logs de {service} desde aquí.",
    "ops.logs_of": "Logs de {service}. {log}",
    "ops.no_incidents": "No hay ninguna incidencia abierta. Dime qué servicio, por ejemplo «reinicia grafana».",
    "ops.several_incidents": "Hay varias incidencias abiertas: {services}. Dime cuál reparo.",
    "ops.which": "¿Cuál de estos? {services}.",
    "ops.nothing_to_check": "No sé qué mirar en {service}, así que no puedo pedirlo.",
    "ops.incident_gone": "Esa incidencia ya no está abierta, así que no pido nada.",
    "ops.repairs_disabled": "No puedo pedirlo: las reparaciones están desactivadas.",
    "ops.budget_exhausted": "No puedo pedirlo: se ha agotado el presupuesto del mes para reparaciones.",
    "ops.incident_closed": "La incidencia de {service} ya está cerrada.",
    "ops.already_asked": "Ya le había pedido a Claude que repare {service}.",
    "ops.asked": "Le he pedido a Claude que repare {service}. Te avisará cuando termine.",
    "ops.tool_status": "Qué incidencias hay abiertas.",
    "ops.tool_service_status": "Estado de un servicio.",
    "ops.tool_service_logs": "Últimos errores en los logs de un servicio.",
    "ops.tool_name": "Nombre del servicio",

    "cli.error": "error: {message}",
    "cli.no_agents": "no hay agentes configurados: crea {file} (mira docs/agents.md)",
    "cli.no_voice": "la voz no está instalada: instala agentring con el extra [voice]",
    "cli.bad_instructions": "no se pueden leer las instrucciones: {error}",
    "cli.you": "tú",
    "cli.agent": "agente",
    "cli.call_answered": "Llamada {reason}, {seconds} s",
    "cli.call_unanswered": "Llamada {reason}",
    "cli.fallback_sent": "Se ha enviado el motivo como mensaje ({msg_id})",
    "cli.bad_since": "usa por ejemplo 10m, 2h, 1d, milisegundos epoch o 2026-10-23T10:00:00",
    "cli.relay_url": "--relay tiene que ser una URL http(s)",
    "cli.api_key": "--api-key tiene que empezar por ak_",
    "cli.connected": "Conectado al relay {relay_id} (nombre del agente: {agent_name}). Configuración guardada en {home}",
    "cli.scan_qr": "\nEscanea este código QR con la app de agentring (Emparejar → Escanear QR).",
    "cli.no_camera": "¿Sin cámara? Copia este código de emparejamiento en la app (Emparejar → Pegar código):\n",
    "cli.valid_until": "Válido hasta {when}, de un solo uso.",
    "cli.waiting_phone": "Esperando al teléfono… (Ctrl+C para parar)",
    "cli.paired": "Emparejado con {name} ({device_id})",
    "cli.pairing_expired": "el código de emparejamiento ha caducado; vuelve a lanzar `agentring pair`",
    "cli.calling": "Llamando… {call_id} (Ctrl+C para colgar)",
    "cli.no_livekit": "error: el agente no ha podido entrar en la llamada (¿LiveKit no responde?)",
    "cli.agent_in_room": "agente en la sala",
    "cli.everyone_left": "se han ido todos; se espera mientras suenan los otros teléfonos",
    "cli.ringing_on": "sonando en {device}",
    "cli.answered_on": "contestada en {device}",
    "cli.joined_on": "se ha unido {device}",
    "cli.declined_on": "rechazada en {device}",
    "cli.the_phone": "el teléfono",
    "cli.no_answer": "sin respuesta",
    "cli.ended_by": "terminada por {by} ({reason})",
    "cli.call_state": "Llamada {state}{duration}",
    "cli.duration": ", {seconds} s",
    "cli.no_new_replies": "No hay respuestas nuevas.",
    "cli.no_replies": "No hay respuestas.",
    "cli.status_relay": "Relay:       {url} ({relay_id}, v{version})",
    "cli.status_agent": "Agente:      {name}",
    "cli.status_daemon": "Daemon:      {state}",
    "cli.daemon_connected": "conectado (serve en marcha)",
    "cli.daemon_offline": "sin conectar",
    "cli.status_push": "Push:        {provider}",
    "cli.status_no_devices": "Teléfonos:   ninguno, lanza `agentring pair`",
    "cli.status_device": "Teléfono:    {name} ({device_id}), {push}, visto por última vez {seen}",
    "cli.never": "nunca",
    "cli.push_ok": "push correcto",
    "cli.push_missing": "SIN token de push",
    "cli.no_devices": "No hay teléfonos emparejados.",
    "cli.revoked_at": "revocado {when}",
    "cli.active": "activo",
    "cli.device_row": "{device_id}  {name:<24} emparejado {when}  {state}",
    "cli.waiting_agents": "Esperando las respuestas de tus agentes; llegarán como mensajes (Ctrl+C para parar)…",
    "cli.revoked": "Revocado {device_id}",
    "cli.agent_cwd": "  (en {cwd})",
    "cli.mcp_tools": "  herramientas: {tools}",
    "cli.mcp_all_tools": "  (todas las herramientas)",
    "cli.agents_empty": "agents.yaml está vacío.",
    "cli.no_such_agent": "no existe el agente {name!r}; agentes: {agents}",
    "cli.none": "ninguno",
    "cli.voice_disabled": "la IA de voz está apagada (VOICE_AI_ENABLED=false)",
    "cli.serving_without_ai": "VOICE_AI_ENABLED=false: en marcha sin la IA de voz",
}

CATALOGS = {"en": EN, "es": ES}


def parse_language(value: str | None) -> str:
    """`es` for Spanish, `en` for everything else. Accepts gettext lists like `es_ES:es`."""
    first = (value or "").split(":", 1)[0].strip().lower()[:2]
    return "es" if first == "es" else "en"


def language() -> str:
    return parse_language(os.environ.get("LANGUAGE"))


def t(key: str, **params: object) -> str:
    """The sentence for `key` in the active language; with no params the raw template comes back."""
    text = CATALOGS[language()][key]
    return text.format(**params) if params else text
