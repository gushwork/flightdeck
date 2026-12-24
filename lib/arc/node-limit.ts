/**
 * Pure: a runner limit for one node. ARC has no such setting, so the spaces above the limit are held by idle
 * placeholder pods the size of a runner. They go ahead of new runners in the queue but never push one out, so running
 * jobs are safe, and if a node is replaced the limit stops applying instead of blocking runners.
 */
import type { Resources } from "./types";

export const LIMIT_NAMESPACE = "flightdeck-limits";
/** On the placeholders and their Deployment; the value is the node's name. */
export const LIMIT_LABEL = "flightdeck.dev/limited-node";
export const LIMIT_ANNOTATION = "flightdeck.dev/max-runners";
const PRIORITY_CLASS = "flightdeck-runner-limit";
const PLACEHOLDER_IMAGE = "mcr.microsoft.com/oss/v2/kubernetes/pause:3.10.2";
/** Kubernetes adds these taints itself, for example while a node is paused or restarting. */
const OWN_TAINT = "node.kubernetes.io/";

export interface Taint {
  key: string;
  value?: string;
  effect: string;
}

export interface LimitDeployment {
  metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  spec: { replicas?: number; template: { spec: { containers: { resources?: { requests?: { cpu?: string; memory?: string } } }[] } } };
}

export const heldSpaces = (total: number, max: number) => Math.max(0, total - max);

export const limitName = (node: string) => `limit-${node}`;

export const limitPath = (node: string) => `/apis/apps/v1/namespaces/${LIMIT_NAMESPACE}/deployments/${limitName(node)}`;

export function limitError(max: number, total: number): string | null {
  if (total < 1) return "There is no runner size to count with yet. Create a runner set first.";
  return Number.isInteger(max) && max >= 0 && max <= total ? null : `Use a whole number from 0 to ${total}, the most this node can hold.`;
}

/** What the limit needs in the cluster, in the order to apply it. */
export function limitObjects(node: { name: string; taints: Taint[] }, slot: Resources, max: number, total: number): { path: string; body: unknown }[] {
  const labels = { [LIMIT_LABEL]: node.name };
  const size = { cpu: `${slot.cpu}m`, memory: String(slot.memory) };
  return [
    { path: `/api/v1/namespaces/${LIMIT_NAMESPACE}`, body: { apiVersion: "v1", kind: "Namespace", metadata: { name: LIMIT_NAMESPACE } } },
    {
      path: `/apis/scheduling.k8s.io/v1/priorityclasses/${PRIORITY_CLASS}`,
      body: {
        apiVersion: "scheduling.k8s.io/v1",
        kind: "PriorityClass",
        metadata: { name: PRIORITY_CLASS },
        value: 1000,
        preemptionPolicy: "Never",
        globalDefault: false,
        description: "Holds back space on a node with a runner limit, without stopping running jobs.",
      },
    },
    {
      path: limitPath(node.name),
      body: {
        apiVersion: "apps/v1",
        kind: "Deployment",
        metadata: { name: limitName(node.name), namespace: LIMIT_NAMESPACE, labels, annotations: { [LIMIT_ANNOTATION]: String(max) } },
        spec: {
          replicas: heldSpaces(total, max),
          revisionHistoryLimit: 0,
          // A new runner size must free the old spaces first, or both would be held at once.
          strategy: { type: "Recreate" },
          selector: { matchLabels: labels },
          template: {
            metadata: { labels },
            spec: {
              priorityClassName: PRIORITY_CLASS,
              nodeSelector: { "kubernetes.io/hostname": node.name },
              // Not Kubernetes' own taints: a placeholder that returns to a draining node would hold up its update.
              tolerations: node.taints.filter((t) => !t.key.startsWith(OWN_TAINT)).map((t) => ({ key: t.key, operator: "Exists", effect: t.effect })),
              terminationGracePeriodSeconds: 0,
              automountServiceAccountToken: false,
              enableServiceLinks: false,
              securityContext: { runAsNonRoot: true, runAsUser: 65535, seccompProfile: { type: "RuntimeDefault" } },
              containers: [
                {
                  name: "placeholder",
                  image: PLACEHOLDER_IMAGE,
                  resources: { requests: size, limits: { memory: size.memory } },
                  securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
                },
              ],
            },
          },
        },
      },
    },
  ];
}
