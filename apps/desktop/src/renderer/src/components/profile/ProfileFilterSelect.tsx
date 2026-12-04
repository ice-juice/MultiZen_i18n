import { useEffect, useId, useRef, useState, type JSX } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, Hash, Layers2, ListFilter, Search, Tags } from "lucide-react";
import { cn } from "../../lib/cn";
import "./ProfileFilterSelect.css";

export const profileFilterControl = "h-9 rounded-lg border border-white/10 bg-[#15171f] text-xs text-slate-300 outline-none focus-visible:ring-2 focus-visible:ring-purple-400/70 transition-colors duration-150 hover:border-white/20 motion-reduce:transition-none";

export interface FilterOption { value: string; label: string; count?: number; color?: string }

/** Each option is one full-width, focusable control, including its empty space.
 * A label around a small input can blur/close the popup before label activation.
 */
export function ProfileFilterSelect({ label, allLabel, options, selected, onChange, searchLabel }: {
  label: string; allLabel: string; options: FilterOption[]; selected: string[];
  onChange(values: string[]): void; searchLabel?: string;
}): JSX.Element {
  const { t } = useTranslation("profiles");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLInputElement | HTMLButtonElement>("input, button")?.focus();
    const outside = (event: PointerEvent): void => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const summary = selected.length === 0 ? allLabel : selected.length === 1
    ? options.find(option => option.value === selected[0])?.label ?? label
    : t("filter.selected", { label, count: selected.length });
  const triggerText = selected.length > 1 ? label : summary;
  const visible = options.filter(option => option.label.toLowerCase().includes(query.trim().toLowerCase()));
  return <div ref={root} className="mz-profile-filter relative min-w-0" onBlur={event => {
    // Pointer dismissal is handled separately. A null relatedTarget also occurs
    // when pressing panel padding or its scrollbar; neither should close it.
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) setOpen(false);
  }} onKeyDown={event => {
    if (event.key === "Escape" && open) { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus(); }
  }}>
    <button ref={trigger} type="button" aria-label={label} aria-expanded={open} aria-controls={open ? id : undefined}
      title={summary} onClick={() => { setQuery(""); setOpen(value => !value); }}
      data-active={selected.length > 0} className={cn(profileFilterControl, "mz-profile-filter-trigger")}>
      {searchLabel ? <Tags size={14} className="mz-profile-filter-icon" aria-hidden="true" /> : <ListFilter size={14} className="mz-profile-filter-icon" aria-hidden="true" />}
      <span className="min-w-0 flex-1 truncate">{triggerText}</span>
      {selected.length > 1 && <span aria-hidden="true" className="mz-profile-filter-badge">{selected.length}</span>}
      <ChevronDown size={13} className="mz-profile-filter-chevron" aria-hidden="true" />
    </button>
    {open && <div id={id} ref={panel} role="group" aria-label={label}
      className="mz-profile-filter-panel">
      {searchLabel && <label className="mz-profile-filter-search">
        <Search size={14} aria-hidden="true" /><input type="search" aria-label={searchLabel} placeholder={searchLabel} value={query} onChange={event => setQuery(event.target.value)} />
      </label>}
      <button type="button" onClick={() => onChange([])} aria-pressed={selected.length === 0}
        className="mz-profile-filter-option mz-profile-filter-all">
        <Layers2 size={15} className="mz-profile-filter-symbol" aria-hidden="true" />
        <span className="mz-profile-filter-label">{allLabel}</span>
        <span className="mz-profile-filter-all-check" aria-hidden="true">{selected.length === 0 && <Check size={15} strokeWidth={2.5} />}</span>
      </button>
      <div className="mz-profile-filter-divider" />
      <div className="mz-profile-filter-options">
        {visible.map(option => {
          const checked = selected.includes(option.value);
          return <button key={option.value} type="button" role="checkbox" aria-checked={checked} aria-label={option.label}
            className="mz-profile-filter-option" onClick={() => onChange(checked ? selected.filter(value => value !== option.value) : [...selected, option.value])}>
            {option.color
              ? <span className="mz-profile-filter-symbol" aria-hidden="true"><span className="mz-profile-filter-dot" style={{ background: option.color }} /></span>
              : <Hash size={15} className="mz-profile-filter-symbol" aria-hidden="true" />}
            <span className="mz-profile-filter-label">{option.label}</span>
            {option.count !== undefined && <span aria-hidden="true" className="mz-profile-filter-count mono">{option.count}</span>}
            <span aria-hidden="true" className="mz-profile-filter-check">{checked && <Check size={12} strokeWidth={3} />}</span>
          </button>;
        })}
        {visible.length === 0 && <p className="p-2 text-xs text-slate-500">{t("filter.noOptions")}</p>}
      </div>
    </div>}
  </div>;
}
