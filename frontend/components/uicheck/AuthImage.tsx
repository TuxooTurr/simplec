"use client";

import { useEffect, useState } from "react";
import { ImageOff, Loader2 } from "lucide-react";
import { fetchArtifact } from "@/lib/uiCheckApi";

/** Скриншот из API: <img> не умеет слать Bearer-токен, поэтому fetch(authHeaders) → blob → objectURL. */
export default function AuthImage({ path, alt, className = "", onOpen }: { path: string; alt: string; className?: string; onOpen?: (url: string) => void }) {
  const [url, setUrl] = useState("");
  const [err, setErr] = useState(false);
  useEffect(() => {
    let alive = true;
    let made = "";
    setUrl(""); setErr(false);
    fetchArtifact(path).then(b => {
      made = URL.createObjectURL(b);
      if (alive) setUrl(made); else URL.revokeObjectURL(made);
    }, () => alive && setErr(true));
    return () => { alive = false; if (made) URL.revokeObjectURL(made); };
  }, [path]);
  if (err) return <div className={`flex items-center justify-center gap-1 text-[11px] text-text-muted ${className}`}><ImageOff className="h-4 w-4" /> нет файла</div>;
  if (!url) return <div className={`flex items-center justify-center ${className}`}><Loader2 className="h-4 w-4 animate-spin text-text-muted" /></div>;
  // eslint-disable-next-line @next/next/no-img-element
  const img = <img src={url} alt={alt} className={`${className} object-contain`} />;
  return onOpen
    ? <button type="button" onClick={() => onOpen(url)} className="block rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40" title="Открыть крупно">{img}</button>
    : img;
}
