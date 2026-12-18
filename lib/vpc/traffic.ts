/**
 * Traffic tester: can a packet get from A to B inside (or into / out of) a VPC?
 *
 * Follows the path AWS evaluates — source security group (outbound), source
 * network ACL (outbound), route, destination network ACL (inbound), destination
 * security group (inbound) — then the return path. Security groups are stateful
 * (replies are always allowed); network ACLs are not, so replies must pass both
 * ACLs again on the client's ephemeral port (1024–65535).
 */
import { buildResourceRows } from "@/lib/vpc/resources";
import { containsIp, contains, intToIp, ipToInt, overlaps, parseCidr, type Cidr4 } from "@/lib/vpc/cidr";
import { describeTarget, resolveRoute } from "@/lib/vpc/routing";
import type { AclEntry, ResourceKind, SgRule, VpcDetail, VpcNetworkAcl, VpcSecurityGroup, VpcSubnet } from "@/lib/vpc/types";

export type TrafficProtocol = "TCP" | "UDP" | "ICMP";

/** Ports a client picks for the reply leg; NAT gateways and load balancers use the whole range. */
export const EPHEMERAL: [number, number] = [1024, 65535];

/** Something in the VPC that can send or receive traffic. */
export interface TrafficEndpoint {
  key: string;
  label: string;
  kind: ResourceKind;
  subnetIds: string[];
  securityGroupIds: string[];
  /** Known addresses per subnet (from the instance or the owner's network interfaces). */
  addresses: Record<string, { ip?: string; publicIp?: string }>;
  /** Service port worth offering as a preset (RDS 5432, LB listener 443…). */
  ports: number[];
  /** An internal load balancer: never reachable from the internet. */
  internalLb?: boolean;
}

export type TrafficSide =
  | { kind: "resource"; endpoint: TrafficEndpoint; subnetId: string }
  | { kind: "internet"; ip: string };

export interface TrafficQuery {
  from: TrafficSide;
  to: TrafficSide;
  protocol: TrafficProtocol;
  /** Ignored for ICMP. */
  port: number;
}

export type StepVerdict = "allow" | "deny" | "maybe" | "skip";
export type StepId = "src-sg" | "src-acl" | "route" | "dst-acl" | "dst-sg" | "return";

export interface ConsideredRule {
  text: string;
  outcome: "decides" | "allows" | "maybe" | "no-match" | "not-reached" | "skipped";
  note?: string;
}

export interface TrafficStep {
  id: StepId;
  label: string;
  verdict: StepVerdict;
  /** One short line for the step box. */
  summary: string;
  /** Rules looked at, in evaluation order. */
  considered: ConsideredRule[];
}

export interface TrafficFix {
  text: string;
  /** AWS CLI command that applies the fix, when one simple call does it. */
  command?: string;
}

export interface TrafficResult {
  outcome: "allow" | "deny" | "maybe";
  blockedAt?: StepId;
  steps: TrafficStep[];
  verdict: string;
  fix?: TrafficFix;
}

// ─── Endpoints ────────────────────────────────────────────────────────────────

const TESTABLE: ResourceKind[] = ["instance", "load-balancer", "database", "cache", "container", "lambda"];

/** Whether a resources-view row can be picked in the traffic tester. */
export function isTrafficTestable(row: { kind: ResourceKind; subnetIds: string[] }): boolean {
  return TESTABLE.includes(row.kind) && row.subnetIds.length > 0;
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

function portFromEndpoint(endpoint?: string): number | undefined {
  const m = /:(\d{2,5})$/.exec(endpoint ?? "");
  return m ? Number(m[1]) : undefined;
}

/** Everything the tester can pick as a source or destination, in the resources-view order. */
export function trafficEndpoints(vpc: VpcDetail): TrafficEndpoint[] {
  return buildResourceRows(vpc)
    .filter(isTrafficTestable)
    .map((row) => {
      const addresses: TrafficEndpoint["addresses"] = {};
      const instance = row.kind === "instance" ? vpc.instances.find((i) => i.id === row.id) : undefined;
      if (instance) addresses[instance.subnetId] = { ip: instance.privateIp, publicIp: instance.publicIp };
      const lb = row.lbArn ? vpc.loadBalancers.find((l) => l.arn === row.lbArn) : undefined;
      const enis = vpc.enis.filter((e) =>
        instance
          ? e.attachedInstanceId === instance.id
          : lb
            ? e.group === `lb:${lb.name}`
            : e.kind === row.kind && row.subnetIds.includes(e.subnetId) && sameSet(e.securityGroupIds, row.securityGroupIds),
      );
      for (const e of enis) {
        if (!addresses[e.subnetId]) addresses[e.subnetId] = { ip: e.privateIps[0], publicIp: e.publicIp };
      }
      const ports = [...(lb?.listeners.map((l) => l.port) ?? []), portFromEndpoint(row.endpoint)].filter(
        (p): p is number => p !== undefined,
      );
      const subnetIds = row.subnetIds.filter((id) => vpc.subnets.some((s) => s.id === id));
      return {
        key: row.key,
        label: row.name,
        kind: row.kind,
        subnetIds,
        securityGroupIds: row.securityGroupIds,
        addresses,
        ports: [...new Set(ports)],
        internalLb: lb?.scheme === "internal",
      };
    })
    .filter((e) => e.subnetIds.length > 0);
}

// ─── Rule matching ────────────────────────────────────────────────────────────

/** Where a packet comes from or goes to, as rules see it. */
interface Party {
  label: string;
  inVpc: boolean;
  subnet?: VpcSubnet;
  /** The exact address, or the whole subnet when the owner's address is unknown. */
  addr: Cidr4;
  exact: boolean;
  publicIp?: string;
  sgIds: string[];
  /** A representative single IP for route lookups. */
  ip: string;
  internalLb?: boolean;
}

function resolveParty(vpc: VpcDetail, side: TrafficSide): Party | null {
  if (side.kind === "internet") {
    const n = ipToInt(side.ip);
    if (n === null) return null;
    return { label: side.ip, inVpc: false, addr: { base: n, prefix: 32 }, exact: true, sgIds: [], ip: side.ip };
  }
  const subnet = vpc.subnets.find((s) => s.id === side.subnetId);
  const sc = subnet && parseCidr(subnet.cidr);
  if (!subnet || !sc) return null;
  const known = side.endpoint.addresses[subnet.id];
  const n = known?.ip ? ipToInt(known.ip) : null;
  return {
    label: side.endpoint.label,
    inVpc: true,
    subnet,
    addr: n !== null ? { base: n, prefix: 32 } : sc,
    exact: n !== null,
    publicIp: known?.publicIp,
    sgIds: side.endpoint.securityGroupIds,
    ip: n !== null ? intToIp(n) : intToIp(sc.base + 4),
    internalLb: side.endpoint.internalLb,
  };
}

function portRange(text: string): [number, number] | null {
  const m = /^(\d+)(?:-(\d+))?$/.exec(text.trim());
  if (!m) return null; // "All", or ICMP type/code text
  return [Number(m[1]), Number(m[2] ?? m[1])];
}

const protoMatches = (rule: string, proto: TrafficProtocol) => rule === "All" || rule.toUpperCase() === proto;

/** Does a CIDR in a rule cover the peer? `partial` when the peer is a subnet the rule only half-covers. */
function cidrMatch(cidr: string, peer: Cidr4): "full" | "partial" | "none" | "ipv6" {
  if (cidr.includes(":")) return "ipv6";
  const c = parseCidr(cidr);
  if (!c) return "none";
  if (peer.prefix === 32 ? containsIp(c, peer.base) : contains(c, peer)) return "full";
  return overlaps(c, peer) ? "partial" : "none";
}

const portLabel = (proto: TrafficProtocol, port: number) => (proto === "ICMP" ? "ICMP" : `${proto} ${port}`);

interface SgCheck {
  verdict: StepVerdict;
  considered: ConsideredRule[];
  allowedBy?: string;
}

/** Security groups allow when any rule on any group matches; nothing matching = denied. */
function checkSecurityGroups(
  vpc: VpcDetail,
  sgIds: string[],
  direction: "inbound" | "outbound",
  peer: Party,
  proto: TrafficProtocol,
  port: number,
): SgCheck {
  const considered: ConsideredRule[] = [];
  let allowedBy: string | undefined;
  let maybe = false;
  const word = direction === "inbound" ? "from" : "to";
  for (const id of sgIds) {
    const sg: VpcSecurityGroup | undefined = vpc.securityGroups.find((g) => g.id === id);
    if (!sg) {
      considered.push({ text: id, outcome: "maybe", note: "group not readable" });
      maybe = true;
      continue;
    }
    for (const rule of sg[direction] as SgRule[]) {
      const text = `${sg.name} · ${rule.protocol} ${rule.ports} ${word} ${rule.source}`;
      if (!protoMatches(rule.protocol, proto)) {
        considered.push({ text, outcome: "no-match", note: "other protocol" });
        continue;
      }
      const range = proto === "ICMP" ? null : portRange(rule.ports);
      if (range && (port < range[0] || port > range[1])) {
        considered.push({ text, outcome: "no-match", note: "other port" });
        continue;
      }
      if (rule.sourceKind === "prefix-list") {
        considered.push({ text, outcome: "maybe", note: "prefix list contents not loaded" });
        maybe = true;
        continue;
      }
      if (rule.sourceKind === "sg") {
        const hit = peer.inVpc && peer.sgIds.includes(rule.source);
        considered.push({ text, outcome: hit ? "allows" : "no-match", note: hit ? undefined : `${peer.label} is not in ${rule.source}` });
        if (hit) allowedBy ??= text;
        continue;
      }
      const m = cidrMatch(rule.source, peer.addr);
      if (m === "ipv6") considered.push({ text, outcome: "skipped", note: "IPv6" });
      else if (m === "full") {
        considered.push({ text, outcome: "allows" });
        allowedBy ??= text;
      } else if (m === "partial") {
        considered.push({ text, outcome: "maybe", note: "covers only part of the subnet" });
        maybe = true;
      } else considered.push({ text, outcome: "no-match", note: "other address" });
    }
  }
  return { verdict: allowedBy ? "allow" : maybe ? "maybe" : "deny", considered, allowedBy };
}

function aclFor(vpc: VpcDetail, subnet: VpcSubnet): VpcNetworkAcl | undefined {
  return (
    vpc.networkAcls.find((a) => a.id === subnet.networkAclId) ??
    vpc.networkAcls.find((a) => a.subnetIds.includes(subnet.id)) ??
    vpc.networkAcls.find((a) => a.isDefault)
  );
}

const ruleOrder = (e: AclEntry) => (e.rule === "*" ? Number.POSITIVE_INFINITY : Number(e.rule) || 0);

interface AclCheck {
  /** Ports in [lo, hi] the ACL lets through. */
  allowed: [number, number][];
  uncertain: boolean;
  considered: ConsideredRule[];
  /** First rule that denied part of the range (for fixes). */
  deniedBy?: AclEntry;
}

function subtract(ranges: [number, number][], [lo, hi]: [number, number]): [number, number][] {
  return ranges.flatMap(([a, b]): [number, number][] => {
    if (hi < a || lo > b) return [[a, b]];
    const out: [number, number][] = [];
    if (a < lo) out.push([a, lo - 1]);
    if (b > hi) out.push([hi + 1, b]);
    return out;
  });
}

function intersect(ranges: [number, number][], [lo, hi]: [number, number]): [number, number][] {
  return ranges.flatMap(([a, b]): [number, number][] => (hi < a || lo > b ? [] : [[Math.max(a, lo), Math.min(b, hi)]]));
}

/** Network ACLs: rules in number order, first match wins, per port. */
function checkAcl(acl: VpcNetworkAcl, direction: "inbound" | "outbound", peer: Cidr4, proto: TrafficProtocol, [lo, hi]: [number, number]): AclCheck {
  const considered: ConsideredRule[] = [];
  const allowed: [number, number][] = [];
  let remaining: [number, number][] = [[lo, hi]];
  let uncertain = false;
  let deniedBy: AclEntry | undefined;
  const entries = [...acl[direction]].sort((a, b) => ruleOrder(a) - ruleOrder(b));
  for (const e of entries) {
    const text = `#${e.rule} ${e.action} ${e.protocol} ${e.ports} ${e.cidr}`;
    if (remaining.length === 0) {
      considered.push({ text, outcome: "not-reached" });
      continue;
    }
    if (!protoMatches(e.protocol, proto)) {
      considered.push({ text, outcome: "no-match", note: "other protocol" });
      continue;
    }
    const m = cidrMatch(e.cidr, peer);
    if (m === "ipv6") {
      considered.push({ text, outcome: "skipped", note: "IPv6" });
      continue;
    }
    if (m === "none") {
      considered.push({ text, outcome: "no-match", note: "other address" });
      continue;
    }
    const range: [number, number] = proto === "ICMP" ? [lo, hi] : (portRange(e.ports) ?? [0, 65535]);
    const hit = intersect(remaining, range);
    if (hit.length === 0) {
      considered.push({ text, outcome: "no-match", note: "other port" });
      continue;
    }
    if (m === "partial") uncertain = true;
    if (e.action === "allow") allowed.push(...hit);
    else deniedBy ??= e;
    considered.push({ text, outcome: m === "partial" ? "maybe" : "decides", note: m === "partial" ? "covers only part of the subnet" : undefined });
    remaining = subtract(remaining, range);
  }
  return { allowed, uncertain, considered, deniedBy };
}

const covered = (ranges: [number, number][]) => ranges.reduce((n, [a, b]) => n + b - a + 1, 0);
const rangeText = (ranges: [number, number][]) =>
  ranges.map(([a, b]) => (a === b ? String(a) : `${a}–${b}`)).join(", ");

// ─── The test ─────────────────────────────────────────────────────────────────

const LINK_LOCAL: Cidr4 = { base: ipToInt("169.254.0.0") ?? 0, prefix: 16 };

const crosses = (a: Party, b: Party) => !a.inVpc || !b.inVpc || a.subnet?.id !== b.subnet?.id;

function aclStep(
  id: StepId,
  label: string,
  vpc: VpcDetail,
  owner: Party,
  other: Party,
  direction: "inbound" | "outbound",
  proto: TrafficProtocol,
  port: number,
): { step: TrafficStep; acl?: VpcNetworkAcl; deniedBy?: AclEntry } {
  if (!owner.inVpc || !owner.subnet) {
    return { step: { id, label, verdict: "skip", summary: "Outside the VPC", considered: [] } };
  }
  if (!crosses(owner, other)) {
    return { step: { id, label, verdict: "skip", summary: "Same subnet — not checked", considered: [] } };
  }
  const acl = aclFor(vpc, owner.subnet);
  if (!acl) return { step: { id, label, verdict: "maybe", summary: "Network ACL not readable", considered: [] } };
  const r = checkAcl(acl, direction, other.addr, proto, [port, port]);
  const ok = r.allowed.length > 0;
  const decider = r.considered.find((c) => c.outcome === "decides" || c.outcome === "maybe");
  return {
    acl,
    deniedBy: r.deniedBy,
    step: {
      id,
      label,
      verdict: r.uncertain ? "maybe" : ok ? "allow" : "deny",
      summary: `${acl.name || acl.id} · ${decider ? decider.text.split(" ").slice(0, 2).join(" ") : "no rule"}`,
      considered: r.considered,
    },
  };
}

function sgStep(
  id: StepId,
  label: string,
  vpc: VpcDetail,
  owner: Party,
  other: Party,
  direction: "inbound" | "outbound",
  proto: TrafficProtocol,
  port: number,
): { step: TrafficStep; check?: SgCheck } {
  if (!owner.inVpc) return { step: { id, label, verdict: "skip", summary: "Outside the VPC", considered: [] } };
  if (owner.sgIds.length === 0) {
    return { step: { id, label, verdict: "skip", summary: "No security groups", considered: [] } };
  }
  const check = checkSecurityGroups(vpc, owner.sgIds, direction, other, proto, port);
  const summary =
    check.verdict === "allow"
      ? (check.allowedBy?.split(" · ")[0] ?? "allowed")
      : check.verdict === "maybe"
        ? "can't tell"
        : "no rule allows it";
  return { check, step: { id, label, verdict: check.verdict, summary, considered: check.considered } };
}

function routeStep(vpc: VpcDetail, src: Party, dst: Party): TrafficStep {
  const label = "Route";
  // Into the VPC from the internet: needs a public IP, and replies must leave via the IGW.
  if (!src.inVpc && dst.subnet) {
    const table = vpc.routeTables.find((t) => t.id === dst.subnet?.routeTableId);
    if (!dst.publicIp) {
      return { id: "route", label, verdict: "deny", summary: "No public IP", considered: [] };
    }
    const res = table ? resolveRoute(table.routes, src.ip) : null;
    const winner = res?.winner;
    const considered: ConsideredRule[] = (res?.considered ?? []).map((c) => ({
      text: `${c.route.destination} → ${c.route.target}`,
      outcome: c.route === winner ? "decides" : c.matches ? "allows" : c.evaluated ? "no-match" : "skipped",
      note: c.route === winner ? "reply route" : undefined,
    }));
    const viaIgw = winner?.target.startsWith("igw-") && winner.state !== "blackhole";
    return {
      id: "route",
      label,
      verdict: viaIgw ? "allow" : "deny",
      summary: viaIgw ? `${dst.publicIp} via ${winner?.target}` : `replies go to ${winner?.target ?? "nowhere"}`,
      considered,
    };
  }
  if (!src.subnet) return { id: "route", label, verdict: "maybe", summary: "unknown", considered: [] };
  const table = vpc.routeTables.find((t) => t.id === src.subnet?.routeTableId);
  const res = table ? resolveRoute(table.routes, dst.ip) : null;
  if (!res) return { id: "route", label, verdict: "maybe", summary: "Route table not readable", considered: [] };
  const winner = res.winner;
  const considered: ConsideredRule[] = res.considered.map((c) => ({
    text: `${c.route.destination} → ${c.route.target}`,
    outcome: c.route === winner ? "decides" : c.matches ? "allows" : c.evaluated ? "no-match" : "skipped",
  }));
  if (!winner) return { id: "route", label, verdict: "deny", summary: "no route", considered };
  if (winner.state === "blackhole") return { id: "route", label, verdict: "deny", summary: `${winner.target} (blackhole)`, considered };
  const kind = describeTarget(winner.target).kind;
  if (dst.inVpc) {
    return kind === "local"
      ? { id: "route", label, verdict: "allow", summary: "local", considered }
      : { id: "route", label, verdict: "maybe", summary: `through ${winner.target} first`, considered };
  }
  if (kind === "internet") {
    return src.publicIp
      ? { id: "route", label, verdict: "allow", summary: `${winner.target} as ${src.publicIp}`, considered }
      : { id: "route", label, verdict: "deny", summary: `${winner.target}, but no public IP`, considered };
  }
  if (kind === "nat") return { id: "route", label, verdict: "allow", summary: `NAT ${winner.target}`, considered };
  if (kind === "local") return { id: "route", label, verdict: "deny", summary: "local, not the internet", considered };
  if (kind === "egress-igw") return { id: "route", label, verdict: "deny", summary: "IPv6-only gateway", considered };
  return { id: "route", label, verdict: "maybe", summary: `leaves via ${winner.target}`, considered };
}

function returnStep(vpc: VpcDetail, src: Party, dst: Party, proto: TrafficProtocol): { step: TrafficStep; acl?: VpcNetworkAcl; peer?: Party } {
  const label = "Return path";
  if (src.inVpc && dst.inVpc && !crosses(src, dst)) {
    return { step: { id: "return", label, verdict: "allow", summary: "same subnet, stateful", considered: [] } };
  }
  const range: [number, number] = proto === "ICMP" ? [0, 0] : EPHEMERAL;
  const legs: { owner: Party; peer: Party; direction: "inbound" | "outbound" }[] = [];
  if (dst.inVpc) legs.push({ owner: dst, peer: src, direction: "outbound" });
  if (src.inVpc) legs.push({ owner: src, peer: dst, direction: "inbound" });
  const considered: ConsideredRule[] = [];
  let worst: StepVerdict = "allow";
  let summary = proto === "ICMP" ? "replies allowed" : "1024–65535 allowed";
  let blockingAcl: VpcNetworkAcl | undefined;
  let blockingPeer: Party | undefined;
  const rank: Record<StepVerdict, number> = { skip: 0, allow: 1, maybe: 2, deny: 3 };
  for (const leg of legs) {
    const acl = leg.owner.subnet && aclFor(vpc, leg.owner.subnet);
    if (!acl) {
      if (rank.maybe > rank[worst]) {
        worst = "maybe";
        summary = "Network ACL not readable";
      }
      continue;
    }
    const r = checkAcl(acl, leg.direction, leg.peer.addr, proto, range);
    for (const c of r.considered) considered.push({ ...c, text: `${acl.name || acl.id} ${leg.direction} ${c.text}` });
    const total = range[1] - range[0] + 1;
    const ok = covered(r.allowed);
    const v: StepVerdict = ok === 0 ? "deny" : ok < total || r.uncertain ? "maybe" : "allow";
    if (rank[v] > rank[worst]) {
      worst = v;
      blockingAcl = acl;
      blockingPeer = leg.peer;
      summary =
        v === "deny"
          ? `${acl.name || acl.id} drops replies`
          : r.uncertain
            ? "can't tell"
            : `only ${rangeText(r.allowed)} back`;
    }
  }
  return { step: { id: "return", label, verdict: worst, summary, considered }, acl: blockingAcl, peer: blockingPeer };
}

const capitalize = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

function cidrOf(p: Party): string {
  return `${intToIp(p.addr.base)}/${p.addr.prefix}`;
}

function sgFix(
  direction: "inbound" | "outbound",
  owner: Party,
  peer: Party,
  proto: TrafficProtocol,
  port: number,
  region: string,
): TrafficFix | undefined {
  const sg = owner.sgIds[0];
  if (!sg) return undefined;
  const p = proto.toLowerCase();
  const from = proto === "ICMP" ? -1 : port;
  const peerSg = peer.inVpc ? peer.sgIds[0] : undefined;
  const target = peerSg ?? cidrOf(peer);
  const what = proto === "ICMP" ? "ICMP" : `${proto} ${port}`;
  if (direction === "inbound") {
    const source = peerSg ? `--source-group ${peerSg}` : `--cidr ${cidrOf(peer)}`;
    return {
      text: `Add an inbound rule to ${sg} allowing ${what} from ${target}.`,
      command: `aws ec2 authorize-security-group-ingress --region ${region} --group-id ${sg} --protocol ${p} --port ${from} ${source}`,
    };
  }
  const to = peerSg ? `UserIdGroupPairs=[{GroupId=${peerSg}}]` : `IpRanges=[{CidrIp=${cidrOf(peer)}}]`;
  return {
    text: `Add an outbound rule to ${sg} allowing ${what} to ${target}.`,
    command: `aws ec2 authorize-security-group-egress --region ${region} --group-id ${sg} --ip-permissions 'IpProtocol=${p},FromPort=${from},ToPort=${from},${to}'`,
  };
}

function aclFix(acl: VpcNetworkAcl | undefined, deniedBy: AclEntry | undefined, direction: string, what: string, peer: Party): TrafficFix | undefined {
  if (!acl) return undefined;
  const before = deniedBy && deniedBy.rule !== "*" ? ` with a number lower than ${deniedBy.rule}` : "";
  return { text: `Add an ${direction} allow rule to ${acl.name || acl.id}${before} for ${what} ${direction === "inbound" ? "from" : "to"} ${cidrOf(peer)}.` };
}

export function testTraffic(vpc: VpcDetail, q: TrafficQuery, region = "us-east-1"): TrafficResult | null {
  const src = resolveParty(vpc, q.from);
  const dst = resolveParty(vpc, q.to);
  if (!src || !dst || (!src.inVpc && !dst.inVpc)) return null;
  const proto = q.protocol;
  const port = proto === "ICMP" ? 0 : q.port;
  const what = portLabel(proto, port);

  if (!dst.inVpc && containsIp(LINK_LOCAL, dst.addr.base)) {
    return {
      outcome: "allow",
      steps: [],
      verdict: "Link-local address (metadata, DNS, time sync). The host answers it directly; security groups, network ACLs and routes are not involved.",
    };
  }

  const srcSg = sgStep("src-sg", "Source security group", vpc, src, dst, "outbound", proto, port);
  const srcAcl = aclStep("src-acl", "Source network ACL", vpc, src, dst, "outbound", proto, port);
  const route = routeStep(vpc, src, dst);
  const dstAcl = aclStep("dst-acl", "Destination network ACL", vpc, dst, src, "inbound", proto, port);
  const dstSg = sgStep("dst-sg", "Destination security group", vpc, dst, src, "inbound", proto, port);
  const ret = returnStep(vpc, src, dst, proto);
  const steps = [srcSg.step, srcAcl.step, route, dstAcl.step, dstSg.step, ret.step];

  const blocked = steps.find((s) => s.verdict === "deny");
  const unsure = steps.filter((s) => s.verdict === "maybe");
  const approx = !src.exact || !dst.exact;

  if (!blocked) {
    const parts = [
      dstSg.check?.allowedBy ? `security group ${dstSg.check.allowedBy.split(" · ")[0]} lets ${what} in` : undefined,
      crosses(src, dst) ? "both network ACLs pass it each way" : "they share a subnet, so network ACLs don't apply",
      "replies come back because security groups are stateful",
    ].filter(Boolean);
    if (unsure.length > 0) {
      return {
        outcome: "maybe",
        steps,
        verdict: `Probably connects, but ${unsure.map((s) => s.label.toLowerCase()).join(" and ")} can't be fully checked here (${unsure.map((s) => s.summary).join("; ")}).`,
      };
    }
    return {
      outcome: "allow",
      steps,
      verdict:
        `Connects. ${capitalize(parts.slice(0, -1).join(", "))}, and ${parts[parts.length - 1]}.` +
        (approx ? " Some addresses were estimated from the subnet range." : ""),
    };
  }

  const verdicts: Record<StepId, () => { verdict: string; fix?: TrafficFix }> = {
    "src-sg": () => ({
      verdict: `Blocked on the way out. None of ${src.label}'s security groups allow outbound ${what} to ${dst.label}.`,
      fix: sgFix("outbound", src, dst, proto, port, region),
    }),
    "src-acl": () => ({
      verdict: `Blocked on the way out by network ACL ${srcAcl.acl?.name || srcAcl.acl?.id}${srcAcl.deniedBy ? ` rule ${srcAcl.deniedBy.rule}` : ""}.`,
      fix: aclFix(srcAcl.acl, srcAcl.deniedBy, "outbound", what, dst),
    }),
    route: () => ({
      verdict:
        route.summary === "No public IP" && dst.internalLb
          ? `${dst.label} is an internal load balancer, so it has no public address. Only clients inside the VPC (or connected networks) can reach it.`
          : route.summary === "No public IP"
          ? `${dst.label} has no public IP in this subnet, so nothing on the internet can reach it directly. Put it behind an internet-facing load balancer, or give it an Elastic IP in a public subnet.`
          : !src.inVpc
            ? `Replies would leave through ${route.summary.replace("replies go to ", "")}, not the internet gateway, so the connection never completes.`
            : route.summary.includes("no public IP")
              ? `${src.label} sits in a public subnet but has no public IP, so the internet gateway can't carry its traffic. Use a NAT gateway or attach an Elastic IP.`
              : `Dropped at the route table: ${route.summary}.`,
    }),
    "dst-acl": () => ({
      verdict: `Blocked on the way in by network ACL ${dstAcl.acl?.name || dstAcl.acl?.id}${dstAcl.deniedBy ? ` rule ${dstAcl.deniedBy.rule}` : ""}.`,
      fix: aclFix(dstAcl.acl, dstAcl.deniedBy, "inbound", what, src),
    }),
    "dst-sg": () => ({
      verdict: `Blocked at the door. None of ${dst.label}'s security groups allow ${what} from ${src.inVpc ? src.label : `the internet address ${src.ip}`}.`,
      fix: sgFix("inbound", dst, src, proto, port, region),
    }),
    return: () => ({
      verdict: `The request gets in, but the reply is dropped: ${ret.acl?.name || ret.acl?.id} doesn't allow ${proto === "ICMP" ? "ICMP replies" : "the ephemeral ports 1024–65535"} back. Network ACLs are stateless, so replies need their own rule.`,
      fix:
        ret.acl && ret.peer
          ? {
              text: `Allow ${proto === "ICMP" ? "ICMP" : `${proto} 1024–65535`} ${ret.peer === src ? "outbound to" : "inbound from"} ${cidrOf(ret.peer)} in ${ret.acl.name || ret.acl.id}.`,
            }
          : undefined,
    }),
  };
  const { verdict, fix } = verdicts[blocked.id]();
  return { outcome: "deny", blockedAt: blocked.id, steps, verdict, fix };
}
