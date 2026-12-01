// Execute the real Pulumi program against in-process mocks. No provider plugins or account calls.
import assert from "node:assert/strict";
import * as p from "@pulumi/pulumi";
import type { MockResourceArgs } from "@pulumi/pulumi/runtime/mocks";

const enabled = process.argv.includes("--on");
const resources: MockResourceArgs[] = [];
await p.runtime.setMocks({
  newResource(r) {
    resources.push(r);
    return { id: r.name + "-id", state: { name: r.name, arn: "arn:mock:" + r.name, arnSuffix: r.name,
      publicIp: "192.0.2.1", prefixListId: "pl-s3", ...r.inputs } };
  },
  call(r) { throw new Error("Unexpected provider lookup: " + r.token); }
}, "nightmail-mx", "dev", false);
const cfg = { enabled: String(enabled), entryName: "mx.example.org", apiOrigin: "https://api.example.org",
  healthSubscriber: "https://api.example.org/health-targets", instanceType: "m7g.large", bucket: "example-mx", tokenParameter: "/example/key", alarmEmail: "operator@example.org",
  slots: JSON.stringify(["a","b"].map(() => ({revision: "1".repeat(40), ami: "ami-0123456789abcdef0"}))) };
p.runtime.setAllConfig(Object.fromEntries(Object.entries(cfg).map(([k,v]) => ["nightmail-mx:"+k,v])));
p.runtime.setConfig("aws:region", "us-east-2");
p.runtime.setConfig("aws:allowedAccountIds", JSON.stringify(["905840579680"]));
await p.runtime.runInPulumiStack(async () => (await import("./index")).addresses);
await p.runtime.disconnect();
const all = (type: string) => resources.filter(r => r.type === type).map(r => r.inputs);
if (!enabled) {
  assert.equal(resources.filter(r => r.type.startsWith("aws:")).length, 0);
} else {
  const [lb] = all("aws:lb/loadBalancer:LoadBalancer"), [tg] = all("aws:lb/targetGroup:TargetGroup");
  assert.equal(lb.subnetMappings.length, 2);
  assert.equal(new Set(lb.subnetMappings.map((s: any) => s.allocationId)).size, 2);
  assert.equal(lb.enableCrossZoneLoadBalancing, true);
  assert.deepEqual([tg.targetType, tg.port, tg.protocol, tg.preserveClientIp, tg.proxyProtocolV2], ["instance",25,"TCP","true",false]);
  assert.deepEqual([tg.healthCheck.protocol,tg.healthCheck.path,tg.healthCheck.port,tg.healthCheck.matcher], ["HTTP","/health","8080","200"]);
  assert.deepEqual([tg.healthCheck.interval, tg.healthCheck.timeout, tg.healthCheck.healthyThreshold, tg.healthCheck.unhealthyThreshold],
    [10, 5, 2, 2]);
  assert.equal(tg.targetHealthStates[0].enableUnhealthyConnectionTermination, false);
  assert.ok(tg.targetHealthStates[0].unhealthyDrainingInterval >= 100);
  assert.equal(tg.connectionTermination, false);
  assert.ok(Number(tg.deregistrationDelay) >= 100);
  const [listener] = all("aws:lb/listener:Listener");
  assert.deepEqual([listener.port, listener.protocol, listener.tcpIdleTimeoutSeconds], [25, "TCP", 350]);
  const hosts = all("aws:ec2/instance:Instance");
  assert.equal(hosts.length, 2);
  for (const h of hosts) {
    assert.equal(h.associatePublicIpAddress, false);
    assert.equal(h.metadataOptions.httpTokens, "required");
    assert.equal(h.metadataOptions.httpPutResponseHopLimit, 1);
    assert.equal(h.metadataOptions.httpProtocolIpv6, "disabled");
  }
  const ids = all("aws:lb/targetGroupAttachment:TargetGroupAttachment").map(a => a.targetId);
  assert.equal(new Set(ids).size, 2);
  const statements = all("aws:iam/rolePolicy:RolePolicy").filter(r => r.role === "gateway")
    .flatMap(r => JSON.parse(r.policy).Statement);
  assert.deepEqual(statements.map(s => s.Action).sort(), ["s3:PutObject","ssm:GetParameter"]);
  const put = statements.find(s => s.Action === "s3:PutObject");
  assert.equal(put.Resource, "arn:aws:s3:::example-mx/staging/mx-*");
  assert.equal(put.Condition.StringEquals["s3:if-none-match"], "*");
  assert.ok(put.Condition.StringEquals["aws:SourceVpce"]);
  assert.equal(all("aws:ec2/vpcEndpoint:VpcEndpoint").filter(e => e.vpcEndpointType === "Gateway").length, 1);
  assert.deepEqual(new Set(all("aws:ec2/subnet:Subnet").map(s => s.availabilityZone)), new Set(["us-east-2a","us-east-2b"]));
  const [logs] = all("aws:apigateway/restApi:RestApi");
  assert.equal(logs.endpointConfiguration.types, "PRIVATE");
  const logPolicy = JSON.parse(logs.body)["x-amazon-apigateway-policy"].Statement;
  assert.deepEqual(logPolicy.map((s: any) => s.Condition.IpAddress["aws:VpcSourceIp"]).sort(),
    hosts.map(h => h.privateIp+"/32").sort());
  const [intake] = all("aws:ec2/vpcEndpoint:VpcEndpoint").filter(e => e.vpcEndpointType === "Interface");
  assert.equal(intake.subnetConfigurations.length, 2);
  assert.ok(intake.subnetConfigurations.every((s: any) => !hosts.some(h => h.privateIp === s.ipv4)));
  const rules = all("aws:ec2/securityGroupRule:SecurityGroupRule");
  assert.deepEqual(rules.filter(r => r.securityGroupId === "hosts-id" && r.type === "ingress").map(r => r.fromPort).sort(),
    [25, 8080]);
  assert.equal(rules.find(r => r.type === "ingress" && r.fromPort === 8080)?.sourceSecurityGroupId, "entry-id");
  const alarms = all("aws:cloudwatch/metricAlarm:MetricAlarm");
  assert.equal(alarms.length, 16);
  for (const n of [1,2]) {
    const a = alarms.find(a => a.name.endsWith("healthy-below-"+n));
    assert.deepEqual([a.threshold, a.period, a.evaluationPeriods, a.treatMissingData], [n, 60, n, "breaching"]);
  }
  const skipped = alarms.find(a => a.name.endsWith("SpamNotScanned"));
  assert.equal(skipped.threshold, 2);
  assert.ok(skipped.metricQueries.some((q:any) => q.expression?.includes("errors >= 3")));
  assert.equal(all("aws:route53/record:Record").length, 0);
}
console.log(enabled ? "Two-zone resource contract passed" : "Disabled stack registers no AWS resources");
