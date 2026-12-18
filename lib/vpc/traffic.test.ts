import { describe, expect, it } from "vitest";
import { testTraffic, trafficEndpoints, type TrafficQuery, type TrafficSide } from "@/lib/vpc/traffic";
import type { AclEntry, SgRule, VpcDetail, VpcInstance, VpcNetworkAcl, VpcSecurityGroup, VpcSubnet } from "@/lib/vpc/types";

const subnet = (o: Partial<VpcSubnet> & { id: string; cidr: string }): VpcSubnet => ({
  name: o.id,
  ipv6Cidrs: [],
  az: "us-east-1a",
  azId: "use1-az1",
  state: "available",
  totalIps: 251,
  availableIps: 200,
  mapPublicIpOnLaunch: false,
  defaultForAz: false,
  tier: "private",
  eniCount: 1,
  instanceCount: 1,
  natGatewayIds: [],
  tags: {},
  ...o,
});

const rule = (protocol: string, ports: string, source: string, sourceKind: SgRule["sourceKind"] = "cidr"): SgRule => ({
  protocol,
  ports,
  source,
  sourceKind,
});

const sg = (id: string, inbound: SgRule[], outbound: SgRule[] = [rule("All", "All", "0.0.0.0/0")]): VpcSecurityGroup => ({
  id,
  name: id.replace("sg-", ""),
  description: "",
  isDefault: false,
  inbound,
  outbound,
  eniCount: 1,
  referencedBy: [],
});

const acl = (rule: string, action: AclEntry["action"], cidr = "0.0.0.0/0", protocol = "All", ports = "All"): AclEntry => ({
  rule,
  protocol,
  ports,
  cidr,
  action,
});

const OPEN: AclEntry[] = [acl("100", "allow"), acl("*", "deny")];

const nacl = (o: Partial<VpcNetworkAcl> = {}): VpcNetworkAcl => ({
  id: "acl-1",
  name: "",
  isDefault: true,
  subnetIds: ["subnet-pub", "subnet-app", "subnet-db"],
  inbound: OPEN,
  outbound: OPEN,
  ...o,
});

/** The database subnet's own ACL (inbound open) so the reply leg can be tested on its own. */
const dbAcl = (outbound: AclEntry[]): VpcNetworkAcl => nacl({ id: "acl-db", isDefault: false, subnetIds: ["subnet-db"], outbound });

const instance = (o: Partial<VpcInstance> & { id: string; subnetId: string }): VpcInstance => ({
  name: o.id,
  type: "t3.micro",
  state: "running",
  az: "us-east-1a",
  securityGroupIds: [],
  ...o,
});

function fixture(o: Partial<VpcDetail> = {}): VpcDetail {
  return {
    id: "vpc-1",
    name: "main",
    ownerId: "1",
    cidr: "10.0.0.0/16",
    cidrs: [],
    isDefault: false,
    state: "available",
    tenancy: "default",
    dnsSupport: true,
    dnsHostnames: true,
    tags: {},
    internetGatewayId: "igw-1",
    egressOnlyIgws: [],
    subnets: [
      subnet({ id: "subnet-pub", cidr: "10.0.0.0/24", tier: "public", routeTableId: "rtb-pub", networkAclId: "acl-1" }),
      subnet({ id: "subnet-app", cidr: "10.0.1.0/24", routeTableId: "rtb-priv", networkAclId: "acl-1" }),
      subnet({ id: "subnet-db", cidr: "10.0.2.0/24", routeTableId: "rtb-priv" }),
    ],
    routeTables: [
      {
        id: "rtb-pub",
        name: "",
        main: false,
        subnetIds: ["subnet-pub"],
        routes: [
          { destination: "10.0.0.0/16", target: "local", state: "active", origin: "" },
          { destination: "0.0.0.0/0", target: "igw-1", state: "active", origin: "" },
        ],
      },
      {
        id: "rtb-priv",
        name: "",
        main: true,
        subnetIds: [],
        routes: [
          { destination: "10.0.0.0/16", target: "local", state: "active", origin: "" },
          { destination: "0.0.0.0/0", target: "nat-1", state: "active", origin: "" },
        ],
      },
    ],
    natGateways: [],
    endpoints: [],
    instances: [
      instance({ id: "i-web", subnetId: "subnet-pub", privateIp: "10.0.0.10", publicIp: "54.1.2.3", securityGroupIds: ["sg-web"] }),
      instance({ id: "i-app", subnetId: "subnet-app", privateIp: "10.0.1.10", securityGroupIds: ["sg-app"] }),
      instance({ id: "i-app2", subnetId: "subnet-app", privateIp: "10.0.1.11", securityGroupIds: ["sg-app"] }),
      instance({ id: "i-db", subnetId: "subnet-db", privateIp: "10.0.2.10", securityGroupIds: ["sg-db"] }),
    ],
    enis: [],
    securityGroups: [
      sg("sg-web", [rule("TCP", "443", "0.0.0.0/0")]),
      sg("sg-app", [rule("TCP", "8080", "sg-web", "sg"), rule("All", "All", "sg-app", "sg")]),
      sg("sg-db", [rule("TCP", "5432", "sg-app", "sg")]),
    ],
    networkAcls: [nacl()],
    peerings: [],
    tgwAttachments: [],
    vpnGateways: [],
    flowLogs: [],
    loadBalancers: [],
    services: [],
    coverage: { loadBalancers: true, database: true, lambda: true, cache: true, container: true },
    findings: [],
    score: 100,
    ...o,
  };
}

function side(v: VpcDetail, key: string): TrafficSide {
  const endpoint = trafficEndpoints(v).find((e) => e.key === key);
  if (!endpoint) throw new Error(`no endpoint ${key}`);
  return { kind: "resource", endpoint, subnetId: endpoint.subnetIds[0] };
}

const run = (v: VpcDetail, q: Omit<TrafficQuery, "protocol"> & { protocol?: TrafficQuery["protocol"] }) =>
  testTraffic(v, { protocol: "TCP", ...q });

describe("trafficEndpoints", () => {
  it("lists instances with their addresses", () => {
    const eps = trafficEndpoints(fixture());
    expect(eps.map((e) => e.key)).toEqual(["i-web", "i-app", "i-app2", "i-db"]);
    expect(eps[0].addresses["subnet-pub"]).toEqual({ ip: "10.0.0.10", publicIp: "54.1.2.3" });
  });
});

describe("testTraffic", () => {
  it("allows app → db on the database port via a security group reference", () => {
    const v = fixture();
    const r = run(v, { from: side(v, "i-app"), to: side(v, "i-db"), port: 5432 });
    expect(r?.outcome).toBe("allow");
    expect(r?.steps.map((s) => s.verdict)).toEqual(["allow", "allow", "allow", "allow", "allow", "allow"]);
    expect(r?.verdict).toMatch(/^Connects\./);
  });

  it("blocks web → db because the db group only trusts the app group, and suggests a fix", () => {
    const v = fixture();
    const r = run(v, { from: side(v, "i-web"), to: side(v, "i-db"), port: 5432 });
    expect(r?.outcome).toBe("deny");
    expect(r?.blockedAt).toBe("dst-sg");
    expect(r?.fix?.command).toBe(
      "aws ec2 authorize-security-group-ingress --region us-east-1 --group-id sg-db --protocol tcp --port 5432 --source-group sg-web",
    );
  });

  it("blocks the wrong port", () => {
    const v = fixture();
    expect(run(v, { from: side(v, "i-app"), to: side(v, "i-db"), port: 3306 })?.blockedAt).toBe("dst-sg");
  });

  it("skips network ACLs inside one subnet", () => {
    const v = fixture({ networkAcls: [nacl({ inbound: [acl("*", "deny")], outbound: [acl("*", "deny")] })] });
    const r = run(v, { from: side(v, "i-app"), to: side(v, "i-app2"), port: 22 });
    expect(r?.outcome).toBe("allow");
    expect(r?.steps.find((s) => s.id === "src-acl")?.verdict).toBe("skip");
  });

  it("network ACLs: first matching rule wins, by rule number", () => {
    const denyFirst = nacl({ inbound: [acl("90", "deny", "10.0.1.0/24", "TCP", "5432"), ...OPEN] });
    const v = fixture({ networkAcls: [denyFirst] });
    const r = run(v, { from: side(v, "i-app"), to: side(v, "i-db"), port: 5432 });
    expect(r?.blockedAt).toBe("dst-acl");
    expect(r?.fix?.text).toMatch(/lower than 90/);
  });

  it("network ACLs are stateless: a missing ephemeral-port rule drops the reply", () => {
    const v = fixture({ networkAcls: [nacl({ subnetIds: ["subnet-pub", "subnet-app"] }), dbAcl([acl("*", "deny")])] });
    const r = run(v, { from: side(v, "i-app"), to: side(v, "i-db"), port: 5432 });
    expect(r?.blockedAt).toBe("return");
  });

  it("flags a partly open ephemeral range as unsure", () => {
    const v = fixture({
      networkAcls: [
        nacl({ subnetIds: ["subnet-pub", "subnet-app"] }),
        dbAcl([acl("110", "allow", "0.0.0.0/0", "TCP", "32768-65535"), acl("*", "deny")]),
      ],
    });
    const r = run(v, { from: side(v, "i-app"), to: side(v, "i-db"), port: 5432 });
    expect(r?.outcome).toBe("maybe");
    expect(r?.steps.find((s) => s.id === "return")?.summary).toBe("only 32768–65535 back");
  });

  it("internet → public web server on 443 connects", () => {
    const v = fixture();
    const r = run(v, { from: { kind: "internet", ip: "203.0.113.7" }, to: side(v, "i-web"), port: 443 });
    expect(r?.outcome).toBe("allow");
    expect(r?.steps.find((s) => s.id === "route")?.summary).toBe("54.1.2.3 via igw-1");
  });

  it("internet → private instance has no public IP", () => {
    const v = fixture();
    const r = run(v, { from: { kind: "internet", ip: "203.0.113.7" }, to: side(v, "i-app"), port: 8080 });
    expect(r?.blockedAt).toBe("route");
    expect(r?.verdict).toMatch(/no public IP/);
  });

  it("private instance → internet goes through the NAT gateway", () => {
    const v = fixture();
    const r = run(v, { from: side(v, "i-app"), to: { kind: "internet", ip: "8.8.8.8" }, port: 443 });
    expect(r?.outcome).toBe("allow");
    expect(r?.steps.find((s) => s.id === "route")?.summary).toBe("NAT nat-1");
  });

  it("an egress-restricted group blocks on the way out with an egress fix", () => {
    const v = fixture();
    v.securityGroups = v.securityGroups.map((g) => (g.id === "sg-app" ? { ...g, outbound: [] } : g));
    const r = run(v, { from: side(v, "i-app"), to: { kind: "internet", ip: "8.8.8.8" }, port: 443 });
    expect(r?.blockedAt).toBe("src-sg");
    expect(r?.fix?.command).toContain("authorize-security-group-egress");
    expect(r?.fix?.command).toContain("IpRanges=[{CidrIp=8.8.8.8/32}]");
  });

  it("prefix-list sources can't be resolved, so the answer is maybe", () => {
    const v = fixture();
    v.securityGroups = v.securityGroups.map((g) => (g.id === "sg-db" ? { ...g, inbound: [rule("TCP", "5432", "pl-123", "prefix-list")] } : g));
    expect(run(v, { from: side(v, "i-app"), to: side(v, "i-db"), port: 5432 })?.outcome).toBe("maybe");
  });

  it("metadata address never reaches the network", () => {
    const v = fixture();
    const r = run(v, { from: side(v, "i-app"), to: { kind: "internet", ip: "169.254.169.254" }, port: 80 });
    expect(r?.outcome).toBe("allow");
    expect(r?.steps).toEqual([]);
  });

  it("rejects internet → internet and bad addresses", () => {
    const v = fixture();
    expect(run(v, { from: { kind: "internet", ip: "1.1.1.1" }, to: { kind: "internet", ip: "8.8.8.8" }, port: 443 })).toBeNull();
    expect(run(v, { from: { kind: "internet", ip: "nope" }, to: side(v, "i-web"), port: 443 })).toBeNull();
  });

  it("ICMP ignores ports", () => {
    const v = fixture();
    v.securityGroups = v.securityGroups.map((g) => (g.id === "sg-db" ? { ...g, inbound: [rule("ICMP", "All", "10.0.0.0/16")] } : g));
    expect(run(v, { from: side(v, "i-app"), to: side(v, "i-db"), port: 0, protocol: "ICMP" })?.outcome).toBe("allow");
  });
});
