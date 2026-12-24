/** Each node's CPU drawn to scale: what is taken, by what, and how many more runners fit in the rest. */
import type { ArcNode, ArcRunnerState, ArcSnapshot, Resources } from "@/lib/arc/types";
import { cn } from "@/lib/utils";
import { InfoTip } from "./aks-info";
import { mono } from "./runner-ui";

const BLOCK: Record<ArcRunnerState, string> = {
  busy: "bg-(--accent) text-white",
  idle: "bg-(--success-muted) text-(--success)",
  starting: "bg-(--accent-dim) text-(--accent)",
  finishing: "bg-(--bg-hover) text-(--text-muted)",
  failed: "bg-(--danger-muted) text-(--danger)",
};

const vcpu = (milli: number) => (milli / 1000).toFixed(1);
const gib = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** Diagonal lines: space that is there but closed off. */
const HELD = "bg-[repeating-linear-gradient(135deg,var(--border)_0_1px,transparent_1px_6px)]";

function spaceText(node: ArcNode, slot: Resources | null): string {
  if (!node.ready) return "Not ready";
  if (node.paused) return node.runners.length ? "Paused, finishing current jobs" : "Paused";
  if (!slot) return `${vcpu(node.allocatable.cpu - node.system.cpu)} vCPU free`;
  const more = `pace for ${node.fits} more`;
  return node.limit ? `Limit of ${node.limit.max}, s${more}` : `S${more}`;
}

function Key({ className, children }: { className: string; children: React.ReactNode }) {
  return (
    <li className="flex items-center gap-1.5">
      <span className={cn("h-2.5 w-4 shrink-0 rounded-sm", className)} aria-hidden />
      {children}
    </li>
  );
}

function NodeStrip({ node, index, slot, children }: { node: ArcNode; index: number; slot: Resources | null; children?: React.ReactNode }) {
  const total = node.allocatable.cpu || 1;
  const width = (cpu: number) => ({ width: `${(cpu / total) * 100}%` });
  const busy = node.runners.filter((r) => r.state === "busy").length;
  const ticks = Array.from({ length: Math.floor(total / 1000) + 1 }, (_, i) => i);
  return (
    <li className="@container space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
        <span className="flex min-w-0 items-baseline gap-2 text-sm font-medium text-(--text-primary)">
          <span className="shrink-0">Node {index + 1}</span>
          <span className={`truncate text-[11px] font-normal text-(--text-faint) ${mono}`}>{node.name}</span>
        </span>
        <span className={cn("text-xs", !node.ready ? "text-(--danger)" : node.paused ? "text-(--warn)" : "text-(--text-secondary)")}>
          {spaceText(node, slot)}
        </span>
      </div>
      <div
        role="img"
        aria-label={`Node ${index + 1}: ${vcpu(node.system.cpu)} of ${vcpu(total)} vCPU used by the cluster, ${plural(node.runners.length, "runner")}, ${busy} running a job, ${node.held > 0 ? `${plural(node.held, "space")} held back, ` : ""}${spaceText(node, slot)}`}
        className="flex h-11 gap-px overflow-hidden rounded-lg border border-(--border) bg-(--bg-inset)"
      >
        {node.system.cpu > 0 && (
          <div
            style={width(node.system.cpu)}
            title={`Cluster services: ${vcpu(node.system.cpu)} vCPU, ${gib(node.system.memory)} GB`}
            className="flex shrink-0 items-center overflow-hidden bg-(--bg-muted) px-2 text-[11px] text-(--text-secondary)"
          >
            <span className="truncate">Cluster</span>
          </div>
        )}
        {node.runners.map((r) => (
          <div
            key={r.name}
            style={width(r.cpu)}
            title={`${r.label} (${r.state}): ${vcpu(r.cpu)} vCPU, ${gib(r.memory)} GB`}
            className={cn(
              "flex shrink-0 items-center overflow-hidden px-2 text-[11px] font-medium motion-safe:transition-[width,background-color] motion-safe:duration-300",
              BLOCK[r.state],
            )}
          >
            <span className="truncate">{r.state === "busy" ? r.label : r.state === "idle" ? "Ready" : r.state === "starting" ? "Starting" : r.state === "failed" ? "Failed" : "Ending"}</span>
          </div>
        ))}
        {slot &&
          Array.from({ length: node.held }, (_, i) => (
            <div key={`held-${i}`} style={width(slot.cpu)} title="Held back by the runner limit" className={cn("shrink-0 border-l border-(--border-hairline) first:border-l-0", HELD)} />
          ))}
        {slot &&
          Array.from({ length: node.fits }, (_, i) => (
            <div key={i} style={width(slot.cpu)} className="shrink-0 p-1">
              <div className="h-full rounded border border-dashed border-(--border)" />
            </div>
          ))}
      </div>
      <div className={`relative hidden h-3.5 text-[10px] @3xs:block text-(--text-faint) ${mono}`} aria-hidden>
        {ticks.map((t) => (
          <span key={t} className={cn("absolute", t > 0 && "-translate-x-1/2")} style={{ left: `${((t * 1000) / total) * 100}%` }}>
            {t}
            {t === 0 && " vCPU"}
          </span>
        ))}
      </div>
      {node.used && (
        <p className="text-[11px] text-(--text-muted)">
          Actually in use: <span className={`tabular-nums ${mono}`}>{vcpu(node.used.cpu)}</span> vCPU and{" "}
          <span className={`tabular-nums ${mono}`}>{gib(node.used.memory)}</span> of{" "}
          <span className={`tabular-nums ${mono}`}>{gib(node.allocatable.memory)}</span> GB memory
        </p>
      )}
      {children}
    </li>
  );
}

interface CapacityProps {
  snapshot: ArcSnapshot;
  /** What can be done with a node, shown under its strip. */
  controls?: (node: ArcNode, index: number) => React.ReactNode;
}

export function AksCapacity({ snapshot, controls }: CapacityProps) {
  const { nodes, slot, sets } = snapshot;
  const fits = nodes.reduce((n, x) => n + x.fits, 0);
  const placed = nodes.reduce((n, x) => n + x.runners.length, 0);
  const set = sets.find((s) => s.name === slot?.set);
  const capped = set && !set.paused && set.max !== null && set.max < placed + fits;
  return (
    <section className="space-y-4 rounded-xl border border-(--border-hairline) bg-(--bg-elevated) p-5 shadow-sm">
      <div>
        <div className="flex items-center gap-0.5">
          <h2 className="text-sm font-semibold text-(--text-primary)">{slot ? `Space for ${plural(fits, "more runner")}` : plural(nodes.length, "node")}</h2>
          <InfoTip help="space" label="nodes and space" />
        </div>
        <p className="mt-0.5 text-xs text-(--text-muted)">
          {slot
            ? `Each runner reserves ${Number(vcpu(slot.request.cpu))} vCPU and ${Number(gib(slot.request.memory))} GB.${capped ? ` The limit on ${slot.set} is ${set.max} at once.` : ""}`
            : "Shown in runners once a runner set exists."}
        </p>
      </div>
      <ul className="space-y-4">
        {nodes.map((n, i) => (
          <NodeStrip key={n.name} node={n} index={i} slot={slot?.request ?? null}>
            {controls?.(n, i)}
          </NodeStrip>
        ))}
      </ul>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-(--text-muted)" aria-label="Key">
        <Key className="bg-(--bg-muted)">Cluster services</Key>
        <Key className="bg-(--accent)">Running a job</Key>
        <Key className="bg-(--success-muted)">Ready</Key>
        <Key className="bg-(--accent-dim)">Starting</Key>
        {slot && <Key className="border border-dashed border-(--border)">Space for one more</Key>}
        {nodes.some((n) => n.held > 0) && <Key className={cn("border border-(--border)", HELD)}>Held back by a limit</Key>}
      </ul>
    </section>
  );
}
