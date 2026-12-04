"use client";

import { useMemo, useState } from "react";
import { Check, ChevronRight, Folder, FolderOpen, FolderPlus, Pencil, Trash2, X } from "lucide-react";
import { Button, Select } from "@/components/ui";
import { useTmGen } from "@/contexts/TmGenContext";
import type { TmFolderOp, TmSession } from "@/lib/tmApi";

const ROOT = "Новая ТМ";
const FIELD = "min-w-0 flex-1 rounded-md border border-border-main bg-[var(--color-input-bg)] px-1.5 py-0.5 text-xs text-text-main focus:outline-none focus:ring-2 focus:ring-primary/30";

interface Node { name: string; path: string; children: Node[]; cases: number[]; count: number }

const clean = (p: string | undefined) => (p ?? "").split("/").map(x => x.trim()).filter(Boolean).join("/");

/** Дерево папок набора: из путей кейсов и пустых папок, созданных человеком. */
export function folderTree(s: Pick<TmSession, "cases" | "extra_folders">): Node {
  const root: Node = { name: ROOT, path: "", children: [], cases: [], count: 0 };
  const nodes = new Map([["", root]]);
  const ensure = (path: string): Node => {
    const known = nodes.get(path);
    if (known) return known;
    const slash = path.lastIndexOf("/");
    const parent = ensure(slash < 0 ? "" : path.slice(0, slash));
    const node: Node = { name: path.slice(slash + 1), path, children: [], cases: [], count: 0 };
    nodes.set(path, node); parent.children.push(node);
    return node;
  };
  s.cases.forEach((c, i) => {
    const path = clean(c.folder);
    ensure(path).cases.push(i);
    for (let p = path; ; p = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "") { nodes.get(p)!.count += 1; if (!p) break; }
  });
  (s.extra_folders ?? []).forEach(f => { if (clean(f)) ensure(clean(f)); });
  return root;
}

const allPaths = (n: Node): string[] => [n.path, ...n.children.flatMap(allPaths)];

type Edit = { path: string; mode: "rename" | "create"; value: string } | null;
interface Ctl {
  s: TmSession; edit: Edit; setEdit: (e: Edit) => void; busy: boolean; save: () => void;
  run: (op: TmFolderOp) => Promise<boolean>; picked: Set<number>; setPicked: (f: (cur: Set<number>) => Set<number>) => void;
}

function Inline({ c, placeholder }: { c: Ctl; placeholder: string }) {
  const { edit, setEdit, busy, save } = c;
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1">
      <input autoFocus onFocus={e => e.currentTarget.select()} value={edit!.value} placeholder={placeholder} aria-label={placeholder} disabled={busy}
        onChange={e => setEdit({ ...edit!, value: e.target.value })}
        onKeyDown={e => { if (e.key === "Enter") save(); if (e.key === "Escape") setEdit(null); }} className={FIELD} />
      <Button variant="icon" title="Сохранить" disabled={busy || !edit!.value.trim()} onClick={save} icon={<Check className="h-3.5 w-3.5" />} />
      <Button variant="icon" title="Отмена" onClick={() => setEdit(null)} icon={<X className="h-3.5 w-3.5" />} />
    </span>
  );
}

function Row({ node, depth, c }: { node: Node; depth: number; c: Ctl }) {
  const { s, edit, setEdit, busy, run, picked, setPicked } = c;
  const [open, setOpen] = useState(true);
  const renaming = edit?.mode === "rename" && edit.path === node.path;
  const creating = edit?.mode === "create" && edit.path === node.path;
  return (
    <li>
      <div className="group flex min-h-8 items-center gap-1 pr-1 text-xs hover:bg-bg-subtle" style={{ paddingLeft: 8 + depth * 14 }}>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex items-center gap-1.5 py-1">
          <ChevronRight className={`h-3 w-3 text-text-muted ${open ? "rotate-90" : ""}`} />
          {open ? <FolderOpen className="h-3.5 w-3.5 text-amber-500" /> : <Folder className="h-3.5 w-3.5 text-amber-500" />}
        </button>
        {renaming ? <Inline c={c} placeholder="Новое название папки" /> : <>
          <span className="min-w-0 flex-1 truncate text-text-main" title={node.path || ROOT}>{node.name}</span>
          {node.count > 0 && <span className="tabular-nums text-text-muted">{node.count}</span>}
          {!edit && <span className="flex items-center opacity-60 group-hover:opacity-100">
            <Button variant="icon" title={`Создать папку в «${node.name}»`} disabled={busy}
              onClick={() => setEdit({ path: node.path, mode: "create", value: "" })} icon={<FolderPlus className="h-3.5 w-3.5" />} />
            {node.path && <Button variant="icon" title={`Переименовать «${node.name}»`} disabled={busy}
              onClick={() => setEdit({ path: node.path, mode: "rename", value: node.name })} icon={<Pencil className="h-3.5 w-3.5" />} />}
            {node.path && node.count === 0 && <Button variant="icon" title={`Удалить пустую папку «${node.name}»`} disabled={busy}
              onClick={() => void run({ op: "delete", path: node.path })} icon={<Trash2 className="h-3.5 w-3.5" />} />}
          </span>}
        </>}
      </div>
      {open && <ul>
        {creating && <li className="flex items-center gap-1 py-1 pr-1" style={{ paddingLeft: 26 + depth * 14 }}>
          <FolderPlus className="h-3.5 w-3.5 flex-shrink-0 text-text-muted" />{<Inline c={c} placeholder="Название новой папки" />}</li>}
        {node.children.map(ch => <Row key={ch.path} node={ch} depth={depth + 1} c={c} />)}
        {node.cases.map(i => (
          <li key={i} className="flex min-h-7 items-center gap-2 pr-1 text-xs hover:bg-bg-subtle" style={{ paddingLeft: 30 + depth * 14 }}>
            <input type="checkbox" className="accent-primary" checked={picked.has(i)} aria-label={`Выбрать для переноса ${s.cases[i].name}`}
              onChange={() => setPicked(cur => { const n = new Set(cur); if (n.has(i)) n.delete(i); else n.add(i); return n; })} />
            <span className="min-w-0 flex-1 truncate text-text-main" title={s.cases[i].name}>{s.cases[i].name}</span>
          </li>
        ))}
      </ul>}
    </li>
  );
}

/**
 * Папки принятого набора до выгрузки: переименовать, создать вложенную, удалить пустую, переложить отмеченные кейсы.
 * Каждая правка сохраняется на сервере — по ней собираются и «Скачать XML», и «В Zephyr».
 */
export default function FolderEditor({ s }: { s: TmSession }) {
  const { editFolders } = useTmGen();
  const tree = useMemo(() => folderTree(s), [s]);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [to, setTo] = useState("");
  const [edit, setEdit] = useState<Edit>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const run = async (op: TmFolderOp) => {
    setBusy(true); setErr("");
    try { await editFolders(s.id, op); setEdit(null); return true; }
    catch (e) { setErr((e as Error).message); return false; }
    finally { setBusy(false); }
  };
  const save = () => {
    if (!edit || !edit.value.trim()) return;
    void run(edit.mode === "rename" ? { op: "rename", path: edit.path, name: edit.value } : { op: "create", parent: edit.path, name: edit.value });
  };
  const move = async () => {
    if (await run({ op: "move", to, cases: [...picked] })) { setPicked(new Set()); setTo(""); }
  };

  const ctl: Ctl = { s, edit, setEdit, busy, save, run, picked, setPicked };
  const targets = allPaths(tree).filter(Boolean);
  return (
    <section className="space-y-2 rounded-xl border border-border-main bg-bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs font-semibold uppercase tracking-wide text-text-muted">Папки кейсов</p>
        <span className="text-xs text-text-muted">правки сразу попадают в XML и в Zephyr</span>
      </div>
      <div className="flex min-h-8 flex-wrap items-center gap-2 text-xs">
        {picked.size > 0 ? <>
          <span className="font-semibold text-primary">Выбрано: {picked.size}</span>
          <Select sm searchable className="w-80" aria-label="Папка назначения" placeholder="Куда переместить" value={to} onChange={setTo}>
            {targets.map(p => <option key={p} value={p}>{p}</option>)}
          </Select>
          <Button variant="sm" disabled={busy || !to} onClick={() => void move()}>Переместить</Button>
          <Button variant="ghost" onClick={() => setPicked(new Set())}>Снять выбор</Button>
        </> : <span className="text-text-muted">Отметьте кейсы, чтобы переложить их в другую папку.</span>}
      </div>
      {err && <p className="text-xs text-red-500">{err}</p>}
      <ul className="max-h-[50vh] overflow-y-auto rounded-lg border border-border-main py-1 scrollbar-thin"><Row node={tree} depth={0} c={ctl} /></ul>
    </section>
  );
}
