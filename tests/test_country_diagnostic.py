import logging
from ipaddress import ip_network
from types import SimpleNamespace

from backend import access


def test_unknown_country_log_hides_visitor_address(monkeypatch, caplog):
    monkeypatch.setattr(access, "_diagnosed", False)
    request = SimpleNamespace(
        client=SimpleNamespace(host="172.16.5.9"),
        headers={"x-forwarded-for": "8.8.8.8, 10.1.2.3", "cf-connecting-ip": "8.8.8.8"},
        app=SimpleNamespace(state=SimpleNamespace(settings=SimpleNamespace(trusted_proxies=(ip_network("10.0.0.0/8"),)))),
    )
    with caplog.at_level(logging.WARNING, logger="backend.access"):
        access.log_unknown_country(request)
        access.log_unknown_country(request)
    assert len(caplog.records) == 1
    message = caplog.records[0].getMessage()
    assert "8.8.8.8" not in message
    assert "Peer: private 172.16.5.9." in message
    assert "['global', 'private 10.1.2.3, trusted']" in message
    assert "CF-Connecting-IP present: True" in message
