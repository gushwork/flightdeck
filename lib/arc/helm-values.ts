/** Pure: a live runner set → the Helm values that describe it, so the values file can be brought up to date. */
import { stringify } from "yaml";
import { resumePatch, PAUSED_ANNOTATION, type KubeRunnerSet } from "./parse";

export function helmValues(set: KubeRunnerSet): string {
  const { spec, metadata } = set;
  // A pause is temporary, so the values keep the limits from before it.
  const limits = resumePatch(metadata.annotations?.[PAUSED_ANNOTATION])?.spec ?? { minRunners: spec.minRunners ?? 0, maxRunners: spec.maxRunners ?? null };
  const pod: Record<string, unknown> = { ...spec.template?.spec };
  // The chart fills these in itself.
  if (pod.restartPolicy === "Never") delete pod.restartPolicy;
  if (pod.serviceAccountName === `${metadata.name}-gha-rs-no-permission`) delete pod.serviceAccountName;
  return stringify({
    githubConfigUrl: spec.githubConfigUrl,
    githubConfigSecret: spec.githubConfigSecret,
    ...(spec.runnerScaleSetLabels?.length && { scaleSetLabels: spec.runnerScaleSetLabels }),
    minRunners: limits.minRunners,
    ...(limits.maxRunners !== null && { maxRunners: limits.maxRunners }),
    template: { ...(spec.template?.metadata && { metadata: spec.template.metadata }), spec: pod },
  });
}
