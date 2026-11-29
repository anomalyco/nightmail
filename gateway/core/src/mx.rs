//! An inbound MX session (RFC 5321) as a pure state machine: no sockets, clocks or files. The network shell feeds it the
//! bytes it reads and carries out the steps it answers.
//!
//! # Interface
//!
//! ```text
//! Mx::new(hostname, limits, tls_active, tls_offered)   one per connection
//! mx.greeting() -> bytes                               "220 <hostname> ESMTP", written first
//! mx.next(&mut src, &mut body) -> Step                 consumes from src; call it until it answers Step::More
//! ```
//!
//! | Step | The shell |
//! |---|---|
//! | `More` | reads more bytes: `src` is used up |
//! | `Reply(bytes)` | writes them |
//! | `Close(bytes)` | writes them and closes |
//! | `StartTls(bytes)` | writes them, discards every byte it has already read, does the handshake, calls `tls_established()` |
//! | `Rcpt(address)` | decides about a valid, lower-cased recipient and calls `rcpt()` |
//! | `Data` | decides whether it can take a message now and calls `data()` |
//! | `Body` | takes (and clears) `body`: at most BODY_STEP bytes were appended. If it can't keep them it calls `fail_body()` |
//! | `EndOfData { size }` | stores and commits the message of `size` bytes, then calls `finish()` |
//!
//! `rcpt()`, `data()` and `finish()` answer a Step (`Reply` or `Close`) that is carried out like any other, and each must
//! be called before `next()` is called again. Calling one at another time, or `next()` too early, answers `421` and Close.
//! `mail_from()`, `recipients()` and `helo()` describe the current transaction until `finish()` is called.
//!
//! Every byte of `src` after a step belongs to what follows: commands pipelined after the one that was answered, or after
//! the end of a message. While a handshake is due the session ignores what it is given, so a command sent before the
//! handshake is never executed even if the shell didn't discard it.
//!
//! # Rules the session enforces itself
//!
//! Command order; one reply per command, in order; SIZE; `max_recipients` per transaction (then 452); the
//! `max_unclaimed`th unclaimed recipient of a connection is answered 421 and closes it, and so is its tenth command that
//! would be answered 500, 502 or 503. A message over `max_size` is read to its end without Body steps and answered 552;
//! past 8 MiB of excess the answer is Close with that 552. After `fail_body()` the rest is read the same way and answered
//! 451 (552 if it also turns out too large). Only CRLF.CRLF ends a message. There is no AUTH, and TLS is never required.
//!
//! # Memory
//!
//! The session holds the current command line (at most MAX_LINE bytes), the HELO name, and the envelope (at most
//! `max_recipients` addresses). It never holds message bytes.
use crate::data::{Decoder, Stop};

/// The longest command line, with its CRLF.
pub const MAX_LINE: usize = 4096;
/// The most bytes one `Step::Body` appends.
pub const BODY_STEP: usize = 64 << 10;
/// How far past `max_size` a message is read before the connection is closed.
const MAX_EXCESS: u64 = 8 << 20;
/// The longest address: RFC 5321's 256-byte path without its angle brackets.
const MAX_ADDRESS: usize = 254;
const MAX_HELO: usize = 255;
/// The command answered 500, 502 or 503 that ends the connection.
const MAX_ERRORS: u8 = 10;

const TOO_LARGE: &str = "552 5.3.4 Message too large";

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// The largest message, in bytes as decoded (SIZE).
    pub max_size: u64,
    /// Recipients per transaction.
    pub max_recipients: usize,
    /// The unclaimed recipient that ends the connection.
    pub max_unclaimed: u8,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    /// The source is used up.
    More,
    /// Write it.
    Reply(Vec<u8>),
    /// Write it, then close.
    Close(Vec<u8>),
    /// Write it, discard any bytes already buffered, do the handshake, then call `tls_established`.
    StartTls(Vec<u8>),
    /// A syntactically valid recipient, lower-cased. Answer with `rcpt`.
    Rcpt(String),
    /// DATA with at least one recipient. Answer with `data`.
    Data,
    /// The body vector has bytes to keep.
    Body,
    /// The end of a message within the size limit. Store and commit it, then answer with `finish`.
    EndOfData { size: u64 },
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RcptDecision {
    Accept,
    Unclaimed,
    Temporary,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DataDecision {
    Go,
    Busy,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// Stored and committed under this ID.
    Accepted(String),
    Temporary,
    Virus,
}

struct Body {
    decoder: Decoder,
    /// Decoded bytes so far, kept or not.
    size: u64,
    /// False once the rest is only read to its end.
    keep: bool,
}
enum Phase {
    Command,
    /// A handshake is due.
    Tls,
    /// The shell decides about this recipient.
    Rcpt(String),
    /// The shell decides about DATA.
    Data,
    Body(Body),
    /// The shell stores the message.
    Finish,
    Closed,
}

pub struct Mx {
    hostname: String,
    limits: Limits,
    tls_active: bool,
    tls_offered: bool,
    phase: Phase,
    line: Vec<u8>,
    overlong: bool,
    helo: String,
    from: Option<String>,
    rcpt: Vec<String>,
    unclaimed: u8,
    errors: u8,
}
impl Mx {
    pub fn new(hostname: &str, limits: Limits, tls_active: bool, tls_offered: bool) -> Self {
        Self {
            hostname: hostname.to_owned(),
            limits,
            tls_active,
            tls_offered,
            phase: Phase::Command,
            line: vec![],
            overlong: false,
            helo: String::new(),
            from: None,
            rcpt: vec![],
            unclaimed: 0,
            errors: 0,
        }
    }
    pub fn greeting(&self) -> Vec<u8> {
        line(&format!("220 {} ESMTP", self.hostname))
    }
    /// The envelope sender; empty for the null sender.
    pub fn mail_from(&self) -> &str {
        self.from.as_deref().unwrap_or("")
    }
    /// The accepted recipients, in order.
    pub fn recipients(&self) -> &[String] {
        &self.rcpt
    }
    /// The HELO or EHLO name as the client sent it (at most 255 bytes, no ASCII controls; invalid UTF-8 is replaced).
    pub fn helo(&self) -> &str {
        &self.helo
    }
    /// Consumes from `src`. Decoded message bytes are appended to `body`.
    pub fn next(&mut self, src: &mut &[u8], body: &mut Vec<u8>) -> Step {
        match self.phase {
            Phase::Command => self.command(src),
            Phase::Body(_) => self.body(src, body),
            Phase::Tls | Phase::Closed => {
                *src = &[];
                Step::More
            }
            Phase::Rcpt(_) | Phase::Data | Phase::Finish => self.misused(),
        }
    }
    /// The handshake is done: the session starts over, with TLS.
    pub fn tls_established(&mut self) {
        self.tls_active = true;
        self.phase = Phase::Command;
        self.line.clear();
        self.overlong = false;
        self.helo.clear();
        self.reset();
    }
    /// Answers `Step::Rcpt`.
    pub fn rcpt(&mut self, decision: RcptDecision) -> Step {
        let Phase::Rcpt(address) = std::mem::replace(&mut self.phase, Phase::Command) else {
            return self.misused();
        };
        match decision {
            RcptDecision::Accept => {
                self.rcpt.push(address);
                reply("250 2.1.5 Recipient ok")
            }
            RcptDecision::Unclaimed => {
                self.unclaimed = self.unclaimed.saturating_add(1);
                if self.unclaimed >= self.limits.max_unclaimed {
                    return self.close("421 4.7.0 Too many unknown recipients");
                }
                reply("550 5.7.1 No mail is received here for that domain")
            }
            RcptDecision::Temporary => reply("451 4.4.3 Try again later"),
        }
    }
    /// Answers `Step::Data`.
    pub fn data(&mut self, decision: DataDecision) -> Step {
        if !matches!(self.phase, Phase::Data) {
            return self.misused();
        }
        match decision {
            DataDecision::Go => {
                self.phase = Phase::Body(Body {
                    decoder: Decoder::default(),
                    size: 0,
                    keep: true,
                });
                reply("354 End data with <CRLF>.<CRLF>")
            }
            // The envelope stays, so the client can try DATA again.
            DataDecision::Busy => {
                self.phase = Phase::Command;
                reply("452 4.3.1 Busy, try again later")
            }
        }
    }
    /// The shell could not keep the body: the rest is read without Body steps and the end of data answers 451.
    /// Has no effect outside a message (after `Step::EndOfData`, answer `Outcome::Temporary`).
    pub fn fail_body(&mut self) {
        if let Phase::Body(body) = &mut self.phase {
            body.keep = false;
        }
    }
    /// Answers `Step::EndOfData`. The envelope is cleared.
    pub fn finish(&mut self, outcome: Outcome) -> Step {
        if !matches!(self.phase, Phase::Finish) {
            return self.misused();
        }
        self.end(&match outcome {
            Outcome::Accepted(id) => format!("250 2.0.0 Ok: {id}"),
            Outcome::Temporary => "451 4.3.0 Try again later".into(),
            Outcome::Virus => "550 5.7.1 Message refused: it contains a virus".into(),
        })
    }

    fn body(&mut self, src: &mut &[u8], out: &mut Vec<u8>) -> Step {
        let max = self.limits.max_size;
        loop {
            let Phase::Body(body) = &mut self.phase else {
                return self.misused();
            };
            let limit = if body.keep {
                max
            } else {
                max.saturating_add(MAX_EXCESS)
            };
            let room = usize::try_from(limit.saturating_sub(body.size))
                .map_or(BODY_STEP, |n| n.min(BODY_STEP));
            let (kept, stop) = body
                .decoder
                .decode(src, room, body.keep.then_some(&mut *out));
            body.size += kept as u64;
            if body.keep && kept > 0 {
                return Step::Body;
            }
            match stop {
                Stop::More => return Step::More,
                Stop::Full if kept > 0 => (),
                // Not one more byte fits.
                Stop::Full if body.keep => body.keep = false,
                Stop::Full => return self.close(TOO_LARGE),
                Stop::End if body.size > max => return self.end(TOO_LARGE),
                Stop::End if !body.keep => return self.end("451 4.3.0 Try again later"),
                Stop::End => {
                    let size = body.size;
                    self.phase = Phase::Finish;
                    return Step::EndOfData { size };
                }
            }
        }
    }
    fn command(&mut self, src: &mut &[u8]) -> Step {
        let n = memchr::memchr(b'\n', src).map_or(src.len(), |n| n + 1);
        let (chunk, rest) = src.split_at(n);
        *src = rest;
        if self.overlong || self.line.len() + n > MAX_LINE {
            self.overlong = true;
            self.line.clear();
        } else {
            self.line.extend_from_slice(chunk);
        }
        if !chunk.ends_with(b"\n") {
            return Step::More;
        }
        let bytes = std::mem::take(&mut self.line);
        if std::mem::take(&mut self.overlong) {
            return self.refuse("500 5.5.2 Line too long");
        }
        match bytes.strip_suffix(b"\r\n") {
            Some(command) => self.execute(command),
            None => self.refuse("500 5.5.2 Lines end with CRLF"),
        }
    }
    fn execute(&mut self, command: &[u8]) -> Step {
        if command.iter().any(u8::is_ascii_control) {
            return self.refuse("500 5.5.2 Syntax error");
        }
        let space = memchr::memchr(b' ', command).unwrap_or(command.len());
        let (verb, args) = command.split_at(space);
        let args = args.trim_ascii();
        match (verb.to_ascii_uppercase().as_slice(), args) {
            (b"EHLO", [_, ..]) if args.len() <= MAX_HELO => {
                self.hello(args);
                let mut r = line(&format!("250-{}", self.hostname));
                r.extend(line("250-PIPELINING"));
                r.extend(line(&format!("250-SIZE {}", self.limits.max_size)));
                r.extend(line("250-8BITMIME"));
                if self.tls_offered && !self.tls_active {
                    r.extend(line("250-ENHANCEDSTATUSCODES"));
                    r.extend(line("250 STARTTLS"));
                } else {
                    r.extend(line("250 ENHANCEDSTATUSCODES"));
                }
                Step::Reply(r)
            }
            (b"HELO", [_, ..]) if args.len() <= MAX_HELO => {
                self.hello(args);
                reply(&format!("250 {}", self.hostname))
            }
            (b"STARTTLS", []) => {
                if !self.tls_offered || self.tls_active {
                    return reply("454 4.7.0 TLS not available");
                }
                self.phase = Phase::Tls;
                Step::StartTls(line("220 2.0.0 Ready to start TLS"))
            }
            (b"MAIL", _) => self.mail(args),
            (b"RCPT", _) => self.recipient(args),
            (b"DATA", []) => {
                if self.rcpt.is_empty() {
                    return self.refuse("503 5.5.1 Send RCPT first");
                }
                self.phase = Phase::Data;
                Step::Data
            }
            (b"RSET", []) => {
                self.reset();
                reply("250 2.0.0 Ok")
            }
            (b"NOOP", _) => reply("250 2.0.0 Ok"),
            (b"QUIT", []) => self.close("221 2.0.0 Bye"),
            (b"VRFY", _) => reply("252 2.5.2 Send the message to find out"),
            (
                b"AUTH" | b"EXPN" | b"HELP" | b"BDAT" | b"TURN" | b"ETRN" | b"ATRN" | b"BURL"
                | b"SEND" | b"SOML" | b"SAML" | b"LHLO",
                _,
            ) => self.refuse("502 5.5.1 Command not supported"),
            _ => self.refuse("500 5.5.2 Syntax error"),
        }
    }
    fn mail(&mut self, args: &[u8]) -> Step {
        if self.helo.is_empty() {
            return self.refuse("503 5.5.1 Send EHLO first");
        }
        if self.from.is_some() {
            return self.refuse("503 5.5.1 A transaction is already open");
        }
        let Some((path, params)) = path(args, b"FROM:") else {
            return self.refuse("500 5.5.2 Syntax error");
        };
        for param in params.split(|&b| b == b' ').filter(|p| !p.is_empty()) {
            let (name, value) = match memchr::memchr(b'=', param) {
                Some(n) => (&param[..n], &param[n + 1..]),
                None => (param, &b""[..]),
            };
            match name.to_ascii_uppercase().as_slice() {
                b"SIZE" if !value.is_empty() && value.iter().all(u8::is_ascii_digit) => {
                    // Digits that don't fit a u64 are over any limit.
                    let size = str::from_utf8(value).ok().and_then(|v| v.parse().ok());
                    if size.is_none_or(|n: u64| n > self.limits.max_size) {
                        return reply(TOO_LARGE);
                    }
                }
                b"BODY"
                    if value.eq_ignore_ascii_case(b"7BIT")
                        || value.eq_ignore_ascii_case(b"8BITMIME") => {}
                _ => return reply("555 5.5.4 Parameter not supported"),
            }
        }
        let sender = if path.is_empty() {
            Some("")
        } else {
            address(path)
        };
        let Some(sender) = sender else {
            return reply("553 5.1.7 Invalid sender address");
        };
        self.from = Some(sender.to_owned());
        reply("250 2.1.0 Sender ok")
    }
    fn recipient(&mut self, args: &[u8]) -> Step {
        if self.from.is_none() {
            return self.refuse("503 5.5.1 Send MAIL first");
        }
        let Some((path, params)) = path(args, b"TO:") else {
            return self.refuse("500 5.5.2 Syntax error");
        };
        if !params.is_empty() {
            return reply("555 5.5.4 Parameter not supported");
        }
        let Some(address) = address(path) else {
            return reply("553 5.1.3 Invalid recipient address");
        };
        if self.rcpt.len() >= self.limits.max_recipients {
            return reply("452 4.5.3 Too many recipients");
        }
        let address = address.to_ascii_lowercase();
        self.phase = Phase::Rcpt(address.clone());
        Step::Rcpt(address)
    }
    fn hello(&mut self, name: &[u8]) {
        self.reset();
        self.helo = String::from_utf8_lossy(name).into_owned();
    }
    /// Ends the transaction. The connection's counts stay.
    fn reset(&mut self) {
        self.from = None;
        self.rcpt = vec![];
    }
    /// The reply to a message; the next command follows.
    fn end(&mut self, text: &str) -> Step {
        self.phase = Phase::Command;
        self.reset();
        reply(text)
    }
    /// A 500, 502 or 503, or the end of the connection when it has had too many.
    fn refuse(&mut self, text: &str) -> Step {
        self.errors += 1;
        if self.errors >= MAX_ERRORS {
            return self.close("421 4.7.0 Too many errors");
        }
        reply(text)
    }
    fn close(&mut self, text: &str) -> Step {
        self.phase = Phase::Closed;
        Step::Close(line(text))
    }
    /// The shell called a method out of turn: a temporary failure, whatever the client sent.
    fn misused(&mut self) -> Step {
        self.close("421 4.3.0 Try again later")
    }
}

fn line(text: &str) -> Vec<u8> {
    [text.as_bytes(), b"\r\n"].concat()
}
fn reply(text: &str) -> Step {
    Step::Reply(line(text))
}
/// The path between angle brackets after `keyword`, and the parameters after it. A quoted local part may hold a `>`.
fn path<'a>(args: &'a [u8], keyword: &[u8]) -> Option<(&'a [u8], &'a [u8])> {
    let (head, rest) = args.split_at_checked(keyword.len())?;
    if !head.eq_ignore_ascii_case(keyword) {
        return None;
    }
    let rest = rest.trim_ascii_start().strip_prefix(b"<")?;
    let mut quoted = false;
    let mut escaped = false;
    let end = rest.iter().position(|&b| {
        match b {
            _ if escaped => escaped = false,
            b'\\' if quoted => escaped = true,
            b'"' => quoted = !quoted,
            b'>' => return !quoted,
            _ => (),
        }
        false
    })?;
    let params = &rest[end + 1..];
    (params.is_empty() || params.starts_with(b" ")).then(|| (&rest[..end], params.trim_ascii()))
}
/// An address a message may come from or go to: ASCII, one `@`, something on both sides of it. A space is only allowed
/// in a quoted local part.
fn address(path: &[u8]) -> Option<&str> {
    let text = str::from_utf8(path).ok()?;
    let (local, host) = text.split_once('@')?;
    let graphic = |s: &str, space: bool| {
        s.bytes()
            .all(|b| b.is_ascii_graphic() || (space && b == b' '))
    };
    (text.len() <= MAX_ADDRESS
        && !local.is_empty()
        && !host.is_empty()
        && !host.contains(['@', '"'])
        && graphic(local, local.starts_with('"'))
        && graphic(host, false))
    .then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const EHLO: &str =
        "250-mx.test|250-PIPELINING|250-SIZE 1000|250-8BITMIME|250 ENHANCEDSTATUSCODES";
    const EHLO_TLS: &str = "250-mx.test|250-PIPELINING|250-SIZE 1000|250-8BITMIME|250-ENHANCEDSTATUSCODES|250 STARTTLS";
    const OK: &str = "250 2.0.0 Ok";
    const FROM: &str = "250 2.1.0 Sender ok";
    const RCPT: &str = "250 2.1.5 Recipient ok";
    const UNCLAIMED: &str = "550 5.7.1 No mail is received here for that domain";
    const RCPT_LATER: &str = "451 4.4.3 Try again later";
    const RCPT_BAD: &str = "553 5.1.3 Invalid recipient address";
    const GO: &str = "354 End data with <CRLF>.<CRLF>";
    const SENT: &str = "250 2.0.0 Ok: mx-1";
    const LATER: &str = "451 4.3.0 Try again later";
    const BYE: &str = "close 221 2.0.0 Bye";
    const SYNTAX: &str = "500 5.5.2 Syntax error";
    const LF: &str = "500 5.5.2 Lines end with CRLF";
    const LONG: &str = "500 5.5.2 Line too long";
    const PARAM: &str = "555 5.5.4 Parameter not supported";
    const NO_EHLO: &str = "503 5.5.1 Send EHLO first";
    const NO_MAIL: &str = "503 5.5.1 Send MAIL first";
    const NO_RCPT: &str = "503 5.5.1 Send RCPT first";
    const OPEN: &str = "503 5.5.1 A transaction is already open";
    const UNSUPPORTED: &str = "502 5.5.1 Command not supported";
    const NO_TLS: &str = "454 4.7.0 TLS not available";
    const START: &str = "EHLO c.test\r\nMAIL FROM:<s@c.test>\r\nRCPT TO:<a@d.test>\r\nDATA\r\n";
    const STARTED: &[&str] = &[EHLO, FROM, "rcpt a@d.test", RCPT, "data", GO];

    fn limits() -> Limits {
        Limits {
            max_size: 1000,
            max_recipients: 100,
            max_unclaimed: 3,
        }
    }
    /// A scripted shell. Recipients at "none.test" are unclaimed and at "later.test" temporary; every other decision
    /// comes from a list, with the good answer once it is used up.
    #[derive(Clone)]
    struct Shell {
        limits: Limits,
        tls_active: bool,
        tls_offered: bool,
        data: Vec<DataDecision>,
        outcomes: Vec<Outcome>,
        fail_body: bool,
    }
    impl Default for Shell {
        fn default() -> Self {
            Self {
                limits: limits(),
                tls_active: false,
                tls_offered: false,
                data: vec![],
                outcomes: vec![],
                fail_body: false,
            }
        }
    }
    /// What happened, in order, with adjacent Body steps joined.
    #[derive(Debug, Default, PartialEq)]
    struct Log {
        steps: Vec<String>,
        /// The body bytes kept for each message the session asked to store.
        messages: Vec<Vec<u8>>,
        /// Every byte kept, also of messages refused later.
        body: Vec<u8>,
        /// The longest command line buffer seen.
        line: usize,
    }
    impl Shell {
        /// Writes are handed over in pieces of the sizes in `pieces`, then whole. A handshake drops what is left of its
        /// write, as the network shell does.
        fn run(&self, writes: &[&[u8]], pieces: impl Fn(usize) -> usize) -> Log {
            let mut mx = Mx::new("mx.test", self.limits, self.tls_active, self.tls_offered);
            let mut data = self.data.iter().copied();
            let mut outcomes = self.outcomes.iter().cloned();
            let (mut log, mut kept, mut body) = (Log::default(), vec![], vec![]);
            let mut piece = 0;
            'writes: for write in writes {
                let mut rest = *write;
                while !rest.is_empty() {
                    let (mut src, after) = rest.split_at(pieces(piece).clamp(1, rest.len()));
                    (rest, piece) = (after, piece + 1);
                    loop {
                        let before = src.len();
                        let asked = mx.next(&mut src, &mut body);
                        log.line = log.line.max(mx.line.capacity());
                        let step = match asked {
                            Step::Rcpt(a) => {
                                let d = match a.split_once('@') {
                                    Some((_, "none.test")) => RcptDecision::Unclaimed,
                                    Some((_, "later.test")) => RcptDecision::Temporary,
                                    _ => RcptDecision::Accept,
                                };
                                log.steps.push(format!("rcpt {a}"));
                                mx.rcpt(d)
                            }
                            Step::Data => {
                                log.steps.push("data".into());
                                mx.data(data.next().unwrap_or(DataDecision::Go))
                            }
                            Step::EndOfData { size } => {
                                assert_eq!(size, kept.len() as u64);
                                log.steps.push(format!("end {size}"));
                                log.messages.push(std::mem::take(&mut kept));
                                let o = outcomes.next();
                                let step = mx.finish(o.unwrap_or(Outcome::Accepted("mx-1".into())));
                                assert_eq!((mx.mail_from(), mx.recipients().len()), ("", 0));
                                step
                            }
                            step => step,
                        };
                        let text = |r: &[u8]| {
                            let r = str::from_utf8(r).unwrap().strip_suffix("\r\n").unwrap();
                            r.replace("\r\n", "|")
                        };
                        match step {
                            Step::More => {
                                assert!(src.is_empty());
                                break;
                            }
                            Step::Reply(r) => {
                                log.steps.push(text(&r));
                                // A message refused without EndOfData leaves nothing behind.
                                kept.clear();
                            }
                            Step::Close(r) => {
                                log.steps.push(format!("close {}", text(&r)));
                                break 'writes;
                            }
                            Step::StartTls(r) => {
                                log.steps.push(format!("tls {}", text(&r)));
                                mx.tls_established();
                                rest = &[];
                                break;
                            }
                            Step::Body => {
                                assert!((1..=BODY_STEP).contains(&body.len()));
                                assert!(body.len() <= before - src.len() + 1);
                                log.body.extend_from_slice(&body);
                                kept.append(&mut body);
                                if log.steps.last().is_none_or(|s| s != "body") {
                                    log.steps.push("body".into());
                                }
                                if self.fail_body {
                                    mx.fail_body();
                                }
                            }
                            step => panic!("{step:?}"),
                        }
                    }
                }
            }
            log
        }
    }
    /// Runs a transcript whole, byte by byte, and cut at every place, and expects the same steps each time.
    fn check(name: &str, shell: &Shell, writes: &[&str], expected: &[&str]) -> Log {
        let writes: Vec<&[u8]> = writes.iter().map(|w| w.as_bytes()).collect();
        let log = shell.run(&writes, |_| usize::MAX);
        assert_eq!(log.steps, expected, "{name}");
        let same = |got: &Log, how: &str| {
            assert_eq!(
                (&got.steps, &got.messages),
                (&log.steps, &log.messages),
                "{name}, {how}"
            );
        };
        same(&shell.run(&writes, |_| 1), "byte by byte");
        let len: usize = writes.iter().map(|w| w.len()).sum();
        // Long scripts are cut at about 300 places.
        for cut in (1..len).step_by(len / 300 + 1) {
            same(
                &shell.run(&writes, |n| if n == 0 { cut } else { usize::MAX }),
                &format!("cut at {cut}"),
            );
        }
        log
    }
    fn after<'a>(first: &[&'a str], rest: &[&'a str]) -> Vec<&'a str> {
        [first, rest].concat()
    }

    #[test]
    fn transcripts() {
        let plain = Shell::default();
        let tls = Shell {
            tls_offered: true,
            ..plain.clone()
        };
        let cases: &[(&str, &[&str], &[&str])] = &[
            (
                "one recipient, HELO",
                &[
                    "HELO c.test\r\nMAIL FROM:<s@c.test>\r\nRCPT TO:<A@D.test>\r\nDATA\r\nhi\r\n.\r\nQUIT\r\n",
                ],
                &[
                    "250 mx.test",
                    FROM,
                    "rcpt a@d.test",
                    RCPT,
                    "data",
                    GO,
                    "body",
                    "end 4",
                    SENT,
                    BYE,
                ],
            ),
            (
                "several recipients, pipelined in one write",
                &[
                    "EHLO c.test\r\nMAIL FROM:<s@c.test> SIZE=10 BODY=8BITMIME\r\nRCPT TO:<a@d.test>\r\nRCPT TO:<b@d.test>\r\nDATA\r\n",
                    "hi\r\n.\r\nQUIT\r\n",
                ],
                &[
                    EHLO,
                    FROM,
                    "rcpt a@d.test",
                    RCPT,
                    "rcpt b@d.test",
                    RCPT,
                    "data",
                    GO,
                    "body",
                    "end 4",
                    SENT,
                    BYE,
                ],
            ),
            (
                "commands are case-insensitive and allow a space after the colon",
                &[
                    "ehlo c.test\r\nmail from: <s@c.test> body=7bit\r\nrcpt to: <a@d.test> \r\nnoop \r\nquit\r\n",
                ],
                &[EHLO, FROM, "rcpt a@d.test", RCPT, OK, BYE],
            ),
            (
                "an empty message, the null sender, then a second message",
                &[
                    "EHLO c\r\nMAIL FROM:<>\r\nRCPT TO:<a@d.test>\r\nDATA\r\n.\r\nMAIL FROM:<s@c.test>\r\nRCPT TO:<b@d.test>\r\nDATA\r\n",
                    "x\r\n.\r\n",
                ],
                &[
                    EHLO,
                    FROM,
                    "rcpt a@d.test",
                    RCPT,
                    "data",
                    GO,
                    "end 0",
                    SENT,
                    FROM,
                    "rcpt b@d.test",
                    RCPT,
                    "data",
                    GO,
                    "body",
                    "end 3",
                    SENT,
                ],
            ),
            (
                "RSET in every state",
                &[
                    "RSET\r\nEHLO c\r\nRSET\r\nMAIL FROM:<s@c.test>\r\nRSET\r\nRCPT TO:<a@d.test>\r\nMAIL FROM:<s@c.test>\r\nRCPT TO:<a@d.test>\r\nRSET\r\nDATA\r\nMAIL FROM:<>\r\n",
                ],
                &[
                    OK,
                    EHLO,
                    OK,
                    FROM,
                    OK,
                    NO_MAIL,
                    FROM,
                    "rcpt a@d.test",
                    RCPT,
                    OK,
                    NO_RCPT,
                    FROM,
                ],
            ),
            (
                "EHLO again ends the transaction",
                &["EHLO c\r\nMAIL FROM:<s@c.test>\r\nRCPT TO:<a@d.test>\r\nEHLO c\r\nDATA\r\n"],
                &[EHLO, FROM, "rcpt a@d.test", RCPT, EHLO, NO_RCPT],
            ),
            (
                "commands before HELO, and HELO without a name",
                &[
                    "NOOP\r\nMAIL FROM:<s@c.test>\r\nRCPT TO:<a@d.test>\r\nDATA\r\nEHLO\r\nHELO \r\nMAIL FROM:<>\r\n",
                ],
                &[OK, NO_EHLO, NO_MAIL, NO_RCPT, SYNTAX, SYNTAX, NO_EHLO],
            ),
            (
                "MAIL twice, RCPT before MAIL, DATA without recipients",
                &[
                    "EHLO c\r\nRCPT TO:<a@d.test>\r\nMAIL FROM:<s@c.test>\r\nMAIL FROM:<t@c.test>\r\nDATA\r\n",
                ],
                &[EHLO, NO_MAIL, FROM, OPEN, NO_RCPT],
            ),
            (
                "SIZE declared",
                &[
                    "EHLO c\r\nMAIL FROM:<> SIZE=1001\r\nMAIL FROM:<> SIZE=99999999999999999999999\r\nMAIL FROM:<> SIZE=1000\r\n",
                ],
                &[
                    EHLO,
                    "552 5.3.4 Message too large",
                    "552 5.3.4 Message too large",
                    FROM,
                ],
            ),
            (
                "MAIL parameters",
                &[
                    "EHLO c\r\nMAIL FROM:<> SIZE=-1\r\nMAIL FROM:<> SIZE\r\nMAIL FROM:<> BODY=BINARYMIME\r\nMAIL FROM:<> SMTPUTF8\r\nMAIL FROM:<> AUTH=<>\r\nMAIL FROM:<> RET=FULL\r\nMAIL FROM:<>x\r\n",
                ],
                &[EHLO, PARAM, PARAM, PARAM, PARAM, PARAM, PARAM, SYNTAX],
            ),
            (
                "MAIL syntax",
                &[
                    "EHLO c\r\nMAIL\r\nMAIL TO:<s@c.test>\r\nMAIL FROM:s@c.test\r\nMAIL FROM:<s@c.test\r\nMAIL FROM:<s>\r\nMAIL FROM:<\u{fc}@c.test>\r\n",
                ],
                &[
                    EHLO,
                    SYNTAX,
                    SYNTAX,
                    SYNTAX,
                    SYNTAX,
                    "553 5.1.7 Invalid sender address",
                    "553 5.1.7 Invalid sender address",
                ],
            ),
            (
                "RCPT syntax",
                &[
                    "EHLO c\r\nMAIL FROM:<>\r\nRCPT TO:<>\r\nRCPT TO:<a>\r\nRCPT TO:<@d.test>\r\nRCPT TO:<a@>\r\nRCPT TO:<a@b@d.test>\r\nRCPT TO:<@x.test:a@d.test>\r\nRCPT TO:<\u{fc}@d.test>\r\nRCPT TO:<a b@d.test>\r\nRCPT TO:<a@d test>\r\nRCPT TO:<a@d.test> NOTIFY=NEVER\r\nRCPT\r\nRCPT TO:a@d.test\r\nRCPT TO:<\"a>b \\\" c\"@d.test>\r\n",
                ],
                &[
                    EHLO,
                    FROM,
                    RCPT_BAD,
                    RCPT_BAD,
                    RCPT_BAD,
                    RCPT_BAD,
                    RCPT_BAD,
                    RCPT_BAD,
                    RCPT_BAD,
                    RCPT_BAD,
                    RCPT_BAD,
                    PARAM,
                    SYNTAX,
                    SYNTAX,
                    "rcpt \"a>b \\\" c\"@d.test",
                    RCPT,
                ],
            ),
            (
                "accepted, unclaimed and temporary recipients",
                &[
                    "EHLO c\r\nMAIL FROM:<>\r\nRCPT TO:<a@d.test>\r\nRCPT TO:<b@none.test>\r\nRCPT TO:<c@later.test>\r\nRCPT TO:<d@d.test>\r\nRCPT TO:<e@none.test>\r\nDATA\r\n.\r\n",
                ],
                &[
                    EHLO,
                    FROM,
                    "rcpt a@d.test",
                    RCPT,
                    "rcpt b@none.test",
                    UNCLAIMED,
                    "rcpt c@later.test",
                    RCPT_LATER,
                    "rcpt d@d.test",
                    RCPT,
                    "rcpt e@none.test",
                    UNCLAIMED,
                    "data",
                    GO,
                    "end 0",
                    SENT,
                ],
            ),
            (
                "only refused recipients",
                &[
                    "EHLO c\r\nMAIL FROM:<>\r\nRCPT TO:<b@none.test>\r\nRCPT TO:<c@later.test>\r\nDATA\r\n",
                ],
                &[
                    EHLO,
                    FROM,
                    "rcpt b@none.test",
                    UNCLAIMED,
                    "rcpt c@later.test",
                    RCPT_LATER,
                    NO_RCPT,
                ],
            ),
            (
                "the third unclaimed recipient of the connection, across transactions",
                &[
                    "EHLO c\r\nMAIL FROM:<>\r\nRCPT TO:<a@none.test>\r\nRSET\r\nMAIL FROM:<>\r\nRCPT TO:<b@none.test>\r\nRCPT TO:<c@none.test>\r\nNOOP\r\n",
                ],
                &[
                    EHLO,
                    FROM,
                    "rcpt a@none.test",
                    UNCLAIMED,
                    OK,
                    FROM,
                    "rcpt b@none.test",
                    UNCLAIMED,
                    "rcpt c@none.test",
                    "close 421 4.7.0 Too many unknown recipients",
                ],
            ),
            (
                "AUTH, VRFY and the commands not offered",
                &[
                    "EHLO c\r\nAUTH PLAIN AAAA\r\nVRFY a@d.test\r\nEXPN list\r\nHELP\r\nBDAT 3 LAST\r\nTURN\r\nBOGUS\r\n",
                ],
                &[
                    EHLO,
                    UNSUPPORTED,
                    "252 2.5.2 Send the message to find out",
                    UNSUPPORTED,
                    UNSUPPORTED,
                    UNSUPPORTED,
                    UNSUPPORTED,
                    SYNTAX,
                ],
            ),
            (
                "arguments where there are none, empty lines, control characters",
                &[
                    "EHLO c\r\nRSET x\r\nQUIT x\r\nDATA x\r\nSTARTTLS x\r\n\r\n NOOP\r\nNOOP\r\r\nNOOP \0\r\nNOOP x y\r\n",
                ],
                &[
                    EHLO, SYNTAX, SYNTAX, SYNTAX, SYNTAX, SYNTAX, SYNTAX, SYNTAX, SYNTAX, OK,
                ],
            ),
            (
                "bare-LF command lines",
                &["EHLO c\nEHLO c\r\nMAIL FROM:<>\nMAIL FROM:<>\r\nNOOP\rNOOP\nNOOP\r\n\n"],
                &[LF, EHLO, LF, FROM, LF, OK, LF],
            ),
            (
                "ten commands refused",
                &[
                    "EHLO c\r\nX\r\nX\r\nAUTH\r\nDATA\r\nX\nNOOP\r\nX\r\nRSET\r\nX\r\nX\r\nX\r\nX\r\nNOOP\r\n",
                ],
                &[
                    EHLO,
                    SYNTAX,
                    SYNTAX,
                    UNSUPPORTED,
                    NO_RCPT,
                    LF,
                    OK,
                    SYNTAX,
                    OK,
                    SYNTAX,
                    SYNTAX,
                    SYNTAX,
                    "close 421 4.7.0 Too many errors",
                ],
            ),
            (
                "STARTTLS when it is not offered",
                &["STARTTLS\r\nEHLO c\r\nSTARTTLS\r\nMAIL FROM:<>\r\n"],
                &[NO_TLS, EHLO, NO_TLS, FROM],
            ),
        ];
        for (name, writes, expected) in cases {
            check(name, &plain, writes, expected);
        }
        check(
            "STARTTLS starts over, drops what came with it, and is not offered twice",
            &tls,
            &[
                "EHLO c\r\nMAIL FROM:<s@c.test>\r\nRCPT TO:<a@d.test>\r\nSTARTTLS\r\nMAIL FROM:<x@c.test>\r\nNO",
                "RCPT TO:<a@d.test>\r\nDATA\r\nMAIL FROM:<>\r\nEHLO c\r\nSTARTTLS\r\nMAIL FROM:<>\r\n",
            ],
            &[
                EHLO_TLS,
                FROM,
                "rcpt a@d.test",
                RCPT,
                "tls 220 2.0.0 Ready to start TLS",
                NO_MAIL,
                NO_RCPT,
                NO_EHLO,
                EHLO,
                NO_TLS,
                FROM,
            ],
        );
        check(
            "implicit TLS",
            &Shell {
                tls_active: true,
                ..tls.clone()
            },
            &["EHLO c\r\nSTARTTLS\r\n"],
            &[EHLO, NO_TLS],
        );
        check(
            "counts outlive the handshake",
            &tls,
            &[
                "EHLO c\r\nMAIL FROM:<>\r\nRCPT TO:<a@none.test>\r\nRCPT TO:<b@none.test>\r\nSTARTTLS\r\n",
                "EHLO c\r\nMAIL FROM:<>\r\nRCPT TO:<c@none.test>\r\n",
            ],
            &[
                EHLO_TLS,
                FROM,
                "rcpt a@none.test",
                UNCLAIMED,
                "rcpt b@none.test",
                UNCLAIMED,
                "tls 220 2.0.0 Ready to start TLS",
                EHLO,
                FROM,
                "rcpt c@none.test",
                "close 421 4.7.0 Too many unknown recipients",
            ],
        );
        check(
            "busy at DATA, then more commands",
            &Shell {
                data: vec![DataDecision::Busy, DataDecision::Busy],
                ..plain.clone()
            },
            &[&format!("{START}DATA\r\nNOOP\r\nDATA\r\nx\r\n.\r\n")],
            &after(
                &STARTED[..5],
                &[
                    "452 4.3.1 Busy, try again later",
                    "data",
                    "452 4.3.1 Busy, try again later",
                    OK,
                    "data",
                    GO,
                    "body",
                    "end 3",
                    SENT,
                ],
            ),
        );
        check(
            "every outcome",
            &Shell {
                outcomes: vec![
                    Outcome::Temporary,
                    Outcome::Virus,
                    Outcome::Accepted("mx-2".into()),
                ],
                ..plain.clone()
            },
            &[&format!("{START}.\r\n").repeat(3)],
            &[
                STARTED,
                &["end 0", LATER],
                STARTED,
                &["end 0", "550 5.7.1 Message refused: it contains a virus"],
                STARTED,
                &["end 0", "250 2.0.0 Ok: mx-2"],
            ]
            .concat(),
        );
        check(
            "a body the shell could not keep",
            &Shell {
                fail_body: true,
                ..plain.clone()
            },
            &[&format!("{START}one\r\ntwo\r\n.\r\nDATA\r\n")],
            &after(STARTED, &["body", LATER, NO_RCPT]),
        );
    }
    #[test]
    fn size_is_counted_on_decoded_bytes_and_enforced_at_the_end() {
        let shell = Shell::default();
        let line = format!("{}\r\n", "a".repeat(498));
        // The removed dot doesn't count: exactly the limit.
        let log = check(
            "at the limit",
            &shell,
            &[&format!("{START}{line}.{line}.\r\n")],
            &after(STARTED, &["body", "end 1000", SENT]),
        );
        assert_eq!(log.messages[0], format!("{line}{line}").into_bytes());
        for over in ["b\r\n", "\r\n", "..\r\n", "b\r\n.b\r\n\n.\n"] {
            let log = check(
                "over the limit",
                &shell,
                &[&format!("{START}{line}{line}{over}\r\n.\r\nDATA\r\n")],
                &after(STARTED, &["body", TOO_LARGE, NO_RCPT]),
            );
            assert!(log.messages.is_empty());
        }
        check(
            "not kept, and over the limit",
            &Shell {
                fail_body: true,
                ..shell.clone()
            },
            &[&format!("{START}{line}{line}x\r\n.\r\n")],
            &after(STARTED, &["body", TOO_LARGE]),
        );
        // Exactly 8 MiB over is still read to its end; a byte more closes.
        for (extra, last) in [(0, TOO_LARGE), (1, "close 552 5.3.4 Message too large")] {
            for fail_body in [false, true] {
                let shell = Shell {
                    fail_body,
                    ..shell.clone()
                };
                let body = vec![b'a'; 1000 + (8 << 20) - 2 + extra];
                let writes: &[&[u8]] = &[START.as_bytes(), &body, b"\r\n.\r\n"];
                for size in [usize::MAX, 70_001, 4096] {
                    let log = shell.run(writes, |_| size);
                    assert_eq!(log.steps, after(STARTED, &["body", last]));
                }
            }
        }
    }
    #[test]
    fn a_transaction_takes_100_recipients() {
        let mut script = "EHLO c\r\nMAIL FROM:<>\r\n".to_owned();
        let mut expected = vec![EHLO.to_owned(), FROM.into()];
        for i in 0..100 {
            script += &format!("RCPT TO:<r{i}@d.test>\r\n");
            expected.extend([format!("rcpt r{i}@d.test"), RCPT.into()]);
        }
        script +=
            "RCPT TO:<late@d.test>\r\nDATA\r\nx\r\n.\r\nMAIL FROM:<>\r\nRCPT TO:<late@d.test>\r\n";
        expected.extend(
            [
                "452 4.5.3 Too many recipients",
                "data",
                GO,
                "body",
                "end 3",
                SENT,
                FROM,
                "rcpt late@d.test",
                RCPT,
            ]
            .map(String::from),
        );
        let expected: Vec<&str> = expected.iter().map(String::as_str).collect();
        check(
            "100 and 101 recipients",
            &Shell::default(),
            &[&script],
            &expected,
        );
    }
    #[test]
    fn addresses_and_lines_have_limits() {
        let shell = Shell::default();
        let host = "d.test";
        let local = "a".repeat(254 - host.len() - 1);
        check(
            "address length",
            &shell,
            &[&format!(
                "EHLO c\r\nMAIL FROM:<>\r\nRCPT TO:<{local}@{host}>\r\nRCPT TO:<a{local}@{host}>\r\n"
            )],
            &[EHLO, FROM, &format!("rcpt {local}@{host}"), RCPT, RCPT_BAD],
        );
        let name = "c".repeat(255);
        check(
            "HELO length",
            &shell,
            &[&format!("EHLO {name}c\r\nEHLO {name}\r\n")],
            &[SYNTAX, EHLO],
        );
        let noop = |len: usize| format!("NOOP {}\r\n", "x".repeat(len - 7));
        check(
            "line length, with the CRLF",
            &shell,
            &[&format!("{}{}NOOP\r\n", noop(4096), noop(4097))],
            &[OK, LONG, OK],
        );
        check(
            "an over-long line ended by a bare LF is one line",
            &shell,
            &[&format!("{}\nNOOP\r\n", "x".repeat(9000))],
            &[LONG, OK],
        );
    }
    /// The command buffer never grows past a line, and a message line of any length is not buffered at all.
    #[test]
    fn long_lines_are_not_buffered() {
        let long = vec![b'a'; 8 << 20];
        let shell = Shell {
            limits: Limits {
                max_size: 16 << 20,
                ..limits()
            },
            ..Shell::default()
        };
        let log = shell.run(&[&long, b"\r\nNOOP\r\n"], |_| 1000);
        assert_eq!(log.steps, [LONG, OK]);
        assert!(log.line <= 2 * MAX_LINE, "{}", log.line);
        let log = shell.run(&[START.as_bytes(), &long, b"\r\n.\r\n"], |n| {
            if n < 2 { usize::MAX } else { 5 }
        });
        assert_eq!(log.messages[0].len(), long.len() + 2);
        assert!(log.line <= 2 * MAX_LINE, "{}", log.line);
    }
    /// Calling a method out of turn closes with a temporary failure and never executes what was sent.
    #[test]
    fn out_of_turn_calls_close() {
        let late: &[u8] = b"421 4.3.0 Try again later\r\n";
        let mx = || Mx::new("mx.test", limits(), false, true);
        let closes = |step| assert_eq!(step, Step::Close(late.to_vec()));
        closes(mx().rcpt(RcptDecision::Accept));
        closes(mx().data(DataDecision::Go));
        closes(mx().finish(Outcome::Virus));
        let mut m = mx();
        let mut src: &[u8] = b"EHLO c\r\nMAIL FROM:<>\r\nRCPT TO:<a@d.test>\r\nNOOP\r\n";
        let mut body = vec![];
        while !matches!(m.next(&mut src, &mut body), Step::Rcpt(_)) {}
        closes(m.next(&mut src, &mut body));
        assert_eq!(m.next(&mut src, &mut body), Step::More);
        // Between STARTTLS and the handshake nothing is executed, even if the shell hands it over.
        let mut m = mx();
        let mut src: &[u8] = b"STARTTLS\r\nEHLO c\r\nMAIL FROM:<>\r\n";
        assert!(matches!(m.next(&mut src, &mut body), Step::StartTls(_)));
        assert_eq!(m.next(&mut src, &mut body), Step::More);
        m.tls_established();
        assert_eq!((m.helo(), src), ("", &b""[..]));
    }

    /// The message a whole DATA stream holds and what follows it, found without the decoder: the first .CRLF at the very
    /// start or right after CRLF ends it, and then a dot at the start of any line goes.
    fn reference(wire: &[u8]) -> Option<(Vec<u8>, &[u8])> {
        let (raw, rest) = if let Some(rest) = wire.strip_prefix(b".\r\n") {
            (&wire[..0], rest)
        } else {
            let n = wire.windows(5).position(|w| w == b"\r\n.\r\n")?;
            (&wire[..n + 2], &wire[n + 5..])
        };
        let mut message = vec![];
        for (i, &b) in raw.iter().enumerate() {
            if b != b'.' || !(i == 0 || raw[..i].ends_with(b"\r\n")) {
                message.push(b);
            }
        }
        Some((message, rest))
    }
    fn stuffed(message: &[u8]) -> Vec<u8> {
        let mut wire = vec![];
        for (i, &b) in message.iter().enumerate() {
            if b == b'.' && (i == 0 || message[..i].ends_with(b"\r\n")) {
                wire.push(b'.');
            }
            wire.push(b);
        }
        wire.extend(b".\r\n");
        wire
    }

    /// A dot beside any mix of bare CRs and LFs, followed by a second envelope, is one message: the sequence and the
    /// envelope are body text, and no command in it is executed. At every place the stream can be cut.
    #[test]
    fn only_crlf_dot_crlf_ends_a_message() {
        const ENVELOPE: &str = "MAIL FROM:<x@y>\r\nRCPT TO:<z@w>\r\nDATA\r\nsecond\r\n";
        let forms = [
            "\n.\n",
            "\r.\r",
            "\n.\r\n",
            "\r\n.\n",
            "\r\n.\r",
            "\r.\r\n",
            "\n.\r",
            "\r.\n",
            // Mixed forms.
            "\n\n.\n\n",
            "\r\r.\r\r",
            "\n\r.\r\n",
            "\n\r.\n\r",
            "\r\r\n.\r\r\n",
            "\r\n.\r\r\n",
            "\r\n.\n\r\n",
            "\r\n.\r.\r\n",
            "\r\n.\n.\r\n",
            "\r\n..\r\n",
            "\r\n.\0\r\n",
            "\r\n. \r\n",
            "\r\n\0.\r\n",
            "\r\n .\r\n",
            "\n.\r\n\n.\r\n",
            "\r.\r\n\r.\r\n",
        ];
        for form in forms {
            for start in ["first", "first\r\n", ""] {
                let sent = format!("{start}{form}{ENVELOPE}");
                let wire = format!("{sent}.\r\n");
                // With no dot at the start of a CRLF line the bytes are kept exactly; otherwise that one dot is removed.
                let at = if sent.starts_with('.') {
                    Some(0)
                } else {
                    sent.find("\r\n.").map(|n| n + 2)
                };
                let mut expected = sent.clone();
                if let Some(at) = at {
                    expected.remove(at);
                }
                assert!(expected.ends_with(ENVELOPE));
                assert_eq!(
                    reference(wire.as_bytes()),
                    Some((expected.clone().into_bytes(), &b""[..]))
                );
                let end = format!("end {}", expected.len());
                let script = format!("{START}{wire}NOOP\r\n");
                let steps = after(STARTED, &["body", &end, SENT, OK]);
                let log = check(
                    &format!("{start}{form:?}"),
                    &Shell::default(),
                    &[&script],
                    &steps,
                );
                assert_eq!(log.messages, [expected.into_bytes()]);
                for cut in 1..script.len() {
                    let cut = Shell::default().run(&[script.as_bytes()], |n| {
                        if n == 0 { cut } else { usize::MAX }
                    });
                    assert_eq!((&cut.steps, &cut.messages), (&log.steps, &log.messages));
                }
            }
        }
    }

    /// Bytes that are often the ones the decoder looks at.
    fn bytes(max: usize) -> impl Strategy<Value = Vec<u8>> {
        let byte = prop_oneof![
            3 => Just(b'.'), 3 => Just(b'\r'), 3 => Just(b'\n'), 2 => Just(b'a'), 1 => any::<u8>()
        ];
        prop::collection::vec(byte, 0..max)
    }
    /// Commands, good and bad, and noise between them.
    fn script() -> impl Strategy<Value = Vec<u8>> {
        let part = prop_oneof![
            prop::sample::select(vec![
                "EHLO c\r\n",
                "HELO c\r\n",
                "MAIL FROM:<s@c.test>\r\n",
                "MAIL FROM:<>\r\n",
                "RCPT TO:<a@d.test>\r\n",
                "RCPT TO:<b@none.test>\r\n",
                "RCPT TO:<c@later.test>\r\n",
                "DATA\r\n",
                "RSET\r\n",
                "NOOP\r\n",
                "VRFY x\r\n",
                "STARTTLS\r\n",
                "AUTH\r\n",
                "NOOP\n",
                ".\r\n",
                "\r\n.\r\n",
                "QUIT\r\n",
                START,
                START,
            ])
            .prop_map(|s| s.as_bytes().to_vec()),
            bytes(40),
        ];
        prop::collection::vec(part, 0..30).prop_map(|parts| parts.concat())
    }
    proptest! {
        #[test]
        fn chunks_do_not_matter(script in script(), sizes in prop::collection::vec(1..40usize, 1..20), max_size in 0..60u64) {
            let shell = Shell { limits: Limits { max_size, ..limits() }, data: vec![DataDecision::Go, DataDecision::Busy], ..Shell::default() };
            let whole = shell.run(&[&script], |_| usize::MAX);
            let cut = shell.run(&[&script], |n| sizes[n % sizes.len()]);
            prop_assert_eq!(whole.steps, cut.steps);
            prop_assert_eq!(whole.messages, cut.messages);
            prop_assert_eq!(whole.body, cut.body);
        }
        #[test]
        fn a_sent_message_comes_out_as_it_went_in(x in bytes(300), sizes in prop::collection::vec(1..40usize, 1..20)) {
            let mut message = x;
            if !message.is_empty() && !message.ends_with(b"\r\n") {
                message.extend(b"\r\n");
            }
            let script = [START.as_bytes(), &stuffed(&message), b"NOOP\r\n"].concat();
            let log = Shell::default().run(&[&script], |n| sizes[n % sizes.len()]);
            prop_assert_eq!(log.steps.iter().filter(|s| s.starts_with("end ")).count(), 1);
            prop_assert_eq!(log.steps.last().map(String::as_str), Some(OK));
            prop_assert_eq!(log.messages, vec![message]);
        }
        #[test]
        fn any_bytes_decode_as_the_reference_does(wire in bytes(300), sizes in prop::collection::vec(1..40usize, 1..20)) {
            let script = [START.as_bytes(), &wire].concat();
            let log = Shell::default().run(&[&script], |n| sizes[n % sizes.len()]);
            match reference(&wire) {
                Some((message, _)) => prop_assert_eq!(&log.messages[0], &message),
                None => prop_assert!(log.messages.is_empty()),
            }
        }
        /// A message refused as too large is refused at its end, wherever the limit falls, and nothing past it is kept.
        #[test]
        fn the_limit_is_exact(wire in bytes(120), max_size in 0..60u64) {
            let shell = Shell { limits: Limits { max_size, ..limits() }, ..Shell::default() };
            let log = shell.run(&[START.as_bytes(), &wire, b"\r\n.\r\n"], |_| usize::MAX);
            let wire = [&wire[..], b"\r\n.\r\n"].concat();
            let Some((message, _)) = reference(&wire) else { panic!("no end") };
            let over = message.len() as u64 > max_size;
            if over {
                prop_assert!(log.body.starts_with(&message[..max_size as usize]));
            }
            let first = log.steps.iter().skip(STARTED.len()).find(|s| *s != "body").cloned();
            prop_assert_eq!(first, Some(if over { TOO_LARGE.into() } else { format!("end {}", message.len()) }));
        }
    }
}
