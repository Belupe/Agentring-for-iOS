# Agentring for iOS

[Read in English](README.md)

Tu agente de IA te escribe y te llama al iPhone cuando te necesita. Las llamadas suenan en la
pantalla de llamadas del iPhone (CallKit), también con el teléfono bloqueado, y hablas con el
agente por voz. Un vigía en tu servidor detecta caídas reales, decide si merece la pena
despertarte, te llama y puede repararlas.

Es un port público de [agentring](https://github.com/mutonby/agentring), de mutonby, que solo
funciona en Android. Obra original © mutonby, licencia Apache 2.0 (ver `LICENSE` y `NOTICE`; el
commit del que parte está en `UPSTREAM_COMMIT`).

## Qué cambia respecto al original

El original permite que un agente llame a un Android a través de Firebase, con proveedores de voz
en la nube. Este port mantiene la idea y cambia casi todo lo demás.

**iPhone en vez de Android.** App nativa de iOS con CallKit y PushKit, y un relay que habla con el
servicio de notificaciones de Apple (APNs) en vez de Firebase. Cada push va firmado por teléfono,
así que la app solo hace caso a su propio relay.

**Todo corre en tu servidor.** Sin proveedor de voz, sin factura por minuto y sin que el audio
salga de tu red. La IA de voz de las llamadas usa modelos pequeños que funcionan en CPU, incluso en
una antigua sin AVX:

| Pieza | Modelo | Por qué |
|---|---|---|
| Modelo de lenguaje | [LFM2.5-350M](https://huggingface.co/LiquidAI/LFM2.5-350M-GGUF) (Q4_0) en llama-server | Responde lo bastante rápido para una llamada en CPU, y se descarga tras 15 minutos sin uso |
| Voz a texto | Kroko streaming Zipformer (sherpa-onnx), con Whisper como alternativa | Kroko transcribe mientras hablas, así la IA contesta en cuanto terminas |
| Texto a voz | Piper | Voz natural, en tiempo real en CPU |
| Detección de voz | Silero VAD | Sabe cuándo has terminado de hablar y te deja interrumpir a la IA |

Los modelos en inglés o en español se eligen con `LANGUAGE` (ver
[`daemon/README.md`](daemon/README.md)).

**Un vigía.** Vigila Docker, systemd, discos, la conexión a internet y los webhooks de Uptime Kuma o
Grafana. Distingue una caída de un servicio que has parado tú, agrupa los fallos con la misma causa,
espera un momento para descartar un parpadeo y solo entonces avisa: con una llamada, con un mensaje
en la app o por correo.

**Un calendario que decide cuándo te puede llamar.** Marcas tu semana en una pequeña web: trabajo,
sueño, un viaje. El vigía la consulta antes de llamar. También aprende a qué horas sueles coger el
teléfono y deja de llamarte a las horas en que nunca contestas. Si no es una emergencia, recibes un
mensaje y un correo en vez de una llamada.

**Prioridades por servicio.** Cada servicio es P1, P2 o P3, en la lista `tiers` de
`cerebro/rules.json`:

| Nivel | Qué pasa |
|---|---|
| P1 | Llamada urgente, digan lo que digan las estadísticas. Solo un bloque de «no molestar» la convierte en mensaje y correo. |
| P2 | Llamada solo si tu calendario está en un bloque normal y sueles contestar a esa hora. Si no, mensaje y correo. |
| P3 | Nada en el momento. Va al resumen diario. |

Una incidencia toma el nivel más alto de todo lo que tumba. Detalles en
[`docs/cerebro.md`](docs/cerebro.md).

**Un grafo de conocimiento de tu infraestructura (el cerebro).** Un recolector lee Docker, systemd,
puertos, bases de datos, túneles y DNS, y construye un grafo de qué corre dónde y qué depende de
qué. Se guarda en un archivo SQLite local o en un servidor mcp-memory, para que otros agentes
también puedan usarlo.

**Reparaciones con Claude, y por qué importa el grafo.** Claude es la única pieza de pago, y es
opcional. Cuando le pides al vigía que arregle algo, Claude recibe la incidencia y unas pocas
herramientas (leer logs, reiniciar un contenedor, cambiar un valor de configuración) detrás de un
helper con root que rechaza todo lo que no sea del servicio afectado. Las acciones arriesgadas
esperan tu firma en el teléfono. Cada vuelta cuesta tokens, así que Claude parte del grafo en vez de
explorar el servidor: cuando mira un proyecto, ya sabe cuál es su túnel, su base de datos y su web,
y puede buscar más en el grafo. Al terminar, deja en el grafo un resumen de la incidencia para la
siguiente reparación.

## Cómo encaja todo

```
equipo del agente                 tu servidor                          iPhone
daemon agentring  ── HTTPS/WS ──>  relay (Node) ── APNs ──────────────>  app Agentring
IA de voz local                    │  LiveKit (audio) <──── WebRTC ─────┤
                                   │  TURN (UDP, TLS opcional) <────────┘ fuera de la LAN
                                   ├─ vigía: vigilancia, calendario, reparaciones ── API de Claude (opcional)
                                   └─ cerebro: grafo de conocimiento
```

La app llega al relay por HTTPS, así que el relay necesita una URL pública (un túnel de Cloudflare
va bien). Detalles de push, WebSocket y llamadas: [`docs/ios-port.md`](docs/ios-port.md).

## Elige qué activas

Cada parte se activa o desactiva en el `.env` con `true` o `false`:

| Interruptor | Por defecto | Necesita |
|---|---|---|
| `VIGIA_ENABLED` | true | |
| `VIGIA_REPAIR_ENABLED` | false | `ANTHROPIC_API_KEY_FILE`: un archivo con tu clave de API de Anthropic |
| `VIGIA_EMAIL_ENABLED` | false | `SMTP2GO_API_KEY_FILE`, `VIGIA_EMAIL_TO`, `VIGIA_EMAIL_FROM` |
| `VIGIA_CALLS_ENABLED` | true | |
| `VIGIA_CALENDAR_ENABLED` | true | |
| `CEREBRO_ENABLED` | true | mcp-memory, o nada para usar SQLite local |
| `VOICE_AI_ENABLED` | true | Los modelos locales, que descarga `deploy/native/ai-build.sh` |
| `TURN_TLS_ENABLED` | false | `TURN_DOMAIN`, `ACME_EMAIL` |

Sin clave de Claude sigues teniendo avisos, llamadas, mensajes y calendario. Dominios, IPs, puertos
e idioma también se configuran en el `.env`: parte de [`.env.example`](.env.example).

## Idioma

Inglés por defecto. Con `LANGUAGE=es` en el `.env`, los mensajes, correos, llamadas, informes de
reparación y la web pasan a español. La app de iOS sigue el idioma del teléfono.

## Requisitos

- Una cuenta de pago del Apple Developer Program. Las notificaciones push, el push VoIP y los App
  Groups no funcionan con una cuenta gratuita.
- Un iPhone con iOS 17 o posterior. El simulador no recibe push VoIP ni suena por CallKit.
- Un Mac con Xcode 16 o posterior.
- Un servidor Linux (Ubuntu) con Node 22.13 o posterior para el relay y el vigía, accesible por
  HTTPS desde el teléfono.
- El daemon `agentring` (`daemon/`) en el equipo donde corre tu agente.

## Instalación

### 1. Servidor

Copia `.env.example` a `.env`, rellénalo, súbelo y lanza el instalador. Paso a paso, con los
puertos que hay que abrir y el TURN: [`docs/deploy-native.md`](docs/deploy-native.md) (en inglés).

### 2. Clave de APNs

Crea una clave de autenticación de APNs (`.p8`) en tu cuenta de Apple Developer y rellena
`APNS_KEY_FILE`, `APNS_KEY_ID`, `APNS_TEAM_ID` y `APNS_BUNDLE_ID`:
[`docs/apns-setup.md`](docs/apns-setup.md) (en inglés). Sin ella el relay funciona igual, pero el
teléfono solo recibe eventos con la app abierta.

### 3. Compila la app tú mismo

No hay versión en la App Store. Las claves de APNs pertenecen a un equipo de Apple, y la clave del
relay tiene que coincidir con el bundle id de la app, así que cada uno compila la app con su propio
equipo:

```sh
cp app-ios/Config/Local.xcconfig.example app-ios/Config/Local.xcconfig
```

```
DEVELOPMENT_TEAM = ABCDE12345            // tu team id (developer.apple.com > Membership)
AGENTRING_BUNDLE_ID = com.example.agentring
```

El `APNS_BUNDLE_ID` del relay tiene que ser ese mismo bundle id. `Local.xcconfig` lo ignora git.

Con el equipo puesto, la firma automática de Xcode suele registrarlo todo en la primera
compilación en el dispositivo. Si no puede, créalos en developer.apple.com > Certificates,
Identifiers & Profiles:

1. App ID `<bundle id>` con Push Notifications, App Groups y Keychain Sharing.
2. App ID `<bundle id>.NotificationService` con App Groups y Keychain Sharing.
3. App Group `group.<bundle id>`, asignado a los dos App IDs.

No hace falta un certificado VoIP aparte: la clave `.p8` cubre `<bundle id>.voip`.

```sh
open app-ios/Agentring.xcodeproj
```

Elige el esquema `Agentring` y tu iPhone, y pulsa Run. Una compilación Debug se registra en el
sandbox de APNs; un Archive (Release, TestFlight), en producción. Al cambiar de una a otra,
desempareja y vuelve a emparejar. Más en [`app-ios/README.md`](app-ios/README.md).

### 4. Empareja y prueba

En el equipo del agente:

```sh
agentring init --relay https://relay.example.com --api-key <api key del relay>
agentring pair        # muestra un QR; escanéalo en la app o pega el código que imprime
agentring serve --ai
```

```sh
agentring msg "hola"      # una notificación con campo de respuesta
agentring call "prueba"   # el teléfono suena, también bloqueado
```

Si no llega un push, Ajustes en la app muestra el relay, el estado del socket, los tokens de push y
el entorno de APNs.

## Limitaciones

- iOS no deja que las llamadas VoIP se salten el modo No molestar. Un modo de concentración
  silencia las llamadas salvo que añadas Agentring a sus apps permitidas.
- Los push en segundo plano (`call.end`, `call.missed`, `call.accept`) no están garantizados en iOS.
- Un teléfono emparejado desde una compilación Debug recibe push del sandbox; con una Release hay
  que volver a emparejar.
- El relay solo habla con iPhone. La app Android del original no funciona con él.
- El calendario funciona en una sola zona horaria, `VIGIA_TIMEZONE`, para todos los que lo usan.
- El timbre VoIP, CallKit y el audio de las llamadas hay que probarlos en un iPhone real.

## Desarrollo

```sh
cd relay && npm ci && npm run typecheck && npm test
cd vigia && npm ci && npm run typecheck && npm test
cd daemon && python3 -m venv .venv && .venv/bin/pip install -e . pytest && .venv/bin/pytest -q
python3 -m pytest -q deploy/native/tests
cd app-ios/AgentringKit && swift test
```

Las pruebas de interfaz y las capturas se explican en el [README en inglés](README.md#development).

## Licencia

Apache 2.0, como el original. Ver `LICENSE` y `NOTICE`.
