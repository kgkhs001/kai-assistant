//! Putting a task's processes behind what he's doing, and giving them their priority back.
//!
//! On a Mac this is the "background" state `taskpolicy -b` sets: the efficiency cores, and disk and network that
//! give way to everything else. Processes started afterwards inherit it; the ones already running are set one by one.
//! Elsewhere it's a plain nice value.

use std::collections::HashMap;
use std::io;

/// Set or clear background priority for one process.
pub fn set_background(pid: u32, on: bool) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    // SAFETY: setpriority takes plain integers; a bad pid is an error return, not undefined behaviour.
    let rc = unsafe { libc::setpriority(libc::PRIO_DARWIN_PROCESS, pid as libc::id_t, if on { libc::PRIO_DARWIN_BG } else { 0 }) };
    #[cfg(not(target_os = "macos"))]
    // SAFETY: as above.
    let rc = unsafe { libc::setpriority(libc::PRIO_PROCESS as _, pid as libc::id_t, if on { 10 } else { 0 }) };
    if rc == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Which processes are in the background because of us, so they can be put back, and only once each.
#[derive(Default)]
pub struct Applier {
    /// pid -> when it started (a pid that comes back as a different process is a different process).
    held: HashMap<u32, u64>,
    refused: u32,
    pub gave_up: bool,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Applied {
    pub changed: u32,
    /// Set the first time the system refuses outright, with what it said.
    pub refused: Option<String>,
}

impl Applier {
    pub fn held(&self) -> usize {
        self.held.len()
    }

    /// Bring the system in line. `want` true: every process in `procs` (pid, start time: the running tasks' processes)
    /// goes in the background; false: everything we moved comes back. `all`: every process there is (pid -> start
    /// time), so a process we moved whose task has since ended gets its priority back rather than being forgotten
    /// in the background (a dev server he's still using, say).
    pub fn apply(&mut self, want: bool, procs: &[(u32, u64)], all: &HashMap<u32, u64>, set: &dyn Fn(u32, bool) -> io::Result<()>) -> Applied {
        let mut out = Applied::default();
        let live: HashMap<u32, u64> = procs.iter().copied().collect();
        let left: Vec<(u32, u64)> = self.held.iter().filter(|(pid, start)| live.get(pid) != Some(start)).map(|(p, s)| (*p, *s)).collect();
        for (pid, start) in left {
            self.held.remove(&pid);
            // Still the same process, just no longer a running task's: back to normal. (Gone, or the number now
            // belongs to something else: nothing to undo.)
            if all.get(&pid) == Some(&start) && set(pid, false).is_ok() {
                out.changed += 1;
            }
        }
        if self.gave_up {
            return out;
        }
        if want {
            for &(pid, start) in procs {
                if self.held.get(&pid) == Some(&start) {
                    continue;
                }
                match set(pid, true) {
                    Ok(()) => {
                        self.held.insert(pid, start);
                        out.changed += 1;
                    }
                    Err(e) if e.raw_os_error() == Some(libc::ESRCH) => {} // gone between the look and the call
                    Err(e) => {
                        self.refused += 1;
                        // Refused every time so far: this system won't let us, so stop asking.
                        if self.held.is_empty() && self.refused >= 3 {
                            self.gave_up = true;
                            out.refused = Some(e.to_string());
                            return out;
                        }
                    }
                }
            }
        } else {
            for (pid, _) in self.held.drain() {
                if set(pid, false).is_ok() {
                    out.changed += 1;
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn each_process_is_moved_once_and_all_are_put_back() {
        let calls: RefCell<Vec<(u32, bool)>> = RefCell::new(Vec::new());
        let set = |pid: u32, on: bool| {
            calls.borrow_mut().push((pid, on));
            Ok(())
        };
        let mut a = Applier::default();
        let all = |ps: &[(u32, u64)]| ps.iter().copied().collect::<HashMap<u32, u64>>();
        let ps = [(10, 1), (11, 1)];
        assert_eq!(a.apply(true, &ps, &all(&ps), &set).changed, 2);
        // The same processes again: nothing to do. A new child: just that one.
        assert_eq!(a.apply(true, &ps, &all(&ps), &set).changed, 0);
        let ps = [(10, 1), (11, 1), (12, 5)];
        assert_eq!(a.apply(true, &ps, &all(&ps), &set).changed, 1);
        // 11 exited and its number was reused by another process of the task: that one is new, and the old one
        // (gone) isn't touched.
        calls.borrow_mut().clear();
        let ps = [(10, 1), (11, 9), (12, 5)];
        assert_eq!(a.apply(true, &ps, &all(&ps), &set).changed, 1);
        assert_eq!(*calls.borrow(), vec![(11, true)]);
        assert_eq!(a.held(), 3);
        // Priority back: every one we moved, once.
        calls.borrow_mut().clear();
        assert_eq!(a.apply(false, &ps, &all(&ps), &set).changed, 3);
        let mut back = calls.borrow().clone();
        back.sort();
        assert_eq!(back, vec![(10, false), (11, false), (12, false)]);
        assert_eq!(a.held(), 0);
        assert_eq!(a.apply(false, &[(10, 1)], &all(&[(10, 1)]), &set).changed, 0);
    }

    #[test]
    fn a_process_that_outlives_its_task_gets_its_priority_back() {
        let calls: RefCell<Vec<(u32, bool)>> = RefCell::new(Vec::new());
        let set = |pid: u32, on: bool| {
            calls.borrow_mut().push((pid, on));
            Ok(())
        };
        let mut a = Applier::default();
        // Task processes 20 (its Claude process) and 21 (a dev server it started) are held back.
        let everything: HashMap<u32, u64> = [(20, 1), (21, 2), (99, 3)].into_iter().collect();
        assert_eq!(a.apply(true, &[(20, 1), (21, 2)], &everything, &set).changed, 2);
        calls.borrow_mut().clear();
        // The task ends: 20 exits, 21 is still running (he's using it). It comes back; nothing else is touched.
        let after: HashMap<u32, u64> = [(21, 2), (99, 3)].into_iter().collect();
        assert_eq!(a.apply(true, &[], &after, &set).changed, 1);
        assert_eq!(*calls.borrow(), vec![(21, false)]);
        assert_eq!(a.held(), 0);
    }

    #[test]
    fn a_system_that_refuses_is_asked_three_times_and_then_left_alone() {
        let set = |_pid: u32, _on: bool| Err(io::Error::from_raw_os_error(libc::EPERM));
        let mut a = Applier::default();
        let none = HashMap::new();
        let r = a.apply(true, &[(1, 1), (2, 1), (3, 1), (4, 1)], &none, &set);
        assert!(a.gave_up);
        assert!(r.refused.is_some());
        assert_eq!(a.apply(true, &[(5, 1)], &none, &set), Applied::default());
    }

    #[test]
    fn a_process_that_has_gone_is_not_an_error() {
        let set = |_pid: u32, _on: bool| Err(io::Error::from_raw_os_error(libc::ESRCH));
        let mut a = Applier::default();
        let r = a.apply(true, &[(1, 1), (2, 1), (3, 1), (4, 1)], &HashMap::new(), &set);
        assert!(!a.gave_up && r.refused.is_none() && r.changed == 0);
    }

    #[test]
    fn a_real_child_can_be_put_in_the_background() {
        let mut child = std::process::Command::new("sleep").arg("5").spawn().expect("sleep starts");
        let r = set_background(child.id(), true);
        let _ = child.kill();
        let _ = child.wait();
        r.expect("lowering our own child's priority is always allowed");
    }
}
