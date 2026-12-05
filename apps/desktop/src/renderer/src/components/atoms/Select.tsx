import { Children, Fragment, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import "./Select.css";

interface Option { value: string; label: ReactNode; text: string; disabled: boolean; description?: string }
function plain(node: ReactNode): string {
  return Children.toArray(node).map(child => isValidElement<{ children?: ReactNode }>(child) ? plain(child.props.children) : String(child)).join("");
}
function optionsOf(children: ReactNode): Option[] {
  return Children.toArray(children).flatMap(child => {
    if (!isValidElement<{ value?: string; children?: ReactNode; disabled?: boolean; "data-description"?: string }>(child)) return [];
    if (child.type === Fragment) return optionsOf(child.props.children);
    const text = plain(child.props.children);
    return [{ value: String(child.props.value ?? text), label: child.props.children, text, disabled: !!child.props.disabled, description: child.props["data-description"] }];
  });
}

/** A single-selection listbox. Focus stays on its trigger or search field;
 * the floating list never alters form order or scrolls its containing dialog. */
export function Select({ value, onValueChange, children, disabled, className = "", searchable = false, ...aria }: {
  value: string | number; onValueChange(value: string): void; children: ReactNode; disabled?: boolean;
  className?: string; searchable?: boolean; "aria-label": string; "aria-describedby"?: string; "aria-invalid"?: boolean;
}) {
  const { t } = useTranslation("common");
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null), search = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false), [query, setQuery] = useState(""), [active, setActive] = useState("");
  const [position, setPosition] = useState({ top: 0, left: 0, width: 0, maxHeight: 280 });
  const options = optionsOf(children), selected = options.find(option => option.value === String(value));
  const visible = options.filter(option => `${option.text} ${option.description ?? ""}`.toLowerCase().includes(query.toLowerCase()));
  const enabled = visible.filter(option => !option.disabled);
  const disabledNow = () => disabled || trigger.current?.matches(":disabled");
  const close = (restore = false) => { setOpen(false); if (restore) trigger.current?.focus(); };
  const choose = (option: Option) => {
    if (option.disabled || disabledNow()) return;
    onValueChange(option.value); close(true);
  };
  const show = () => {
    if (disabledNow()) return;
    setQuery(""); setActive(selected && !selected.disabled ? selected.value : options.find(o => !o.disabled)?.value ?? ""); setOpen(true);
  };
  useEffect(() => { if (disabled) close(); }, [disabled]);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      if (!trigger.current) return;
      const rect = trigger.current.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom - 12, above = rect.top - 12;
      const height = Math.min(320, Math.max(120, below >= 180 || below >= above ? below : above));
      const width = Math.min(Math.max(rect.width, 220), window.innerWidth - 24);
      setPosition({ top: below >= 180 || below >= above ? rect.bottom + 6 : Math.max(12, rect.top - height - 6), left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)), width, maxHeight: height });
    };
    place();
    if (searchable) search.current?.focus();
    const outside = (event: PointerEvent) => {
      if (!panel.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) close();
    };
    const focus = (event: FocusEvent) => {
      if (!panel.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", outside); document.addEventListener("focusin", focus);
    window.addEventListener("resize", place); window.addEventListener("scroll", place, true);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("focusin", focus); window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [open, searchable]);
  useEffect(() => { if (open) panel.current?.querySelector(`[data-active="true"]`)?.scrollIntoView?.({ block: "nearest" }); }, [active, open]);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && open) { event.preventDefault(); event.stopPropagation(); close(true); return; }
    if (event.key === "Tab" && open) { close(); trigger.current?.focus(); return; }
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      if (!open) { show(); return; }
      const index = enabled.findIndex(option => option.value === active);
      const next = event.key === "Home" ? 0 : event.key === "End" ? enabled.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + enabled.length) % enabled.length;
      setActive(enabled[next]?.value ?? ""); return;
    }
    if (event.key === "Enter" || (event.key === " " && event.target === trigger.current)) {
      event.preventDefault(); if (!open) show(); else { const option = enabled.find(o => o.value === active); if (option) choose(option); } return;
    }
    if (!searchable && event.key.length === 1 && !event.ctrlKey && !event.metaKey) {
      const option = enabled.find(o => o.text.toLowerCase().startsWith(event.key.toLowerCase()));
      if (option) { event.preventDefault(); if (!open) show(); setActive(option.value); }
    }
  };
  const activeIndex = visible.findIndex(option => option.value === active);
  return <>
    <button ref={trigger} type="button" role="combobox" {...aria} disabled={disabled} data-value={String(value)}
      aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined}
      aria-activedescendant={open && activeIndex >= 0 ? `${id}-${activeIndex}` : undefined}
      className={`mz-select ${className}`} data-placeholder={!String(value)}
      onKeyDown={onKeyDown} onClick={() => open ? close() : show()}>
      <span className="mz-select-value">{selected?.label ?? t("selectPlaceholder")}</span><ChevronDown size={15} aria-hidden="true" />
    </button>
    {open && createPortal(<div ref={panel} data-select-popover className="mz-select-panel" style={position} onKeyDown={onKeyDown} onClick={event => event.stopPropagation()}>
      {searchable && <div className="mz-select-search"><Search size={14} aria-hidden="true" /><input ref={search} type="search" aria-label={t("selectSearch")} placeholder={t("selectSearch")}
        aria-controls={id} aria-activedescendant={activeIndex >= 0 ? `${id}-${activeIndex}` : undefined} value={query} onChange={event => { setQuery(event.target.value); const first = options.find(o => !o.disabled && `${o.text} ${o.description ?? ""}`.toLowerCase().includes(event.target.value.toLowerCase())); setActive(first?.value ?? ""); }} /></div>}
      <div id={id} role="listbox" aria-label={aria["aria-label"]} className="mz-select-options">
        {visible.map((option, index) => <div key={option.value} id={`${id}-${index}`} role="option" data-value={option.value} aria-selected={option.value === String(value)} aria-disabled={option.disabled}
          data-active={option.value === active} className="mz-select-option" onPointerMove={() => { if (!option.disabled) setActive(option.value); }}
          onMouseDown={event => event.preventDefault()} onClick={() => choose(option)}>
          <span className="mz-select-option-copy"><span>{option.label}</span>{option.description && <small>{option.description}</small>}</span>
          {option.value === String(value) && <Check size={15} aria-hidden="true" />}
        </div>)}
        {!visible.length && <p className="mz-select-empty" role="status">{t("selectEmpty")}</p>}
      </div>
    </div>, document.body)}
  </>;
}
