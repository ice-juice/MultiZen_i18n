import type { JSX } from "react";
// Import as URL so Vite/electron-vite rewrite the path correctly in
// production builds. Hardcoding "/logo.png" worked in dev (Vite's dev
// server serves public/ at /) but 404'd in the packaged Electron
// app — the renderer loads via file://, and / there resolves to the
// filesystem root.
import logoUrl from "/logo.png?url";

interface Props {
  size?: number;
  glow?: boolean;
  className?: string;
}

/**
 * MultiZen's blue-violet M/Z brand mark, rendered from the approved PNG.
 * The legacy component name is retained for existing callers.
 */
export function Cube({ size = 28, glow = true, className }: Props): JSX.Element {
  return (
    <img
      src={logoUrl}
      alt="MultiZen"
      width={size}
      height={size}
      className={className}
      style={{
        display: "block",
        flexShrink: 0,
        filter: glow ? `drop-shadow(0 ${size * 0.15}px ${size * 0.5}px rgba(108, 64, 245, 0.3))` : undefined,
      }}
    />
  );
}
