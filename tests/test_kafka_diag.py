"""Диагностика Kafka Метрик ОД: клиентский сертификат и ключ, цепочка CA по AIA, пошаговая проверка, топики КШУ."""
from datetime import datetime, timedelta, timezone

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import AuthorityInformationAccessOID, NameOID

from agents import kafka_diag as D


def _name(cn):
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn)])


def _cert(cn, issuer_cn, key, issuer_key, aia=None, days=365):
    now = datetime.now(timezone.utc)
    b = (x509.CertificateBuilder().subject_name(_name(cn)).issuer_name(_name(issuer_cn)).public_key(key.public_key())
         .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(days=1))
         .not_valid_after(now + timedelta(days=days)))
    if aia:
        b = b.add_extension(x509.AuthorityInformationAccess(
            [x509.AccessDescription(AuthorityInformationAccessOID.CA_ISSUERS, x509.UniformResourceIdentifier(aia))]), False)
    return b.sign(issuer_key, hashes.SHA256())


@pytest.fixture
def pki(tmp_path):
    keys = {n: rsa.generate_private_key(public_exponent=65537, key_size=2048) for n in ("root", "inter", "client", "other")}
    root = _cert("Test Root", "Test Root", keys["root"], keys["root"])
    inter = _cert("Test Ext G2", "Test Root", keys["inter"], keys["root"], aia="http://ca.local/root.crt")
    client = _cert("CI00000001-IFT", "Test Ext G2", keys["client"], keys["inter"], aia="http://ca.local/g2.crt")
    pem = lambda c: c.public_bytes(serialization.Encoding.PEM)  # noqa: E731
    certfile = tmp_path / "-----BEGIN CERTIFICATE-----"             # имя файла как у выданного сертификата
    certfile.write_bytes(pem(client))
    key = lambda k, pw=None: k.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL,  # noqa: E731
                                             serialization.BestAvailableEncryption(pw) if pw else serialization.NoEncryption())
    (tmp_path / "client.key").write_bytes(key(keys["client"]))
    (tmp_path / "other.key").write_bytes(key(keys["other"]))
    (tmp_path / "enc.key").write_bytes(key(keys["client"], b"secret"))
    der = {"http://ca.local/g2.crt": inter.public_bytes(serialization.Encoding.DER),
           "http://ca.local/root.crt": root.public_bytes(serialization.Encoding.DER)}
    return tmp_path, str(certfile), der


def test_сведения_о_сертификате_и_ключе(pki):
    d, cert, _ = pki
    ok = D.cert_info(cert, str(d / "client.key"))
    assert ok.ok and ok.subject == "CI00000001-IFT" and ok.issuer == "Test Ext G2" and ok.key_matches and ok.key_encrypted is False
    assert ok.aia == ["http://ca.local/g2.crt"]
    bad = D.cert_info(cert, str(d / "other.key"))
    assert not bad.ok and "не подходит" in bad.error
    enc = D.cert_info(cert, str(d / "enc.key"))
    assert not enc.ok and "пароль" in enc.error and enc.key_encrypted
    assert D.cert_info(cert, str(d / "enc.key"), "secret").ok
    assert "не похож" in D.cert_info(str(d / "client.key")).error


def test_цепочка_ca_по_aia_до_корня(pki):
    _, cert, der = pki
    pem, names = D.build_ca_chain(cert, fetch=lambda url: der[url])
    assert names == ["Test Ext G2", "Test Root"] and pem.count("BEGIN CERTIFICATE") == 2
    with pytest.raises(RuntimeError, match="Test Ext G2"):
        D.build_ca_chain(cert, fetch=lambda url: (_ for _ in ()).throw(OSError("no route")))


def test_проверка_по_шагам_причина_вместо_bootstrap(pki, monkeypatch):
    d, cert, _ = pki
    def no_dns(host, port, *a, **kw):
        raise OSError(8, "nodename nor servname provided")
    monkeypatch.setattr(D.socket, "getaddrinfo", no_dns)
    cfg = {"kafka_bootstrap_servers": "broker.invalid:9093", "kafka_security_protocol": "SSL",
           "kafka_ssl_certfile": cert, "kafka_ssl_keyfile": str(d / "client.key")}
    steps = D.diagnose(cfg, ["T1"], kafka_check=lambda c, t: {"T1": True})
    assert steps[0].name == "Клиентский сертификат" and steps[0].ok
    assert steps[1].name.startswith("DNS broker.invalid") and not steps[1].ok and "сеть" in steps[1].hint
    assert len(steps) == 2                       # до Kafka не дошли: ни один брокер не доступен
    wrong = D.diagnose({**cfg, "kafka_ssl_keyfile": str(d / "other.key")}, ["T1"])
    assert len(wrong) == 1 and not wrong[0].ok   # ключ не от этого сертификата — дальше не идём
    assert not D.diagnose({"kafka_bootstrap_servers": ""}, [])[0].ok


def test_подсказка_tls_про_цепочку_ca():
    assert "цепочку CA" in D._tls_hint(Exception("[SSL: CERTIFICATE_VERIFY_FAILED] unable to get local issuer certificate"))
    assert "клиентский сертификат" in D._tls_hint(Exception("[SSL: TLSV13_ALERT_CERTIFICATE_REQUIRED] alert certificate required"))
    assert "оборвалось" in D._tls_hint(Exception("[SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred in violation of protocol"))


def test_старые_топики_заменяются_новыми_ксшу(monkeypatch):
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    import db.metrics_models  # noqa: F401
    from db.metrics_models import MetricsSettings
    from db.postgres import Base
    from backend.api import metrics_settings as S
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    db = sessionmaker(bind=engine)()
    db.add_all([MetricsSettings(key="kafka_topic_data", value="sber911.data"),
                MetricsSettings(key="kafka_topic_metadata", value="MY.CUSTOM.TOPIC")])
    db.commit()
    cfg = S.get_kafka_config(db)
    assert cfg["kafka_topic_data"] == "SNSDELTA.KSHU_METRIC_EVENT.V1"          # не меняли руками — заменён
    assert cfg["kafka_topic_metadata"] == "MY.CUSTOM.TOPIC"                   # свой — не трогаем
    assert cfg["kafka_topic_thresholds"] == "SNSDELTA.KSHU_THRESHOLDS_EVENT.V1"


def _settings_db():
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    import db.metrics_models  # noqa: F401
    from db.postgres import Base
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    return sessionmaker(bind=engine)()


def test_заглушка_localhost_заменяется_брокерами_кшу_один_раз(monkeypatch, tmp_path):
    from db.metrics_models import MetricsSettings
    from backend.api import app_settings, metrics_settings as S
    monkeypatch.setattr(app_settings, "_FILES_DIR", tmp_path)
    monkeypatch.setenv("KAFKA_BOOTSTRAP_SERVERS", "localhost:9092")
    assert S._env_brokers() == S.KSHU_BROKERS
    monkeypatch.setenv("KAFKA_BOOTSTRAP_SERVERS", "own:9093")
    assert S._env_brokers() == "own:9093"
    monkeypatch.setitem(S._DEFAULTS, "kafka_bootstrap_servers", {"value": S.KSHU_BROKERS, "description": ""})
    monkeypatch.setitem(S._DEFAULTS, "kafka_security_protocol", {"value": "SSL", "description": ""})
    db = _settings_db()
    db.add_all([MetricsSettings(key="kafka_bootstrap_servers", value="localhost:9092"),
                MetricsSettings(key="kafka_security_protocol", value="PLAINTEXT")])
    db.commit()
    cfg = S.get_kafka_config(db)
    assert (cfg["kafka_bootstrap_servers"], cfg["kafka_security_protocol"]) == (S.KSHU_BROKERS, "SSL")
    S.update_settings(S.SettingsUpdate(settings={"kafka_bootstrap_servers": "localhost:9092"}), db)
    assert S.get_kafka_config(db)["kafka_bootstrap_servers"] == "localhost:9092"   # введён вручную — остаётся


def test_свой_адрес_kafka_не_меняется(monkeypatch, tmp_path):
    from db.metrics_models import MetricsSettings
    from backend.api import app_settings, metrics_settings as S
    monkeypatch.setattr(app_settings, "_FILES_DIR", tmp_path)
    db = _settings_db()
    db.add_all([MetricsSettings(key="kafka_bootstrap_servers", value="my:9092"),
                MetricsSettings(key="kafka_security_protocol", value="PLAINTEXT")])
    db.commit()
    cfg = S.get_kafka_config(db)
    assert (cfg["kafka_bootstrap_servers"], cfg["kafka_security_protocol"]) == ("my:9092", "PLAINTEXT")


def test_сертификаты_из_папки_данных_подхватываются(monkeypatch, tmp_path):
    from db.metrics_models import MetricsSettings
    from backend.api import app_settings, metrics_settings as S
    monkeypatch.setattr(app_settings, "_FILES_DIR", tmp_path)
    for n in ("kafka_ssl_certfile.pem", "kafka_ssl_keyfile.key", "kafka_ssl_cafile.pem"):
        (tmp_path / n).write_text("x")
    db = _settings_db()
    cfg = S.get_kafka_config(db)
    assert cfg["kafka_ssl_keyfile"] == str(tmp_path / "kafka_ssl_keyfile.key")
    db.query(MetricsSettings).filter_by(key="kafka_ssl_certfile").one().value = "/старая/папка/kafka_ssl_certfile.pem"
    db.query(MetricsSettings).filter_by(key="kafka_ssl_cafile").one().value = ""      # CA убрали сами — системные сертификаты
    db.commit()
    cfg = S.get_kafka_config(db)
    assert cfg["kafka_ssl_certfile"] == str(tmp_path / "kafka_ssl_certfile.pem")
    assert cfg["kafka_ssl_cafile"] == ""


def test_значения_генераторов_по_умолчанию_рабочие():
    """Настройки инцидентов, чата и МПР на чистой установке — те же, что в рабочей копии Shark от 21.12.2026."""
    from db import incident_chat_store, incident_gen_store, kafka_explorer_store, mpr_gen_store
    seed = kafka_explorer_store._SEED_CONNECTIONS[0]
    for st in (incident_gen_store, incident_chat_store, mpr_gen_store):
        assert st.DEFAULT_SETTINGS["kafka_connection_id"] == seed["id"]
    assert incident_gen_store.DEFAULT_SETTINGS["topic"] == "repl.sber_esm_input"
    assert incident_chat_store.DEFAULT_SETTINGS["topic"] == "agent-in"
    assert mpr_gen_store.DEFAULT_SETTINGS["mpr_topic"] == "REPL.PKAP1173.911_MPR"
