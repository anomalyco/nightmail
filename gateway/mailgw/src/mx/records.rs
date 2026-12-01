//! The MX's records, one JSON line each, for the operator: `MX_SESSION` for every accepted connection,
//! `MX_MESSAGE` for every DATA decision, and `MX_HOST` every 30 seconds and when readiness changes.
//!
//! A record never holds a message ID, an address, a host name, an IP address, a hash, a scanner's words or an error's text:
//! only counts, stable reason codes (`mailgw_core::reason`), states and timings. A reply still tells its sender
//! the message's ID; a record is matched to one by its per-boot `seq`, its session's, its time and its reply.
//!
//! A record is written once its reply was written or failed. One that never gets that far (the drain's time ran out, the
//! task was cancelled or panicked) is written when it is dropped, with why it ended and the stage it was in. A process that
//! is killed writes nothing: a missing record is uncertainty, not a known reply. Every reply is counted at once in the
//! minute counters that `MX_HOST` carries, whatever becomes of its session.
use chrono::{DateTime, SecondsFormat, Utc};
use mailgw_core::reason::{Answer, Reason, Stage};
use serde_json::{Map, Value, json};
use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering::Relaxed},
    },
    time::Duration,
};
use tokio::time::Instant;
use tracing::field::{Field, Visit};
use tracing_subscriber::{
    fmt::{FmtContext, FormatEvent, FormatFields, format::Writer},
    registry::LookupSpan,
};

/// The records' schema.
pub const VERSION: u32 = 1;
/// Between two `MX_HOST` records when nothing changes.
pub const HOST_EVERY: Duration = Duration::from_secs(30);

/// Whether a reply went out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Written {
    /// Written and flushed.
    Yes,
    Failed,
    /// Never tried: the connection was closed without it.
    No,
}
impl Written {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Yes => "written",
            Self::Failed => "failed",
            Self::No => "none",
        }
    }
    pub fn of<T, E>(result: &Result<T, E>) -> Self {
        if result.is_ok() {
            Self::Yes
        } else {
            Self::Failed
        }
    }
}

/// The time fields, in milliseconds on the monotonic clock: null when the stage wasn't reached.
#[derive(Clone, Copy, Debug)]
pub enum Took {
    /// From the accepted socket to the session's start.
    Connect,
    /// Writing the greeting.
    Greeting,
    /// Waiting for a place to do the TLS handshake.
    TlsWait,
    Tls,
    /// MAIL's service, and the sum of RCPT's.
    Mail,
    Rcpt,
    /// From the 354 to the end of the message.
    Data,
    /// Finishing the message on disk.
    Eod,
    Slot,
    Checks,
    Spf,
    Dkim,
    Dmarc,
    Rspamd,
    Clamd,
    Ask,
    Store,
    Commit,
    /// Writing the final reply.
    Reply,
    MailTo250,
    DotTo250,
    /// Only for a connection's first message.
    ConnectTo250,
}
const TOOK: [&str; 22] = [
    "connect_ms",
    "greeting_ms",
    "tls_wait_ms",
    "tls_ms",
    "mail_ms",
    "rcpt_ms",
    "data_ms",
    "eod_ms",
    "slot_ms",
    "checks_ms",
    "spf_ms",
    "dkim_ms",
    "dmarc_ms",
    "rspamd_ms",
    "clamd_ms",
    "ask_ms",
    "store_ms",
    "commit_ms",
    "reply_ms",
    "mail_to_250_ms",
    "dot_to_250_ms",
    "connect_to_250_ms",
];
#[derive(Clone, Copy, Default)]
struct Times([Option<u64>; 22]);
impl Times {
    fn set(&mut self, took: Took, ms: u64) {
        self.0[took as usize] = Some(ms);
    }
    fn write(&self, into: &mut Map<String, Value>, which: &[Took]) {
        for took in which {
            into.insert(TOOK[*took as usize].into(), json!(self.0[*took as usize]));
        }
    }
}
const SESSION_TIMES: [Took; 4] = [Took::Connect, Took::Greeting, Took::TlsWait, Took::Tls];
const MESSAGE_TIMES: [Took; 22] = [
    Took::Connect,
    Took::Greeting,
    Took::TlsWait,
    Took::Tls,
    Took::Mail,
    Took::Rcpt,
    Took::Data,
    Took::Eod,
    Took::Slot,
    Took::Checks,
    Took::Spf,
    Took::Dkim,
    Took::Dmarc,
    Took::Rspamd,
    Took::Clamd,
    Took::Ask,
    Took::Store,
    Took::Commit,
    Took::Reply,
    Took::MailTo250,
    Took::DotTo250,
    Took::ConnectTo250,
];

pub fn ms(since: Instant) -> u64 {
    u64::try_from(since.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// The key of a reply in the sparse counts: stage, code, reason and whether it was written.
fn key(answer: Answer, written: Written) -> String {
    format!(
        "{}/{}:{}:{}",
        answer.stage.as_str(),
        answer.code,
        answer.reason.as_str(),
        written.as_str()
    )
}

/// The budgets the server has, for `MX_HOST`.
#[derive(Clone, Copy, Debug, Default)]
pub struct Budgets {
    pub connections: u32,
    pub spool_bytes: usize,
    pub check_slots: usize,
    pub handshakes: usize,
}

/// Work in progress, counted up and down by the guards it holds.
#[derive(Default)]
pub struct Gauge(AtomicU64);
impl Gauge {
    pub fn hold(self: &Arc<Self>) -> Held {
        self.0.fetch_add(1, Relaxed);
        Held(self.clone())
    }
    pub fn now(&self) -> u64 {
        self.0.load(Relaxed)
    }
}
pub struct Held(Arc<Gauge>);
impl Drop for Held {
    fn drop(&mut self) {
        self.0.0.fetch_sub(1, Relaxed);
    }
}
#[derive(Default)]
pub struct Flight {
    pub sessions: Arc<Gauge>,
    /// Messages between their 354 and their end.
    pub data: Arc<Gauge>,
    pub checks: Arc<Gauge>,
    pub commits: Arc<Gauge>,
}

/// What happened in one minute of the wall clock.
#[derive(Clone, Default)]
struct Minute {
    at: i64,
    sessions_started: u64,
    sessions_ended: u64,
    messages_started: u64,
    messages_ended: u64,
    accept_errors: u64,
    lookup_hits: u64,
    lookup_misses: u64,
    replies: BTreeMap<String, u64>,
}
impl Minute {
    fn json(&self, closed: bool) -> Value {
        json!({
            "at": DateTime::from_timestamp(self.at * 60, 0).map(|at| at.to_rfc3339_opts(SecondsFormat::Secs, true)),
            "closed": closed,
            "sessions_started": self.sessions_started,
            "sessions_ended": self.sessions_ended,
            "messages_started": self.messages_started,
            "messages_ended": self.messages_ended,
            "accept_errors": self.accept_errors,
            "lookup_hits": self.lookup_hits,
            "lookup_misses": self.lookup_misses,
            "replies": self.replies,
        })
    }
}
#[derive(Default)]
struct Minutes {
    current: Minute,
    /// The last minute that ended, whole.
    closed: Option<Minute>,
}
impl Minutes {
    fn roll(&mut self, now: i64) {
        if self.current.at != now {
            let ended = std::mem::replace(
                &mut self.current,
                Minute {
                    at: now,
                    ..Minute::default()
                },
            );
            // The first minute of all is empty only before anything happened.
            self.closed = Some(ended).filter(|ended| ended.at != 0);
        }
    }
}

#[derive(Clone, Copy)]
pub enum Count {
    AcceptError,
    LookupHit,
    LookupMiss,
}

/// What every record of one process shares.
pub struct Records {
    /// A or B, from the configuration.
    pub slot: Option<String>,
    boot: String,
    booted: Instant,
    seq: AtomicU64,
    /// The drain's time is up: what is still open now is cut off.
    cut_off: AtomicBool,
    minutes: Mutex<Minutes>,
    pub flight: Flight,
    pub budgets: Budgets,
    /// When the certificate STARTTLS offers stops being valid.
    pub cert_expires: Option<DateTime<Utc>>,
    #[cfg(test)]
    pub kept: Mutex<Vec<Value>>,
}
impl Default for Records {
    fn default() -> Self {
        Self::new(None, Budgets::default(), None)
    }
}
impl Records {
    pub fn new(
        slot: Option<String>,
        budgets: Budgets,
        cert_expires: Option<DateTime<Utc>>,
    ) -> Self {
        let mut boot = [0; 16];
        // A boot ID only tells this process's records from another's; time is as good if there is no randomness.
        if getrandom::fill(&mut boot).is_err() {
            let now = Utc::now().timestamp_nanos_opt().unwrap_or_default();
            boot[..8].copy_from_slice(&now.to_be_bytes());
        }
        Self {
            slot,
            boot: hex::encode(boot),
            booted: Instant::now(),
            seq: AtomicU64::new(0),
            cut_off: AtomicBool::new(false),
            minutes: Mutex::default(),
            flight: Flight::default(),
            budgets,
            cert_expires,
            #[cfg(test)]
            kept: Mutex::default(),
        }
    }
    /// From now on, a record that is dropped unfinished was cut off by the end of the drain.
    pub fn cut_off(&self) {
        self.cut_off.store(true, Relaxed);
    }
    /// Why a record that is dropped unfinished ended.
    fn interrupted(&self) -> Reason {
        if std::thread::panicking() {
            Reason::TaskPanic
        } else if self.cut_off.load(Relaxed) {
            Reason::DrainCutoff
        } else {
            Reason::TaskCancelled
        }
    }
    fn minute<T>(&self, change: impl FnOnce(&mut Minute) -> T) -> T {
        let mut minutes = self.minutes.lock().unwrap_or_else(|e| e.into_inner());
        minutes.roll(Utc::now().timestamp().div_euclid(60));
        change(&mut minutes.current)
    }
    pub fn count(&self, what: Count) {
        self.minute(|minute| match what {
            Count::AcceptError => minute.accept_errors += 1,
            Count::LookupHit => minute.lookup_hits += 1,
            Count::LookupMiss => minute.lookup_misses += 1,
        });
    }
    /// One reply, counted the moment it was written or failed.
    fn reply(&self, answer: Answer, written: Written) {
        self.minute(|minute| *minute.replies.entry(key(answer, written)).or_default() += 1);
    }
    /// The last minute that ended and this one so far.
    fn minutes(&self) -> Value {
        let mut minutes = self.minutes.lock().unwrap_or_else(|e| e.into_inner());
        minutes.roll(Utc::now().timestamp().div_euclid(60));
        let mut all = vec![];
        if let Some(closed) = &minutes.closed {
            all.push(closed.json(true));
        }
        all.push(minutes.current.json(false));
        Value::Array(all)
    }
    /// Writes one record. The fields every record has are added here.
    pub fn emit(&self, code: &'static str, mut fields: Map<String, Value>) {
        let mut line = Map::new();
        line.insert(
            "timestamp".into(),
            json!(Utc::now().to_rfc3339_opts(SecondsFormat::Micros, true)),
        );
        line.insert("level".into(), json!("INFO"));
        line.insert("code".into(), json!(code));
        line.insert("v".into(), json!(VERSION));
        line.insert("slot".into(), json!(self.slot));
        line.insert("seq".into(), json!(self.seq.fetch_add(1, Relaxed) + 1));
        line.append(&mut fields);
        let line = Value::Object(line);
        tracing::info!(record = line.to_string().as_str(), "MX_RECORD");
        #[cfg(test)]
        self.kept
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(line);
    }
    pub fn next_seq(&self) -> u64 {
        self.seq.fetch_add(1, Relaxed) + 1
    }

    /// The record of a connection accepted at `accepted`.
    pub fn session(self: &Arc<Self>, accepted: Instant) -> SessionLog {
        self.minute(|minute| minute.sessions_started += 1);
        let mut times = Times::default();
        times.set(Took::Connect, ms(accepted));
        SessionLog {
            records: self.clone(),
            id: self.next_seq(),
            accepted,
            start: Instant::now(),
            times,
            stage: Stage::Connect,
            last: None,
            commands: 0,
            mail_n: 0,
            rcpt_n: 0,
            data_n: 0,
            accepted_n: 0,
            counts: BTreeMap::new(),
            ended: false,
            _held: self.flight.sessions.hold(),
        }
    }

    /// `MX_HOST`: what the server has, uses and is doing.
    pub fn host(&self, now: Host) {
        let uptime = self.booted.elapsed().as_secs();
        let cert_days = self.cert_expires.map(|at| (at - Utc::now()).num_days());
        let budget = |used: Option<u64>, limit: Option<u64>| json!({"used": used, "limit": limit});
        let fields = json!({
            "ready": now.ready,
            "reasons": now.reasons,
            // The recording probe's, once there is one.
            "probe_state": null,
            "probe_age_s": null,
            "probe_ms": null,
            "budgets": {
                "connections": budget(Some(now.connections), Some(u64::from(self.budgets.connections))),
                "spool_bytes": budget(Some(now.spool_bytes), Some(self.budgets.spool_bytes as u64)),
                "check_slots": budget(Some(now.check_slots), Some(self.budgets.check_slots as u64)),
                "auth_bytes": budget(now.auth_bytes.map(|a| a.0), now.auth_bytes.map(|a| a.1)),
                "handshakes": budget(Some(now.handshakes), Some(self.budgets.handshakes as u64)),
                "rss_bytes": budget(rss(), None),
                "filesystem_bytes": budget(None, None),
                "filesystem_inodes": budget(None, None),
                "arriving_bytes": budget(None, None),
            },
            "in_flight": {
                "sessions": self.flight.sessions.now(),
                "data": self.flight.data.now(),
                "checks": self.flight.checks.now(),
                "commits": self.flight.commits.now(),
            },
            "minutes": self.minutes(),
            "boot_id": self.boot,
            "uptime_s": uptime,
            "clock_error_ms": null,
            "config_version": null,
            "config_age_s": null,
            "cert_days": cert_days,
        });
        let Value::Object(fields) = fields else {
            return;
        };
        self.emit("MX_HOST", fields);
    }
}

/// What `MX_HOST` reads off the server.
pub struct Host {
    pub ready: bool,
    /// Why it isn't: the dependencies that are down, and draining.
    pub reasons: Vec<&'static str>,
    pub connections: u64,
    pub spool_bytes: u64,
    pub check_slots: u64,
    pub handshakes: u64,
    /// Used and the limit.
    pub auth_bytes: Option<(u64, u64)>,
}

/// The resident memory of this process, where the system says.
fn rss() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status.lines().find(|line| line.starts_with("VmRSS:"))?;
    let kib: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
    kib.checked_mul(1024)
}

/// One connection's record, written by `end` or, unfinished, when it is dropped.
pub struct SessionLog {
    records: Arc<Records>,
    /// Its seq, which its messages name.
    id: u64,
    accepted: Instant,
    start: Instant,
    times: Times,
    stage: Stage,
    last: Option<(Answer, Written)>,
    commands: u64,
    mail_n: u64,
    rcpt_n: u64,
    data_n: u64,
    accepted_n: u64,
    counts: BTreeMap<String, u64>,
    ended: bool,
    _held: Held,
}
impl SessionLog {
    pub fn took(&mut self, took: Took, since: Instant) {
        self.times.set(took, ms(since));
    }
    /// A reply decided and written, or not: counted at once, here and in the minute.
    pub fn answered(&mut self, answer: Answer, written: Written) {
        self.records.reply(answer, written);
        *self.counts.entry(key(answer, written)).or_default() += 1;
        self.stage = answer.stage;
        self.last = Some((answer, written));
        match answer.stage {
            Stage::Connect | Stage::Body | Stage::Eod => (),
            Stage::Command | Stage::Tls => self.commands += 1,
            Stage::Mail => (self.commands, self.mail_n) = (self.commands + 1, self.mail_n + 1),
            Stage::Rcpt => (self.commands, self.rcpt_n) = (self.commands + 1, self.rcpt_n + 1),
            Stage::Data => (self.commands, self.data_n) = (self.commands + 1, self.data_n + 1),
        }
        if answer.stage == Stage::Eod && answer.code == 250 {
            self.accepted_n += 1;
        }
    }
    /// Where it was when it ended without a reply.
    pub fn at(&mut self, stage: Stage) {
        self.stage = stage;
    }
    /// A message's record, for the DATA command just answered or about to be.
    pub fn message(&self, envelope: &Envelope, recipients: usize) -> MessageLog {
        self.records.minute(|minute| minute.messages_started += 1);
        let mut times = Times::default();
        for took in SESSION_TIMES {
            times.0[took as usize] = self.times.0[took as usize];
        }
        times.0[Took::Mail as usize] = envelope.mail_ms;
        times.0[Took::Rcpt as usize] = envelope.rcpt_ms;
        MessageLog {
            records: self.records.clone(),
            session: self.id,
            first: self.data_n == 0,
            accepted: self.accepted,
            mail: envelope.mail_at,
            go: Instant::now(),
            dot: None,
            doing: None,
            times,
            body_bytes: 0,
            rcpt_n: recipients,
            rcpt_kept: None,
            store_tries: 0,
            commit_tries: 0,
            store_state: None,
            commit_state: None,
            last_rpc_reason: None,
            verdicts: None,
            check_causes: vec![],
            spool_reason: None,
            ended: false,
        }
    }
    /// Writes the record: the session ended for this reason.
    pub fn end(mut self, close: Reason) {
        self.write(close, &[]);
    }
    fn write(&mut self, close: Reason, incomplete: &[&str]) {
        if self.ended {
            return;
        }
        self.ended = true;
        self.records.minute(|minute| minute.sessions_ended += 1);
        let (answer, written) = match self.last {
            Some((answer, written)) => (Some(answer), written),
            None => (None, Written::No),
        };
        let mut fields = Map::new();
        fields.insert("session".into(), json!(self.id));
        fields.insert("stage".into(), json!(self.stage.as_str()));
        answer_fields(&mut fields, answer, written);
        fields.insert("close_reason".into(), json!(close.as_str()));
        fields.insert("commands".into(), json!(self.commands));
        fields.insert("mail_n".into(), json!(self.mail_n));
        fields.insert("rcpt_n".into(), json!(self.rcpt_n));
        fields.insert("data_n".into(), json!(self.data_n));
        fields.insert("accepted_n".into(), json!(self.accepted_n));
        fields.insert("reply_counts".into(), json!(self.counts));
        fields.insert("session_ms".into(), json!(ms(self.start)));
        fields.insert("incomplete_stages".into(), json!(incomplete));
        self.times.write(&mut fields, &SESSION_TIMES);
        self.records.emit("MX_SESSION", fields);
    }
}
impl Drop for SessionLog {
    fn drop(&mut self) {
        let close = self.records.interrupted();
        self.write(close, &[]);
    }
}

fn answer_fields(fields: &mut Map<String, Value>, answer: Option<Answer>, written: Written) {
    fields.insert("reply_code".into(), json!(answer.map(|a| a.code)));
    fields.insert("reply_class".into(), json!(answer.map(|a| a.code / 100)));
    fields.insert("reason".into(), json!(answer.map(|a| a.reason.as_str())));
    fields.insert("write_state".into(), json!(written.as_str()));
}

/// The open transaction, from its accepted MAIL.
#[derive(Clone, Copy, Default)]
pub struct Envelope {
    pub mail_at: Option<Instant>,
    pub mail_ms: Option<u64>,
    pub rcpt_ms: Option<u64>,
}
impl Envelope {
    /// After a command of the transaction was answered, `since` it was read.
    pub fn answered(&mut self, answer: Answer, since: Instant) {
        match answer.stage {
            Stage::Mail if answer.code == 250 => {
                *self = Self {
                    mail_at: Some(since),
                    mail_ms: Some(ms(since)),
                    rcpt_ms: None,
                }
            }
            Stage::Rcpt => self.rcpt_ms = Some(self.rcpt_ms.unwrap_or(0).saturating_add(ms(since))),
            _ => (),
        }
    }
}

/// The five verdicts of a message, as the commit has them.
pub type Verdicts = [&'static str; 5];

/// One DATA decision's record, written by `end` or `interrupt` or, unfinished, when it is dropped.
pub struct MessageLog {
    records: Arc<Records>,
    session: u64,
    /// The connection's first message.
    first: bool,
    accepted: Instant,
    mail: Option<Instant>,
    go: Instant,
    dot: Option<Instant>,
    /// The stage in progress and its start.
    doing: Option<(Took, Instant)>,
    times: Times,
    pub body_bytes: u64,
    rcpt_n: usize,
    pub rcpt_kept: Option<u64>,
    pub store_tries: u32,
    pub commit_tries: u32,
    pub store_state: Option<&'static str>,
    pub commit_state: Option<&'static str>,
    pub last_rpc_reason: Option<Reason>,
    pub verdicts: Option<Verdicts>,
    pub check_causes: Vec<Reason>,
    /// The spool failed for this reason, whatever the reply says.
    pub spool_reason: Option<Reason>,
    ended: bool,
}
impl MessageLog {
    /// The 354 is out: the message's time starts.
    pub fn going(&mut self) {
        self.go = Instant::now();
    }
    /// Its end arrived.
    pub fn dot(&mut self) {
        if self.dot.is_none() {
            self.times.set(Took::Data, ms(self.go));
            self.dot = Some(Instant::now());
        }
    }
    pub fn begin(&mut self, took: Took) {
        self.doing = Some((took, Instant::now()));
    }
    /// The stage begun last is done.
    pub fn done(&mut self) {
        if let Some((took, since)) = self.doing.take() {
            self.times.set(took, ms(since));
        }
    }
    pub fn took(&mut self, took: Took, ms: u64) {
        self.times.set(took, ms);
    }
    /// The reply was written, or failed, `since` it was decided.
    pub fn end(mut self, answer: Answer, written: Written, since: Instant) {
        // A stage that ended the message without finishing, such as the wait for a slot.
        self.done();
        self.times.set(Took::Reply, ms(since));
        if answer.code == 250 {
            if let Some(mail) = self.mail {
                self.times.set(Took::MailTo250, ms(mail));
            }
            if let Some(dot) = self.dot {
                self.times.set(Took::DotTo250, ms(dot));
            }
            if self.first {
                self.times.set(Took::ConnectTo250, ms(self.accepted));
            }
        }
        let close = (written != Written::Yes).then_some(match written {
            Written::Failed => Reason::SocketWrite,
            _ => answer.reason,
        });
        self.write(Some(answer), written, close, &[]);
    }
    /// It ended without a reply, for this reason.
    pub fn interrupt(mut self, close: Reason) {
        self.stop(close);
    }
    fn stop(&mut self, close: Reason) {
        // The elapsed time of the stage it was in, and which one that was.
        let doing = self.doing.take();
        if let Some((took, since)) = doing {
            self.times.set(took, ms(since));
        }
        if self.dot.is_none() {
            self.times.set(Took::Data, ms(self.go));
        }
        let incomplete = doing.map(|(took, _)| TOOK[took as usize].trim_end_matches("_ms"));
        let incomplete = incomplete.unwrap_or(if self.dot.is_none() { "data" } else { "eod" });
        self.write(None, Written::No, Some(close), &[incomplete]);
    }
    fn write(
        &mut self,
        answer: Option<Answer>,
        written: Written,
        close: Option<Reason>,
        incomplete: &[&str],
    ) {
        if self.ended {
            return;
        }
        self.ended = true;
        self.records.minute(|minute| minute.messages_ended += 1);
        let mut fields = Map::new();
        fields.insert("session".into(), json!(self.session));
        let stage = match (answer, self.dot) {
            (Some(answer), _) => answer.stage,
            (None, None) => Stage::Body,
            (None, Some(_)) => Stage::Eod,
        };
        fields.insert("stage".into(), json!(stage.as_str()));
        answer_fields(&mut fields, answer, written);
        fields.insert("close_reason".into(), json!(close.map(Reason::as_str)));
        fields.insert("body_bytes".into(), json!(self.body_bytes));
        fields.insert("rcpt_n".into(), json!(self.rcpt_n));
        fields.insert("rcpt_kept".into(), json!(self.rcpt_kept));
        fields.insert("store_tries".into(), json!(self.store_tries));
        fields.insert("commit_tries".into(), json!(self.commit_tries));
        fields.insert("store_state".into(), json!(self.store_state));
        fields.insert("commit_state".into(), json!(self.commit_state));
        fields.insert(
            "last_rpc_reason".into(),
            json!(self.last_rpc_reason.map(Reason::as_str)),
        );
        let verdicts = self.verdicts.map(|[spf, dkim, dmarc, spam, virus]| {
            json!({"spf": spf, "dkim": dkim, "dmarc": dmarc, "spam": spam, "virus": virus})
        });
        fields.insert("verdicts".into(), json!(verdicts));
        let causes: Vec<_> = self.check_causes.iter().map(|c| c.as_str()).collect();
        fields.insert("check_causes".into(), json!(causes));
        fields.insert(
            "spool_reason".into(),
            json!(self.spool_reason.map(Reason::as_str)),
        );
        fields.insert("incomplete_stages".into(), json!(incomplete));
        self.times.write(&mut fields, &MESSAGE_TIMES);
        self.records.emit("MX_MESSAGE", fields);
    }
}
impl Drop for MessageLog {
    fn drop(&mut self) {
        if !self.ended {
            let close = self.records.interrupted();
            self.stop(close);
        }
    }
}

/// The log's format: a record (an event with a `record` field) is written as the JSON object it is, so its nulls,
/// lists and objects stay what they are; any other event as the format it wraps writes it.
pub struct Lines<F>(pub F);
impl<S, N, F> FormatEvent<S, N> for Lines<F>
where
    S: tracing::Subscriber + for<'a> LookupSpan<'a>,
    N: for<'a> FormatFields<'a> + 'static,
    F: FormatEvent<S, N>,
{
    fn format_event(
        &self,
        ctx: &FmtContext<'_, S, N>,
        mut writer: Writer<'_>,
        event: &tracing::Event<'_>,
    ) -> std::fmt::Result {
        let mut record = Record(None);
        event.record(&mut record);
        match record.0 {
            Some(line) => writeln!(writer, "{line}"),
            None => self.0.format_event(ctx, writer, event),
        }
    }
}
struct Record(Option<String>);
impl Visit for Record {
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "record" {
            self.0 = Some(value.to_owned());
        }
    }
    fn record_debug(&mut self, _: &Field, _: &dyn std::fmt::Debug) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_minute_that_ends_is_kept_whole_until_the_next_one_ends() {
        let mut minutes = Minutes::default();
        minutes.roll(100);
        assert!(minutes.closed.is_none());
        minutes.current.sessions_started = 3;
        minutes.roll(100);
        assert_eq!(minutes.current.sessions_started, 3);
        minutes.roll(101);
        assert_eq!(
            minutes.closed.as_ref().map(|m| (m.at, m.sessions_started)),
            Some((100, 3))
        );
        assert_eq!(
            (minutes.current.at, minutes.current.sessions_started),
            (101, 0)
        );
        // A quiet minute in between is no reason to keep an older one as the last.
        minutes.roll(103);
        assert_eq!(minutes.closed.as_ref().map(|m| m.at), Some(101));
    }
    #[tokio::test]
    async fn a_record_dropped_unfinished_says_why() {
        let records = Arc::new(Records::default());
        drop(records.session(Instant::now()));
        records.cut_off();
        let log = records.session(Instant::now());
        let message = log.message(&Envelope::default(), 1);
        drop(message);
        drop(log);
        let kept = records.kept.lock().unwrap();
        let closes: Vec<_> = kept
            .iter()
            .map(|r| (r["code"].clone(), r["close_reason"].clone()))
            .collect();
        assert_eq!(
            closes,
            [
                (json!("MX_SESSION"), json!("task_cancelled")),
                (json!("MX_MESSAGE"), json!("drain_cutoff")),
                (json!("MX_SESSION"), json!("drain_cutoff")),
            ]
        );
        assert_eq!(kept[1]["incomplete_stages"], json!(["data"]));
    }
}
