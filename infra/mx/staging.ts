// The current gateway stages a body before calling the API. All AWS access for that transport lives here.
import * as aws from "@pulumi/aws";
import * as p from "@pulumi/pulumi";

export function staging(config: p.Config, role: aws.iam.Role, vpc: aws.ec2.Vpc, hosts: aws.ec2.SecurityGroup,
  routes: aws.ec2.RouteTable[]) {
  const bucket = config.require("bucket", { pattern: /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/ });
  const endpoint = new aws.ec2.VpcEndpoint("receiving-s3", {
    vpcId: vpc.id, vpcEndpointType: "Gateway", serviceName: "com.amazonaws.us-east-2.s3",
    routeTableIds: routes.map(r => r.id),
  });
  const https = new aws.ec2.SecurityGroupRule("receiving-s3-https", {
    type: "egress", securityGroupId: hosts.id, protocol: "tcp", fromPort: 443, toPort: 443,
    prefixListIds: [endpoint.prefixListId],
  });
  const access = new aws.iam.RolePolicy("stage-once", {
    role: role.name, policy: p.jsonStringify({ Version: "2012-10-17", Statement: [{
      Effect: "Allow", Action: "s3:PutObject", Resource: `arn:aws:s3:::${bucket}/staging/mx-*`,
      Condition: { StringEquals: { "s3:if-none-match": "*", "aws:SourceVpce": endpoint.id } },
    }] }),
  });
  return { env: { MAILGW_MX_BUCKET: bucket, MAILGW_MX_REGION: "us-east-2" }, ready: [access, https] };
}
