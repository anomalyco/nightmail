// API Gateway signs PutLogEvents, so neither mailgw nor its EC2 profile receives log or metric permissions.
import * as aws from "@pulumi/aws";
import * as p from "@pulumi/pulumi";
import { createHash } from "node:crypto";

export function hostLogs(stage: string, vpc: aws.ec2.Vpc, hosts: aws.ec2.SecurityGroup,
  slots: { zone: string; ip: string; logIp: string; back: aws.ec2.Subnet }[]) {
  const sg = new aws.ec2.SecurityGroup("log-endpoint", { vpcId: vpc.id,
    ingress: [{ protocol: "tcp", fromPort: 443, toPort: 443, securityGroups: [hosts.id] }] });
  const endpoint = new aws.ec2.VpcEndpoint("log-endpoint", { vpcId: vpc.id,
    vpcEndpointType: "Interface", privateDnsEnabled: true, serviceName: "com.amazonaws.us-east-2.execute-api",
    subnetIds: slots.map(s => s.back.id), subnetConfigurations: slots.map(s => ({ subnetId: s.back.id, ipv4: s.logIp })),
    securityGroupIds: [sg.id] });
  const groups = slots.map(s => new aws.cloudwatch.LogGroup("log-"+s.zone, {
    name: `/nightmail/mx/${stage}/${s.zone}`, retentionInDays: 14,
  }));
  const streams = groups.map((g,i) => new aws.cloudwatch.LogStream("events-"+i, { name: "events", logGroupName: g.name }));
  const role = new aws.iam.Role("deliver-logs", { assumeRolePolicy: JSON.stringify({ Version: "2012-10-17",
    Statement: [{ Effect: "Allow", Action: "sts:AssumeRole", Principal: { Service: "apigateway.amazonaws.com" } }] }) });
  const access = new aws.iam.RolePolicy("deliver-logs", { role: role.name, policy: p.jsonStringify({
    Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "logs:PutLogEvents", Resource: streams.map(s => s.arn) }] }) });

  const body = p.all([role.arn, endpoint.id]).apply(([arn, vpce]) => JSON.stringify({
    swagger: "2.0", info: { title: "MX host logs", version: "1" }, schemes: ["https"],
    "x-amazon-apigateway-endpoint-configuration": { vpcEndpointIds: [vpce] },
    "x-amazon-apigateway-policy": { Version: "2012-10-17", Statement: slots.map(s => ({
      Effect: "Allow", Principal: "*", Action: "execute-api:Invoke", Resource: `execute-api:/live/POST/${s.zone}`,
      Condition: { StringEquals: { "aws:SourceVpce": vpce }, IpAddress: { "aws:VpcSourceIp": s.ip+"/32" } },
    })) },
    paths: Object.fromEntries(slots.map(s => ["/"+s.zone, { post: {
      responses: { "200": { description: "Delivered" }, "400": { description: "Rejected" }, "500": { description: "Retry" } },
      "x-amazon-apigateway-integration": { type: "aws", credentials: arn, httpMethod: "POST",
        uri: "arn:aws:apigateway:us-east-2:logs:action/PutLogEvents", passthroughBehavior: "never",
        requestParameters: { "integration.request.header.Content-Type": "'application/x-amz-json-1.1'",
          "integration.request.header.X-Amz-Target": "'Logs_20140328.PutLogEvents'" },
        requestTemplates: { "application/json": `{"logGroupName":"/nightmail/mx/${stage}/${s.zone}","logStreamName":"events","logEvents":$input.json('$.logEvents')}` },
        responses: { "2\\d{2}": { statusCode: "200" }, "4\\d{2}": { statusCode: "400" }, default: { statusCode: "500" } },
      },
    } }])),
  }));
  const api = new aws.apigateway.RestApi("private-logs", { body, putRestApiMode: "merge",
    endpointConfiguration: { types: "PRIVATE", vpcEndpointIds: [endpoint.id] } });
  const snapshot = new aws.apigateway.Deployment("private-logs", { restApi: api.id,
    triggers: { definition: body.apply(b => createHash("sha256").update(b).digest("hex")) } });
  const live = new aws.apigateway.Stage("private-logs", { restApi: api.id, deployment: snapshot.id, stageName: "live" },
    { dependsOn: [access] });
  return { groups, apiId: api.id, ready: live };
}
