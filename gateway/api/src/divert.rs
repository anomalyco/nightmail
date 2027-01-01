//! Process-wide cache of active `runtime_overrides` diversion rules.
//!
//! A row that asks this server to step aside carries `value.divert` (`routes` and/or `dispatch`).
//! An active global `origin.read_sample_rate = 0` row also diverts every route (`*`) for everyone.
//! Workspace-scoped route rules cache the hashes of that workspace's live `api_keys`; if a
//! workspace has too many keys to keep in memory, that rule falls back to diverting for everyone.
//! Row payloads, `reason`, and key hashes are never logged.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use axum::http::Method;
use serde_json::Value;
use tokio::sync::watch;
use tokio::time::{MissedTickBehavior, interval_at};
use tokio_postgres::Row;

use crate::clock;
use crate::db::{Database, Statement};
use crate::log;

pub(crate) const CACHE_TTL_MS: i64 = 15_000;
pub(crate) const FAIL_BACKOFF_MS: i64 = 15_000;
const LOAD_WARN_COOLDOWN_MS: i64 = 30_000;
const REFRESH_INTERVAL: Duration = Duration::from_secs(15);
const MAX_KEYS_PER_WORKSPACE: usize = 512;
const MAX_TOTAL_KEYS: usize = 8_192;
/// 2^53 milliseconds: the last `expires_at_ms` a `float8` holds to the millisecond.
const MAX_EXPIRES_AT_MS: f64 = 9_007_199_254_740_992.0;

/// Active diversion overrides and global `origin.read_sample_rate` rows, newest first, joined to
/// each workspace-scoped route rule's live `api_keys.hash` values (capped at
/// `MAX_KEYS_PER_WORKSPACE + 1` so overflow is visible without reading the rest).
static DIVERT_SELECT: Statement = Statement::read(
    "divert_select",
    &[],
    "WITH active AS (\
       SELECT r.id, r.key, r.value, r.version, r.created_at, \
              r.scope->>'workspaceId' AS workspace_id, \
              (r.scope IS NULL OR r.scope = 'null'::jsonb) AS is_global, \
              (extract(epoch FROM r.expires_at) * 1000)::float8 AS expires_at_ms \
       FROM runtime_overrides r \
       WHERE r.ended_at IS NULL AND r.expires_at > now() \
         AND (\
           (jsonb_typeof(r.value) = 'object' AND jsonb_typeof(r.value->'divert') = 'object') \
           OR (r.key = 'origin.read_sample_rate' AND (r.scope IS NULL OR r.scope = 'null'::jsonb))\
         ) \
       ORDER BY r.version DESC, r.created_at DESC, r.id DESC \
       LIMIT 200\
     ) \
     SELECT a.key, a.value, a.workspace_id, a.is_global, a.expires_at_ms, k.hashes \
     FROM active a \
     LEFT JOIN LATERAL (\
       SELECT array_agg(ak.hash) AS hashes \
       FROM (\
         SELECT hash FROM api_keys \
         WHERE workspace_id = a.workspace_id \
           AND revoked_at IS NULL \
           AND (expires_at IS NULL OR expires_at > now()) \
         LIMIT 513\
       ) ak\
     ) k ON a.workspace_id IS NOT NULL \
        AND jsonb_typeof(a.value->'divert'->'routes') = 'array' \
     ORDER BY a.version DESC, a.created_at DESC, a.id DESC",
);

/// Statements owned by this module, registered in `db::statements()` for `--check-statements`.
pub(crate) fn statements() -> [&'static Statement; 1] {
    [&DIVERT_SELECT]
}

/// One entry of `value.divert.routes`, mirroring `api/src/adapters/divert.ts`.
#[derive(Clone, Debug, PartialEq, Eq)]
enum RouteSelector {
    All,
    Sends,
    Writes,
    Reads,
    Prefix {
        method: Option<String>,
        prefix: String,
    },
}

impl RouteSelector {
    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "*" => return Some(Self::All),
            "sends" => return Some(Self::Sends),
            "writes" => return Some(Self::Writes),
            "reads" => return Some(Self::Reads),
            _ => {}
        }
        if raw.starts_with('/') {
            return Some(Self::Prefix {
                method: None,
                prefix: raw.to_owned(),
            });
        }
        let (method, prefix) = raw.split_once(' ')?;
        if method.is_empty()
            || !method.bytes().all(|b| b.is_ascii_alphabetic())
            || !prefix.starts_with('/')
        {
            return None;
        }
        Some(Self::Prefix {
            method: Some(method.to_ascii_uppercase()),
            prefix: prefix.to_owned(),
        })
    }

    fn matches(&self, method: &Method, path: &str) -> bool {
        match self {
            Self::All => true,
            Self::Sends => *method == Method::POST && is_send_path(path),
            Self::Writes => *method != Method::GET,
            Self::Reads => *method == Method::GET,
            Self::Prefix {
                method: want,
                prefix,
            } => {
                want.as_deref()
                    .is_none_or(|want| method.as_str().eq_ignore_ascii_case(want))
                    && path_matches_prefix(path, prefix)
            }
        }
    }
}

/// Matches `^/v1/(?:emails/(?:send|batch)|campaigns/[^/]+/(?:send|schedule|test)|endpoints/[^/]+/verification|inbound/threads(?:/[^/]+/reply)?)$`.
fn is_send_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/v1/") else {
        return false;
    };
    if matches!(rest, "emails/send" | "emails/batch" | "inbound/threads") {
        return true;
    }
    if let Some(tail) = rest.strip_prefix("campaigns/") {
        return tail.split_once('/').is_some_and(|(id, action)| {
            !id.is_empty() && matches!(action, "send" | "schedule" | "test")
        });
    }
    if let Some(tail) = rest.strip_prefix("endpoints/") {
        return tail
            .split_once('/')
            .is_some_and(|(id, action)| !id.is_empty() && action == "verification");
    }
    if let Some(tail) = rest.strip_prefix("inbound/threads/") {
        return tail
            .split_once('/')
            .is_some_and(|(id, action)| !id.is_empty() && action == "reply");
    }
    false
}

fn path_matches_prefix(path: &str, prefix: &str) -> bool {
    path == prefix
        || path
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with('/'))
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum RouteScope {
    Everyone,
    Keys(HashSet<String>),
}

/// One parsed diversion rule in force until `expires_at_ms`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DivertRule {
    routes: Vec<RouteSelector>,
    route_scope: RouteScope,
    dispatch: bool,
    workspace_id: Option<String>,
    expires_at_ms: i64,
}

struct RawRow {
    key: String,
    value: Value,
    workspace_id: Option<String>,
    is_global: bool,
    expires_at_ms: f64,
    /// `Err(())` means the `hashes` column failed to decode; callers fail open toward diverting.
    hashes: Result<Option<Vec<String>>, ()>,
}

impl RawRow {
    fn from_pg(row: &Row) -> Option<Self> {
        Some(Self {
            key: row.try_get("key").ok()?,
            value: row.try_get("value").ok()?,
            workspace_id: row.try_get("workspace_id").ok()?,
            is_global: row.try_get("is_global").ok()?,
            expires_at_ms: row.try_get("expires_at_ms").ok()?,
            hashes: row.try_get("hashes").map_err(|_| ()),
        })
    }
}

fn parse_expiry_ms(raw: f64) -> Option<i64> {
    if !raw.is_finite() || !(0.0..=MAX_EXPIRES_AT_MS).contains(&raw) {
        return None;
    }
    Some(raw.ceil() as i64)
}

fn parse_sample_rate(value: &Value) -> Option<f64> {
    let rate = value.as_f64().or_else(|| {
        value
            .as_object()
            .and_then(|obj| obj.get("value"))
            .and_then(Value::as_f64)
    })?;
    (rate.is_finite() && (0.0..=1.0).contains(&rate)).then_some(rate)
}

fn parse_rows(rows: impl IntoIterator<Item = RawRow>, now_ms: i64) -> Vec<DivertRule> {
    let mut out = Vec::new();
    let mut seen_sample_rate = false;
    let mut total_keys: usize = 0;

    for row in rows {
        let Some(expires_at_ms) = parse_expiry_ms(row.expires_at_ms) else {
            continue;
        };
        if expires_at_ms <= now_ms {
            continue;
        }
        if row.key == "origin.read_sample_rate"
            && row.is_global
            && !seen_sample_rate
            && let Some(rate) = parse_sample_rate(&row.value)
        {
            seen_sample_rate = true;
            if rate == 0.0 {
                out.push(DivertRule {
                    routes: vec![RouteSelector::All],
                    route_scope: RouteScope::Everyone,
                    dispatch: false,
                    workspace_id: None,
                    expires_at_ms,
                });
            }
        }
        let Some(divert) = row
            .value
            .as_object()
            .and_then(|obj| obj.get("divert"))
            .and_then(Value::as_object)
        else {
            continue;
        };
        let routes: Vec<RouteSelector> = divert
            .get("routes")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .filter_map(RouteSelector::parse)
                    .collect()
            })
            .unwrap_or_default();
        let dispatch = divert.get("dispatch").and_then(Value::as_bool) == Some(true);
        if routes.is_empty() && !dispatch {
            continue;
        }
        let workspace_id = row.workspace_id.filter(|id| !id.is_empty());
        let route_scope = if routes.is_empty() || workspace_id.is_none() {
            RouteScope::Everyone
        } else {
            match row.hashes {
                Ok(None) => RouteScope::Keys(HashSet::new()),
                Ok(Some(list))
                    if list.len() <= MAX_KEYS_PER_WORKSPACE
                        && total_keys.saturating_add(list.len()) <= MAX_TOTAL_KEYS =>
                {
                    total_keys = total_keys.saturating_add(list.len());
                    RouteScope::Keys(list.into_iter().collect())
                }
                Ok(Some(_)) | Err(()) => RouteScope::Everyone,
            }
        };
        out.push(DivertRule {
            routes,
            route_scope,
            dispatch,
            workspace_id,
            expires_at_ms,
        });
    }
    out
}

/// Whether any unexpired rule diverts `method path` for everyone or for the caller's key hash.
/// `key_hash` is invoked at most once, and only when a workspace-scoped rule matches the route.
pub(crate) fn matches_request(
    rules: &[DivertRule],
    now_ms: i64,
    method: &Method,
    path: &str,
    key_hash: impl FnOnce() -> Option<String>,
) -> bool {
    let mut compute = Some(key_hash);
    let mut resolved: Option<Option<String>> = None;
    for rule in rules {
        if rule.expires_at_ms <= now_ms {
            continue;
        }
        if !rule.routes.iter().any(|sel| sel.matches(method, path)) {
            continue;
        }
        match &rule.route_scope {
            RouteScope::Everyone => return true,
            RouteScope::Keys(keys) if keys.is_empty() => continue,
            RouteScope::Keys(keys) => {
                let hash = resolved
                    .get_or_insert_with(|| compute.take().and_then(|f| f()))
                    .as_deref();
                if hash.is_some_and(|h| keys.contains(h)) {
                    return true;
                }
            }
        }
    }
    false
}

/// Whether any unexpired rule diverts dispatch globally or for `workspace_id`.
pub(crate) fn dispatch_diverted(rules: &[DivertRule], workspace_id: &str, now_ms: i64) -> bool {
    rules.iter().any(|rule| {
        rule.dispatch
            && rule.expires_at_ms > now_ms
            && rule
                .workspace_id
                .as_deref()
                .is_none_or(|ws| ws == workspace_id)
    })
}

type Rules = Arc<Vec<DivertRule>>;
type Shared = Option<Rules>;

struct Flight {
    id: u64,
    done: watch::Receiver<Shared>,
}

#[derive(Default)]
struct CacheInner {
    /// Set by `main` once the live server starts so request-path tests with mock databases do not
    /// receive unexpected diversion queries.
    live: bool,
    rules: Option<(Rules, i64)>,
    retry_after_ms: i64,
    last_warn_ms: i64,
    flight: Option<Flight>,
    next_flight_id: u64,
}

impl CacheInner {
    fn is_fresh(&self, now_ms: i64) -> bool {
        self.rules
            .as_ref()
            .is_some_and(|(_, fetched_at_ms)| now_ms.saturating_sub(*fetched_at_ms) < CACHE_TTL_MS)
    }

    fn is_settled(&self, now_ms: i64) -> bool {
        self.is_fresh(now_ms) || now_ms < self.retry_after_ms
    }

    fn current(&self) -> Rules {
        self.rules
            .as_ref()
            .map_or_else(|| Arc::new(Vec::new()), |(rules, _)| Arc::clone(rules))
    }

    fn unexpired(&self, now_ms: i64) -> Rules {
        let Some((rules, _)) = &self.rules else {
            return Arc::new(Vec::new());
        };
        if rules.iter().all(|rule| rule.expires_at_ms > now_ms) {
            return Arc::clone(rules);
        }
        Arc::new(
            rules
                .iter()
                .filter(|rule| rule.expires_at_ms > now_ms)
                .cloned()
                .collect(),
        )
    }
}

enum Plan<'c> {
    Settled(Rules),
    Join(watch::Receiver<Shared>),
    Lead(FlightGuard<'c>),
}

struct FlightGuard<'c> {
    cache: &'c DivertCache,
    id: u64,
    answer: watch::Sender<Shared>,
}

impl Drop for FlightGuard<'_> {
    fn drop(&mut self) {
        let mut inner = self.cache.lock();
        if inner
            .flight
            .as_ref()
            .is_some_and(|flight| flight.id == self.id)
        {
            inner.flight = None;
        }
    }
}

/// Process-local TTL cache for active diversion rules. Never holds its mutex across `.await`.
#[derive(Default)]
pub(crate) struct DivertCache {
    inner: Mutex<CacheInner>,
}

impl DivertCache {
    /// Enables on-demand refreshes from `should_divert` for a running server.
    pub(crate) fn enable(&self) {
        self.lock().live = true;
    }

    /// Returns the cached non-empty rules and check timestamp for an incoming request, refreshing
    /// only when `enable()` has been called and the cache is stale and outside backoff. When there
    /// are no rules, this takes a single mutex lock and returns `None` without allocating or
    /// awaiting.
    pub(crate) async fn active_for_request(&self, db: &Database) -> Option<(Rules, i64)> {
        let now_ms = clock::unix_ms();
        let plan = {
            let mut inner = self.lock();
            if !inner.live || inner.is_settled(now_ms) {
                let (rules, _) = inner.rules.as_ref()?;
                if rules.is_empty() {
                    return None;
                }
                Plan::Settled(Arc::clone(rules))
            } else {
                self.join_or_lead(&mut inner)
            }
        };
        let (rules, check_ms) = match plan {
            Plan::Settled(rules) => (rules, now_ms),
            other => (self.resolve(db, other, now_ms).await, clock::unix_ms()),
        };
        (!rules.is_empty()).then_some((rules, check_ms))
    }

    /// Returns cached rules, refreshing from Postgres (one flight at a time) when stale and
    /// outside failure backoff.
    pub(crate) async fn load(&self, db: &Database) -> Rules {
        let now_ms = clock::unix_ms();
        let plan = self.plan(now_ms);
        self.resolve(db, plan, now_ms).await
    }

    /// Keeps the cache warm in the background while the server runs, stopping on `shutdown`.
    pub(crate) async fn refresh_every(&self, db: &Database, mut shutdown: watch::Receiver<()>) {
        let mut ticks = interval_at(tokio::time::Instant::now(), REFRESH_INTERVAL);
        ticks.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                biased;
                _ = shutdown.changed() => break,
                _ = ticks.tick() => {}
            }
            drop(self.load(db).await);
        }
    }

    fn lock(&self) -> MutexGuard<'_, CacheInner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn plan(&self, now_ms: i64) -> Plan<'_> {
        let mut inner = self.lock();
        if inner.is_settled(now_ms) {
            return Plan::Settled(inner.current());
        }
        self.join_or_lead(&mut inner)
    }

    fn join_or_lead(&self, inner: &mut CacheInner) -> Plan<'_> {
        if let Some(flight) = &inner.flight {
            return Plan::Join(flight.done.clone());
        }
        let id = inner.next_flight_id.wrapping_add(1);
        inner.next_flight_id = id;
        let (answer, done) = watch::channel(None);
        inner.flight = Some(Flight { id, done });
        Plan::Lead(FlightGuard {
            cache: self,
            id,
            answer,
        })
    }

    async fn resolve(&self, db: &Database, mut plan: Plan<'_>, now_ms: i64) -> Rules {
        let started = Instant::now();
        loop {
            match plan {
                Plan::Settled(rules) => return rules,
                Plan::Join(mut done) => {
                    let shared = match done.wait_for(Option::is_some).await {
                        Ok(rules) => rules.clone(),
                        Err(_) => None,
                    };
                    if let Some(rules) = shared {
                        return rules;
                    }
                    plan = self.plan(later(now_ms, started));
                }
                Plan::Lead(flight) => {
                    let read = db.query(&DIVERT_SELECT, &[]).await;
                    let done_ms = later(now_ms, started);
                    let rules = match read {
                        Ok(raw) => {
                            let parsed =
                                parse_rows(raw.iter().filter_map(RawRow::from_pg), done_ms);
                            self.store(parsed, done_ms)
                        }
                        Err(failure) => {
                            self.failed(done_ms, failure.database_code.as_deref(), failure.code)
                        }
                    };
                    drop(flight.answer.send_replace(Some(Arc::clone(&rules))));
                    return rules;
                }
            }
        }
    }

    fn store(&self, rules: Vec<DivertRule>, fetched_at_ms: i64) -> Rules {
        let rules = Arc::new(rules);
        let mut inner = self.lock();
        inner.retry_after_ms = 0;
        inner.rules = Some((Arc::clone(&rules), fetched_at_ms));
        rules
    }

    fn failed(&self, at_ms: i64, database_code: Option<&str>, error_name: &'static str) -> Rules {
        let (fallback, stale_kept, warn) = {
            let mut inner = self.lock();
            inner.retry_after_ms = at_ms.saturating_add(FAIL_BACKOFF_MS);
            let warn = at_ms.saturating_sub(inner.last_warn_ms) >= LOAD_WARN_COOLDOWN_MS;
            if warn {
                inner.last_warn_ms = at_ms;
            }
            (inner.unexpired(at_ms), inner.rules.is_some(), warn)
        };
        if warn {
            let mut fields = vec![
                ("code", Value::from("DIVERT_OVERRIDES_LOAD_FAILED")),
                ("staleKept", Value::from(stale_kept)),
            ];
            if let Some(code) = database_code {
                fields.push(("databaseCode", Value::from(code)));
            }
            fields.push(("errorName", Value::from(error_name)));
            log::write("warn", fields);
        }
        fallback
    }

    #[cfg(test)]
    pub(crate) fn seed_for_test(&self, rules: Vec<DivertRule>, fetched_at_ms: i64) {
        drop(self.store(rules, fetched_at_ms));
    }

    #[cfg(test)]
    pub(crate) fn global_route_rule_for_test(selector: &str, expires_at_ms: i64) -> DivertRule {
        DivertRule {
            routes: RouteSelector::parse(selector).into_iter().collect(),
            route_scope: RouteScope::Everyone,
            dispatch: false,
            workspace_id: None,
            expires_at_ms,
        }
    }
}

fn later(base_ms: i64, started: Instant) -> i64 {
    let elapsed = i64::try_from(started.elapsed().as_millis()).unwrap_or(i64::MAX);
    base_ms.saturating_add(elapsed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: i64 = 1_700_000_000_000;
    const FAR: f64 = 1_700_000_060_000.0;

    fn raw(
        key: &str,
        value: Value,
        workspace_id: Option<&str>,
        is_global: bool,
        expires_at_ms: f64,
        hashes: Result<Option<Vec<String>>, ()>,
    ) -> RawRow {
        RawRow {
            key: key.to_owned(),
            value,
            workspace_id: workspace_id.map(str::to_owned),
            is_global,
            expires_at_ms,
            hashes,
        }
    }

    #[test]
    fn route_selectors_match_contract() {
        let m = |sel: &str, method: &Method, path: &str| {
            RouteSelector::parse(sel).is_some_and(|s| s.matches(method, path))
        };
        assert!(m("*", &Method::GET, "/v1/anything"));
        assert!(m("*", &Method::DELETE, "/v1/emails/1"));
        assert!(m("reads", &Method::GET, "/v1/emails"));
        assert!(!m("reads", &Method::POST, "/v1/emails"));
        assert!(!m("writes", &Method::GET, "/v1/emails"));
        assert!(m("writes", &Method::POST, "/v1/emails"));
        assert!(m("writes", &Method::HEAD, "/v1/emails"));

        for path in [
            "/v1/emails/send",
            "/v1/emails/batch",
            "/v1/campaigns/c1/send",
            "/v1/campaigns/c1/schedule",
            "/v1/campaigns/c1/test",
            "/v1/endpoints/ep1/verification",
            "/v1/inbound/threads",
            "/v1/inbound/threads/t1/reply",
        ] {
            assert!(m("sends", &Method::POST, path), "{path}");
            assert!(!m("sends", &Method::GET, path), "GET {path}");
        }
        for path in [
            "/v1/emails/send/",
            "/v1/emails/other",
            "/v1/campaigns//send",
            "/v1/campaigns/a/b/send",
            "/v1/campaigns/c1/pause",
            "/v1/endpoints/ep1/verify",
            "/v1/inbound/threads/",
            "/v1/inbound/threads/t1",
            "/v1/inbound/threads/t1/reply/extra",
        ] {
            assert!(!m("sends", &Method::POST, path), "{path}");
        }

        assert!(m("/v1/emails", &Method::GET, "/v1/emails"));
        assert!(m("/v1/emails", &Method::POST, "/v1/emails/123"));
        assert!(!m("/v1/emails", &Method::GET, "/v1/emails2"));
        assert!(m("POST /v1/emails", &Method::POST, "/v1/emails/send"));
        assert!(!m("POST /v1/emails", &Method::GET, "/v1/emails/send"));
        assert!(RouteSelector::parse("POST  /v1/emails").is_none());
        assert!(RouteSelector::parse("unknown").is_none());
    }

    #[test]
    fn workspace_key_scoping_and_overflow_fallback() {
        let scoped = parse_rows(
            [raw(
                "screen.classifier",
                json!({ "value": "flag", "divert": { "routes": ["sends"], "dispatch": true } }),
                Some("ws_1"),
                false,
                FAR,
                Ok(Some(vec!["hash_a".into()])),
            )],
            NOW,
        );
        assert!(matches_request(
            &scoped,
            NOW,
            &Method::POST,
            "/v1/emails/send",
            || Some("hash_a".into()),
        ));
        assert!(!matches_request(
            &scoped,
            NOW,
            &Method::POST,
            "/v1/emails/send",
            || Some("hash_b".into()),
        ));
        assert!(!matches_request(
            &scoped,
            NOW,
            &Method::POST,
            "/v1/emails/send",
            || None,
        ));
        // Non-matching route does not compute the credential hash.
        let mut called = false;
        assert!(!matches_request(
            &scoped,
            NOW,
            &Method::GET,
            "/v1/emails",
            || {
                called = true;
                Some("hash_a".into())
            },
        ));
        assert!(!called);
        assert!(dispatch_diverted(&scoped, "ws_1", NOW));
        assert!(!dispatch_diverted(&scoped, "ws_2", NOW));

        // More than MAX_KEYS_PER_WORKSPACE falls back to diverting routes for everyone, while
        // dispatch stays scoped to the workspace.
        let many: Vec<String> = (0..=MAX_KEYS_PER_WORKSPACE)
            .map(|i| format!("h{i}"))
            .collect();
        let overflow = parse_rows(
            [raw(
                "screen.classifier",
                json!({ "value": "flag", "divert": { "routes": ["sends"], "dispatch": true } }),
                Some("ws_big"),
                false,
                FAR,
                Ok(Some(many)),
            )],
            NOW,
        );
        assert!(matches_request(
            &overflow,
            NOW,
            &Method::POST,
            "/v1/emails/send",
            || None,
        ));
        assert!(dispatch_diverted(&overflow, "ws_big", NOW));
        assert!(!dispatch_diverted(&overflow, "ws_other", NOW));

        // Source-only scope (no workspaceId) counts as everyone.
        let source_only = parse_rows(
            [raw(
                "screen.classifier",
                json!({ "value": "flag", "divert": { "routes": ["reads"], "dispatch": true } }),
                None,
                false,
                FAR,
                Ok(None),
            )],
            NOW,
        );
        assert!(matches_request(
            &source_only,
            NOW,
            &Method::GET,
            "/v1/emails",
            || None,
        ));
        assert!(dispatch_diverted(&source_only, "ws_any", NOW));
    }

    #[test]
    fn global_read_sample_rate_zero_diverts_all_and_respects_newest() {
        let zero = parse_rows(
            [raw(
                "origin.read_sample_rate",
                json!(0),
                None,
                true,
                FAR,
                Ok(None),
            )],
            NOW,
        );
        assert!(matches_request(
            &zero,
            NOW,
            &Method::GET,
            "/v1/emails",
            || None,
        ));
        assert!(matches_request(
            &zero,
            NOW,
            &Method::POST,
            "/v1/emails/send",
            || None,
        ));
        // A newer non-zero global row supersedes an older zero row.
        let superseded = parse_rows(
            [
                raw(
                    "origin.read_sample_rate",
                    json!(0.5),
                    None,
                    true,
                    FAR,
                    Ok(None),
                ),
                raw(
                    "origin.read_sample_rate",
                    json!(0),
                    None,
                    true,
                    FAR,
                    Ok(None),
                ),
            ],
            NOW,
        );
        assert!(superseded.is_empty());
        // Scoped origin.read_sample_rate is ignored.
        let scoped = parse_rows(
            [raw(
                "origin.read_sample_rate",
                json!(0),
                None,
                false,
                FAR,
                Ok(None),
            )],
            NOW,
        );
        assert!(scoped.is_empty());
    }

    #[test]
    fn cache_ttl_backoff_expiry_and_single_flight() {
        let cache = DivertCache::default();
        let rule = DivertCache::global_route_rule_for_test("*", NOW + 20_000);
        cache.seed_for_test(vec![rule], NOW);
        assert!(matches!(
            cache.plan(NOW + CACHE_TTL_MS - 1),
            Plan::Settled(_)
        ));
        let lead = cache.plan(NOW + CACHE_TTL_MS);
        assert!(matches!(lead, Plan::Lead(_)));
        assert!(matches!(cache.plan(NOW + CACHE_TTL_MS), Plan::Join(_)));
        drop(lead);

        // Failure keeps unexpired rows and backs off for FAIL_BACKOFF_MS.
        let kept = cache.failed(NOW + CACHE_TTL_MS, Some("57014"), "DATABASE_TIMEOUT");
        assert_eq!(kept.len(), 1);
        assert!(matches!(
            cache.plan(NOW + CACHE_TTL_MS + FAIL_BACKOFF_MS - 1),
            Plan::Settled(_)
        ));
        // Once the row's own expiry passes, it stops matching even during backoff.
        assert!(!matches_request(
            &kept,
            NOW + 20_000,
            &Method::GET,
            "/v1/emails",
            || None,
        ));
        assert!(matches!(
            cache.plan(NOW + CACHE_TTL_MS + FAIL_BACKOFF_MS),
            Plan::Lead(_)
        ));
    }

    #[test]
    fn statement_is_read_only_and_matches_key_cap() {
        let sql = DIVERT_SELECT.sql;
        assert!(DIVERT_SELECT.params.is_empty());
        assert!(!sql.contains("reason"));
        assert!(sql.contains(&format!("LIMIT {}", MAX_KEYS_PER_WORKSPACE + 1)));
        let upper = sql.to_ascii_uppercase();
        for forbidden in ["INSERT", "UPDATE", "DELETE", "FOR SHARE", "SET_CONFIG"] {
            assert!(!upper.contains(forbidden), "{forbidden}");
        }
    }
}
