"use client";

import { useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import { containsIp, ipToInt, parseCidr } from "@/lib/vpc/cidr";
import { KIND_LABEL } from "@/lib/vpc/resources";
import {
  testTraffic,
  trafficEndpoints,
  type ConsideredRule,
  type StepVerdict,
  type TrafficEndpoint,
  type TrafficProtocol,
  type TrafficSide,
  type TrafficStep,
} from "@/lib/vpc/traffic";
import type { VpcDetail } from "@/lib/vpc/types";
import { Card, Chip, CopyButton, EmptyState, SectionTitle, focusRing, inputClass, mono, type Tone } from "./ui";

interface Props {
  vpc: VpcDetail;
  region: string;
  /** Resource key to preselect as the destination (from the resource drawer). */
  initialTo?: string;
}

type Mode = "resource" | "internet";

interface SideState {
  mode: Mode;
  key: string;
  subnetId: string;
  ip: string;
}

const TONE: Record<StepVerdict, Tone> = { allow: "success", deny: "danger", maybe: "warn", skip: "muted" };

const PANEL: Record<Tone, string> = {
  success: "border-(--success)/30 bg-(--success-muted)",
  accent: "border-(--accent)/30 bg-(--accent-muted)",
  warn: "border-(--warn)/30 bg-(--warn-muted)",
  danger: "border-(--danger)/30 bg-(--danger-muted)",
  muted: "border-(--border) bg-(--bg-inset)",
};

const PANEL_TEXT: Record<Tone, string> = {
  success: "text-(--success)",
  accent: "text-(--accent)",
  warn: "text-(--warn)",
  danger: "text-(--danger)",
  muted: "text-(--text-muted)",
};

/** Short labels so six steps fit on one row; the full label is the tooltip. */
const SHORT_LABEL: Record<TrafficStep["id"], string> = {
  "src-sg": "Source SG",
  "src-acl": "Source NACL",
  route: "Route",
  "dst-acl": "Dest NACL",
  "dst-sg": "Dest SG",
  return: "Reply path",
};

const VERDICT_WORD: Record<StepVerdict, string> = { allow: "pass", deny: "blocked", maybe: "unsure", skip: "n/a" };

const OUTCOME_LABEL = { allow: "Connects", deny: "Blocked", maybe: "Probably connects" } as const;

const COMMON_PORTS: { label: string; protocol: TrafficProtocol; port: number }[] = [
  { label: "HTTPS", protocol: "TCP", port: 443 },
  { label: "HTTP", protocol: "TCP", port: 80 },
  { label: "SSH", protocol: "TCP", port: 22 },
  { label: "Postgres", protocol: "TCP", port: 5432 },
  { label: "MySQL", protocol: "TCP", port: 3306 },
  { label: "Redis", protocol: "TCP", port: 6379 },
  { label: "DNS", protocol: "UDP", port: 53 },
  { label: "Ping", protocol: "ICMP", port: 0 },
];

const RULE_OUTCOME: Record<ConsideredRule["outcome"], { label: string; tone: Tone }> = {
  decides: { label: "decides", tone: "accent" },
  allows: { label: "allows", tone: "success" },
  maybe: { label: "can't tell", tone: "warn" },
  "no-match": { label: "no match", tone: "muted" },
  "not-reached": { label: "not reached", tone: "muted" },
  skipped: { label: "skipped", tone: "muted" },
};

function pickDefaults(endpoints: TrafficEndpoint[], initialTo?: string): { from: SideState; to: SideState } {
  const side = (e: TrafficEndpoint | undefined, fallbackIp: string): SideState =>
    e
      ? { mode: "resource", key: e.key, subnetId: e.subnetIds[0], ip: fallbackIp }
      : { mode: "internet", key: "", subnetId: "", ip: fallbackIp };
  const preset = endpoints.find((e) => e.key === initialTo);
  const to =
    preset ??
    endpoints.find((e) => e.kind === "database" || e.kind === "cache") ??
    endpoints.find((e) => e.kind === "load-balancer") ??
    endpoints[1];
  const from =
    endpoints.find((e) => e !== to && ["instance", "container", "lambda"].includes(e.kind)) ?? endpoints.find((e) => e !== to);
  if (preset && preset.kind === "load-balancer" && !preset.internalLb) {
    // Internet-facing load balancers are reached from outside: start with the internet as the source.
    return { from: side(undefined, "203.0.113.10"), to: side(preset, "8.8.8.8") };
  }
  return { from: side(from, "203.0.113.10"), to: side(to, "8.8.8.8") };
}

function Step({ step, dim }: { step: TrafficStep; dim: boolean }) {
  const tone = TONE[step.verdict];
  return (
    <div
      className={cn(
        "vpc-pop min-w-32 flex-1 rounded-xl border px-3 py-2 transition-opacity",
        PANEL[tone],
        dim && "opacity-45",
      )}
      title={dim ? `${step.label}: not reached, the packet was stopped earlier` : `${step.label}: ${step.summary}`}
    >
      <p className={cn("flex items-center justify-between gap-2 text-[10px] font-semibold uppercase tracking-wide", PANEL_TEXT[tone])}>
        <span className="truncate">{SHORT_LABEL[step.id]}</span>
        <span className="shrink-0 font-medium normal-case tracking-normal">{dim ? "not reached" : VERDICT_WORD[step.verdict]}</span>
      </p>
      <p className={`mt-0.5 truncate text-xs text-(--text-primary) ${mono}`}>
        {step.summary}
      </p>
    </div>
  );
}

function Arrow({ live }: { live: boolean }) {
  return live ? (
    <div className="vpc-flow w-4 shrink-0 self-center" aria-hidden />
  ) : (
    <div className="h-0.5 w-4 shrink-0 self-center bg-(--border)" aria-hidden />
  );
}

function SideControls({
  title,
  state,
  onChange,
  endpoints,
  otherMode,
}: {
  title: string;
  state: SideState;
  onChange: (next: SideState) => void;
  endpoints: TrafficEndpoint[];
  otherMode: Mode;
}) {
  const endpoint = endpoints.find((e) => e.key === state.key);
  const byKind = useMemo(() => {
    const m = new Map<string, TrafficEndpoint[]>();
    for (const e of endpoints) m.set(KIND_LABEL[e.kind], [...(m.get(KIND_LABEL[e.kind]) ?? []), e]);
    return [...m.entries()];
  }, [endpoints]);
  const ipInvalid = state.mode === "internet" && ipToInt(state.ip) === null;

  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-(--text-muted)">{title}</legend>
      <div role="radiogroup" aria-label={`${title} type`} className="inline-flex rounded-lg border border-(--border) bg-(--bg-inset) p-0.5">
        {(["resource", "internet"] as const).map((m) => {
          const disabled = m === "internet" && otherMode === "internet";
          return (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={state.mode === m}
              disabled={disabled || (m === "resource" && endpoints.length === 0)}
              title={disabled ? "One side has to be inside this VPC" : undefined}
              onClick={() => onChange({ ...state, mode: m })}
              className={cn(
                "rounded-lg px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-40",
                focusRing,
                state.mode === m ? "bg-(--bg-elevated) text-(--text-primary) shadow-sm" : "text-(--text-muted) hover:text-(--text-primary)",
              )}
            >
              {m === "resource" ? "In this VPC" : "Internet address"}
            </button>
          );
        })}
      </div>
      {state.mode === "resource" ? (
        <div className="flex flex-wrap gap-2">
          <select
            aria-label={`${title} resource`}
            value={state.key}
            onChange={(e) => {
              const next = endpoints.find((x) => x.key === e.target.value);
              onChange({ ...state, key: e.target.value, subnetId: next?.subnetIds[0] ?? "" });
            }}
            className={`${inputClass} w-64 max-w-full`}
          >
            {byKind.map(([kind, items]) => (
              <optgroup key={kind} label={kind}>
                {items.map((e) => (
                  <option key={e.key} value={e.key}>
                    {e.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          {endpoint && endpoint.subnetIds.length > 1 && (
            <select
              aria-label={`${title} subnet`}
              value={state.subnetId}
              onChange={(e) => onChange({ ...state, subnetId: e.target.value })}
              className={`${inputClass} w-44`}
              title="This resource sits in several subnets; each can have different rules"
            >
              {endpoint.subnetIds.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          )}
        </div>
      ) : (
        <input
          aria-label={`${title} IPv4 address`}
          value={state.ip}
          onChange={(e) => onChange({ ...state, ip: e.target.value })}
          spellCheck={false}
          aria-invalid={ipInvalid}
          className={cn(inputClass, mono, "block w-48", ipInvalid && "border-(--danger)/50")}
        />
      )}
      {endpoint && state.mode === "resource" && (
        <p className={`text-[11px] text-(--text-muted) ${mono}`}>
          {endpoint.addresses[state.subnetId]?.ip ?? "address unknown — using the subnet range"}
          {endpoint.addresses[state.subnetId]?.publicIp ? ` · public ${endpoint.addresses[state.subnetId]?.publicIp}` : ""}
          {endpoint.securityGroupIds.length ? ` · ${endpoint.securityGroupIds.join(", ")}` : " · no security groups"}
        </p>
      )}
    </fieldset>
  );
}

export function TrafficTester({ vpc, region, initialTo }: Props) {
  const endpoints = useMemo(() => trafficEndpoints(vpc), [vpc]);
  const [defaults] = useState(() => pickDefaults(endpoints, initialTo));
  const [from, setFrom] = useState<SideState>(defaults.from);
  const [to, setTo] = useState<SideState>(defaults.to);
  const [protocol, setProtocol] = useState<TrafficProtocol>("TCP");
  const [portText, setPortText] = useState(() => {
    const dest = endpoints.find((e) => e.key === defaults.to.key);
    return String(dest?.ports[0] ?? 443);
  });

  const toSide = (s: SideState): TrafficSide | null => {
    if (s.mode === "internet") return { kind: "internet", ip: s.ip.trim() };
    const endpoint = endpoints.find((e) => e.key === s.key);
    return endpoint ? { kind: "resource", endpoint, subnetId: s.subnetId || endpoint.subnetIds[0] } : null;
  };

  const port = Number(portText);
  const portInvalid = protocol !== "ICMP" && (!/^\d{1,5}$/.test(portText) || port < 0 || port > 65535);

  const result = useMemo(() => {
    const a = toSide(from);
    const b = toSide(to);
    if (!a || !b || portInvalid) return null;
    return testTraffic(vpc, { from: a, to: b, protocol, port }, region);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vpc, region, from, to, protocol, port, portInvalid, endpoints]);

  const destEndpoint = to.mode === "resource" ? endpoints.find((e) => e.key === to.key) : undefined;
  const presets = [
    ...(destEndpoint?.ports ?? []).map((p) => ({ label: `${destEndpoint?.label} :${p}`, protocol: "TCP" as const, port: p })),
    ...COMMON_PORTS,
  ].filter((p, i, all) => all.findIndex((q) => q.protocol === p.protocol && q.port === p.port) === i);

  const inVpcAddress = (s: SideState) => {
    const n = s.mode === "internet" ? ipToInt(s.ip) : null;
    return n !== null && vpc.cidrs.concat([{ cidr: vpc.cidr } as (typeof vpc.cidrs)[number]]).some((c) => {
      const p = parseCidr(c.cidr);
      return p ? containsIp(p, n) : false;
    });
  };

  const changeTo = (next: SideState) => {
    if (next.key !== to.key && next.mode === "resource") {
      const dest = endpoints.find((e) => e.key === next.key);
      if (dest?.ports[0]) {
        setProtocol("TCP");
        setPortText(String(dest.ports[0]));
      }
    }
    setTo(next);
  };

  const swap = () => {
    setFrom(to);
    setTo(from);
  };

  const blockedIndex = result?.steps.findIndex((s) => s.verdict === "deny") ?? -1;
  const outcomeTone: Tone = result ? (result.outcome === "allow" ? "success" : result.outcome === "deny" ? "danger" : "warn") : "muted";

  return (
    <Card className="space-y-4">
      <SectionTitle>Traffic tester</SectionTitle>
      <p className="-mt-2 text-xs text-(--text-muted)">
        Pick a source, a destination and a port. The tester follows the packet through security groups, network ACLs and routes — and the
        reply back — and tells you where it stops.
      </p>
      {endpoints.length === 0 && vpc.subnets.length === 0 ? (
        <EmptyState title="Nothing in this VPC to test yet" />
      ) : (
        <>
          <div className="flex flex-wrap items-start gap-4">
            <SideControls title="From" state={from} onChange={setFrom} endpoints={endpoints} otherMode={to.mode} />
            <button
              type="button"
              onClick={swap}
              aria-label="Swap source and destination"
              title="Swap source and destination"
              className={cn(
                "mt-6 rounded-lg border border-(--border) bg-(--bg-surface) px-2.5 py-1.5 text-sm text-(--text-secondary) transition-transform hover:rotate-180 hover:border-(--accent)/50 hover:text-(--accent)",
                focusRing,
              )}
            >
              ⇄
            </button>
            <SideControls title="To" state={to} onChange={changeTo} endpoints={endpoints} otherMode={from.mode} />
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <label className="text-xs text-(--text-muted)">
              Protocol
              <select
                value={protocol}
                onChange={(e) => setProtocol(e.target.value as TrafficProtocol)}
                className={`${inputClass} mt-1 block w-24`}
              >
                <option value="TCP">TCP</option>
                <option value="UDP">UDP</option>
                <option value="ICMP">ICMP</option>
              </select>
            </label>
            {protocol !== "ICMP" && (
              <label className="text-xs text-(--text-muted)">
                Port
                <input
                  value={portText}
                  onChange={(e) => setPortText(e.target.value)}
                  inputMode="numeric"
                  aria-invalid={portInvalid}
                  className={cn(inputClass, mono, "mt-1 block w-24", portInvalid && "border-(--danger)/50")}
                />
              </label>
            )}
            <div className="flex flex-wrap gap-1.5">
              {presets.map((p) => {
                const active = protocol === p.protocol && (p.protocol === "ICMP" || port === p.port);
                return (
                  <button
                    key={`${p.protocol}-${p.port}`}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setProtocol(p.protocol);
                      setPortText(String(p.port || 443));
                    }}
                    className={cn(
                      "rounded-lg border px-2.5 py-1 text-xs transition-colors",
                      focusRing,
                      active
                        ? "border-(--accent)/40 bg-(--accent-muted) text-(--accent)"
                        : "border-(--border) bg-(--bg-surface) text-(--text-secondary) hover:border-(--accent)/50 hover:text-(--accent)",
                    )}
                  >
                    {p.label}
                    {p.protocol !== "ICMP" && !p.label.includes(":") && <span className="ml-1 text-(--text-faint)">{p.port}</span>}
                  </button>
                );
              })}
            </div>
          </div>

          {(inVpcAddress(from) || inVpcAddress(to)) && (
            <p className="text-xs text-(--warn)">
              That address is inside this VPC. Pick the resource instead (In this VPC) so its security groups are checked.
            </p>
          )}

          {portInvalid ? (
            <p className="text-xs text-(--danger)">Enter a port from 0 to 65535.</p>
          ) : !result ? (
            <p className="text-xs text-(--danger)">Enter a valid IPv4 address, e.g. 203.0.113.10.</p>
          ) : (
            <div className="space-y-3" aria-live="polite">
              {result.steps.length > 0 && (
                <div className="flex flex-wrap items-stretch gap-2">
                  {result.steps.map((s, i) => (
                    <div key={s.id} className="contents">
                      <Step step={s} dim={blockedIndex >= 0 && i > blockedIndex} />
                      <Arrow live={blockedIndex < 0 || i < blockedIndex} />
                    </div>
                  ))}
                  <div className={cn("vpc-pop min-w-32 rounded-xl border px-3 py-2", PANEL[outcomeTone])}>
                    <p className={cn("text-[10px] font-semibold uppercase tracking-wide", PANEL_TEXT[outcomeTone])}>Outcome</p>
                    <p className="mt-0.5 text-sm font-semibold text-(--text-primary)">{OUTCOME_LABEL[result.outcome]}</p>
                  </div>
                </div>
              )}
              <p className={cn("rounded-lg border px-3 py-2 text-xs font-medium", PANEL[outcomeTone], PANEL_TEXT[outcomeTone])}>
                {result.verdict}
              </p>
              {result.fix && (
                <div className="space-y-2 rounded-lg border border-(--border) bg-(--bg-inset) px-3 py-2">
                  <p className="text-xs text-(--text-secondary)">
                    <span className="font-semibold text-(--text-primary)">Suggested fix: </span>
                    {result.fix.text}
                  </p>
                  {result.fix.command && (
                    <div className="flex items-start gap-2">
                      <code className={`min-w-0 flex-1 overflow-x-auto whitespace-pre rounded-lg border border-(--border-hairline) bg-(--bg-field) px-2 py-1.5 text-[11px] text-(--text-primary) ${mono}`}>
                        {result.fix.command}
                      </code>
                      <CopyButton text={result.fix.command} />
                    </div>
                  )}
                  <p className="text-[11px] text-(--text-muted)">Flightdeck only reads this VPC. Review the command, then run it yourself.</p>
                </div>
              )}
              {result.steps.some((s) => s.considered.length > 0) && (
                <details>
                  <summary className="cursor-pointer text-xs font-medium text-(--text-secondary) hover:text-(--accent)">
                    Every rule checked, in order
                  </summary>
                  <div className="mt-2 space-y-3">
                    {result.steps
                      .filter((s) => s.considered.length > 0)
                      .map((s) => (
                        <div key={s.id}>
                          <p className="mb-1 text-[11px] font-semibold text-(--text-secondary)">{s.label}</p>
                          <ul className={`space-y-0.5 text-[11px] ${mono}`}>
                            {s.considered.map((c, i) => (
                              <li
                                key={`${c.text}-${i}`}
                                className={cn(
                                  "flex items-center justify-between gap-3 rounded-lg px-2 py-1",
                                  (c.outcome === "decides" || c.outcome === "allows") && "bg-(--accent-muted)",
                                  (c.outcome === "no-match" || c.outcome === "not-reached" || c.outcome === "skipped") && "text-(--text-muted)",
                                )}
                              >
                                <span className="min-w-0 truncate">{c.text}</span>
                                <span className="flex shrink-0 items-center gap-1.5 font-(family-name:--font-sans)">
                                  {c.note && <span className="text-(--text-muted)">{c.note}</span>}
                                  <Chip tone={RULE_OUTCOME[c.outcome].tone}>{RULE_OUTCOME[c.outcome].label}</Chip>
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                  </div>
                </details>
              )}
            </div>
          )}
        </>
      )}
    </Card>
  );
}
