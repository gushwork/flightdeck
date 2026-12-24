/**
 * Server-only: talks to the AKS cluster's API with your `az login` identity. The sign-in token stays in memory;
 * nothing is written to disk and no kubectl is needed.
 */
import { request } from "https";
import { parse } from "yaml";
import { invalidateMemo, memoize } from "@/lib/github/client";
import { run } from "@/lib/runner/exec";
import { azHint } from "@/lib/runner/nsg";
import type { AksCluster, AksClusterOption, AksPool, AksTarget } from "./types";

/** Microsoft's fixed application ID for signing in to any AKS cluster. */
const AKS_SIGN_IN_APP = "6dae42f8-4368-4678-94ff-3960e28e3630";
const AZ_TIMEOUT_MS = 60_000;
const API_TIMEOUT_MS = 15_000;
const CONNECTION_TTL_MS = 60 * 60_000;
/** Azure sign-in tokens last at least an hour; a 401 drops this one early. */
const TOKEN_TTL_MS = 30 * 60_000;
const CLUSTER_TTL_MS = 30_000;
const PREFIX = "aks:";

export class KubeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function azText(args: string[]): Promise<string> {
  try {
    return await run("az", [...args, "--only-show-errors"], AZ_TIMEOUT_MS);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const hint = /AuthorizationFailed|does not have authorization|\bForbidden\b/i.test(detail)
      ? "Your az login user cannot read this cluster in Azure."
      : azHint(detail);
    throw new Error(`az ${args.slice(0, 2).join(" ")} failed: ${detail}${hint ? ` ${hint}` : ""}`);
  }
}

export const azJson = async <T>(args: string[]): Promise<T> => JSON.parse(await azText([...args, "-o", "json"])) as T;

export async function listClusters(): Promise<AksClusterOption[]> {
  return azJson<AksClusterOption[]>([
    "aks", "list", "--query", "[].{cluster:name,resourceGroup:resourceGroup,location:location}",
  ]);
}

interface AzPool {
  name: string;
  mode?: string;
  vmSize?: string;
  count?: number | null;
  enableAutoScaling?: boolean | null;
  minCount?: number | null;
  maxCount?: number | null;
  maxPods?: number | null;
  osDiskSizeGb?: number | null;
  scaleSetPriority?: string | null;
  nodeLabels?: Record<string, string> | null;
  nodeTaints?: string[] | null;
  currentOrchestratorVersion?: string | null;
  nodeImageVersion?: string | null;
  provisioningState?: string;
  upgradeSettings?: { maxSurge?: string | null; drainTimeoutInMinutes?: number | null } | null;
}

interface AzCluster {
  location: string;
  currentKubernetesVersion?: string | null;
  provisioningState: string;
  powerState?: { code?: string } | null;
  sku?: { tier?: string } | null;
  autoUpgradeProfile?: { upgradeChannel?: string | null; nodeOsUpgradeChannel?: string | null } | null;
  autoScalerProfile?: { scaleDownUnneededTime?: string; scaleDownDelayAfterAdd?: string; scaleDownUtilizationThreshold?: string } | null;
  agentPoolProfiles?: AzPool[] | null;
}

const toPool = (p: AzPool): AksPool => ({
  name: p.name,
  mode: p.mode ?? "User",
  size: p.vmSize ?? "",
  count: p.count ?? 0,
  autoscale: p.enableAutoScaling ? { min: p.minCount ?? 0, max: p.maxCount ?? 0 } : null,
  spot: p.scaleSetPriority === "Spot",
  maxPods: p.maxPods ?? null,
  diskGb: p.osDiskSizeGb ?? null,
  labels: p.nodeLabels ?? {},
  taints: p.nodeTaints ?? [],
  version: p.currentOrchestratorVersion ?? null,
  image: p.nodeImageVersion ?? null,
  provisioning: p.provisioningState ?? "Succeeded",
  maxSurge: p.upgradeSettings?.maxSurge ?? null,
  drainMinutes: p.upgradeSettings?.drainTimeoutInMinutes ?? null,
});

/** "10m" or "1h" → minutes. */
const minutes = (text: string | undefined, fallback: number) => {
  const m = /^(\d+)([mh])$/.exec(text ?? "");
  return m ? Number(m[1]) * (m[2] === "h" ? 60 : 1) : fallback;
};

/** States in which Azure says "Running" but the cluster has no API to call. */
const NO_API = ["Creating", "Starting", "Stopping", "Deleting"];

/** Azure's defaults for autoscaling are 10 minutes, 10 minutes and half. */
export function toCluster(t: AksTarget, c: AzCluster): AksCluster {
  const pools = (c.agentPoolProfiles ?? []).map(toPool);
  return {
    ...t,
    location: c.location,
    version: c.currentKubernetesVersion ?? null,
    provisioning: c.provisioningState,
    running: c.powerState?.code === "Running" && !NO_API.includes(c.provisioningState) && c.provisioningState !== "Failed",
    nodeSize: pools[0]?.size || null,
    tier: c.sku?.tier ?? "Free",
    upgradeChannel: c.autoUpgradeProfile?.upgradeChannel ?? "none",
    nodeOsChannel: c.autoUpgradeProfile?.nodeOsUpgradeChannel ?? "None",
    autoscaler: {
      unneededMinutes: minutes(c.autoScalerProfile?.scaleDownUnneededTime, 10),
      afterAddMinutes: minutes(c.autoScalerProfile?.scaleDownDelayAfterAdd, 10),
      threshold: Number(c.autoScalerProfile?.scaleDownUtilizationThreshold ?? 0.5),
    },
    pools,
  };
}

const CLUSTER_KEY = `${PREFIX}cluster:`;

/** Read the cluster from Azure again next time, for example after a change. */
export const forgetCluster = () => invalidateMemo(CLUSTER_KEY);

export function describeCluster(t: AksTarget): Promise<AksCluster> {
  return memoize(`${CLUSTER_KEY}${t.resourceGroup}/${t.cluster}`, CLUSTER_TTL_MS, async () =>
    toCluster(t, await azJson<AzCluster>(["aks", "show", "-g", t.resourceGroup, "-n", t.cluster])),
  );
}

interface Kubeconfig {
  clusters: { cluster: { server: string; "certificate-authority-data": string } }[];
  users: { user: { exec?: unknown } }[];
}

function connection(t: AksTarget): Promise<{ server: string; ca: Buffer }> {
  return memoize(`${PREFIX}connection:${t.resourceGroup}/${t.cluster}`, CONNECTION_TTL_MS, async () => {
    const config = parse(await azText(["aks", "get-credentials", "-g", t.resourceGroup, "-n", t.cluster, "--file", "-"])) as Kubeconfig;
    if (!config.users[0]?.user.exec) {
      throw new Error("This cluster does not use Azure sign-in. Turn on Microsoft Entra authentication with Azure RBAC, then retry.");
    }
    const { cluster } = config.clusters[0];
    return { server: cluster.server, ca: Buffer.from(cluster["certificate-authority-data"], "base64") };
  });
}

const signIn = () =>
  memoize(`${PREFIX}token`, TOKEN_TTL_MS, async () => {
    const { accessToken } = await azJson<{ accessToken: string }>(["account", "get-access-token", "--resource", AKS_SIGN_IN_APP]);
    return accessToken;
  });

const BODY_TYPE: Partial<Record<NonNullable<KubeRequest["method"]>, string>> = {
  PATCH: "application/merge-patch+json",
  APPLY: "application/apply-patch+yaml",
};

interface KubeRequest {
  /** APPLY = server-side apply: creates the object, or updates it, on behalf of the `fieldManager` in the URL. */
  method?: "GET" | "POST" | "PATCH" | "APPLY" | "DELETE";
  body?: unknown;
  /** Ask for names and labels only, so the API never sends the object's contents. */
  metadataOnly?: boolean;
}

function send(url: URL, ca: Buffer, token: string, options: KubeRequest): Promise<{ status: number; text: string }> {
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: options.method === "APPLY" ? "PATCH" : (options.method ?? "GET"),
        ca,
        timeout: API_TIMEOUT_MS,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: options.metadataOnly ? "application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1" : "application/json, */*",
          ...(body && { "Content-Type": BODY_TYPE[options.method ?? "GET"] ?? "application/json", "Content-Length": Buffer.byteLength(body) }),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("The cluster did not answer in time. Check your internet connection or VPN.")));
    req.on("error", reject);
    req.end(body);
  });
}

function failure(status: number, text: string): KubeError {
  let detail = text.slice(0, 300);
  try {
    detail = (JSON.parse(text) as { message?: string }).message ?? detail;
  } catch {
    // Not a Kubernetes status object.
  }
  if (status === 403) {
    detail += ". Your Azure user needs the role Azure Kubernetes Service RBAC Cluster Admin on this cluster; a new role can take a few minutes to apply.";
  }
  return new KubeError(status, `Cluster: ${detail || `HTTP ${status}`}`);
}

/** The answer as plain text, which is how pod logs come. */
export async function kubeText(t: AksTarget, path: string, options: KubeRequest = {}): Promise<string> {
  const { server, ca } = await connection(t);
  const url = new URL(path, server);
  let res = await send(url, ca, await signIn(), options);
  if (res.status === 401) {
    invalidateMemo(`${PREFIX}token`);
    res = await send(url, ca, await signIn(), options);
  }
  if (res.status < 200 || res.status > 299) throw failure(res.status, res.text);
  return res.text;
}

export async function kube<T>(t: AksTarget, path: string, options?: KubeRequest): Promise<T> {
  return JSON.parse(await kubeText(t, path, options)) as T;
}

/** null when the object or its whole resource type does not exist. */
export async function kubeOrNull<T>(t: AksTarget, path: string, options?: KubeRequest): Promise<T | null> {
  return kube<T>(t, path, options).catch((err: unknown) => {
    if (err instanceof KubeError && err.status === 404) return null;
    throw err;
  });
}
