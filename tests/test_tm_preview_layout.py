"""Предпросмотр Zephyr берёт папки из XML набора ТМ — с правками человека и пустыми папками (frontend/lib/taskModel.ts)."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")

SCRIPT = r"""
import { xmlLayout, casePath, modelTree, stagingOf, newFolders } from "./taskModel.ts";
const F = "/Новая ТМ/РМС/Мои инциденты";
const L = xmlLayout(F, ["Новая ТМ/РМС/Мои инциденты/Сценарий/Позитивные сценарии", "Новая ТМ/РМС/Своя"],
  ["Новая ТМ", "Новая ТМ/РМС", "Новая ТМ/РМС/Мои инциденты", "Новая ТМ/РМС/Мои инциденты/Сценарий",
   "Новая ТМ/РМС/Мои инциденты/Сценарий/Позитивные сценарии", "Новая ТМ/РМС/Своя", "Новая ТМ/РМС/Мои инциденты/Пустая"]);
const g = { id: "T", task: { key: "T-1", summary: "" }, reqNames: [], folder: F, run: true, extra: L.extra,
  cases: [{ id: "a", name: "a", folder: "", on: true, caseType: "negative", ...L.cases[0] },
          { id: "b", name: "b", folder: "", on: true, ...L.cases[1] }] };
const existing = new Set(["/Новая ТМ"]);
const st = stagingOf([g], {}, existing);
const again = stagingOf([g], { a: "SBER911-T1" }, existing);
console.log(JSON.stringify({ layout: L, paths: g.cases.map(c => casePath(g, c)),
  newFolders: newFolders(modelTree([g], existing)), folders: st.folders.map(f => f.name),
  keep: st.keep.map(id => st.folders.find(f => f.id === id).name), keepAfterSend: again.keep }));
"""


@pytest.mark.skipif(not NODE, reason="нет node")
def test_папки_из_xml_и_пустые_папки_в_предпросмотре(tmp_path):
    src = (ROOT / "frontend/lib/taskModel.ts").read_text(encoding="utf-8").replace('from "./zephyrStaging"', 'from "./zs.ts"')
    (tmp_path / "taskModel.ts").write_text(src, encoding="utf-8")
    (tmp_path / "zs.ts").write_text("export {};\n", encoding="utf-8")
    (tmp_path / "t.ts").write_text(SCRIPT, encoding="utf-8")
    r = subprocess.run([NODE, "--experimental-strip-types", "--no-warnings", str(tmp_path / "t.ts")],
                       capture_output=True, text=True, timeout=60)
    if r.returncode and "strip-types" in r.stderr:
        pytest.skip("node без --experimental-strip-types")
    assert r.returncode == 0, r.stderr
    out = json.loads(r.stdout)
    # Внутри папки фичи — путь из XML (а не шаблон «тип сценария» по case_type), вне её — ручное назначение.
    assert out["layout"]["cases"] == [{"sub": "Сценарий/Позитивные сценарии"}, {"destination": "/Новая ТМ/РМС/Своя"}]
    assert out["paths"] == ["/Новая ТМ/РМС/Мои инциденты/Сценарий/Позитивные сценарии", "/Новая ТМ/РМС/Своя"]
    assert out["layout"]["extra"] == ["Пустая"]
    assert "Пустая" in out["folders"] and out["keep"] == ["Пустая"] and out["newFolders"] == 6
    assert out["keepAfterSend"] == []   # повтор «Отправить остаток» пустые папки не задваивает


SCRIPT_CI = r"""
import { modelTree, stagingOf, newFolders } from "./taskModel.ts";
const F = "/Новая ТМ/рмс/дашборд/мои инциденты";
const g = { id: "T", task: { key: "T-1", summary: "" }, reqNames: [], folder: F, run: true, extra: [],
  cases: [{ id: "a", name: "a", folder: "", on: true, sub: "Открыть карточку" }] };
const existing = new Set(["/Новая ТМ", "/Новая ТМ/РМС", "/Новая ТМ/РМС/Дашборд", "/Новая ТМ/РМС/Дашборд/Мои инциденты"]);
const st = stagingOf([g], {}, existing);
console.log(JSON.stringify({ folders: st.folders.map(f => [f.name, f.parent]), newFolders: newFolders(modelTree([g], existing)) }));
"""


@pytest.mark.skipif(not NODE, reason="нет node")
def test_папка_фичи_в_zephyr_не_дублируется_из_за_регистра(tmp_path):
    src = (ROOT / "frontend/lib/taskModel.ts").read_text(encoding="utf-8").replace('from "./zephyrStaging"', 'from "./zs.ts"')
    (tmp_path / "taskModel.ts").write_text(src, encoding="utf-8")
    (tmp_path / "zs.ts").write_text("export {};\n", encoding="utf-8")
    (tmp_path / "t.ts").write_text(SCRIPT_CI, encoding="utf-8")
    r = subprocess.run([NODE, "--experimental-strip-types", "--no-warnings", str(tmp_path / "t.ts")],
                       capture_output=True, text=True, timeout=60)
    if r.returncode and "strip-types" in r.stderr:
        pytest.skip("node без --experimental-strip-types")
    assert r.returncode == 0, r.stderr
    out = json.loads(r.stdout)
    # Существующая папка фичи «Мои инциденты» переиспользована: создаётся только папка сценария внутри неё.
    assert out["folders"] == [["Открыть карточку", {"kind": "existing", "path": "/Новая ТМ/РМС/Дашборд/Мои инциденты"}]]
    assert out["newFolders"] == 1
