"""The deploy templates: every @NAME@ comes from the .env through lib.sh, and nothing site-specific is left."""
import getpass
import os
import pwd
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

NATIVE = Path(__file__).resolve().parents[1]
TEMPLATES = sorted(p.name for p in NATIVE.glob("*.service")) + ["livekit.yaml", "turnserver.conf", "turn-cert-deploy.sh"]
USER = getpass.getuser()
BASE_ENV = {"AGENTRING_USER": USER, "HOST": "10.0.0.5", "PORT": "8080", "VIGIA_PORT": "8097"}


class Templates(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.env = os.path.join(self.tmp.name, ".env")

    def bash(self, script, env):
        Path(self.env).write_text("".join(f"{k}={v}\n" for k, v in env.items()))
        return subprocess.run(["bash", "-c", f'set -euo pipefail; source "$1"; ENV_FILE="$2"; load_config; {script}',
                               "_", str(NATIVE / "lib.sh"), self.env], capture_output=True, text=True, check=False)

    def render(self, name, **env):
        extra = "-e 's|@TURN_SECRET@|s3cret|g' -e 's|@LIVEKIT_API_KEY@|lk_1|g'"
        result = self.bash(f'render "{NATIVE / name}" {extra}', {**BASE_ENV, **env})
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout

    def test_every_template_renders_from_the_env(self):
        for name in TEMPLATES:
            out = self.render(name, TURN_DOMAIN="turn.test.invalid")
            self.assertNotRegex(out, r"@[A-Z][A-Z0-9_]*@", name)

    def test_values_and_defaults_land_in_the_units(self):
        home = pwd.getpwnam(USER).pw_dir
        llm = self.render("agentring-llm.service", LLM_PORT="9001")
        self.assertIn("--host 10.0.0.5 --port 9001", llm)
        self.assertIn(f"User={USER}", llm)
        self.assertIn(f"{home}/agentring-ai/llama.cpp", llm)
        livekit = self.render("livekit.yaml")
        for line in ["port: 7880", "tcp_port: 7881", "port_range_start: 50000", "port_range_end: 50100",
                     "udp_port: 3478", "relay_range_start: 30000", "http://10.0.0.5:8080/v1/livekit/webhook"]:
            self.assertIn(line, livekit)
        coturn = self.render("turnserver.conf", TURN_DOMAIN="turn.test.invalid", TURN_TLS_PORT="15349")
        self.assertIn("tls-listening-port=15349", coturn)
        self.assertIn("realm=turn.test.invalid", coturn)
        self.assertIn("static-auth-secret=s3cret", coturn)
        self.assertIn("-l es ", self.render("agentring-stt.service", LANGUAGE="es_ES:es"))
        self.assertIn("-l en ", self.render("agentring-stt.service"))
        agent = self.render("agentring-agent.service", VIGIA_PORT="9097")
        self.assertIn("AGENTRING_LOCAL_VIGIA_URL=http://10.0.0.5:9097", agent)
        self.assertIn(f"AGENTRING_LOCAL_MODELS_DIR={home}/agentring-ai/models", agent)

    def test_units_default_what_an_empty_env_line_would_blank(self):
        repo = NATIVE.parents[1].resolve()
        relay = self.render("agentring-relay.service")
        self.assertIn("ExecStart=/usr/local/libexec/agentring/env-defaults", relay)
        self.assertIn(f"AGENTRING_DATA_DIR={repo}/data/relay", relay)
        self.assertIn(f"LIVEKIT_API_SECRET_FILE={repo}/data/secrets/livekit-api-secret", relay)
        vigia = self.render("agentring-vigia.service")
        self.assertIn(f"VIGIA_DATA_DIR={repo}/data/vigia", vigia)
        self.assertIn(f"VIGIA_RELAY_API_KEY_FILE={repo}/data/relay/api_key", vigia)
        self.assertIn(f"AGENTRING_CHECKOUT={repo}", vigia)
        agent = self.render("agentring-agent.service", PORT="9080")
        self.assertIn("AGENTRING_RELAY_URL=http://10.0.0.5:9080", agent)
        self.assertIn(f"AGENTRING_API_KEY_FILE={repo}/data/relay/api_key", agent)
        for unit in (relay, vigia, agent):
            self.assertNotRegex(unit, r"(?m)^Environment=AGENTRING_|^Environment=VIGIA_|^Environment=LIVEKIT_")

    def test_env_defaults_fills_only_unset_or_empty_names(self):
        script = str(NATIVE / "env-defaults.sh")
        env = {"PATH": os.environ["PATH"], "A": "", "B": "kept"}
        out = subprocess.run([script, "A=fallback", "B=fallback", "C=x=y", "--", "sh", "-c", 'echo "$A|$B|$C"'],
                             env=env, capture_output=True, text=True, check=True).stdout.strip()
        self.assertEqual(out, "fallback|kept|x=y")
        for bad in (["A=1"], ["1A=1", "--", "true"], ["--"]):
            result = subprocess.run([script, *bad], env=env, capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 2, bad)

    def test_cerebro_service_needs_the_mcp_memory_binary(self):
        script = 'echo "$CEREBRO_ENABLED$CEREBRO_SERVICE"'
        cerebro = os.path.join(self.tmp.name, "cerebro")
        self.assertEqual(self.bash(script, {**BASE_ENV, "CEREBRO_DIR": cerebro}).stdout.strip(), "10")
        os.makedirs(os.path.join(cerebro, "bin"))
        binary = os.path.join(cerebro, "bin", "mcp-memory")
        Path(binary).write_text("#!/bin/sh\n")
        os.chmod(binary, 0o755)
        self.assertEqual(self.bash(script, {**BASE_ENV, "CEREBRO_DIR": cerebro}).stdout.strip(), "11")
        self.assertEqual(self.bash(script, {**BASE_ENV, "CEREBRO_DIR": cerebro, "CEREBRO_ENABLED": "false"}).stdout.strip(), "00")

    def test_missing_or_bad_values_fail_with_a_clear_message(self):
        cases = [
            ({"HOST": ""}, "HOST is missing or empty"),
            ({"HOST": "localhost"}, "HOST in"),
            ({"AGENTRING_USER": ""}, "AGENTRING_USER is missing"),
            ({"AGENTRING_USER": "no-such-user-xyz"}, "does not exist"),
            ({"LIVEKIT_PORT": "70000"}, "LIVEKIT_PORT"),
            ({"LIVEKIT_UDP_START": "60000"}, "LIVEKIT_UDP_START must not be above"),
            ({"TURN_TLS_ENABLED": "true"}, "TURN_DOMAIN"),
            ({"VIGIA_ENABLED": "maybe"}, "must be true or false"),
            ({"VIGIA_ENABLED": "false", "VIGIA_REPAIR_ENABLED": "yes"}, "needs VIGIA_ENABLED=true"),
        ]
        for change, message in cases:
            result = self.bash("true", {**BASE_ENV, **change})
            self.assertNotEqual(result.returncode, 0, change)
            self.assertIn(message, result.stderr, change)

    def test_switches_parse_tolerantly(self):
        script = 'echo "$VIGIA_ENABLED$VIGIA_REPAIR_ENABLED$VOICE_AI_ENABLED$TURN_TLS_ENABLED$CEREBRO_ENABLED"'
        self.assertEqual(self.bash(script, BASE_ENV).stdout.strip(), "10101")
        env = {**BASE_ENV, "VIGIA_ENABLED": "no", "VOICE_AI_ENABLED": "", "CEREBRO_ENABLED": "0",
               "TURN_TLS_ENABLED": "YES", "TURN_DOMAIN": "t.test.invalid"}
        self.assertEqual(self.bash(script, env).stdout.strip(), "00010")

    def test_an_unknown_placeholder_fails(self):
        path = os.path.join(self.tmp.name, "x.service")
        Path(path).write_text("ExecStart=/bin/true @NOT_A_SETTING@\n")
        result = self.bash(f'render "{path}"', BASE_ENV)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("@NOT_A_SETTING@", result.stderr)

    def test_no_site_specific_values_are_left(self):
        banned = re.compile(r"192\.168\.\d+\.\d+|203\.0\.113\.\d+|example\.com|sv-1|\bNacho\b|/home/agentring/agentring|[áéíóúñ¿¡]")
        for path in NATIVE.iterdir():
            if path.is_file() and path.suffix not in (".pyc",):
                text = path.read_text(errors="replace")
                self.assertIsNone(banned.search(text), f"{path.name}: {banned.search(text)}")


if __name__ == "__main__":
    unittest.main()
