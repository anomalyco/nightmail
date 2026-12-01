import { build, outputs } from "./stack";
import { operator } from "./rollout";

export const { addresses, entryName, dnsRecords, customerRecord, targetHealthTopicArn, ownerSteps } = outputs(build(operator));
