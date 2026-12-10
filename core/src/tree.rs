//! Whose process is whose. Every background task's Claude process is started with `KAI_TASK=<number>` in its
//! environment (the engine does that), and everything it starts inherits it: shells, builds, test runners, dev
//! servers. So a process belongs to a task if it carries that task's number or descends from one that does, and that
//! stays true after its parent has died and the system has adopted it.

use serde::Serialize;
use std::collections::{HashMap, HashSet};

/// The name of the environment variable that marks a task's processes.
pub const TAG: &str = "KAI_TASK";

/// One process, as much of it as the accounting needs.
#[derive(Clone, Debug, Default)]
pub struct Proc {
    pub pid: u32,
    pub ppid: u32,
    /// Resident memory, bytes.
    pub rss: u64,
    /// Processor use since the last look, 100 = one core.
    pub cpu: f32,
    /// When it started, seconds since 1970.
    pub start: u64,
    /// The task number in its own environment, if it has one.
    pub tag: Option<u32>,
    pub name: String,
}

/// What one running task is holding.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskUse {
    pub id: u32,
    pub rss_mb: u64,
    /// Processor use, 100 = one core.
    pub cpu: f64,
    pub procs: u32,
    #[serde(skip)]
    pub pids: Vec<u32>,
}

/// Processes still alive from a task that is no longer running.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stray {
    pub task: u32,
    pub rss_mb: u64,
    pub procs: u32,
    /// The biggest one's name, and how long the oldest has been running.
    pub name: String,
    pub age_sec: u64,
    #[serde(skip)]
    pub pids: Vec<u32>,
}

#[derive(Clone, Debug, Default)]
pub struct Attribution {
    /// Running tasks, biggest first.
    pub tasks: Vec<TaskUse>,
    /// Leftovers of tasks that aren't running, biggest first.
    pub strays: Vec<Stray>,
    /// Everything that is Kai's: the engine, all it started, and every task process wherever it ended up.
    pub kai_rss: u64,
    pub kai_procs: u32,
    /// The biggest of Kai's processes: (pid, name, bytes, task).
    pub top: Vec<(u32, String, u64, Option<u32>)>,
}

const MB: u64 = 1 << 20;

/// Sort the process table into Kai's tasks. `engine`: the engine's pid. `live`: the tasks running or waiting now;
/// None when the engine hasn't said yet, in which case every tagged process counts as live.
pub fn attribute(procs: &[Proc], engine: Option<u32>, live: Option<&HashSet<u32>>, now: u64) -> Attribution {
    let by_pid: HashMap<u32, &Proc> = procs.iter().map(|p| (p.pid, p)).collect();

    // The task a process belongs to: its own number, or the nearest ancestor's.
    let mut resolved: HashMap<u32, Option<u32>> = HashMap::with_capacity(procs.len());
    for p in procs {
        if resolved.contains_key(&p.pid) {
            continue;
        }
        let mut chain: Vec<u32> = Vec::new();
        let mut cur = Some(p);
        let mut found: Option<u32> = None;
        while let Some(c) = cur {
            if let Some(known) = resolved.get(&c.pid) {
                found = *known;
                break;
            }
            // The engine is nobody's task, whatever it was started from; nor is anything above it.
            if Some(c.pid) == engine {
                break;
            }
            chain.push(c.pid);
            if let Some(t) = c.tag {
                found = Some(t);
                break;
            }
            if chain.len() > 64 || c.ppid == c.pid || c.ppid == 0 {
                break;
            }
            cur = by_pid.get(&c.ppid).copied();
        }
        for pid in chain {
            resolved.insert(pid, found);
        }
    }

    // Everything under the engine.
    let mut in_engine: HashSet<u32> = HashSet::new();
    if let Some(e) = engine {
        let mut kids: HashMap<u32, Vec<u32>> = HashMap::new();
        for p in procs {
            kids.entry(p.ppid).or_default().push(p.pid);
        }
        let mut stack = vec![e];
        while let Some(pid) = stack.pop() {
            if !in_engine.insert(pid) {
                continue;
            }
            if let Some(cs) = kids.get(&pid) {
                stack.extend(cs.iter().copied());
            }
        }
    }

    let mut tasks: HashMap<u32, TaskUse> = HashMap::new();
    struct Left {
        rss: u64,
        procs: u32,
        biggest: (u64, String),
        oldest: u64,
        pids: Vec<u32>,
    }
    let mut strays: HashMap<u32, Left> = HashMap::new();
    let mut out = Attribution::default();
    let mut top: Vec<(u32, String, u64, Option<u32>)> = Vec::new();

    for p in procs {
        let task = resolved.get(&p.pid).copied().flatten();
        let kai = task.is_some() || in_engine.contains(&p.pid);
        if !kai {
            continue;
        }
        out.kai_rss += p.rss;
        out.kai_procs += 1;
        top.push((p.pid, p.name.clone(), p.rss, task));
        let Some(id) = task else { continue };
        // (map_or rather than is_none_or: this builds with toolchains back to Rust 1.75.)
        #[allow(clippy::unnecessary_map_or)]
        let running = live.map_or(true, |l| l.contains(&id));
        if running {
            let t = tasks.entry(id).or_insert_with(|| TaskUse { id, ..Default::default() });
            t.rss_mb += p.rss;
            t.cpu += f64::from(p.cpu);
            t.procs += 1;
            t.pids.push(p.pid);
        } else {
            let l = strays.entry(id).or_insert_with(|| Left { rss: 0, procs: 0, biggest: (0, String::new()), oldest: u64::MAX, pids: Vec::new() });
            l.rss += p.rss;
            l.procs += 1;
            l.pids.push(p.pid);
            if p.rss >= l.biggest.0 {
                l.biggest = (p.rss, p.name.clone());
            }
            if p.start > 0 {
                l.oldest = l.oldest.min(p.start);
            }
        }
    }

    out.tasks = tasks
        .into_values()
        .map(|mut t| {
            t.rss_mb /= MB;
            t.cpu = (t.cpu * 10.0).round() / 10.0;
            t.pids.sort_unstable();
            t
        })
        .collect();
    out.tasks.sort_by(|a, b| b.rss_mb.cmp(&a.rss_mb).then(a.id.cmp(&b.id)));
    out.strays = strays
        .into_iter()
        .map(|(task, mut l)| {
            l.pids.sort_unstable();
            Stray { task, rss_mb: l.rss / MB, procs: l.procs, name: l.biggest.1, age_sec: if l.oldest == u64::MAX { 0 } else { now.saturating_sub(l.oldest) }, pids: l.pids }
        })
        .collect();
    out.strays.sort_by(|a, b| b.rss_mb.cmp(&a.rss_mb).then(a.task.cmp(&b.task)));
    top.sort_by(|a, b| b.2.cmp(&a.2).then(a.0.cmp(&b.0)));
    top.truncate(12);
    out.top = top;
    out
}

/// The task number in a process's environment, from its `NAME=value` entries.
pub fn tag_from_environ<'a>(vars: impl IntoIterator<Item = &'a str>) -> Option<u32> {
    for v in vars {
        if let Some(rest) = v.strip_prefix(TAG) {
            if let Some(n) = rest.strip_prefix('=') {
                return n.trim().parse().ok();
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pid: u32, ppid: u32, mb: u64, tag: Option<u32>, name: &str) -> Proc {
        Proc { pid, ppid, rss: mb * MB, cpu: 10.0, start: 1_000, tag, name: name.to_string() }
    }

    /// The engine (100) with: the live conversation (110, no tag), the voice worker (120), task 7 (200) with a shell
    /// and a build under it, and task 8 (300) with a dev server. Outside it: his own editor, and what task 5 left
    /// behind after its Claude process died (a dev server the system adopted, and that server's worker).
    fn table() -> Vec<Proc> {
        vec![
            p(1, 0, 10, None, "launchd"),
            p(50, 1, 900, None, "Code Helper"),
            p(100, 1, 220, None, "node"),
            p(101, 100, 6, None, "kai-core"),
            p(110, 100, 190, None, "claude"),
            p(120, 100, 890, None, "python"),
            p(200, 100, 300, Some(7), "claude"),
            p(201, 200, 5, Some(7), "zsh"),
            // A tool that scrubbed its environment still counts: it descends from the task.
            p(202, 201, 400, None, "tsc"),
            p(300, 100, 250, Some(8), "claude"),
            p(301, 300, 350, Some(8), "next-server"),
            p(900, 1, 700, Some(5), "next-server"),
            p(901, 900, 100, None, "node"),
        ]
    }

    #[test]
    fn each_tasks_processes_are_counted_to_it_and_only_kais() {
        let live: HashSet<u32> = [7, 8].into_iter().collect();
        let a = attribute(&table(), Some(100), Some(&live), 1_600);
        assert_eq!(a.tasks.len(), 2);
        assert_eq!(a.tasks[0], TaskUse { id: 7, rss_mb: 705, cpu: 30.0, procs: 3, pids: vec![200, 201, 202] });
        assert_eq!(a.tasks[1], TaskUse { id: 8, rss_mb: 600, cpu: 20.0, procs: 2, pids: vec![300, 301] });
        // Task 5 isn't running: what it left is a stray, found by its number though its parent is long gone.
        assert_eq!(a.strays, vec![Stray { task: 5, rss_mb: 800, procs: 2, name: "next-server".into(), age_sec: 600, pids: vec![900, 901] }]);
        // Kai is the engine and all under it, plus the strays. His editor and launchd are not Kai's.
        assert_eq!(a.kai_procs, 11);
        assert_eq!(a.kai_rss / MB, 220 + 6 + 190 + 890 + 705 + 600 + 800);
        assert_eq!(a.top[0], (120, "python".to_string(), 890 * MB, None));
        assert!(a.top.iter().all(|t| t.0 != 50 && t.0 != 1));
    }

    #[test]
    fn before_the_engine_has_said_what_is_running_nothing_is_called_a_stray() {
        let a = attribute(&table(), Some(100), None, 1_600);
        assert!(a.strays.is_empty());
        assert_eq!(a.tasks.iter().map(|t| t.id).collect::<Vec<_>>(), vec![5, 7, 8]);
    }

    #[test]
    fn the_engine_is_never_a_task_even_if_it_was_started_from_one() {
        // A self-update: task 9's shell restarted the engine, so the engine's own environment carries the number.
        let mut procs = table();
        procs[2].tag = Some(9);
        let live: HashSet<u32> = [7, 8].into_iter().collect();
        let a = attribute(&procs, Some(100), Some(&live), 1_600);
        // The live conversation and the voice worker (untagged, under the engine) are not task 9's leftovers.
        assert!(a.strays.iter().all(|s| s.task != 9), "{:?}", a.strays);
        assert_eq!(a.tasks.len(), 2);
    }

    #[test]
    fn a_loop_in_the_table_or_a_missing_parent_does_not_hang_it() {
        let procs = vec![p(10, 11, 1, None, "a"), p(11, 10, 1, None, "b"), p(20, 9999, 1, Some(3), "c"), p(21, 20, 1, None, "d")];
        let a = attribute(&procs, None, None, 0);
        assert_eq!(a.tasks.len(), 1);
        assert_eq!(a.tasks[0].procs, 2);
        assert_eq!(a.kai_procs, 2);
    }

    #[test]
    fn the_number_is_read_from_the_environment() {
        assert_eq!(tag_from_environ(["PATH=/bin", "KAI_TASK=412", "HOME=/x"]), Some(412));
        assert_eq!(tag_from_environ(["KAI_TASKS=3", "KAI_TASK_ID=4"]), None);
        assert_eq!(tag_from_environ(["KAI_TASK=abc"]), None);
        assert_eq!(tag_from_environ(Vec::<&str>::new()), None);
    }
}
