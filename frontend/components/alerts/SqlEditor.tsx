"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { AlertTriangle, CircleCheck, XCircle } from "lucide-react";
import { applySuggestion, suggest, validateSql, type SqlSuggestion } from "@/lib/sqlAssist";

/** Координаты курсора внутри textarea: зеркальный div с теми же шрифтом, отступами и переносами. */
function caretXY(el: HTMLTextAreaElement, pos: number): { x: number; y: number; h: number } {
  const cs = window.getComputedStyle(el);
  const div = document.createElement("div");
  for (const p of ["fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "paddingTop", "paddingRight",
    "paddingBottom", "paddingLeft", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
    "boxSizing", "tabSize"] as const) {
    div.style[p] = cs[p];
  }
  Object.assign(div.style, { position: "absolute", visibility: "hidden", whiteSpace: "pre-wrap", overflowWrap: "break-word",
    width: `${el.clientWidth + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth)}px`, top: "0", left: "0" });
  div.textContent = el.value.slice(0, pos);
  const mark = document.createElement("span");
  mark.textContent = "​";
  div.appendChild(mark);
  document.body.appendChild(div);
  const r = { x: mark.offsetLeft - el.scrollLeft, y: mark.offsetTop - el.scrollTop, h: mark.offsetHeight || parseFloat(cs.lineHeight) || 16 };
  document.body.removeChild(div);
  return r;
}

const KIND_LABEL: Record<SqlSuggestion["kind"], string> = { keyword: "команда", function: "функция", snippet: "поле" };

/**
 * Поле SQL с подсказками: набираешь «Sele» — под курсором список с SELECT. ↑/↓ — выбор, Enter или Tab — подставить,
 * Esc — закрыть, Ctrl+Space — показать снова. Под полем — проверка запроса (ошибки и предупреждения).
 */
export default function SqlEditor({ value, onChange, rows = 8, placeholder, ariaLabel = "SQL-скрипт" }: {
  value: string;
  onChange: (v: string) => void;
  rows?: number;
  placeholder?: string;
  ariaLabel?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [list, setList] = useState<{ items: SqlSuggestion[]; start: number; pos: number; x: number; y: number } | null>(null);
  const [active, setActive] = useState(0);
  const pendingCaret = useRef<number | null>(null);

  // Курсор после подстановки ставим, когда React уже записал новый текст.
  useLayoutEffect(() => {
    if (pendingCaret.current == null || !ref.current) return;
    ref.current.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  }, [value]);

  const refresh = (text: string, pos: number) => {
    const el = ref.current;
    const { items, start } = suggest(text, pos);
    if (!el || !items.length) { setList(null); return; }
    const c = caretXY(el, start);
    setList({ items, start, pos, x: Math.max(0, Math.min(c.x, el.clientWidth - 220)), y: c.y + c.h + 2 });
    setActive(0);
  };

  const accept = (s: SqlSuggestion) => {
    if (!list) return;
    const r = applySuggestion(value, list.pos, list.start, s);
    pendingCaret.current = r.caret;
    onChange(r.text);
    setList(null);
    ref.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === " " && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      const el = e.currentTarget;
      refresh(el.value, el.selectionStart);
      return;
    }
    if (!list) return;
    if (e.key === "ArrowDown") { e.preventDefault(); setActive(i => (i + 1) % list.items.length); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive(i => (i - 1 + list.items.length) % list.items.length); }
    else if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); accept(list.items[active]); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setList(null); }
  };

  const issues = validateSql(value);
  const errors = issues.filter(i => i.level === "error");

  return (
    <div>
      <div className="relative">
        <textarea
          ref={ref}
          value={value}
          rows={rows}
          spellCheck={false}
          aria-label={ariaLabel}
          aria-autocomplete="list"
          aria-expanded={!!list}
          aria-controls="sql-suggest"
          aria-invalid={errors.length > 0}
          placeholder={placeholder}
          onChange={e => { onChange(e.target.value); refresh(e.target.value, e.target.selectionStart); }}
          onKeyDown={onKeyDown}
          onBlur={() => window.setTimeout(() => setList(null), 120)}
          onScroll={() => setList(null)}
          className={`w-full resize-y rounded-lg border px-3 py-2 font-mono text-xs leading-relaxed bg-[var(--color-input-bg)] text-text-main
            placeholder:text-text-muted/60 focus:outline-none focus:ring-2 transition-shadow
            ${errors.length ? "border-red-300 focus:ring-red-200 dark:border-red-800" : "border-border-main focus:ring-primary/30"}`}
        />
        {list && (
          <ul id="sql-suggest" role="listbox" aria-label="Подсказки SQL"
            className="absolute z-20 w-56 overflow-hidden rounded-lg border border-border-main bg-[var(--color-modal-bg)] py-1 shadow-lg"
            style={{ left: list.x, top: list.y }}>
            {list.items.map((s, i) => (
              <li key={s.label} role="option" aria-selected={i === active}
                onMouseDown={e => { e.preventDefault(); accept(s); }}
                onMouseEnter={() => setActive(i)}
                className={`flex cursor-pointer items-center gap-2 px-2.5 py-1 font-mono text-xs
                  ${i === active ? "bg-[var(--color-active-bg)] text-primary" : "text-text-main"}`}>
                <span className="min-w-0 flex-1 truncate">{s.label}</span>
                <span className="flex-none font-sans text-[10px] text-text-muted">{KIND_LABEL[s.kind]}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="mt-1.5 space-y-0.5 text-[11px]" aria-live="polite">
        {issues.length === 0 && (
          <p className="flex items-center gap-1 text-green-600 dark:text-green-400"><CircleCheck className="h-3.5 w-3.5" /> Синтаксис без явных ошибок</p>
        )}
        {issues.map(i => (
          <p key={i.text} className={`flex items-start gap-1 ${i.level === "error" ? "text-red-600 dark:text-red-400" : "text-amber-600 dark:text-amber-400"}`}>
            {i.level === "error" ? <XCircle className="mt-px h-3.5 w-3.5 flex-none" /> : <AlertTriangle className="mt-px h-3.5 w-3.5 flex-none" />}
            {i.text}
          </p>
        ))}
        <p className="text-text-muted">Подсказки — по мере ввода (Ctrl+Space — показать), ↑/↓ и Enter — выбрать.</p>
      </div>
    </div>
  );
}
