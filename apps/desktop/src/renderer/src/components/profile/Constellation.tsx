import { Select } from "../atoms/Select";
import { useTranslation } from "react-i18next";
import { useMemo, useState, type JSX } from "react";
import { Grid3x3, List, Plus, Search, X } from "lucide-react";
import type { BrowserEngine } from "@multizen/types";
import type { ProfileSummary, ActivityEvent } from "../../types";
import { Kbd } from "../atoms";
import { ProfileTile, deriveTileState, type TileData, type TileState } from "./ProfileTile";
import { ProfileTable } from "./ProfileTable";
import { usePersistedState } from "../../lib/persisted";
import { cn } from "../../lib/cn";
import { compareProfileNumbers, emptyProfileFilters, matchesProfileFilters } from "./profileFilters";
import { ProfileFilterSelect, profileFilterControl } from "./ProfileFilterSelect";

type ViewMode = "grid" | "list";

const FILTERS: TileState[] = ["running", "ai", "error", "idle"];

const DOT_COLOR: Record<TileState, string> = {
  running: "#34d399",
  ai: "#c084fc",
  error: "#f87171",
  idle: "#94a3b8",
};

interface Props {
  profiles: ProfileSummary[];
  recentEvents: ActivityEvent[];
  /** Profiles in the terminating phase (winding down, not yet exited). */
  closingIds?: Set<string>;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onLaunch: (id: string) => void;
  onStop: (id: string) => void;
  onExport: (id: string) => void;
  onDelete: (id: string) => void;
}

export function Constellation({
  profiles,
  recentEvents,
  closingIds,
  onSelect,
  onCreate,
  onLaunch,
  onStop,
  onExport,
  onDelete,
}: Props): JSX.Element {
  const { t: tr } = useTranslation("profiles");
  const [filters, setFilters] = useState(emptyProfileFilters);
  const [viewMode, setViewMode] = usePersistedState<ViewMode>("profilesView", "grid");

  const tileData: TileData[] = useMemo(
    () =>
      [...profiles].sort(compareProfileNumbers).map((p) => ({
        ...p,
        ...deriveTileState(p, recentEvents),
      })),
    [profiles, recentEvents],
  );

  const counts = useMemo(() => {
    const c: Record<TileState, number> = { running: 0, ai: 0, error: 0, idle: 0 };
    for (const t of tileData) c[t.state] += 1;
    return c;
  }, [tileData]);

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const p of profiles) for (const t of p.tags) set.add(t);
    // Keep selected tags visible if an edit/deletion removes the last match.
    for (const tag of filters.tags) if (tag.startsWith("tag:")) set.add(tag.slice(4));
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [profiles, filters.tags]);

  const filtered = useMemo(() => {
    return tileData.filter(profile => matchesProfileFilters(profile, filters));
  }, [tileData, filters]);

  const hasFilters = !!(filters.name || filters.engine || filters.proxy || filters.statuses.length || filters.tags.length);
  const resetFilters = (): void => setFilters(emptyProfileFilters());

  const aiCount = counts.ai;

  return (
    <div className="flex-1 flex flex-col min-w-0 min-h-0">
      {/* Title row */}
      <div className="flex flex-wrap items-center gap-3.5 px-6 pt-4 pb-3">
        <div className="text-lg font-bold tracking-tight text-slate-100">{tr("profiles:list.title")}</div>
        <div className="mono text-[11px] text-slate-600">
          {tr("profiles:list.counts", { total: profiles.length, running: counts.running + counts.ai })}
          {aiCount > 0 && ` · ${tr("profiles:list.aiCount", { count: aiCount })}`}
        </div>
        <div className="flex-1" />
        <div
          className="flex gap-1 p-[3px] rounded-lg"
          style={{
            background: "rgba(255,255,255,0.03)",
            boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.06)",
          }}
        >
          <button
            type="button"
            onClick={() => setViewMode("grid")}
            className={cn(
              "w-7 h-6 rounded-md flex items-center justify-center transition-colors",
              viewMode === "grid"
                ? "text-slate-100"
                : "text-slate-500 hover:text-slate-300",
            )}
            style={{
              background: viewMode === "grid" ? "rgba(255,255,255,0.06)" : undefined,
            }}
            title={tr("profiles:list.grid")}
          >
            <Grid3x3 size={13} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            onClick={() => setViewMode("list")}
            className={cn(
              "w-7 h-6 rounded-md flex items-center justify-center transition-colors",
              viewMode === "list"
                ? "text-slate-100"
                : "text-slate-500 hover:text-slate-300",
            )}
            style={{
              background: viewMode === "list" ? "rgba(255,255,255,0.06)" : undefined,
            }}
            title={tr("profiles:list.table")}
          >
            <List size={13} strokeWidth={1.5} />
          </button>
        </div>
        <button
          type="button"
          onClick={onCreate}
          className="btn-brand rounded-[9px] text-[12px] px-3 py-[7px]"
        >
          <Plus size={12} strokeWidth={2} />
          {tr("profiles:action.new")}
          <Kbd variant="on-brand">⌘ N</Kbd>
        </button>
      </div>

      {/* Filter row */}
      <div role="search" aria-label={tr("filter.title")} className="flex items-center gap-2 px-6 pb-3.5 flex-wrap">
        <label className={cn(profileFilterControl, "flex flex-1 min-w-[180px] max-w-[280px] items-center gap-2 px-3 focus-within:ring-2 focus-within:ring-purple-400/70")}>
          <Search size={14} className="shrink-0 text-slate-500" />
          <input type="search" aria-label={tr("filter.name")} placeholder={tr("filter.name")} value={filters.name}
            onChange={event => setFilters(previous => ({ ...previous, name: event.target.value }))}
            className="w-full min-w-0 bg-transparent outline-none placeholder:text-slate-500" />
        </label>
        <Select aria-label={tr("filter.engine")} value={filters.engine}
          onValueChange={nextValue => setFilters(previous => ({ ...previous, engine: nextValue as BrowserEngine | "" }))}
          className={cn(profileFilterControl, "max-w-[180px] px-3", filters.engine && "border-purple-400/40 text-purple-200")}>
          <option value="">{tr("filter.allEngines")}</option>
          <option value="cloakbrowser">CloakBrowser</option><option value="camoufox">Camoufox</option>
        </Select>
        <ProfileFilterSelect label={tr("filter.status")} allLabel={tr("filter.allStatuses")} selected={filters.statuses}
          options={FILTERS.map(state => ({ value: state, label: tr(`filter.${state}`), count: counts[state], color: DOT_COLOR[state] }))}
          onChange={statuses => setFilters(previous => ({ ...previous, statuses: statuses as TileState[] }))} />
        <ProfileFilterSelect label={tr("filter.tags")} allLabel={tr("filter.allTags")} selected={filters.tags} searchLabel={tr("filter.searchTags")}
          options={[{ value: "untagged", label: tr("filter.untagged") }, ...allTags.map(tag => ({ value: `tag:${tag}`, label: tag }))]}
          onChange={tags => setFilters(previous => ({ ...previous, tags }))} />
        <input type="search" aria-label={tr("filter.proxy")} placeholder={tr("filter.proxy")} title={tr("filter.proxyHint")}
          value={filters.proxy} onChange={event => setFilters(previous => ({ ...previous, proxy: event.target.value }))}
          className={cn(profileFilterControl, "min-w-[150px] flex-1 max-w-[230px] px-3 placeholder:text-slate-500")} />
        {hasFilters && <button type="button" onClick={resetFilters} className="flex h-9 items-center gap-1 rounded-lg px-2 text-xs text-slate-400 hover:bg-white/5 hover:text-slate-100 focus-visible:ring-2 focus-visible:ring-purple-400">
          <X size={13} />{tr("filter.reset")}
        </button>}
        <span role="status" className="mono text-[11px] text-slate-500">{tr("filter.results", { count: filtered.length, total: profiles.length })}</span>
      </div>

      {/* Body — grid or list. `pt-3` keeps the running/AI glow from
          getting clipped against the top edge of the scroll container
          (box-shadow extends ~32px outside the tile). */}
      <div className="flex-1 overflow-auto px-6 pb-6 pt-3">
        {filtered.length === 0 ? (
          <div className="text-sm text-slate-500 py-12 text-center">
            <p>{tr("profiles:list.noMatch")}</p>
            {hasFilters && <button type="button" onClick={resetFilters} className="mt-3 rounded px-3 py-1 text-xs text-purple-300 hover:text-purple-200 focus-visible:ring-2 focus-visible:ring-purple-400">{tr("filter.reset")}</button>}
          </div>
        ) : viewMode === "list" ? (
          <ProfileTable
            profiles={filtered}
            closingIds={closingIds}
            onSelect={onSelect}
            onLaunch={onLaunch}
            onStop={onStop}
            onExport={onExport}
            onDelete={onDelete}
          />
        ) : (
          <div
            className="grid gap-3.5"
            style={{
              gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))",
            }}
          >
            {filtered.map((p) => (
              <ProfileTile
                key={p.id}
                profile={p}
                terminating={closingIds?.has(p.id) ?? false}
                onOpen={() => onSelect(p.id)}
                onLaunch={() => onLaunch(p.id)}
                onStop={() => onStop(p.id)}
                onExport={() => onExport(p.id)}
                onDelete={() => onDelete(p.id)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
