//! The signed client of `POST /internal/v1/mx`: is a host claimed, and record a message that is already stored.
use super::ready::{Dependency, Ready};
use anyhow::{Result, ensure};
use chrono::{DateTime, SecondsFormat, Utc};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::Semaphore,
    time::{Instant, sleep_until, timeout},
};
use zeroize::Zeroizing;

pub const PATH: &str = "/internal/v1/mx";
const LOOKUP: Duration = Duration::from_secs(2);
/// Lookups in flight at once; one more is answered "unknown" rather than queued.
const LOOKUPS: usize = 64;
/// How long an answer is reused.
const CLAIMED: Duration = Duration::from_secs(60);
const UNCLAIMED: Duration = Duration::from_secs(2);
/// Hosts remembered at once.
const HOSTS: usize = 10_000;
/// One try to record a message, the last of them, and all of them. The last waits as long as the API may take, and no
/// try starts too late for that: a message recorded after its sender was told to try again arrives twice.
const TRY: Duration = Duration::from_secs(5);
const LAST_TRY: Duration = Duration::from_secs(7);
const COMMIT: Duration = Duration::from_secs(17);
const LAST_START: Duration = COMMIT.saturating_sub(LAST_TRY);
/// Between tries, doubling up to the second.
const BACKOFF: Duration = Duration::from_millis(100);
const BACKOFF_MAX: Duration = Duration::from_secs(1);
/// The most of an answer that is read.
const ANSWER: usize = 64 << 10;
/// The most the API takes.
const BODY: usize = 128 << 10;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Host {
    Claimed,
    /// The only answer that lets the server refuse a recipient for good.
    Unclaimed,
    Unknown,
}

/// The message isn't known to be recorded; the sender keeps it and tries again.
#[derive(Debug, PartialEq)]
pub struct NotRecorded;

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[cfg_attr(not(test), expect(dead_code, reason = "the real checks make these"))]
pub enum Verdict {
    Pass,
    Fail,
    Gray,
    ProcessingFailed,
}
#[derive(Debug, Serialize)]
pub struct Verdicts {
    pub spf: Verdict,
    pub dkim: Verdict,
    pub dmarc: Verdict,
    pub spam: Verdict,
    pub virus: Verdict,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Headers {
    /// The raw (unfolded) value of every From field, at most 8.
    pub from: Vec<String>,
    /// Each at most 998 characters.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
}
/// A message to record.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub id: String,
    /// Of the stored object.
    pub size: u64,
    #[serde(serialize_with = "hex_digest")]
    pub sha256: [u8; 32],
    /// Of the bytes as sent.
    #[serde(serialize_with = "hex_digest")]
    pub body_sha256: [u8; 32],
    /// Empty for the null sender.
    pub mail_from: String,
    pub recipients: Vec<String>,
    #[serde(serialize_with = "milliseconds")]
    pub received_at: DateTime<Utc>,
    pub verdicts: Verdicts,
    pub headers: Headers,
    pub peer: IpAddr,
    pub helo: String,
    pub tls: bool,
}
impl Commit {
    /// The exact body of its request, made before the message is stored so that the object can name it. Nothing when it
    /// is more than the API takes.
    pub fn request(&self) -> Option<Request> {
        #[derive(Serialize)]
        struct Op<'a> {
            op: &'a str,
            #[serde(flatten)]
            commit: &'a Commit,
        }
        let scope = self.recipients.first()?.rsplit_once('@')?.1;
        let body = serde_json::to_vec(&Op {
            op: "commit",
            commit: self,
        })
        .ok()
        .filter(|body| body.len() <= BODY);
        if body.is_none() {
            tracing::warn!(id = self.id, "MX_COMMIT_TOO_LARGE");
        }
        let body = body?;
        Some(Request {
            scope: scope.to_ascii_lowercase(),
            sha256: Sha256::digest(&body).into(),
            body,
        })
    }
}
/// A commit as it is sent, the same bytes on every try.
pub struct Request {
    scope: String,
    body: Vec<u8>,
    /// What the stored object names.
    pub sha256: [u8; 32],
}
fn hex_digest<S: Serializer>(digest: &[u8; 32], s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(&hex::encode(digest))
}
fn milliseconds<S: Serializer>(date: &DateTime<Utc>, s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(&date.to_rfc3339_opts(SecondsFormat::Millis, true))
}

enum Answer {
    /// The status and body of a complete answer. A body past the limit is left out, so it can't parse.
    Http(u16, Vec<u8>),
    /// No connection, no answer in time, or one that broke off.
    Nothing,
}

pub struct Api {
    client: reqwest::Client,
    url: String,
    key: Zeroizing<String>,
    hosts: Mutex<HashMap<String, (Instant, bool)>>,
    lookups: Semaphore,
    ready: Arc<Ready>,
}
impl Api {
    pub fn new(url: &str, key: String, ready: Arc<Ready>) -> Result<Self> {
        let url = reqwest::Url::parse(url)?;
        ensure!(
            key.len() >= 32
                && (url.scheme() == "https"
                    || url.scheme() == "http"
                        && matches!(url.host_str(), Some("127.0.0.1" | "localhost"))),
            "invalid MX API configuration"
        );
        Ok(Self {
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            url: url.join(PATH)?.to_string(),
            key: Zeroizing::new(key),
            hosts: Mutex::default(),
            lookups: Semaphore::new(LOOKUPS),
            ready,
        })
    }
    /// Whether any workspace claims the host. Anything but a clear answer is `Unknown`, which is never remembered.
    pub async fn host(&self, name: &str) -> Host {
        let name = name.to_ascii_lowercase();
        if let Some(claimed) = self.remembered(&name) {
            return if claimed {
                Host::Claimed
            } else {
                Host::Unclaimed
            };
        }
        let Ok(_lookup) = self.lookups.try_acquire() else {
            return Host::Unknown;
        };
        match self.lookup(&name).await {
            Some(claimed) => {
                self.remember(name, claimed);
                if claimed {
                    Host::Claimed
                } else {
                    Host::Unclaimed
                }
            }
            None => Host::Unknown,
        }
    }
    /// A signed lookup of the server's own name, to see whether the API answers again; an answer clears the failures of
    /// lookups and of commits. It doesn't see whether a commit works, so when only that is broken the server turns ready
    /// here and not ready again 30 seconds of failures later. Closing that needs a probe of the commit path, which the API
    /// doesn't offer.
    pub async fn probe(&self, hostname: &str) -> bool {
        let answered = self.lookup(&hostname.to_ascii_lowercase()).await.is_some();
        if answered {
            self.ready.report(Dependency::Commit, true);
        }
        answered
    }
    /// Records a stored message: the number of receipts and holds that now exist for it, at least one. The API repeats
    /// its answer for a repeated ID, so a try whose answer was lost is sent again as it was.
    pub async fn commit(&self, request: &Request) -> Result<u64, NotRecorded> {
        #[derive(Deserialize)]
        struct Counted {
            recorded: u64,
        }
        let start = Instant::now();
        let mut backoff = BACKOFF;
        loop {
            // Waiting the usual time would leave none for another try.
            let last = start.elapsed() + TRY + backoff >= LAST_START;
            let within = if last { LAST_TRY } else { TRY };
            match self.call(&request.scope, &request.body, within).await {
                Answer::Http(200, answer) => {
                    let counted = serde_json::from_slice(&answer).ok();
                    self.ready.report(Dependency::Commit, true);
                    return match counted {
                        Some(Counted { recorded: n @ 1.. }) => Ok(n),
                        _ => Err(NotRecorded),
                    };
                }
                Answer::Http(status, _) if status != 429 && status < 500 => {
                    self.refused(Dependency::Commit, status);
                    return Err(NotRecorded);
                }
                Answer::Http(..) | Answer::Nothing => {
                    self.ready.report(Dependency::Commit, false);
                }
            }
            let next = Instant::now() + backoff;
            if next < start + LAST_START {
                sleep_until(next).await;
            }
            // Also when the pause itself ran late.
            if next.max(Instant::now()) >= start + LAST_START {
                return Err(NotRecorded);
            }
            backoff = (backoff * 2).min(BACKOFF_MAX);
        }
    }
    async fn lookup(&self, name: &str) -> Option<bool> {
        #[derive(Deserialize)]
        struct Claim {
            claimed: bool,
        }
        let body = json!({"op":"host","host":name}).to_string();
        let claimed = match self.call(name, body.as_bytes(), LOOKUP).await {
            Answer::Http(200, answer) => serde_json::from_slice(&answer)
                .ok()
                .map(|claim: Claim| claim.claimed),
            Answer::Http(status, _) => {
                self.refused(Dependency::Lookup, status);
                return None;
            }
            Answer::Nothing => None,
        };
        // Lookups only: they may work while commits don't, and mustn't hide that.
        self.ready.report(Dependency::Lookup, claimed.is_some());
        claimed
    }
    /// A refusal of this one request says nothing about the API: one message can't turn the server not ready, and can't
    /// hide that the rest fail.
    fn refused(&self, dependency: Dependency, status: u16) {
        if !matches!(status, 400 | 409 | 413 | 422) {
            self.ready.report(dependency, false);
        }
        tracing::warn!(status, "MX_API_REFUSED");
    }
    fn remembered(&self, name: &str) -> Option<bool> {
        let hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
        hosts.get(name).filter(|answer| fresh(answer)).map(|a| a.1)
    }
    fn remember(&self, name: String, claimed: bool) {
        let mut hosts = self.hosts.lock().unwrap_or_else(|e| e.into_inner());
        if hosts.len() >= HOSTS {
            hosts.retain(|_, answer| fresh(answer));
        }
        if hosts.len() < HOSTS || hosts.contains_key(&name) {
            hosts.insert(name, (Instant::now(), claimed));
        }
    }
    /// One signed call. The signature is as `remote.rs` makes it, for this path.
    async fn call(&self, scope: &str, body: &[u8], within: Duration) -> Answer {
        let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(self.key.as_bytes()) else {
            return Answer::Nothing;
        };
        let scope = hex::encode(Sha256::digest(scope));
        let content = hex::encode(Sha256::digest(body));
        let at = Utc::now().timestamp().to_string();
        mac.update(format!("POST\n{PATH}\n{at}\n{content}\n{scope}").as_bytes());
        let request = self
            .client
            .post(&self.url)
            .header("content-type", "application/json")
            .header("x-bane-scope", scope)
            .header("x-bane-content", content)
            .header("x-bane-timestamp", at)
            .header("x-bane-signature", hex::encode(mac.finalize().into_bytes()))
            .body(body.to_vec());
        timeout(within, async {
            let mut answer = request.send().await.ok()?;
            let status = answer.status().as_u16();
            let mut body = vec![];
            while status == 200
                && let Some(chunk) = answer.chunk().await.ok()?
            {
                if body.len() + chunk.len() > ANSWER {
                    return Some(Answer::Http(status, vec![]));
                }
                body.extend_from_slice(&chunk);
            }
            Some(Answer::Http(status, body))
        })
        .await
        .ok()
        .flatten()
        .unwrap_or(Answer::Nothing)
    }
}
fn fresh((at, claimed): &(Instant, bool)) -> bool {
    at.elapsed() < if *claimed { CLAIMED } else { UNCLAIMED }
}

#[cfg(test)]
mod tests {
    use super::super::{
        fake::{FakeApi, FakeStore, Fault, KEY, fast},
        spool::Spool,
        store,
    };
    use super::*;
    use futures_util::future::join_all;

    fn client(fake: &FakeApi, ready: &Arc<Ready>) -> Api {
        Api::new(&fake.url, KEY.into(), ready.clone()).unwrap()
    }
    async fn pass(time: Duration) {
        tokio::time::pause();
        tokio::time::advance(time).await;
        tokio::time::resume();
    }
    fn message() -> Commit {
        Commit {
            id: "mx-01JDK4Z0000000000000000000".into(),
            size: 48_213,
            sha256: [1; 32],
            body_sha256: [2; 32],
            mail_from: String::new(),
            recipients: vec!["a@T1.example.net".into(), "b@t2.example.net".into()],
            received_at: Utc::now(),
            verdicts: Verdicts {
                spf: Verdict::Pass,
                dkim: Verdict::Fail,
                dmarc: Verdict::Gray,
                spam: Verdict::Pass,
                virus: Verdict::ProcessingFailed,
            },
            headers: Headers {
                from: vec!["Sender <sender@example.org>".into()],
                subject: None,
                message_id: Some("<x@example.org>".into()),
            },
            peer: "203.0.113.9".parse().unwrap(),
            helo: "mail.example.org".into(),
            tls: true,
        }
    }
    fn request() -> Request {
        message().request().unwrap()
    }
    async fn claimed() -> FakeApi {
        let fake = FakeApi::start(None).await;
        fake.claim("t1.example.net");
        fake
    }

    #[test]
    fn the_commit_body_is_the_agreed_json() {
        let mut commit = message();
        commit.received_at = "2026-11-29T18:04:05.000123Z".parse().unwrap();
        assert_eq!(
            serde_json::to_value(&commit).unwrap(),
            json!({
                "id":"mx-01JDK4Z0000000000000000000","size":48213,
                "sha256":"01".repeat(32),"bodySha256":"02".repeat(32),
                "mailFrom":"","recipients":["a@T1.example.net","b@t2.example.net"],
                "receivedAt":"2026-11-29T18:04:05.000Z",
                "verdicts":{"spf":"PASS","dkim":"FAIL","dmarc":"GRAY","spam":"PASS","virus":"PROCESSING_FAILED"},
                "headers":{"from":["Sender <sender@example.org>"],"messageId":"<x@example.org>"},
                "peer":"203.0.113.9","helo":"mail.example.org","tls":true
            })
        );
    }
    #[test]
    fn the_configuration_is_checked() {
        let new = |url: &str, key: &str| Api::new(url, key.into(), Arc::default());
        assert!(new("https://api.example.net", KEY).is_ok());
        assert!(new("http://api.example.net", KEY).is_err());
        assert!(new("not a url", KEY).is_err());
        assert!(new("https://api.example.net", "short").is_err());
    }
    #[tokio::test]
    async fn a_claimed_host_is_remembered_for_a_minute() {
        let fake = claimed().await;
        let api = client(&fake, &Arc::default());
        assert_eq!(api.host("T1.Example.net").await, Host::Claimed);
        pass(Duration::from_secs(59)).await;
        assert_eq!(api.host("t1.example.net").await, Host::Claimed);
        assert_eq!(fake.host.calls(), 1);
        pass(Duration::from_secs(2)).await;
        assert_eq!(api.host("t1.example.net").await, Host::Claimed);
        assert_eq!(fake.host.calls(), 2);
        assert_eq!(fake.refused(), Vec::<String>::new());
    }
    #[tokio::test]
    async fn an_unclaimed_host_is_remembered_for_two_seconds() {
        let fake = FakeApi::start(None).await;
        let api = client(&fake, &Arc::default());
        assert_eq!(api.host("t1.example.net").await, Host::Unclaimed);
        fake.claim("t1.example.net");
        assert_eq!(api.host("t1.example.net").await, Host::Unclaimed);
        pass(Duration::from_secs(2)).await;
        assert_eq!(api.host("t1.example.net").await, Host::Claimed);
        assert_eq!(fake.host.calls(), 2);
    }
    #[tokio::test]
    async fn only_a_clear_answer_decides_a_host_and_unknown_is_not_remembered() {
        for fault in [
            Fault::Status(403),
            Fault::Status(404),
            Fault::Status(429),
            Fault::Status(500),
            Fault::Status(302),
            Fault::Status(204),
            Fault::Close,
            Fault::ApplyThenClose,
            Fault::Answer(200, vec![]),
            Fault::Answer(200, b"{}".to_vec()),
            Fault::Answer(200, b"{\"claimed\":0}".to_vec()),
            Fault::Answer(200, b"{\"claimed\":\"false\"}".to_vec()),
            Fault::Answer(200, b"\xff\xfe".to_vec()),
            Fault::Answer(200, vec![b'['; 10 << 20]),
        ] {
            let fake = claimed().await;
            let api = client(&fake, &Arc::default());
            fake.host.script([fault.clone()]);
            assert_eq!(api.host("t1.example.net").await, Host::Unknown, "{fault:?}");
            assert_eq!(api.host("t1.example.net").await, Host::Claimed, "{fault:?}");
            assert_eq!(fake.host.calls(), 2);
        }
    }
    #[tokio::test]
    async fn a_lookup_is_given_up_after_two_seconds() {
        let fake = claimed().await;
        let api = client(&fake, &Arc::default());
        fake.host.script([Fault::Hang]);
        let start = Instant::now();
        assert_eq!(fast(api.host("t1.example.net")).await, Host::Unknown);
        let took = start.elapsed();
        assert!(
            took >= LOOKUP && took < LOOKUP + Duration::from_secs(1),
            "{took:?}"
        );
    }
    #[tokio::test]
    async fn lookups_in_flight_are_capped() {
        let fake = FakeApi::start(None).await;
        let api = client(&fake, &Arc::default());
        fake.host.always(Fault::Delay(Duration::from_millis(500)));
        let names: Vec<_> = (0..LOOKUPS + 6)
            .map(|i| format!("h{i}.example.net"))
            .collect();
        let answers = join_all(names.iter().map(|name| api.host(name))).await;
        let unknown = answers.iter().filter(|a| **a == Host::Unknown).count();
        assert_eq!((unknown, fake.host.calls()), (6, LOOKUPS));
        assert_eq!(api.host("h69.example.net").await, Host::Unclaimed);
    }
    #[test]
    fn the_hosts_remembered_are_bounded() {
        let api = Api::new("https://api.example.net", KEY.into(), Arc::default()).unwrap();
        for i in 0..HOSTS + 100 {
            api.remember(format!("h{i}"), true);
        }
        assert_eq!(api.hosts.lock().unwrap().len(), HOSTS);
    }
    #[tokio::test]
    async fn a_commit_is_recorded() {
        let fake = claimed().await;
        let api = client(&fake, &Arc::default());
        // One of the two recipients' hosts is claimed.
        assert_eq!(api.commit(&request()).await, Ok(1));
        assert_eq!(fake.commit.calls(), 1);
        assert_eq!(fake.commits().len(), 1);
        assert_eq!(fake.refused(), Vec::<String>::new());
    }
    #[tokio::test]
    async fn a_request_signed_with_another_key_is_refused() {
        let fake = claimed().await;
        let key = KEY.replace("test", "fake");
        let api = Api::new(&fake.url, key, Arc::default()).unwrap();
        assert_eq!(api.host("t1.example.net").await, Host::Unknown);
        assert_eq!(api.commit(&request()).await, Err(NotRecorded));
        assert_eq!(fake.refused(), ["a wrong signature"; 2]);
        assert!(fake.commits().is_empty());
    }
    #[tokio::test]
    async fn a_message_is_recorded_only_as_it_is_stored() {
        let objects = FakeStore::start().await;
        let store = store::tests::client(&objects, &Arc::default()).await;
        let fake = FakeApi::start(Some(&objects)).await;
        fake.claim("t1.example.net");
        let api = client(&fake, &Arc::default());
        let mut spool = Spool::new("Received: x\r\n".into()).await.unwrap();
        spool
            .write(b"Subject: hello\r\n\r\n".to_vec())
            .await
            .unwrap();
        let stored = spool.finish().unwrap();
        let mut commit = message();
        (commit.size, commit.sha256) = (stored.size, stored.sha256);
        let request = commit.request().unwrap();
        let put = || async {
            let put = store.put(&commit.id, &stored, request.sha256).await;
            put.unwrap()
        };
        // Not stored at all, under another checksum, and naming another commit.
        assert_eq!(api.commit(&request).await, Err(NotRecorded));
        for fault in [Fault::WrongChecksum, Fault::WrongCommit] {
            objects.put.script([fault]);
            put().await;
            assert_eq!(api.commit(&request).await, Err(NotRecorded));
        }
        assert!(fake.commits().is_empty());
        put().await;
        // The right object, for a body one byte away: another recipient.
        let mut other = message();
        (other.size, other.sha256) = (stored.size, stored.sha256);
        other.received_at = commit.received_at;
        other.recipients[0] = "c@T1.example.net".into();
        let other = other.request().unwrap();
        let changed = request.body.iter().zip(&other.body);
        assert_eq!(changed.filter(|(a, b)| a != b).count(), 1);
        assert_eq!(api.commit(&other).await, Err(NotRecorded));
        assert!(fake.commits().is_empty());
        assert_eq!(api.commit(&request).await, Ok(1));
        // Recorded once, it still can't be recorded for anyone else.
        assert_eq!(api.commit(&other).await, Err(NotRecorded));
        assert_eq!(fake.commits().len(), 1);
        assert_eq!(fake.applied(&commit.id), Some(hex::encode(request.sha256)));
        assert_eq!(fake.refused(), Vec::<String>::new());
    }
    #[tokio::test]
    async fn a_lost_answer_is_asked_for_again_with_the_same_body() {
        for fault in [
            Fault::ApplyThenClose,
            Fault::Close,
            Fault::Status(500),
            Fault::Status(503),
            Fault::Status(429),
        ] {
            let fake = claimed().await;
            let api = client(&fake, &Arc::default());
            fake.commit.script([fault.clone(), fault]);
            assert_eq!(api.commit(&request()).await, Ok(1));
            let bodies = fake.commit.bodies();
            assert_eq!(bodies.len(), 3);
            assert!(bodies.iter().all(|body| *body == bodies[0]));
            assert_eq!(fake.commits().len(), 1);
            assert_eq!(fake.refused(), Vec::<String>::new());
        }
    }
    #[tokio::test]
    async fn a_commit_that_timed_out_is_tried_again() {
        let fake = claimed().await;
        let api = client(&fake, &Arc::default());
        // The first try is applied after its client has gone.
        fake.commit.script([Fault::Delay(Duration::from_secs(6))]);
        assert_eq!(fast(api.commit(&request())).await, Ok(1));
        assert_eq!(fake.commit.calls(), 2);
        assert_eq!(fake.commits().len(), 1);
    }
    #[tokio::test]
    async fn an_answer_that_records_nothing_ends_at_once() {
        let unclaimed = FakeApi::start(None).await;
        let api = client(&unclaimed, &Arc::default());
        assert_eq!(api.commit(&request()).await, Err(NotRecorded));
        assert_eq!(unclaimed.commit.calls(), 1);
        for fault in [
            Fault::Status(302),
            Fault::Status(400),
            Fault::Status(403),
            Fault::Status(404),
            Fault::Status(409),
            Fault::Status(422),
            Fault::Status(201),
            Fault::Status(204),
            Fault::Answer(201, b"{\"recorded\":1,\"queued\":1}".to_vec()),
            Fault::Answer(200, vec![]),
            Fault::Answer(200, b"{\"queued\":1}".to_vec()),
            Fault::Answer(200, b"{\"recorded\":-1}".to_vec()),
            Fault::Answer(200, b"{\"recorded\":\"1\"}".to_vec()),
            Fault::Answer(200, b"{\"recorded\":1e400}".to_vec()),
            Fault::Answer(200, b"\xff{".to_vec()),
        ] {
            let fake = claimed().await;
            let api = client(&fake, &Arc::default());
            fake.commit.script([fault.clone()]);
            assert_eq!(api.commit(&request()).await, Err(NotRecorded), "{fault:?}");
            assert_eq!(fake.commit.calls(), 1, "{fault:?}");
        }
    }
    #[tokio::test]
    async fn a_huge_answer_is_not_read_to_its_end() {
        let fake = claimed().await;
        let api = client(&fake, &Arc::default());
        let huge = 10 << 20;
        fake.commit.script([Fault::Answer(200, vec![b'x'; huge])]);
        assert_eq!(api.commit(&request()).await, Err(NotRecorded));
        assert_eq!(fake.commit.calls(), 1);
        drop(api);
        // The fake couldn't send all of it, because the client closed the connection.
        assert!(fake.cut_off().await < huge);
    }
    #[tokio::test]
    async fn no_try_starts_after_ten_seconds_and_the_last_waits_seven() {
        for fault in [Fault::Status(500), Fault::Hang, Fault::Close] {
            let fake = claimed().await;
            let ready = Arc::new(Ready::default());
            let api = client(&fake, &ready);
            fake.commit.always(fault.clone());
            let start = Instant::now();
            assert_eq!(fast(api.commit(&request())).await, Err(NotRecorded));
            let took = start.elapsed();
            let calls = fake.commit.calls();
            match fault {
                // They start after 0 and 5 seconds, so the second is the last.
                Fault::Hang => {
                    assert_eq!(calls, 2);
                    assert!(took > TRY + LAST_TRY, "{took:?}");
                    assert!(took < TRY + LAST_TRY + Duration::from_secs(1), "{took:?}");
                }
                _ => {
                    assert!((6..=16).contains(&calls), "{calls}");
                    assert!(took > LAST_START - Duration::from_secs(2), "{took:?}");
                    assert!(took < LAST_START + Duration::from_secs(1), "{took:?}");
                }
            }
            assert!(fake.commits().is_empty());
        }
    }
    #[tokio::test]
    async fn an_api_slower_than_a_try_is_heard_by_the_last_one() {
        let fake = claimed().await;
        let api = client(&fake, &Arc::default());
        // Cut off after 5 seconds and repeated; the last try hears an answer that takes 6.
        fake.commit
            .script([Fault::Hang, Fault::Delay(Duration::from_secs(6))]);
        assert_eq!(fast(api.commit(&request())).await, Ok(1));
        assert_eq!((fake.commit.calls(), fake.commits().len()), (2, 1));
        let fake = claimed().await;
        let api = client(&fake, &Arc::default());
        // One that starts late (failing at once, the eleventh after about 7.5 seconds) still has all of its seven.
        fake.commit.script(vec![Fault::Status(503); 10]);
        fake.commit.always(Fault::Hang);
        let start = Instant::now();
        assert_eq!(fast(api.commit(&request())).await, Err(NotRecorded));
        let took = start.elapsed();
        assert_eq!(fake.commit.calls(), 11);
        assert!(took > LAST_TRY * 2 && took < COMMIT, "{took:?}");
    }
    #[tokio::test]
    async fn a_commit_the_api_could_not_take_is_never_made() {
        let fake = claimed().await;
        let api = client(&fake, &Arc::default());
        let mut commit = message();
        commit.headers.from = vec!["x".repeat(BODY)];
        assert!(commit.request().is_none());
        commit.headers.from = vec!["x".repeat(BODY - 1_000)];
        assert_eq!(api.commit(&commit.request().unwrap()).await, Ok(1));
        assert_eq!(fake.refused(), Vec::<String>::new());
    }
    #[tokio::test]
    async fn a_failing_api_is_not_ready_until_a_probe_is_answered() {
        for fault in [Fault::Status(500), Fault::Status(403), Fault::Close] {
            let fake = claimed().await;
            let ready = Arc::new(Ready::default());
            let api = client(&fake, &ready);
            fake.host.always(fault);
            assert_eq!(api.host("t1.example.net").await, Host::Unknown);
            pass(Duration::from_secs(30)).await;
            assert_eq!(api.host("t1.example.net").await, Host::Unknown);
            assert!(!ready.ready());
            assert!(!api.probe("mx1.example.net").await);
            assert!(!ready.ready());
            fake.host.always(Fault::None);
            // A probe is never answered from memory.
            for calls in 4..6 {
                assert!(api.probe("mx1.example.net").await);
                assert_eq!(fake.host.calls(), calls);
            }
            assert!(ready.ready());
        }
    }
    #[tokio::test]
    async fn a_refusal_of_one_message_does_not_hide_failures() {
        for status in [400, 409, 413, 422] {
            let fake = claimed().await;
            let ready = Arc::new(Ready::default());
            let api = client(&fake, &ready);
            fake.commit.always(Fault::Status(status));
            fake.host.always(Fault::Status(503));
            assert_eq!(api.host("t1.example.net").await, Host::Unknown);
            pass(Duration::from_secs(25)).await;
            assert_eq!(api.host("t1.example.net").await, Host::Unknown);
            assert_eq!(api.commit(&request()).await, Err(NotRecorded));
            assert!(ready.ready());
            pass(Duration::from_secs(5)).await;
            assert_eq!(api.host("t1.example.net").await, Host::Unknown);
            assert!(!ready.ready(), "{status}");
            assert_eq!(api.commit(&request()).await, Err(NotRecorded));
            assert!(!ready.ready(), "{status}");
        }
    }
    #[tokio::test]
    async fn lookups_that_work_do_not_hide_commits_that_fail() {
        let fake = claimed().await;
        let ready = Arc::new(Ready::default());
        let api = client(&fake, &ready);
        fake.commit.always(Fault::Status(503));
        let start = Instant::now();
        let mut looked = 0;
        while ready.ready() {
            assert_eq!(fast(api.commit(&request())).await, Err(NotRecorded));
            looked += 1;
            let host = format!("h{looked}.example.net");
            assert_eq!(api.host(&host).await, Host::Unclaimed);
            assert!(looked < 5);
        }
        assert_eq!(fake.host.calls(), looked);
        assert!(start.elapsed() >= Duration::from_secs(30));
        // Nor do they turn it ready again; only the probe does.
        assert_eq!(api.host("t1.example.net").await, Host::Claimed);
        assert!(!ready.ready());
        assert!(api.probe("mx1.example.net").await);
        assert!(ready.ready());
    }
    #[tokio::test]
    async fn lookups_and_commits_are_judged_apart() {
        // Two lookup failures 40 seconds apart, with lookups that work between them.
        let fake = claimed().await;
        let ready = Arc::new(Ready::default());
        let api = client(&fake, &ready);
        fake.host.script([Fault::Status(503)]);
        assert_eq!(api.host("a.example.net").await, Host::Unknown);
        pass(Duration::from_secs(20)).await;
        assert_eq!(api.host("b.example.net").await, Host::Unclaimed);
        pass(Duration::from_secs(20)).await;
        fake.host.script([Fault::Status(503)]);
        assert_eq!(api.host("c.example.net").await, Host::Unknown);
        assert!(ready.ready());

        // Lookups failing for 30 seconds, with nothing else, or while commits are recorded.
        for commits in [false, true] {
            let fake = claimed().await;
            let ready = Arc::new(Ready::default());
            let api = client(&fake, &ready);
            fake.host.always(Fault::Status(503));
            // The same message each time, as a repeat must be.
            let commit = request();
            let start = Instant::now();
            let mut tries = 0;
            while ready.ready() {
                assert_eq!(
                    api.host(&format!("h{tries}.example.net")).await,
                    Host::Unknown
                );
                if commits {
                    assert_eq!(api.commit(&commit).await, Ok(1));
                }
                pass(Duration::from_secs(10)).await;
                tries += 1;
                assert!(tries < 5);
            }
            assert!(start.elapsed() >= Duration::from_secs(30));
            fake.host.always(Fault::None);
            assert!(api.probe("mx1.example.net").await);
            assert!(ready.ready());
        }
    }
    #[tokio::test]
    async fn a_refusal_of_one_message_leaves_the_api_ready() {
        let fake = claimed().await;
        let ready = Arc::new(Ready::default());
        let api = client(&fake, &ready);
        for status in [409, 422] {
            fake.commit.always(Fault::Status(status));
            assert_eq!(api.commit(&request()).await, Err(NotRecorded));
            pass(Duration::from_secs(30)).await;
            assert_eq!(api.commit(&request()).await, Err(NotRecorded));
            assert!(ready.ready());
        }
    }
}
