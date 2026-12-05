"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Activity, Pause, Play, Radio, RotateCcw } from "lucide-react";
import type { ProviderMode, ScheduleMode } from "@/lib/types";

interface SystemBarProps {
  connected?: boolean;
  liveEnabled?: boolean;
  onToggleLive?: () => void;
  latencyMs?: number;
  schedulerMode?: ScheduleMode;
  activeProvider?: ProviderMode;
  replayActive?: boolean;
  onToggleReplay?: () => void;
  replayBusy?: boolean;
}

const MODE_LABELS: Record<ScheduleMode, string> = {
  LIVE_WINDOW: "LIVE 15S",
  PREGAME_WARMUP: "WARMUP 60S",
  COOLDOWN_FINAL: "COOLDOWN",
  IDLE_WINDOW: "IDLE POLL",
};

export function SystemBar({
  connected = true,
  liveEnabled = true,
  onToggleLive,
  latencyMs = 48,
  schedulerMode = "IDLE_WINDOW",
  activeProvider = "PRIMARY",
  replayActive = false,
  onToggleReplay,
  replayBusy = false,
}: SystemBarProps) {
  const pathname = usePathname();

  const navLinks = [
    { href: "/", label: "MATCHUP" },
    { href: "/fantasy", label: "FANTASY" },
    { href: "/standings", label: "STANDINGS" },
    { href: "/injuries", label: "INJURIES" },
    { href: "/news", label: "NEWS" },
  ];

  return (
    <header className="sticky top-0 z-40 min-h-10 w-full bg-[#090A0C] border-b border-[#23272F] px-3 lg:px-4 py-1.5 sm:py-0 flex flex-wrap sm:flex-nowrap items-center justify-between gap-x-3 gap-y-1">
      {/* Left: Brand + Navigation */}
      <div className="flex items-center justify-between sm:justify-start gap-2 sm:gap-5 w-full sm:w-auto min-w-0">
        <Link
          href="/"
          className="flex items-center gap-1.5 shrink-0 font-display font-extrabold tracking-tight text-xs sm:text-sm text-[#F3F5F8]"
        >
          <span
            className={`inline-block w-2 h-2 rounded-full ${
              replayActive
                ? "bg-[#F59E0B]"
                : connected && liveEnabled
                  ? "bg-[#22C55E]"
                  : "bg-[#636B78]"
            }`}
          />
          <span>COURT//WIRE</span>
        </Link>

        <nav
          aria-label="Primary navigation"
          className="flex items-center gap-0.5 sm:gap-2 min-w-0 overflow-x-auto cw-scroll"
        >
          {navLinks.map((link) => {
            const active =
              link.href === "/" ? pathname === "/" : pathname.startsWith(link.href);
            return (
              <Link
                key={link.href}
                href={link.href}
                data-testid={`nav-link-${link.label.toLowerCase()}`}
                className={`shrink-0 px-1 sm:px-2 py-1 text-[10px] sm:text-[11px] font-semibold tracking-wider uppercase transition-colors border-b-2 whitespace-nowrap ${
                  active
                    ? "text-[#F3F5F8] border-[#3B82F6]"
                    : "text-[#9BA3B0] border-transparent hover:text-[#F5F5F8]"
                }`}
              >
                {link.label}
              </Link>
            );
          })}
        </nav>
      </div>

      {/* Right: Telemetry + Live Controls */}
      <div className="flex items-center justify-end gap-2 w-full sm:w-auto shrink-0">
        <span
          className={`hidden md:inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-mono-num uppercase border rounded-sm ${
            schedulerMode === "LIVE_WINDOW"
              ? "border-[#EF4444]/50 text-[#EF4444] bg-[#EF4444]/10"
              : "border-[#23272F] text-[#9BA3B0] bg-[#111317]"
          }`}
          data-testid="scheduler-mode"
        >
          <Activity className="w-3 h-3" />
          {MODE_LABELS[schedulerMode]}
        </span>

        <span
          className="hidden sm:inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-mono-num tabular border border-[#23272F] bg-[#111317] text-[#9BA3B0] rounded-sm"
          title="Pipeline latency and active source mode"
          data-testid="pipeline-telemetry"
        >
          <span
            className={
              activeProvider === "PRIMARY" ? "text-[#22C55E]" : "text-[#F59E0B]"
            }
          >
            {activeProvider}
          </span>
          <span className="text-[#636B78]">|</span>
          <span>{latencyMs}ms</span>
        </span>

        {onToggleReplay && (
          <button
            type="button"
            onClick={onToggleReplay}
            disabled={replayBusy}
            data-testid="replay-toggle-btn"
            className={`inline-flex items-center gap-1 px-2 py-1 text-[10px] font-semibold uppercase tracking-wider border rounded-sm transition-colors cursor-pointer ${
              replayActive
                ? "border-[#F59E0B] bg-[#F59E0B]/15 text-[#F59E0B]"
                : "border-[#23272F] bg-[#181B20] text-[#9BA3B0] hover:text-[#F3F5F8] hover:border-[#323844]"
            }`}
            title="Run or stop Clutch Q4 Replay stress test stream"
          >
            <RotateCcw className="w-3 h-3" />
            <span className="hidden sm:inline">{replayActive ? "STOP REPLAY" : "REPLAY"}</span>
          </button>
        )}

        {onToggleLive && (
          <button
            type="button"
            onClick={onToggleLive}
            data-testid="live-feed-toggle"
            className={`inline-flex items-center gap-1 px-2 py-1 text-[10px] font-semibold uppercase tracking-wider border rounded-sm transition-colors cursor-pointer ${
              liveEnabled
                ? "border-[#22C55E]/40 bg-[#22C55E]/10 text-[#22C55E]"
                : "border-[#23272F] bg-[#181B20] text-[#9BA3B0] hover:text-[#F3F5F8]"
            }`}
          >
            {liveEnabled ? (
              <>
                <Radio className="w-3 h-3" />
                <span className="hidden xs:inline sm:inline">LIVE</span>
                <Pause className="w-2.5 h-2.5 ml-0.5" />
              </>
            ) : (
              <>
                <Play className="w-3 h-3" />
                <span>PAUSED</span>
              </>
            )}
          </button>
        )}
      </div>
    </header>
  );
}
