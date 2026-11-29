//! What decides whether a message may be recorded: sender authentication and scanning, both at once.
use super::{
    api::{Verdict, Verdicts},
    auth::{self, Auth, Envelope},
    config::Config,
    ready::Ready,
    scan::{Meta, Scan, Scanner, Unavailable, Virus},
    spool::Stored,
};
use anyhow::Result;
use std::{net::IpAddr, sync::Arc, time::Duration};
use tokio::time::timeout;

/// All checks of one message together.
const BUDGET: Duration = Duration::from_secs(15);

#[derive(Debug)]
pub enum Checked {
    Verdicts(Verdicts),
    /// An official signature matched: the one refusal for good that is based on content.
    Virus,
    /// The scanners aren't working, which is not the same as slow: the sender keeps the message.
    Unavailable,
}

/// A whole message and how it came.
pub struct Mail<'a> {
    pub id: &'a str,
    pub stored: &'a Stored,
    /// The length of the gateway's own `Received:` field, which the object starts with.
    pub received: usize,
    /// How many From fields its header has.
    pub froms: usize,
    pub peer: IpAddr,
    pub helo: &'a str,
    /// Empty for the null sender.
    pub mail_from: &'a str,
    pub recipients: &'a [String],
    /// The receiving host.
    pub hostname: &'a str,
}
impl Mail<'_> {
    fn envelope(&self) -> Envelope<'_> {
        Envelope {
            peer: self.peer,
            helo: self.helo,
            mail_from: self.mail_from,
            hostname: self.hostname,
        }
    }
    fn meta(&self) -> Meta<'_> {
        Meta {
            peer: self.peer,
            helo: self.helo,
            mail_from: self.mail_from,
            recipients: self.recipients,
            id: self.id,
        }
    }
}

pub enum Checks {
    Real(Auth, Scanner),
    #[cfg(test)]
    Faked(tests::Faked),
    #[cfg(test)]
    Scripted(tests::Scripted),
}
impl Checks {
    pub fn new(config: &Config, ready: Arc<Ready>) -> Result<Self> {
        Ok(Self::Real(
            Auth::system(config.auth_bytes)?,
            Scanner::new(&config.clamd_addr, &config.rspamd_url, ready)?,
        ))
    }
    pub async fn run(&self, mail: &Mail<'_>) -> Checked {
        match self {
            Self::Real(auth, scanner) => {
                let envelope = mail.envelope();
                let meta = mail.meta();
                let auth = auth.verify(mail.stored, mail.received, &envelope);
                both(mail, auth, scanner.scan(mail.stored, &meta)).await
            }
            #[cfg(test)]
            Self::Faked(faked) => both(mail, faked.verify(mail), faked.scan(mail)).await,
            #[cfg(test)]
            Self::Scripted(scripted) => both(mail, scripted.verify(), scripted.scan(mail)).await,
        }
    }
    /// Whether the scanners answer again.
    pub async fn probe(&self) -> bool {
        match self {
            Self::Real(_, scanner) => scanner.probe().await,
            #[cfg(test)]
            Self::Faked(faked) => faked.scanner.probe().await,
            #[cfg(test)]
            Self::Scripted(scripted) => scripted.probe(),
        }
    }
}

/// Runs both halves of the checks. One that takes too long is cut off and reported as not processed, which is recorded
/// (and, for the scan, quarantined). A scan that decides the message ends both.
async fn both(
    mail: &Mail<'_>,
    auth: impl Future<Output = auth::Verdicts>,
    scan: impl Future<Output = Result<Scan, Unavailable>>,
) -> Checked {
    let auth = async { Ok(timeout(BUDGET, auth).await) };
    let scan = async {
        match timeout(BUDGET, scan).await {
            Ok(Ok(scan)) => match scan.virus {
                Virus::Found { official: true } => Err(Checked::Virus),
                Virus::Found { official: false } => Ok((scan.spam, Verdict::Fail)),
                Virus::Unfinished => Ok((scan.spam, Verdict::ProcessingFailed)),
                Virus::Clean => Ok((scan.spam, Verdict::Pass)),
            },
            Ok(Err(Unavailable)) => Err(Checked::Unavailable),
            Err(_) => Ok((Verdict::ProcessingFailed, Verdict::ProcessingFailed)),
        }
    };
    let (auth, (spam, virus)) = match tokio::try_join!(auth, scan) {
        Ok(checked) => checked,
        Err(decided) => return decided,
    };
    let mut auth = auth.unwrap_or(auth::Verdicts {
        spf: Verdict::ProcessingFailed,
        dkim: Verdict::ProcessingFailed,
        dmarc: Verdict::ProcessingFailed,
    });
    // The verifier's header parser can end the header earlier than the one that counted these.
    if mail.froms != 1 {
        (auth.dkim, auth.dmarc) = (Verdict::Fail, Verdict::Fail);
    }
    Checked::Verdicts(Verdicts {
        spf: auth.spf,
        dkim: auth.dkim,
        dmarc: auth.dmarc,
        spam,
        virus,
    })
}

#[cfg(test)]
pub mod tests {
    use super::super::{
        auth::tests::{KEY, Key, SMALL, Zone, auth},
        fake::fast,
        ready::Dependency,
        scan::{
            self,
            tests::{Act, Fakes, action, clamd_says, rspamd_says},
        },
        session::tests::{BODY, LATER, Lab, REFUSED, Settings, TO, accepted, pass},
        spool::Spool,
    };
    use super::*;
    use std::{collections::VecDeque, net::UdpSocket, sync::Mutex};
    use tokio::time::{Instant, sleep};

    /// What one run finds.
    #[derive(Clone, Copy, Default)]
    pub enum Scan {
        #[default]
        Pass,
        /// These for spam and for virus.
        Found(Verdict, Verdict),
        Virus,
        Unavailable,
        /// Passes after this long.
        Delay(Duration),
    }
    /// What the next runs find, and then every later one. Nothing is authenticated.
    #[derive(Clone)]
    pub struct Scripted {
        runs: Arc<Mutex<Runs>>,
        ready: Arc<Ready>,
    }
    #[derive(Default)]
    struct Runs {
        next: VecDeque<Scan>,
        then: Scan,
        last: Option<(IpAddr, String, String)>,
    }
    impl Scripted {
        pub fn new(ready: Arc<Ready>) -> Self {
            Self {
                runs: Arc::default(),
                ready,
            }
        }
        pub fn script(&self, scans: impl IntoIterator<Item = Scan>) {
            self.runs.lock().unwrap().next.extend(scans);
        }
        pub fn always(&self, scan: Scan) {
            self.runs.lock().unwrap().then = scan;
        }
        /// What the last run was given besides the message.
        pub fn last(&self) -> Option<(IpAddr, String, String)> {
            self.runs.lock().unwrap().last.clone()
        }
        pub async fn verify(&self) -> auth::Verdicts {
            auth::Verdicts {
                spf: Verdict::ProcessingFailed,
                dkim: Verdict::ProcessingFailed,
                dmarc: Verdict::ProcessingFailed,
            }
        }
        /// Reports as the real scanner does: not a scan that is given up on.
        pub async fn scan(&self, mail: &Mail<'_>) -> Result<scan::Scan, Unavailable> {
            // The message has at least its Received line.
            assert!(mail.stored.size > 0);
            let scan = {
                let mut runs = self.runs.lock().unwrap();
                let (helo, from) = (mail.helo.to_owned(), mail.mail_from.to_owned());
                runs.last = Some((mail.peer, helo, from));
                let then = runs.then;
                runs.next.pop_front().unwrap_or(then)
            };
            if let Scan::Delay(time) = scan {
                sleep(time).await;
            }
            let works = !matches!(scan, Scan::Unavailable);
            self.ready.report(Dependency::Scanner, works);
            let (spam, virus) = match scan {
                Scan::Unavailable => return Err(Unavailable),
                Scan::Pass | Scan::Delay(_) => (Verdict::Pass, Virus::Clean),
                Scan::Virus => (Verdict::Pass, Virus::Found { official: true }),
                Scan::Found(spam, virus) => {
                    let virus = match virus {
                        Verdict::Pass => Virus::Clean,
                        Verdict::ProcessingFailed => Virus::Unfinished,
                        Verdict::Fail | Verdict::Gray => Virus::Found { official: false },
                    };
                    (spam, virus)
                }
            };
            Ok(scan::Scan { spam, virus })
        }
        pub fn probe(&self) -> bool {
            !matches!(self.runs.lock().unwrap().then, Scan::Unavailable)
        }
    }

    /// The real checks, but that DNS is in memory and the authentication may start late.
    pub struct Faked {
        auth: Auth<Zone>,
        late: Duration,
        pub scanner: Scanner,
    }
    impl Faked {
        pub async fn verify(&self, mail: &Mail<'_>) -> auth::Verdicts {
            sleep(self.late).await;
            let envelope = mail.envelope();
            self.auth
                .verify(mail.stored, mail.received, &envelope)
                .await
        }
        pub async fn scan(&self, mail: &Mail<'_>) -> Result<scan::Scan, Unavailable> {
            self.scanner.scan(mail.stored, &mail.meta()).await
        }
    }

    /// A whole server with these checks, on fake scanners.
    struct Checking {
        lab: Lab,
        scanners: Fakes,
        _dns: UdpSocket,
    }
    impl Checking {
        async fn start(records: &[(&str, &str)]) -> Self {
            Self::late(records, Duration::ZERO).await
        }
        async fn late(records: &[(&str, &str)], late: Duration) -> Self {
            let (ready, scanners) = (Arc::default(), Fakes::start().await);
            let (_dns, auth) = auth(Zone::new(records), SMALL);
            let checks = Checks::Faked(Faked {
                auth,
                late,
                scanner: scanners.scanner_on(&ready),
            });
            Self {
                lab: Lab::checked(Settings::default(), ready, checks).await,
                scanners,
                _dns,
            }
        }
        /// SPF, DKIM, DMARC, spam and virus of a message that is answered `250`, as they were committed.
        async fn verdicts(&self, message: &[u8]) -> [String; 5] {
            let reply = self.lab.deliver(message).await;
            let commit = self.lab.arrived(&reply, message);
            ["spf", "dkim", "dmarc", "spam", "virus"]
                .map(|name| commit["verdicts"][name].as_str().unwrap().to_owned())
        }
        fn nothing_kept(&self) {
            let (puts, commits) = (self.lab.store.put.calls(), self.lab.api.commit.calls());
            assert_eq!((puts, commits), (0, 0));
        }
    }
    const SPF: (&str, &str) = ("example.org", "v=spf1 ip4:127.0.0.1 -all");
    const REJECT: (&str, &str) = ("_dmarc.example.org", "v=DMARC1; p=reject");
    const FAILED: &str = "PROCESSING_FAILED";

    #[tokio::test]
    async fn an_unsigned_message_is_checked_and_recorded() {
        let checking = Checking::start(&[SPF]).await;
        let expected = ["PASS", "GRAY", "GRAY", "PASS", "PASS"];
        assert_eq!(checking.verdicts(BODY).await, expected);
        // Both scanners were given the stored object, and rspamd how it came.
        let commits = checking.lab.api.commits();
        let id = commits.keys().next().unwrap();
        let object = checking.lab.store.object(id).unwrap().bytes;
        let (clamd, rspamd) = (
            checking.scanners.clamd.calls(),
            checking.scanners.rspamd.calls(),
        );
        assert!(clamd[0].body == object && rspamd[0].body == object);
        for (header, value) in [
            ("ip", "127.0.0.1"),
            ("helo", "c.example.org"),
            ("from", "s@example.org"),
            ("rcpt", TO),
            ("queue-id", id),
        ] {
            assert_eq!(rspamd[0].header(header), [value]);
        }
        checking.lab.holds(&[]);
        // Another zone, other verdicts.
        let checking = Checking::start(&[("example.org", "v=spf1 -all"), REJECT]).await;
        let expected = ["FAIL", "GRAY", "FAIL", "PASS", "PASS"];
        assert_eq!(checking.verdicts(BODY).await, expected);
    }
    #[tokio::test]
    async fn an_aligned_signature_is_recorded() {
        let key = Key::new();
        let checking = Checking::start(&[SPF, REJECT, (KEY, &key.record)]).await;
        let body = str::from_utf8(BODY).unwrap();
        // The signature covers the sender's own hop, which the gateway's line must not be taken for.
        let hop = format!("Received: from x by y; Mon, 09 Nov 2026 08:04:05 +0000\r\n{body}");
        let fields = ["From", "Subject", "Received", "Received"];
        let signed = key.sign("example.org", &fields, &hop);
        let expected = ["PASS", "PASS", "PASS", "PASS", "PASS"];
        assert_eq!(checking.verdicts(signed.as_bytes()).await, expected);
        let changed = signed.replace("Subject: Hello", "Subject: Other");
        let expected = ["PASS", "FAIL", "PASS", "PASS", "PASS"];
        assert_eq!(checking.verdicts(changed.as_bytes()).await, expected);
        checking.lab.holds(&[]);
    }
    #[tokio::test]
    async fn a_message_without_exactly_one_from_field_fails() {
        let key = Key::new();
        let records = [SPF, REJECT, (KEY, &*key.record)];
        let checking = Checking::start(&records).await;
        let expected = ["PASS", "FAIL", "FAIL", "PASS", "PASS"];
        let body = str::from_utf8(BODY).unwrap();
        let signed = key.sign("example.org", &["From"], body);
        let twice = format!("From: Eve <eve@example.net>\r\n{signed}");
        assert_eq!(checking.verdicts(twice.as_bytes()).await, expected);
        assert_eq!(checking.verdicts(b"\r\nhi\r\n").await, expected);
        // The verifier ends the header at a line that isn't a field; the commit's second From field is below it.
        let whole = "From: Ann <ann@example.org>\r\n\r\nFrom: Eve <eve@example.net>\r\n\r\nhi\r\n";
        let below =
            key.sign("example.org", &["From"], whole)
                .replacen("\r\n\r\n", "\r\nno field\r\n", 1);
        let line = "Received: x\r\n";
        let mut spool = Spool::new(line.into()).await.unwrap();
        spool.write(below.clone().into_bytes()).await.unwrap();
        let stored = spool.finish().unwrap();
        let (_dns, auth) = auth(Zone::new(&records), SMALL);
        let envelope = Envelope {
            peer: "127.0.0.1".parse().unwrap(),
            helo: "c.example.org",
            mail_from: "s@example.org",
            hostname: "mx.example.net",
        };
        let alone = auth.verify(&stored, line.len(), &envelope).await;
        assert!(matches!(
            (alone.dkim, alone.dmarc),
            (Verdict::Pass, Verdict::Pass)
        ));
        assert_eq!(checking.verdicts(below.as_bytes()).await, expected);
        checking.lab.holds(&[]);
        // Nor does it depend on the authentication ending in time.
        let checking = Checking::late(&records, Duration::from_secs(60)).await;
        let expected = [FAILED, "FAIL", "FAIL", "PASS", "PASS"];
        let verdicts = fast(checking.verdicts(twice.as_bytes())).await;
        assert_eq!(verdicts, expected);
    }
    #[tokio::test]
    async fn an_official_virus_is_refused_and_every_other_answer_is_recorded() {
        let checking = Checking::start(&[SPF]).await;
        let official = clamd_says("stream: Eicar-Signature FOUND");
        checking.scanners.clamd.script([official]);
        let refusal = "550 5.7.1 Message refused: it contains a virus";
        assert_eq!(checking.lab.deliver(BODY).await, refusal);
        checking.nothing_kept();
        for (answer, virus) in [
            ("stream: Sanesecurity.Phishing.1.UNOFFICIAL FOUND", "FAIL"),
            ("stream: Heuristics.Phishing.Email FOUND", "FAIL"),
            ("INSTREAM size limit exceeded. ERROR", FAILED),
            ("stream: OK", "PASS"),
        ] {
            checking.scanners.clamd.script([clamd_says(answer)]);
            let expected = ["PASS", "GRAY", "GRAY", "PASS", virus];
            assert_eq!(checking.verdicts(BODY).await, expected, "{answer}");
        }
        assert_eq!(checking.lab.api.commits().len(), 4);
        checking.lab.holds(&[refusal]);
    }
    #[tokio::test]
    async fn every_action_reaches_the_commit() {
        let checking = Checking::start(&[SPF]).await;
        for (act, spam) in [
            (action("no action"), "PASS"),
            (action("greylist"), "GRAY"),
            (action("soft reject"), "GRAY"),
            (action("add header"), "FAIL"),
            (action("rewrite subject"), "FAIL"),
            (action("reject"), "FAIL"),
            (action("quarantine"), FAILED),
            (rspamd_says("200 OK", "?"), FAILED),
        ] {
            checking.scanners.rspamd.script([act]);
            let expected = ["PASS", "GRAY", "GRAY", spam, "PASS"];
            assert_eq!(checking.verdicts(BODY).await, expected);
        }
        checking.lab.holds(&[]);
    }
    #[tokio::test]
    async fn a_clamd_that_is_gone_is_answered_451_then_421_until_it_is_back() {
        let mut checking = Checking::start(&[SPF]).await;
        checking.scanners.stop_clamd().await;
        assert_eq!(checking.lab.deliver(BODY).await, LATER);
        assert!(checking.lab.server.ready.ready());
        pass(Duration::from_secs(30)).await;
        assert_eq!(checking.lab.deliver(BODY).await, LATER);
        fast(checking.lab.healthy("503")).await;
        assert_eq!(checking.lab.connect().await.reply().await, REFUSED);
        checking.nothing_kept();
        // Listening isn't enough: both have to answer the probe.
        let Fakes { clamd, rspamd, .. } = &checking.scanners;
        rspamd.always(rspamd_says("200 OK", "pong\r\n"));
        clamd.always(clamd_says("UNKNOWN COMMAND"));
        checking.scanners.start_clamd().await;
        fast(sleep(Duration::from_secs(11))).await;
        assert_eq!(checking.lab.connect().await.reply().await, REFUSED);
        let Fakes { clamd, rspamd, .. } = &checking.scanners;
        clamd.always(clamd_says("PONG"));
        fast(checking.lab.healthy("200")).await;
        clamd.always(clamd_says("stream: OK"));
        rspamd.always(action("no action"));
        let expected = ["PASS", "GRAY", "GRAY", "PASS", "PASS"];
        assert_eq!(checking.verdicts(BODY).await, expected);
        checking.lab.holds(&[]);
    }
    #[tokio::test]
    async fn the_half_that_is_too_slow_is_cut_off_and_the_other_kept() {
        let expected = ["PASS", "GRAY", "GRAY", FAILED, FAILED];
        let checking = Checking::start(&[SPF]).await;
        for slow in [&checking.scanners.rspamd, &checking.scanners.clamd] {
            slow.script([Act::Hang]);
            let start = Instant::now();
            assert_eq!(fast(checking.verdicts(BODY)).await, expected);
            let took = start.elapsed();
            assert!(took >= BUDGET && took < BUDGET + Duration::from_secs(2));
        }
        checking.lab.holds(&[]);

        let checking = Checking::late(&[SPF], Duration::from_secs(60)).await;
        checking.scanners.rspamd.script([action("greylist")]);
        let unofficial = clamd_says("stream: X.UNOFFICIAL FOUND");
        checking.scanners.clamd.script([unofficial]);
        let expected = [FAILED, FAILED, FAILED, "GRAY", "FAIL"];
        let start = Instant::now();
        assert_eq!(fast(checking.verdicts(BODY)).await, expected);
        let took = start.elapsed();
        assert!(took >= BUDGET && took < BUDGET + Duration::from_secs(2));
        // A scan that decides the message doesn't wait for the rest.
        let start = Instant::now();
        let official = clamd_says("stream: Eicar-Signature FOUND");
        checking.scanners.clamd.script([official]);
        let refusal = "550 5.7.1 Message refused: it contains a virus";
        assert_eq!(fast(checking.lab.deliver(BODY)).await, refusal);
        assert!(start.elapsed() < BUDGET);
        checking.lab.holds(&[refusal]);

        // A resolver that never answers is given up on by the verification itself.
        let key = Key::new();
        let body = str::from_utf8(BODY).unwrap();
        let signed = key.sign("example.org", &["From"], body);
        let silent = [("example.org", "silent"), (KEY, "silent"), REJECT];
        let checking = Checking::start(&silent).await;
        let expected = [FAILED, FAILED, FAILED, "PASS", "PASS"];
        let verdicts = fast(checking.verdicts(signed.as_bytes())).await;
        assert_eq!(verdicts, expected);
        checking.lab.holds(&[]);
    }
    #[tokio::test]
    async fn a_scan_that_is_cut_off_says_nothing_about_the_scanners() {
        let checking = Checking::start(&[SPF]).await;
        let down = || checking.scanners.clamd.script([Act::Say(vec![])]);
        down();
        assert_eq!(checking.lab.deliver(BODY).await, LATER);
        pass(Duration::from_secs(30)).await;
        checking.scanners.clamd.script([Act::Hang]);
        let reply = fast(checking.lab.deliver(BODY)).await;
        assert!(accepted(&reply).is_some());
        assert!(checking.lab.server.ready.ready());
        // The half minute still counts from the first failure.
        down();
        assert_eq!(checking.lab.deliver(BODY).await, LATER);
        assert!(!checking.lab.server.ready.ready());
        checking.lab.holds(&[]);
    }
    #[tokio::test]
    async fn a_run_is_cut_off_at_its_budget() {
        let scripted = Scripted::new(Arc::default());
        let checks = Checks::Scripted(scripted.clone());
        let stored = Spool::new("Received: x\r\n".into()).await.unwrap();
        let stored = stored.finish().unwrap();
        let mail = Mail {
            id: "mx-0",
            stored: &stored,
            received: 0,
            froms: 1,
            peer: "192.0.2.1".parse().unwrap(),
            helo: "c.example.org",
            mail_from: "",
            recipients: &[],
            hostname: "mx.example.net",
        };
        for (delay, passed) in [(14, true), (16, false)] {
            scripted.script([Scan::Delay(Duration::from_secs(delay))]);
            let start = Instant::now();
            let Checked::Verdicts(verdicts) = fast(checks.run(&mail)).await else {
                panic!("no verdicts")
            };
            let took = start.elapsed();
            assert!(took < BUDGET + Duration::from_secs(1), "{took:?}");
            for verdict in [verdicts.spam, verdicts.virus] {
                assert_eq!(matches!(verdict, Verdict::Pass), passed);
                assert_eq!(matches!(verdict, Verdict::ProcessingFailed), !passed);
            }
        }
    }
}
