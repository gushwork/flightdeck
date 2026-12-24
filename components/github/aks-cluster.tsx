"use client";

import { useEffect, useState } from "react";
import type { HelpId } from "@/lib/arc/help";
import { CHANNEL_TEXT, DAYS, NODE_OS_CHANNELS, NODE_OS_TEXT, TIERS, UPGRADE_CHANNELS } from "@/lib/arc/manage-plan";
import type { AksDetails, MaintenanceWindow } from "@/lib/arc/types";
import { AKS_API, call, message } from "./aks-api";
import { ActionForm, SelectField, TextField, toNumber, type ManageProps } from "./aks-fields";
import { InfoTip } from "./aks-info";
import { dangerButton, mono, primaryButton, secondaryButton } from "./runner-ui";

const options = (values: string[], text: Record<string, string> = {}) => values.map((value) => ({ value, label: text[value] ?? value }));

type FormProps = ManageProps & { onClose: () => void };

/** A setting's name with its info icon. */
function Title({ help, children }: { help: HelpId; children: string }) {
  return (
    <div className="flex items-center gap-0.5">
      <h3 className="text-xs font-medium text-(--text-muted)">{children}</h3>
      <InfoTip help={help} label={children} />
    </div>
  );
}

function Row({ title, help, value, note, button = "Change", danger, disabled, children }: {
  title: string;
  help: HelpId;
  value: React.ReactNode;
  note?: React.ReactNode;
  button?: string;
  danger?: boolean;
  disabled?: boolean;
  /** The form, shown while the row is open. */
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <li className="space-y-3 px-5 py-4 wrap-anywhere">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 grow basis-64 space-y-0.5">
          <Title help={help}>{title}</Title>
          <p className="text-sm text-(--text-primary)">{value}</p>
          {note && <p className="text-xs text-(--text-muted)">{note}</p>}
        </div>
        {!open && (
          <button type="button" disabled={disabled} onClick={() => setOpen(true)} className={danger ? dangerButton : secondaryButton}>
            {button}
          </button>
        )}
      </div>
      {open && children(() => setOpen(false))}
    </li>
  );
}

function UpgradeForm({ upgrades, ...props }: FormProps & { upgrades: string[] }) {
  const [version, setVersion] = useState(upgrades[0] ?? "");
  return (
    <ActionForm {...props} action={{ action: "upgrade", version }} label={`Upgrade to ${version}`} busyLabel="Asking Azure…" danger>
      <SelectField label="Kubernetes version" value={version} onChange={setVersion} options={options(upgrades)} />
      <p>
        Azure upgrades the control plane, then replaces the nodes. A cluster cannot go back to an older version, so check that your runner controller supports {version} first.
      </p>
    </ActionForm>
  );
}

function UpdatesForm(props: FormProps) {
  const { cluster } = props.snapshot;
  const [upgradeChannel, setUpgrade] = useState(cluster.upgradeChannel);
  const [nodeOsChannel, setNodeOs] = useState(cluster.nodeOsChannel);
  return (
    <ActionForm
      {...props}
      action={{ action: "set-updates", upgradeChannel, nodeOsChannel }}
      label="Save automatic updates"
      busyLabel="Asking Azure…"
      changed={upgradeChannel !== cluster.upgradeChannel || nodeOsChannel !== cluster.nodeOsChannel}
    >
      <div className="flex flex-wrap gap-3">
        <SelectField label="Kubernetes" help="kubernetesUpdates" className="w-52" value={upgradeChannel} onChange={setUpgrade} options={options(UPGRADE_CHANNELS, CHANNEL_TEXT)} />
        <SelectField label="Node system" help="nodeUpdates" className="w-52" value={nodeOsChannel} onChange={setNodeOs} options={options(NODE_OS_CHANNELS, NODE_OS_TEXT)} />
      </div>
    </ActionForm>
  );
}

/** "+05:30" where the browser is. */
function browserOffset(): string {
  const minutes = -new Date().getTimezoneOffset();
  const two = (n: number) => String(Math.floor(n)).padStart(2, "0");
  return `${minutes < 0 ? "-" : "+"}${two(Math.abs(minutes) / 60)}:${two(Math.abs(minutes) % 60)}`;
}

function WindowForm({ window, ...props }: FormProps & { window: MaintenanceWindow | null }) {
  const [day, setDay] = useState(window?.day ?? "Sunday");
  const [start, setStart] = useState(window?.start ?? "03:00");
  const [hours, setHours] = useState(String(window?.hours ?? 4));
  const utcOffset = window?.utcOffset ?? browserOffset();
  const clearKey = "clear-window:";
  return (
    <ActionForm
      {...props}
      action={{ action: "set-window", day, start, hours: toNumber(hours), utcOffset }}
      label="Save update window"
      busyLabel="Asking Azure…"
      changed={!window || day !== window.day || start !== window.start || toNumber(hours) !== window.hours}
      extra={
        window && (
          <button type="button" disabled={props.pending !== null} onClick={() => void props.manage({ action: "clear-window" }, clearKey).then((error) => !error && props.onClose())} className={secondaryButton}>
            {props.pending === clearKey ? "Removing…" : "Remove window"}
          </button>
        )
      }
    >
      <div className="flex flex-wrap gap-3">
        <SelectField label="Every" help="updateWindow" value={day} onChange={setDay} options={options(DAYS)} />
        <TextField label={`From (UTC${utcOffset})`} help="windowStart" className="w-36" type="time" value={start} onChange={setStart} />
        <TextField label="For how many hours" help="windowHours" className="w-44" type="number" value={hours} onChange={setHours} hint="4 to 24" />
      </div>
      <p>
        Azure starts automatic Kubernetes and node updates only in this window. An update still stops the jobs on each node it replaces.
        {window && " Without a window, Azure can do that at any time."}
      </p>
    </ActionForm>
  );
}

function TierForm(props: FormProps) {
  const [tier, setTier] = useState(props.snapshot.cluster.tier);
  return (
    <ActionForm {...props} action={{ action: "set-tier", tier }} label="Save tier" busyLabel="Asking Azure…" changed={tier !== props.snapshot.cluster.tier}>
      <SelectField label="Tier" help="tier" value={tier} onChange={setTier} options={options(TIERS)} />
      <p>Free has no uptime guarantee. Standard adds one for the control plane and costs extra for every hour the cluster exists. Nodes cost the same on both.</p>
    </ActionForm>
  );
}

function AutoscalerForm(props: FormProps) {
  const now = props.snapshot.cluster.autoscaler;
  const [unneeded, setUnneeded] = useState(String(now.unneededMinutes));
  const [afterAdd, setAfterAdd] = useState(String(now.afterAddMinutes));
  const [share, setShare] = useState(String(Math.round(now.threshold * 100)));
  const next = { unneededMinutes: toNumber(unneeded), afterAddMinutes: toNumber(afterAdd), threshold: toNumber(share) / 100 };
  return (
    <ActionForm
      {...props}
      action={{ action: "set-autoscaler", ...next }}
      label="Save autoscaling"
      busyLabel="Asking Azure…"
      changed={next.unneededMinutes !== now.unneededMinutes || next.afterAddMinutes !== now.afterAddMinutes || next.threshold !== now.threshold}
    >
      <div className="flex flex-wrap gap-3">
        <TextField label="Remove after (minutes)" help="unneeded" className="w-52" type="number" value={unneeded} onChange={setUnneeded} hint="How long a node must be mostly empty." />
        <TextField label="Pause after adding (minutes)" help="afterAdd" className="w-52" type="number" value={afterAdd} onChange={setAfterAdd} hint="No node is removed in this time." />
        <TextField label="Mostly empty below (%)" help="threshold" className="w-52" type="number" value={share} onChange={setShare} hint="Share of CPU and memory reserved." />
      </div>
    </ActionForm>
  );
}

/** The settings of the cluster itself. */
export function AksCluster(props: ManageProps) {
  const { cluster } = props.snapshot;
  const [details, setDetails] = useState<AksDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { pending } = props;
  useEffect(() => {
    // Read again after each change, not while one is being made.
    if (pending !== null) return;
    let cancelled = false;
    call<AksDetails>(`${AKS_API}/manage`).then(
      (d) => {
        if (cancelled) return;
        setDetails(d);
        setError(null);
      },
      (err: unknown) => !cancelled && setError(message(err)),
    );
    return () => {
      cancelled = true;
    };
  }, [pending]);
  const w = details?.window;
  const auto = cluster.autoscaler;
  const autoscaled = cluster.pools.filter((p) => p.autoscale).map((p) => p.name);
  const updates = cluster.upgradeChannel !== "none" || cluster.nodeOsChannel !== "None";
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold text-(--text-primary)">Cluster settings</h2>
      {error && <p className="text-xs text-(--danger)">Could not read the available versions and the update window: {error}</p>}
      <ul className="divide-y divide-(--border-hairline) rounded-xl border border-(--border-hairline) bg-(--bg-elevated) shadow-sm">
        {cluster.running ? (
          <Row title="Power" help="power" value="Running" button="Stop cluster" danger>
            {(close) => (
              <ActionForm {...props} action={{ action: "stop" }} label={`Stop ${cluster.cluster}`} busyLabel="Asking Azure…" danger onClose={close}>
                <p>Every node is shut down, so you stop paying for them. Your settings are kept.</p>
              </ActionForm>
            )}
          </Row>
        ) : (
          <li className="space-y-2 px-5 py-4">
            <Title help="power">Power</Title>
            <p className="text-sm text-(--text-primary)">{cluster.provisioning === "Succeeded" ? "Stopped" : cluster.provisioning}</p>
            <StartButton {...props} />
          </li>
        )}
        <Row
          title="Kubernetes version"
          help="version"
          value={<span className={mono}>{cluster.version ?? "Unknown"}</span>}
          note={!details ? "Checking for newer versions…" : details.upgrades.length ? `${details.upgrades[0]} is available.` : "This is the newest version available here."}
          button="Upgrade"
          disabled={!details?.upgrades.length}
        >
          {(close) => <UpgradeForm {...props} upgrades={details?.upgrades ?? []} onClose={close} />}
        </Row>
        <Row
          title="Automatic updates"
          help="autoUpdates"
          value={`Kubernetes: ${(CHANNEL_TEXT[cluster.upgradeChannel] ?? cluster.upgradeChannel).toLowerCase()}. Node system: ${(NODE_OS_TEXT[cluster.nodeOsChannel] ?? cluster.nodeOsChannel).toLowerCase()}.`}
        >
          {(close) => <UpdatesForm {...props} onClose={close} />}
        </Row>
        <Row
          title="Update window"
          help="updateWindow"
          value={!details ? "Reading…" : w ? `${w.day}s from ${w.start} (UTC${w.utcOffset}) for ${w.hours} hours` : "None"}
          note={details && !w && updates ? <span className="text-(--warn)">Azure can replace a node at any time, which stops the jobs running on it.</span> : undefined}
          button={w ? "Change" : "Set a window"}
          disabled={!details}
        >
          {(close) => <WindowForm {...props} window={w ?? null} onClose={close} />}
        </Row>
        <Row
          title="Autoscaling"
          help="autoscaling"
          value={autoscaled.length ? `On for ${autoscaled.join(", ")}` : "Off for every pool"}
          note={`Removes a node that is under ${Math.round(auto.threshold * 100)}% reserved for ${auto.unneededMinutes} minutes. Turn it on for a pool on the Nodes tab.`}
        >
          {(close) => <AutoscalerForm {...props} onClose={close} />}
        </Row>
        <Row title="Tier" help="tier" value={cluster.tier}>
          {(close) => <TierForm {...props} onClose={close} />}
        </Row>
      </ul>
    </section>
  );
}

function StartButton({ snapshot, pending, manage }: ManageProps) {
  const [failure, setFailure] = useState<string | null>(null);
  const settled = snapshot.cluster.provisioning === "Succeeded" || snapshot.cluster.provisioning === "Failed";
  return (
    <>
      <button type="button" disabled={pending !== null || !settled} onClick={() => void manage({ action: "start" }, "start:").then(setFailure)} className={primaryButton}>
        {pending === "start:" ? "Asking Azure…" : "Start cluster"}
      </button>
      <p className="text-xs text-(--text-muted)">Starting takes a few minutes. Runner sets that were paused stay paused until you resume them.</p>
      {failure && <p role="alert" className="text-xs text-(--danger)">{failure}</p>}
    </>
  );
}
