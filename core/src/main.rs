//! kai-core: the part of Kai that watches the Mac and keeps Kai from using it up.
//!
//! The engine (Node) starts this and talks to it in lines of JSON, one object a line, over stdin and stdout.
//!
//!   engine -> core
//!     {"op":"state","enginePid":123,"tasksMax":4,"tasks":[{"id":41}],"qos":"auto"}
//!         what's running now (sent whenever it changes; every field is optional)
//!     {"op":"snapshot","id":"x"}     -> {"re":"x","snapshot":{...}}   the same as a tick, plus Kai's biggest processes
//!     {"op":"embed","id":"y","kind":"ask","texts":["..."]}
//!                                    -> {"re":"y","embed":{"vectors":[[...]],"ms":4}}   or {"re":"y","error":"..."}
//!                                    text to vectors with the model in ~/.jarvis/models/embed (embed.rs); "kind" is
//!                                    "ask" for something he said, "note" for a note
//!     {"op":"bye"}                   give every process its priority back and exit
//!
//!   core -> engine
//!     {"ev":"ready",...}             once, at the start
//!     {"ev":"tick",...}              how things stand: memory, the level, how much may run, what each task holds.
//!                                    Sent when something changes, and every 10-20 s regardless.
//!     {"ev":"pressure","from":"normal","to":"warn","why":"..."}       the level changed
//!     {"ev":"qos","background":true,"why":"...","procs":7}            task processes moved behind his work (he's at
//!                                    the Mac and the processor is saturated, or memory has run out), or back
//!     {"ev":"note","text":"..."}     something worth a line in the log
//!
//! It exits when the engine does (stdin closes), so it can never be left running alone.
//! `kai-core once` prints one look at the machine and exits (`--json` for JSON, `--engine PID` to count everything
//! under the engine as Kai's). `kai-core embed` reads one {"kind":…,"texts":[…]} on stdin and prints the vectors, for
//! when the engine isn't running (the command line).

mod embed;
mod policy;
mod qos;
mod sample;
mod tree;

use policy::{admit, raw_level, Admit, Gauge, Level, QosMode, Reading, Smooth, SwapTrend, Tuning, Yield, YieldInput};
use sample::{Sample, Sampler};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Write};
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tree::{attribute, Attribution, Stray, TaskUse};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const MB: u64 = 1 << 20;
/// At the Mac: a key press or pointer move within this long (the engine's own line for "active").
const ACTIVE_WITHIN_SEC: u64 = 120;

// ---------------------------------------------------------------- what the engine says

#[derive(Deserialize)]
struct TaskIn {
    id: u32,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct StateIn {
    engine_pid: Option<u32>,
    tasks_max: Option<u32>,
    tasks: Option<Vec<TaskIn>>,
    /// true/false: take the engine's word for whether he's at the Mac; "auto" or null: read it here.
    active: Option<serde_json::Value>,
    qos: Option<QosMode>,
    /// A drill: "warn" / "critical" / "normal" holds that level whatever memory says; "auto" or null ends it.
    force_level: Option<serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum In {
    State(StateIn),
    Snapshot {
        #[serde(default)]
        id: Option<String>,
    },
    Embed(EmbedIn),
    Bye,
}

#[derive(Deserialize)]
struct EmbedIn {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    kind: Option<String>,
    texts: Vec<String>,
    /// For checking the tokenizer: also say which token numbers each text became.
    #[serde(default)]
    tokens: bool,
}

/// The most texts taken in one request, and the most of one text that's looked at (the model reads far less).
const EMBED_MAX_TEXTS: usize = 256;
const EMBED_MAX_CHARS: usize = 20_000;

fn embed_all(e: &embed::Embedder, req: &EmbedIn) -> Result<Vec<Vec<f32>>, String> {
    if req.texts.len() > EMBED_MAX_TEXTS {
        return Err(format!("{} texts in one request; the most is {EMBED_MAX_TEXTS}", req.texts.len()));
    }
    let kind = if req.kind.as_deref() == Some("ask") { embed::Kind::Ask } else { embed::Kind::Note };
    Ok(req
        .texts
        .iter()
        .map(|t| {
            let end = t.char_indices().nth(EMBED_MAX_CHARS).map_or(t.len(), |(i, _)| i);
            e.embed(&t[..end], kind)
        })
        .collect())
}

/// The thread that turns text into vectors, so a long batch never holds up the watching. None: no model here.
fn start_embedder() -> (Option<mpsc::Sender<EmbedIn>>, serde_json::Value) {
    let dir = embed::model_dir();
    let model = match embed::Embedder::load(&dir) {
        Ok(m) => m,
        Err(why) => return (None, serde_json::json!({ "ready": false, "why": why, "dir": dir })),
    };
    let info = serde_json::json!({ "ready": true, "id": model.manifest.id, "dims": model.dims(), "maxTokens": model.manifest.max_tokens });
    let (tx, rx) = mpsc::channel::<EmbedIn>();
    std::thread::spawn(move || {
        for req in rx {
            let started = Instant::now();
            match embed_all(&model, &req) {
                Ok(vectors) => say(&serde_json::json!({ "re": req.id, "embed": { "vectors": vectors, "ms": started.elapsed().as_millis() as u64 } })),
                Err(e) => say(&serde_json::json!({ "re": req.id, "error": e })),
            }
        }
    });
    (Some(tx), info)
}

enum Msg {
    Line(String),
    Closed,
}

// ---------------------------------------------------------------- what we say

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct MemOut {
    total_mb: u64,
    used_mb: u64,
    used_pct: u32,
    available_mb: u64,
    swap_used_mb: u64,
    swap_total_mb: u64,
    /// How fast swap is growing, MB a minute (negative: shrinking).
    swap_growth_mb_min: i64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TopOut {
    pid: u32,
    name: String,
    rss_mb: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    task: Option<u32>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Picture {
    /// Milliseconds since 1970.
    at: u64,
    level: Level,
    why: String,
    mem: MemOut,
    /// Whole-machine processor use, smoothed, 0-100.
    cpu: f64,
    /// He's at the Mac right now.
    active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    idle_sec: Option<u64>,
    admit: Admit,
    /// Task processes are running at background priority.
    background: bool,
    tasks: Vec<TaskUse>,
    strays: Vec<Stray>,
    kai_rss_mb: u64,
    kai_procs: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    top: Option<Vec<TopOut>>,
}

fn say(value: &serde_json::Value) {
    let mut out = std::io::stdout().lock();
    // The engine has gone if this fails: nothing left to do here.
    if writeln!(out, "{value}").is_err() || out.flush().is_err() {
        std::process::exit(0);
    }
}

fn event(ev: &str, mut body: serde_json::Value) {
    if let Some(map) = body.as_object_mut() {
        map.insert("ev".into(), ev.into());
    }
    say(&body);
}

// ---------------------------------------------------------------- the core

struct Core {
    sampler: Sampler,
    tuning: Tuning,
    gauge: Gauge,
    level_why: String,
    swap: SwapTrend,
    cpu: Smooth,
    yielding: Yield,
    applier: qos::Applier,
    engine: Option<u32>,
    tasks_max: u32,
    live: Option<HashSet<u32>>,
    active_override: Option<bool>,
    force_level: Option<Level>,
    qos: QosMode,
    started: Instant,
    last_sig: String,
    last_emit_ms: u64,
}

fn env_num<T: std::str::FromStr>(name: &str) -> Option<T> {
    std::env::var(name).ok().and_then(|v| v.trim().parse().ok())
}

fn tuning_from_env() -> Tuning {
    let mut t = Tuning::default();
    if let Some(v) = env_num::<u32>("KAI_CORE_WARN_PCT") {
        t.warn_used_pct = v.clamp(50, 99);
    }
    if let Some(v) = env_num::<u32>("KAI_CORE_CRITICAL_PCT") {
        t.critical_used_pct = v.clamp(60, 100);
    }
    if let Some(v) = env_num::<u32>("KAI_CORE_WARN_SLOTS") {
        t.warn_slots = v.clamp(1, 8);
        t.warn_slots_away = t.warn_slots_away.max(t.warn_slots);
    }
    if let Some(v) = env_num::<u32>("KAI_CORE_WARN_SLOTS_AWAY") {
        t.warn_slots_away = v.clamp(1, 8);
    }
    if let Some(v) = env_num::<u64>("KAI_CORE_RAMP_MS") {
        t.ramp_ms = v.min(120_000);
    }
    if let Some(v) = env_num::<f32>("KAI_CORE_CPU_HOT") {
        t.cpu_hot = v.clamp(30.0, 100.0);
    }
    // How long things must look calmer before the level comes down (drills and tests shorten it).
    if let Some(v) = env_num::<u64>("KAI_CORE_HOLD_MS") {
        t.hold_critical_ms = v.min(600_000);
        t.hold_warn_ms = v.min(600_000);
    }
    t
}

fn qos_from_env() -> QosMode {
    match std::env::var("KAI_CORE_QOS").unwrap_or_default().trim().to_lowercase().as_str() {
        "off" | "0" | "no" | "false" => QosMode::Off,
        "always" => QosMode::Always,
        _ => QosMode::Auto,
    }
}

impl Core {
    fn new() -> Self {
        // SAFETY: getppid has no preconditions.
        let parent = unsafe { libc::getppid() } as u32;
        Core {
            sampler: Sampler::new(),
            tuning: tuning_from_env(),
            gauge: Gauge::default(),
            level_why: String::new(),
            swap: SwapTrend::default(),
            cpu: Smooth::default(),
            yielding: Yield::default(),
            applier: qos::Applier::default(),
            // Until the engine says otherwise, the engine is whoever started us.
            engine: if parent > 1 { Some(parent) } else { None },
            tasks_max: 4,
            live: None,
            active_override: None,
            force_level: None,
            qos: qos_from_env(),
            started: Instant::now(),
            last_sig: String::new(),
            last_emit_ms: 0,
        }
    }

    fn now_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    /// Tasks are running, or their processes are being held back: look often.
    fn working(&self) -> bool {
        self.live.as_ref().is_some_and(|l| !l.is_empty()) || self.yielding.on()
    }

    fn busy(&self) -> bool {
        self.working() || self.gauge.level() != Level::Normal
    }

    /// How long until the next look: every two seconds while tasks run, less often when nothing is going on.
    fn interval(&self) -> Duration {
        Duration::from_secs(if self.working() {
            2
        } else if self.gauge.level() != Level::Normal {
            4
        } else {
            6
        })
    }

    /// One look at the machine and everything decided from it. `serve`: act on it (priorities) and report changes.
    fn look(&mut self, serve: bool) -> (Picture, Attribution, Sample) {
        let now = self.now_ms();
        let s = self.sampler.sample();
        let growth = self.swap.push(now, s.mem.swap_used);
        let (raw, why) = match self.force_level {
            Some(level) => (level, "held there by a drill".to_string()),
            None => raw_level(&Reading { mem: s.mem, os_level: s.os_level, swap_growth_per_min: growth }, &self.tuning),
        };
        let moved = self.gauge.update(raw, now, &self.tuning);
        if raw == self.gauge.level() || self.level_why.is_empty() {
            self.level_why = why.clone();
        }
        if let (true, Some((from, to))) = (serve, moved) {
            event("pressure", serde_json::json!({ "from": from, "to": to, "why": if to > from { why.clone() } else { format!("easing: {why}") } }));
        }

        let active = self.active_override.or(s.idle_sec.map(|i| i < ACTIVE_WITHIN_SEC)).unwrap_or(false);
        let unix = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let a = attribute(&s.procs, self.engine, self.live.as_ref(), unix);
        let cpu = self.cpu.push(s.cpu);
        let task_cpu = a.tasks.iter().map(|t| t.cpu).sum::<f64>() as f32;

        if serve {
            let changed = self.yielding.update(&YieldInput { mode: self.qos, active, level: self.gauge.level(), cpu, task_cpu, now_ms: now }, &self.tuning);
            // Only once the engine has said what's running: nothing is moved on a guess.
            let mut restored = 0;
            if self.live.is_some() && (self.yielding.on() || self.applier.held() > 0) {
                let starts: HashMap<u32, u64> = s.procs.iter().map(|p| (p.pid, p.start)).collect();
                let procs: Vec<(u32, u64)> = a.tasks.iter().flat_map(|t| t.pids.iter()).filter_map(|pid| starts.get(pid).map(|st| (*pid, *st))).collect();
                let r = self.applier.apply(self.yielding.on(), &procs, &starts, &qos::set_background);
                restored = r.changed;
                if let Some(e) = r.refused {
                    event("note", serde_json::json!({ "text": format!("This system won't let task priorities be changed ({e}). Leaving them alone.") }));
                    self.qos = QosMode::Off;
                }
            }
            // Said whenever the decision changes, whether or not there was anything to move just then (a task that
            // starts while it's on is moved on the next look), so the engine never shows a stale "stepping aside".
            if let Some((on, why)) = changed {
                event("qos", serde_json::json!({ "background": on, "why": why, "procs": if on { self.applier.held() as u32 } else { restored } }));
            }
        }

        let picture = Picture {
            at: SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0),
            level: self.gauge.level(),
            why: self.level_why.clone(),
            mem: MemOut {
                total_mb: s.mem.total / MB,
                used_mb: s.mem.used / MB,
                used_pct: s.mem.used_pct(),
                available_mb: s.mem.available / MB,
                swap_used_mb: s.mem.swap_used / MB,
                swap_total_mb: s.mem.swap_total / MB,
                swap_growth_mb_min: growth / MB as i64,
            },
            cpu: (f64::from(cpu) * 10.0).round() / 10.0,
            active,
            idle_sec: s.idle_sec,
            admit: admit(self.gauge.level(), active, self.tasks_max, &self.tuning),
            background: self.yielding.on() && self.applier.held() > 0,
            tasks: a.tasks.clone(),
            strays: a.strays.clone(),
            kai_rss_mb: a.kai_rss / MB,
            kai_procs: a.kai_procs,
            top: None,
        };
        (picture, a, s)
    }

    /// Look, and tell the engine if anything it acts on has changed (or it's been a while).
    fn tick(&mut self, force: bool) {
        let (picture, _, _) = self.look(true);
        let now = self.now_ms();
        let sig = format!(
            "{}|{}|{}|{}|{}|{}|{:?}|{:?}",
            picture.level.as_str(),
            picture.admit.cap,
            picture.admit.auto,
            picture.admit.ramp_ms,
            picture.background,
            picture.active,
            picture.tasks.iter().map(|t| t.id).collect::<Vec<_>>(),
            picture.strays.iter().map(|s| s.task).collect::<Vec<_>>()
        );
        let heartbeat = if self.busy() { 10_000 } else { 20_000 };
        if force || sig != self.last_sig || now.saturating_sub(self.last_emit_ms) >= heartbeat {
            self.last_sig = sig;
            self.last_emit_ms = now;
            if let Ok(mut v) = serde_json::to_value(&picture) {
                if let Some(map) = v.as_object_mut() {
                    map.insert("ev".into(), "tick".into());
                }
                say(&v);
            }
        }
    }

    fn snapshot(&mut self) -> Picture {
        let (mut picture, a, _) = self.look(false);
        picture.top = Some(a.top.iter().map(|(pid, name, rss, task)| TopOut { pid: *pid, name: name.clone(), rss_mb: rss / MB, task: *task }).collect());
        picture
    }

    fn state(&mut self, s: StateIn) {
        if let Some(pid) = s.engine_pid {
            self.engine = Some(pid);
        }
        if let Some(max) = s.tasks_max {
            self.tasks_max = max.clamp(1, 64);
        }
        if let Some(tasks) = s.tasks {
            self.live = Some(tasks.iter().map(|t| t.id).collect());
        }
        if let Some(v) = s.active {
            self.active_override = v.as_bool();
        }
        if let Some(mode) = s.qos {
            self.qos = mode;
        }
        if let Some(v) = s.force_level {
            self.force_level = v.as_str().and_then(|l| serde_json::from_value::<Level>(serde_json::Value::String(l.to_string())).ok());
        }
    }

    /// Give every process we moved its priority back.
    fn restore(&mut self) {
        if self.applier.held() == 0 {
            return;
        }
        let s = self.sampler.sample();
        let procs: Vec<(u32, u64)> = s.procs.iter().map(|p| (p.pid, p.start)).collect();
        let all: HashMap<u32, u64> = procs.iter().copied().collect();
        self.applier.apply(false, &procs, &all, &qos::set_background);
    }
}

fn serve() {
    let mut core = Core::new();
    let (tx, rx) = mpsc::channel::<Msg>();
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            match line {
                Ok(l) => {
                    if tx.send(Msg::Line(l)).is_err() {
                        return;
                    }
                }
                Err(_) => break,
            }
        }
        let _ = tx.send(Msg::Closed);
    });

    let (embedder, embed_info) = start_embedder();
    event("ready", serde_json::json!({ "version": VERSION, "os": std::env::consts::OS, "pid": std::process::id(), "qos": core.qos, "embed": embed_info }));
    core.tick(true);
    let mut next = Instant::now() + Duration::from_secs(2);
    loop {
        let wait = next.saturating_duration_since(Instant::now());
        match rx.recv_timeout(wait) {
            Ok(Msg::Line(line)) => {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                match serde_json::from_str::<In>(line) {
                    Ok(In::State(s)) => {
                        core.state(s);
                        // Answer at once: the engine has just changed what's running and wants to know where it stands.
                        core.tick(true);
                    }
                    Ok(In::Snapshot { id }) => {
                        let snap = core.snapshot();
                        say(&serde_json::json!({ "re": id, "snapshot": snap }));
                    }
                    Ok(In::Embed(req)) => match &embedder {
                        Some(tx) => {
                            let _ = tx.send(req);
                        }
                        None => say(&serde_json::json!({ "re": req.id, "error": "no embedding model is installed here" })),
                    },
                    Ok(In::Bye) => break,
                    Err(e) => event("note", serde_json::json!({ "text": format!("Didn't understand a line from the engine ({e}).") })),
                }
            }
            Ok(Msg::Closed) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                // Adopted by the system: the engine died without closing our stdin.
                // SAFETY: getppid has no preconditions.
                if unsafe { libc::getppid() } == 1 {
                    break;
                }
                core.tick(false);
                next = Instant::now() + core.interval();
            }
        }
    }
    core.restore();
}

fn gb(mb: u64) -> String {
    if mb >= 1024 {
        format!("{:.1} GB", mb as f64 / 1024.0)
    } else {
        format!("{mb} MB")
    }
}

fn once(json: bool, engine: Option<u32>) {
    let mut core = Core::new();
    // Run by hand, whoever started us is a shell, not the engine: Kai is then whatever carries a task number, plus
    // everything under the engine when its pid is given.
    core.engine = engine;
    // Two looks a moment apart: processor use is the difference between them.
    core.look(false);
    std::thread::sleep(Duration::from_millis(450));
    let p = core.snapshot();
    if json {
        println!("{}", serde_json::to_string_pretty(&p).unwrap_or_default());
        return;
    }
    println!("Memory   {} of {} in use ({}%), swap {}", gb(p.mem.used_mb), gb(p.mem.total_mb), p.mem.used_pct, gb(p.mem.swap_used_mb));
    println!("Level    {} ({})", p.level.as_str(), p.why);
    println!("CPU      {:.0}%", p.cpu);
    match p.idle_sec {
        Some(i) => println!("Him      {} (last input {i}s ago)", if p.active { "at the Mac" } else { "away" }),
        None => println!("Him      unknown here"),
    }
    println!("May run  {} at once{}", p.admit.cap, if p.admit.auto { "" } else { ", Kai's own chores waiting" });
    match embed::Embedder::load(&embed::model_dir()) {
        Ok(m) => println!("Embedder {} ({} numbers a text, up to {} tokens read)", m.manifest.id, m.dims(), m.manifest.max_tokens),
        Err(why) => println!("Embedder none here ({why})"),
    }
    println!("Kai      {} in {} processes", gb(p.kai_rss_mb), p.kai_procs);
    for t in &p.tasks {
        println!("  task {:<5} {:>8}  {} processes, {:.0}% of a core", t.id, gb(t.rss_mb), t.procs, t.cpu);
    }
    for s in &p.strays {
        println!("  left by task {}: {} in {} processes ({}, {} min old)", s.task, gb(s.rss_mb), s.procs, s.name, s.age_sec / 60);
    }
    if let Some(top) = &p.top {
        if !top.is_empty() {
            println!("Biggest");
            for t in top.iter().take(8) {
                println!("  {:>8}  {}{}", gb(t.rss_mb), t.name, t.task.map(|id| format!(" (task {id})")).unwrap_or_default());
            }
        }
    }
}

/// One request on stdin, the vectors on stdout. Exit code 1 (and why, on stderr) if it can't be done.
fn embed_once() {
    let mut input = String::new();
    let asked: Result<EmbedIn, String> =
        std::io::Read::read_to_string(&mut std::io::stdin(), &mut input).map_err(|e| e.to_string()).and_then(|_| serde_json::from_str(&input).map_err(|e| e.to_string()));
    let done = asked.and_then(|req| {
        let model = embed::Embedder::load(&embed::model_dir())?;
        let started = Instant::now();
        let vectors = embed_all(&model, &req)?;
        let ms = started.elapsed().as_millis() as u64;
        let mut out = serde_json::json!({ "id": model.manifest.id, "dims": model.dims(), "vectors": vectors, "ms": ms });
        if req.tokens {
            let kind = if req.kind.as_deref() == Some("ask") { embed::Kind::Ask } else { embed::Kind::Note };
            out["tokens"] = serde_json::json!(req.texts.iter().map(|t| model.tokens(t, kind)).collect::<Vec<_>>());
        }
        Ok(out)
    });
    match done {
        Ok(v) => println!("{v}"),
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("serve") => serve(),
        Some("embed") => embed_once(),
        Some("once") => {
            let engine = args.iter().position(|a| a == "--engine").and_then(|i| args.get(i + 1)).and_then(|v| v.parse().ok());
            once(args.iter().any(|a| a == "--json"), engine)
        }
        Some("--version") | Some("-V") | Some("version") => println!("kai-core {VERSION}"),
        _ => {
            eprintln!("kai-core {VERSION}\n  kai-core serve          run beside the engine (JSON lines on stdin/stdout)\n  kai-core once [--json] [--engine PID]  one look at the machine\n  kai-core embed          {{\"kind\":\"ask\"|\"note\",\"texts\":[…]}} on stdin, vectors on stdout");
            std::process::exit(2);
        }
    }
}
