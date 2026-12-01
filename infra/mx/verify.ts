// Execute the real Pulumi program against in-process mocks. No provider plugins or account calls.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { drill, fingerprint, inspectSnapshot, maintenance, operator, releaseFloor, verifyPeer, type Slot, type Snapshot } from "./rollout";
import { verifyRetention } from "./staging";
import * as p from "@pulumi/pulumi";
import type { MockResourceArgs } from "@pulumi/pulumi/runtime/mocks";

const enabled = process.argv.includes("--on");
const stage = process.argv.includes("--production") ? "production" : "dev";
const account = stage === "dev" ? "905840579680" : "009882681002";
const shortRetention = process.argv.includes("--short-retention");
const resources: MockResourceArgs[] = [];
await p.runtime.setMocks({
  newResource(r) {
    resources.push(r);
    if (r.type === "aws:s3/bucketLifecycleConfiguration:BucketLifecycleConfiguration") {
      assert.match(r.id ?? "", /^example-mx-[ab]$/); // read an existing policy, never register one
      return { id: r.id, state: {rules: [{status:"Enabled", expiration:{days:shortRetention ? 5 : 6}}]} };
    }
    return { id: r.name + "-id", state: { name: r.name, arn: "arn:mock:" + r.name, arnSuffix: r.name,
      publicIp: "192.0.2.1", prefixListId: "pl-s3", ...r.inputs } };
  },
  call(r) { throw new Error("Unexpected provider lookup: " + r.token); }
}, "nightmail-mx", stage, false, "organization");
const pins = { recording: "a".repeat(40), records: "f".repeat(40) };
const slots: Slot[] = ["a","b"].map((zone,i) => ({revision:String(i+1).repeat(40), ami:"ami-"+String(i+1).repeat(17),
  instanceType:stage === "production" ? "m7g.xlarge" : "m7g.large", apiOrigin:`https://${zone}.example.org`,
  bucket:"example-mx-"+zone, tokenParameter:"/example/"+zone}));
const cfg = { enabled: String(enabled), entryName: stage === "dev" ? "inbound.mx-lab.dev.nightmail.dev" : "inbound.mx.nightmail.dev", drillRecipient:"drill@example.org",
  healthSubscriber:slots[0].apiOrigin+"/health-targets", alarmEmail:"operator@example.org", slots:JSON.stringify(slots) };
p.runtime.setAllConfig(Object.fromEntries(Object.entries(cfg).map(([k,v]) => ["nightmail-mx:"+k,v])));
p.runtime.setConfig("aws:region", "us-east-2");
p.runtime.setConfig("aws:allowedAccountIds", JSON.stringify([account]));
const empty: Snapshot = {version:3, deployment:{resources:[]}};
const live: Snapshot = {version:3, deployment:{resources:[
  {type:"aws:lb/targetGroup:TargetGroup", urn:"::smtp", id:"group"},
  ...["a","b"].flatMap(z => ["aws:ec2/instance:Instance","aws:lb/targetGroupAttachment:TargetGroupAttachment"].map(type =>
    ({type, urn:"::mx-"+z, id:"id-"+z, protect:true, outputs:{tags:{MxRelease:"old",MxLogApi:"abcdefghij"}}}))) ]}};
const template = readFileSync(new URL("./host/cloud-init.sh", import.meta.url),"utf8").trimEnd();
const io = {
  checkpoint: () => empty,
  releases: (s: Slot[]) => releaseFloor(s, pins, () => true),
  bootstrap: () => template,
  peer: () => { throw new Error("unexpected peer check"); }
};
const protectedNames: string[] = [];
await p.runtime.runInPulumiStack(async () => {
  const {build,outputs} = await import("./stack");
  p.runtime.registerStackTransformation(args => {
    if (args.opts.protect) protectedNames.push(args.type+"::"+args.name);
    return undefined;
  });
  if (enabled) {
    p.runtime.setConfig("nightmail-mx:entryName","changed.example.org");
    assert.throws(() => build(io),/permanent/);
    p.runtime.setConfig("nightmail-mx:entryName",cfg.entryName);
    for (const [feature,pin] of Object.entries(pins)) {
      assert.throws(() => releaseFloor(slots,{...pins,[feature]:null},() => true), /enable blocked/);
      assert.throws(() => releaseFloor(slots,pins,(base,tip) => !(base === pin && tip === "origin/dev")), /enable blocked/);
    }
    assert.throws(() => releaseFloor(slots,pins,(base,tip) => !(base === slots[1].revision && tip === "origin/dev")), /reviewed dev descendant/);
    assert.throws(() => build({...io, releases:operator.releases}), /enable blocked/);
    for (const [feature,missing] of Object.entries(pins))
      for (const slot of slots)
        assert.throws(() => build({...io, releases: s => releaseFloor(s,pins,
          (base,tip) => base !== missing || tip !== slot.revision)}), new RegExp(feature));
    assert.throws(() => build({...io,checkpoint:() => live}), /both MX slots/);
    // A replacement of B inspects A's actual ID, not an address from the shared entry.
    const previous = structuredClone(live);
    const saved = inspectSnapshot(previous);
    saved.hosts[0]!.outputs!.tags!.MxRelease = fingerprint({...slots[0],userData:slots[0].revision});
    saved.hosts[1]!.protect = saved.attachments[1]!.protect = false;
    p.runtime.setConfig("nightmail-mx:maintenanceSlot","b");
    const peerIO = {...io, checkpoint:() => previous, bootstrap:(rev: string) => rev,
      peer:(...args: Parameters<typeof operator.peer>) => {
        assert.deepEqual(args,[account,"id-a","group",drill(stage,cfg.drillRecipient,cfg.entryName).name]);
        throw new Error("peer receipt required");
      }};
    assert.throws(() => build(peerIO), /peer receipt required/);
    p.runtime.setAllConfig(Object.fromEntries(Object.entries({...cfg}).map(([k,v]) => ["nightmail-mx:"+k,v])));
    p.runtime.setConfig("aws:region","us-east-2");
    p.runtime.setConfig("aws:allowedAccountIds",JSON.stringify([account]));
  } else {
    assert.throws(() => build({...io,checkpoint:() => live}), /disable a provisioned/);
  }
  return outputs(build(io));
});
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
  for (const [i,z] of ["a","b"].entries()) {
    const host = hosts.find(h => h.tags.Name.endsWith("-"+z));
    assert.equal(host.ami, slots[i].ami);
    assert.equal(host.instanceType, slots[i].instanceType);
    assert.ok(host.userData.includes(slots[i].revision) && host.userData.includes(slots[i].tokenParameter));
    const env = Buffer.from(host.userData.match(/printf %s (\S+) \| base64/)[1], "base64").toString();
    for (const value of [slots[i].apiOrigin, slots[i].bucket, "MAILGW_MX_SLOT="+z.toUpperCase()]) assert.ok(env.includes(value));
    assert.ok(host.userData.includes("private-logs-id.execute-api.us-east-2.amazonaws.com/live/"+z));
    assert.equal(host.tags.MxRelease, fingerprint({ami:host.ami, instanceType:host.instanceType, userData:host.userData}));
    for (const type of ["aws:ec2/instance:Instance","aws:lb/targetGroupAttachment:TargetGroupAttachment"])
      assert.ok(protectedNames.includes(type+"::mx-"+z));
    const statements = all("aws:iam/rolePolicy:RolePolicy").filter(r => r.role === "gateway-"+z)
      .flatMap(r => JSON.parse(r.policy).Statement);
    assert.deepEqual(statements.map(s => s.Action).sort(), ["s3:PutObject","ssm:GetParameter"]);
    const put = statements.find(s => s.Action === "s3:PutObject");
    assert.equal(put.Resource, `arn:aws:s3:::example-mx-${z}/staging/mx-*`);
    assert.equal(put.Condition.StringEquals["s3:if-none-match"], "*");
    assert.ok(put.Condition.StringEquals["aws:SourceVpce"]);
    assert.equal(statements.find(s => s.Action === "ssm:GetParameter").Resource, `arn:aws:ssm:us-east-2:${account}:parameter/example/${z}`);
  }
  assert.equal(all("aws:s3/bucketLifecycleConfiguration:BucketLifecycleConfiguration").length, stage === "production" ? 2 : 0);
  assert.equal(all("aws:ec2/vpcEndpoint:VpcEndpoint").filter(e => e.vpcEndpointType === "Gateway").length, 1);
  assert.deepEqual(new Set(all("aws:ec2/subnet:Subnet").map(s => s.availabilityZone)), new Set(["us-east-2a","us-east-2b"]));
  const [logs] = all("aws:apigateway/restApi:RestApi");
  assert.equal(logs.endpointConfiguration.types, "PRIVATE");
  assert.equal(logs.putRestApiMode, "merge");
  assert.ok(JSON.parse(logs.body)["x-amazon-apigateway-endpoint-configuration"].vpcEndpointIds.includes("log-endpoint-id"));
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
  assert.equal(rules.find(r => r.securityGroupId === "hosts-id" && r.type === "ingress" && r.fromPort === 25)?.sourceSecurityGroupId, "entry-id");
  const [sampler] = all("aws:lambda/function:Function");
  const group = all("aws:cloudwatch/logGroup:LogGroup").find(g => g.name === "/aws/lambda/"+sampler.name);
  assert.equal(group?.retentionInDays, 14);
  const policy = all("aws:iam/rolePolicy:RolePolicy").flatMap(r => JSON.parse(r.policy).Statement);
  assert.ok(policy.some(s => s.Action.includes("logs:CreateLogStream") && s.Action.includes("logs:PutLogEvents") && s.Resource === "arn:mock:sampler-log:*"));
  const alarms = all("aws:cloudwatch/metricAlarm:MetricAlarm");
  assert.ok(!alarms.some(a => a.metricName === "TCP_Client_Reset_Count"));
  for (const n of [1,2]) {
    const a = alarms.find(a => a.name.endsWith("healthy-below-"+n));
    assert.deepEqual([a.threshold, a.period, a.evaluationPeriods, a.treatMissingData], [n, 60, n, "breaching"]);
  }
  const filters = all("aws:cloudwatch/logMetricFilter:LogMetricFilter");
  const patterns = (metric: string) => filters.filter(f => f.metricTransformation.name === metric).map(f => f.pattern);
  for (const z of ["a","b"]) {
    const a = alarms.find(a => a.metricName === "Heartbeat-"+z);
    assert.deepEqual([a.period,a.evaluationPeriods,a.threshold,a.treatMissingData,a.comparisonOperator],[60,2,1,"breaching","LessThanThreshold"]);
    assert.deepEqual(patterns("Heartbeat-"+z), ['{ $.code = "MX_HOST" }']);
    assert.equal(filters.find(f => f.metricTransformation.name === "Heartbeat-"+z)?.metricTransformation.defaultValue,"0");
    assert.equal(alarms.find(a => a.metricName === "ClockWarning-"+z)?.threshold,1);
    for (const [name,field] of Object.entries({FdFree:"fd_free",ConntrackFree:"conntrack_free",ClockErrorMs:"clock_error_ms",
      ClockWarning:"clock_warning",DnssecGood:"dnssec_good",DnssecBogus:"dnssec_bogus",SignatureAge:"signature_age_s"})) {
      const [g] = filters.filter(f => f.metricTransformation.name === name+"-"+z);
      assert.equal(g.metricTransformation.value,"$."+field);
    }
  }
  for (const [name,key] of [["UnplannedRestart","unplanned_restart"],["Illegal5xx","illegal_5xx"]]) {
    assert.equal(alarms.find(a => a.metricName === name)?.threshold,1);
    assert.ok(patterns(name).length === 2 && patterns(name).every(p => p.includes(key+" IS TRUE")));
  }
  assert.ok(patterns("SpamNotScanned").every(p => ["MX_SPAM_SCAN_UNFINISHED","mailScan","spamNotScanned"].every(k => p.includes(k))));
  assert.ok(patterns("CommitFailed").every(p => p.includes("commitFailed")));
  assert.equal(new Set(filters.map(f => f.metricTransformation.name)).size,27);
  assert.equal(alarms.length,21);
  const skipped = alarms.find(a => a.name.endsWith("SpamNotScanned"));
  assert.equal(skipped.threshold, 2);
  assert.ok(skipped.metricQueries.some((q:any) => q.expression?.includes("errors >= 3")));
  assert.equal(all("aws:route53/record:Record").length, 0);
}
const state = inspectSnapshot(live);
assert.throws(() => inspectSnapshot({...live,deployment:{...live.deployment,pending_operations:[{}]}}));
assert.throws(() => maintenance(state, undefined, 1), /Arm/);
assert.equal(maintenance(state,"a",undefined),0);
assert.throws(() => maintenance(state,"a",0), /unlocked/);
state.hosts[0]!.protect = state.attachments[0]!.protect = false;
assert.equal(maintenance(state,"a",0),0);
assert.throws(() => maintenance(state,"a",1), /unlocked/);
assert.throws(() => maintenance(state,"b",undefined), /Lock/);
const now = Date.now();
const doc = drill(stage,"drill@example.org","mx.example.org").name;
const receipt = {ResponseCode:0, Status:"Success", InstanceId:"id-a", DocumentName:doc,
  ExecutionEndDateTime:new Date(now-15*60000).toISOString(), StandardOutputContent:"slot delivery accepted\n"};
const target = {Target:{Id:"id-a"},TargetHealth:{State:"healthy"}};
verifyPeer("id-a",doc,target,receipt,now);
for (const change of [{InstanceId:"id-b"},{DocumentName:"another"},{Status:"Failed"},{ResponseCode:1},
  {StandardOutputContent:""},{ExecutionEndDateTime:new Date(now+1).toISOString()},{ExecutionEndDateTime:new Date(now-15*60000-1).toISOString()}])
  assert.throws(() => verifyPeer("id-a",doc,target,{...receipt,...change},now));
for (const bad of [{...target,Target:{Id:"id-b"}},{...target,TargetHealth:{State:"draining"}}])
  assert.throws(() => verifyPeer("id-a",doc,bad,receipt,now));
const early = {status:"Enabled",expiration:{days:5}};
for (const rule of [early,{...early,filter:{and:{prefix:"staging/mx-special"}}},{...early,expiration:{date:"2027-01-01"}}])
  assert.throws(() => verifyRetention([rule]), /six days/);
verifyRetention([{...early,status:"Disabled"},{...early,prefix:"elsewhere/"},{...early,expiration:{days:6}}]);
assert.throws(() => verifyRetention(undefined));
if (enabled && stage === "production" && !shortRetention) {
  const negative = spawnSync(process.execPath, [import.meta.filename,"--on","--production","--short-retention"], {encoding:"utf8"});
  assert.notEqual(negative.status,0);
  assert.match(negative.stderr,/Production staging must retain every MX object/);
}
console.log(enabled ? "Two-zone resource contract passed" : "Disabled stack registers no AWS resources");
