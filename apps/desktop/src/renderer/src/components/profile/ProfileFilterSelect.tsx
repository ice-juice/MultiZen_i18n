import type { JSX } from "react";
import { Hash, ListFilter, Tags } from "lucide-react";
import { MultiSelect, type SelectOption } from "../atoms/Select";

export const profileFilterControl = "h-9 rounded-lg border border-white/10 bg-[#15171f] text-xs text-slate-300 outline-none focus-visible:ring-2 focus-visible:ring-purple-400/70 transition-colors duration-150 hover:border-white/20 motion-reduce:transition-none";
export type FilterOption = SelectOption;

export function ProfileFilterSelect({ label, allLabel, options, selected, onChange, searchLabel }: {
  label: string; allLabel: string; options: FilterOption[]; selected: string[];
  onChange(values: string[]): void; searchLabel?: string;
}): JSX.Element {
  return <MultiSelect aria-label={label} allLabel={allLabel} values={selected} onChange={onChange}
    className="min-w-[128px] max-w-[200px]" searchLabel={searchLabel}
    icon={searchLabel ? <Tags size={14} /> : <ListFilter size={14} />}
    options={options.map(option => ({ ...option, icon: option.color ? undefined : <Hash size={15} /> }))} />;
}
