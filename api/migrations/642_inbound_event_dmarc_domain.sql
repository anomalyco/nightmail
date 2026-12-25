SET LOCAL lock_timeout='2s';
-- Include dmarcDomain in message.received and message.junk event data when DMARC passed and ingest
-- confirmed the single literal From domain (msg->>'dmarc_domain'), so consumers can bind a PASS verdict
-- to the exact domain they parsed. Replaces mail_store_ritual_plan (from 611) and
-- mail_store_incoming_batch (from 427) with only that event-data expression changed; no table or data changes.
CREATE OR REPLACE FUNCTION public.mail_store_ritual_plan(msg jsonb, file_items jsonb, refs_json jsonb, envelopes jsonb, authenticated_from boolean, can_create boolean, plan jsonb)
 RETURNS TABLE(queued_count integer, wait_ms double precision, hold_ms double precision)
 LANGUAGE plpgsql
AS $function$
DECLARE wid text:=msg->>'workspace_id'; received timestamptz:=(msg->>'received_at')::timestamptz; dmarc text:=msg#>>'{verdicts,dmarc}'; is_spam boolean:=(msg->>'spam')::boolean;
started timestamptz:=clock_timestamp(); locked timestamptz; published jsonb; previous_jit text;
BEGIN
 INSERT INTO mailbox_write_lanes(workspace_id,lane) VALUES(wid,'ingest') ON CONFLICT(workspace_id,lane) DO UPDATE SET lane=excluded.lane WHERE false;
 IF EXISTS (SELECT FROM jsonb_to_recordset(envelopes) v(addr text) JOIN mailbox_addresses a ON a.workspace_id=wid AND a.address IN(v.addr,regexp_replace(v.addr,'[+][^@]*@','@')) JOIN mailboxes b ON b.id=a.mailbox_id WHERE b.delete_after<=statement_timestamp() AND NOT a.address LIKE '%.sandbox.invalid') THEN
  INSERT INTO mailbox_write_lanes(workspace_id,lane) VALUES(wid,'address') ON CONFLICT(workspace_id,lane) DO UPDATE SET lane=excluded.lane WHERE false;
  DELETE FROM mailbox_addresses a USING mailboxes b,jsonb_to_recordset(envelopes) v(addr text) WHERE a.mailbox_id=b.id AND a.workspace_id=wid AND b.delete_after<=statement_timestamp() AND NOT a.address LIKE '%.sandbox.invalid' AND a.address IN(v.addr,regexp_replace(v.addr,'[+][^@]*@','@'));
 END IF;
 -- A released implicit owner may now resolve via a rule, catch-all, or another owner.
 -- Reclaim rather than committing its old address-tier decision as an unrouted message.
 IF plan IS NOT NULL THEN
  IF EXISTS(SELECT FROM jsonb_array_elements(plan->'recipients') p CROSS JOIN jsonb_array_elements_text(p->'inboxes') dest(id)
     WHERE NOT coalesce((p->'added') ? dest.id,false) AND p->>'route' IS NULL AND p->>'tier' IN ('address','subaddress') AND NOT EXISTS(
       SELECT FROM mailbox_addresses a JOIN mailboxes b ON b.id=a.mailbox_id AND b.workspace_id=a.workspace_id
       WHERE a.workspace_id=wid AND a.mailbox_id=dest.id AND a.address IN(p->>'address',regexp_replace(p->>'address','[+][^@]*@','@')) AND (b.delete_after IS NULL OR b.delete_after>statement_timestamp()))) THEN
   RAISE EXCEPTION 'Address ownership changed; reclaim receipt' USING ERRCODE='40001';
  END IF;
  plan:=mail_apply_route(wid,plan,received,dmarc);
 END IF;
 can_create:=can_create AND NOT is_spam AND EXISTS(SELECT FROM jsonb_to_recordset(envelopes) AS v(addr text) JOIN mailbox_domains d ON d.workspace_id=wid AND coalesce(d.receiving_host,d.name)=split_part(addr,'@',2) AND d.catch_all='create_mailbox' WHERE (plan IS NULL OR EXISTS(SELECT FROM jsonb_array_elements(plan->'recipients') p WHERE p->>'address'=addr AND p->>'tier'='default')) AND NOT EXISTS(SELECT FROM mailbox_addresses a WHERE a.workspace_id=wid AND a.address IN (addr,regexp_replace(addr,'[+][^@]*@','@'))));
 IF can_create OR msg->>'lifecycle'='ephemeral' THEN INSERT INTO mailbox_write_lanes(workspace_id,lane) VALUES(wid,'address') ON CONFLICT(workspace_id,lane) DO UPDATE SET lane=excluded.lane WHERE false; END IF;
 IF plan IS NOT NULL AND jsonb_array_length(plan->'recipients')>0 AND NOT EXISTS(SELECT FROM jsonb_array_elements(plan->'recipients') r WHERE NOT (r->>'dropped')::boolean) THEN
  UPDATE mail_receipts SET status='processed',processed_at=now(),routing=mail_routing_trace(plan) WHERE workspace_id=wid AND ses_message_id=msg->>'ses_message_id' AND status='pending' AND recipients=msg->'envelope_to';
  queued_count:=0; wait_ms:=0; hold_ms:=0; RETURN NEXT; RETURN;
 END IF;
 PERFORM mail_inbox_precheck(wid,msg);
 locked:=clock_timestamp();
 previous_jit:=current_setting('jit');
 SET LOCAL jit=off;
 WITH delivery AS MATERIALIZED (
    SELECT x.* FROM jsonb_populate_record(NULL::mail_messages,msg::jsonb) x
    JOIN mail_receipts r ON r.workspace_id=x.workspace_id AND r.ses_message_id=x.ses_message_id AND r.status='pending'
    WHERE r.recipients=x.envelope_to FOR UPDATE OF r
  ), extended AS (UPDATE mail_messages old SET envelope_to=(SELECT jsonb_agg(a ORDER BY n) FROM (SELECT a,min(n) AS n FROM jsonb_array_elements_text(old.envelope_to||x.envelope_to) WITH ORDINALITY e(a,n) GROUP BY a) u),lifecycle=CASE WHEN 'kept' IN (old.lifecycle,x.lifecycle) THEN 'kept' WHEN x.lifecycle='default' THEN 'default' ELSE old.lifecycle END,raw_bucket=CASE WHEN (old.lifecycle='ephemeral' OR x.lifecycle='kept') THEN x.raw_bucket ELSE old.raw_bucket END,raw_key=CASE WHEN (old.lifecycle='ephemeral' OR x.lifecycle='kept') THEN x.raw_key ELSE old.raw_key END FROM delivery x WHERE old.workspace_id=x.workspace_id AND old.id=x.id RETURNING old.*
  ), promoted_files AS (UPDATE mail_attachments a SET bucket=f->>'bucket',storage_key=f->>'storageKey' FROM extended x,jsonb_array_elements(file_items) f WHERE x.lifecycle IN ('default','kept') AND a.workspace_id=x.workspace_id AND a.message_id=x.id AND a.id=f->>'id' AND a.storage_key LIKE 'e/%'), input AS MATERIALIZED (SELECT x.* FROM delivery x WHERE NOT EXISTS(SELECT FROM extended)
  ), known AS MATERIALIZED (
    -- A delivery is the stored message only if they agree on who it is from, where replies go, its addressing and dates,
    -- its stored text, HTML and attachments, and how it was authenticated and scanned. Otherwise it is stored as its own
    -- message. Copies kept apart share the first copy's thread (below), so the copies compared are the first copy and, of
    -- the thread's 200 most recent messages, the 8 most recent other copies of this Message-ID; in a longer thread an
    -- agreeing copy outside those is not found and the delivery is stored as a message of its own.
    -- The earliest agreeing copy is the one it becomes.
    SELECT old.* FROM input x JOIN mail_message_ids i USING(workspace_id,message_id)
    JOIN mail_messages first ON first.id=i.mail_message_id AND first.workspace_id=x.workspace_id AND first.direction='inbound'
    CROSS JOIN LATERAL (SELECT o.id FROM (
        SELECT first.id
        UNION ALL (SELECT w.id FROM (SELECT m.id,m.received_at,m.message_id,m.direction FROM mail_messages m
            WHERE m.thread_id=first.thread_id AND m.workspace_id=x.workspace_id ORDER BY m.received_at DESC LIMIT 200) w
          WHERE w.message_id=x.message_id AND w.direction='inbound' AND w.id<>first.id ORDER BY w.received_at DESC LIMIT 8)
      ) c JOIN mail_messages o ON o.id=c.id AND o.workspace_id=x.workspace_id
      -- CASE evaluates in order: the bodies and the per-message lookups only for a copy that agrees on everything else.
      WHERE CASE WHEN x.status<>'unparsed' AND o.status<>'unparsed' AND (o.lifecycle=x.lifecycle OR o.lifecycle='default' AND x.lifecycle='ephemeral')
        AND o.spam=x.spam AND o.automated=x.automated AND o.body_truncated IS NOT DISTINCT FROM x.body_truncated AND o.attachment_count=x.attachment_count
        AND o.sent_at IS NOT DISTINCT FROM x.sent_at AND o.from_address=x.from_address AND o.from_name IS NOT DISTINCT FROM x.from_name AND o.subject=x.subject
        AND o.in_reply_to IS NOT DISTINCT FROM x.in_reply_to AND o.reply_to IS NOT DISTINCT FROM x.reply_to AND o."to" IS NOT DISTINCT FROM x."to"
        AND o.cc IS NOT DISTINCT FROM x.cc AND o."references" IS NOT DISTINCT FROM x."references"
        -- The envelope sender's domain (after its last @), which SPF speaks for; its local part may name each recipient.
        AND CASE WHEN strpos(o.envelope_from,'@')>0 THEN '@'||lower(split_part(o.envelope_from,'@',-1)) ELSE lower(o.envelope_from) END IS NOT DISTINCT FROM CASE WHEN strpos(x.envelope_from,'@')>0 THEN '@'||lower(split_part(x.envelope_from,'@',-1)) ELSE lower(x.envelope_from) END
        -- The verdicts as received, the author-verified result recorded with them, and those worked out from the headers
        -- compared here; not a workspace program's results.
        AND ARRAY(SELECT o.verdicts->k FROM unnest(ARRAY['spf','dkim','dmarc','spam','virus','simulated','forwardEligible','ritualVerified','toCount','ccCount','replyToCount','referencesCount']) k)=ARRAY(SELECT x.verdicts->k FROM unnest(ARRAY['spf','dkim','dmarc','spam','virus','simulated','forwardEligible','ritualVerified','toCount','ccCount','replyToCount','referencesCount']) k)
        AND octet_length(o.text) IS NOT DISTINCT FROM octet_length(x.text) AND octet_length(o.html) IS NOT DISTINCT FROM octet_length(x.html)
      THEN CASE WHEN ARRAY(SELECT jsonb_build_array(sha256,filename,content_type,disposition,content_id) FROM mail_attachments WHERE message_id=o.id ORDER BY 1)
          =ARRAY(SELECT jsonb_build_array(f->>'sha256',f->>'filename',f->>'contentType',f->>'disposition',f->>'contentId') FROM jsonb_array_elements(file_items) f ORDER BY 1)
        -- The copy's own author-verified result, recorded when it was stored, is this delivery's; a copy stored without one
        -- takes only an unverified delivery. None of its inbox entries was filed with the other result.
        AND NOT EXISTS(SELECT FROM mailbox_messages e WHERE e.message_id=o.id AND e.reply_author_verified IS DISTINCT FROM coalesce((msg->>'reply_author_verified')::boolean,false))
        AND coalesce((o.verdicts#>>'{author,verified}')::boolean,false)=coalesce((msg->>'reply_author_verified')::boolean,false)
      THEN o.text IS NOT DISTINCT FROM x.text AND o.html IS NOT DISTINCT FROM x.html ELSE false END ELSE false END
      ORDER BY o.received_at,o.id LIMIT 1) pick
    JOIN mail_messages old ON old.id=pick.id
  ), thread AS (
    INSERT INTO mail_threads AS t(id,workspace_id,message_count,last_message_at)
    -- A copy of a stored Message-ID joins that message's thread, so the thread shows both and a reply is shown with both.
    SELECT coalesce(own.thread_id,parent.thread_id,row_id('thr')),x.workspace_id,1,x.received_at FROM input x
    LEFT JOIN LATERAL (SELECT m.thread_id FROM mail_message_ids i JOIN mail_messages m ON m.id=i.mail_message_id AND m.workspace_id=i.workspace_id AND m.direction='inbound'
      WHERE i.workspace_id=x.workspace_id AND i.message_id=x.message_id) own ON true
    LEFT JOIN LATERAL (SELECT coalesce(i.thread_id,provider.thread_id) AS thread_id FROM jsonb_array_elements_text(refs_json::jsonb) WITH ORDINALITY refs(ref,n)
      LEFT JOIN mail_message_ids i ON i.workspace_id=x.workspace_id AND i.message_id=ref
      LEFT JOIN LATERAL (SELECT p.thread_id FROM sending_emails e JOIN mail_messages p ON p.sending_email_id=e.id AND p.workspace_id=e.workspace_id
        WHERE i.thread_id IS NULL AND ref ~ '^[A-Za-z0-9_-]+@(email|[a-z]{2}-[a-z0-9-]+-[0-9]+)[.]amazonses[.]com$'
        AND e.workspace_id=x.workspace_id AND e.provider_id=split_part(ref,'@',1) AND e.region=CASE split_part(split_part(ref,'@',2),'.',1) WHEN 'email' THEN 'us-east-1' ELSE split_part(split_part(ref,'@',2),'.',1) END
        AND ref=e.provider_id||'@'||CASE e.region WHEN 'us-east-1' THEN 'email' ELSE e.region END||'.amazonses.com' LIMIT 1) provider ON true
      WHERE coalesce(i.thread_id,provider.thread_id) IS NOT NULL ORDER BY n LIMIT 1) parent ON true
    WHERE NOT EXISTS(SELECT 1 FROM known) ON CONFLICT(id) DO UPDATE SET message_count=t.message_count+1,last_message_at=greatest(t.last_message_at,excluded.last_message_at) RETURNING id
  ), stored AS (INSERT INTO mail_messages("id","workspace_id","direction","region","ses_message_id","message_id","in_reply_to","references","subject","from_address","from_name","to","cc","bcc","reply_to","envelope_from","envelope_to","sent_at","received_at","text","html","body_truncated","snippet","headers","attachment_count","size_bytes","raw_bucket","raw_key","verdicts","spam","automated","status",lifecycle,mime,thread_id) SELECT x."id",x."workspace_id",x."direction",x."region",x."ses_message_id",x."message_id",x."in_reply_to",x."references",x."subject",x."from_address",x."from_name",x."to",x."cc",x."bcc",x."reply_to",x."envelope_from",x."envelope_to",x."sent_at",x."received_at",x."text",x."html",x."body_truncated",x."snippet",x."headers",x."attachment_count",x."size_bytes",x."raw_bucket",x."raw_key",x."verdicts",x."spam",x."automated",x."status",coalesce(x.lifecycle,'default'),x.mime,thread.id FROM input x,thread RETURNING *
  ), stale AS MATERIALIZED (
    SELECT c.id,c.suppression_reason,s.id AS message_id FROM stored s JOIN audience_contacts c ON c.workspace_id=s.workspace_id AND c.email=s.from_address
    WHERE authenticated_from AND NOT s.spam AND c.suppressed AND c.suppression_reason IN ('hard_bounce','soft_bounce','transient','email_validation') AND c.marketing_consent<>'unsubscribed'
      AND s.sent_at IS NOT NULL AND s.sent_at<=s.received_at+interval '5 minutes'
      AND coalesce(c.suppressed_at,c.updated_at)<least(s.sent_at,s.received_at) FOR UPDATE OF c
  ), cleared AS (UPDATE audience_contacts c SET suppressed=false,suppression_reason=NULL,suppressed_at=NULL,updated_at=now() FROM stale
    WHERE c.id=stale.id RETURNING c.id AS contact_id,stale.suppression_reason,stale.message_id
  ), files AS (INSERT INTO mail_attachments(id,workspace_id,message_id,filename,content_type,size_bytes,content_id,disposition,sha256,bucket,storage_key)
    SELECT f.id,s.workspace_id,s.id,f.filename,f."contentType",f."sizeBytes",f."contentId",f.disposition,f.sha256,f.bucket,f."storageKey" FROM stored s CROSS JOIN jsonb_to_recordset(file_items::jsonb) f(id text,filename text,"contentType" text,"sizeBytes" int,"contentId" text,disposition text,sha256 text,bucket text,"storageKey" text)
  ), indexed AS (INSERT INTO mail_message_ids(workspace_id,message_id,mail_message_id,thread_id) SELECT workspace_id,message_id,id,thread_id FROM stored WHERE message_id IS NOT NULL ON CONFLICT DO NOTHING
  ), target AS MATERIALIZED (SELECT * FROM stored UNION ALL SELECT * FROM known UNION ALL SELECT * FROM extended),
  -- Recipients this email was already routed for, as of the statement's snapshot: the envelope a
  -- reopened receipt or an earlier receipt of the same email stored. Their webhook deliveries and
  -- ritual actions were queued then; a duplicate or reopened receipt routes only new recipients.
  routed_before AS MATERIALIZED (SELECT m.envelope_to FROM mail_messages m JOIN target x ON m.id=x.id AND m.workspace_id=x.workspace_id),
  -- Another SES receipt of a known email adds its recipients to the stored envelope, so a later
  -- duplicate or reopen of either receipt sees them as routed.
  known_envelope AS (UPDATE mail_messages m SET envelope_to=(SELECT jsonb_agg(a ORDER BY n) FROM (SELECT a,min(n) AS n FROM jsonb_array_elements_text(m.envelope_to||x.envelope_to) WITH ORDINALITY e(a,n) GROUP BY a) u)
    FROM known k CROSS JOIN input x WHERE m.id=k.id AND m.workspace_id=k.workspace_id AND NOT m.envelope_to @> x.envelope_to),
  routes AS MATERIALIZED (
    SELECT addr,base,n,d.id AS domain,d.catch_all,r.valid,o.owner,o.receives,pr.item,rule.id AS ruled,EXISTS(SELECT FROM mail_retired_addresses t WHERE t.workspace_id=wid AND t.address IN(addr,base) AND t.until>now() AND t.address LIKE '%.sandbox.invalid') AS retired
    FROM target x CROSS JOIN jsonb_to_recordset(envelopes::jsonb) r(addr text,n int,valid boolean)
    JOIN mailbox_domains d ON d.workspace_id=x.workspace_id AND coalesce(d.receiving_host,d.name)=split_part(addr,'@',2) AND (d.status='active' OR (d.receiving_host IS NULL AND d.status IN ('waiting_for_mx','provisioning')) OR (d.status='disabled' AND d.name LIKE '%.sandbox.invalid' AND msg#>>'{verdicts,simulated}'='true'))
    LEFT JOIN jsonb_array_elements(plan->'recipients') pr(item) ON pr.item->>'address'=addr
    CROSS JOIN LATERAL (SELECT regexp_replace(addr,'[+][^@]*@','@') AS base) plus
    LEFT JOIN LATERAL (SELECT b.id AS owner,a.kind<>'public' AND ((b.kind='inbox' AND b.delete_after>statement_timestamp()) OR b.expires_at IS NULL OR (b.created_at<=least(x.received_at,received::timestamptz) AND b.expires_at>greatest(statement_timestamp(),least(x.received_at,received::timestamptz)))) AS receives
      FROM mailbox_addresses a JOIN mailboxes b ON b.id=a.mailbox_id WHERE a.workspace_id=x.workspace_id AND (b.delete_after IS NULL OR b.delete_after>statement_timestamp()) AND (pr.item IS NULL OR pr.item->>'tier'='default') AND (a.address=addr OR a.address=base AND NOT coalesce((pr.item->>'skipBase')::boolean,false)) ORDER BY (a.address=addr) DESC LIMIT 1) o ON true
    LEFT JOIN LATERAL (SELECT b.id FROM (SELECT id,created_at,rules FROM mailboxes WHERE workspace_id=x.workspace_id AND domain_id=d.id AND expires_at IS NULL AND rules<>'[]'::jsonb ORDER BY created_at,id LIMIT 64) b WHERE plan IS NULL AND o.owner IS NULL AND EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(b.rules) t(pattern) WHERE addr LIKE replace(replace(replace(replace(pattern,'!','!!'),'%','!%'),'_','!_'),'*','%') ESCAPE '!') ORDER BY b.created_at,b.id LIMIT 1) rule ON true
    WHERE plan IS NULL OR pr.item IS NOT NULL AND NOT (pr.item->>'dropped')::boolean
  ), misses AS (SELECT * FROM routes WHERE NOT retired AND (item IS NULL OR item->>'tier'='default') AND owner IS NULL AND ruled IS NULL AND valid AND catch_all='create_mailbox' AND can_create),
  domain_budget AS MATERIALIZED (SELECT domain,50-count(created_at) AS slots
    FROM (SELECT DISTINCT domain FROM misses) d LEFT JOIN LATERAL (SELECT created_at FROM mailboxes b WHERE b.workspace_id=wid AND b.domain_id=d.domain AND b.origin='auto' AND b.created_at>now()-interval '1 hour' LIMIT 50) b ON true GROUP BY domain),
  candidates AS (SELECT r.*,row_number() OVER(PARTITION BY domain ORDER BY n) AS rank FROM misses r WHERE NOT EXISTS(SELECT 1 FROM misses earlier WHERE earlier.addr=r.base AND earlier.n<r.n)),
  boxes AS (INSERT INTO mailboxes(id,domain_id,address,workspace_id,origin)
    SELECT 'mbx_'||replace(gen_random_uuid()::text,'-',''),domain,addr,wid,'auto' FROM candidates JOIN domain_budget USING(domain) WHERE rank<=slots ORDER BY n
    LIMIT (CASE WHEN EXISTS(SELECT FROM candidates JOIN domain_budget USING(domain) WHERE rank<=slots) THEN (SELECT 50000-count(*) FROM (SELECT 1 FROM mailboxes WHERE workspace_id=wid AND origin='auto' LIMIT 50000) used) ELSE 0 END) RETURNING *
  ), addresses AS (INSERT INTO mailbox_addresses(workspace_id,address,mailbox_id,kind) SELECT workspace_id,address,id,'primary' FROM boxes),
  resolved AS (SELECT r.addr,r.retired,CASE WHEN r.retired THEN NULL WHEN r.owner IS NOT NULL THEN CASE WHEN r.receives THEN r.owner END ELSE coalesce(base.id,r.ruled,exact.id) END AS box
    FROM routes r LEFT JOIN boxes exact ON exact.address=r.addr LEFT JOIN (boxes base JOIN misses earlier ON earlier.addr=base.address) ON base.address=r.base AND earlier.n<r.n
    WHERE r.item IS NULL OR r.item->>'tier'='default'
    UNION ALL SELECT r.addr,r.retired,CASE WHEN NOT r.retired THEN ref.id END FROM routes r LEFT JOIN LATERAL jsonb_array_elements_text(r.item->'inboxes') ref(id) ON true WHERE r.item->>'tier'<>'default' OR (r.item->'added') ? ref.id),
  unrouted AS (INSERT INTO mail_unrouted(workspace_id,message_id,address) SELECT x.workspace_id,x.id,r.addr FROM target x,resolved r WHERE NOT r.retired AND x.lifecycle<>'ephemeral' AND (r.box IS NULL OR EXISTS(SELECT FROM routes cap WHERE cap.addr=r.addr AND cap.item @> '{"limited":true}')) ON CONFLICT DO NOTHING),
  locked_inboxes AS MATERIALIZED (SELECT s.*,b.expires_at,b.quota_messages,b.quota_bytes FROM inbox_state s JOIN mailboxes b ON b.id=s.inbox_id WHERE s.workspace_id=wid AND s.inbox_id IN(SELECT box FROM resolved) ORDER BY s.inbox_id FOR UPDATE OF s),
  -- Aggregate once per box even when many recipient addresses resolve to the same inbox.
  flags AS (SELECT re.box,bool_or((rr.item->>'junk')::boolean) AS junk,
    (array_agg(DISTINCT label ORDER BY label) FILTER(WHERE label IS NOT NULL))[1:10] AS labels FROM routes rr JOIN resolved re USING(addr)
    LEFT JOIN LATERAL jsonb_array_elements_text(rr.item->'labels') label ON true WHERE rr.item?'labels' GROUP BY re.box),
  added AS (INSERT INTO mailbox_messages(mailbox_id,message_id,workspace_id,thread_id,direction,read,received_at,labels,held_reason,reply_author_verified)
    SELECT DISTINCT r.box,x.id,x.workspace_id,x.thread_id,'inbound',false,x.received_at,array_remove(ARRAY[CASE WHEN b.require_dmarc THEN 'unverified' END,CASE WHEN coalesce(flags.junk,is_spam) AND plan IS NOT NULL THEN 'spam' WHEN is_spam AND NOT flags.junk THEN 'guard-allowed' END],NULL)||coalesce(flags.labels,ARRAY[]::text[]),CASE WHEN state.expires_at<=statement_timestamp() THEN 'expired' WHEN state.messages>=state.quota_messages OR state.bytes+x.size_bytes>state.quota_bytes THEN 'quota' END,coalesce((msg->>'reply_author_verified')::boolean,false)
    FROM target x CROSS JOIN resolved r LEFT JOIN flags ON flags.box=r.box LEFT JOIN locked_inboxes state ON state.inbox_id=r.box LEFT JOIN mailboxes b ON b.id=r.box AND (dmarc IS DISTINCT FROM 'PASS') WHERE r.box IS NOT NULL AND NOT EXISTS(SELECT FROM inbox_vanished v WHERE v.inbox_id=r.box AND v.message_id=x.id AND NOT EXISTS(SELECT FROM mailbox_messages live WHERE live.mailbox_id=r.box AND live.message_id=x.id)) ON CONFLICT DO NOTHING RETURNING *),
  counters AS (UPDATE inbox_state s SET messages=s.messages+1,bytes=s.bytes+coalesce(x.size_bytes,0),held=s.held+(a.held_reason IS NOT NULL)::int,held_since=coalesce(s.held_since,CASE WHEN a.held_reason IS NOT NULL THEN now() END) FROM added a JOIN target x ON x.id=a.message_id WHERE s.inbox_id=a.mailbox_id RETURNING s.inbox_id,s.held),
  summaries AS (INSERT INTO mailbox_threads AS t(mailbox_id,thread_id,workspace_id,message_count,unread_count,last_message_at,last_inbound_at,spam,labels)
    SELECT a.mailbox_id,x.thread_id,x.workspace_id,1,1,x.received_at,x.received_at,('spam'=ANY(a.labels) OR (plan IS NULL AND x.spam)),a.labels FROM target x JOIN added a ON a.message_id=x.id WHERE a.held_reason IS NULL ORDER BY a.mailbox_id
    ON CONFLICT(mailbox_id,thread_id) DO UPDATE SET message_count=t.message_count+1,unread_count=t.unread_count+1,last_message_at=greatest(t.last_message_at,excluded.last_message_at),last_inbound_at=greatest(t.last_inbound_at,excluded.last_inbound_at),archived=false RETURNING mailbox_id),
  -- Route eligibility is per recipient, not per message. A received event from a different
  -- recipient must not resurrect a held route. Reopens can encounter an existing membership.
  held_routes AS MATERIALIZED (SELECT DISTINCT r.addr FROM resolved r JOIN target x ON true
    WHERE EXISTS(SELECT FROM added a WHERE a.mailbox_id=r.box AND a.held_reason IS NOT NULL)
       OR EXISTS(SELECT FROM mailbox_messages m WHERE m.mailbox_id=r.box AND m.message_id=x.id AND m.held_reason IS NOT NULL)),
  hook_routes AS MATERIALIZED (SELECT r.* FROM routes r WHERE NOT r.retired AND jsonb_array_length(r.item->'webhooks')>0 AND NOT EXISTS(SELECT FROM held_routes held WHERE held.addr=r.addr)
    AND NOT EXISTS(SELECT FROM routed_before p WHERE p.envelope_to ? r.addr)),
  done AS (UPDATE mail_receipts SET status='processed',processed_at=now(),routing=CASE WHEN plan IS NOT NULL THEN mail_routing_trace(jsonb_set(plan,'{recipients}',(
      SELECT jsonb_agg(CASE WHEN h.addr IS NOT NULL AND jsonb_array_length(p.item->'webhooks')>0 THEN p.item||jsonb_build_object('webhooks','[]'::jsonb,'warnings',(p.item->'warnings')||'"An inbox on this route held the delivery."'::jsonb) ELSE p.item END ORDER BY p.n)
      FROM jsonb_array_elements(plan->'recipients') WITH ORDINALITY p(item,n) LEFT JOIN held_routes h ON h.addr=p.item->>'address'))) END,
    dropped_recipients=(SELECT count(DISTINCT addr) FROM resolved WHERE retired),error=CASE WHEN EXISTS(SELECT FROM resolved WHERE retired) THEN 'EPHEMERAL_RETIRED' END WHERE workspace_id=wid AND ses_message_id=(msg->>'ses_message_id') AND EXISTS(SELECT FROM delivery)),
  items AS MATERIALIZED (SELECT workspace_id,'message.stored' AS type,NULL::text AS mailbox_id,thread_id,id AS message_id,jsonb_strip_nulls(jsonb_build_object('contactId',c.contact_id,'clearedSuppressionReason',c.suppression_reason)) AS data,1 AS ord FROM stored s LEFT JOIN cleared c ON c.message_id=s.id
    UNION ALL SELECT workspace_id,'address.created',id,NULL,NULL,'{"origin":"auto"}'::jsonb,2 FROM boxes
    UNION ALL SELECT x.workspace_id,CASE WHEN 'spam'=ANY(a.labels) THEN 'message.junk' ELSE 'message.received' END,a.mailbox_id,x.thread_id,x.id,jsonb_build_object('spam',x.spam,'automated',x.automated,'dmarc',dmarc::text)||CASE WHEN dmarc='PASS' AND nullif(msg->>'dmarc_domain','') IS NOT NULL THEN jsonb_build_object('dmarcDomain',msg->>'dmarc_domain') ELSE '{}'::jsonb END,3
    FROM target x JOIN added a ON a.message_id=x.id JOIN summaries s ON s.mailbox_id=a.mailbox_id WHERE NOT ('unverified'=ANY(a.labels)) AND (NOT is_spam OR plan IS NOT NULL)
    UNION ALL SELECT x.workspace_id,CASE WHEN is_spam THEN 'message.junk' ELSE 'message.received' END,NULL,x.thread_id,x.id,'{}'::jsonb,3 FROM target x
    WHERE EXISTS(SELECT FROM hook_routes) AND NOT EXISTS(SELECT FROM added WHERE held_reason IS NULL AND NOT ('unverified'=ANY(labels)))
    UNION ALL SELECT a.workspace_id,'message.held',a.mailbox_id,a.thread_id,a.message_id,jsonb_build_object('reason',a.held_reason),4 FROM added a WHERE held_reason IS NOT NULL
    UNION ALL SELECT a.workspace_id,'inbox.quota_exceeded',a.mailbox_id,NULL,NULL,'{}'::jsonb,5 FROM added a JOIN counters s ON s.inbox_id=a.mailbox_id WHERE s.held=1 AND a.held_reason='quota'), lanes AS (
    INSERT INTO mailbox_write_lanes(workspace_id,lane) SELECT DISTINCT workspace_id,'events' FROM items ORDER BY workspace_id
    ON CONFLICT(workspace_id,lane) DO UPDATE SET lane=excluded.lane RETURNING workspace_id
  ), events AS (INSERT INTO mailbox_events(workspace_id,type,mailbox_id,thread_id,message_id,data)
    SELECT workspace_id,type,mailbox_id,thread_id,message_id,CASE WHEN msg#>>'{verdicts,simulated}'='true' THEN data||'{"simulated":true}' ELSE data END FROM items JOIN lanes USING(workspace_id) ORDER BY workspace_id,ord RETURNING *
  ), subscribed AS (SELECT e.workspace_id,e.seq,e.type,h.id FROM events e
    CROSS JOIN LATERAL (SELECT id,event_types,mailbox_ids,junk,format,include FROM mailbox_webhooks WHERE workspace_id=e.workspace_id AND event_types<>'[]' ORDER BY paused,id LIMIT 64) h
    WHERE (e.mailbox_id IS NOT NULL OR e.type NOT IN ('message.received','message.junk')) AND (h.event_types ? e.type OR e.type='message.junk' AND h.event_types ? 'message.received') AND (e.type<>'message.junk' OR h.junk='include') AND (NOT is_spam OR h.junk='include' OR (e.type='message.stored' AND h.format='bane' AND h.include='[]')) AND (h.mailbox_ids IS NULL OR (e.type<>'message.stored' AND h.mailbox_ids ? e.mailbox_id))),
  routed AS (SELECT DISTINCT ON (ref.id,act->>'ritualAction') ref.id,e.seq,e.workspace_id,r.addr,r.item->>'route' AS route,coalesce((r.item->>'junk')::boolean,e.type='message.junk') AS junk,act FROM hook_routes r CROSS JOIN jsonb_array_elements_text(r.item->'webhooks') ref(id)
    LEFT JOIN LATERAL jsonb_array_elements(r.item->'actions'->ref.id) act ON true
    JOIN events e ON e.type IN ('message.received','message.junk') ORDER BY ref.id,act->>'ritualAction',EXISTS(SELECT FROM subscribed s WHERE s.id=ref.id AND s.seq=e.seq) DESC,(r.item->'inboxes' ? e.mailbox_id) DESC NULLS LAST,e.seq,r.n),
  subscriptions AS (SELECT h.workspace_id,seq,jsonb_agg(CASE WHEN g.ids IS NOT NULL THEN (CASE WHEN jsonb_typeof(hook)='object' THEN hook ELSE jsonb_build_object('id',hook,'subscription',true) END)||jsonb_build_object('grants',g.ids) ELSE hook END) AS hooks FROM (
    SELECT s.workspace_id,s.seq,to_jsonb(s.id) AS hook FROM subscribed s WHERE NOT EXISTS(SELECT FROM routed r WHERE r.id=s.id AND s.type IN ('message.received','message.junk'))
    UNION ALL SELECT workspace_id,seq,jsonb_build_object('id',id,'recipient',addr,'route',route,'junk',junk)||coalesce(act,'{}'::jsonb) FROM routed) h
    LEFT JOIN LATERAL (SELECT jsonb_agg(DISTINCT gid) AS ids FROM (
      SELECT grant_id AS gid FROM mail_grant_objects WHERE workspace_id=h.workspace_id AND ((kind='endpoint' AND resource=coalesce(hook->>'id',hook#>>'{}')) OR (kind='route' AND resource=hook->>'route'))
      UNION ALL SELECT jsonb_array_elements_text(hook->'grants')) deps) g ON true GROUP BY h.workspace_id,seq),
  queued AS (INSERT INTO jobs(id,type,workspace_id,payload) SELECT row_id('job'),'mailbox.fanout',workspace_id,jsonb_object_agg(seq::text,hooks) FROM subscriptions GROUP BY workspace_id RETURNING 1),
  owned_files AS (DELETE FROM mail_candidate_uploads u USING stored s WHERE u.batch=split_part(file_items->0->>'storageKey','/',-2) AND u.workspace_id=s.workspace_id AND u.message_id=s.id AND u.keys[1]=file_items->0->>'storageKey')
  SELECT (SELECT count(*)::int FROM queued),(SELECT jsonb_agg(jsonb_build_object('bid',a.mailbox_id,'mid',a.message_id,'seq',e.seq)) FROM added a JOIN locked_inboxes l ON l.inbox_id=a.mailbox_id LEFT JOIN events e ON e.mailbox_id=a.mailbox_id AND e.message_id=a.message_id AND e.type IN ('message.received','message.junk','message.held')) INTO queued_count,published;
 PERFORM set_config('jit',previous_jit,true);
 -- Claim and store are separate snapshots. Never acknowledge forever retention if the
 -- new owner appeared after the storage decision (including during a rolling deploy).
 IF EXISTS(SELECT FROM jsonb_to_recordset(published) p(bid text,mid text) JOIN mailboxes b ON b.id=p.bid AND b.workspace_id=wid JOIN mail_messages m ON m.id=p.mid WHERE b.retention_mode='forever' AND m.lifecycle<>'kept') THEN
  RAISE EXCEPTION 'Inbox retention changed; reclaim receipt' USING ERRCODE='40001';
 END IF;
 PERFORM mail_inbox_cursor(wid,published);
 wait_ms:=extract(epoch FROM locked-started)*1000; hold_ms:=extract(epoch FROM clock_timestamp()-locked)*1000; RETURN NEXT;
END $function$;

CREATE OR REPLACE FUNCTION mail_store_incoming_batch(wid text, items jsonb, policy jsonb DEFAULT NULL)
RETURNS TABLE(ses_message_id text, queued_count integer, wait_ms double precision, hold_ms double precision)
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  n_items int := coalesce(jsonb_array_length(items), 0);
  started timestamptz := clock_timestamp();
  locked timestamptz;
  fast_ok boolean := false;
  q_count int := 0;
  w_ms double precision;
  h_ms double precision;
  rec record;
  res record;
  bid text;
BEGIN
  IF n_items = 0 THEN RETURN; END IF;

  INSERT INTO mailbox_write_lanes(workspace_id, lane) VALUES(wid, 'ingest')
    ON CONFLICT(workspace_id, lane) DO UPDATE SET lane = excluded.lane WHERE false;
  locked := clock_timestamp();

  -- Fast-path structural precheck on the batch payload before touching tables.
  IF n_items >= 2 AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(items) e
    WHERE coalesce(jsonb_array_length(e->'files'), 0) > 0
       OR (e->'msg'->>'workspace_id') IS DISTINCT FROM wid
       OR coalesce(e->'msg'->>'lifecycle', 'default') NOT IN ('default', 'kept')
       OR coalesce(e->'msg'#>>'{verdicts,simulated}', '') = 'true'
       OR coalesce(jsonb_array_length(e->'envelopes'), 0) <> 1
       OR coalesce((e->'msg'->>'spam')::boolean, false)
       OR (e->'plan' IS NOT NULL AND jsonb_typeof(e->'plan') <> 'null' AND (
            coalesce(jsonb_array_length(e->'plan'->'grants'), 0) > 0
         OR coalesce(jsonb_array_length(e->'plan'->'recipients'), 0) <> 1
         OR coalesce((e->'plan'#>'{recipients,0,dropped}')::boolean, false)
         OR coalesce((e->'plan'#>'{recipients,0,limited}')::boolean, false)
         OR coalesce((e->'plan'#>'{recipients,0,junk}')::boolean, false)
         OR coalesce(jsonb_array_length(e->'plan'#>'{recipients,0,webhooks}'), 0) > 0
         OR coalesce(jsonb_array_length(e->'plan'#>'{recipients,0,inboxes}'), 0) <> 1
         OR coalesce(jsonb_array_length(e->'plan'#>'{recipients,0,labels}'), 0) > 0
         OR coalesce(jsonb_array_length(e->'plan'#>'{recipients,0,added}'), 0) > 0
       ))
  ) THEN
    -- Verify post-lock database preconditions using a transaction-local temp table for resolved items.
    CREATE TEMP TABLE IF NOT EXISTS _batch_ing (
      ord int NOT NULL,
      mid text NOT NULL,
      ses_id text NOT NULL,
      msg_id text,
      received_at timestamptz NOT NULL,
      size_bytes int NOT NULL,
      lifecycle text NOT NULL,
      dmarc text,
      addr text NOT NULL,
      mailbox_id text NOT NULL,
      thread_id text,
      delivery_seq bigint,
      new_modseq bigint,
      new_uid bigint,
      msg jsonb NOT NULL,
      refs jsonb NOT NULL,
      plan jsonb,
      prefix text,
      complete boolean NOT NULL
    ) ON COMMIT DELETE ROWS;
    DELETE FROM _batch_ing;

    -- Lock pending receipts in ses_message_id order and verify exact count & recipients match.
    PERFORM 1 FROM mail_receipts r
      WHERE r.workspace_id = wid
        AND r.ses_message_id IN (SELECT e->'msg'->>'ses_message_id' FROM jsonb_array_elements(items) e)
        AND r.status = 'pending'
      ORDER BY r.ses_message_id
      FOR UPDATE;

    -- Resolve every item's single recipient to a live, non-expired, non-ended, non-public inbox.
    INSERT INTO _batch_ing(ord, mid, ses_id, msg_id, received_at, size_bytes, lifecycle, dmarc, addr, mailbox_id, msg, refs, plan, prefix, complete)
    WITH raw_items AS (
      SELECT ord::int AS ord,
             e->'msg' AS msg,
             coalesce(e->'refs', '[]'::jsonb) AS refs,
             CASE WHEN e->'plan' IS NOT NULL AND jsonb_typeof(e->'plan') <> 'null' THEN e->'plan' END AS plan,
             e->'envelopes'->0->>'addr' AS addr,
             regexp_replace(e->'envelopes'->0->>'addr', '[+][^@]*@', '@') AS base,
             e->>'prefix' AS prefix,
             coalesce((e->>'complete')::boolean, false) AS complete
      FROM jsonb_array_elements(items) WITH ORDINALITY t(e, ord)
    ),
    checked AS (
      SELECT i.*,
             r.ses_message_id AS live_receipt,
             d.id AS dom_id,
             o.mailbox_id AS resolved_box,
             o.require_dmarc,
             o.retention_mode,
             o.expires_at,
             o.delete_after,
             o.valid_owner
      FROM raw_items i
      JOIN mail_receipts r
        ON r.workspace_id = wid
       AND r.ses_message_id = i.msg->>'ses_message_id'
       AND r.status = 'pending'
       AND r.recipients = i.msg->'envelope_to'
      JOIN mailbox_domains d
        ON d.workspace_id = wid
       AND coalesce(d.receiving_host, d.name) = split_part(i.addr, '@', 2)
       AND (d.status = 'active' OR (d.receiving_host IS NULL AND d.status IN ('waiting_for_mx', 'provisioning')))
      JOIN LATERAL (
        SELECT b.id AS mailbox_id, b.require_dmarc, b.retention_mode, b.expires_at, b.delete_after,
               CASE
                 WHEN i.plan IS NULL THEN true
                 WHEN i.plan#>'{recipients,0}'->>'route' IS NULL AND i.plan#>'{recipients,0}'->>'tier' IN ('address', 'subaddress')
                   THEN EXISTS(SELECT 1 FROM mailbox_addresses oa WHERE oa.workspace_id = wid AND oa.mailbox_id = b.id AND oa.address IN (i.addr, i.base))
                 ELSE true
               END AS valid_owner
        FROM (
          SELECT CASE
                   WHEN i.plan IS NOT NULL THEN i.plan#>'{recipients,0,inboxes}'->>0
                   ELSE (
                     SELECT a.mailbox_id FROM mailbox_addresses a
                     JOIN mailboxes mb ON mb.id = a.mailbox_id
                     WHERE a.workspace_id = wid AND a.kind <> 'public'
                       AND (mb.delete_after IS NULL OR mb.delete_after > statement_timestamp())
                       AND a.address IN (i.addr, i.base)
                     ORDER BY (a.address = i.addr) DESC LIMIT 1
                   )
                 END AS target_id
        ) pick
        JOIN mailboxes b ON b.workspace_id = wid AND b.id = pick.target_id
        WHERE (b.delete_after IS NULL OR b.delete_after > statement_timestamp())
          AND b.expires_at IS NULL
      ) o ON true
      WHERE o.valid_owner
        AND NOT (o.require_dmarc AND (i.msg#>>'{verdicts,dmarc}') IS DISTINCT FROM 'PASS')
        AND NOT (o.retention_mode = 'forever' AND coalesce(i.msg->>'lifecycle', 'default') <> 'kept')
        AND NOT EXISTS (
          SELECT 1 FROM mail_retired_addresses rt
          WHERE rt.workspace_id = wid AND rt.address IN (i.addr, i.base) AND rt.until > now() AND rt.address LIKE '%.sandbox.invalid'
        )
        AND NOT EXISTS (
          SELECT 1 FROM mailbox_addresses pa WHERE pa.workspace_id = wid AND pa.address IN (i.addr, i.base) AND pa.kind = 'public'
        )
        AND NOT EXISTS (
          SELECT 1 FROM mailbox_addresses ea JOIN mailboxes eb ON eb.id = ea.mailbox_id
          WHERE ea.workspace_id = wid AND ea.address IN (i.addr, i.base) AND eb.delete_after <= statement_timestamp() AND NOT ea.address LIKE '%.sandbox.invalid'
        )
    )
    SELECT c.ord,
           c.msg->>'id',
           c.msg->>'ses_message_id',
           nullif(c.msg->>'message_id', ''),
           (c.msg->>'received_at')::timestamptz,
           coalesce((c.msg->>'size_bytes')::int, 0),
           coalesce(c.msg->>'lifecycle', 'default'),
           c.msg#>>'{verdicts,dmarc}',
           c.addr,
           c.resolved_box,
           c.msg,
           c.refs,
           c.plan,
           c.prefix,
           c.complete
    FROM checked c;

    IF (SELECT count(*) FROM _batch_ing) = n_items
       AND (SELECT count(DISTINCT ses_id) FROM _batch_ing) = n_items
       AND (SELECT count(DISTINCT mid) FROM _batch_ing) = n_items
       AND NOT EXISTS (SELECT 1 FROM _batch_ing b JOIN mail_messages m ON m.id = b.mid)
       AND NOT EXISTS (SELECT 1 FROM _batch_ing b JOIN mail_message_ids i ON i.workspace_id = wid AND i.message_id = b.msg_id WHERE b.msg_id IS NOT NULL)
       AND (SELECT count(DISTINCT msg_id) FROM _batch_ing WHERE msg_id IS NOT NULL) = (SELECT count(*) FROM _batch_ing WHERE msg_id IS NOT NULL)
       AND NOT EXISTS (
         SELECT 1 FROM _batch_ing b1
         CROSS JOIN jsonb_array_elements_text(b1.refs) ref(val)
         JOIN _batch_ing b2 ON b2.msg_id = ref.val AND b2.ord <> b1.ord
       )
       AND NOT EXISTS (
         SELECT 1 FROM _batch_ing b JOIN inbox_vanished v ON v.inbox_id = b.mailbox_id AND v.message_id = b.mid
       )
       AND NOT EXISTS (
         SELECT 1 FROM _batch_ing b JOIN audience_contacts c ON c.workspace_id = wid AND c.email = b.msg->>'from_address'
         WHERE c.suppressed AND c.suppression_reason IN ('hard_bounce', 'soft_bounce', 'transient', 'email_validation') AND c.marketing_consent <> 'unsubscribed'
       )
    THEN
      -- Lock all target inbox_state rows in deterministic inbox_id order and verify quota headroom for the whole batch.
      IF NOT EXISTS (
        WITH need AS (
          SELECT b.mailbox_id, count(*)::int AS add_msgs, sum(b.size_bytes)::bigint AS add_bytes
          FROM _batch_ing b GROUP BY b.mailbox_id
        ),
        locked_s AS (
          SELECT s.inbox_id, s.messages, s.bytes, mb.quota_messages, mb.quota_bytes, mb.expires_at
          FROM inbox_state s
          JOIN mailboxes mb ON mb.id = s.inbox_id
          WHERE s.workspace_id = wid AND s.inbox_id IN (SELECT mailbox_id FROM need)
          ORDER BY s.inbox_id
          FOR UPDATE OF s
        )
        SELECT 1 FROM need n LEFT JOIN locked_s s ON s.inbox_id = n.mailbox_id
        WHERE s.inbox_id IS NULL
           OR s.expires_at <= statement_timestamp()
           OR s.messages + n.add_msgs > s.quota_messages
           OR s.bytes + n.add_bytes > s.quota_bytes
      ) THEN
        fast_ok := true;
      END IF;
    END IF;
  END IF;

  IF fast_ok THEN
    -- Ensure inbox folders exist for every target inbox (rolling-deploy guard from inbox_file_delivery).
    FOR bid IN SELECT DISTINCT mailbox_id FROM _batch_ing ORDER BY mailbox_id LOOP
      IF NOT EXISTS (SELECT 1 FROM inbox_folders WHERE inbox_id = bid AND role = 'inbox') THEN
        PERFORM inbox_seed_folders(bid);
      END IF;
    END LOOP;

    -- 1. Resolve thread_id for all items in one set-based query (preserving In-Reply-To / References & SES provider lookup).
    UPDATE _batch_ing b SET thread_id = coalesce((
      SELECT coalesce(i.thread_id, provider.thread_id)
      FROM jsonb_array_elements_text(b.refs) WITH ORDINALITY refs(ref, n)
      LEFT JOIN mail_message_ids i ON i.workspace_id = wid AND i.message_id = ref
      LEFT JOIN LATERAL (
        SELECT p.thread_id FROM sending_emails e
        JOIN mail_messages p ON p.sending_email_id = e.id AND p.workspace_id = e.workspace_id
        WHERE i.thread_id IS NULL
          AND ref ~ '^[A-Za-z0-9_-]+@(email|[a-z]{2}-[a-z0-9-]+-[0-9]+)[.]amazonses[.]com$'
          AND e.workspace_id = wid
          AND e.provider_id = split_part(ref, '@', 1)
          AND e.region = CASE split_part(split_part(ref, '@', 2), '.', 1) WHEN 'email' THEN 'us-east-1' ELSE split_part(split_part(ref, '@', 2), '.', 1) END
          AND ref = e.provider_id || '@' || CASE e.region WHEN 'us-east-1' THEN 'email' ELSE e.region END || '.amazonses.com'
        LIMIT 1
      ) provider ON true
      WHERE coalesce(i.thread_id, provider.thread_id) IS NOT NULL
      ORDER BY n LIMIT 1
    ), row_id('thr'));

    -- 2. Aggregate mail_threads upsert (1 row update per thread instead of N).
    INSERT INTO mail_threads AS t(id, workspace_id, message_count, last_message_at)
    SELECT b.thread_id, wid, count(*)::int, max(b.received_at)
    FROM _batch_ing b
    GROUP BY b.thread_id
    ORDER BY b.thread_id
    ON CONFLICT (id) DO UPDATE SET
      message_count = t.message_count + excluded.message_count,
      last_message_at = greatest(t.last_message_at, excluded.last_message_at);

    -- 3. Bulk insert mail_messages (fires statement-level billing_meter_mail once for all N rows).
    INSERT INTO mail_messages(
      "id","workspace_id","direction","region","ses_message_id","message_id","in_reply_to","references",
      "subject","from_address","from_name","to","cc","bcc","reply_to","envelope_from","envelope_to",
      "sent_at","received_at","text","html","body_truncated","snippet","headers","attachment_count",
      "size_bytes","raw_bucket","raw_key","verdicts","spam","automated","status",lifecycle,mime,thread_id
    )
    SELECT x."id",x."workspace_id",x."direction",x."region",x."ses_message_id",x."message_id",x."in_reply_to",x."references",
           x."subject",x."from_address",x."from_name",x."to",x."cc",x."bcc",x."reply_to",x."envelope_from",x."envelope_to",
           x."sent_at",x."received_at",x."text",x."html",x."body_truncated",x."snippet",x."headers",x."attachment_count",
           x."size_bytes",x."raw_bucket",x."raw_key",x."verdicts",x."spam",x."automated",x."status",b.lifecycle,x.mime,b.thread_id
    FROM _batch_ing b
    CROSS JOIN LATERAL jsonb_populate_record(NULL::mail_messages, b.msg) x
    ORDER BY b.ord;

    -- 4. Bulk insert mail_message_ids and mailgw_previews.
    INSERT INTO mail_message_ids(workspace_id, message_id, mail_message_id, thread_id)
    SELECT wid, b.msg_id, b.mid, b.thread_id FROM _batch_ing b WHERE b.msg_id IS NOT NULL
    ON CONFLICT DO NOTHING;

    INSERT INTO mailgw_previews
    SELECT b.mid, b.msg->>'raw_key', b.prefix, b.complete
    FROM _batch_ing b
    WHERE b.prefix IS NOT NULL AND b.lifecycle = 'kept'
    ON CONFLICT (mid) DO NOTHING;

    -- 5. Acquire events lane once, bulk insert events, queue 1 coalesced mailbox.fanout job if needed,
    --    and bulk insert mailbox_messages + inbox_entries + aggregate inbox_state/inbox_folders/mailbox_threads/mail_receipts.
    INSERT INTO mailbox_write_lanes(workspace_id, lane) VALUES(wid, 'events')
      ON CONFLICT(workspace_id, lane) DO UPDATE SET lane = excluded.lane;

    WITH ev_rows AS (
      SELECT b.ord, 1 AS kind_ord, wid AS workspace_id, 'message.stored'::text AS type, NULL::text AS mailbox_id, b.thread_id, b.mid AS message_id, '{}'::jsonb AS data
      FROM _batch_ing b
      UNION ALL
      SELECT b.ord, 3 AS kind_ord, wid AS workspace_id, 'message.received'::text AS type, b.mailbox_id, b.thread_id, b.mid AS message_id,
             jsonb_build_object('spam', false, 'automated', coalesce((b.msg->>'automated')::boolean, false), 'dmarc', b.dmarc) || CASE WHEN b.dmarc = 'PASS' AND nullif(b.msg->>'dmarc_domain', '') IS NOT NULL THEN jsonb_build_object('dmarcDomain', b.msg->>'dmarc_domain') ELSE '{}'::jsonb END AS data
      FROM _batch_ing b
    ),
    events AS (
      INSERT INTO mailbox_events(workspace_id, type, mailbox_id, thread_id, message_id, data)
      SELECT workspace_id, type, mailbox_id, thread_id, message_id, data
      FROM ev_rows ORDER BY ord, kind_ord
      RETURNING seq, workspace_id, type, mailbox_id, message_id
    ),
    subscribed AS (
      SELECT e.workspace_id, e.seq, h.id
      FROM events e
      CROSS JOIN LATERAL (
        SELECT id, event_types, mailbox_ids, junk, format, include
        FROM mailbox_webhooks WHERE workspace_id = wid AND event_types <> '[]' ORDER BY paused, id LIMIT 64
      ) h
      WHERE (e.mailbox_id IS NOT NULL OR e.type <> 'message.received')
        AND (h.event_types ? e.type)
        AND (h.mailbox_ids IS NULL OR (e.type <> 'message.stored' AND h.mailbox_ids ? e.mailbox_id))
    ),
    subscriptions AS (
      SELECT s.workspace_id, s.seq,
             jsonb_agg(CASE WHEN g.ids IS NOT NULL THEN jsonb_build_object('id', s.id, 'subscription', true, 'grants', g.ids) ELSE to_jsonb(s.id) END) AS hooks
      FROM subscribed s
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(DISTINCT grant_id) AS ids FROM mail_grant_objects
        WHERE workspace_id = wid AND kind = 'endpoint' AND resource = s.id
      ) g ON true
      GROUP BY s.workspace_id, s.seq
    ),
    queued AS (
      INSERT INTO jobs(id, type, workspace_id, payload)
      SELECT row_id('job'), 'mailbox.fanout', workspace_id, jsonb_object_agg(seq::text, hooks)
      FROM subscriptions GROUP BY workspace_id
      RETURNING 1
    ),
    numbered AS (
      SELECT b.ord,
             s.modseq + row_number() OVER (PARTITION BY b.mailbox_id ORDER BY b.ord) AS new_modseq,
             f.uid_next + row_number() OVER (PARTITION BY b.mailbox_id ORDER BY b.ord) - 1 AS new_uid,
             e.seq AS delivery_seq
      FROM _batch_ing b
      JOIN inbox_state s ON s.inbox_id = b.mailbox_id
      JOIN inbox_folders f ON f.inbox_id = b.mailbox_id AND f.role = 'inbox'
      JOIN events e ON e.type = 'message.received' AND e.mailbox_id = b.mailbox_id AND e.message_id = b.mid
    ),
    stamped AS (
      UPDATE _batch_ing b
      SET delivery_seq = n.delivery_seq, new_modseq = n.new_modseq, new_uid = n.new_uid
      FROM numbered n WHERE b.ord = n.ord
    )
    SELECT (SELECT count(*)::int FROM queued) INTO q_count;

    -- 6. Insert mailbox_messages first (separate statement so inbox_entries FK sees the new rows).
    INSERT INTO mailbox_messages(mailbox_id, message_id, workspace_id, thread_id, direction, read, received_at, labels, held_reason, reply_author_verified, modseq, flags, inbox_seq)
    SELECT b.mailbox_id, b.mid, wid, b.thread_id, 'inbound', false, b.received_at, ARRAY[]::text[], NULL,
           coalesce((b.msg->>'reply_author_verified')::boolean, false), b.new_modseq, 0, b.delivery_seq
    FROM _batch_ing b ORDER BY b.mailbox_id, b.ord;

    -- 7. Bulk insert inbox_entries and aggregate inbox_state, inbox_folders, mailbox_threads, and mail_receipts.
    INSERT INTO inbox_entries(inbox_id, role, uid, message_id, modseq, internal_date)
    SELECT b.mailbox_id, 'inbox', b.new_uid, b.mid, b.new_modseq, b.received_at
    FROM _batch_ing b ORDER BY b.mailbox_id, b.ord;

    WITH agg_box AS (
      SELECT mailbox_id, count(*)::int AS cnt, sum(size_bytes)::bigint AS bytes, max(new_modseq) AS max_modseq
      FROM _batch_ing GROUP BY mailbox_id
    ),
    upd_state AS (
      UPDATE inbox_state s
      SET messages = s.messages + a.cnt,
          bytes = s.bytes + a.bytes,
          unread = s.unread + a.cnt,
          modseq = a.max_modseq
      FROM agg_box a WHERE s.inbox_id = a.mailbox_id
    ),
    upd_folders AS (
      UPDATE inbox_folders f
      SET uid_next = f.uid_next + a.cnt,
          total = f.total + a.cnt,
          unseen = f.unseen + a.cnt,
          highest_modseq = a.max_modseq
      FROM agg_box a WHERE f.inbox_id = a.mailbox_id AND f.role = 'inbox'
    ),
    upd_threads AS (
      INSERT INTO mailbox_threads AS t(mailbox_id, thread_id, workspace_id, message_count, unread_count, last_message_at, last_inbound_at, spam, labels)
      SELECT b.mailbox_id, b.thread_id, wid, count(*)::int, count(*)::int, max(b.received_at), max(b.received_at), false, ARRAY[]::text[]
      FROM _batch_ing b
      GROUP BY b.mailbox_id, b.thread_id
      ORDER BY b.mailbox_id, b.thread_id
      ON CONFLICT (mailbox_id, thread_id) DO UPDATE SET
        message_count = t.message_count + excluded.message_count,
        unread_count = t.unread_count + excluded.unread_count,
        last_message_at = greatest(t.last_message_at, excluded.last_message_at),
        last_inbound_at = greatest(t.last_inbound_at, excluded.last_inbound_at),
        archived = false
    )
    UPDATE mail_receipts r
    SET status = 'processed',
        processed_at = now(),
        routing = CASE WHEN b.plan IS NOT NULL THEN mail_routing_trace(b.plan) END,
        dropped_recipients = 0,
        error = NULL
    FROM _batch_ing b
    WHERE r.workspace_id = wid AND r.ses_message_id = b.ses_id;

    w_ms := extract(epoch FROM locked - started) * 1000;
    h_ms := extract(epoch FROM clock_timestamp() - locked) * 1000;
    FOR rec IN SELECT b.ord, b.ses_id FROM _batch_ing b ORDER BY b.ord LOOP
      ses_message_id := rec.ses_id;
      queued_count := CASE WHEN rec.ord = 1 THEN q_count ELSE 0 END;
      wait_ms := w_ms;
      hold_ms := h_ms;
      RETURN NEXT;
    END LOOP;
    RETURN;
  END IF;

  -- Fallback path: execute each item sequentially through the exact single-message store function
  -- inside the same transaction (still saving N-1 round trips, lock waits, and WAL commits).
  FOR rec IN
    SELECT e->'msg' AS msg,
           coalesce(e->'files', '[]'::jsonb) AS files,
           coalesce(e->'refs', '[]'::jsonb) AS refs,
           coalesce(e->'envelopes', '[]'::jsonb) AS envelopes,
           coalesce((e->>'authenticated_from')::boolean, false) AS auth_from,
           coalesce((e->>'can_create')::boolean, false) AS can_create,
           CASE WHEN e->'plan' IS NOT NULL AND jsonb_typeof(e->'plan') <> 'null' THEN e->'plan' END AS plan,
           e->>'prefix' AS prefix,
           coalesce((e->>'complete')::boolean, false) AS complete
    FROM jsonb_array_elements(items) WITH ORDINALITY t(e, ord)
    ORDER BY ord
  LOOP
    SELECT * INTO res FROM mail_store_incoming(
      rec.msg, rec.files, rec.refs, rec.envelopes,
      rec.auth_from, rec.can_create, rec.plan, policy, rec.prefix, rec.complete
    );
    ses_message_id := rec.msg->>'ses_message_id';
    queued_count := coalesce(res.queued_count, 0);
    wait_ms := coalesce(res.wait_ms, 0);
    hold_ms := coalesce(res.hold_ms, 0);
    RETURN NEXT;
  END LOOP;
END $$;
