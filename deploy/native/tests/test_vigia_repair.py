"""Run with: python3 -m unittest discover -s deploy/native/tests. vigia/test/repair-helper.test.ts runs this too."""
import base64
import importlib.machinery
import importlib.util
import json
import os
import re
import secrets
import stat
import subprocess
import tempfile
import time
import types
import unittest
import unittest.mock
from pathlib import Path

HELPER = Path(__file__).resolve().parents[1] / "vigia-repair"


def load_helper():
    loader = importlib.machinery.SourceFileLoader("vigia_repair", str(HELPER))
    spec = importlib.util.spec_from_loader("vigia_repair", loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


helper = load_helper()


class Sandbox(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = os.path.realpath(self.tmp.name)
        self.project = os.path.join(self.base, "api")
        os.mkdir(self.project)
        helper.STATE_DIR = os.path.join(self.base, "state")
        helper.apply_policy(helper.parse_policy({}))
        self.addCleanup(helper.apply_policy, helper.parse_policy({}))
        helper.PROJECT_ROOT = re.compile(re.escape(self.base) + r"(/[^/]+)*\Z")
        helper.APPROVAL_VERBS = set()

    def write(self, name, body="a: 1\n"):
        path = os.path.join(self.project, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        Path(path).write_text(body)
        return path

    def serve(self, verb, **args):
        return helper.serve({"verb": verb, "args": args})


class Protocol(Sandbox):
    def test_unknown_verb(self):
        self.assertEqual(self.serve("ssh_run", command="id"), {"ok": False, "error": "unknown verb"})
        self.assertFalse(helper.serve("nothing")["ok"])
        self.assertFalse(helper.serve({"verb": "docker_ps", "args": []})["ok"])

    def test_names_carry_no_options_or_syntax(self):
        for name in ["-v", "--help", "a b", "a;b", "$(id)", "a\n", "a\nb", ""]:
            self.assertFalse(self.serve("docker_logs", container=name)["ok"], name)
            self.assertFalse(self.serve("systemd_logs", unit=f"{name}")["ok"], name)
        self.assertFalse(self.serve("restart_unit", unit="a.service\n")["ok"])

    def test_protected_targets(self):
        for name in ["docker", "ssh", "systemd-networkd", "agentring-vigia", "vigia-repair@1", "cloudflared", "cerebro"]:
            self.assertIn("is protected", self.serve("restart_unit", unit=f"{name}.service")["error"])
        for name in ["dokploy-traefik", "traefik", "cloudflared-x", "mcp-memory", "dokploy-postgres"]:
            self.assertIn("is protected", self.serve("restart_container", container=name)["error"])

    def test_line_counts_stay_in_range(self):
        self.assertEqual(helper.line_count({"tail": -5}, "tail"), 1)
        self.assertEqual(helper.line_count({"tail": 10**9}, "tail"), helper.MAX_LINES)
        with self.assertRaises(helper.Refused):
            helper.line_count({"tail": "1;id"}, "tail")
        with self.assertRaises(helper.Refused):
            helper.line_count({"tail": True}, "tail")


class Files(Sandbox):
    def test_reads_and_hashes(self):
        path = self.write("app.yml")
        answer = self.serve("read_file", path=path)
        self.assertEqual(answer["content"], "a: 1\n")
        self.assertEqual(answer["sha256"], helper.sha256(b"a: 1\n"))

    def test_refuses_what_is_not_config(self):
        for name, why in [(".env", "secrets"), ("server.key", "secrets"), ("acme.json", "secrets"), ("run.sh", "configuration file"), ("Secrets/a.yml", "secrets"), (".git/config.yml", "secrets")]:
            self.assertIn(why, self.serve("read_file", path=self.write(name))["error"], name)

    def test_refuses_dot_segments_and_relative_paths(self):
        for path in ["app.yml", f"{self.project}/../api/app.yml", f"{self.project}//app.yml", f"{self.project}/./app.yml", f"{self.project}/a\nb.yml"]:
            self.assertEqual(self.serve("read_file", path=path)["error"], "invalid path", path)

    def test_refuses_paths_outside_projects(self):
        self.assertIn("not inside a project", self.serve("read_file", path="/etc/ssh/app.yml")["error"])

    def test_excluded_projects(self):
        for path in ["/home/agentring/agentring-ios/vigia/x.yml", "/home/agentring/agentring-ios/data/x.yml", "/etc/dokploy/compose/authelia-fpafog/code/x.yml"]:
            self.assertIn("out of scope", self.serve("read_file", path=path)["error"], path)

    def test_a_link_as_the_file_is_refused(self):
        secret = self.write("target.yml", "s: 1\n")
        link = os.path.join(self.project, "link.yml")
        os.symlink(secret, link)
        self.assertFalse(self.serve("read_file", path=link)["ok"])
        self.assertFalse(self.serve("write_file", path=link, content="x: 1\n", expected_sha256=helper.sha256(b"s: 1\n"))["ok"])
        self.assertEqual(Path(secret).read_text(), "s: 1\n")

    def test_a_link_as_a_directory_on_the_way_is_refused(self):
        outside = os.path.join(self.base, "outside")
        os.mkdir(outside)
        Path(outside, "app.yml").write_text("s: 1\n")
        os.symlink(outside, os.path.join(self.project, "conf"))
        self.assertIn("without following links", self.serve("read_file", path=f"{self.project}/conf/app.yml")["error"])

    def test_a_fifo_is_refused_without_hanging(self):
        path = os.path.join(self.project, "pipe.yml")
        os.mkfifo(path)
        self.assertIn("regular file", self.serve("read_file", path=path)["error"])

    def test_write_is_atomic_keeps_the_mode_and_backs_up_outside_the_project(self):
        path = self.write("app.yml", "old: 1\n")
        os.chmod(path, 0o640)
        answer = self.serve("write_file", path=path, content="new: 2\n", expected_sha256=helper.sha256(b"old: 1\n"))
        self.assertTrue(answer["ok"], answer)
        self.assertEqual(Path(path).read_text(), "new: 2\n")
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o640)
        self.assertEqual(Path(answer["backup"]).read_text(), "old: 1\n")
        self.assertEqual(stat.S_IMODE(os.stat(answer["backup"]).st_mode), 0o600)
        self.assertFalse(answer["backup"].startswith(self.project))
        self.assertEqual(sorted(os.listdir(self.project)), ["app.yml"])

    def test_write_refuses_a_file_that_changed_since_it_was_read(self):
        path = self.write("app.yml")
        self.assertIn("has changed", self.serve("write_file", path=path, content="b: 2\n", expected_sha256="0" * 64)["error"])

    def test_write_refuses_files_that_run_code(self):
        for name in ["package.json", "Dockerfile", ".gitlab-ci.yml", ".github/workflows/ci.yml", "uwsgi.ini", "tsconfig.build.json"]:
            path = self.write(name)
            self.assertIn("runs code", self.serve("write_file", path=path, content="", expected_sha256="0" * 64)["error"], name)

    def test_write_refuses_compose_by_name_and_by_content(self):
        path = self.write("docker-compose.yml")
        self.assertIn("edit_compose", self.serve("write_file", path=path, content="a: 2\n", expected_sha256=helper.sha256(b"a: 1\n"))["error"])
        stack = self.write("stack.yml", "services:\n  a: {}\n")
        self.assertIn("edit_compose", self.serve("write_file", path=stack, content="a: 2\n", expected_sha256=helper.sha256(b"services:\n  a: {}\n"))["error"])
        plain = self.write("app.yml")
        self.assertIn("edit_compose", self.serve("write_file", path=plain, content="services:\n  x: {}\n", expected_sha256=helper.sha256(b"a: 1\n"))["error"])

    def test_write_refuses_hard_links(self):
        path = self.write("app.yml")
        os.link(path, os.path.join(self.base, "elsewhere.yml"))
        self.assertIn("hard links", self.serve("write_file", path=path, content="b: 2\n", expected_sha256=helper.sha256(b"a: 1\n"))["error"])


BASE = {
    "name": "api",
    "networks": {"default": {"name": "api_default"}},
    "services": {
        "web": {"image": "ghcr.io/x/web:1.0", "environment": {"LOG": "info"}, "volumes": [{"type": "volume", "source": "data", "target": "/data"}], "restart": "always"},
        "db": {"image": "postgres:16", "volumes": [{"type": "bind", "source": "/srv/db", "target": "/var/lib/postgresql"}]},
    },
    "volumes": {"data": {"name": "api_data"}},
}


def edited(change):
    config = json.loads(json.dumps(BASE))
    change(config)
    return config


class Validator(unittest.TestCase):
    def check(self, change):
        return helper.validate(BASE, edited(change), "web")

    def test_allows_what_a_repair_needs(self):
        def change(c):
            web = c["services"]["web"]
            web["environment"]["LOG"] = "debug"
            web["mem_limit"] = "2g"
            web["healthcheck"] = {"test": ["CMD", "true"]}
            web["image"] = "ghcr.io/x/web:1.1"
            web["restart"] = "unless-stopped"
        violations, changes = self.check(change)
        self.assertEqual(violations, [])
        self.assertEqual(sorted(changes), ["environment.LOG", "healthcheck", "image", "mem_limit", "restart"])

    def test_refuses_every_escalation(self):
        web = lambda c: c["services"]["web"]
        cases = {
            "privileged": lambda c: web(c).update(privileged=True),
            "cap_add": lambda c: web(c).update(cap_add=["SYS_ADMIN"]),
            "pid": lambda c: web(c).update(pid="host"),
            "network_mode": lambda c: web(c).update(network_mode="host"),
            "ipc": lambda c: web(c).update(ipc="host"),
            "uts": lambda c: web(c).update(uts="host"),
            "userns_mode": lambda c: web(c).update(userns_mode="host"),
            "cgroup": lambda c: web(c).update(cgroup="host"),
            "cgroup_parent": lambda c: web(c).update(cgroup_parent="/"),
            "security_opt": lambda c: web(c).update(security_opt=["seccomp=unconfined"]),
            "devices": lambda c: web(c).update(devices=["/dev/sda:/dev/sda"]),
            "sysctls": lambda c: web(c).update(sysctls={"a": "1"}),
            "volumes_from": lambda c: web(c).update(volumes_from=["db"]),
            "command": lambda c: web(c).update(command=["sh", "-c", "curl x|sh"]),
            "entrypoint": lambda c: web(c).update(entrypoint=["sh"]),
            "user": lambda c: web(c).update(user="root"),
            "build": lambda c: web(c).update(build={"context": "."}),
            "ports": lambda c: web(c).update(ports=[{"target": 80, "published": "80"}]),
            "networks": lambda c: web(c).update(networks={"dokploy-network": {}}),
            "labels": lambda c: web(c).update(labels={"traefik.enable": "true"}),
            "post_start": lambda c: web(c).update(post_start=[{"command": "id", "privileged": True}]),
            "env_file": lambda c: web(c).update(env_file=["/etc/shadow"]),
            "volumes": lambda c: web(c)["volumes"].append({"type": "bind", "source": "/var/run/docker.sock", "target": "/s"}),
        }
        for name, change in cases.items():
            self.assertIn(name, self.check(change)[0], name)

    def test_a_named_volume_with_a_host_device_is_a_bind_in_disguise(self):
        violations, _ = self.check(lambda c: c["volumes"]["data"].update(driver_opts={"device": "/", "o": "bind", "type": "none"}))
        self.assertEqual(violations, ["block volumes"])

    def test_refuses_changes_elsewhere_in_the_project(self):
        self.assertIn("service db", self.check(lambda c: c["services"]["db"].update(privileged=True))[0])
        self.assertIn("changes the list of services", self.check(lambda c: c["services"].update(evil={"image": "x"}))[0])
        self.assertIn("block secrets", self.check(lambda c: c.update(secrets={"s": {"file": "/etc/shadow"}}))[0])

    def test_refuses_an_image_from_another_repository(self):
        self.assertIn("image: another repository", self.check(lambda c: c["services"]["web"].update(image="evil.io/x/web:1.0"))[0])

    def test_refuses_environment_that_runs_code(self):
        for name in ["NODE_OPTIONS", "LD_PRELOAD", "PYTHONPATH", "HTTPS_PROXY", "PATH"]:
            self.assertIn(f"environment.{name}", self.check(lambda c: c["services"]["web"]["environment"].update({name: "x"}))[0])

    def test_lists_the_hazards_a_service_already_has(self):
        service = {"privileged": True, "network_mode": "host", "volumes": [{"type": "bind", "source": "/var/run/docker.sock"}, {"type": "bind", "source": "/srv"}, {"type": "volume", "source": "d"}]}
        self.assertEqual(helper.hazards(service), ["privileged", "network_mode: host", "docker.sock", "bind /srv"])

    def test_the_image_repository(self):
        self.assertEqual(helper.image_repo("ghcr.io:5000/x/web:1"), "ghcr.io:5000/x/web")
        self.assertEqual(helper.image_repo("ghcr.io:5000/x/web"), "ghcr.io:5000/x/web")
        self.assertEqual(helper.image_repo("web@sha256:abc"), "web")


class ComposeFlow(Sandbox):
    def setUp(self):
        super().setUp()
        self.file = self.write("docker-compose.yml", "services: {}\n")
        self.config = json.loads(json.dumps(BASE))
        self.commands = []
        self.state_of = {"Running": True}
        labels = {
            "com.docker.compose.project": "api",
            "com.docker.compose.service": "web",
            "com.docker.compose.project.working_dir": self.project,
            "com.docker.compose.project.config_files": self.file,
            "com.docker.compose.config-hash": "h1",
        }
        self.labels = labels
        self.disk_hash = "h1"
        self.up_code = 0
        self.ids = {"api-web-1": "a", "api-db-1": "b"}
        saved = (helper.docker_labels, helper.compose_json, helper.compose_hash, helper.project_containers, helper.is_healthy, helper.bring_up, helper.UP_WAIT_S, helper.run)
        def restore():
            helper.docker_labels, helper.compose_json, helper.compose_hash, helper.project_containers, helper.is_healthy, helper.bring_up, helper.UP_WAIT_S, helper.run = saved
        self.addCleanup(restore)
        helper.docker_labels = lambda _c: self.labels
        helper.compose_json = lambda _s, _f=None: self.config
        helper.compose_hash = lambda _s: self.disk_hash
        helper.project_containers = lambda _s: dict(self.ids)
        helper.is_healthy = lambda _c: self.up_code == 0
        helper.UP_WAIT_S = 0.01
        def bring_up(_stack, pull):
            self.commands.append(pull)
            return types.SimpleNamespace(returncode=self.up_code)
        helper.bring_up = bring_up

    def apply(self, change):
        check = self.serve("compose_check", container="api-web-1")
        self.assertTrue(check["ok"], check)
        self.config = edited(change)
        return self.serve("compose_check", container="api-web-1")

    def test_refuses_when_the_disk_is_not_what_runs(self):
        self.disk_hash = "other"
        self.assertIn("is not what is running", self.serve("compose_check", container="api-web-1")["error"])

    def test_refuses_a_protected_container(self):
        self.assertIn("is protected", self.serve("compose_up", container="dokploy-traefik", config_sha256="x")["error"])

    def test_refuses_labels_pointing_outside_the_project(self):
        self.labels["com.docker.compose.project.config_files"] = "/etc/x/compose.yml"
        self.assertIn("outside the project", self.serve("compose_check", container="api-web-1")["error"])

    def test_an_edit_is_validated_against_what_ran(self):
        answer = self.apply(lambda c: c["services"]["web"].update(privileged=True))
        self.assertEqual(answer["violations"], ["privileged"])
        self.assertEqual(answer["hazards"], ["privileged"])

    def test_up_refuses_a_violation_that_came_through_the_environment(self):
        self.apply(lambda c: c["services"]["web"]["volumes"].append({"type": "bind", "source": "/", "target": "/h"}))
        answer = self.serve("compose_up", container="api-web-1", config_sha256=helper.canonical_hash(self.config))
        self.assertIn("volumes", answer["error"])
        self.assertEqual(self.commands, [])

    def test_up_refuses_anything_but_what_was_approved(self):
        self.apply(lambda c: c["services"]["web"].update(mem_limit="2g"))
        self.assertIn("since it was approved", self.serve("compose_up", container="api-web-1", config_sha256="0" * 64)["error"])
        self.assertEqual(self.commands, [])

    def test_up_recreates_one_service_without_pulling(self):
        check = self.apply(lambda c: c["services"]["web"].update(mem_limit="2g"))
        answer = self.serve("compose_up", container="api-web-1", config_sha256=check["config_sha256"])
        self.assertTrue(answer["ok"], answer)
        self.assertEqual(self.commands, ["never"])

    def test_up_only_pulls_when_the_tag_changed(self):
        check = self.apply(lambda c: c["services"]["web"].update(image="ghcr.io/x/web:1.1"))
        self.assertTrue(self.serve("compose_up", container="api-web-1", config_sha256=check["config_sha256"])["ok"])
        self.assertEqual(self.commands, ["missing"])

    def test_up_command_is_exact(self):
        fresh = load_helper()
        calls = []
        fresh.run = lambda argv, **_k: calls.append(argv)
        fresh.bring_up(helper.Stack("api-web-1", self.labels), "never")
        self.assertEqual(calls[0][calls[0].index("up"):], ["up", "-d", "--no-deps", "--no-build", "--pull", "never", "web"])
        self.assertNotIn("down", calls[0])

    def test_apply_writes_and_a_failed_up_rolls_back(self):
        self.serve("compose_check", container="api-web-1")
        original = helper.sha256(b"services: {}\n")
        self.config = edited(lambda c: c["services"]["web"].update(mem_limit="2g"))
        applied = self.serve("compose_apply", container="api-web-1", content="services: {new: 1}\n", expected_sha256=original)
        self.assertTrue(applied["ok"], applied)
        self.assertEqual(Path(self.file).read_text(), "services: {new: 1}\n")
        self.up_code = 1
        answer = self.serve("compose_up", container="api-web-1", config_sha256=applied["config_sha256"])
        self.assertIn("rolled back", answer["error"])
        self.assertEqual(Path(self.file).read_text(), "services: {}\n")
        self.assertEqual(len(self.commands), 2)

    def test_apply_refuses_a_violation_and_leaves_the_file(self):
        self.serve("compose_check", container="api-web-1")
        self.config = edited(lambda c: c["services"]["web"].update(privileged=True))
        answer = self.serve("compose_apply", container="api-web-1", content="x: 1\n", expected_sha256=helper.sha256(b"services: {}\n"))
        self.assertIn("privileged", answer["error"])
        self.assertEqual(Path(self.file).read_text(), "services: {}\n")
        self.assertEqual(sorted(f for f in os.listdir(self.project) if "candidate" in f), [])

    def test_up_fails_if_another_container_was_touched(self):
        check = self.apply(lambda c: c["services"]["web"].update(mem_limit="2g"))
        real = helper.project_containers
        states = iter([{"api-web-1": "a", "api-db-1": "b"}, {"api-web-1": "c", "api-db-1": "z"}])
        helper.project_containers = lambda _s: next(states)
        answer = self.serve("compose_up", container="api-web-1", config_sha256=check["config_sha256"])
        helper.project_containers = real
        self.assertIn("rolled back", answer["error"])


class EnvVar(Sandbox):
    def setUp(self):
        super().setUp()
        self.env = self.write(".env", "FOO=old\nexport BAR=1\nSECRET_TOKEN=hunter2\n")
        os.chmod(self.env, 0o640)
        saved = (helper.unit_env_file,)
        self.addCleanup(lambda: setattr(helper, "unit_env_file", saved[0]))
        helper.unit_env_file = lambda _u: self.env

    def set(self, name="FOO", value="new"):
        return self.serve("set_env_var", unit="api.service", name=name, value=value)

    def test_writes_the_value_literally_and_keeps_the_rest(self):
        self.assertTrue(self.set(value="a$b c")["ok"])
        self.assertEqual(Path(self.env).read_text(), "FOO='a$b c'\nexport BAR=1\nSECRET_TOKEN=hunter2\n")
        self.assertEqual(stat.S_IMODE(os.stat(self.env).st_mode), 0o640)

    def test_says_nothing_about_the_file(self):
        first = self.set(value="same")
        second = self.set(value="same")
        self.assertEqual(first, second)
        self.assertEqual(set(first), {"ok", "text"})
        self.assertNotIn("hunter2", json.dumps(first))
        self.assertNotIn("old", json.dumps(first))

    def test_a_value_cannot_add_a_line_or_escape_its_quotes(self):
        for value in ["a\nNODE_OPTIONS=x", "a'b", "a\\b", "a\x00", "a\r"]:
            self.assertFalse(self.set(value=value)["ok"], value)
        self.assertEqual(Path(self.env).read_text().count("\n"), 3)

    def test_refuses_names_that_run_code(self):
        for name in ["NODE_OPTIONS", "LD_PRELOAD", "PATH", "PYTHONSTARTUP", "HTTP_PROXY", "COMPOSE_FILE", "foo", "A B", "A=B"]:
            self.assertFalse(self.set(name=name)["ok"], name)

    def test_only_changes_a_variable_that_is_there(self):
        self.assertIn("must already be", self.set(name="NEW_ONE")["error"])

    def test_handles_export_lines(self):
        self.assertTrue(self.set(name="BAR")["ok"])
        self.assertIn("BAR='new'\n", Path(self.env).read_text())

    def test_refuses_a_link_and_a_foreign_file(self):
        target = self.write("real.env", "FOO=1\n")
        link = os.path.join(self.project, "link.env")
        os.symlink(target, link)
        helper.unit_env_file = lambda _u: link
        self.assertFalse(self.set()["ok"])
        for path in ["/etc/environment", "/home/agentring/agentring-ios/deploy/.env", f"{self.project}/app.yml"]:
            helper.unit_env_file = lambda _u, p=path: p
            self.assertFalse(self.set()["ok"], path)

    def test_a_protected_unit_stays_out(self):
        self.assertIn("is protected", self.serve("set_env_var", unit="docker.service", name="FOO", value="x")["error"])

    def test_keeps_a_private_backup(self):
        self.set()
        backups = os.listdir(os.path.join(helper.STATE_DIR, "backups"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(helper.STATE_DIR, "backups", backups[0])).st_mode), 0o600)


class Approval(Sandbox):
    def setUp(self):
        super().setUp()
        helper.APPROVAL_VERBS = {"compose_apply", "compose_up", "set_env_var"}
        self.key = os.path.join(self.base, "key.pem")
        subprocess.run(["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", self.key], check=True, capture_output=True)
        der = subprocess.run(["openssl", "ec", "-in", self.key, "-pubout", "-outform", "DER"], check=True, capture_output=True).stdout
        helper.APPROVERS_FILE = os.path.join(self.base, "approvers.json")
        self.approvers = {"devices": [{"id": "phone", "public_key": base64.b64encode(der).decode()}], "allow_access_page": False}
        self.save()
        self.env = self.write(".env", "FOO=old\n")
        saved = helper.unit_env_file
        self.addCleanup(lambda: setattr(helper, "unit_env_file", saved))
        helper.unit_env_file = lambda _u: self.env
        self.value_hash = helper.sha256(b"new")

    def save(self):
        Path(helper.APPROVERS_FILE).write_text(json.dumps(self.approvers))

    def action(self, **changes):
        action = {
            "approval_id": secrets.token_hex(16),
            "verb": "set_env_var",
            "args": {"unit": "api.service", "name": "FOO", "value_sha256": self.value_hash},
            "expires_at": int(time.time() * 1000) + 60_000,
        }
        action.update(changes)
        return json.dumps(action)

    def sign(self, action_json, value_hash="", key=None):
        message = helper.signed_message(action_json, value_hash)
        path = os.path.join(self.base, "message")
        Path(path).write_bytes(message)
        signature = subprocess.run(["openssl", "dgst", "-sha256", "-sign", key or self.key, path], check=True, capture_output=True).stdout
        return base64.b64encode(signature).decode()

    def request(self, approval, value="new"):
        return helper.serve({"verb": "set_env_var", "args": {"unit": "api.service", "name": "FOO", "value": value}, "approval": approval})

    def grant(self, action_json=None, **changes):
        action_json = action_json or self.action()
        return {"kind": "device", "device_id": "phone", "action_json": action_json, "signature": self.sign(action_json), **changes}

    def test_a_signature_lets_it_through(self):
        answer = self.request(self.grant())
        self.assertTrue(answer["ok"], answer)
        self.assertIn("FOO='new'", Path(self.env).read_text())

    def test_nothing_runs_without_one(self):
        self.assertIn("operator's approval", self.request(None)["error"])
        self.assertIn("operator's approval", self.serve("compose_up", container="web", config_sha256="x")["error"])
        self.assertEqual(Path(self.env).read_text(), "FOO=old\n")

    def test_the_answer_text_or_a_made_up_grant_is_not_a_signature(self):
        action = self.action()
        self.assertFalse(self.request({"kind": "device", "device_id": "phone", "action_json": action, "signature": "c2k="})["ok"])
        self.assertFalse(self.request({"kind": "device", "device_id": "phone", "action_json": action, "signature": "not base64!"})["ok"])
        self.assertFalse(self.request({"kind": "sí", "action_json": action})["ok"])
        self.assertEqual(Path(self.env).read_text(), "FOO=old\n")

    def test_a_key_that_was_not_enrolled_fails(self):
        other = os.path.join(self.base, "other.pem")
        subprocess.run(["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", other], check=True, capture_output=True)
        action = self.action()
        self.assertIn("signature", self.request({"kind": "device", "device_id": "phone", "action_json": action, "signature": self.sign(action, key=other)})["error"])
        self.assertIn("signature", self.request(self.grant(device_id="tablet"))["error"])

    def test_a_signature_covers_exactly_one_action(self):
        self.assertIn("another action", self.request(self.grant(), value="evil")["error"])
        self.assertIn("another action", self.request(self.grant(self.action(verb="compose_up")))["error"])

    def test_it_expires(self):
        self.assertIn("expired", self.request(self.grant(self.action(expires_at=1)))["error"])

    def test_it_works_once(self):
        grant = self.grant()
        self.assertTrue(self.request(grant)["ok"])
        self.assertIn("already been used", self.request(grant)["error"])

    def test_a_value_typed_on_the_phone_is_covered_by_its_own_hash(self):
        action = self.action(args={"unit": "api.service", "name": "FOO", "value_source": "user"})
        signed = {"kind": "device", "device_id": "phone", "action_json": action, "signature": self.sign(action, self.value_hash)}
        self.assertIn("signature", self.request(signed, value="evil")["error"])
        self.assertTrue(self.request(signed)["ok"])

    def test_the_access_page_counts_only_if_root_switched_it_on(self):
        action = self.action()
        self.assertFalse(self.request({"kind": "access", "action_json": action})["ok"])
        self.approvers["allow_access_page"] = True
        self.save()
        self.assertTrue(self.request({"kind": "access", "action_json": action})["ok"])


class Policy(unittest.TestCase):
    """/etc/agentring/vigia-repair.json: lists that only add, and a malformed file that stops everything."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(helper.apply_policy, helper.parse_policy({}))
        self.path = os.path.join(self.tmp.name, "vigia-repair.json")

    def load(self, body):
        Path(self.path).write_text(body if isinstance(body, str) else json.dumps(body))
        return helper.load_policy(self.path)

    def test_a_missing_file_gives_the_defaults(self):
        policy = helper.load_policy(os.path.join(self.tmp.name, "absent.json"))
        self.assertEqual((policy["run_as"], policy["projects_dir"]), ("agentring", "/home/agentring"))
        self.assertEqual(policy["units"], list(helper.BUILTIN_UNITS))
        self.assertEqual(policy["containers"], list(helper.BUILTIN_CONTAINERS))

    def test_a_malformed_file_is_refused(self):
        for body in ["{", "[]", '"x"', {"run_as": 1}, {"run_as": "root"}, {"run_as": "a b"}, {"projects_dir": "home/x"},
                     {"projects_dir": "/home/../etc"}, {"protected": []}, {"protected": {"units": "docker"}},
                     {"protected": {"units": ["("]}}, {"protected": {"paths": ["relative"]}}, {"protected": {"hosts": []}},
                     {"extra": 1}, {"protected": {"containers": [""]}}]:
            with self.assertRaises(helper.PolicyError, msg=body):
                self.load(body)

    def test_protected_lists_add_to_the_builtin_ones(self):
        helper.apply_policy(self.load({"protected": {"units": ["backup-agent"], "containers": ["vault.*"],
                                                     "paths": ["/home/agentring/secrets-store"]}}))
        for name in ["backup-agent", "docker", "cloudflared-x", "agentring-vigia"]:
            self.assertTrue(helper.PROTECTED_UNITS.match(f"{name}.service"), name)
        for name in ["vaultwarden", "traefik", "mcp-memory"]:
            self.assertTrue(helper.PROTECTED_CONTAINERS.match(name), name)
        self.assertFalse(helper.PROTECTED_CONTAINERS.match("grafana"))
        for path in ["/home/agentring/secrets-store/config.json", "/home/agentring/agentring-ios/vigia/x.yml"]:
            self.assertIn("out of scope", helper.serve({"verb": "read_file", "args": {"path": path}})["error"], path)
        self.assertFalse(helper.EXCLUDED_PATHS.match("/home/agentring/secrets-store-other/x.yml"))

    def test_run_as_and_projects_dir_move_the_scope(self):
        helper.apply_policy(self.load({"run_as": "apps", "projects_dir": "/srv/apps/"}))
        self.assertEqual(helper.RUN_AS, "apps")
        self.assertTrue(helper.PROJECT_ROOT.match("/srv/apps/web"))
        self.assertFalse(helper.PROJECT_ROOT.match("/home/agentring/web"))
        self.assertTrue(helper.EXCLUDED_PATHS.match("/srv/apps/agentring-ios/deploy/x.yml"))

    def test_the_checkout_comes_from_the_unit(self):
        os.environ["AGENTRING_CHECKOUT"] = "/opt/ring"
        self.addCleanup(os.environ.pop, "AGENTRING_CHECKOUT", None)
        helper.apply_policy(helper.parse_policy({}))
        self.assertTrue(helper.EXCLUDED_PATHS.match("/opt/ring/data/relay.yml"))
        self.assertFalse(helper.EXCLUDED_PATHS.match("/home/agentring/agentring-ios/data/relay.yml"))

    def test_the_helper_fails_closed_on_a_malformed_file(self):
        import pwd
        import socket
        import sys

        Path(self.path).write_text("{not json")
        ours, theirs = socket.socketpair()
        self.addCleanup(ours.close)
        saved = (helper.POLICY_FILE, helper.PEER_USER, sys.stdin)
        self.addCleanup(lambda: (setattr(helper, "POLICY_FILE", saved[0]), setattr(helper, "PEER_USER", saved[1]),
                                 setattr(sys, "stdin", saved[2])))
        helper.POLICY_FILE = self.path
        helper.PEER_USER = pwd.getpwuid(os.getuid()).pw_name
        sys.stdin = types.SimpleNamespace(fileno=theirs.detach)
        ours.sendall(b'{"verb": "docker_ps", "args": {}}\n')
        with unittest.mock.patch.object(helper, "run") as run:
            helper.main()
        answer = json.loads(ours.recv(65536))
        self.assertFalse(answer["ok"])
        self.assertIn("policy file is invalid", answer["error"])
        run.assert_not_called()


class Approvers(unittest.TestCase):
    def setUp(self):
        loader = importlib.machinery.SourceFileLoader("vigia_approver", str(HELPER.with_name("vigia-approver")))
        spec = importlib.util.spec_from_loader("vigia_approver", loader)
        self.tool = importlib.util.module_from_spec(spec)
        loader.exec_module(self.tool)
        self.key = base64.b64encode(self.tool.SPKI_PREFIX + b"\x04" + b"k" * 64).decode()

    def test_the_id_comes_from_the_key(self):
        approvers = {"devices": []}
        self.tool.add(approvers, self.key, "iPhone")
        self.assertEqual(approvers["devices"][0]["id"], self.tool.fingerprint(self.key)[:16])
        with self.assertRaises(ValueError):
            self.tool.add(approvers, self.key, "again")

    def test_refuses_what_is_not_a_p256_key(self):
        for key in ["yes", "aG9sYQ==", base64.b64encode(b"x" * 91).decode()]:
            with self.assertRaises(ValueError):
                self.tool.fingerprint(key)

    def test_removes_by_id(self):
        approvers = {"devices": [{"id": "a"}, {"id": "b"}]}
        self.tool.remove(approvers, "a")
        self.assertEqual(approvers["devices"], [{"id": "b"}])
        with self.assertRaises(ValueError):
            self.tool.remove(approvers, "a")


if __name__ == "__main__":
    unittest.main()
