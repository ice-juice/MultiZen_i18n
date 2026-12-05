import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { LoaderCircle } from "lucide-react";

export function IconButton({ label, children, onClick, disabled = false, disabledReason, busy = false }: {
  label: string; children: ReactNode; onClick(): void; disabled?: boolean; disabledReason?: string; busy?: boolean;
}) {
  const id = useId(), anchor = useRef<HTMLSpanElement>(null), bubble = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false), [position, setPosition] = useState({ top: 0, left: 0 });
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      if (!anchor.current || !bubble.current) return;
      const rect = anchor.current.getBoundingClientRect(), tip = bubble.current.getBoundingClientRect();
      setPosition({ left: Math.max(10, Math.min(rect.left, window.innerWidth - tip.width - 10)), top: rect.bottom + tip.height + 12 < window.innerHeight ? rect.bottom + 7 : Math.max(10, rect.top - tip.height - 7) });
    };
    place(); window.addEventListener("scroll", place, true); window.addEventListener("resize", place);
    return () => { window.removeEventListener("scroll", place, true); window.removeEventListener("resize", place); };
  }, [open]);
  return <span ref={anchor} className="inline-flex" tabIndex={disabled || busy ? 0 : undefined}
    onClick={event => event.stopPropagation()}
    aria-label={disabled || busy ? label : undefined} aria-describedby={open ? id : undefined}
    onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)} onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
    onKeyDown={event => { if (event.key === "Escape" && open) { event.preventDefault(); event.stopPropagation(); setOpen(false); } }}>
    <button type="button" aria-label={label} aria-describedby={open ? id : undefined} aria-busy={busy || undefined} disabled={disabled || busy}
      className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/[0.03] text-slate-300 hover:bg-white/[0.08] hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-400 disabled:opacity-40 disabled:cursor-not-allowed"
      onClick={event => { event.stopPropagation(); onClick(); }}>
      {busy ? <LoaderCircle size={16} className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : children}
    </button>
    {open && createPortal(<div ref={bubble} id={id} role="tooltip" data-help-popover className="mz-help-popover" style={{ ...position, zIndex: 190 }}>{(disabled || busy) && disabledReason ? `${label} · ${disabledReason}` : label}</div>, document.body)}
  </span>;
}
