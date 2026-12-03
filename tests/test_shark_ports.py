"""Перед запуском и при stop restart.sh гасит старые процессы Shark на своих портах (папку проекта заменили —
блокировки сессии нет, а API/мост/фронт из прежней папки живы). Чужие процессы не трогает."""
import importlib.util
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("shark_runtime", ROOT / "scripts" / "shark_runtime.py")
rt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rt)


@pytest.mark.parametrize("cmd", [
    "/opt/conda/envs/simpletest/bin/python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000",
    "/opt/conda/envs/simpletest/bin/python /Users/u/Downloads/Simple_Test-old/scripts/gigacode_bridge.py",
    "next-server (v15.5.4)",
    "node /x/frontend/node_modules/next/dist/bin/next dev --hostname 127.0.0.1 --port 3000",
])
def test_процессы_shark_узнаются(cmd):
    assert rt.is_shark_command(cmd)


@pytest.mark.parametrize("cmd", ["/usr/sbin/httpd -D FOREGROUND", "java -jar jenkins.war --httpPort=8000", "python -m http.server 8001"])
def test_чужие_не_трогаем(cmd):
    assert not rt.is_shark_command(cmd)


def test_порт_моста_из_shark_corp_env(tmp_path, monkeypatch):
    env = tmp_path / "shark-corp.env"
    env.write_text('GIGACODE_BRIDGE_KEY=x\nexport GIGACODE_BRIDGE_PORT="8011"\n')
    monkeypatch.delenv("GIGACODE_BRIDGE_PORT", raising=False)
    monkeypatch.setenv("SHARK_ENV_FILE", str(env))
    assert rt.shark_ports() == [8000, 8011, 3000]
    monkeypatch.setenv("SHARK_ENV_FILE", str(tmp_path / "нет.env"))
    monkeypatch.setattr(rt.Path, "home", staticmethod(lambda: tmp_path))
    assert rt.shark_ports() == [8000, 8001, 3000]


def test_гасит_старый_shark_и_не_трогает_чужой(monkeypatch):
    alive = {101, 202, 303}
    owners = {8000: [101, 202], 8001: [], 3000: [303]}
    cmds = {101: "python -m uvicorn backend.main:app --reload --port 8000",
            202: "python -c from multiprocessing.spawn import spawn_main",   # дочерний uvicorn --reload
            303: "java -jar jenkins.war"}
    killed: list[tuple[int, int]] = []

    def kill(pid, sig):
        if sig == 0:
            if pid not in alive:
                raise ProcessLookupError
            return
        killed.append((pid, sig))
        alive.discard(pid)
        for port in owners:
            owners[port] = [p for p in owners[port] if p != pid]

    monkeypatch.setattr(rt, "_listeners", lambda port: list(owners.get(port, [])))
    monkeypatch.setattr(rt, "_command", lambda pid: cmds.get(pid, ""))
    monkeypatch.setattr(rt, "_parent", lambda pid: 101 if pid == 202 else 1)
    monkeypatch.setattr(rt.os, "kill", kill)
    busy = rt.free_ports([8000, 8001, 3000], wait=0.5)
    assert {pid for pid, _ in killed} == {101, 202}
    assert len(busy) == 1 and busy[0].startswith("порт 3000: 303")
