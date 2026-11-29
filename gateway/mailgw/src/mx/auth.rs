//! SPF, DKIM and DMARC for one received message, reported in the meanings Amazon SES documents for its receipt
//! verdicts. Customers' rules already depend on those. Nothing here refuses mail.
//!
//! | Verdict | SPF | DKIM | DMARC |
//! | --- | --- | --- | --- |
//! | `PASS` | pass | a sound signature of a matching domain verifies | a policy is published, and SPF or a sound signature passes aligned |
//! | `FAIL` | fail | signed by a matching domain, and none of those signatures verifies | not aligned, and the policy that applies is quarantine or reject; or it is none or missing, and neither SPF nor any sound signature passed |
//! | `GRAY` | softfail, neutral, none | not signed, or only by other domains, valid or not | not aligned or no policy; the policy is none or missing, and SPF or a sound signature of any domain passed |
//! | `PROCESSING_FAILED` | temperror, permerror | a DNS error left a matching signature open and no other passed; or, with none of a matching domain, a signature that can't be parsed; or not evaluated | the policy couldn't be asked for; or one is published and a DNS error left an alignment open; or not evaluated |
//!
//! - SPF is the envelope sender's, or the HELO name's for the null sender (RFC 7208).
//! - A message without a single valid From address is `FAIL` for DKIM and DMARC.
//! - A signing domain matches the From domain when it is that domain or a parent of it. A child or a sibling is another
//!   domain. This is stricter than DMARC's own alignment, which the DMARC verdict has (RFC 9989: the organisational domain,
//!   or with `adkim=s` and `aspf=s` the very same domain), so that whoever has a name under a shared parent can't
//!   pass for it. What SES takes for a match isn't documented.
//! - A signature is sound if it covers the From field and the whole body (no `l=`), isn't SHA-1 and, for RSA, has a key
//!   of at least 1024 bits (RFC 8301). An unsound one never passes.
//! - "Not evaluated" is a message that couldn't be read, whose header is past `HEADER`, or that ran out of time.
use super::{api::Verdict, spool::Stored};
use futures_util::TryStreamExt;
use mail_auth::{
    AuthenticatedMessage, DkimOutput, DkimResult, DmarcOutput, DmarcResult, DnsCache,
    MessageAuthenticator, NoCache, Parameters, SpfOutput, SpfResult,
    crypto::Algorithm,
    dkim::{DkimError, Signature},
    dmarc::{Policy, verify::DmarcParameters},
    hickory_resolver::{
        config::{ResolverConfig, ResolverOpts},
        system_conf::read_system_conf,
    },
    spf::verify::SpfParameters,
    stream::{MessageStream, StreamedMessage},
};
use std::{net::IpAddr, pin::pin, sync::Arc, time::Duration};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore},
    task::spawn_blocking,
    time::{Instant, timeout_at},
};

/// The bytes of messages being verified at once, unless the caller says otherwise.
pub const BUDGET: u32 = 256 << 20;
/// All of one verification, with its wait for the budget.
const TOTAL: Duration = Duration::from_secs(10);
/// One try of a DNS lookup. There are two, so a lookup takes 3 s at most.
const TRY: Duration = Duration::from_millis(1_500);
const RETRIES: usize = 1;
/// The largest header read: parsing one takes many times its size in memory.
const HEADER: usize = 512 << 10;
/// The signatures verified, and the header fields one of them may cover: each is a search through the header.
const SIGNATURES: usize = 10;
const COVERED: usize = 128;

pub struct Envelope<'a> {
    pub peer: IpAddr,
    pub helo: &'a str,
    /// Empty for the null sender.
    pub mail_from: &'a str,
    /// The receiving host.
    pub hostname: &'a str,
}
#[derive(Debug)]
pub struct Verdicts {
    pub spf: Verdict,
    pub dkim: Verdict,
    pub dmarc: Verdict,
}

/// The message wasn't evaluated.
struct Unread;

/// The cache is the verifier's own seam for answering DNS from memory, which tests do. The resolver caches by itself.
pub struct Auth<C = NoCache> {
    dns: MessageAuthenticator,
    budget: Arc<Semaphore>,
    size: u32,
    cache: C,
}
impl Auth {
    /// Asks the host's own resolver.
    pub fn system(budget: u32) -> anyhow::Result<Self> {
        Self::new(read_system_conf()?.0, budget)
    }
    pub fn new(resolver: ResolverConfig, budget: u32) -> anyhow::Result<Self> {
        Self::with_cache(resolver, budget, NoCache)
    }
}
impl<C: DnsCache> Auth<C> {
    fn with_cache(resolver: ResolverConfig, budget: u32, cache: C) -> anyhow::Result<Self> {
        let mut options = ResolverOpts::default();
        options.timeout = TRY;
        options.attempts = RETRIES;
        Ok(Self {
            dns: MessageAuthenticator::new(resolver, options)?,
            budget: Arc::new(Semaphore::new(budget as usize)),
            size: budget,
            cache,
        })
    }

    /// `received` is the length of the gateway's own `Received:` field, which the object starts with and the sender
    /// never signed.
    pub async fn verify(
        &self,
        stored: &Stored,
        received: usize,
        envelope: &Envelope<'_>,
    ) -> Verdicts {
        let deadline = Instant::now() + TOTAL;
        let (spf, message) = tokio::join!(
            self.spf(envelope, deadline),
            timeout_at(deadline, self.read(stored, received)),
        );
        // The message keeps its share of the budget until its verdicts are in.
        let (dkim, dmarc) = match message.unwrap_or(Err(Unread)) {
            Ok((_share, Some(message))) => self.message(message.message(), &spf, deadline).await,
            Ok((_, None)) => (Verdict::Fail, Verdict::Fail),
            Err(Unread) => (Verdict::ProcessingFailed, Verdict::ProcessingFailed),
        };
        Verdicts {
            spf: match spf.result() {
                SpfResult::Pass => Verdict::Pass,
                SpfResult::Fail => Verdict::Fail,
                SpfResult::SoftFail | SpfResult::Neutral | SpfResult::None => Verdict::Gray,
                SpfResult::TempError | SpfResult::PermError => Verdict::ProcessingFailed,
            },
            dkim,
            dmarc,
        }
    }

    /// The header, and the hashes of the body its signatures name. The body goes through in pieces, off the runtime's
    /// threads; only a message whose header doesn't end in CRLF CRLF is ever held whole. None has no header fields.
    async fn read(
        &self,
        stored: &Stored,
        received: usize,
    ) -> Result<(OwnedSemaphorePermit, Option<StreamedMessage>), Unread> {
        let share = u32::try_from(stored.size)
            .unwrap_or(u32::MAX)
            .min(self.size);
        let share = self.budget.clone().acquire_many_owned(share).await;
        let mut reading = Reading {
            share: share.map_err(|_| Unread)?,
            stream: MessageStream::new(),
            skip: received,
            header: Some((HEADER, Line::Empty)),
        };
        let mut chunks = pin!(stored.chunks());
        while let Some(chunk) = chunks.try_next().await.map_err(|error| {
            tracing::warn!(%error, "a message couldn't be read back to verify it");
            Unread
        })? {
            reading = spawn_blocking(move || reading.write(&chunk))
                .await
                .map_err(|_| Unread)??;
        }
        spawn_blocking(move || (reading.share, reading.stream.finish().ok()))
            .await
            .map_err(|_| Unread)
    }

    async fn spf(&self, envelope: &Envelope<'_>, deadline: Instant) -> SpfOutput {
        let Envelope {
            helo,
            mail_from,
            hostname,
            ..
        } = *envelope;
        let peer = envelope.peer.to_canonical();
        let (domain, parameters) = match mail_from.rsplit_once('@') {
            Some((_, domain)) => (
                domain,
                SpfParameters::mail_from(peer, helo, hostname, mail_from),
            ),
            None => (helo, SpfParameters::helo(peer, helo, hostname)),
        };
        let unchecked = SpfOutput::new(domain.to_owned());
        // An address literal, or a name that can't be in the DNS, has no policy.
        if !is_domain(domain) {
            return unchecked;
        }
        let check = self
            .dns
            .check_host(Parameters::new(parameters).with_cache(&self.cache));
        timeout_at(deadline, check)
            .await
            .unwrap_or_else(|_| unchecked.with_result(SpfResult::TempError))
    }

    async fn message(
        &self,
        message: AuthenticatedMessage<'_>,
        spf: &SpfOutput,
        deadline: Instant,
    ) -> (Verdict, Verdict) {
        let Some(from) = from_domain(&message) else {
            return (Verdict::Fail, Verdict::Fail);
        };
        // What the parser refused: signatures over part of the body, whose domain still counts, and unreadable ones.
        let (mut partial, mut unreadable) = (vec![], false);
        for field in message.errors() {
            if is_named(field.name, "DKIM-Signature") {
                match Signature::parse(field.value) {
                    Ok(signature) => partial.push(signature.d),
                    Err(_) => unreadable = true,
                }
            }
        }
        let matches = |domain: &str| is_under(&from, domain);
        let mut parsed = message.dkim_signatures().iter();
        let matching = parsed.any(|signature| matches(&signature.header.d))
            || partial.iter().any(|domain| matches(domain));

        let mut own = message.clone();
        let mut left = SIGNATURES;
        keep(&mut own, &mut left, |signature| matches(&signature.d));
        let check = Parameters::new(&own).with_cache(&self.cache);
        let check = timeout_at(deadline, self.dns.verify_dkim(check));
        let Ok(mut outputs) = check.await else {
            return (Verdict::ProcessingFailed, Verdict::ProcessingFailed);
        };
        let dkim = if any(&outputs, is_pass) {
            Verdict::Pass
        } else if any(&outputs, |result| {
            matches!(result, DkimResult::TempError(_))
        }) {
            Verdict::ProcessingFailed
        } else if matching {
            Verdict::Fail
        } else if unreadable {
            Verdict::ProcessingFailed
        } else {
            Verdict::Gray
        };

        let Ok(mut output) = timeout_at(deadline, self.dmarc(&own, &outputs, spf)).await else {
            return (dkim, Verdict::ProcessingFailed);
        };
        // A policy can be met by a domain that isn't a match: a child's or a sibling's.
        let related = |signature: &Signature| {
            !matches(&signature.d) && last_labels(&signature.d, 2) == last_labels(&from, 2)
        };
        let unmet = output.record().is_some() && output.result() != DmarcResult::Pass;
        let mut kin = message.clone();
        if unmet {
            keep(&mut kin, &mut left, related);
            let check = async {
                let check = Parameters::new(&kin).with_cache(&self.cache);
                outputs.extend(self.dns.verify_dkim(check).await);
                self.dmarc(&own, &outputs, spf).await
            };
            output = match timeout_at(deadline, check).await {
                Ok(output) => output,
                Err(_) => return (dkim, Verdict::ProcessingFailed),
            };
        }
        let dmarc = match (output.result(), output.policy()) {
            (DmarcResult::Pass, _) => Verdict::Pass,
            (DmarcResult::TempError(_), _) => Verdict::ProcessingFailed,
            (DmarcResult::Fail(_), Policy::Quarantine | Policy::Reject) => Verdict::Fail,
            // No policy, or one that asks for nothing. Only here do unrelated domains' signatures matter.
            _ => {
                let other = |s: &Signature| !matches(&s.d) && !(unmet && related(s)) && is_sound(s);
                let verifies = async {
                    let check = self.any_verifies(&message, other, left);
                    timeout_at(deadline, check).await.unwrap_or(false)
                };
                let passed = any(&outputs, is_pass) || spf.result() == SpfResult::Pass;
                if passed || verifies.await {
                    Verdict::Gray
                } else {
                    Verdict::Fail
                }
            }
        };
        (dkim, dmarc)
    }
    async fn dmarc(
        &self,
        message: &AuthenticatedMessage<'_>,
        dkim: &[DkimOutput<'_>],
        spf: &SpfOutput,
    ) -> DmarcOutput {
        let check = DmarcParameters::new(message, dkim, spf.domain(), spf);
        let check = Parameters::new(check).with_cache(&self.cache);
        self.dns.verify_dmarc(check).await
    }

    /// Whether one of the first few wanted signatures verifies, tried one at a time up to the first that does.
    async fn any_verifies(
        &self,
        message: &AuthenticatedMessage<'_>,
        wanted: impl Fn(&Signature) -> bool,
        few: usize,
    ) -> bool {
        let signatures = message.dkim_signatures().iter().enumerate();
        let wanted = signatures.filter(|(_, signature)| wanted(&signature.header));
        for (index, _) in wanted.take(few) {
            let mut one = message.clone();
            let mut at = 0..;
            one.retain_dkim_signatures(|_| {
                let kept = at.next() == Some(index);
                kept.then_some(()).ok_or(DkimError::UnsupportedAlgorithm)
            });
            let check = Parameters::new(&one).with_cache(&self.cache);
            if any(&self.dns.verify_dkim(check).await, is_pass) {
                return true;
            }
        }
        false
    }
}

/// Keeps the sound ones of the wanted signatures, while there are some left to verify.
fn keep(
    message: &mut AuthenticatedMessage<'_>,
    left: &mut usize,
    wanted: impl Fn(&Signature) -> bool,
) {
    message.retain_dkim_signatures(|signature| {
        let kept = *left > 0 && wanted(signature) && is_sound(signature);
        *left -= usize::from(kept);
        kept.then_some(()).ok_or(DkimError::UnsupportedAlgorithm)
    });
}
fn is_pass(result: &DkimResult) -> bool {
    matches!(result, DkimResult::Pass)
}
fn any(outputs: &[DkimOutput<'_>], wanted: fn(&DkimResult) -> bool) -> bool {
    outputs.iter().any(|output| wanted(output.result()))
}
fn is_sound(signature: &Signature) -> bool {
    signature.h.len() <= COVERED
        && signature
            .h
            .iter()
            .any(|field| field.eq_ignore_ascii_case("from"))
        && match signature.a {
            // An RSA signature is as long as its key.
            Algorithm::RsaSha256 => signature.b.len() >= 1024 / 8,
            Algorithm::Ed25519Sha256 => true,
            Algorithm::RsaSha1 | Algorithm::MlDsa44 => false,
        }
}
fn is_named(field: &[u8], name: &str) -> bool {
    field.trim_ascii().eq_ignore_ascii_case(name.as_bytes())
}
/// The domain of the one From address.
fn from_domain(message: &AuthenticatedMessage<'_>) -> Option<String> {
    let [address] = message.from_addresses() else {
        return None;
    };
    let (local, domain) = address.split_once('@')?;
    let fields = message.headers().iter();
    let fields = fields.filter(|(field, _)| is_named(field, "From")).count();
    (fields == 1 && !local.is_empty() && is_domain(domain)).then(|| domain.to_owned())
}
/// A name of at least two labels that can be in the DNS, as it is written there (no U-labels: SMTPUTF8 isn't offered).
fn is_domain(name: &str) -> bool {
    let label = |label: &str| {
        (1..=63).contains(&label.len())
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    };
    name.len() <= 253 && name.contains('.') && name.split('.').all(label)
}
fn is_under(name: &str, parent: &str) -> bool {
    name.strip_suffix(parent)
        .is_some_and(|rest| rest.is_empty() || rest.ends_with('.'))
}
fn last_labels(domain: &str, count: usize) -> &str {
    let skip = domain.split('.').count().saturating_sub(count);
    domain.splitn(skip + 1, '.').last().unwrap_or(domain)
}

/// A message on its way through the hashes, with its share of the budget.
struct Reading {
    share: OwnedSemaphorePermit,
    stream: MessageStream,
    /// What is left of the gateway's own field.
    skip: usize,
    /// How much more the header may hold and where in its line it is; none once it has ended.
    header: Option<(usize, Line)>,
}
enum Line {
    Empty,
    /// Only a carriage return so far.
    Return,
    Text,
}
impl Reading {
    fn write(mut self, chunk: &[u8]) -> Result<Self, Unread> {
        let (skipped, sent) = chunk.split_at(self.skip.min(chunk.len()));
        self.skip -= skipped.len();
        for &byte in sent {
            let Some((left, line)) = self.header else {
                break;
            };
            self.header = match (byte, line) {
                (b'\n', Line::Empty | Line::Return) => None,
                _ if left == 0 => return Err(Unread),
                (b'\n', Line::Text) => Some((left - 1, Line::Empty)),
                (b'\r', Line::Empty) => Some((left - 1, Line::Return)),
                _ => Some((left - 1, Line::Text)),
            };
        }
        self.stream.write(sent);
        Ok(self)
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::mx::spool::Spool;
    use base64::{Engine, engine::general_purpose::STANDARD};
    use mail_auth::{
        DnsError, Error, Negative, RecordSet, ResolverCache, TxtRecord,
        crypto::Ed25519Key,
        dkim::{Canonicalization, DkimSigner, DomainKey},
        dmarc::DmarcRecord,
        dns::TxtRecordParser,
        headers::HeaderWriter,
        hickory_resolver::{
            config::{ConnectionConfig, NameServerConfig},
            proto::op::ResponseCode,
        },
        signer::Ready,
        spf::SpfRecord,
    };
    use std::{
        borrow::Borrow,
        collections::HashMap,
        hash::Hash,
        net::{Ipv4Addr, UdpSocket},
        thread,
    };
    use tokio::time::{sleep, timeout};

    const RECEIVED: &str = "Received: from a ([192.0.2.1])\r\n\tby mx1.example.net with ESMTP id mx-0;\r\n\tMon, 09 Nov 2026 08:04:05 +0000\r\n";
    const MESSAGE: &str = "From: Ann <ann@example.org>\r\nTo: bob@example.net\r\nSubject: hi\r\nDate: Mon, 09 Nov 2026 08:04:05 +0000\r\n\r\nhello\r\nthere\r\n";
    pub const SMALL: u32 = 1 << 20;

    /// A zone in memory. A name that isn't in it doesn't exist; one without a record is asked of the resolver.
    #[derive(Default)]
    pub struct Zone(HashMap<Box<str>, Option<TxtRecord>>);
    impl Zone {
        pub fn new(records: &[(&str, &str)]) -> Self {
            let mut zone = Self::default();
            for (name, text) in records {
                zone.set(name, text);
            }
            zone
        }
        fn set(&mut self, name: &str, text: &str) {
            let bytes = text.as_bytes();
            let record = match text {
                "silent" => None,
                "servfail" => Some(TxtRecord::Error(Error::Dns(DnsError::Resolver(
                    "SERVFAIL".into(),
                )))),
                _ if text.starts_with("v=spf1") => Some(SpfRecord::parse(bytes).into()),
                _ if text.starts_with("v=DMARC1") => Some(DmarcRecord::parse(bytes).into()),
                _ => Some(DomainKey::parse(bytes).into()),
            };
            self.0.insert(format!("{name}.").into(), record);
        }
    }
    const NXDOMAIN: Negative = Negative {
        code: ResponseCode::NXDomain,
    };
    impl ResolverCache<Box<str>, TxtRecord> for Zone {
        fn get<Q: Hash + Eq + ?Sized>(&self, name: &Q) -> Option<TxtRecord>
        where
            Box<str>: Borrow<Q>,
        {
            let missing = || Some(TxtRecord::Error(NXDOMAIN.into()));
            self.0.get(name).cloned().unwrap_or_else(missing)
        }
        fn remove<Q: Hash + Eq + ?Sized>(&self, _: &Q) -> Option<TxtRecord>
        where
            Box<str>: Borrow<Q>,
        {
            None
        }
        fn insert(&self, _: Box<str>, _: TxtRecord, _: std::time::Instant) {}
    }
    /// Nothing has an address, a mail server or a name.
    pub struct Nothing;
    impl<K, T> ResolverCache<K, Result<RecordSet<T>, Negative>> for Nothing {
        fn get<Q: Hash + Eq + ?Sized>(&self, _: &Q) -> Option<Result<RecordSet<T>, Negative>>
        where
            K: Borrow<Q>,
        {
            Some(Err(NXDOMAIN))
        }
        fn remove<Q: Hash + Eq + ?Sized>(&self, _: &Q) -> Option<Result<RecordSet<T>, Negative>>
        where
            K: Borrow<Q>,
        {
            None
        }
        fn insert(&self, _: K, _: Result<RecordSet<T>, Negative>, _: std::time::Instant) {}
    }
    impl DnsCache for Zone {
        type Txt = Self;
        type Mx = Nothing;
        type Ipv4 = Nothing;
        type Ipv6 = Nothing;
        type Ptr = Nothing;
        fn txt(&self) -> Option<&Self> {
            Some(self)
        }
        fn mx(&self) -> Option<&Nothing> {
            Some(&Nothing)
        }
        fn ipv4(&self) -> Option<&Nothing> {
            Some(&Nothing)
        }
        fn ipv6(&self) -> Option<&Nothing> {
            Some(&Nothing)
        }
        fn ptr(&self) -> Option<&Nothing> {
            Some(&Nothing)
        }
    }

    /// A resolver on this host that never answers, and what to ask it by.
    fn silent() -> (UdpSocket, ResolverConfig) {
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let mut connection = ConnectionConfig::udp();
        connection.port = socket.local_addr().unwrap().port();
        let mut server = NameServerConfig::udp(Ipv4Addr::LOCALHOST.into());
        server.connections = vec![connection];
        (
            socket,
            ResolverConfig::from_parts(None, vec![], vec![server]),
        )
    }
    pub fn auth(zone: Zone, budget: u32) -> (UdpSocket, Auth<Zone>) {
        let (socket, resolver) = silent();
        (socket, Auth::with_cache(resolver, budget, zone).unwrap())
    }
    async fn stored(message: &[u8]) -> Stored {
        let mut spool = Spool::new(RECEIVED.into()).await.unwrap();
        spool.write(message.to_vec()).await.unwrap();
        spool.finish().unwrap()
    }
    fn envelope<'a>(mail_from: &'a str, helo: &'a str) -> Envelope<'a> {
        Envelope {
            peer: "::ffff:192.0.2.1".parse().unwrap(),
            helo,
            mail_from,
            hostname: "mx1.example.net",
        }
    }
    fn names(verdicts: &Verdicts) -> [String; 3] {
        [verdicts.spf, verdicts.dkim, verdicts.dmarc].map(|verdict| {
            let name = serde_json::to_value(verdict).unwrap();
            name.as_str().unwrap().to_owned()
        })
    }
    /// SPF, DKIM and DMARC of a message from ann@example.org. The whole budget is free again afterwards.
    async fn check(records: &[(&str, &str)], message: &str) -> [String; 3] {
        check_from(records, message, "ann@example.org", "mail.example.org").await
    }
    async fn check_from(
        records: &[(&str, &str)],
        message: &str,
        mail_from: &str,
        helo: &str,
    ) -> [String; 3] {
        let (_socket, auth) = auth(Zone::new(records), SMALL);
        let stored = stored(message.as_bytes()).await;
        let verdicts = auth
            .verify(&stored, RECEIVED.len(), &envelope(mail_from, helo))
            .await;
        assert_eq!(auth.budget.available_permits(), SMALL as usize);
        names(&verdicts)
    }

    pub struct Key {
        private: Vec<u8>,
        pub record: String,
    }
    impl Key {
        pub fn new() -> Self {
            let private = Ed25519Key::generate_pkcs8().unwrap();
            let public = Ed25519Key::from_pkcs8_der(&private).unwrap().public_key();
            Self {
                record: format!("v=DKIM1; k=ed25519; p={}", STANDARD.encode(public)),
                private,
            }
        }
        pub fn sign(&self, domain: &str, fields: &[&str], message: &str) -> String {
            let signer = self.signer(domain, fields);
            signer.sign(message.as_bytes()).unwrap().to_header() + message
        }
        fn signer(&self, domain: &str, fields: &[&str]) -> DkimSigner<Ed25519Key, Ready> {
            DkimSigner::from_key(Ed25519Key::from_pkcs8_der(&self.private).unwrap())
                .domain(domain)
                .selector("s")
                .headers(fields.iter().copied())
                .body_canonicalization(Canonicalization::Simple)
        }
    }
    pub const KEY: &str = "s._domainkey.example.org";
    const SPF_OK: (&str, &str) = ("example.org", "v=spf1 ip4:192.0.2.1 -all");
    const REJECT: (&str, &str) = ("_dmarc.example.org", "v=DMARC1; p=reject");
    const SIGNED: &[&str] = &["From", "To", "Subject"];

    #[tokio::test]
    async fn spf_results_have_their_verdicts() {
        for (record, expected) in [
            ("v=spf1 ip4:192.0.2.1 -all", "PASS"),
            ("v=spf1 ip4:192.0.2.9 -all", "FAIL"),
            ("v=spf1 ~all", "GRAY"),
            ("v=spf1 ?all", "GRAY"),
            ("servfail", "PROCESSING_FAILED"),
            ("silent", "PROCESSING_FAILED"),
            ("v=spf1 bogus:x -all", "PROCESSING_FAILED"),
            ("v=spf1 include:nowhere.example -all", "PROCESSING_FAILED"),
        ] {
            let [spf, ..] = check(&[("example.org", record)], MESSAGE).await;
            assert_eq!(spf, expected, "{record}");
        }
        assert_eq!(check(&[], MESSAGE).await[0], "GRAY");
        // An IPv4 peer of an IPv6 socket is an IPv4 peer.
        let family = [
            ("example.org", "v=spf1 include:%{v}.example.org -all"),
            ("in-addr.example.org", "v=spf1 +all"),
        ];
        assert_eq!(check(&family, MESSAGE).await[0], "PASS");
    }
    #[tokio::test]
    async fn the_null_sender_is_checked_by_its_helo_name() {
        let helo = ("mail.example.org", "v=spf1 ip4:192.0.2.1 -all");
        let other = ("example.org", "v=spf1 -all");
        for (mail_from, name, expected) in [
            ("", "mail.example.org", "PASS"),
            ("ann@example.org", "mail.example.org", "FAIL"),
            ("", "example.org", "FAIL"),
            // The HELO name's own failure says nothing about another sender.
            ("ann@mail.example.org", "example.org", "PASS"),
            ("", "[192.0.2.1]", "GRAY"),
            ("", "localhost", "GRAY"),
            ("", "", "GRAY"),
        ] {
            let [spf, ..] = check_from(&[helo, other], MESSAGE, mail_from, name).await;
            assert_eq!(spf, expected, "{mail_from} {name}");
        }
        // And it is that name that DMARC aligns.
        let [.., dmarc] = check_from(&[helo, REJECT], MESSAGE, "", "mail.example.org").await;
        assert_eq!(dmarc, "PASS");
    }

    #[tokio::test]
    async fn an_aligned_signature_passes() {
        let key = Key::new();
        let message = key.sign("example.org", SIGNED, MESSAGE);
        let records = [(KEY, key.record.as_str())];
        assert_eq!(check(&records, &message).await, ["GRAY", "PASS", "GRAY"]);
        // A body that arrives in many pieces.
        let long = MESSAGE.to_owned() + &"0123456789abcdef\r\n".repeat(20_000);
        let message = key.sign("example.org", SIGNED, &long);
        assert_eq!(check(&records, &message).await[1], "PASS");
        // Among others, in front and behind.
        let message = key.sign(
            "other.example",
            SIGNED,
            &key.sign("example.org", SIGNED, MESSAGE),
        );
        let message = key.sign("third.example", SIGNED, &message);
        assert_eq!(check(&records, &message).await[1], "PASS");
    }
    #[tokio::test]
    async fn the_published_example_passes() {
        // RFC 8463, appendix A: one Ed25519 and one RSA signature.
        let message = "DKIM-Signature: v=1; a=ed25519-sha256; c=relaxed/relaxed;\n d=football.example.com; i=@football.example.com;\n q=dns/txt; s=brisbane; t=1528637909; h=from : to :\n subject : date : message-id : from : subject : date;\n bh=2jUSOH9NhtVGCQWNr9BrIAPreKQjO6Sn7XIkfJVOzv8=;\n b=/gCrinpcQOoIfuHNQIbq4pgh9kyIK3AQUdt9OdqQehSwhEIug4D11Bus\n Fa3bT3FY5OsU7ZbnKELq+eXdp1Q1Dw==\nDKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed;\n d=football.example.com; i=@football.example.com;\n q=dns/txt; s=test; t=1528637909; h=from : to : subject :\n date : message-id : from : subject : date;\n bh=2jUSOH9NhtVGCQWNr9BrIAPreKQjO6Sn7XIkfJVOzv8=;\n b=F45dVWDfMbQDGHJFlXUNB2HKfbCeLRyhDXgFpEL8GwpsRe0IeIixNTe3\n DhCVlUrSjV4BwcVcOF6+FF3Zo9Rpo1tFOeS9mPYQTnGdaSGsgeefOsk2Jz\n dA+L10TeYt9BgDfQNZtKdN1WO//KgIqXP7OdEFE4LjFYNcUxZQ4FADY+8=\nFrom: Joe SixPack <joe@football.example.com>\nTo: Suzie Q <suzie@shopping.example.net>\nSubject: Is dinner ready?\nDate: Fri, 11 Jul 2003 21:00:37 -0700 (PDT)\nMessage-ID: <20030712040037.46341.5F8J@football.example.com>\n\nHi.\n\nWe lost the game.  Are you hungry yet?\n\nJoe.\n"
            .replace('\n', "\r\n");
        let edwards = (
            "brisbane._domainkey.football.example.com",
            "v=DKIM1; k=ed25519; p=11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=",
        );
        let rsa = (
            "test._domainkey.football.example.com",
            "v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDkHlOQoBTzWRiGs5V6NpP3idY6Wk08a5qhdR6wy5bdOKb2jLQiY/J16JYi0Qvx/byYzCNb3W91y3FutACDfzwQ/BC/e/8uBsCR+yz1Lxj+PL6lHvqMKrM3rG4hstT5QjvHO9PzoxZyVYLzBfO2EeC3Ip3G+2kryOTIKT+l/K4w3QIDAQAB",
        );
        for record in [edwards, rsa] {
            assert_eq!(check(&[record], &message).await[1], "PASS");
        }
        assert_eq!(check(&[], &message).await[1], "FAIL");
    }
    #[tokio::test]
    async fn a_matching_signature_that_does_not_hold_fails() {
        let key = Key::new();
        let records = [(KEY, key.record.as_str())];
        let message = key.sign("example.org", SIGNED, MESSAGE);
        let more = message.clone() + "more\r\n";
        for changed in [
            message.replace("hello", "hullo"),
            message.replace("Subject: hi", "Subject: ho"),
            // Nor do an unreadable one and someone else's change that.
            format!("DKIM-Signature: nonsense\r\n{more}"),
            key.sign("other.example", SIGNED, &more),
            more,
        ] {
            assert_ne!(changed, message);
            assert_eq!(check(&records, &changed).await[1], "FAIL", "{changed}");
        }
        assert_eq!(check(&[], &message).await[1], "FAIL");
        assert_eq!(check(&records, MESSAGE).await[1], "GRAY");
    }
    #[tokio::test]
    async fn an_unsound_signature_counts_by_its_domain_only() {
        // Each of these verifies, but for what makes it unsound. The RSA ones are over the From field and the whole
        // body, by keys that are gone.
        let key = Key::new();
        let short = "v=DKIM1; p=MFwwDQYJKoZIhvcNAQEBBQADSwAwSAJBALMWehEVPoJjwY+9tSxe9n/JSOGvf14z1hT24OeTxKHFtXk8ctYClUt5BN0f0JZlZlFdViznG8E5WmuhVDZfWi8CAwEAAQ==";
        let sha1 = "v=DKIM1; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC7zE5z1rlOo4nvL5RTnVCtxpWsvbdPHdieiIrdpjc5TMgM8VYo07W8zu+FtlLBKLP6bO/Yt/sjnrjw6QT4gV0hfsHx6RcdZpReMQL7DtlF2hfPAVkDt3WrjfCVYgAKGcnqhjFtIwaLM0tcVMzbaopMCbTRqriu4wSR1yvXQW60ewIDAQAB";
        for (domain, by_short, by_sha1, verdict) in [
            (
                "example.org",
                "Cqb8P4Zgrgf2iJFcc+rnq+lJ8CjtiX1lPQLv6X1DxaMsgGJnHD1TR01TN5F+dL4wYKcnwSvJLoD+C44sz9RxdA==",
                "BTS2RK8lIhJUCzjTn2BbO7AT3LM0/2Fz2NhhbyPufZZiKyTRvYFr/sjKh1HQqRh8mvQ/4jiSG/99upMfo/w5gSj6/vuZZXP05MNJzJDJjQHGApsUBPvv8TAFF0au1qqsYzUhDGGBw/AaN88wkcFzsd3FhBjwWtzj8SQwzvl1UJU=",
                "FAIL",
            ),
            (
                "other.example",
                "Jqe9GbvIFTX+CbFWKUVcZEi66QN+rP19eEymvuVV3mklGIMZXhxe9fPWBqJ0bNOpdNHkV/oVEaKp8/T1sUwbug==",
                "GHmAHDJ2jdb5dxWXzqtWdArByAc2E1XyW5Balc3oeyxK4wlHTzZuZcFvCaZPyP5UItdj/CdDCPbpERQJwOivS9xyyBJ0K3H0PfkxkPmNAmVNdejhshvuU7z0nFdfAuCDqtWs7gta59C9hiGqM05MJkR/+k09HT1oPeEGGJm/dow=",
                "GRAY",
            ),
        ] {
            let part = key
                .signer(domain, SIGNED)
                .body_length(true)
                .sign(MESSAGE.as_bytes())
                .unwrap();
            let rsa = |algorithm, hash, signature| {
                format!(
                    "DKIM-Signature:v=1; a=rsa-{algorithm}; c=relaxed/simple; d={domain}; s=s; h=from; bh={hash}; b={signature}\r\n{MESSAGE}"
                )
            };
            let hash = "Z9oXjrOPV5quwLoI8qTv5jWvnouko3uYQi+PyGUoYOc=";
            for (message, record) in [
                (key.sign(domain, &["To", "Subject"], MESSAGE), &*key.record),
                (part.to_header() + MESSAGE, &*key.record),
                (rsa("sha256", hash, by_short), short),
                (rsa("sha1", "7EDactuaoA18UkUSp5z5HlHsX4c=", by_sha1), sha1),
            ] {
                let name = format!("s._domainkey.{domain}");
                let verdicts = check(&[(&name, record)], &message).await;
                // Without a policy DMARC asks whether anything passed, and nothing did.
                assert_eq!(verdicts, ["GRAY", verdict, "FAIL"], "{message}");
            }
        }
    }
    #[tokio::test]
    async fn a_signature_of_another_domain_is_gray() {
        let key = Key::new();
        let valid = key.sign("other.example", SIGNED, MESSAGE);
        let invalid = valid.replace("hello", "hullo");
        let public = ("s._domainkey.other.example", key.record.as_str());
        let servfail = ("s._domainkey.other.example", "servfail");
        let silent = ("s._domainkey.other.example", "silent");
        let none = ("_dmarc.example.org", "v=DMARC1; p=none");
        for (records, message, dmarc) in [
            (vec![public], &valid, "GRAY"),
            (vec![public, none], &valid, "GRAY"),
            (vec![public, REJECT], &valid, "FAIL"),
            (vec![public], &invalid, "FAIL"),
            (vec![public, none], &invalid, "FAIL"),
            (vec![servfail], &valid, "FAIL"),
            (vec![silent, none], &valid, "FAIL"),
        ] {
            let expected = ["GRAY", "GRAY", dmarc];
            assert_eq!(check(&records, message).await, expected, "{records:?}");
        }
        // Where the answer doesn't depend on it, its key isn't asked for.
        let started = Instant::now();
        let verdicts = check(&[silent, REJECT], &valid).await;
        assert_eq!(verdicts, ["GRAY", "GRAY", "FAIL"]);
        assert!(started.elapsed() < TRY);
        // The first that verifies is enough, but only so many are tried.
        let others = |count| {
            let bad = "DKIM-Signature: v=1; a=ed25519-sha256; d=no.example; s=s; h=from; bh=AA==; b=AA==\r\n";
            bad.repeat(count) + &valid
        };
        assert_eq!(check(&[public], &others(SIGNATURES - 1)).await[2], "GRAY");
        assert_eq!(check(&[public], &others(SIGNATURES)).await[2], "FAIL");
        let after = valid.replace(MESSAGE, &key.sign("slow.example", SIGNED, MESSAGE));
        let records = [public, ("s._domainkey.slow.example", "silent")];
        let started = Instant::now();
        assert_eq!(check(&records, &after).await, ["GRAY"; 3]);
        assert!(started.elapsed() < TRY);
    }
    #[tokio::test]
    async fn a_signature_that_cannot_be_parsed_is_not_a_verdict() {
        let key = Key::new();
        let unreadable = |message: &str| format!("DKIM-Signature: nonsense\r\n{message}");
        let records = [(KEY, key.record.as_str())];
        let expected = ["GRAY", "PROCESSING_FAILED", "FAIL"];
        assert_eq!(check(&records, &unreadable(MESSAGE)).await, expected);
        let other = key.sign("other.example", SIGNED, MESSAGE);
        assert_eq!(check(&records, &unreadable(&other)).await, expected);
        let passing = key.sign("example.org", SIGNED, MESSAGE);
        assert_eq!(check(&records, &unreadable(&passing)).await[1], "PASS");
    }
    #[tokio::test]
    async fn a_key_that_could_not_be_asked_for_is_not_a_verdict() {
        let key = Key::new();
        let message = key.sign("example.org", SIGNED, MESSAGE);
        for answer in ["silent", "servfail"] {
            assert_eq!(
                check(&[(KEY, answer), REJECT], &message).await[1..],
                ["PROCESSING_FAILED"; 2]
            );
        }
        // It doesn't matter when another signature passes, or when its domain doesn't match.
        let twice = key
            .sign("example.org", SIGNED, &message)
            .replacen("s=s;", "s=t;", 1);
        let records = [
            (KEY, key.record.as_str()),
            ("t._domainkey.example.org", "servfail"),
        ];
        assert_eq!(check(&records, &twice).await[1], "PASS");
        let other = key.sign("other.example", SIGNED, MESSAGE);
        let records = [("s._domainkey.other.example", "servfail"), REJECT];
        assert_eq!(check(&records, &other).await[1..], ["GRAY", "FAIL"]);
    }
    #[tokio::test]
    async fn the_gateways_own_received_line_is_not_part_of_the_message() {
        // One of the sender's own hops is signed; ours would be taken for it.
        let key = Key::new();
        let hop = format!("Received: from x by y; Mon, 09 Nov 2026 08:04:05 +0000\r\n{MESSAGE}");
        let fields = ["From", "Received", "Received"];
        let message = key.sign("example.org", &fields, &hop);
        let records = [(KEY, key.record.as_str())];
        assert_eq!(check(&records, &message).await[1], "PASS");
        let (_socket, auth) = auth(Zone::new(&records), SMALL);
        let stored = stored(message.as_bytes()).await;
        let envelope = envelope("", "mail.example.org");
        let verdicts = auth.verify(&stored, 0, &envelope).await;
        assert_eq!(names(&verdicts)[1], "FAIL");
    }

    #[tokio::test]
    async fn dmarc_needs_one_aligned_pass() {
        let key = Key::new();
        let signed = key.sign("example.org", SIGNED, MESSAGE);
        let other = key.sign("other.example", SIGNED, MESSAGE);
        let public = (KEY, key.record.as_str());
        let others = ("s._domainkey.other.example", key.record.as_str());
        for (records, message, expected) in [
            // SPF alone, DKIM alone, neither.
            (vec![SPF_OK, REJECT], MESSAGE, ["PASS", "GRAY", "PASS"]),
            (vec![public, REJECT], &signed, ["GRAY", "PASS", "PASS"]),
            (vec![REJECT], MESSAGE, ["GRAY", "GRAY", "FAIL"]),
            (vec![others, REJECT], &other, ["GRAY", "GRAY", "FAIL"]),
            (
                vec![("_dmarc.example.org", "v=DMARC1; p=none")],
                MESSAGE,
                ["GRAY", "GRAY", "FAIL"],
            ),
            (
                vec![("_dmarc.example.org", "v=DMARC1; p=quarantine")],
                MESSAGE,
                ["GRAY", "GRAY", "FAIL"],
            ),
            (
                vec![SPF_OK, ("_dmarc.example.org", "v=DMARC1; p=none")],
                MESSAGE,
                ["PASS", "GRAY", "PASS"],
            ),
            // No policy, one that can't be read, one that couldn't be asked for.
            (vec![SPF_OK], MESSAGE, ["PASS", "GRAY", "GRAY"]),
            (vec![public], &signed, ["GRAY", "PASS", "GRAY"]),
            (vec![SPF_OK, public], &signed, ["PASS", "PASS", "GRAY"]),
            (vec![], MESSAGE, ["GRAY", "GRAY", "FAIL"]),
            (
                vec![("_dmarc.example.org", "v=DMARC1; p=bogus")],
                MESSAGE,
                ["GRAY", "GRAY", "FAIL"],
            ),
            (
                vec![SPF_OK, public, ("_dmarc.example.org", "servfail")],
                &signed,
                ["PASS", "PASS", "PROCESSING_FAILED"],
            ),
            // An SPF answer that is missing could have been the aligned pass.
            (
                vec![("example.org", "servfail"), REJECT],
                MESSAGE,
                ["PROCESSING_FAILED", "GRAY", "PROCESSING_FAILED"],
            ),
        ] {
            assert_eq!(check(&records, message).await, expected, "{records:?}");
        }
        // Someone else's SPF.
        let spf = ("other.example", "v=spf1 ip4:192.0.2.1 -all");
        for (policy, dmarc) in [
            ("v=DMARC1; p=reject", "FAIL"),
            ("v=DMARC1; p=quarantine", "FAIL"),
            ("v=DMARC1; p=quarantine; t=y", "GRAY"),
            ("v=DMARC1; p=none", "GRAY"),
        ] {
            let records = [spf, ("_dmarc.example.org", policy)];
            let verdicts = check_from(&records, MESSAGE, "x@other.example", "x").await;
            assert_eq!(verdicts, ["PASS", "GRAY", dmarc], "{policy}");
        }
    }
    #[tokio::test]
    async fn a_parent_matches_and_dmarc_aligns_by_itself() {
        let key = Key::new();
        let from = |domain: &str| MESSAGE.replace("ann@example.org", &format!("ann@{domain}"));
        let dkim = |domain: &str| (format!("s._domainkey.{domain}"), key.record.clone());
        let none = ("_dmarc.example.org", "v=DMARC1; p=none");
        let strict = ("_dmarc.example.org", "v=DMARC1; p=reject; adkim=s");
        let registry = ("_dmarc.example.org", "v=DMARC1; p=reject; psd=y");
        let own = ("_dmarc.one.example.org", "v=DMARC1; p=reject; psd=n");
        for (author, signer, policies, expected) in [
            // The domain itself, its parents, its children and siblings; without a policy and with the parent's.
            ("example.org", "example.org", vec![], ["PASS", "GRAY"]),
            ("example.org", "example.org", vec![REJECT], ["PASS", "PASS"]),
            ("news.example.org", "example.org", vec![], ["PASS", "GRAY"]),
            (
                "news.example.org",
                "example.org",
                vec![REJECT],
                ["PASS", "PASS"],
            ),
            (
                "a.b.c.d.e.f.example.org",
                "example.org",
                vec![REJECT],
                ["PASS", "PASS"],
            ),
            ("example.org", "org", vec![], ["PASS", "GRAY"]),
            ("example.org", "mail.example.org", vec![], ["GRAY", "GRAY"]),
            (
                "example.org",
                "mail.example.org",
                vec![REJECT],
                ["GRAY", "PASS"],
            ),
            (
                "example.org",
                "mail.example.org",
                vec![none],
                ["GRAY", "PASS"],
            ),
            (
                "one.example.org",
                "two.example.org",
                vec![],
                ["GRAY", "GRAY"],
            ),
            (
                "one.example.org",
                "two.example.org",
                vec![REJECT],
                ["GRAY", "PASS"],
            ),
            // Names that only end alike, and others.
            ("example.org", "ample.org", vec![], ["GRAY", "GRAY"]),
            ("example.org", "ample.org", vec![REJECT], ["GRAY", "FAIL"]),
            ("example.org", "notexample.org", vec![], ["GRAY", "GRAY"]),
            (
                "example.org",
                "notexample.org",
                vec![REJECT],
                ["GRAY", "FAIL"],
            ),
            (
                "example.org",
                "other.example",
                vec![REJECT],
                ["GRAY", "FAIL"],
            ),
            // A registry's policy doesn't make its customers one organisation.
            (
                "one.example.org",
                "two.example.org",
                vec![registry],
                ["GRAY", "FAIL"],
            ),
            (
                "one.example.org",
                "example.org",
                vec![REJECT, own],
                ["PASS", "FAIL"],
            ),
            (
                "one.example.org",
                "x.one.example.org",
                vec![REJECT, own],
                ["GRAY", "PASS"],
            ),
            // Strict DMARC wants the very same domain; a match doesn't.
            (
                "news.example.org",
                "example.org",
                vec![strict],
                ["PASS", "FAIL"],
            ),
            (
                "example.org",
                "mail.example.org",
                vec![strict],
                ["GRAY", "FAIL"],
            ),
            // Which organisation it is couldn't be asked.
            (
                "example.org",
                "mail.example.org",
                vec![REJECT, ("_dmarc.mail.example.org", "servfail")],
                ["GRAY", "PROCESSING_FAILED"],
            ),
            (
                "one.example.org",
                "two.example.org",
                vec![REJECT, ("_dmarc.two.example.org", "servfail")],
                ["GRAY", "PROCESSING_FAILED"],
            ),
            (
                "one.example.org",
                "other.example",
                vec![("_dmarc.one.example.org", "servfail")],
                ["GRAY", "PROCESSING_FAILED"],
            ),
        ] {
            let message = key.sign(signer, SIGNED, &from(author));
            let (name, record) = dkim(signer);
            let mut records = policies.clone();
            records.push((&name, &record));
            let verdicts = check(&records, &message).await;
            assert_eq!(verdicts[1..], expected, "{author} {signer} {policies:?}");
        }
        // A child's signature that doesn't hold, or whose key couldn't be asked for.
        let child = key.sign("mail.example.org", SIGNED, MESSAGE);
        let changed = child.replace("hello", "hullo");
        let unsound = key.sign("mail.example.org", &["To"], MESSAGE);
        let public = ("s._domainkey.mail.example.org", key.record.as_str());
        let silent = ("s._domainkey.mail.example.org", "silent");
        for (records, message, dmarc) in [
            (vec![public], &changed, "FAIL"),
            (vec![public, REJECT], &changed, "FAIL"),
            (vec![public, REJECT], &unsound, "FAIL"),
            (vec![silent], &child, "FAIL"),
            (vec![silent, REJECT], &child, "PROCESSING_FAILED"),
            (vec![silent, strict], &child, "FAIL"),
        ] {
            let expected = ["GRAY", "GRAY", dmarc];
            assert_eq!(check(&records, message).await, expected, "{records:?}");
        }
        // It isn't asked for when the domain itself has signed, and then it can't hold up the verdict.
        let both = key.sign("example.org", SIGNED, &child);
        let started = Instant::now();
        let records = [silent, REJECT, (KEY, key.record.as_str())];
        assert_eq!(check(&records, &both).await, ["GRAY", "PASS", "PASS"]);
        assert!(started.elapsed() < TRY);
        // A match that fails stays a failure next to a child that passes.
        let both = both.replace("d=example.org; s=s;", "d=example.org; s=no;");
        assert_eq!(
            check(&[public, REJECT], &both).await,
            ["GRAY", "FAIL", "PASS"]
        );
        // SPF of the parent, for a subdomain.
        let message = from("news.example.org");
        assert_eq!(
            check(&[SPF_OK, REJECT], &message).await,
            ["PASS", "GRAY", "PASS"]
        );
    }
    #[tokio::test]
    async fn a_message_without_one_from_address_fails() {
        let key = Key::new();
        let records = [SPF_OK, REJECT, (KEY, key.record.as_str())];
        let field = "From: Ann <ann@example.org>\r\n";
        for from in [
            "",
            "From: Ann <ann@example.org>\r\nFrom: Ann <ann@example.org>\r\n",
            "From: Ann <ann@example.org>\r\nFROM : Eve <eve@example.net>\r\n",
            "From: ann@example.org, eve@example.net\r\n",
            "From: ann@example.org, eve@example.org\r\n",
            "From: Ann <ann@example.org>\r\nFrom: Eve\r\n",
            "From: Ann\r\n",
            "From: <>\r\n",
            "From: ann@localhost\r\n",
            "From: ann@eve.example@example.org\r\n",
            "From: ann@ex\u{e4}mple.org\r\n",
        ] {
            let message = MESSAGE.replace(field, from);
            let verdicts = check(&records, &message).await;
            assert_eq!(verdicts, ["PASS", "FAIL", "FAIL"], "{from}");
            if from.contains("example.org") {
                let signed = key.sign("example.org", SIGNED, &message);
                assert_eq!(check(&records, &signed).await[1..], ["FAIL"; 2], "{from}");
            }
        }
        for nothing in ["", "\r\n", "\r\nbody only\r\n", "\u{0}"] {
            assert_eq!(check(&records, nothing).await[1..], ["FAIL"; 2]);
        }
        let group = MESSAGE.replace(field, "from: Us: Ann <Ann@Example.Org>;\r\n");
        assert_eq!(check(&records, &group).await[2], "PASS");
    }
    #[tokio::test]
    async fn line_endings_are_taken_as_they_are() {
        let key = Key::new();
        let records = [SPF_OK, REJECT, (KEY, key.record.as_str())];
        let bare = MESSAGE.replace("\r\n", "\n");
        assert_eq!(check(&records, &bare).await, ["PASS", "GRAY", "PASS"]);
    }
    #[tokio::test]
    async fn a_header_that_does_not_end_is_not_evaluated() {
        let records = [SPF_OK, REJECT];
        let header = MESSAGE.split_once("\r\n\r\n").unwrap().0;
        let fill = |size: usize, end: &str| format!("{header}\r\nX: {}{end}", "x".repeat(size));
        let fits = HEADER - 1_024;
        for end in ["\r\n\r\n", "\n\n", "\n\r\n"] {
            let body = "x".repeat(HEADER);
            let message = fill(fits, end) + &body;
            assert_eq!(check(&records, &message).await[2], "PASS", "{end:?}");
        }
        for end in ["\r\n\r\n", "", "\n\r\r\n"] {
            let message = fill(HEADER, end);
            let expected = ["PASS", "PROCESSING_FAILED", "PROCESSING_FAILED"];
            assert_eq!(check(&records, &message).await, expected, "{end:?}");
        }
    }
    #[tokio::test]
    async fn many_signatures_are_not_all_tried() {
        let key = Key::new();
        let mut message = MESSAGE.to_owned();
        for _ in 0..SIGNATURES {
            message = format!(
                "DKIM-Signature: v=1; a=ed25519-sha256; d=example.org; s=no; h=from; bh=AA==; b=AA==\r\n{message}"
            );
        }
        let records = [(KEY, key.record.as_str())];
        let last = key
            .sign("example.org", SIGNED, MESSAGE)
            .replace(MESSAGE, "");
        let (head, _) = message.split_at(message.len() - MESSAGE.len());
        let past = format!("{head}{last}{MESSAGE}");
        assert_eq!(check(&records, &past).await[1], "FAIL");
        let first = format!("{last}{message}");
        assert_eq!(check(&records, &first).await[1], "PASS");
    }

    #[tokio::test]
    async fn the_resolvers_own_answers_have_their_verdicts() {
        for (code, expected) in [
            (0, "GRAY"),
            (2, "PROCESSING_FAILED"),
            (3, "GRAY"),
            (5, "PROCESSING_FAILED"),
        ] {
            let (socket, resolver) = silent();
            thread::spawn(move || {
                let mut query = [0; 512];
                while let Ok((_, peer)) = socket.recv_from(&mut query) {
                    let name = query[12..].iter().position(|&byte| byte == 0).unwrap();
                    // The question back, with the code and no records.
                    query[2] |= 0x80;
                    query[3] = 0x80 | code;
                    query[6..12].fill(0);
                    let answer = &query[..12 + name + 5];
                    socket.send_to(answer, peer).unwrap();
                }
            });
            let auth = Auth::new(resolver, SMALL).unwrap();
            let stored = stored(Key::new().sign("example.org", SIGNED, MESSAGE).as_bytes()).await;
            let envelope = envelope("ann@example.org", "mail.example.org");
            let verdicts = auth.verify(&stored, RECEIVED.len(), &envelope).await;
            // A key that doesn't exist is a signature that doesn't verify.
            let rest = if expected == "GRAY" { "FAIL" } else { expected };
            assert_eq!(names(&verdicts), [expected, rest, rest], "{code}");
        }
    }
    #[tokio::test]
    async fn a_resolver_that_never_answers_is_given_up_on() {
        let (_socket, resolver) = silent();
        let auth = Auth::new(resolver, SMALL).unwrap();
        let stored = stored(Key::new().sign("example.org", SIGNED, MESSAGE).as_bytes()).await;
        let started = Instant::now();
        let spf = auth
            .spf(&envelope("ann@example.org", "x"), started + TOTAL)
            .await;
        assert_eq!(spf.result(), SpfResult::TempError);
        let one = started.elapsed();
        assert!(one >= TRY && one < Duration::from_secs(4), "{one:?}");
        let started = Instant::now();
        let verdicts = auth
            .verify(&stored, RECEIVED.len(), &envelope("ann@example.org", "x"))
            .await;
        assert_eq!(names(&verdicts), ["PROCESSING_FAILED"; 3]);
        assert!(started.elapsed() < TOTAL + Duration::from_secs(1));
    }

    #[tokio::test]
    async fn a_second_large_message_waits_for_the_first() {
        let key = Key::new();
        let body = "x".repeat(SMALL as usize) + "\r\n";
        let message = key.sign("example.org", SIGNED, &(MESSAGE.to_owned() + &body));
        let mut zone = Zone::new(&[(KEY, &key.record)]);
        zone.set("slow.example.org", "silent");
        zone.set("t._domainkey.example.org", "silent");
        let (_socket, auth) = auth(zone, SMALL);
        let auth = Arc::new(auth);
        // Held in its key lookup. It is also larger than the budget, which it then takes whole.
        let held = stored(message.replace("s=s;", "s=t;").as_bytes()).await;
        assert!(held.size > u64::from(SMALL));
        let (first, stored) = (auth.clone(), Arc::new(stored(message.as_bytes()).await));
        let first = tokio::spawn(async move {
            let envelope = envelope("", "x");
            first.verify(&held, RECEIVED.len(), &envelope).await
        });
        while auth.budget.available_permits() > 0 {
            sleep(Duration::from_millis(1)).await;
        }
        let envelope = envelope("", "x");
        let wait = Duration::from_millis(200);
        let second = auth.verify(&stored, RECEIVED.len(), &envelope);
        assert!(timeout(wait, second).await.is_err());
        assert_eq!(auth.budget.available_permits(), 0);
        // Cancelled, the first lets the next one in.
        first.abort();
        assert!(first.await.unwrap_err().is_cancelled());
        let verdicts = auth.verify(&stored, RECEIVED.len(), &envelope).await;
        assert_eq!(names(&verdicts)[1], "PASS");
        // And one cancelled while it is still reading.
        for wait in [0, 1, 2, 5] {
            let third = auth.verify(&stored, RECEIVED.len(), &envelope);
            timeout(Duration::from_millis(wait), third).await.ok();
        }
        let all = auth.budget.acquire_many(SMALL);
        assert!(timeout(Duration::from_secs(5), all).await.is_ok());
    }
    #[tokio::test]
    async fn a_message_that_cannot_be_read_gives_its_share_back() {
        let (_socket, auth) = auth(Zone::new(&[SPF_OK, REJECT]), SMALL);
        let mut stored = stored(MESSAGE.as_bytes()).await;
        // More than the file holds.
        stored.size += 1;
        let envelope = envelope("ann@example.org", "x");
        let verdicts = auth.verify(&stored, RECEIVED.len(), &envelope).await;
        let expected = ["PASS", "PROCESSING_FAILED", "PROCESSING_FAILED"];
        assert_eq!(names(&verdicts), expected);
        assert_eq!(auth.budget.available_permits(), SMALL as usize);
    }
    #[tokio::test(start_paused = true)]
    async fn the_wait_for_the_budget_ends_with_the_verification() {
        let (_socket, auth) = auth(Zone::new(&[SPF_OK, REJECT]), SMALL);
        let stored = stored(MESSAGE.as_bytes()).await;
        let all = auth.budget.acquire_many(SMALL).await.unwrap();
        let started = Instant::now();
        let envelope = envelope("ann@example.org", "x");
        let verdicts = auth.verify(&stored, RECEIVED.len(), &envelope).await;
        let expected = ["PASS", "PROCESSING_FAILED", "PROCESSING_FAILED"];
        assert_eq!(names(&verdicts), expected);
        assert!(started.elapsed() >= TOTAL && started.elapsed() < TOTAL * 2);
        drop(all);
        assert_eq!(auth.budget.available_permits(), SMALL as usize);
    }
}
