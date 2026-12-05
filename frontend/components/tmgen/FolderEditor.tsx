"use client";

import { useMemo, useState, type DragEvent } from "react";
import { ArrowDownToLine, Check, ChevronRight, Folder, FolderOpen, FolderPlus, GripVertical, Pencil, Trash2, X } from "lucide-react";
import { Button, Modal, Select } from "@/components/ui";
import { useTmGen } from "@/contexts/TmGenContext";
import type { TmFolderOp, TmSession } from "@/lib/tmApi";

const ROOT = "Новая ТМ";
const FIELD = "min-w-0 flex-1 rounded-md border border-border-main bg-[var(--color-input-bg)] px-1.5 py-0.5 text-xs text-text-main focus:outline-none focus:ring-2 focus:ring-primary/30";

interface Node { name: string; path: string; children: Node[]; cases: number[]; count: number }

const clean = (p: string | undefined) => (p ?? "").split("/").map(x => x.trim()).filter(Boolean).join("/");
const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const under = (p: string, folder: string) => p === folder || p.startsWith(folder + "/");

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
    for (let p = path; ; p = parentOf(p)) { nodes.get(p)!.count += 1; if (!p) break; }
  });
  (s.extra_folders ?? []).forEach(f => { if (clean(f)) ensure(clean(f)); });
  return root;
}

const allPaths = (n: Node): string[] => [n.path, ...n.children.flatMap(allPaths)];

/** Что тащат: отмеченные кейсы или папка со всем содержимым. */
type Drag = { kind: "cases"; ids: number[]; name: string; from: string[] } | { kind: "folder"; path: string; name: string };

/** Можно ли бросить сюда: кейсы — в любую папку, кроме корня и своей; папку — не в саму себя и не туда, где лежит. */
export function accepts(d: Drag, target: string): boolean {
  if (d.kind === "cases") return !!target && d.from.some(p => p !== target);
  return !under(target, d.path) && parentOf(d.path) !== target;
}

type Edit = { kind: "rename" | "create"; path: string; value: string } | { kind: "case"; index: number; value: string } | null;
type Confirm = { kind: "folder"; path: string; name: string; count: number } | { kind: "case"; index: number; name: string } | null;

interface Ctl {
  s: TmSession; feature: string; edit: Edit; setEdit: (e: Edit) => void; busy: boolean; save: () => void;
  picked: Set<number>; setPicked: (f: (cur: Set<number>) => Set<number>) => void; setConfirm: (c: Confirm) => void;
  drag: Drag | null; hover: string | null; setHover: (p: string | null) => void; start: (e: DragEvent, d: Drag) => void;
  finish: () => void; drop: (target: string) => void;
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
  const { s, edit, setEdit, busy, picked, setPicked, drag, hover } = c;
  const [open, setOpen] = useState(true);
  const renaming = edit?.kind === "rename" && edit.path === node.path;
  const creating = edit?.kind === "create" && edit.path === node.path;
  const isFeature = !!node.path && under(c.feature, node.path);
  const target = !!drag && hover === node.path;
  const allowed = !!drag && !busy && accepts(drag, node.path);
  const folderDrag: Drag = { kind: "folder", path: node.path, name: node.name };
  return (
    <li>
      <div data-drop-state={target ? (allowed ? "target" : "blocked") : undefined}
        className={`group flex min-h-8 items-center gap-1 border-y border-transparent pr-1 text-xs ${target && allowed ? "!border-primary bg-primary/15"
          : target ? "bg-red-500/10" : drag?.kind === "folder" && drag.path === node.path ? "bg-primary/10" : "hover:bg-bg-subtle"}`}
        style={{ paddingLeft: 8 + depth * 14 }}
        onDragOver={e => {
          if (!drag) return;
          e.preventDefault(); e.stopPropagation();
          e.dataTransfer.dropEffect = allowed ? "move" : "none";
          if (hover !== node.path) c.setHover(node.path);
        }}
        onDragLeave={e => { if (target && !(e.relatedTarget instanceof globalThis.Node && e.currentTarget.contains(e.relatedTarget))) c.setHover(null); }}
        onDrop={e => { e.preventDefault(); e.stopPropagation(); if (allowed) { setOpen(true); c.drop(node.path); } else c.finish(); }}>
        {node.path && !busy && !edit
          ? <span draggable onDragStart={e => c.start(e, folderDrag)} onDragEnd={c.finish} title={`Перетащить папку «${node.name}»`}
              className="cursor-grab rounded p-0.5 text-text-muted hover:bg-bg-subtle"><GripVertical className="h-3.5 w-3.5" /></span>
          : <span className="w-[18px]" />}
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex items-center gap-1.5 py-1">
          <ChevronRight className={`h-3 w-3 text-text-muted ${open ? "rotate-90" : ""}`} />
          {open ? <FolderOpen className="h-3.5 w-3.5 text-amber-500" /> : <Folder className="h-3.5 w-3.5 text-amber-500" />}
        </button>
        {renaming ? <Inline c={c} placeholder="Новое название папки" /> : <>
          <span className="min-w-0 flex-1 truncate text-text-main" title={node.path || ROOT}>
            {node.name}{node.path === c.feature && <span className="ml-1.5 rounded bg-primary/10 px-1 text-[10px] text-primary">фича</span>}
          </span>
          {target && <span className={`flex shrink-0 items-center gap-1 px-1 font-semibold ${allowed ? "text-primary" : "tone-danger-text"}`}>
            {allowed && <ArrowDownToLine className="h-3.5 w-3.5" />}{allowed ? "Сюда" : "Недоступно"}</span>}
          {!target && node.count > 0 && <span className="tabular-nums text-text-muted">{node.count}</span>}
          {!edit && !drag && <span className="flex items-center opacity-60 group-hover:opacity-100">
            <Button variant="icon" title={`Создать папку в «${node.name}»`} disabled={busy}
              onClick={() => setEdit({ kind: "create", path: node.path, value: "" })} icon={<FolderPlus className="h-3.5 w-3.5" />} />
            {node.path && <Button variant="icon" title={`Переименовать «${node.name}»`} disabled={busy}
              onClick={() => setEdit({ kind: "rename", path: node.path, value: node.name })} icon={<Pencil className="h-3.5 w-3.5" />} />}
            {node.path && !isFeature && <Button variant="icon" title={`Удалить папку «${node.name}»`} disabled={busy}
              onClick={() => c.setConfirm({ kind: "folder", path: node.path, name: node.name, count: node.count })} icon={<Trash2 className="h-3.5 w-3.5" />} />}
          </span>}
        </>}
      </div>
      {open && <ul>
        {creating && <li className="flex items-center gap-1 py-1 pr-1" style={{ paddingLeft: 44 + depth * 14 }}>
          <FolderPlus className="h-3.5 w-3.5 flex-shrink-0 text-text-muted" /><Inline c={c} placeholder="Название новой папки" /></li>}
        {node.children.map(ch => <Row key={ch.path} node={ch} depth={depth + 1} c={c} />)}
        {node.cases.map(i => {
          const name = s.cases[i].name;
          const sel = picked.has(i);
          const carrying = drag?.kind === "cases" && drag.ids.includes(i);
          const source: Drag = sel && picked.size > 1
            ? { kind: "cases", ids: [...picked], name: `Кейсы (${picked.size})`, from: [...new Set([...picked].map(k => clean(s.cases[k].folder)))] }
            : { kind: "cases", ids: [i], name, from: [node.path] };
          const renamingCase = edit?.kind === "case" && edit.index === i;
          return (
            <li key={i} className={`group flex min-h-7 items-center gap-1.5 pr-1 text-xs ${carrying ? "bg-primary/20" : sel ? "bg-primary/10" : "hover:bg-bg-subtle"}`}
              style={{ paddingLeft: 26 + depth * 14 }} onDragOver={() => { if (hover !== null) c.setHover(null); }}>
              {!busy && !edit
                ? <span draggable onDragStart={e => c.start(e, source)} onDragEnd={c.finish} title="Перетащить кейс"
                    className="cursor-grab rounded p-0.5 text-text-muted hover:bg-bg-subtle"><GripVertical className="h-3.5 w-3.5" /></span>
                : <span className="w-[18px]" />}
              <input type="checkbox" className="accent-primary" checked={sel} aria-label={`Выбрать для переноса ${name}`}
                onChange={() => setPicked(cur => { const n = new Set(cur); if (n.has(i)) n.delete(i); else n.add(i); return n; })} />
              {renamingCase ? <Inline c={c} placeholder="Новое название кейса" /> : <>
                <span draggable={!busy && !edit} onDragStart={e => c.start(e, source)} onDragEnd={c.finish}
                  className={`min-w-0 flex-1 truncate py-1 text-text-main ${!busy && !edit ? "cursor-grab" : ""}`} title={name}>{name}</span>
                {!edit && !drag && <span className="flex items-center opacity-0 group-hover:opacity-100 focus-within:opacity-100">
                  <Button variant="icon" title={`Переименовать кейс «${name}»`} disabled={busy}
                    onClick={() => setEdit({ kind: "case", index: i, value: name })} icon={<Pencil className="h-3.5 w-3.5" />} />
                  <Button variant="icon" title={`Удалить кейс «${name}»`} disabled={busy}
                    onClick={() => c.setConfirm({ kind: "case", index: i, name })} icon={<Trash2 className="h-3.5 w-3.5" />} />
                </span>}
              </>}
            </li>
          );
        })}
      </ul>}
    </li>
  );
}

/**
 * Размещение принятого набора — единственное место, где его правят: дальше «В Zephyr» только показывает раскладку.
 * Папки: создать, переименовать, перетащить, удалить (кейсы поднимаются на уровень выше). Кейсы: перетащить
 * (по одному или отмеченные), переименовать, удалить. Каждая правка сохраняется на сервере в сессии — переживает
 * переход между разделами и перезагрузку, по ней собираются и «Скачать XML», и «В Zephyr».
 */
export default function FolderEditor({ s }: { s: TmSession }) {
  const { editFolders } = useTmGen();
  const tree = useMemo(() => folderTree(s), [s]);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [to, setTo] = useState("");
  const [edit, setEdit] = useState<Edit>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState("");
  const [drag, setDrag] = useState<Drag | null>(null);
  const [hover, setHover] = useState<string | null>(null);

  const run = async (op: TmFolderOp, done?: string) => {
    setBusy(true); setErr("");
    try { await editFolders(s.id, op); setEdit(null); if (done) setNotice(done); return true; }
    catch (e) { setErr((e as Error).message); return false; }
    finally { setBusy(false); }
  };
  const save = () => {
    if (!edit || !edit.value.trim()) return;
    if (edit.kind === "case") void run({ op: "rename_case", cases: [edit.index], name: edit.value });
    else void run(edit.kind === "rename" ? { op: "rename", path: edit.path, name: edit.value } : { op: "create", parent: edit.path, name: edit.value });
  };
  const finish = () => { setDrag(null); setHover(null); };
  const moveCases = async (ids: number[], target: string) => {
    if (await run({ op: "move", to: target, cases: ids }, `Перемещено кейсов: ${ids.length} → ${target.split("/").pop()}`)) {
      setPicked(new Set()); setTo("");
    }
  };
  const drop = (target: string) => {
    const d = drag;
    finish();
    if (!d || !accepts(d, target)) return;
    if (d.kind === "cases") void moveCases(d.ids, target);
    else void run({ op: "move_folder", path: d.path, to: target }, `Папка «${d.name}» → ${target.split("/").pop() || ROOT}`);
  };
  const start = (e: DragEvent, d: Drag) => {
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("application/x-shark-tm-placement", d.kind);
    setHover(null); setDrag(d);
  };
  const remove = async () => {
    const c = confirm;
    setConfirm(null);
    if (!c) return;
    if (c.kind === "case") { if (await run({ op: "delete_case", cases: [c.index] }, `Кейс удалён: ${c.name}`)) setPicked(new Set()); }
    else void run({ op: "delete", path: c.path }, `Папка «${c.name}» удалена`);
  };

  const feature = (s.place ?? []).join("/");
  const ctl: Ctl = { s, feature, edit, setEdit, busy, save, picked, setPicked, setConfirm, drag, hover, setHover, start, finish, drop };
  const targets = allPaths(tree).filter(Boolean);
  return (
    <section className="space-y-2 rounded-xl border border-border-main bg-bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs font-semibold uppercase tracking-wide text-text-muted">Размещение папок и кейсов</p>
        <span className="text-xs text-text-muted">правится только здесь — правки сразу сохраняются и попадают в XML и в Zephyr</span>
      </div>
      <div className="flex min-h-8 flex-wrap items-center gap-2 text-xs">
        {picked.size > 0 ? <>
          <span className="font-semibold text-primary">Выбрано: {picked.size}</span>
          <Select sm searchable className="w-80" aria-label="Папка назначения" placeholder="Куда переместить" value={to} onChange={setTo}>
            {targets.map(p => <option key={p} value={p}>{p}</option>)}
          </Select>
          <Button variant="sm" disabled={busy || !to} onClick={() => void moveCases([...picked], to)}>Переместить</Button>
          <Button variant="ghost" onClick={() => setPicked(new Set())}>Снять выбор</Button>
        </> : <p role="status" className="text-text-muted">{drag ? `Перетаскиваю: ${drag.name}` : notice || "Перетащите кейс или папку за ручку на нужную папку. Отмеченные кейсы переносятся вместе."}</p>}
      </div>
      {err && <p className="text-xs text-red-500">{err}</p>}
      <ul className="max-h-[50vh] overflow-y-auto rounded-lg border border-border-main py-1 scrollbar-thin"><Row node={tree} depth={0} c={ctl} /></ul>
      {confirm && <Modal open title={confirm.kind === "case" ? "Удалить кейс" : "Удалить папку"} onClose={() => setConfirm(null)} size="max-w-md"
        footer={<div className="flex justify-end gap-2"><Button variant="ghost" onClick={() => setConfirm(null)}>Отмена</Button>
          <Button variant="danger" onClick={() => void remove()}>Удалить</Button></div>}>
        <p className="break-words text-sm text-text-main">
          {confirm.kind === "case"
            ? <>Кейс «{confirm.name}» будет удалён из набора: он не попадёт ни в XML, ни в Zephyr.</>
            : confirm.count > 0
              ? <>Папка «{confirm.name}» будет удалена. Её кейсы ({confirm.count}) и вложенные папки перейдут на уровень выше.</>
              : <>Пустая папка «{confirm.name}» будет удалена.</>}
        </p>
      </Modal>}
    </section>
  );
}
