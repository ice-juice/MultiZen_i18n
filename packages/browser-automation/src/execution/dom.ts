import type { ElementState } from "./types.js";

export interface DomReadOptions { collect?: boolean; scope?: string; query?: string; limit?: number; }
/** Runs in a browser realm. Keep all helpers inside this function. */
export function readDom(root: Document | Element, options: DomReadOptions = {}) {
  const doc = root.nodeType === 9 ? root as Document : root.ownerDocument!;
  const view = doc.defaultView!;
  const text = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
  const children = (el: Element): Element[] => [el, ...Array.from(el.querySelectorAll("*"))];
  const ancestors = (node: Element) => {
    const result: Element[] = [];
    let current: Element | null = node;
    while (current) { result.push(current); current = current.parentElement ?? (current.getRootNode() as ShadowRoot).host ?? null; }
    return result;
  };
  const byId = (el: Element, id: string) => {
    const tree = el.getRootNode() as Document | ShadowRoot;
    return tree.getElementById?.(id) ?? doc.getElementById(id);
  };
  const nameOf = (el: Element, seen = new Set<Element>()): string => {
    if (seen.has(el)) return "";
    seen.add(el);
    const labelled = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean)
      .map(id => byId(el, id)).filter((node): node is HTMLElement => !!node)
      .map(node => text(node.textContent)).join(" ");
    const labels = "labels" in el ? Array.from((el as HTMLInputElement).labels ?? []).map(label => text(label.textContent)).join(" ") : "";
    const content = el.tagName === "INPUT" ? (["button", "submit", "reset"].includes((el as HTMLInputElement).type) ? (el as HTMLInputElement).value : "") : text(el.textContent);
    return text(labelled || el.getAttribute("aria-label") || labels || el.getAttribute("alt") || content || el.getAttribute("title") || el.getAttribute("placeholder")).slice(0, 1000);
  };
  const roleOf = (el: Element): string => {
    const explicit = el.getAttribute("role")?.split(/\s+/)[0];
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === "input") {
      const type = (el as HTMLInputElement).type;
      if (["checkbox", "radio"].includes(type)) return type;
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (type === "search") return "searchbox";
      if (type === "number") return "spinbutton";
      return "textbox";
    }
    if (tag === "select") return (el as HTMLSelectElement).multiple ? "listbox" : "combobox";
    if (tag === "textarea" || (el as HTMLElement).isContentEditable) return "textbox";
    return ({ a: "link", button: "button", summary: "button", img: "img" } as Record<string, string>)[tag] ?? "generic";
  };
  const inspect = (el: Element): ElementState & { connected: boolean; covered: boolean } => {
    const chain = ancestors(el);
    const rect = el.getBoundingClientRect();
    const visible = el.isConnected && rect.width > 0 && rect.height > 0 && chain.every(a => {
      const s = view.getComputedStyle(a);
      return s.display !== "none" && s.visibility !== "hidden" && s.visibility !== "collapse" && s.opacity !== "0" && a.getAttribute("aria-hidden") !== "true" && !a.hasAttribute("inert");
    });
    const input = el as HTMLInputElement;
    const type = el.tagName === "INPUT" ? input.type : "";
    const enabled = !el.matches(":disabled") && !chain.some(a => a.getAttribute("aria-disabled") === "true" || a.hasAttribute("inert"));
    const readonly = !!input.readOnly || el.getAttribute("aria-readonly") === "true";
    const editable = !readonly && (["TEXTAREA"].includes(el.tagName) || (el.tagName === "INPUT" && !["checkbox", "radio", "button", "submit", "reset", "file", "hidden", "image"].includes(type)) || (el as HTMLElement).isContentEditable);
    const pointX = Math.max(0, Math.min(view.innerWidth - 1, rect.left + rect.width / 2));
    const pointY = Math.max(0, Math.min(view.innerHeight - 1, rect.top + rect.height / 2));
    let hit = doc.elementFromPoint(pointX, pointY);
    while (hit?.shadowRoot) { const next = hit.shadowRoot.elementFromPoint(pointX, pointY); if (!next || next === hit) break; hit = next; }
    const centerInViewport = rect.left + rect.width / 2 >= 0 && rect.top + rect.height / 2 >= 0 && rect.left + rect.width / 2 < view.innerWidth && rect.top + rect.height / 2 < view.innerHeight;
    const covered = centerInViewport && !!hit && hit !== el && !el.contains(hit) && !(hit instanceof view.HTMLLabelElement && hit.control === el);
    const state: ElementState & { connected: boolean; covered: boolean } = { role: roleOf(el), name: nameOf(el), tag: el.tagName.toLowerCase(), type,
      visible, enabled, editable, readonly, connected: el.isConnected && el.ownerDocument === doc, covered };
    if ("value" in el && type !== "password" && type !== "file") state.value = String((el as HTMLInputElement).value).slice(0, 4000);
    if (type === "checkbox" || type === "radio") state.checked = input.checked;
    else if (el.hasAttribute("aria-checked")) state.checked = el.getAttribute("aria-checked") === "true";
    if (el.tagName === "SELECT") {
      state.selected = Array.from((el as HTMLSelectElement).selectedOptions).map(o => o.value);
      state.options = Array.from((el as HTMLSelectElement).options).slice(0, 1000).map(o => ({ value: o.value, label: o.label, disabled: o.disabled || !!o.closest("optgroup[disabled]") }));
    }
    return state;
  };
  if (!options.collect) return inspect(root as Element);
  const entries: Array<{ node: Element; state: ElementState; guardValue: string | null }> = [];
  const all: Element[] = [];
  const walk = (scope: Document | ShadowRoot | Element) => {
    for (const el of Array.from(scope.querySelectorAll("*"))) { all.push(el); if (el.shadowRoot) walk(el.shadowRoot); }
  };
  walk(root);
  const selector = "a[href],button,input:not([type=hidden]),textarea,select,summary,[contenteditable=true],[role],[tabindex]";
  const query = options.query?.toLocaleLowerCase();
  let matched = 0;
  const limit = options.limit ?? 5000;
  let scopes: Element[] | undefined;
  if (options.scope) scopes = all.filter(el => el.matches(options.scope!));
  for (const el of all) {
    if (!el.matches(selector)) continue;
    if (scopes && !scopes.some(scope => scope === el || scope.contains(el) || ancestors(el).includes(scope))) continue;
    const state = inspect(el);
    if (!state.visible) continue;
    if (query && !`${state.name} ${state.role} ${el.getAttribute("name") ?? ""}`.toLocaleLowerCase().includes(query)) continue;
    matched++;
    if (entries.length < limit) { const { connected: _, covered: __, ...metadata } = state; entries.push({ node: el, state: metadata,
      guardValue: "value" in el ? String((el as HTMLInputElement).value) : (el as HTMLElement).isContentEditable ? el.textContent : null }); }
  }
  return { entries, total: matched, overflow: matched > limit,
    text: (doc.body?.innerText ?? "").slice(0, 24000),
    unsupported: [...(all.some(el => el.tagName === "CANVAS") ? ["canvas_content"] : []), "closed_shadow_roots_not_inspectable"],
  };
}
