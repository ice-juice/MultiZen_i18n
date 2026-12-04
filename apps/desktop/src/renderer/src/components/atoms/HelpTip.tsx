import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Info } from "lucide-react";
import { useTranslation } from "react-i18next";

/** Supplementary help only. Errors, progress and action consequences stay inline. */
export function HelpTip({ label, children }: { label: string; children: ReactNode }) {
  const { t } = useTranslation("common");
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const pinned = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const cancelClose = () => clearTimeout(timer.current);
  const close = () => {
    cancelClose();
    pinned.current = false;
    setOpen(false);
  };
  const leave = () => {
    cancelClose();
    if (!pinned.current && document.activeElement !== trigger.current) {
      timer.current = setTimeout(() => setOpen(false), 160);
    }
  };

  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    const otherHelp = (event: Event) => {
      if ((event as CustomEvent).detail !== id) close();
    };
    window.addEventListener("multizen:help-open", otherHelp);
    return () => window.removeEventListener("multizen:help-open", otherHelp);
  }, [id]);

  useLayoutEffect(() => {
    if (!open) return;
    window.dispatchEvent(new CustomEvent("multizen:help-open", { detail: id }));
    const place = () => {
      if (!trigger.current || !bubble.current) return;
      const anchor = trigger.current.getBoundingClientRect();
      const box = bubble.current.getBoundingClientRect();
      const below = anchor.bottom + 8;
      setPosition({
        left: Math.max(12, Math.min(anchor.left, window.innerWidth - box.width - 12)),
        top: Math.max(
          12,
          Math.min(
            below + box.height <= window.innerHeight - 12 ? below : anchor.top - box.height - 8,
            window.innerHeight - box.height - 12,
          ),
        ),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : null;
    if (bubble.current) observer?.observe(bubble.current);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, id, children]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (
        !trigger.current?.contains(event.target as Node) &&
        !bubble.current?.contains(event.target as Node)
      )
        close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open]);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="mz-help-trigger"
        aria-label={t("helpFor", { label })}
        aria-describedby={open ? id : undefined}
        aria-expanded={open}
        onPointerEnter={(event) => {
          if (event.pointerType !== "touch") {
            cancelClose();
            setOpen(true);
          }
        }}
        onPointerLeave={leave}
        onFocus={() => {
          cancelClose();
          setOpen(true);
        }}
        onBlur={(event) => {
          if (!bubble.current?.contains(event.relatedTarget as Node)) close();
        }}
        onClick={(event) => {
          event.stopPropagation();
          if (pinned.current) close();
          else {
            pinned.current = true;
            cancelClose();
            setOpen(true);
          }
        }}
      >
        <Info size={14} aria-hidden="true" />
      </button>
      {open &&
        createPortal(
          <div
            ref={bubble}
            id={id}
            role="tooltip"
            data-help-popover
            className="mz-help-popover"
            style={position}
            onPointerEnter={cancelClose}
            onPointerLeave={leave}
          >
            {children}
          </div>,
          document.body,
        )}
    </>
  );
}
