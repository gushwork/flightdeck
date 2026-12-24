"use client";

import { useState } from "react";
import type { HelpId } from "@/lib/arc/help";
import { azureWorking, isAzureOwned } from "@/lib/arc/manage-plan";
import type { AksPool, ManageAction, NewPool, VmPrice } from "@/lib/arc/types";
import { ActionForm, CheckField, SelectField, TextField, monthly, toLabels, toList, toNumber, useVmPrices, type ManageProps } from "./aks-fields";
import { Explained, InfoTip } from "./aks-info";
import { Labels, dangerButton, mono, secondaryButton } from "./runner-ui";

type Panel = "scale" | "settings" | "image" | "delete";
type PoolProps = ManageProps & { pool: AksPool; hourly: number | null; onClose: () => void };

const SCALING = [
  { value: "fixed", label: "Fixed number" },
  { value: "auto", label: "Scale by itself" },
];
const nodes = (n: number) => `${n} ${n === 1 ? "node" : "nodes"}`;

function costText(hourly: number | null, min: number, max = min): string | null {
  if (hourly === null || !Number.isInteger(min) || !Number.isInteger(max) || max < min) return null;
  return min === max ? `${nodes(min)} ${min === 1 ? "costs" : "cost"} about ${monthly(hourly, min)} a month at list price.` : `Costs about ${monthly(hourly, min)} to ${monthly(hourly, max)} a month at list price.`;
}

function ScaleForm({ pool, hourly, ...props }: PoolProps) {
  const [mode, setMode] = useState(pool.autoscale ? "auto" : "fixed");
  const [count, setCount] = useState(String(pool.count));
  const [min, setMin] = useState(String(pool.autoscale?.min ?? pool.count));
  const [max, setMax] = useState(String(pool.autoscale?.max ?? pool.count + 1));
  const auto = mode === "auto";
  const off = !auto && pool.autoscale !== null;
  const action: ManageAction = auto
    ? { action: "autoscale-pool", pool: pool.name, min: toNumber(min), max: toNumber(max) }
    : off
      ? { action: "autoscale-off", pool: pool.name }
      : { action: "scale-pool", pool: pool.name, count: toNumber(count) };
  const changed = auto ? toNumber(min) !== pool.autoscale?.min || toNumber(max) !== pool.autoscale?.max : off || toNumber(count) !== pool.count;
  return (
    <ActionForm {...props} action={action} target={pool.name} label={off ? "Turn off autoscaling" : "Save number of nodes"} busyLabel="Asking Azure…" changed={changed}>
      <div className="flex flex-wrap gap-3">
        <SelectField label="Number of nodes" help="scaling" value={mode} onChange={setMode} options={SCALING} />
        {auto ? (
          <>
            <TextField label="At least" help="minNodes" className="w-24" type="number" value={min} onChange={setMin} />
            <TextField label="At most" help="maxNodes" className="w-24" type="number" value={max} onChange={setMax} />
          </>
        ) : (
          !off && <TextField label="Nodes" help="nodeCount" className="w-24" type="number" value={count} onChange={setCount} />
        )}
      </div>
      <p>
        {auto
          ? "Azure adds a node when a runner has no space, and removes one that stays mostly empty. "
          : off
            ? `The pool stays at ${nodes(pool.count)}. You can then set a fixed number. `
            : ""}
        {costText(hourly, auto ? toNumber(min) : off ? pool.count : toNumber(count), auto ? toNumber(max) : undefined)}
      </p>
    </ActionForm>
  );
}

function SettingsForm({ pool, ...props }: Omit<PoolProps, "hourly">) {
  const own = {
    labels: Object.entries(pool.labels).filter(([k]) => !isAzureOwned(k)).map(([k, v]) => `${k}=${v}`).join(", "),
    taints: pool.taints.filter((t) => !isAzureOwned(t)).join(", "),
    maxSurge: pool.maxSurge ?? "10%",
    drain: String(pool.drainMinutes ?? 30),
  };
  const [text, setText] = useState(own);
  const changed = (Object.keys(own) as (keyof typeof own)[]).some((k) => text[k].trim() !== own[k]);
  const field = (name: keyof typeof own) => ({ value: text[name], onChange: (value: string) => setText({ ...text, [name]: value }) });
  return (
    <ActionForm
      {...props}
      action={{ action: "configure-pool", pool: pool.name, labels: toLabels(text.labels), taints: toList(text.taints), maxSurge: text.maxSurge.trim(), drainMinutes: toNumber(text.drain) }}
      target={pool.name}
      label="Save pool settings"
      busyLabel="Asking Azure…"
      changed={changed}
    >
      <TextField label="Node labels" help="nodeLabels" className="w-full" placeholder="team=data, tier=large" {...field("labels")} />
      <TextField label="Taints" help="taints" className="w-full" placeholder="runners=heavy:NoSchedule" hint="Only runners that choose this pool get permission for its taints." {...field("taints")} />
      <div className="flex flex-wrap gap-3">
        <TextField label="Extra nodes in updates" help="maxSurge" className="w-48" hint="A number or a share, such as 33%." {...field("maxSurge")} />
        <TextField label="Minutes to empty a node" help="drain" className="w-48" type="number" hint="An update fails if it takes longer." {...field("drain")} />
      </div>
    </ActionForm>
  );
}

function PoolRow({ pool, price, ...props }: ManageProps & { pool: AksPool; price: VmPrice | undefined }) {
  const [panel, setPanel] = useState<Panel | null>(null);
  const open = (next: Panel) => setPanel(panel === next ? null : next);
  const hourly = (pool.spot ? price?.spot : price?.regular) ?? null;
  const form = { ...props, pool, hourly, onClose: () => setPanel(null) };
  const simple = { ...props, target: pool.name, onClose: form.onClose };
  const cost = monthly(hourly, pool.count);
  const labels = [...Object.entries(pool.labels).map(([k, v]) => `${k}=${v}`), ...pool.taints];
  const buttons: { id: Panel; label: string; help: HelpId; className: string }[] = [
    { id: "scale", label: "Scale", help: "scalePool", className: secondaryButton },
    { id: "settings", label: "Settings", help: "poolSettings", className: secondaryButton },
    { id: "image", label: "Update node image", help: "nodeImage", className: secondaryButton },
    { id: "delete", label: "Delete pool", help: "deletePool", className: dangerButton },
  ];
  return (
    <li className="space-y-3 px-5 py-4 wrap-anywhere">
      <div className="space-y-1">
        <p className="flex flex-wrap items-baseline gap-x-2">
          <span className={`text-sm font-medium text-(--text-primary) ${mono}`}>{pool.name}</span>
          <span className="text-xs text-(--text-secondary)">
            {nodes(pool.count)} of <span className={mono}>{pool.size}</span>
            {pool.spot && ", Spot"}
            {cost && `, about ${cost} a month`}
          </span>
        </p>
        <p className="text-xs text-(--text-muted)">
          {pool.mode === "System" ? "Runs the cluster's own services and runners" : "Runs runners"}
          {pool.autoscale && `. Scales by itself from ${pool.autoscale.min} to ${pool.autoscale.max}`}
          {pool.version && `. Kubernetes ${pool.version}`}
          {pool.image && (
            <>
              . Node image <span className={mono}>{pool.image.split("-").at(-1)}</span>
            </>
          )}
        </p>
        <Labels labels={labels} />
        {pool.provisioning === "Failed" && <p className="text-xs text-(--danger)">The last change to this pool failed in Azure. Try it again, or check the pool in the Azure portal.</p>}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-2">
        {buttons.map((b) => (
          <Explained key={b.id} help={b.help} label={b.label}>
            <button type="button" aria-expanded={panel === b.id} onClick={() => open(b.id)} className={b.className}>
              {b.label}
            </button>
          </Explained>
        ))}
      </div>
      {panel === "scale" && <ScaleForm {...form} />}
      {panel === "settings" && <SettingsForm {...props} pool={pool} onClose={form.onClose} />}
      {panel === "image" && (
        <ActionForm {...simple} action={{ action: "update-image", pool: pool.name }} label="Update node image" busyLabel="Asking Azure…">
          <p>Azure replaces each node with one on the newest system image. The Kubernetes version stays the same.</p>
        </ActionForm>
      )}
      {panel === "delete" && (
        <ActionForm {...simple} action={{ action: "delete-pool", pool: pool.name }} label={`Delete ${pool.name}`} busyLabel="Asking Azure…" danger>
          <p>
            Azure deletes this pool and its {nodes(pool.count)}. This cannot be undone, but you can add a pool with the same settings.
          </p>
        </ActionForm>
      )}
    </li>
  );
}

const SIZE_LIST = "aks-vm-sizes";

function AddPool({ onClose, ...props }: ManageProps & { onClose: () => void }) {
  const { cluster } = props.snapshot;
  const [text, setText] = useState({ name: "", size: cluster.nodeSize ?? "", count: "1", min: "0", max: "2", disk: "", labels: "", taints: "" });
  const [mode, setMode] = useState<NewPool["mode"]>("User");
  const [os, setOs] = useState<NewPool["os"]>("AzureLinux");
  const [scaling, setScaling] = useState("fixed");
  const [spot, setSpot] = useState(false);
  const size = text.size.trim();
  const price = useVmPrices([size], cluster.location)[size];
  const hourly = (spot ? price?.spot : price?.regular) ?? null;
  const auto = scaling === "auto";
  const field = (name: keyof typeof text) => ({ value: text[name], onChange: (value: string) => setText({ ...text, [name]: value }) });
  return (
    <ActionForm
      {...props}
      action={{
        action: "add-pool", name: text.name.trim(), size, mode, os, spot,
        count: auto ? 0 : toNumber(text.count),
        autoscale: auto ? { min: toNumber(text.min), max: toNumber(text.max) } : null,
        diskGb: text.disk.trim() === "" ? null : toNumber(text.disk),
        labels: toLabels(text.labels),
        taints: toList(text.taints),
      }}
      label="Add node pool"
      busyLabel="Asking Azure…"
      changed={text.name.trim() !== ""}
      onClose={onClose}
    >
      <div className="flex flex-wrap gap-3">
        <TextField label="Name" help="poolName" placeholder="heavy" {...field("name")} />
        <TextField label="Virtual machine size" help="vmSize" className="w-56" list={SIZE_LIST} {...field("size")} />
        <datalist id={SIZE_LIST}>
          {["Standard_D2ads_v7", "Standard_D4ads_v7", "Standard_D8ads_v7", "Standard_D16ads_v7", "Standard_E4ads_v7", "Standard_E8ads_v7"].map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
        <SelectField
          label="Used for"
          help="poolMode"
          className="w-56"
          value={mode}
          onChange={(v) => setMode(v as NewPool["mode"])}
          options={[
            { value: "User", label: "Runners" },
            { value: "System", label: "Cluster services and runners" },
          ]}
        />
      </div>
      <div className="flex flex-wrap gap-3">
        <SelectField label="Number of nodes" help="scaling" value={scaling} onChange={setScaling} options={SCALING} />
        {auto ? (
          <>
            <TextField label="At least" help="minNodes" className="w-24" type="number" {...field("min")} />
            <TextField label="At most" help="maxNodes" className="w-24" type="number" {...field("max")} />
          </>
        ) : (
          <TextField label="Nodes" help="nodeCount" className="w-24" type="number" {...field("count")} />
        )}
        <TextField label="Disk in GB" help="disk" className="w-28" type="number" placeholder="Default" {...field("disk")} />
        <SelectField
          label="System"
          help="os"
          className="w-36"
          value={os}
          onChange={(v) => setOs(v as NewPool["os"])}
          options={[
            { value: "AzureLinux", label: "Azure Linux" },
            { value: "Ubuntu", label: "Ubuntu" },
          ]}
        />
      </div>
      <TextField label="Node labels" help="nodeLabels" className="w-full" placeholder="team=data, tier=large" {...field("labels")} />
      <TextField label="Taints" help="taints" className="w-full" placeholder="runners=heavy:NoSchedule" hint="Keeps out every runner that has not chosen this pool in its settings." {...field("taints")} />
      <CheckField label="Use Spot nodes" help="spot" hint="Much cheaper, but Azure can take them back at any moment." checked={spot} onChange={setSpot} />
      <p>{auto ? costText(hourly, toNumber(text.min), toNumber(text.max)) : costText(hourly, toNumber(text.count))}</p>
    </ActionForm>
  );
}

export function AksPools(props: ManageProps) {
  const { cluster } = props.snapshot;
  const [adding, setAdding] = useState(false);
  const prices = useVmPrices(cluster.pools.map((p) => p.size), cluster.location);
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-0.5">
          <h2 className="text-sm font-semibold text-(--text-primary)">Node pools</h2>
          <InfoTip help="pools" label="Node pools" />
        </div>
        {!adding && (
          <Explained help="addPool" label="Add a pool">
            <button type="button" disabled={!cluster.running || azureWorking(cluster) !== null} onClick={() => setAdding(true)} className={secondaryButton}>
              Add a pool
            </button>
          </Explained>
        )}
      </div>
      {adding && <AddPool {...props} onClose={() => setAdding(false)} />}
      <ul className="divide-y divide-(--border-hairline) rounded-xl border border-(--border-hairline) bg-(--bg-elevated) shadow-sm">
        {cluster.pools.map((p) => (
          <PoolRow key={p.name} {...props} pool={p} price={prices[p.size]} />
        ))}
      </ul>
    </section>
  );
}
