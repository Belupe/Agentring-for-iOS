"""The two catalogs stay in step, and LANGUAGE picks between them."""

from __future__ import annotations

import string

import pytest

from agentring.i18n import EN, ES, language, parse_language, t


def placeholders(template: str) -> set[str]:
    return {field for _, field, _, _ in string.Formatter().parse(template) if field is not None}


def test_both_languages_have_the_same_keys():
    assert set(EN) == set(ES)


@pytest.mark.parametrize("key", sorted(EN))
def test_both_languages_have_the_same_placeholders(key):
    assert placeholders(EN[key]) == placeholders(ES[key]), key


def test_no_em_dash_in_any_sentence():
    assert not [k for k, v in {**EN, **ES}.items() if "—" in v]


@pytest.mark.parametrize("value,expected", [
    (None, "en"), ("", "en"), ("en", "en"), ("es", "es"), ("ES", "es"), ("es_ES", "es"), ("es_ES.UTF-8", "es"),
    ("es_ES:es", "es"), ("en_US:es", "en"), ("fr", "en"), ("spanish", "en"),
])
def test_language_parsing_is_tolerant(value, expected):
    assert parse_language(value) == expected


def test_english_is_the_default():
    assert language() == "en"
    assert t("router.greet") == "Hi, go ahead."


def test_spanish_with_language_es(es):
    assert language() == "es"
    assert t("router.greet") == "Hola, dime."
    assert t("ops.running", service="grafana") == "grafana está funcionando."


def test_a_template_without_params_comes_back_raw():
    assert t("router.asks") == "Claude asks: {question}"
    assert t("router.asks", question="Which port?") == "Claude asks: Which port?"


def test_cli_errors_follow_the_language(monkeypatch):
    from typer.testing import CliRunner

    from agentring.cli import app

    out = CliRunner().invoke(app, ["init", "--relay", "ftp://x", "--api-key", "ak_1"])
    assert out.exit_code == 1 and "--relay must be an http(s) URL" in out.output
    monkeypatch.setenv("LANGUAGE", "es")
    out = CliRunner().invoke(app, ["init", "--relay", "ftp://x", "--api-key", "ak_1"])
    assert out.exit_code == 1 and "--relay tiene que ser una URL http(s)" in out.output
