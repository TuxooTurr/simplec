"""Генератор инцидентов: сборка сообщений Sber ESM, отправка, инструкции SQL-шаблоном, импорт файлов ноутбука."""

import asyncio
import io
import json
import random
from datetime import datetime, timezone

import pytest
from fastapi import HTTPException, UploadFile

import db.incident_gen_store as store
from backend.api import incident_gen as ig


@pytest.fixture(autouse=True)
def data_file(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "_FILE", tmp_path / "incident_gen.json")


def _spec(**kw) -> ig.Spec:
    return ig.Spec(cis=[ig.Ci(code="CI00233293", name="Карточка")], **kw)


LIB = [{"id": "1", "system": "Касса", "description": "Отклонение метрики", "summary": "кратко", "instruction": "# Шаги"}]


def test_план_основные_и_дополнительные_со_сдвигом():
    items = ig.plan(_spec(main_count=2, extra_min=1, extra_max=3, extra_spread_min=10), [], random.Random(1))
    main = [i for i in items if i["main"]]
    extra = [i for i in items if not i["main"]]
    assert len(main) == 2 and 1 <= len(extra) <= 3
    assert all(i["shift"] == 0 for i in main) and all(-10 <= i["shift"] <= -1 for i in extra)
    with pytest.raises(HTTPException):
        ig.plan(_spec(main_count=0), [])
    with pytest.raises(HTTPException):
        ig.plan(_spec(description_mode="library"), [])
    with pytest.raises(HTTPException):
        ig.plan(ig.Spec(cis=[ig.Ci(code=f"CI{i}") for i in range(60)], main_count=10), [])


def test_сообщение_подстановки_время_и_настройки():
    now = datetime(2026, 10, 24, 12, 0, tzinfo=timezone.utc)
    settings = {"assignee_id_bhb": "", "assignee_personal_number": "77", "system_created_by": "CI02587203"}
    item = {"ci": "CI00233293", "system": "Карточка", "main": True, "lib": None, "shift": 0}
    b = ig.build(_spec(description="Тест {n}: {system} ({ci}) {inc} {json}", priority="HIGH"), settings, item, 3, now)
    m = b["message"]
    assert m["description"] == f"Тест 3: Карточка (CI00233293) {m['businessId']} {{json}}"
    assert m["title"] == m["description"] and m["priorityCode"] == "HIGH" and m["itService"]["code"] == "CI00233293"
    assert m["createdAt"] == "2026-10-24T11:58:00.000000000Z" and m["targetDate"] == "2026-10-26T12:00:00.000000000Z"
    assert m["assignee"] == {"idBhb": None, "personalNumber": "77", "idEps": None} and m["systemCreatedBy"] == "CI02587203"
    extra = ig.build(_spec(title="Заголовок {ci}"), settings, {**item, "main": False, "shift": -5}, 1, now)
    assert extra["message"]["createdAt"] == "2026-10-24T11:53:00.000000000Z" and extra["message"]["title"] == "Заголовок CI00233293"
    assert extra["instruction"] == ""                                 # инструкции — только основным


def test_описание_и_инструкция_из_библиотеки_парой():
    item = {"ci": "CI1", "system": "CI1", "main": True, "lib": LIB[0], "shift": 0}
    b = ig.build(_spec(description_mode="library", instruction_mode="library"), {}, item, 1)
    assert (b["message"]["description"], b["instruction"], b["summary"]) == ("Отклонение метрики", "# Шаги", "кратко")


def test_sql_шаблон_как_в_ноутбуке_но_с_экранированием():
    sql = ig.render_sql("SELECT f({incident_sm_id}, {incident_instruction}, {system_cis}, {user_id}, {unknown}, {seq})",
                        {"incident_sm_id": "INC1", "incident_instruction": "it's", "system_cis": ["CI1", "CI2"],
                         "user_id": 5, "seq": "nextval('s')"})
    assert sql == "SELECT f('INC1', 'it''s', ('CI1', 'CI2'), 5, NULL, nextval('s'))"


class FakeFuture:
    def __init__(self, n, fail=False):
        self.n, self.fail = n, fail

    def get(self, timeout=None):
        if self.fail:
            raise RuntimeError("broker down")
        return type("M", (), {"offset": 100 + self.n, "partition": 0})()


class FakeProducer:
    sent: list = []

    def send(self, topic, value, key, partition=None):
        FakeProducer.sent.append((topic, json.loads(value), key, partition))
        return FakeFuture(len(FakeProducer.sent), fail=len(FakeProducer.sent) == 2)

    def flush(self, timeout=None):
        pass

    def close(self, timeout=None):
        pass


def test_отправка_ключи_ошибки_и_инструкции_с_повтором(monkeypatch):
    from agents.kafka_client import KafkaClient
    FakeProducer.sent = []
    monkeypatch.setattr(KafkaClient, "_build_producer", staticmethod(lambda cfg: FakeProducer()))
    monkeypatch.setattr(ig, "kafka_cfg", lambda s: {})
    calls = []

    def run_sql(cfg, sql):
        calls.append(sql)
        return [] if len(calls) == 1 else [(555,)]          # первый раз инцидента ещё нет в БД
    monkeypatch.setattr(ig, "_run_sql", run_sql)
    monkeypatch.setattr(ig.time, "sleep", lambda s: None)
    from db.testdata_connections import TestDataConnectionsStore
    monkeypatch.setattr(TestDataConnectionsStore, "get_connection", classmethod(lambda cls, i: {"id": i}))
    store.update(lambda d: d["settings"].update(instruction_sql="SELECT ins({incident_sm_id}, {incident_instruction})",
                                                db_connection_id="db1"))
    store.update(lambda d: d["library"].extend(LIB))

    run = asyncio.run(ig.send(ig.SendBody(spec=_spec(main_count=3, instruction_mode="library"), preset="Все данные")))
    keys = [k for *_, k, _ in FakeProducer.sent]
    assert len(set(keys)) == 3 and all(k.startswith(b"111") for k in keys)
    assert {t for t, *_ in FakeProducer.sent} == {"repl.sber_esm_input"}
    ok = [r for r in run["results"] if not r.get("error")]
    assert len(ok) == 2 and run["results"][1]["error"].startswith("RuntimeError")
    assert [r.get("instruction_id") for r in ok] == ["555", "555"]
    assert len(calls) == 3 and "'# Шаги'" in calls[-1]
    assert ig.history()["history"][0]["preset"] == "Все данные"


def test_без_sql_шаблона_инциденты_уходят_без_инструкций(monkeypatch):
    from agents.kafka_client import KafkaClient
    FakeProducer.sent = []
    monkeypatch.setattr(KafkaClient, "_build_producer", staticmethod(lambda cfg: FakeProducer()))
    monkeypatch.setattr(ig, "kafka_cfg", lambda s: {})
    run = asyncio.run(ig.send(ig.SendBody(spec=_spec(instruction_mode="text", instruction="Шаг 1"))))
    assert run["results"][0]["offset"] == 101
    assert "нет SQL-шаблона" in run["results"][0]["instruction_error"]
    assert ig.get_state()["instructionsBlocked"].startswith("нет SQL-шаблона")


def _upload(obj) -> UploadFile:
    return UploadFile(file=io.BytesIO(json.dumps(obj, ensure_ascii=False).encode()), filename="x.json")


def test_контакты_из_описаний_убираются():
    raw = ("Наименование услуги: Касса (CI1)\r\nМенеджер ИТ-услуги: Иванова И. А. (046956)\nМестный тел.: 8-55733054\n"
           "Сотовый тел.: 79162455438\nНазначено группе: ДИТ (Канин К.Г.)\nОбратился: Любаев Е. Г.\n"
           "Описание: группа хостов (Гуреев С. Н.), пишите a.b@sber.ru или +7 916 245-54-38; Иванов Иван Иванович")
    assert ig.scrub(raw) == ("Наименование услуги: Касса (CI1)\nОбратился: [сотрудник]\n"
                             "Описание: группа хостов ([сотрудник]), пишите [почта] или [телефон]; [сотрудник]")


def test_импорт_примеров_сценариев_и_sql():
    ex = {"incident_instruction": [{"incident_description": "Отклонение", "instruction": "# И", "system_name": "Касса",
                                    "user_name": "Иванов Иван", "user_personal_number": "123"},
                                   {"incident_description": "Отклонение"}]}
    assert asyncio.run(ig.import_file(_upload(ex))) == {"kind": "library", "added": 1}
    item = ig.get_state()["library"][0]
    assert item["instruction"] == "# И" and "Иванов" not in json.dumps(item, ensure_ascii=False)
    sc = {"all": {"name": "Все данные", "actions": ["incident", "additional_incident", "instruction"], "systems": ["CI1"]},
          "min": {"name": "Только инцидент", "actions": ["incident"], "systems": ["CI2"]}}
    assert asyncio.run(ig.import_file(_upload(sc))) == {"kind": "presets", "added": 2}
    p = {x["name"]: x["spec"] for x in ig.get_state()["presets"]}
    assert (p["Все данные"]["extra_max"], p["Все данные"]["instruction_mode"]) == (5, "library")
    assert (p["Только инцидент"]["extra_max"], p["Только инцидент"]["instruction_mode"]) == (0, "none")
    assert asyncio.run(ig.import_file(_upload({"create_incident_instruction": "SELECT 1"}))) == {"kind": "sql", "added": 1}
    assert ig.get_state()["instructionsBlocked"] == "не выбрано подключение к БД инцидентов"
    with pytest.raises(HTTPException):
        asyncio.run(ig.import_file(_upload({"x": 1})))


# ── Простой режим: строки с услугой, видом события, приоритетом, инструкцией ───

def test_каталог_три_услуги_и_около_двадцати_сценариев():
    from backend.api import incident_catalog as cat
    c = ig.get_catalog()
    assert [s["ci"] for s in c["services"]] == ["CI02302514", "CI00233293", "CI00641491"]
    assert c["events"] >= 20 and c["priorities"] == ["LOW", "MEDIUM", "HIGH", "CRITICAL"]
    assert 10 <= len(c["scenarios"]) <= 15 and all(not s["custom"] for s in c["services"])
    kinds = {k for k, _, _ in cat.scenarios("CI00233293")}
    assert kinds == {"monitoring", "manual", "alert"}


def test_все_сценарии_по_образцам_без_людей():
    from backend.api import incident_catalog as cat
    for svc in cat.SERVICES:
        for kind, variant, _ in cat.scenarios(svc["ci"]):
            e = cat.render(svc["ci"], kind, variant, rng=random.Random(1))
            d = e["description"]
            assert d.startswith("Зарегистрирован: ") and f"Наименование услуги: {svc['name']} ({svc['ci']})" in d
            assert "Менеджер ИТ-услуги: Уточняется" in d and e["title"] and e["instruction"].startswith("# Найденные варианты")
            assert "{" not in d and "{" not in e["title"]                       # все подстановки заполнены
    assert "Хост: не определён" in cat.render("CI00233293", "monitoring", "unknown-host")["description"]
    assert "Хосты: " in cat.render("CI00233293", "monitoring", "all-down")["description"]
    assert "Heap JVM воркера paonlineng" in cat.render("CI02302514", "alert", "heap")["description"]
    with pytest.raises(KeyError):
        cat.render("CI1")


def test_случайный_сценарий_время_отправки():
    from backend.api import incident_catalog as cat
    seen = {cat.render("CI00641491", rng=random.Random(i))["variant"] for i in range(80)}
    assert len(seen) >= 12                                                    # сценарии действительно разные
    now = datetime(2026, 10, 25, 14, 7)
    assert "Зарегистрирован: 25.10.2026 в 14:07" in cat.render("CI00641491", now=now)["description"]


def test_все_сценарии_собираются_на_любой_кэ():
    from backend.api import incident_catalog as cat
    ig.add_service(ig.ServiceBody(ci="CI09999999", name="Своя услуга"))
    for sc in cat.SCENARIOS:
        for ci in ("CI00233293", "CI09999999"):
            built = ig.build_package(ig.Package(scenario=sc["id"], items=[ig.PackageItem(ci=ci, count=2)]), {}, rng=random.Random(3))
            main = [b for b in built if b["main"]]
            assert len(main) == 2 and all(b["message"]["priorityCode"] == sc["priority"] for b in main)
            assert all(bool(b["instruction"]) == sc["instruction"] for b in main)
            assert all((b["kind"], b["variant"]) in cat.pool(ci, sc["events"]) for b in main)
            assert sc["extra"][0] <= len(built) - 2 <= sc["extra"][1]
            assert all(not b["instruction"] for b in built if not b["main"])
            assert all("{" not in b["message"]["description"] for b in built)


def test_пакет_у_каждой_кэ_своё_количество_приоритет_инструкция():
    I = ig.PackageItem
    b = ig.build_package(ig.Package(scenario="mass", extra_min=0, extra_max=0, items=[
        I(ci="CI00641491", count=2, priority="LOW", instruction=False),
        I(ci="CI00233293", count=1),                     # приоритет и инструкция — из сценария
        I(ci="CI02302514", count=0, priority="HIGH")]), {})  # 0 — не регистрируется
    assert [x["ci"] for x in b] == ["CI00641491", "CI00641491", "CI00233293"]
    assert [x["message"]["priorityCode"] for x in b] == ["LOW", "LOW", "CRITICAL"]
    assert [bool(x["instruction"]) for x in b] == [False, False, True]
    assert all(x["message"]["largeScale"] for x in b)
    vpi = ig.build_package(ig.Package(scenario="vpi", extra_min=0, extra_max=0, items=[I(ci="CI00233293", count=1)]), {})
    assert vpi[0]["message"]["potentialVPI"] and vpi[0]["kind"] == "alert"
    # другие инциденты на АС — раньше основного
    st = ig.build_package(ig.Package(scenario="storm", items=[I(ci="CI00233293", count=1)]), {}, rng=random.Random(1))
    main_at = st[0]["message"]["createdAt"]
    assert all(x["message"]["createdAt"] < main_at for x in st[1:]) and len(st) >= 6
    for bad in (ig.Package(scenario="нет", items=[I(ci="CI00233293", count=1)]),
                ig.Package(scenario="full", items=[I(ci="CI1234", count=1)]),
                ig.Package(scenario="full", items=[I(ci="CI00233293", count=0)]),          # нечего отправлять
                ig.Package(scenario="full", items=[I(ci="CI00233293", count=1), I(ci="CI00233293", count=2)]),
                ig.Package(scenario="full", items=[I(ci="CI00233293", count=1)], extra_min=3, extra_max=1)):
        with pytest.raises(HTTPException):
            ig.build_package(bad, {})


def test_свои_кэ_добавить_изменить_удалить():
    from backend.api import incident_catalog as cat
    r = ig.add_service(ig.ServiceBody(ci="CI01234567", name="Касса", hosts=[], logs=False))
    mine = next(s for s in r["services"] if s["ci"] == "CI01234567")
    assert mine["custom"] and len(mine["hosts"]) == 4 and mine["logs"] is False and mine["metrics"] is None
    for bad in (ig.ServiceBody(ci="CI01234567"), ig.ServiceBody(ci="CI00233293"), ig.ServiceBody(ci="КЭ 1")):
        with pytest.raises(HTTPException):
            ig.add_service(bad)
    r = ig.edit_service("CI01234567", ig.ServiceBody(ci="CI01234568", name="Касса 2", hosts=["h1"], metrics=True))
    mine = next(s for s in r["services"] if s["ci"] == "CI01234568")
    assert mine["name"] == "Касса 2" and mine["hosts"] == ["h1"] and mine["metrics"] is True
    assert "Касса 2" in cat.render("CI01234568", "manual", "error")["description"]
    with pytest.raises(HTTPException):
        ig.edit_service("CI00233293", ig.ServiceBody(ci="CI00233293"))
    with pytest.raises(HTTPException):
        ig.delete_service("CI00233293")
    assert all(s["ci"] != "CI01234568" for s in ig.delete_service("CI01234568")["services"])


def test_пакет_отправка_и_история(monkeypatch):
    from agents.kafka_client import KafkaClient
    FakeProducer.sent = []
    monkeypatch.setattr(KafkaClient, "_build_producer", staticmethod(lambda cfg: FakeProducer()))
    monkeypatch.setattr(ig, "kafka_cfg", lambda s: {})
    pkg = ig.Package(scenario="full", items=[ig.PackageItem(ci="CI00233293", count=2)], extra_min=1, extra_max=1)
    p = ig.preview_package(pkg)
    assert p["total"] == 3 and p["main"] == 2
    run = asyncio.run(ig.send_package(pkg))
    assert len(run["results"]) == 3 and run["preset"] == "Полный набор данных" and run["scenario"] == "full"
    assert "нет SQL-шаблона" in run["results"][0]["instruction_error"] and not run["results"][2]["hasInstruction"]
    assert ig.history()["history"][0]["id"] == run["id"]


def test_предпросмотр_все_сообщения_и_отправка_поправленных(monkeypatch):
    from agents.kafka_client import KafkaClient
    FakeProducer.sent = []
    monkeypatch.setattr(KafkaClient, "_build_producer", staticmethod(lambda cfg: FakeProducer()))
    monkeypatch.setattr(ig, "kafka_cfg", lambda s: {})
    pkg = ig.Package(scenario="full", items=[ig.PackageItem(ci="CI00233293", count=20)], extra_min=20, extra_max=20)
    p = ig.preview_package(pkg)
    assert p["total"] == 40 and len(p["items"]) == 40                 # без обрезки до 60 — всё, что уйдёт
    items = p["items"][:2]
    items[0]["message"]["title"] = "Поправлено руками"
    items[0]["message"]["extraField"] = 1
    body = ig.BuiltSend(scenario="full", items=[ig.BuiltItem(**{k: it[k] for k in ("ci", "main", "message", "instruction", "summary")})
                                                for it in items])
    run = asyncio.run(ig.send_built(body))
    sent = [m for _, m, *_ in FakeProducer.sent]
    assert [m["businessId"] for m in sent] == [it["message"]["businessId"] for it in items]   # те же номера, не заново
    assert sent[0]["title"] == "Поправлено руками" and sent[0]["extraField"] == 1
    assert run["preset"] == "Полный набор данных" and run["results"][0]["title"] == "Поправлено руками"
    assert ig.history()["history"][0]["id"] == run["id"]


def test_отправка_поправленных_без_номера_или_заголовка_отклоняется():
    with pytest.raises(HTTPException) as e:
        ig.check_built([ig.BuiltItem(ci="CI1", message={"title": "x"})])
    assert "businessId" in e.value.detail
    with pytest.raises(HTTPException) as e:
        ig.check_built([ig.BuiltItem(ci="CI1", message={"businessId": "INC1", "title": " "})])
    assert "title" in e.value.detail
    other = ig.check_built([ig.BuiltItem(ci="CI1", main=False, message={"businessId": "INC1", "title": "t"}, instruction="x")])
    assert other[0]["instruction"] == "" and other[0]["summary"] == "t"   # инструкция — только основным


def _basket_msgs(ci="CI00233293", n=2):
    pkg = ig.Package(scenario="full", items=[ig.PackageItem(ci=ci, count=n)], extra_min=0, extra_max=0)
    return [m["message"] for m in ig.build_package(pkg, {})]


def test_старый_файл_без_корзин_читается(tmp_path):
    store._FILE.write_text(json.dumps({"settings": {"topic": "t"}, "presets": [{"id": "1", "name": "p", "spec": {}}]}), "utf-8")
    st = ig.get_state()
    assert st["baskets"] == [] and st["presets"][0]["name"] == "p" and st["settings"]["topic"] == "t"


def test_корзины_создать_изменить_удалить():
    msgs = _basket_msgs()
    r = ig.add_basket(ig.BasketBody(name=" Утро ", icon="siren", messages=msgs))
    bid = r["id"]
    assert r["baskets"][0]["name"] == "Утро" and r["baskets"][0]["icon"] == "siren" and len(r["baskets"][0]["messages"]) == 2
    r = ig.edit_basket(bid, ig.BasketBody(name="Вечер", messages=msgs[:1]))
    assert r["baskets"][0]["name"] == "Вечер" and r["baskets"][0]["icon"] == "shopping-basket" and len(r["baskets"][0]["messages"]) == 1
    assert ig.get_state()["baskets"][0]["id"] == bid
    with pytest.raises(HTTPException):
        ig.edit_basket("нет", ig.BasketBody(name="x", messages=msgs))
    assert ig.delete_basket(bid)["baskets"] == []


def test_корзина_без_услуги_или_заголовка_отклоняется():
    with pytest.raises(HTTPException) as e:
        ig.add_basket(ig.BasketBody(name="x", messages=[{"title": "t"}]))
    assert "itService.code" in e.value.detail
    with pytest.raises(HTTPException) as e:
        ig.add_basket(ig.BasketBody(name="x", messages=[{"title": " ", "itService": {"code": "CI1234"}}]))
    assert "title" in e.value.detail
    assert ig.list_baskets()["baskets"] == []


def test_обновление_сообщения_корзины_новый_номер_и_время():
    msg = {"id": "old", "businessId": "INC0000000001", "title": "t", "itService": {"code": "CI1234"},
           "updatedAt": "2026-10-24T12:00:00.000000000Z", "createdAt": "2026-10-24T11:58:00.000000000Z",
           "targetDate": "2026-10-26T12:00:00.000000000Z", "closeDate": None, "extra": {"a": 1}}
    now = datetime(2026, 12, 4, 9, 30, tzinfo=timezone.utc)
    m = ig.refresh_message(msg, now)
    assert m["id"] != "old" and m["businessId"] != "INC0000000001" and m["businessId"].startswith("INC")
    assert m["updatedAt"] == "2026-12-04T09:30:00.000000000Z" and m["createdAt"] == "2026-12-04T09:28:00.000000000Z"
    assert m["targetDate"] == "2026-12-06T09:30:00.000000000Z" and m["closeDate"] is None and m["extra"] == {"a": 1}
    assert msg["businessId"] == "INC0000000001"                      # сохранённая корзина не меняется
    raw = ig.refresh_message({"title": "t", "updatedAt": "не время", "createdAt": "x"}, now)
    assert raw["createdAt"] == "x"                                    # без опоры время как есть


def test_корзина_отправка_одним_кликом_и_история(monkeypatch):
    from agents.kafka_client import KafkaClient
    FakeProducer.sent = []
    monkeypatch.setattr(KafkaClient, "_build_producer", staticmethod(lambda cfg: FakeProducer()))
    monkeypatch.setattr(ig, "kafka_cfg", lambda s: {})
    msgs = _basket_msgs(n=2)
    msgs[1]["title"] = "Поправлено руками"
    bid = ig.add_basket(ig.BasketBody(name="Набор", messages=msgs))["id"]
    run = asyncio.run(ig.send_basket(bid))
    sent = [m for _, m, *_ in FakeProducer.sent]
    assert len(sent) == 2 and sent[1]["title"] == "Поправлено руками"
    assert {m["businessId"] for m in sent}.isdisjoint({m["businessId"] for m in msgs})   # новые номера
    assert run["preset"] == "Набор" and run["cis"] == ["CI00233293"] and not run["results"][0]["hasInstruction"]
    assert ig.history()["history"][0]["id"] == run["id"]
    with pytest.raises(HTTPException):
        asyncio.run(ig.send_basket("нет"))
