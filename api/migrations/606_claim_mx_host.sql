SET LOCAL lock_timeout='1s';
-- A domain added to the shared pool while NIGHTMAIL_RECEIVING_MX is on points its receiving MX record at our own mail
-- server's hostname (src/mailbox/dns.ts expectedMx), recorded here once when its claim is made (src/domains/claims.ts
-- reserveClaim) and never changed. Null, as for every claim made before: Amazon SES's inbound host, as before.
ALTER TABLE domain_claims ADD COLUMN mx_host text CONSTRAINT domain_claims_mx_host CHECK (mx_host ~ '^[a-z0-9][a-z0-9.-]{2,238}[a-z]$');
