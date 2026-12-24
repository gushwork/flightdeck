"use client";

import { useState } from "react";
import type { ArcNode } from "@/lib/arc/types";
import { AksCapacity } from "./aks-capacity";
import { ActionForm, TextField, toNumber, type ManageProps } from "./aks-fields";
import { Explained } from "./aks-info";
import { AksPools } from "./aks-pools";
import { dangerButton, secondaryButton } from "./runner-ui";

type Panel = "limit" | "pause" | "restart" | "remove";

function LimitForm({ node, onClose, ...props }: ManageProps & { node: ArcNode; onClose: () => void }) {
  const [text, setText] = useState(String(node.limit?.max ?? node.total));
  const max = toNumber(text);
  const over = node.runners.length - max;
  const clearKey = `clear-limit:${node.name}`;
  return (
    <ActionForm
      {...props}
      action={{ action: "set-limit", node: node.name, max }}
      target={node.name}
      label="Save limit"
      busyLabel="Saving…"
      changed={max !== node.limit?.max || node.limit?.stale === true}
      onClose={onClose}
      extra={
        node.limit && (
          <button type="button" disabled={props.pending !== null} onClick={() => void props.manage({ action: "clear-limit", node: node.name }, clearKey).then((error) => !error && onClose())} className={secondaryButton}>
            {props.pending === clearKey ? "Removing…" : "Remove limit"}
          </button>
        )
      }
    >
      <TextField label="Most runners on this node" help="limitNode" className="w-48" type="number" value={text} onChange={setText} hint={`It can hold ${node.total}, counted in runners of ${props.snapshot.slot?.set ?? "a set"}.`} />
      <p>
        Flightdeck holds back the rest of the space with idle placeholders, so new runners go to another node or wait.
        {over > 0 && ` ${over} of the runners here now ${over === 1 ? "is" : "are"} over this limit. No job is stopped: the space is taken as they finish.`}
        {node.limit && " Autoscaling does not remove a node with a limit."}
      </p>
    </ActionForm>
  );
}

function NodeControls({ node, number, ...props }: ManageProps & { node: ArcNode; number: number }) {
  const [panel, setPanel] = useState<Panel | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const { snapshot, pending, manage } = props;
  const resumeKey = `resume-node:${node.name}`;
  const form = { ...props, target: node.name, onClose: () => setPanel(null) };
  const open = (next: Panel) => setPanel(panel === next ? null : next);
  return (
    <div className="space-y-3 pt-1">
      {node.limit?.stale && panel !== "limit" && (
        <p className="rounded-lg bg-(--warn-muted) px-3 py-2 text-xs text-(--text-primary)">
          The runner size or the space on this node changed since its limit of {node.limit.max} was saved. Open Change limit and save it again.
        </p>
      )}
      <div className="flex flex-wrap gap-x-3 gap-y-2">
        <Explained help="limitNode" label={`the runner limit of node ${number}`}>
          <button type="button" aria-expanded={panel === "limit"} disabled={!snapshot.slot} onClick={() => open("limit")} className={secondaryButton}>
            {node.limit ? "Change limit" : "Limit runners"}
          </button>
        </Explained>
        <Explained help="pauseNode" label={`pausing node ${number}`}>
          {node.paused ? (
            <button type="button" disabled={pending !== null} onClick={() => void manage({ action: "resume-node", node: node.name }, resumeKey).then(setFailure)} className={secondaryButton}>
              {pending === resumeKey ? "Resuming…" : "Resume node"}
            </button>
          ) : (
            <button type="button" aria-expanded={panel === "pause"} onClick={() => open("pause")} className={secondaryButton}>
              Pause node
            </button>
          )}
        </Explained>
        <Explained help="restartNode" label={`restarting node ${number}`}>
          <button type="button" aria-expanded={panel === "restart"} onClick={() => open("restart")} className={secondaryButton}>
            Restart
          </button>
        </Explained>
        <Explained help="removeNode" label={`removing node ${number}`}>
          <button type="button" aria-expanded={panel === "remove"} onClick={() => open("remove")} className={dangerButton}>
            Remove
          </button>
        </Explained>
      </div>
      {failure && <p role="alert" className="text-xs text-(--danger)">{failure}</p>}
      {panel === "limit" && <LimitForm {...props} node={node} onClose={form.onClose} />}
      {panel === "pause" && !node.paused && (
        <ActionForm {...form} action={{ action: "pause-node", node: node.name }} label={`Pause node ${number}`} busyLabel="Pausing…">
          <p>Running jobs here finish normally. No new runner starts here until you resume it.</p>
        </ActionForm>
      )}
      {panel === "restart" && (
        <ActionForm {...form} action={{ action: "restart-node", node: node.name }} label={`Restart node ${number}`} busyLabel="Restarting…" danger>
          <p>Azure restarts this virtual machine, which takes a few minutes. The node stays paused, so resume it afterwards.</p>
        </ActionForm>
      )}
      {panel === "remove" && (
        <ActionForm {...form} action={{ action: "remove-node", node: node.name }} label={`Remove node ${number}`} busyLabel="Removing…" danger>
          <p>Azure deletes this virtual machine and the pool gets one node smaller. To go back, scale the pool up again.</p>
        </ActionForm>
      )}
    </div>
  );
}

/** Every node with its own controls, then the pools they belong to. */
export function AksNodes(props: ManageProps) {
  const { snapshot, pending, manage } = props;
  return (
    <div className="space-y-6">
      {snapshot.nodes.length > 0 && <AksCapacity snapshot={snapshot} controls={(node, i) => <NodeControls {...props} node={node} number={i + 1} />} />}
      {snapshot.leftoverLimits.map((node) => (
        <div key={node} className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-(--warn-muted) px-4 py-3 text-xs text-(--text-secondary)">
          <p>A runner limit is still saved for {node}, which is no longer in the cluster.</p>
          <button type="button" disabled={pending !== null} onClick={() => void manage({ action: "clear-limit", node }, `clear-limit:${node}`)} className={secondaryButton}>
            Remove limit
          </button>
        </div>
      ))}
      <AksPools {...props} />
    </div>
  );
}
