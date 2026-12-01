// The current gateway stages a body before calling the API. All AWS access for that transport lives here.
import * as aws from "@pulumi/aws";
import * as p from "@pulumi/pulumi";

export function stagingEnv(bucket: string) {
  return { MAILGW_MX_BUCKET: bucket, MAILGW_MX_REGION: "us-east-2" };
}

type ExpiryRule = { status: string; prefix?: string; filter?: { prefix?: string; and?: {prefix?: string} };
  expiration?: { days?: number; date?: string; expiredObjectDeleteMarker?: boolean } };
export function verifyRetention(rules: ExpiryRule[] | undefined) {
  if (!Array.isArray(rules)) throw new Error("Cannot verify production staging retention");
  for (const rule of rules) {
    const prefix = rule.filter?.and?.prefix || rule.filter?.prefix || rule.prefix || "";
    const expiry = rule.expiration;
    if (rule.status === "Disabled" || !expiry || !("staging/mx-".startsWith(prefix) || prefix.startsWith("staging/mx-"))) continue;
    if (!expiry.date && (expiry.expiredObjectDeleteMarker || (expiry.days ?? 0) >= 6)) continue;
    throw new Error("Production staging must retain every MX object for at least six days");
  }
}

export function productionRetention(buckets: string[]) {
  return p.all([...new Set(buckets)].map(bucket =>
    aws.s3.BucketLifecycleConfiguration.get("retention-"+bucket, bucket).rules.apply(verifyRetention)));
}

export function staging(vpc: aws.ec2.Vpc, hosts: aws.ec2.SecurityGroup, routes: aws.ec2.RouteTable[]) {
  const endpoint = new aws.ec2.VpcEndpoint("receiving-s3", {
    vpcId: vpc.id, vpcEndpointType: "Gateway", serviceName: "com.amazonaws.us-east-2.s3",
    routeTableIds: routes.map(r => r.id),
  });
  const https = new aws.ec2.SecurityGroupRule("receiving-s3-https", {
    type: "egress", securityGroupId: hosts.id, protocol: "tcp", fromPort: 443, toPort: 443,
    prefixListIds: [endpoint.prefixListId],
  });
  return (zone: string, bucket: string, role: aws.iam.Role) => [https, new aws.iam.RolePolicy("stage-once-"+zone, {
    role: role.name, policy: p.jsonStringify({ Version: "2012-10-17", Statement: [{
      Effect: "Allow", Action: "s3:PutObject", Resource: `arn:aws:s3:::${bucket}/staging/mx-*`,
      Condition: { StringEquals: { "s3:if-none-match": "*", "aws:SourceVpce": endpoint.id } },
    }] }),
  })];
}
