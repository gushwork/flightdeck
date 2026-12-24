"use client";

/** The info icon next to each AKS setting, and the warning a form shows when its change interrupts something. */
import { useEffect, useId, useRef, useState } from "react";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { DOWNTIME_TITLE, type Downtime } from "@/lib/arc/downtime";
import { HELP, type Help, type HelpId } from "@/lib/arc/help";
import { cn } from "@/lib/utils";
import { focusRing } from "./runner-ui";

/** Long enough to move the pointer from the icon onto the text. */
const CLOSE_MS = 150;

interface IconProps {
  className?: string;
}

function InfoIcon({ className }: IconProps) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" className={className} aria-hidden>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 7.5v3.25M8 5.1v.05" />
    </svg>
  );
}

function WarningIcon({ className }: IconProps) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <path d="M8 2.25 14.5 13.5h-13L8 2.25ZM8 6.75v3M8 11.6v.05" />
    </svg>
  );
}

/** Waiting a little is not worth an alarm. */
const isRisky = (downtime: Downtime | undefined) => downtime !== undefined && downtime.kind !== "wait";

/** The same words for a screen reader, which reads them with the icon. */
const spoken = ({ what, change = [], downtime }: Help) =>
  [what, ...change.map(([when, then]) => `${when}: ${then}`), downtime ? `${DOWNTIME_TITLE[downtime.kind]}: ${downtime.text}` : ""].join(" ");

/** Opens on hover, keyboard focus or tap. A triangle means the setting can cause downtime or stop jobs. */
export function InfoTip({ help, label }: { help: HelpId; label: string }) {
  const entry: Help = HELP[help];
  const { what, change, downtime } = entry;
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const closing = useRef<ReturnType<typeof setTimeout>>(undefined);
  const id = useId();
  const risky = isRisky(downtime);
  useEffect(() => () => clearTimeout(closing.current), []);
  const hover = {
    onPointerEnter: (e: React.PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      clearTimeout(closing.current);
      setOpen(true);
    },
    onPointerLeave: (e: React.PointerEvent) => {
      if (e.pointerType === "mouse") closing.current = setTimeout(() => setOpen(false), CLOSE_MS);
    },
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <button
          ref={button}
          type="button"
          aria-label={`About ${label}`}
          aria-describedby={id}
          {...hover}
          onFocus={(e) => e.currentTarget.matches(":focus-visible") && setOpen(true)}
          onBlur={() => setOpen(false)}
          // The mouse already opened it, so a click must not close it again.
          onClick={(e) => setOpen((e.nativeEvent as PointerEvent).pointerType === "mouse" || !open)}
          className={cn("-my-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg transition-colors", focusRing, risky ? "text-(--warn)" : "text-(--text-muted) hover:text-(--accent)")}
        >
          {risky ? <WarningIcon /> : <InfoIcon />}
        </button>
      </PopoverAnchor>
      <span id={id} hidden>
        {spoken(entry)}
      </span>
      <PopoverContent
        role="tooltip"
        side="top"
        collisionPadding={12}
        {...hover}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onInteractOutside={(e) => button.current?.contains(e.target as Node) && e.preventDefault()}
        className="max-h-(--radix-popover-content-available-height) w-80 max-w-[calc(100vw-1.5rem)] space-y-2.5 overflow-y-auto p-3.5 text-xs text-(--text-secondary)"
      >
        <p className="text-(--text-primary)">{what}</p>
        {change && (
          <dl className="space-y-1.5">
            {change.map(([when, then]) => (
              <div key={when}>
                <dt className="font-medium text-(--text-primary)">{when}</dt>
                <dd>{then}</dd>
              </div>
            ))}
          </dl>
        )}
        {downtime && <DowntimeNote downtime={downtime} className="border-t border-(--border-hairline) pt-2.5" />}
      </PopoverContent>
    </Popover>
  );
}

export function DowntimeNote({ downtime, className }: { downtime: Downtime; className?: string }) {
  const risky = isRisky(downtime);
  const Icon = risky ? WarningIcon : InfoIcon;
  return (
    <p className={cn("flex gap-2 text-(--text-secondary)", className)}>
      <Icon className={cn("mt-px shrink-0", risky ? "text-(--warn)" : "text-(--text-muted)")} />
      <span className="min-w-0">
        <span className={cn("font-medium", risky ? "text-(--warn)" : "text-(--text-primary)")}>{DOWNTIME_TITLE[downtime.kind]}.</span> {downtime.text}
      </span>
    </p>
  );
}

/** Keeps the icon with the button or link it explains when a row wraps. */
export function Explained({ help, label, children }: { help: HelpId; label: string; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-0.5">
      {children}
      <InfoTip help={help} label={label} />
    </span>
  );
}

/** What the two icons mean; shown once at the top. */
export function InfoLegend() {
  return (
    <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-(--text-muted)">
      <span className="inline-flex items-center gap-1.5">
        <InfoIcon /> Point at it or tap it to see what a setting does
      </span>
      <span className="inline-flex items-center gap-1.5">
        <WarningIcon className="text-(--warn)" /> Can cause downtime or stop jobs
      </span>
    </p>
  );
}
