/**
 * Генерация по задачам Jira tool: задача → требования из «Данных» → тесты в модели → прогон.
 *
 * Здесь чистая логика: источник генерации по задаче, путь в тестовой модели по дереву «Данных» и раскладка кейсов
 * для предпросмотра. Модель SBER911 устроена как дерево «Данных»: Блок → Раздел → Фича, внутри — папка типа сценария.
 */

import type { Parent, StagedCase, StagedFolder, Staging } from "./zephyrStaging";

/** Требование задачи: документ «Данных» и его папки от корня. */
export interface TaskDoc { id: string; name: string; feature: string; text: string; dataPath: string[]; version?: number; versions?: { n: number; text: string }[]; releases?: { id: string; requirement?: string }[] }

/** Задача, выбранная перед генерацией. */
export interface TaskPick {
  key: string;
  summary: string;
  type: string;
  project: string;
  description: string;
  microservices?: string[];
  docs: TaskDoc[];
  /** Папки «Данных» первого требования — по ним строится папка в модели. */
  dataPath: string[];
}

/** Выбранная задача в форме: предзаполнено из задачи и требований, можно поправить. */
export interface TaskDraft extends TaskPick { feature: string; text: string; versionHint?: string; docVersions?: Record<string, number>; contentVersions?: Record<string, string> }

/** Задача в очереди генерации. */
export interface TaskJob {
  key: string;
  summary: string;
  project: string;
  feature: string;
  requirement: string;
  reqNames: string[];
  dataPath: string[];
  status: "wait" | "run" | "done" | "error";
  sessionId?: string;
  caseCount?: number;
  error?: string;
}

/** Выгрузка одной задачи: файлы её кейсов. */
export interface TaskFile { job: TaskJob; xml: string; csv: string; md: string }

/** Папки «Данных» от корня до папки folderId; неизвестная или цикл — что удалось пройти. */
export function dataFolderPath(folders: { id: string; name: string; parent_id: string }[], folderId: string | undefined): string[] {
  const byId = new Map(folders.map(f => [f.id, f]));
  const out: string[] = [];
  const seen = new Set<string>();
  for (let cur = byId.get(folderId ?? ""); cur && !seen.has(cur.id); cur = byId.get(cur.parent_id)) {
    seen.add(cur.id);
    out.unshift(cur.name);
  }
  return out;
}

/** Название фичи для имён кейсов: из документа, иначе последняя папка «Данных», иначе тема задачи. */
export const featureOf = (t: Pick<TaskPick, "summary" | "docs" | "dataPath">): string =>
  (t.dataPath[t.dataPath.length - 1] ?? t.docs.find(d => d.feature.trim())?.feature ?? t.summary).trim();

/** Источник генерации: задача (что именно делаем) и её требования целиком. Пусто — генерировать не из чего. */
export function taskSource(t: Pick<TaskPick, "key" | "summary" | "description" | "docs">): string {
  const docs = t.docs.filter(d => d.text.trim());
  const description = t.description.trim();
  if (!docs.length && !description) return "";
  const parts = [`Задача ${t.key}: ${t.summary}`.trim()];
  if (description) parts.push(`Описание задачи:\n${description}`);
  for (const d of docs) parts.push(`=== Требование: ${d.name} ===\n${d.text.trim()}`);
  return parts.join("\n\n");
}

/** Папка типа сценария в модели; незнакомый тип — позитивные. */
const SCENARIO: Record<string, string> = {
  positive: "Позитивные сценарии", negative: "Негативные сценарии", boundary: "Граничные сценарии",
  integration: "E2E", e2e: "E2E", security: "Негативные сценарии",
};
export const scenarioFolder = (type: string | undefined) => SCENARIO[(type ?? "").trim().toLowerCase()] ?? SCENARIO.positive;

/** Путь в дереве Zephyr: лишние слэши и пробелы убираются, начинается с «/». */
export function cleanPath(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/").map(x => x.trim()).filter(Boolean);
  return parts.length ? `/${parts.join("/")}` : "";
}

export const modelFolder = (root: string, dataPath: string[]) => cleanPath([root, ...dataPath].join("/"));

/** Кейс предпросмотра: разобранный из XML, тип сценария — из генерации. */
export type ModelCase = Omit<StagedCase, "target" | "error"> & {
  /** Папка из XML (генерация без задачи) — кейс ложится в неё как есть. */
  folder: string;
  caseType?: string;
  /** Пользовательский сценарий из тестовой модели по этапам — папка между фичей и типом сценария. */
  scenario?: string;
  /** Путь внутри папки фичи — как в XML набора (папки, которые человек правил после генерации). */
  sub?: string;
  /** Ручное назначение при отправке. Пустой путь — корень проекта. */
  destination?: string;
  on: boolean;
};

/** Группа кейсов одной задачи (или одна группа без задачи). */
export interface ModelGroup {
  id: string;
  task?: { key: string; summary: string };
  reqNames: string[];
  /** Папка фичи в модели; у группы без задачи не используется. */
  folder: string;
  run: boolean;
  cases: ModelCase[];
  /** Пустые папки, созданные человеком: без «/» в начале — внутри папки фичи, с «/» — путь от корня. */
  extra?: string[];
}

/** Итоговая папка кейса. */
export const casePath = (g: ModelGroup, c: ModelCase) =>
  c.destination ?? (!g.task ? cleanPath(c.folder)
    : c.sub !== undefined ? cleanPath(`${g.folder}/${c.sub}`)
    : cleanPath(`${g.folder}/${c.scenario ? `${c.scenario}/` : ""}${scenarioFolder(c.caseType)}`));

/** Пустые папки группы — полными путями. */
export const extraPaths = (g: ModelGroup) =>
  (g.extra ?? []).map(e => cleanPath(e.startsWith("/") ? e : `${g.folder}/${e}`)).filter(Boolean);

/**
 * Раскладка кейсов задачи по папкам из XML набора: путь внутри папки фичи — в sub (папку фичи можно сменить
 * в предпросмотре), вне её — ручное назначение. Пустые папки XML (их создал человек) — в extra.
 */
export function xmlLayout(groupFolder: string, caseFolders: string[], xmlFolders: string[]) {
  const root = cleanPath(groupFolder);
  const rel = (path: string) => (root && inModelFolder(path, root) ? path.slice(root.length + 1) : null);
  const cases = caseFolders.map(f => {
    const path = cleanPath(f);
    if (!path) return {};
    const sub = rel(path);
    return sub !== null && sub !== "" ? { sub } : { destination: path };
  });
  const used = caseFolders.map(cleanPath);
  const extra = xmlFolders.map(cleanPath).filter(p => p && !used.some(u => inModelFolder(u, p)))
    .map(p => rel(p) || p);
  return { cases, extra };
}

/**
 * Путь с регистром существующих папок модели: «/Новая ТМ/рмс/Фича» при папке «/Новая ТМ/РМС» ляжет в неё,
 * а не создаст рядом вторую. Папка фичи (и любая другая) создаётся, только если такой ещё нет.
 */
const lowerIndex = new WeakMap<Set<string>, Map<string, string>>();
export function existingCase(path: string, existing: Set<string> | null | undefined): string {
  if (!existing || !path) return path;
  let index = lowerIndex.get(existing);
  if (!index) {
    index = new Map();
    for (const p of existing) if (!index.has(p.toLowerCase())) index.set(p.toLowerCase(), p);
    lowerIndex.set(existing, index);
  }
  let acc = "";
  for (const name of path.split("/").filter(Boolean)) {
    const next = `${acc}/${name}`;
    acc = existing.has(next) ? next : index.get(next.toLowerCase()) ?? next;
  }
  return acc;
}

export const inModelFolder = (path: string, folder: string) => path === folder || path.startsWith(folder + "/");

export function moveModelCases(groups: ModelGroup[], sent: Record<string, string>, destination: (path: string, id: string) => string,
  existing?: Set<string> | null) {
  return groups.map(group => ({ ...group, cases: group.cases.map(c => {
    if (sent[c.id]) return c;
    const from = existingCase(casePath(group, c), existing);
    const to = cleanPath(destination(from, c.id));
    return from === to ? c : { ...c, destination: to };
  }) }));
}

/** Задача и требования — в цель кейса: из кейса видно, откуда он. */
export function linkedObjective(g: ModelGroup, objective: string): string {
  if (!g.task) return objective;
  const lines = [`Задача: ${g.task.key}`, ...(g.reqNames.length ? [`Требования: ${g.reqNames.join("; ")}`] : [])];
  return [objective, ...lines].filter(Boolean).join("<br/>");
}

/** Что отправить: отмеченные и ещё не созданные кейсы — черновик Zephyr Tool, папки по путям. */
export function stagingOf(groups: ModelGroup[], sent: Record<string, string>, existing = new Set<string>()): Staging {
  const byPath = new Map<string, string>();
  const folders: StagedFolder[] = [];
  const ensure = (path: string): StagedCase["target"] => {
    let parent: Parent = { kind: "root" };
    let acc = "";
    for (const name of path.split("/").filter(Boolean)) {
      acc += `/${name}`;
      if (existing.has(acc)) { parent = { kind: "existing", path: acc }; continue; }
      let id = byPath.get(acc) ?? "";
      if (!id) { id = `m${folders.length}`; byPath.set(acc, id); folders.push({ id, name, parent }); }
      parent = { kind: "new", id };
    }
    return parent.kind === "root" ? { kind: "existing", path: "" } : parent;
  };
  const cases: StagedCase[] = [];
  for (const g of groups) for (const c of g.cases) {
    if (!c.on || sent[c.id]) continue;
    const { folder: _f, caseType: _t, on: _o, destination: _d, scenario: _s, ...rest } = c;
    cases.push({
      ...rest, objective: linkedObjective(g, c.objective), issueLinks: g.task ? [g.task.key] : c.issueLinks ?? [],
      target: ensure(existingCase(casePath(g, c), existing)),
    });
  }
  const keep: string[] = [];
  if (!Object.keys(sent).length) for (const g of groups) for (const p of extraPaths(g)) {
    const t = ensure(existingCase(p, existing));
    if (t.kind === "new") keep.push(t.id);
  }
  return { source: "Генерация по задачам", createdAt: new Date().toISOString(), folders, cases, keep };
}

/** Узел дерева предпросмотра. */
export interface ModelNode {
  name: string;
  path: string;
  isNew: boolean;
  count: number;
  canMove: boolean;
  /** Пустая папка, созданная человеком: создаётся в Zephyr и без кейсов. */
  keep?: boolean;
  children: ModelNode[];
  cases: { group: ModelGroup; c: ModelCase }[];
}

/** Дерево раскладки; existing — папки модели, null — сверить не удалось (тогда новых не помечаем). */
export function modelTree(groups: ModelGroup[], existing: Set<string> | null, sent: Record<string, string> = {}): ModelNode[] {
  const root: ModelNode = { name: "Корень тестовой модели", path: "", isNew: false, count: 0, canMove: false, children: [], cases: [] };
  const nodes = new Map([["", root]]);
  function ensure(path: string): ModelNode {
    const known = nodes.get(path);
    if (known) return known;
    const slash = path.lastIndexOf("/");
    const parent = ensure(path.slice(0, slash));
    const node: ModelNode = { name: path.slice(slash + 1), path, isNew: !!existing && !existing.has(path),
      count: 0, canMove: false, children: [], cases: [] };
    nodes.set(path, node); parent.children.push(node);
    return node;
  }
  for (const path of existing ?? []) ensure(path);
  if (!Object.keys(sent).length) for (const g of groups) for (const p of extraPaths(g)) {
    for (let cur = existingCase(p, existing); cur; cur = cur.slice(0, cur.lastIndexOf("/"))) ensure(cur).keep = true;
  }
  const lockedFolders = new Set<string>();
  for (const group of groups) for (const c of group.cases) {
    const path = existingCase(casePath(group, c), existing);
    ensure(path).cases.push({ group, c });
    for (let current = path; current; current = current.slice(0, current.lastIndexOf("/"))) {
      const node = nodes.get(current)!;
      if (sent[c.id]) lockedFolders.add(current);
      else node.canMove = node.isNew;
      if (c.on && !sent[c.id]) node.count += 1;
    }
    if (c.on && !sent[c.id]) root.count += 1;
  }
  for (const node of nodes.values()) {
    if (lockedFolders.has(node.path)) { node.canMove = false; node.isNew = false; }
    node.children.sort((a, b) => a.name.localeCompare(b.name, "ru", { numeric: true }));
  }
  return [root];
}

/** Новых папок в раскладке: папка только со снятыми кейсами создана не будет. */
export const newFolders = (nodes: ModelNode[]): number => nodes.reduce((n, x) => n + (x.isNew && (x.count > 0 || x.keep) ? 1 : 0) + newFolders(x.children), 0);
