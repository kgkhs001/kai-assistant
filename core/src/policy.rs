//! The decisions, as plain functions: how tight memory is, how much Kai may run at once, and whether its background
//! work should step aside. Nothing here touches the system, so all of it is tested with made-up readings.

use serde::{Deserialize, Serialize};

const GB: u64 = 1 << 30;
const MB: u64 = 1 << 20;

/// How tight memory is. Ordered: a later one is worse.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Normal,
    Warn,
    Critical,
}

impl Level {
    pub fn as_str(self) -> &'static str {
        match self {
            Level::Normal => "normal",
            Level::Warn => "warn",
            Level::Critical => "critical",
        }
    }
}

/// Memory, in bytes. `used` is counted the way Activity Monitor counts it (app + wired + compressed) on a Mac.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Mem {
    pub total: u64,
    pub used: u64,
    pub available: u64,
    pub swap_total: u64,
    pub swap_used: u64,
}

impl Mem {
    pub fn used_pct(&self) -> u32 {
        if self.total == 0 {
            return 0;
        }
        ((self.used.min(self.total) as f64 / self.total as f64) * 100.0).round() as u32
    }
}

/// One look at the machine.
#[derive(Clone, Copy, Debug, Default)]
pub struct Reading {
    pub mem: Mem,
    /// What the kernel itself says, when it says (macOS: 1 normal, 2 warning, 4 critical).
    pub os_level: Option<u8>,
    /// How fast swap is growing, bytes a minute (negative: shrinking). The sign of a machine that has run out.
    pub swap_growth_per_min: i64,
}

/// Where the lines are. The defaults are set for a small Mac (8 GB) that already runs a browser and an editor.
#[derive(Clone, Copy, Debug)]
pub struct Tuning {
    /// Memory in use from here up is tight.
    pub warn_used_pct: u32,
    /// Memory in use from here up, with swap growing at `thrash_growth` or faster, is critical.
    pub critical_used_pct: u32,
    /// Swap this large, as a share of RAM, is tight whatever else is true.
    pub warn_swap_share: f64,
    /// Swap growing this fast (bytes a minute) while memory is nearly full: the machine is thrashing.
    pub thrash_growth: i64,
    /// Swap growing this fast (bytes a minute) is tight, even before memory reads as full.
    pub warn_growth: i64,
    /// How long things must look calmer before the level comes down (milliseconds), from critical and from warn.
    pub hold_critical_ms: u64,
    pub hold_warn_ms: u64,
    /// Background tasks at once while memory is tight: he's at the Mac / he's away.
    pub warn_slots: u32,
    pub warn_slots_away: u32,
    /// The pause between starting one task and the next, so the next reading can show what the first one costs.
    pub ramp_ms: u64,
    /// Processor share (0-100, whole machine) from which background work steps aside while he's working.
    pub cpu_hot: f32,
    /// Background work's own processor use (100 = one core) under which it's given its priority back.
    pub task_cpu_calm: f32,
    /// How long it must stay calm first (milliseconds).
    pub calm_ms: u64,
}

impl Default for Tuning {
    fn default() -> Self {
        Tuning {
            warn_used_pct: 88,
            critical_used_pct: 94,
            warn_swap_share: 0.75,
            thrash_growth: (400 * MB) as i64,
            warn_growth: (150 * MB) as i64,
            hold_critical_ms: 30_000,
            hold_warn_ms: 45_000,
            warn_slots: 2,
            warn_slots_away: 3,
            ramp_ms: 10_000,
            cpu_hot: 75.0,
            task_cpu_calm: 60.0,
            calm_ms: 20_000,
        }
    }
}

fn gb(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / GB as f64)
}

/// How tight memory is right now, going only by this reading, and why in a few words.
pub fn raw_level(r: &Reading, t: &Tuning) -> (Level, String) {
    let pct = r.mem.used_pct();
    let swap_share = if r.mem.total > 0 { r.mem.swap_used as f64 / r.mem.total as f64 } else { 0.0 };
    let growing = r.swap_growth_per_min;

    if r.os_level.is_some_and(|l| l >= 4) {
        return (Level::Critical, format!("macOS reports critical memory pressure ({pct}% in use, swap {})", gb(r.mem.swap_used)));
    }
    if pct >= t.critical_used_pct && growing >= t.thrash_growth {
        return (Level::Critical, format!("memory {pct}% in use and swap growing {} a minute", gb(growing as u64)));
    }
    if r.os_level.is_some_and(|l| l >= 2) {
        return (Level::Warn, format!("macOS reports memory pressure ({pct}% in use, swap {})", gb(r.mem.swap_used)));
    }
    if pct >= t.warn_used_pct {
        return (Level::Warn, format!("memory {pct}% in use"));
    }
    if swap_share >= t.warn_swap_share {
        return (Level::Warn, format!("swap at {}", gb(r.mem.swap_used)));
    }
    if growing >= t.warn_growth {
        return (Level::Warn, format!("swap growing {} a minute", gb(growing as u64)));
    }
    (Level::Normal, format!("memory {pct}% in use"))
}

/// The level Kai acts on. It goes up the moment a reading says so, and comes down only after things have looked
/// calmer for a while, so one good reading in the middle of a bad stretch doesn't start everything up again.
#[derive(Clone, Debug)]
pub struct Gauge {
    level: Level,
    calmer_since: Option<u64>,
    worst_since: Level,
}

impl Default for Gauge {
    fn default() -> Self {
        Gauge { level: Level::Normal, calmer_since: None, worst_since: Level::Normal }
    }
}

impl Gauge {
    pub fn level(&self) -> Level {
        self.level
    }

    /// Take a reading. Returns (from, to) when the level changed.
    pub fn update(&mut self, raw: Level, now_ms: u64, t: &Tuning) -> Option<(Level, Level)> {
        let was = self.level;
        if raw > self.level {
            self.level = raw;
            self.calmer_since = None;
            return Some((was, raw));
        }
        if raw == self.level {
            self.calmer_since = None;
            return None;
        }
        // Calmer than the level we're holding.
        let since = match self.calmer_since {
            Some(s) => {
                self.worst_since = self.worst_since.max(raw);
                s
            }
            None => {
                self.calmer_since = Some(now_ms);
                self.worst_since = raw;
                now_ms
            }
        };
        let hold = if self.level == Level::Critical { t.hold_critical_ms } else { t.hold_warn_ms };
        if now_ms.saturating_sub(since) >= hold {
            // Down to the worst it has been during the calm stretch, not straight to the latest reading.
            self.level = self.worst_since;
            self.calmer_since = None;
            return Some((was, self.level));
        }
        None
    }
}

/// How fast swap has grown over the last minute.
#[derive(Clone, Debug, Default)]
pub struct SwapTrend {
    samples: std::collections::VecDeque<(u64, u64)>,
}

impl SwapTrend {
    const WINDOW_MS: u64 = 60_000;

    /// Add a reading and get the growth in bytes a minute (0 until there are 20 seconds of readings).
    pub fn push(&mut self, now_ms: u64, swap_used: u64) -> i64 {
        self.samples.push_back((now_ms, swap_used));
        while let Some(&(t, _)) = self.samples.front() {
            if now_ms.saturating_sub(t) > Self::WINDOW_MS && self.samples.len() > 2 {
                self.samples.pop_front();
            } else {
                break;
            }
        }
        let (t0, s0) = *self.samples.front().unwrap_or(&(now_ms, swap_used));
        let span = now_ms.saturating_sub(t0);
        if span < 20_000 {
            return 0;
        }
        let delta = swap_used as i128 - s0 as i128;
        ((delta * 60_000) / span as i128) as i64
    }
}

/// What the engine is told about starting work.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Admit {
    /// The most background tasks that should be running at once right now. Never less than one: something he asked
    /// for always gets to run.
    pub cap: u32,
    /// Whether Kai's own work (routines, self-repair, learning) may start now, or should wait for a better moment.
    pub auto: bool,
    /// How long to leave between starting one task and the next.
    pub ramp_ms: u64,
}

/// How much may run. `active`: he's at the Mac right now. `max`: the engine's own limit.
pub fn admit(level: Level, active: bool, max: u32, t: &Tuning) -> Admit {
    let max = max.max(1);
    match level {
        Level::Normal => Admit { cap: max, auto: true, ramp_ms: t.ramp_ms },
        Level::Warn => Admit {
            cap: max.min(if active { t.warn_slots } else { t.warn_slots_away }).max(1),
            // His own asks keep moving; Kai's chores wait until he steps away.
            auto: !active,
            ramp_ms: t.ramp_ms * 2,
        },
        Level::Critical => Admit { cap: 1, auto: false, ramp_ms: t.ramp_ms * 3 },
    }
}

/// When Kai's background work runs at background priority (on a Mac: the efficiency cores, behind everything he's
/// doing), and when it gets its priority back.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum QosMode {
    /// Step aside only while he's working and the processor is saturated, or memory has run out.
    #[default]
    Auto,
    /// Never touch priorities.
    Off,
    /// Background work always runs at background priority.
    Always,
}

#[derive(Clone, Debug, Default)]
pub struct Yield {
    on: bool,
    calm_since: Option<u64>,
}

pub struct YieldInput {
    pub mode: QosMode,
    pub active: bool,
    pub level: Level,
    /// Whole-machine processor use, smoothed, 0-100.
    pub cpu: f32,
    /// What the background tasks' own processes are using, 100 = one core.
    pub task_cpu: f32,
    pub now_ms: u64,
}

impl Yield {
    pub fn on(&self) -> bool {
        self.on
    }

    /// Decide. Returns Some((now on?, why)) when it changed.
    pub fn update(&mut self, i: &YieldInput, t: &Tuning) -> Option<(bool, String)> {
        let was = self.on;
        match i.mode {
            QosMode::Off => {
                self.on = false;
                self.calm_since = None;
            }
            QosMode::Always => {
                self.on = true;
                self.calm_since = None;
            }
            QosMode::Auto => {
                // A saturated processor is what he feels as lag, so that's the trigger. Tight memory alone isn't (on a
                // small Mac that's most of the day, and it would only make Kai slow); out of memory is.
                // And only when the tasks are part of the load: holding back work that's idle helps nobody.
                let hot = i.active && (i.level == Level::Critical || (i.cpu >= t.cpu_hot && i.task_cpu >= t.task_cpu_calm));
                if hot {
                    self.on = true;
                    self.calm_since = None;
                } else if self.on {
                    if !i.active {
                        // He's stepped away: nothing to step aside for.
                        self.on = false;
                        self.calm_since = None;
                    } else if i.level != Level::Critical && i.task_cpu < t.task_cpu_calm {
                        let since = *self.calm_since.get_or_insert(i.now_ms);
                        if i.now_ms.saturating_sub(since) >= t.calm_ms {
                            self.on = false;
                            self.calm_since = None;
                        }
                    } else {
                        self.calm_since = None;
                    }
                }
            }
        }
        if self.on == was {
            return None;
        }
        let why = if self.on {
            match i.mode {
                QosMode::Always => "set to always".to_string(),
                _ if i.level == Level::Critical => "he's working and memory has run out".to_string(),
                _ => format!("he's working and the processor is at {:.0}%", i.cpu),
            }
        } else if i.mode == QosMode::Off {
            "turned off".to_string()
        } else if !i.active {
            "he's stepped away".to_string()
        } else {
            "the Mac has room again".to_string()
        };
        Some((self.on, why))
    }
}

/// A moving average that leans on recent readings.
#[derive(Clone, Copy, Debug, Default)]
pub struct Smooth {
    value: Option<f32>,
}

impl Smooth {
    pub fn push(&mut self, x: f32) -> f32 {
        let v = match self.value {
            Some(v) => v + 0.35 * (x - v),
            None => x,
        };
        self.value = Some(v);
        v
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem(total_gb: f64, used_gb: f64, swap_gb: f64) -> Mem {
        Mem {
            total: (total_gb * GB as f64) as u64,
            used: (used_gb * GB as f64) as u64,
            available: ((total_gb - used_gb).max(0.0) * GB as f64) as u64,
            swap_total: (16.0 * GB as f64) as u64,
            swap_used: (swap_gb * GB as f64) as u64,
        }
    }

    #[test]
    fn the_night_of_dec_9_reads_as_tight() {
        // What Activity Monitor showed: 7.26 of 8 GB in use, 8.5 GB of swap, the pressure graph yellow.
        let t = Tuning::default();
        let (level, why) = raw_level(&Reading { mem: mem(8.0, 7.26, 8.5), os_level: Some(2), swap_growth_per_min: 0 }, &t);
        assert_eq!(level, Level::Warn);
        assert!(why.contains("macOS reports memory pressure"), "{why}");
        // The same numbers with no word from the kernel (another system) are still tight, by the numbers alone.
        let (level, _) = raw_level(&Reading { mem: mem(8.0, 7.26, 8.5), os_level: None, swap_growth_per_min: 0 }, &t);
        assert_eq!(level, Level::Warn);
    }

    #[test]
    fn a_quiet_mac_is_normal_and_a_thrashing_one_is_critical() {
        let t = Tuning::default();
        let (level, _) = raw_level(&Reading { mem: mem(8.0, 5.0, 0.5), os_level: Some(1), swap_growth_per_min: 0 }, &t);
        assert_eq!(level, Level::Normal);
        // Nearly full and swap growing half a gigabyte a minute.
        let (level, why) = raw_level(&Reading { mem: mem(8.0, 7.7, 6.0), os_level: Some(2), swap_growth_per_min: (500 * MB) as i64 }, &t);
        assert_eq!(level, Level::Critical);
        assert!(why.contains("swap growing"), "{why}");
        // The kernel's own word is enough.
        let (level, _) = raw_level(&Reading { mem: mem(8.0, 6.0, 1.0), os_level: Some(4), swap_growth_per_min: 0 }, &t);
        assert_eq!(level, Level::Critical);
        // Swap filling up fast is tight before memory reads as full.
        let (level, _) = raw_level(&Reading { mem: mem(16.0, 11.0, 1.0), os_level: None, swap_growth_per_min: (200 * MB) as i64 }, &t);
        assert_eq!(level, Level::Warn);
        // A big Mac with lots in use but nothing wrong stays normal.
        let (level, _) = raw_level(&Reading { mem: mem(32.0, 20.0, 0.0), os_level: Some(1), swap_growth_per_min: 0 }, &t);
        assert_eq!(level, Level::Normal);
    }

    #[test]
    fn the_level_goes_up_at_once_and_comes_down_slowly() {
        let t = Tuning::default();
        let mut g = Gauge::default();
        assert_eq!(g.update(Level::Normal, 0, &t), None);
        assert_eq!(g.update(Level::Critical, 1_000, &t), Some((Level::Normal, Level::Critical)));
        // One calm reading changes nothing.
        assert_eq!(g.update(Level::Normal, 3_000, &t), None);
        assert_eq!(g.level(), Level::Critical);
        // A bad one in between starts the wait again.
        assert_eq!(g.update(Level::Critical, 10_000, &t), None);
        assert_eq!(g.update(Level::Warn, 12_000, &t), None);
        assert_eq!(g.update(Level::Normal, 30_000, &t), None);
        // Thirty seconds of calmer readings: down, but only to the worst of them.
        assert_eq!(g.update(Level::Normal, 42_000, &t), Some((Level::Critical, Level::Warn)));
        // And from there, forty-five seconds of normal before it's normal.
        assert_eq!(g.update(Level::Normal, 60_000, &t), None);
        assert_eq!(g.update(Level::Normal, 88_000, &t), None);
        assert_eq!(g.update(Level::Normal, 105_000, &t), Some((Level::Warn, Level::Normal)));
        assert_eq!(g.level(), Level::Normal);
    }

    #[test]
    fn swap_growth_is_measured_over_the_last_minute() {
        let mut s = SwapTrend::default();
        assert_eq!(s.push(0, GB), 0);
        assert_eq!(s.push(10_000, GB + 100 * MB), 0, "too soon to call it a trend");
        // 300 MB in 30 s is 600 MB a minute.
        assert_eq!(s.push(30_000, GB + 300 * MB), (600 * MB) as i64);
        // Flat for the next minute and a half: the old growth has left the window.
        s.push(60_000, GB + 300 * MB);
        s.push(90_000, GB + 300 * MB);
        assert_eq!(s.push(125_000, GB + 300 * MB), 0);
        // Shrinking reads as negative.
        assert!(s.push(155_000, GB) < 0);
    }

    #[test]
    fn how_much_may_run() {
        let t = Tuning::default();
        // Room: everything the engine allows, Kai's own work included.
        assert_eq!(admit(Level::Normal, true, 4, &t), Admit { cap: 4, auto: true, ramp_ms: 10_000 });
        // Tight while he's working: two of his asks at a time, and Kai's chores wait.
        assert_eq!(admit(Level::Warn, true, 4, &t), Admit { cap: 2, auto: false, ramp_ms: 20_000 });
        // Tight while he's away: a little more, chores included.
        assert_eq!(admit(Level::Warn, false, 4, &t), Admit { cap: 3, auto: true, ramp_ms: 20_000 });
        // Out of memory: one thing at a time, and only what he asked for.
        assert_eq!(admit(Level::Critical, false, 4, &t), Admit { cap: 1, auto: false, ramp_ms: 30_000 });
        // Never below one, and never above the engine's own limit.
        assert_eq!(admit(Level::Warn, true, 1, &t).cap, 1);
        assert_eq!(admit(Level::Normal, true, 0, &t).cap, 1);
    }

    #[test]
    fn background_work_steps_aside_only_when_it_matters() {
        let t = Tuning::default();
        let mut y = Yield::default();
        let at = |active, level, cpu, task_cpu, now_ms| YieldInput { mode: QosMode::Auto, active, level, cpu, task_cpu, now_ms };
        // He's working, the Mac has room: tasks run flat out.
        assert_eq!(y.update(&at(true, Level::Normal, 40.0, 150.0, 0), &t), None);
        assert!(!y.on());
        // The processor is full, but not because of Kai (its tasks are waiting on the network): nothing to hold back.
        assert_eq!(y.update(&at(true, Level::Normal, 96.0, 8.0, 500), &t), None);
        // The processor fills up while he's working: step aside.
        let (on, why) = y.update(&at(true, Level::Normal, 92.0, 300.0, 1_000), &t).unwrap();
        assert!(on && why.contains("processor"), "{why}");
        // The machine reads calmer because the tasks moved over, but they're still busy: stay aside.
        assert_eq!(y.update(&at(true, Level::Normal, 50.0, 250.0, 30_000), &t), None);
        assert!(y.on());
        // The tasks themselves go quiet for twenty seconds: priority back.
        assert_eq!(y.update(&at(true, Level::Normal, 30.0, 20.0, 40_000), &t), None);
        let (on, why) = y.update(&at(true, Level::Normal, 30.0, 20.0, 61_000), &t).unwrap();
        assert!(!on && why.contains("room"), "{why}");
        // Tight memory alone while he works isn't a reason (that's most of the day on a small Mac). Out of memory is.
        assert_eq!(y.update(&at(true, Level::Warn, 20.0, 10.0, 65_000), &t), None);
        let (on, why) = y.update(&at(true, Level::Critical, 20.0, 10.0, 70_000), &t).unwrap();
        assert!(on && why.contains("run out"), "{why}");
        // He walks away: full speed at once, whatever memory says.
        let (on, why) = y.update(&at(false, Level::Critical, 20.0, 10.0, 71_000), &t).unwrap();
        assert!(!on && why.contains("stepped away"), "{why}");
        // Away and busy: never aside.
        assert_eq!(y.update(&at(false, Level::Critical, 99.0, 400.0, 80_000), &t), None);
        // Off is off; always is always.
        let mut off = Yield::default();
        assert_eq!(off.update(&YieldInput { mode: QosMode::Off, active: true, level: Level::Critical, cpu: 99.0, task_cpu: 400.0, now_ms: 0 }, &t), None);
        let mut always = Yield::default();
        assert!(always.update(&YieldInput { mode: QosMode::Always, active: false, level: Level::Normal, cpu: 1.0, task_cpu: 0.0, now_ms: 0 }, &t).unwrap().0);
    }
}
