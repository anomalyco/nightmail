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

    #[test]
    fn a_message_is_taken_and_answered() {
        let limits = Limits {
            max_size: 1000,
            max_recipients: 100,
            max_unclaimed: 3,
        };
        let mut mx = Mx::new("mx.test", limits, false, true);
        assert_eq!(mx.greeting(), b"220 mx.test ESMTP\r\n");
        let mut src: &[u8] = b"EHLO c.test\r\nMAIL FROM:<s@c.test>\r\nRCPT TO:<A@d.test>\r\nDATA\r\nhi\r\n..\r\n.\r\nQUIT\r\n";
        let mut body = vec![];
        let mut replies = String::new();
        loop {
            let step = match mx.next(&mut src, &mut body) {
                Step::Rcpt(a) => {
                    assert_eq!(a, "a@d.test");
                    mx.rcpt(RcptDecision::Accept)
                }
                Step::Data => mx.data(DataDecision::Go),
                Step::EndOfData { size } => {
                    assert_eq!((size, mx.mail_from()), (7, "s@c.test"));
                    assert_eq!(mx.recipients(), ["a@d.test"]);
                    mx.finish(Outcome::Accepted("mx-1".into()))
                }
                step => step,
            };
            match step {
                Step::Reply(r) => replies += str::from_utf8(&r).unwrap(),
                Step::Close(r) => {
                    replies += str::from_utf8(&r).unwrap();
                    break;
                }
                Step::Body => (),
                step => panic!("{step:?}"),
            }
        }
        assert_eq!(body, b"hi\r\n.\r\n");
        assert!(replies.contains(
            "250-SIZE 1000\r\n250-8BITMIME\r\n250-ENHANCEDSTATUSCODES\r\n250 STARTTLS\r\n"
        ));
        assert!(replies.ends_with(
            "354 End data with <CRLF>.<CRLF>\r\n250 2.0.0 Ok: mx-1\r\n221 2.0.0 Bye\r\n"
        ));
        assert!(src.is_empty());
    }
}
