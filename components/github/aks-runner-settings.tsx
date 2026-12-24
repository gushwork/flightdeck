"use client";

import { useState } from "react";
import { fitsIn } from "@/lib/arc/parse";
import type { ArcRunnerSet, ArcSnapshot, PullPolicy, RunnerSettings } from "@/lib/arc/types";
import { AKS_API, call, message } from "./aks-api";
import { ActionForm, CheckField, SelectField, TextField, toNumber, type ManageProps } from "./aks-fields";
import { InfoTip } from "./aks-info";
import { focusRing } from "./runner-ui";

const short = (n: number) => String(Number(n.toFixed(2)));

/** "0.5 to 2 vCPU, 1 to 8 GB" */
export function sizeText(s: RunnerSettings): string {
  const range = (low: number, high: number | null, unit: string) =>
    high === null ? `${short(low)} ${unit} or more` : low === high ? `${short(low)} ${unit}` : `${short(low)} to ${short(high)} ${unit}`;
  return `${range(s.cpuRequest / 1000, s.cpuLimit === null ? null : s.cpuLimit / 1000, "vCPU")}, ${range(s.memoryRequest / 1024, s.memoryLimit === null ? null : s.memoryLimit / 1024, "GB")}`;
}

function fitText(snapshot: ArcSnapshot, set: ArcRunnerSet, s: RunnerSettings): string | null {
  const nodes = snapshot.nodes.filter((n) => s.pool === null || n.pool === s.pool);
  if (!nodes.length || !(s.cpuRequest > 0) || !(s.memoryRequest > 0)) return null;
  // What runs beside each runner, such as Docker, keeps its size.
  const size = {
    cpu: set.request.cpu - set.settings.cpuRequest + s.cpuRequest,
    memory: set.request.memory + (s.memoryRequest - set.settings.memoryRequest) * 2 ** 20,
  };
  const each = nodes.map((n) => fitsIn({ cpu: n.allocatable.cpu - n.system.cpu, memory: n.allocatable.memory - n.system.memory }, size));
  return `These nodes would hold ${each.reduce((a, b) => a + b, 0)} runners this size at once.`;
}

export function AksRunnerSettings({ set, onClose, ...props }: ManageProps & { set: ArcRunnerSet; onClose: () => void }) {
  const now = set.settings;
  const [text, setText] = useState({
    cpuRequest: short(now.cpuRequest / 1000),
    cpuLimit: now.cpuLimit === null ? "" : short(now.cpuLimit / 1000),
    memoryRequest: short(now.memoryRequest / 1024),
    memoryLimit: now.memoryLimit === null ? "" : short(now.memoryLimit / 1024),
  });
  const [rest, setRest] = useState({ image: now.image, pullPolicy: now.pullPolicy, pool: now.pool, spread: now.spread, keepNode: now.keepNode });
  const field = (name: keyof typeof text) => ({ value: text[name], onChange: (value: string) => setText({ ...text, [name]: value }), type: "number" as const, step: 0.1 });
  const optional = (value: string, factor: number) => (value.trim() === "" ? null : Math.round(toNumber(value) * factor));
  const next: RunnerSettings = {
    ...rest,
    image: rest.image.trim(),
    cpuRequest: Math.round(toNumber(text.cpuRequest) * 1000),
    cpuLimit: optional(text.cpuLimit, 1000),
    memoryRequest: Math.round(toNumber(text.memoryRequest) * 1024),
    memoryLimit: optional(text.memoryLimit, 1024),
  };
  const changed = (Object.keys(next) as (keyof RunnerSettings)[]).some((k) => next[k] !== now[k]);
  const fits = fitText(props.snapshot, set, next);
  return (
    <ActionForm
      {...props}
      action={{ action: "set-runner", namespace: set.namespace, set: set.name, settings: next }}
      target={`${set.namespace}/${set.name}`}
      label="Save runner settings"
      busyLabel="Saving…"
      changed={changed}
      onClose={onClose}
    >
      <fieldset className="min-w-0 space-y-2">
        <legend className="mb-2 text-xs font-semibold text-(--text-primary)">Size of each runner</legend>
        <div className="flex flex-wrap gap-3">
          <TextField label="CPU reserved" help="cpuReserved" className="w-32" {...field("cpuRequest")} />
          <TextField label="Most CPU" help="cpuMost" className="w-32" placeholder="No limit" {...field("cpuLimit")} />
          <TextField label="GB reserved" help="memoryReserved" className="w-32" {...field("memoryRequest")} />
          <TextField label="Most GB" help="memoryMost" className="w-32" placeholder="No limit" {...field("memoryLimit")} />
        </div>
        <p>
          Reserved is always there for a job. It can use up to the most when the node has room. {fits}
        </p>
      </fieldset>
      <div className="flex flex-wrap gap-3">
        <TextField label="Image" help="image" className="min-w-0 grow basis-72" value={rest.image} onChange={(image) => setRest({ ...rest, image })} />
        <SelectField
          label="Look for a newer image"
          help="pullPolicy"
          className="w-48"
          value={rest.pullPolicy}
          onChange={(v) => setRest({ ...rest, pullPolicy: v as PullPolicy })}
          options={[
            { value: "Always", label: "For every runner" },
            { value: "IfNotPresent", label: "Only on a new node" },
          ]}
        />
        <SelectField
          label="Node pool"
          help="runnerPool"
          className="w-40"
          value={rest.pool ?? ""}
          onChange={(v) => setRest({ ...rest, pool: v || null })}
          options={[{ value: "", label: "Any pool" }, ...props.snapshot.cluster.pools.map((p) => ({ value: p.name, label: p.name }))]}
        />
      </div>
      <CheckField label="Spread over nodes" help="spread" hint="New runners go to the node with the fewest runners of this set, when it has room." checked={rest.spread} onChange={(spread) => setRest({ ...rest, spread })} />
      <CheckField
        label="Keep its node"
        help="keepNode"
        hint="Autoscaling does not remove a node while a runner is on it. Needed before a pool can scale by itself."
        checked={rest.keepNode}
        onChange={(keepNode) => setRest({ ...rest, keepNode })}
      />
      <p>Runners with a job keep their old settings until it ends.</p>
    </ActionForm>
  );
}

/** Puts the set's live settings on the clipboard as Helm values, because the next Helm upgrade goes by the file. */
export function CopyHelmValues({ set }: { set: ArcRunnerSet }) {
  const [state, setState] = useState<"idle" | "busy" | "done" | { error: string }>("idle");
  const copy = async () => {
    setState("busy");
    try {
      const { values } = await call<{ values: string }>(`${AKS_API}/values?namespace=${encodeURIComponent(set.namespace)}&set=${encodeURIComponent(set.name)}`);
      await navigator.clipboard.writeText(values);
      setState("done");
      setTimeout(() => setState("idle"), 4_000);
    } catch (err) {
      setState({ error: message(err) });
    }
  };
  return (
    <span className="inline-flex flex-wrap items-center gap-0.5">
      <button type="button" disabled={state === "busy"} onClick={() => void copy()} className={`rounded text-xs text-(--text-muted) underline hover:text-(--accent) ${focusRing}`}>
        {state === "busy" ? "Copying…" : state === "done" ? "Copied" : "Copy Helm values"}
      </button>
      <InfoTip help="helmValues" label="Copy Helm values" />
      {typeof state === "object" && <span className="text-xs text-(--danger)">{state.error}</span>}
    </span>
  );
}
