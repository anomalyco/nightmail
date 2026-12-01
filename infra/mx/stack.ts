import * as aws from "@pulumi/aws";
import * as p from "@pulumi/pulumi";
import { staging, stagingEnv, productionRetention } from "./staging";
import { monitor } from "./alarms";
import { sampleTargets } from "./targets";
import { hostLogs } from "./logs";
import { changedSlot, drill, fingerprint, inspectSnapshot, maintenance, operator, type Slot } from "./rollout";

const cfg = new p.Config();
const stage = p.getStack();
const accounts: Record<string,string> = { dev: "905840579680", production: "009882681002" };
if (!Object.hasOwn(accounts, stage)) throw new Error("Select dev or production");
const entryName = stage === "production" ? "inbound.mx.nightmail.dev" : "inbound.mx-lab.dev.nightmail.dev";
const enabled = cfg.getBoolean("enabled") === true;

export async function build(io: typeof operator, recovery = process.env.MX_RECOVERY_SLOT) {
  const state = inspectSnapshot(io.checkpoint(stage));
  if (!enabled) {
    if (state.exists) throw new Error("Refusing to disable a provisioned MX stack; drain before a separate decommission");
    return p.output<string[]>([]);
  }
  if (cfg.require("entryName") !== entryName) throw new Error("The stage MX hostname is permanent");
  const awsCfg = new p.Config("aws");
  if (awsCfg.get("region") !== "us-east-2" ||
      JSON.stringify(awsCfg.getObject("allowedAccountIds")) !== JSON.stringify([accounts[stage]]))
    throw new Error("Pin the Ohio region and the stage's single AWS account before enabling");
  const slots = cfg.getObject<Slot[]>("slots") ?? [];
  io.releases(slots);
  if (slots.length !== 2) throw new Error("Exactly two slot releases are required");
  for (const s of slots) {
    if (!/^[a-f0-9]{40}$/.test(s.revision) || !/^ami-[0-9a-f]{17}$/.test(s.ami) ||
        !["m7g.large","m7g.xlarge"].includes(s.instanceType) || !/^\/[a-zA-Z0-9_./-]+$/.test(s.tokenParameter) ||
        typeof s.bucket !== "string" || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(s.bucket) ||
        (s.logApiId !== undefined && !/^[a-z0-9]{10}$/.test(s.logApiId)))
      throw new Error("Invalid MX slot release");
    const api = new URL(s.apiOrigin);
    if (api.protocol !== "https:" || api.origin !== s.apiOrigin) throw new Error("Each slot needs an HTTPS API origin");
  }
  const subscriber = new URL(cfg.require("healthSubscriber"));
  if (!slots.some(s => s.apiOrigin === subscriber.origin) || subscriber.search || subscriber.hash || subscriber.username || subscriber.password)
    throw new Error("healthSubscriber must be a pool API's signed SNS receiver");
  const proof = drill(stage, cfg.require("drillRecipient"), entryName);
  const email = cfg.require("alarmEmail");
  const releases = slots.map((s,i) => {
    const zone = i ? "b" : "a", template = io.bootstrap(s.revision);
    const env = { MAILGW_MX_HOSTNAME: entryName, MAILGW_MX_SLOT: zone.toUpperCase(), MAILGW_MX_API_URL: s.apiOrigin,
      ...stagingEnv(s.bucket) };
    const env64 = Buffer.from(Object.entries(env).map(([k,v]) => k+"="+v+"\n").join("")).toString("base64");
    const logId = s.logApiId ?? state.hosts[i]?.outputs?.tags?.MxLogApi;
    const render = (api: string) => ({ ami: s.ami, instanceType: s.instanceType, userData: template
      .replaceAll("@REVISION@",s.revision).replaceAll("@ENV64@",env64).replaceAll("@PARAMETER@",s.tokenParameter)
      .replaceAll("@LOG_URL@",`https://${api}.execute-api.us-east-2.amazonaws.com/live/${zone}`) });
    return { logId, render };
  });
  const changed = changedSlot(state, releases.map(r => r.logId ? fingerprint(r.render(r.logId)) : undefined));
  const selected = cfg.get("maintenanceSlot");
  if (recovery !== undefined && selected !== undefined && recovery !== selected)
    throw new Error("Name only one slot for MX recovery");
  const armed = maintenance(state, recovery ?? selected, changed);
  let audit = state.lastRecovery;
  if (recovery !== undefined) {
    if (audit?.pending && audit.slot !== recovery) throw new Error("Prove the recovered slot before switching recovery slots");
    audit = {slot:recovery,time:new Date().toISOString(),pending:true};
  } else {
    // An ordinary unlock always verifies its surviving peer. A receipt on a relock can also close recovery.
    const peer = armed !== undefined ? 1-armed :
      audit?.pending && process.env.MX_DELIVERY_COMMAND ? (audit.slot === "a" ? 0 : 1) : undefined;
    if (peer !== undefined) {
      const id = state.hosts[peer]?.id;
      if (!id || !state.group) throw new Error("Cannot identify the slot to verify");
      if (audit?.pending && audit.slot === (peer === 0 ? "a" : "b")) {
        io.peer(accounts[stage], id, state.group, proof.name, Date.parse(audit.time));
        audit = {...audit,pending:false};
      } else {
        io.peer(accounts[stage], id, state.group, proof.name);
      }
    }
  }
  if (stage === "production") await productionRetention(slots.map(s => s.bucket));
  if (recovery !== undefined) await p.log.warn(`MX recovery: slot ${recovery} unlocked without a delivery receipt`);
  return p.all(create(slots, proof, subscriber, email, releases, armed, audit));
}

function create(slots: Slot[], proof: ReturnType<typeof drill>, subscriber: URL, email: string,
  releases: {logId?: string; render: (api: string) => {ami: string; instanceType: string; userData: string}}[], armed?: number,
  audit?: ReturnType<typeof inspectSnapshot>["lastRecovery"]) {
  const delivery = new aws.ssm.Document("slot-delivery", { name: proof.name, documentType: "Command", content: proof.content,
    tags: audit ? {MxRecoverySlot:audit.slot,MxRecoveryTime:audit.time,MxRecoveryPending:String(audit.pending)} : undefined });

  const vpc = new aws.ec2.Vpc("mx", { cidrBlock: "10.84.0.0/24", enableDnsSupport: true, enableDnsHostnames: true });
  const internet = new aws.ec2.InternetGateway("internet", { vpcId: vpc.id });
  const publicRoutes = new aws.ec2.RouteTable("public", { vpcId: vpc.id,
    routes: [{ cidrBlock: "0.0.0.0/0", gatewayId: internet.id }] });
  const zones = slots.map((_, i) => {
    const zone = i ? "b" : "a";
    const subnet = (kind: string, offset: number) => new aws.ec2.Subnet(`${kind}-${zone}`, { vpcId: vpc.id,
      availabilityZone: "us-east-2"+zone, cidrBlock: `10.84.0.${i * 64 + offset}/27` });
    const front = subnet("entry", 0), back = subnet("hosts", 32);
    const publicRoute = new aws.ec2.RouteTableAssociation("public-"+zone, { subnetId: front.id, routeTableId: publicRoutes.id });
    const eip = new aws.ec2.Eip("entry-"+zone, { domain: "vpc" }, { protect: true });
    const natIp = new aws.ec2.Eip("egress-"+zone, { domain: "vpc" });
    const nat = new aws.ec2.NatGateway("egress-"+zone, { allocationId: natIp.id, subnetId: front.id }, { dependsOn: [publicRoute] });
    const routes = new aws.ec2.RouteTable("hosts-"+zone, { vpcId: vpc.id,
      routes: [{ cidrBlock: "0.0.0.0/0", natGatewayId: nat.id }] });
    const privateRoute = new aws.ec2.RouteTableAssociation("hosts-"+zone, { subnetId: back.id, routeTableId: routes.id });
    return { zone, ip: `10.84.0.${i * 64 + 42}`, logIp: `10.84.0.${i * 64 + 43}`, front, back, eip, routes, publicRoute, privateRoute };
  });

  const nlbSg = new aws.ec2.SecurityGroup("entry", { vpcId: vpc.id });
  const hostSg = new aws.ec2.SecurityGroup("hosts", { vpcId: vpc.id });
  const rule = (name: string, sg: aws.ec2.SecurityGroup, type: string, port: number, peer?: aws.ec2.SecurityGroup, protocol = "tcp") =>
    new aws.ec2.SecurityGroupRule(name, { type, securityGroupId: sg.id, protocol, fromPort: port, toPort: port,
      ...(peer ? { sourceSecurityGroupId: peer.id } : { cidrBlocks: ["0.0.0.0/0"] }) });
  rule("entry-smtp-in", nlbSg, "ingress", 25);
  rule("entry-smtp-out", nlbSg, "egress", 25, hostSg);
  rule("entry-health-out", nlbSg, "egress", 8080, hostSg);
  rule("hosts-smtp", hostSg, "ingress", 25, nlbSg);
  rule("hosts-health", hostSg, "ingress", 8080, nlbSg);
  const egress = [rule("hosts-https", hostSg, "egress", 443),
    rule("hosts-dns-udp", hostSg, "egress", 53, undefined, "udp"), rule("hosts-dns-tcp", hostSg, "egress", 53)];

  const lb = new aws.lb.LoadBalancer("entry", { loadBalancerType: "network", internal: false, ipAddressType: "ipv4",
    securityGroups: [nlbSg.id], enableCrossZoneLoadBalancing: true,
    subnetMappings: zones.map(z => ({ subnetId: z.front.id, allocationId: z.eip.id })) },
    { dependsOn: zones.map(z => z.publicRoute) });
  const tg = new aws.lb.TargetGroup("smtp", { vpcId: vpc.id, protocol: "TCP", port: 25, targetType: "instance",
    preserveClientIp: "true", proxyProtocolV2: false, deregistrationDelay: 120, connectionTermination: false,
    targetHealthStates: [{ enableUnhealthyConnectionTermination: false, unhealthyDrainingInterval: 120 }],
    healthCheck: { protocol: "HTTP", port: "8080", path: "/health", matcher: "200",
      interval: 10, timeout: 5, healthyThreshold: 2, unhealthyThreshold: 2 } });
  const listener = new aws.lb.Listener("smtp", { loadBalancerArn: lb.arn, protocol: "TCP", port: 25, tcpIdleTimeoutSeconds: 350,
    defaultActions: [{ type: "forward", targetGroupArn: tg.arn }] });

  const stageGrant = staging(vpc, hostSg, zones.map(z => z.routes));
  const logs = hostLogs(stage, vpc, hostSg, zones);
  const hosts = zones.map((z,i) => {
    const { ami, instanceType, tokenParameter, bucket } = slots[i];
    const role = new aws.iam.Role("gateway-"+z.zone, { assumeRolePolicy: JSON.stringify({ Version: "2012-10-17", Statement: [
      { Effect: "Allow", Action: "sts:AssumeRole", Principal: { Service: "ec2.amazonaws.com" } }] }) });
    const profile = new aws.iam.InstanceProfile("gateway-"+z.zone, { role: role.name }, { protect: true });
    const keyAccess = new aws.iam.RolePolicy("read-api-key-"+z.zone, { role: role.name, policy: JSON.stringify({
      Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "ssm:GetParameter",
        Resource: `arn:aws:ssm:us-east-2:${accounts[stage]}:parameter${tokenParameter}` }] }) });
    const storage = stageGrant(z.zone, bucket, role);
    const release = releases[i];
    const logId = p.output(release.logId ?? logs.apiId);
    const desired = logId.apply(release.render);
    const host = new aws.ec2.Instance("mx-"+z.zone, { ami, instanceType, iamInstanceProfile: profile.name,
      subnetId: z.back.id, privateIp: z.ip, associatePublicIpAddress: false, vpcSecurityGroupIds: [hostSg.id],
      rootBlockDevice: { encrypted: true, volumeType: "gp3", volumeSize: 48, deleteOnTermination: true },
      metadataOptions: { httpEndpoint: "enabled", httpTokens: "required", httpPutResponseHopLimit: 1, httpProtocolIpv6: "disabled" },
      userDataReplaceOnChange: true,
      userData: desired.apply(d => d.userData),
      tags: { Name: `nightmail-mx-${stage}-${z.zone}`, MxRelease: desired.apply(fingerprint), MxLogApi: logId },
    }, { deleteBeforeReplace: true, replaceOnChanges: ["tags.MxRelease"],
      protect: armed !== i, dependsOn: [delivery, z.privateRoute, ...egress, keyAccess, ...storage, logs.ready] });
    new aws.lb.TargetGroupAttachment("mx-"+z.zone, { targetGroupArn: tg.arn, targetId: host.id, port: 25 }, { dependsOn: [delivery, listener], protect: armed !== i });
    return host;
  });
  const { sampler } = sampleTargets(stage, subscriber, hosts, tg);
  monitor(stage, email, hosts, logs.groups, lb, tg, sampler);
  return zones.map(z => z.eip.publicIp);
}
export function outputs(addresses: p.Output<string[]>) {
  return {
    addresses, entryName, dnsRecords: addresses.apply(ips => ips.map(ip => `${entryName}. 300 IN A ${ip}`)),
    customerRecord: `MX 10 ${entryName}.`,
    targetHealthTopicArn: enabled ? `arn:aws:sns:us-east-2:${accounts[stage]}:nightmail-mx-${stage}-target-health` : undefined,
    ownerSteps: (stage === "production" ? "Create the mx.nightmail.dev zone and delegate it at the parent. " : "") +
      "Provision TLS and the API SecureString, confirm SNS, publish both A records and set both PTRs. Verify six-day staging before admitting any domain.",
  };
}
