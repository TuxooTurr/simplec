"""Трекинг AQA, режим «По сотрудникам»: просмотр веток за период, сопоставление авторов со справочником, итоги.
Реальных серверов нет — _http подменяется."""

from datetime import datetime, timedelta

import pytest
from fastapi import HTTPException

import backend.api.aqa_tracking as Q

BB = {"base_url": "https://stash.test", "project": "SBER911", "repo": "aqa", "token": "T", "ssl_verify": True,
      "url": "https://stash.test/projects/SBER911/repos/aqa/browse"}
REPO = "https://stash.test/rest/api/1.0/projects/SBER911/repos/aqa"


def ms(days_ago: float = 0, hours: int = 12) -> int:
    d = datetime.now().replace(hour=hours, minute=0, second=0, microsecond=0) - timedelta(days=days_ago)
    return int(d.timestamp() * 1000)


IVANOV = {"name": "ivanov_aa", "displayName": "Иванов Алексей", "emailAddress": "ivanov_aa@sber.ru"}
PETROVA = {"name": "petrova_ms", "displayName": "Петрова Мария", "emailAddress": "petrova_ms@sber.ru"}


def commit(cid: str, author: dict, days_ago: float, merge: bool = False) -> dict:
    return {"id": cid * 40, "displayId": cid * 7, "message": f"Коммит {cid}", "author": author,
            "committerTimestamp": ms(days_ago), "parents": [{"id": "0"}, {"id": "1"}] if merge else [{"id": "0"}]}


def fake_bitbucket(branches: list[dict], commits: dict[str, list[dict]], calls: list | None = None,
                   stats: dict | None = None, pages: int = 0):
    """branches — значения /branches; commits — ветка → коммиты (новые сверху); pages — делить ветку на страницы по N."""
    def http(name, method, url, verify, **kw):
        p = kw.get("params") or {}
        if calls is not None:
            calls.append((url.replace(REPO, ""), dict(p)))
        if url == f"{REPO}/branches":
            return {"values": branches, "isLastPage": True}
        if url == f"{REPO}/commits":
            vals = commits[p["until"].replace("refs/heads/", "")]
            if pages:
                s = p["start"]
                chunk = vals[s:s + pages]
                last = s + pages >= len(vals)
                return {"values": chunk, "isLastPage": last, **({} if last else {"nextPageStart": s + pages})}
            return {"values": vals, "isLastPage": True}
        if url.startswith(f"{REPO}/commits/"):
            raise AssertionError("детали коммита — через подменённый bb_commit")
        raise AssertionError(url)
    return http


def stub_stats(monkeypatch, table: dict[str, tuple[int, int, int]], fail: set[str] = frozenset()):
    def bb_commit(cfg, h):
        if h in fail:
            raise HTTPException(502, "Bitbucket: ошибка")
        f, a, r = table.get(h, (1, 1, 0))
        return {"totals": {"files": f, "added": a, "removed": r}, "files": [{"path": f"{h[:3]}/{i}.java"} for i in range(f)],
                "truncated": False, "filesMore": False}
    monkeypatch.setattr(Q, "bb_commit", bb_commit)


@pytest.fixture(autouse=True)
def _clean_cache():
    Q._cache.clear()
    yield
    Q._cache.clear()


def test_просмотр_веток_за_период(monkeypatch):
    branches = [{"displayId": "master", "isDefault": True}, {"displayId": "feature/a"}, {"displayId": "old/1"},
                {"displayId": "old/2"}, {"displayId": "old/3"}, {"displayId": "feature/never"}]
    commits = {
        "master": [commit("a", IVANOV, 0), commit("b", PETROVA, 2), commit("c", IVANOV, 40)],
        "feature/a": [commit("d", IVANOV, 1)],
        "old/1": [commit("o", IVANOV, 50)], "old/2": [commit("p", IVANOV, 60)], "old/3": [commit("q", IVANOV, 70)],
        "feature/never": [commit("n", IVANOV, 0)],
    }
    calls: list = []
    monkeypatch.setattr(Q, "_http", fake_bitbucket(branches, commits, calls))
    monkeypatch.setattr(Q, "_EMP_WORKERS", 1)          # по одной ветке: видно, где остановился просмотр
    s = Q.bb_scan(BB, ms(29, 0), ms(-1, 0))
    assert set(s["commits"]) == {"a" * 40, "b" * 40, "d" * 40}
    assert s["commits"]["d" * 40]["branches"] == ["feature/a"] and s["default"] == "master"
    # Три старых ветки подряд — дальше ветки ещё старее: feature/never не просматривается.
    assert s["branchesScanned"] == 5 and s["branchesSkippedOld"] == 1 and not s["branchesMore"]
    feature = [p for u, p in calls if u == "/commits" and p["until"] == "refs/heads/feature/a"][0]
    assert feature["since"] == "refs/heads/master"      # невлитое: только то, чего нет в ветке по умолчанию
    assert "since" not in [p for u, p in calls if u == "/commits" and p["until"] == "refs/heads/master"][0]


def test_страницы_до_начала_периода_и_обрезка(monkeypatch):
    master = [commit(chr(97 + i), IVANOV, i * 0.1) for i in range(10)] + [commit("z", IVANOV, 40)]
    calls: list = []
    monkeypatch.setattr(Q, "_http", fake_bitbucket([{"displayId": "master", "isDefault": True}], {"master": master}, calls, pages=3))
    s = Q.bb_scan(BB, ms(29, 0), ms(-1, 0))
    assert len(s["commits"]) == 10 and not s["pagesCut"]
    assert [p["start"] for u, p in calls if u == "/commits"] == [0, 3, 6, 9]
    Q._cache.clear()
    monkeypatch.setattr(Q, "EMP_MAX_PAGES", 2)
    s = Q.bb_scan(BB, ms(29, 0), ms(-1, 0))
    assert s["pagesCut"] == ["master"] and len(s["commits"]) == 6


def test_сотрудники_справочник_и_авторы(monkeypatch):
    monkeypatch.setattr(Q, "_http", fake_bitbucket([{"displayId": "master", "isDefault": True}],
                                                   {"master": [commit("a", IVANOV, 0), commit("b", IVANOV, 1), commit("c", PETROVA, 2)]}))
    scan = Q.bb_scan(BB, ms(29, 0), ms(-1, 0))
    people = [{"id": "p1", "name": "Иванов Алексей Андреевич", "jiraName": "IVANOV_AA"},
              {"id": "p2", "name": "Новиков", "jiraName": ""}]
    emp = Q.employees(BB, people, scan)
    by = {e["key"]: e for e in emp}
    assert by["p:p1"]["commits"] == 2 and by["p:p1"]["logins"] == ["ivanov_aa"] and by["p:p1"]["matched"]
    assert by["p:p2"]["commits"] == 0 and not by["p:p2"]["matched"]
    assert by["a:petrova_ms"]["name"] == "Петрова Мария" and not by["a:petrova_ms"]["inDirectory"]
    assert "a:ivanov_aa" not in by                     # сопоставленный автор не дублируется
    assert emp[0]["key"] == "p:p1"                     # больше коммитов — выше


def test_изменения_сотрудника_итоги_и_ветки(monkeypatch):
    branches = [{"displayId": "master", "isDefault": True}, {"displayId": "feature/a"}]
    commits = {"master": [commit("a", IVANOV, 0), commit("m", IVANOV, 0.5, merge=True), commit("c", PETROVA, 1)],
               "feature/a": [commit("d", IVANOV, 1)]}
    monkeypatch.setattr(Q, "_http", fake_bitbucket(branches, commits))
    stub_stats(monkeypatch, {"a" * 40: (2, 10, 3), "d" * 40: (1, 5, 0)})
    scan = Q.bb_scan(BB, ms(6, 0), ms(-1, 0))
    r = Q.employee_commits(BB, [{"id": "p1", "name": "Иванов А.", "jiraDisplay": "Иванов Алексей"}], "p:p1", scan, "2026-12-03", "2026-12-09")
    assert [c["id"] for c in r["commits"]] == ["aaaaaaa", "mmmmmmm", "ddddddd"]     # новые сверху
    t = r["totals"]
    assert (t["commits"], t["merges"], t["added"], t["removed"], t["files"], t["counted"], t["countable"]) == (3, 1, 15, 3, 3, 2, 2)
    merge = r["commits"][1]
    assert merge["merge"] and merge["added"] is None      # merge-коммит в строки не входит
    br = {b["name"]: b for b in r["branches"]}
    assert br["master"]["commits"] == 2 and br["master"]["added"] == 10 and br["master"]["default"]
    assert br["feature/a"]["commits"] == 1 and br["feature/a"]["added"] == 5
    assert not r["partial"] and r["employee"]["logins"] == ["ivanov_aa"]


def test_неполные_строки_помечаются(monkeypatch):
    commits = {"master": [commit(c, IVANOV, 0) for c in "abc"]}
    monkeypatch.setattr(Q, "_http", fake_bitbucket([{"displayId": "master", "isDefault": True}], commits))
    stub_stats(monkeypatch, {}, fail={"b" * 40})
    monkeypatch.setattr(Q, "EMP_STATS_LIMIT", 2)
    scan = Q.bb_scan(BB, ms(1, 0), ms(-1, 0))
    r = Q.employee_commits(BB, [], "a:ivanov_aa", scan, "2026-12-08", "2026-12-09")
    assert r["totals"]["counted"] == 1 and r["totals"]["countable"] == 3
    assert r["partial"] and any("по 1 коммитам из 3" in n for n in r["notes"])
    assert r["employee"]["name"] == "Иванов Алексей"      # автор вне справочника — по имени из Bitbucket


def test_период_и_сотрудник_проверяются():
    d0, d1 = Q._period("2026-12-01", "2026-12-01")
    assert d1 - d0 == timedelta(days=1)
    for a, b in (("2026-12-05", "2026-12-01"), ("01.12.2026", "2026-12-02"), ("2026-01-01", "2026-12-01")):
        with pytest.raises(HTTPException) as e:
            Q._period(a, b)
        assert e.value.status_code == 422
    with pytest.raises(HTTPException):
        Q._employee_matcher("", [])
    with pytest.raises(HTTPException) as e:
        Q._employee_matcher("p:нет", [{"id": "p1", "name": "X"}])
    assert e.value.status_code == 404


def test_маршрут_изменений_сотрудника(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from db import people_store
    from db.postgres import get_db
    app = FastAPI()
    app.include_router(Q.router)
    app.dependency_overrides[get_db] = lambda: None
    monkeypatch.setattr(Q, "bb_cfg", lambda db: BB)
    monkeypatch.setattr(Q, "_http", fake_bitbucket([{"displayId": "master", "isDefault": True}], {"master": [commit("a", IVANOV, 0)]}))
    stub_stats(monkeypatch, {})
    monkeypatch.setattr(people_store, "load", lambda: {"people": [], "jiraFields": {}, "updatedAt": ""})
    today = datetime.now().date().isoformat()
    c = TestClient(app)
    r = c.get("/api/aqa/employee-commits", params={"employee": "a:ivanov_aa", "from": today, "to": today})
    assert r.status_code == 200, r.text
    assert r.json()["totals"]["commits"] == 1 and r.json()["loadedAt"]
    r = c.get("/api/aqa/employees")
    assert r.status_code == 200 and r.json()["employees"][0]["key"] == "a:ivanov_aa"
    assert c.get("/api/aqa/employee-commits", params={"employee": "a:x", "from": today, "to": "bad"}).status_code == 422
