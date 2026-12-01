import * as aws from "@pulumi/aws";
import * as p from "@pulumi/pulumi";
import { staging } from "./staging";
import { monitor } from "./alarms";
import { sampleTargets } from "./targets";
import { hostLogs } from "./logs";

const cfg = new p.Config();
const stage = p.getStack();
const accounts: Record<string,string> = { dev: "905840579680", production: "009882681002" };
if (!Object.hasOwn(accounts, stage)) throw new Error("Select dev or production");
export const entryName = cfg.require("entryName", { pattern: /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/ });
const enabled = cfg.getBoolean("enabled") === true;

function create() {
  const awsCfg = new p.Config("aws");
  if (awsCfg.get("region") !== "us-east-2" ||
      JSON.stringify(awsCfg.getObject("allowedAccountIds")) !== JSON.stringify([accounts[stage]]))
    throw new Error("Pin the Ohio region and the stage's single AWS account before enabling");
  const api = new URL(cfg.require("apiOrigin"));
  if (api.protocol !== "https:" || api.origin !== api.href.replace(/\/$/, ""))
    throw new Error("apiOrigin must be an HTTPS origin");
  const subscriber = new URL(cfg.require("healthSubscriber"));
  if (subscriber.origin !== api.origin || subscriber.search || subscriber.hash || subscriber.username || subscriber.password)
    throw new Error("healthSubscriber must be the pool API's signed SNS receiver");
  const token = cfg.require("tokenParameter", { pattern: /^\/[a-zA-Z0-9_./-]+$/ });
  const slots = cfg.requireObject<{ revision: string; ami: string }[]>("slots");
  if (slots.length !== 2 || slots.some(s => !/^[a-f0-9]{40}$/.test(s.revision) || !/^ami-[0-9a-f]{17}$/.test(s.ami)))
    throw new Error("Each AZ needs an immutable source revision and an AL2023 ARM64 AMI");
  const instanceType = cfg.require("instanceType", { allowedValues: ["m7g.large", "m7g.xlarge"] });
  const email = cfg.require("alarmEmail");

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
  rule("hosts-smtp", hostSg, "ingress", 25);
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

  const role = new aws.iam.Role("gateway", { assumeRolePolicy: JSON.stringify({ Version: "2012-10-17", Statement: [
    { Effect: "Allow", Action: "sts:AssumeRole", Principal: { Service: "ec2.amazonaws.com" } }] }) });
  const profile = new aws.iam.InstanceProfile("gateway", { role: role.name });
  const keyAccess = new aws.iam.RolePolicy("read-api-key", { role: role.name, policy: JSON.stringify({
    Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "ssm:GetParameter",
      Resource: `arn:aws:ssm:us-east-2:${accounts[stage]}:parameter${token}` }] }) });
  const transport = staging(cfg, role, vpc, hostSg, zones.map(z => z.routes));
  const logs = hostLogs(stage, vpc, hostSg, zones);
  const hosts = zones.map((z,i) => {
    const { revision, ami } = slots[i];
    const env = { MAILGW_MX_HOSTNAME: entryName, MAILGW_MX_API_URL: api.origin, ...transport.env };
    const host = new aws.ec2.Instance("mx-"+z.zone, { ami, instanceType, iamInstanceProfile: profile.name,
      subnetId: z.back.id, privateIp: z.ip, associatePublicIpAddress: false, vpcSecurityGroupIds: [hostSg.id],
      rootBlockDevice: { encrypted: true, volumeType: "gp3", volumeSize: 48, deleteOnTermination: true },
      metadataOptions: { httpEndpoint: "enabled", httpTokens: "required", httpPutResponseHopLimit: 1, httpProtocolIpv6: "disabled" },
      userDataReplaceOnChange: true,
      userData: p.interpolate`#!/bin/bash
set -euo pipefail
cat >/usr/local/sbin/install-nightmail-mx <<'INSTALL'
#!/bin/bash
set -euo pipefail
dnf install -y git
install -d /opt/nightmail
cd /opt/nightmail
git init -q
git fetch --depth=1 https://github.com/anomalyco/nightmail.git ${revision}
git checkout -q --detach FETCH_HEAD
test "$(git rev-parse HEAD)" = ${revision}
install -d -m 0750 /etc/nightmail-mx
printf %s ${Buffer.from(Object.entries(env).map(([k,v]) => k+"="+v+"\n").join("")).toString("base64")} | base64 -d > /etc/nightmail-mx/gateway.env
printf '%s\\n' '${token}' > /etc/nightmail-mx/parameter
printf '%s\\n' '${logs.urls[i]}' > /etc/nightmail-mx/log-url
bash infra/mx/host/install.sh
touch /var/lib/nightmail-mx/installed
INSTALL
chmod 0755 /usr/local/sbin/install-nightmail-mx
cat >/etc/systemd/system/mx-bootstrap.service <<'UNIT'
[Unit]
Description=Install pinned MX host release
After=network-online.target
Wants=network-online.target
ConditionPathExists=!/var/lib/nightmail-mx/installed
StartLimitIntervalSec=0
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/install-nightmail-mx
Restart=on-failure
RestartSec=30
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now --no-block mx-bootstrap.service
`,
      tags: { Name: `nightmail-mx-${stage}-${z.zone}` },
    }, { deleteBeforeReplace: true, dependsOn: [z.privateRoute, ...egress, keyAccess, ...transport.ready] });
    new aws.lb.TargetGroupAttachment("mx-"+z.zone, { targetGroupArn: tg.arn, targetId: host.id, port: 25 }, { dependsOn: [listener] });
    return host;
  });
  const { sampler } = sampleTargets(stage, subscriber, hosts, tg);
  monitor(stage, email, hosts, logs.groups, lb, tg, sampler);
  return zones.map(z => z.eip.publicIp);
}
export const addresses = enabled ? create() : [];
export const dnsRecords = addresses.map(ip => p.interpolate`${entryName}. 300 IN A ${ip}`);
export const customerRecord = `MX 10 ${entryName}.`;
export const targetHealthTopicArn = enabled ? `arn:aws:sns:us-east-2:${accounts[stage]}:nightmail-mx-${stage}-target-health` : undefined;
export const ownerSteps = (stage === "production" ? "Proposed DNS boundary: create the mx.nightmail.dev zone and delegate it at the parent. " : "") +
  "Install and renew the STARTTLS chain and key on each host; set the pool API SecureString; confirm the SNS email; publish both A records, then set both EIP PTRs to the entry name. See README before admitting a domain.";
