import { Children, Fragment, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type JSX, type KeyboardEvent, type ReactNode } from "react";
import { Check, ChevronDown, Layers2, Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import "./Select.css";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
  lang?: string;
  icon?: ReactNode;
  color?: string;
  count?: number;
  description?: string;
}

interface BaseProps {
  id?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
  disabled?: boolean;
  className?: string;
  style?: CSSProperties;
  icon?: ReactNode;
  searchLabel?: string;
  searchable?: boolean;
  placeholder?: string;
}

interface SingleProps extends BaseProps {
  value: string | number;
  onValueChange(value: string): void;
  options?: readonly SelectOption[];
  /** Native option descriptors are converted to custom rows, never rendered as native selects. */
  children?: ReactNode;
}

function optionText(node: ReactNode): string {
  return Children.toArray(node).map(child => isValidElement<{ children?: ReactNode }>(child)
    ? optionText(child.props.children) : String(child)).join("");
}

function readOptions(children: ReactNode): SelectOption[] {
  return Children.toArray(children).flatMap(child => {
    if (!isValidElement<{ children?: ReactNode; value?: string; disabled?: boolean; lang?: string; "data-description"?: string }>(child)) return [];
    if (child.type === Fragment) return readOptions(child.props.children);
    if (child.type !== "option") return [];
    const label = optionText(child.props.children);
    return [{ value: String(child.props.value ?? label), label, disabled: child.props.disabled, lang: child.props.lang, description: child.props["data-description"] }];
  });
}

/** Single choice: one checkmark, commit and close. */
export function Select({ options, children, value, onValueChange, ...props }: SingleProps): JSX.Element {
  return <SelectionMenu {...props} options={options ?? readOptions(children)} values={[String(value)]} onChange={values => {
    if (values[0] !== undefined) onValueChange(values[0]);
  }} />;
}

/** Multiple choice: checkboxes remain open; the all row clears this filter. */
export function MultiSelect(props: BaseProps & {
  options: readonly SelectOption[];
  values: string[];
  onChange(values: string[]): void;
  allLabel: string;
}): JSX.Element {
  return <SelectionMenu {...props} multiple />;
}

function SelectionMenu({ options, values, onChange, multiple = false, allLabel, icon, searchLabel, searchable: forceSearch, placeholder,
  className, style, disabled, id: suppliedId, ...aria }: BaseProps & {
  options: readonly SelectOption[];
  values: string[];
  onChange(values: string[]): void;
  multiple?: boolean;
  allLabel?: string;
}): JSX.Element {
  const { t } = useTranslation("common");
  const generatedId = useId();
  const id = suppliedId ?? generatedId;
  const menuId = `${id}-menu`;
  const root = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const initialFocus = useRef<"selected" | "first" | "last">("selected");
  const typeahead = useRef({ text: "", time: 0 });
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState<CSSProperties>({ visibility: "hidden" });
  const searchable = !!forceSearch || !!searchLabel || options.length > 8;
  const searchText = searchLabel ?? t("select.search");
  const selected = options.find(option => option.value === values[0]);
  const summary = multiple ? (values.length === 0 ? allLabel : values.length === 1 ? selected?.label : aria["aria-label"]) : selected?.label;
  const visible = options.filter(option => `${option.label} ${option.description ?? ""}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const label = aria["aria-label"];

  function close(restoreFocus = false): void {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  }
  function show(focus: "selected" | "first" | "last" = "selected"): void {
    if (disabled || trigger.current?.matches(":disabled")) return;
    initialFocus.current = focus;
    setQuery("");
    setOpen(true);
  }
  function rows(): HTMLButtonElement[] {
    return Array.from(panel.current?.querySelectorAll<HTMLButtonElement>("button[data-option]:not(:disabled)") ?? []);
  }
  function focusRow(row: HTMLButtonElement | undefined): void {
    row?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: "nearest" });
  }

  useLayoutEffect(() => {
    if (!open || !panel.current) return;
    const popup = panel.current;
    // Top layer escapes sheet overflow and transformed ancestors while keeping
    // DOM ancestry, labels and focus inside the owning dialog.
    popup.showPopover?.();
    function place(): void {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(Math.max(rect.width, 264), window.innerWidth - 16);
      const below = window.innerHeight - rect.bottom - 16;
      const above = rect.top - 16;
      const up = below < Math.min(popup.scrollHeight || 300, 300) && above > below;
      setPosition({ left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)), width,
        top: up ? undefined : rect.bottom + 6, bottom: up ? window.innerHeight - rect.top + 6 : undefined,
        maxHeight: Math.max(72, Math.min(380, up ? above : below)), visibility: "visible" });
    }
    place();
    window.addEventListener("resize", place);
    const onScroll = (event: Event): void => { if (!popup.contains(event.target as Node)) place(); };
    window.addEventListener("scroll", onScroll, true);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    if (trigger.current) observer?.observe(trigger.current);
    return () => {
      popup.hidePopover?.();
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    window.dispatchEvent(new CustomEvent("mz-select-open", { detail: id }));
    const all = rows();
    const search = panel.current?.querySelector<HTMLInputElement>("input");
    if (search && initialFocus.current === "selected") search.focus();
    else focusRow(initialFocus.current === "last" ? all.at(-1) : initialFocus.current === "first" ? all[0]
      : all.find(row => row.getAttribute("aria-selected") === "true" || row.getAttribute("aria-checked") === "true") ?? all[0]);
    const outside = (event: PointerEvent): void => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    const another = (event: Event): void => { if ((event as CustomEvent).detail !== id) close(); };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("mz-select-open", another);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("mz-select-open", another);
    };
  }, [open, id]);
  useEffect(() => { if (disabled) close(); }, [disabled]);

  function onKeyDown(event: KeyboardEvent): void {
    if (!open) {
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault(); show(event.key === "ArrowUp" || event.key === "End" ? "last" : event.key === "Home" ? "first" : "selected");
      }
      return;
    }
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); return; }
    if (event.key === "Tab") {
      // Move from the trigger's position in document order, not from a popup row.
      trigger.current?.focus(); close(); return;
    }
    const input = event.target instanceof HTMLInputElement;
    const all = rows();
    if (input && event.key === "Enter" && !multiple && !event.nativeEvent.isComposing) {
      event.preventDefault(); all[0]?.click(); return;
    }
    const index = all.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      focusRow(index < 0 ? event.key === "ArrowDown" ? all[0] : all.at(-1)
        : all[(index + (event.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]);
    } else if (!input && (event.key === "Home" || event.key === "End")) {
      event.preventDefault(); focusRow(event.key === "Home" ? all[0] : all.at(-1));
    } else if (!input && event.key.length === 1 && event.key !== " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const now = Date.now();
      typeahead.current = { text: (now - typeahead.current.time < 600 ? typeahead.current.text : "") + event.key.toLocaleLowerCase(), time: now };
      focusRow(all.find(row => row.textContent?.trim().toLocaleLowerCase().startsWith(typeahead.current.text)));
    }
  }

  return <span ref={root} className={cn("mz-select", className)} style={style} onKeyDown={onKeyDown} onBlur={event => {
    if (event.relatedTarget && !root.current?.contains(event.relatedTarget as Node)) close();
  }}>
    <button ref={trigger} id={id} type="button" role={multiple ? undefined : "combobox"} {...aria}
      aria-haspopup={multiple ? undefined : "listbox"} aria-expanded={open} aria-controls={open ? menuId : undefined}
      disabled={disabled} value={multiple ? undefined : values[0]} data-value={multiple ? undefined : values[0]} data-active={multiple && values.length > 0}
      className="mz-select-trigger" title={summary || placeholder} onClick={() => open ? close(true) : show()}>
      {(icon || (!multiple && selected?.icon)) && <span className="mz-select-symbol" aria-hidden="true">{icon ?? selected?.icon}</span>}
      <span className="mz-select-value">{summary || placeholder || t("select.placeholder")}</span>
      {multiple && values.length > 1 && <span className="mz-select-badge" aria-hidden="true">{values.length}</span>}
      <ChevronDown size={14} className="mz-select-chevron" aria-hidden="true" />
    </button>
    {open && <div ref={panel} id={multiple ? menuId : undefined} popover="manual" role={multiple ? "group" : undefined} aria-label={label}
      data-select-popup="" className="mz-select-panel" style={position}
      onClick={event => { event.preventDefault(); event.stopPropagation(); }}>
      {searchable && <div className="mz-select-search"><Search size={14} aria-hidden="true" />
        <input type="search" aria-label={searchText} placeholder={searchText} value={query} autoComplete="off"
          onChange={event => setQuery(event.target.value)} />
      </div>}
      {multiple && <><button type="button" data-option="" className="mz-select-option mz-select-all" aria-pressed={values.length === 0}
        onClick={() => onChange([])}><Layers2 size={16} className="mz-select-symbol" aria-hidden="true" />
        <span className="mz-select-label">{allLabel}</span><span className="mz-select-indicator" aria-hidden="true">{values.length === 0 && <Check size={16} />}</span>
      </button><div className="mz-select-divider" /></>}
      <div id={multiple ? undefined : menuId} className="mz-select-options" role={multiple ? undefined : "listbox"} aria-label={label} aria-labelledby={label ? undefined : aria["aria-labelledby"] ?? id}>
        {visible.map(option => {
          const checked = values.includes(option.value);
          return <button key={option.value} type="button" data-option="" data-value={option.value} lang={option.lang}
            role={multiple ? "checkbox" : "option"} aria-label={option.label} aria-selected={multiple ? undefined : checked}
            aria-checked={multiple ? checked : undefined} aria-disabled={option.disabled || undefined} disabled={option.disabled} tabIndex={-1}
            className="mz-select-option" onClick={() => {
              if (option.disabled || disabled || trigger.current?.matches(":disabled")) return;
              onChange(multiple ? checked ? values.filter(value => value !== option.value) : [...values, option.value] : [option.value]);
              if (!multiple) close(true);
            }}>
            {(option.color || option.icon) && <span className="mz-select-symbol" aria-hidden="true">{option.color
              ? <span className="mz-select-dot" style={{ background: option.color }} /> : option.icon}</span>}
            <span className="mz-select-label">{option.label}{option.description && <small className="mz-select-description">{option.description}</small>}</span>
            {option.count !== undefined && <span className="mz-select-count" aria-hidden="true">{option.count}</span>}
            <span className={cn("mz-select-indicator", multiple && "mz-select-checkbox")} aria-hidden="true">{checked && <Check size={multiple ? 12 : 16} strokeWidth={2.5} />}</span>
          </button>;
        })}
        {!visible.length && <p className="mz-select-empty" role="status">{t("select.empty")}</p>}
      </div>
    </div>}
  </span>;
}
