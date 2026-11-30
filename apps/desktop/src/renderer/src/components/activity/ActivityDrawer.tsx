import { useTranslation } from "react-i18next";
import { useMemo, type JSX } from "react";
import { Activity as ActivityIcon, ChevronUp, ChevronDown } from "lucide-react";
import type { ActivityEvent, ProfileSummary } from "../../types";
import { Pill, Kbd, Flag, ccFromTimezone } from "../atoms";
import { formatTime } from "../../lib/relativeTime";

interface Props {
  open: boolean;
  events: ActivityEvent[];
  profiles: ProfileSummary[];
  onToggle: () => void;
}

export function ActivityDrawer({ open, events, profiles, onToggle }: Props): JSX.Element {
  const { t, i18n } = useTranslation("mcp");
  const liveCount = useMemo(() => events.filter((e) => e.status === "pending").length, [events]);
  const profilesById = useMemo(() => new Map(profiles.map((p) => [p.id, p])), [profiles]);
  const recent = useMemo(() => events.slice(-150).reverse(), [events]);

  return (
    <div
      className="flex-shrink-0 flex flex-col overflow-hidden"
      style={{
        height: open ? 240 : 36,
        background: "rgba(10,11,15,0.85)",
        borderTop: "1px solid rgba(255,255,255,0.05)",
        backdropFilter: "blur(20px)",
        transition: "height 220ms cubic-bezier(0.2,0.8,0.2,1)",
      }}
    >
      {/* Header */}
      <button
        type="button"
        onClick={onToggle}
        className="flex items-center gap-2.5 flex-shrink-0 cursor-pointer text-left w-full"
        style={{
          height: 36,
          padding: "0 18px",
          borderBottom: open ? "1px solid rgba(255,255,255,0.05)" : "none",
          background: "transparent",
          border: 0,
        }}
      >
        <ActivityIcon size={13} className="text-purple-400" />
        <span className="text-[12px] font-semibold text-slate-100">{t("activity.title")}</span>
        {liveCount > 0 ? (
          <Pill kind="ai" dot>{t("activity.live", { count: liveCount })}</Pill>
        ) : (
          <Pill kind="idle">{t("activity.calls", { count: events.length })}</Pill>
        )}
        <span className="mono text-[10px] text-slate-500">{t("activity.recent")}</span>
        <div className="flex-1" />
        <Kbd>⌘ ⇧ A</Kbd>
        {open ? (
          <ChevronDown size={13} className="text-slate-500" />
        ) : (
          <ChevronUp size={13} className="text-slate-500" />
        )}
      </button>

      {/* Body */}
      {open && (
        <div className="flex-1 overflow-auto">
          {recent.length === 0 ? (
            <div className="px-6 py-12 text-center text-[12px] text-slate-500">
              {t("activity.empty")}
            </div>
          ) : (
            <>
              <div
                className="grid mono uppercase text-slate-500 sticky top-0"
                style={{
                  gridTemplateColumns: "70px 140px 1fr 70px 80px",
                  gap: 12,
                  padding: "6px 18px",
                  fontSize: 9,
                  letterSpacing: "0.08em",
                  borderBottom: "1px solid rgba(255,255,255,0.04)",
                  background: "rgba(10,11,15,0.95)",
                }}
              >
                <div>{t("activity.time")}</div>
                <div>{t("activity.tool")}</div>
                <div>{t("activity.summary")}</div>
                <div>{t("activity.duration")}</div>
                <div className="text-right">{t("activity.status")}</div>
              </div>
              {recent.map((e) => (
                <Row key={e.id} event={e} profile={e.profileId ? profilesById.get(e.profileId) : undefined} />
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Row({ event, profile }: { event: ActivityEvent; profile?: ProfileSummary }): JSX.Element {
  const { t, i18n } = useTranslation("mcp");
  const cc = profile ? ccFromTimezone((profile as ProfileSummary).tags.find((t) => t.startsWith("tz:"))?.slice(3)) : undefined;

  const argsLine = useMemo(() => {
    const entries = Object.entries(event.args).filter(([k]) => k !== "profile_id");
    if (entries.length === 0) return null;
    return entries
      .map(([k, v]) => `${k}=${typeof v === "string" ? JSON.stringify(v) : String(v)}`)
      .join(" ")
      .slice(0, 120);
  }, [event.args]);

  return (
    <div
      className="grid items-center"
      style={{
        gridTemplateColumns: "70px 140px 1fr 70px 80px",
        gap: 12,
        padding: "8px 18px",
        borderBottom: "1px solid rgba(255,255,255,0.03)",
        background: event.status === "pending" ? "rgba(168,85,247,0.04)" : undefined,
      }}
    >
      <div className="mono text-[11px] text-slate-500">{formatTime(event.timestamp, i18n.resolvedLanguage)}</div>
      <div className="mono text-[12px] text-slate-300 truncate">
        <span className="text-purple-400">multizen.</span>
        {event.tool}
      </div>
      <div className="flex flex-col gap-[2px] min-w-0">
        <div className="text-[12px] text-slate-300 truncate">{event.summary ?? argsLine ?? "—"}</div>
        {profile && (
          <div className="mono text-[10px] text-slate-500 flex items-center gap-1.5 truncate">
            <Flag cc={cc} />
            {profile.name} · {profile.id.slice(0, 10)}
          </div>
        )}
      </div>
      <div className="mono text-[11px] text-slate-400">
        {event.durationMs !== undefined ? `${event.durationMs}ms` : "—"}
      </div>
      <div className="text-right">
        {event.status === "ok" && <Pill kind="running">{t("status.ok")}</Pill>}
        {event.status === "pending" && <Pill kind="ai" dot>{t("status.pending")}</Pill>}
        {event.status === "error" && <Pill kind="error">{t("status.error")}</Pill>}
      </div>
    </div>
  );
}
