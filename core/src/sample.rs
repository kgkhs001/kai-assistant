//! Looking at the machine: memory, processor, every process, and how long since he last touched the Mac.
//! Everything is read straight from the system. Nothing is started (the engine used to run vm_stat, ps and lsof
//! for this).

use crate::policy::Mem;
use crate::tree::{tag_from_environ, Proc};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

pub struct Sample {
    pub mem: Mem,
    /// The kernel's own word on memory pressure (macOS: 1 normal, 2 warning, 4 critical).
    pub os_level: Option<u8>,
    /// Whole-machine processor use, 0-100.
    pub cpu: f32,
    pub procs: Vec<Proc>,
    /// Seconds since his last key press or pointer move, where that can be read.
    pub idle_sec: Option<u64>,
}

pub struct Sampler {
    sys: System,
}

impl Sampler {
    pub fn new() -> Self {
        let mut sys = System::new();
        sys.refresh_memory();
        sys.refresh_cpu_usage();
        Sampler { sys }
    }

    /// One look.
    pub fn sample(&mut self) -> Sample {
        self.sys.refresh_memory();
        self.sys.refresh_cpu_usage();
        // Memory and processor for everything; the environment only the first time a process is seen (it's fixed
        // when a program starts, and a process number that comes back as another program is seen as new).
        self.sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing().with_memory().with_cpu().with_environ(UpdateKind::OnlyIfNotSet).without_tasks());

        let procs = self
            .sys
            .processes()
            .iter()
            .map(|(pid, p)| Proc {
                pid: pid.as_u32(),
                ppid: p.parent().map(|x| x.as_u32()).unwrap_or(0),
                rss: p.memory(),
                cpu: p.cpu_usage(),
                start: p.start_time(),
                tag: tag_from_environ(p.environ().iter().filter_map(|v| v.to_str())),
                name: p.name().to_string_lossy().into_owned(),
            })
            .collect();

        let total = self.sys.total_memory();
        let mem = Mem {
            total,
            used: os::used_memory().unwrap_or_else(|| self.sys.used_memory()).min(total),
            available: self.sys.available_memory(),
            swap_total: self.sys.total_swap(),
            swap_used: self.sys.used_swap(),
        };
        Sample { mem, os_level: os::pressure_level(), cpu: self.sys.global_cpu_usage().clamp(0.0, 100.0), procs, idle_sec: os::idle_seconds() }
    }
}

#[cfg(target_os = "macos")]
mod os {
    use std::sync::OnceLock;

    /// What the kernel says about memory pressure: 1 normal, 2 warning, 4 critical.
    pub fn pressure_level() -> Option<u8> {
        let mut value: libc::c_int = 0;
        let mut len = std::mem::size_of::<libc::c_int>();
        let name = b"kern.memorystatus_vm_pressure_level\0";
        // SAFETY: the name is NUL-terminated, and `value`/`len` describe one writable c_int.
        let rc = unsafe { libc::sysctlbyname(name.as_ptr() as *const libc::c_char, &mut value as *mut libc::c_int as *mut libc::c_void, &mut len, std::ptr::null_mut(), 0) };
        if rc == 0 && (1..=4).contains(&value) {
            Some(value as u8)
        } else {
            None
        }
    }

    /// Memory in use the way Activity Monitor counts it: app memory (internal pages less the purgeable ones), wired,
    /// and what the compressor holds.
    pub fn used_memory() -> Option<u64> {
        static PORT: OnceLock<libc::mach_port_t> = OnceLock::new();
        // SAFETY: mach_host_self has no preconditions; the port is fetched once and kept for the life of the process.
        #[allow(deprecated)]
        let port = *PORT.get_or_init(|| unsafe { libc::mach_host_self() });
        // SAFETY: sysconf has no preconditions.
        let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        if page <= 0 {
            return None;
        }
        let mut count: libc::mach_msg_type_number_t = libc::HOST_VM_INFO64_COUNT;
        // SAFETY: vm_statistics64 is plain data; zeroed is a valid value for it.
        let mut stat = unsafe { std::mem::zeroed::<libc::vm_statistics64>() };
        // SAFETY: `stat` is a writable vm_statistics64 and `count` is its size in the units the call expects.
        let rc = unsafe { libc::host_statistics64(port, libc::HOST_VM_INFO64, &mut stat as *mut libc::vm_statistics64 as libc::host_info64_t, &mut count) };
        if rc != libc::KERN_SUCCESS {
            return None;
        }
        let pages =
            u64::from(stat.internal_page_count).saturating_sub(u64::from(stat.purgeable_count)).saturating_add(u64::from(stat.wire_count)).saturating_add(u64::from(stat.compressor_page_count));
        Some(pages.saturating_mul(page as u64))
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        /// CFTimeInterval CGEventSourceSecondsSinceLastEventType(CGEventSourceStateID, CGEventType)
        fn CGEventSourceSecondsSinceLastEventType(state_id: i32, event_type: u32) -> f64;
    }

    /// Seconds since the last key press, click or pointer move on the hardware. No permission is needed for this.
    pub fn idle_seconds() -> Option<u64> {
        const HID_SYSTEM_STATE: i32 = 1; // kCGEventSourceStateHIDSystemState
        const ANY_INPUT: u32 = !0; // kCGAnyInputEventType
                                   // SAFETY: a plain C call with two integers.
        let secs = unsafe { CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, ANY_INPUT) };
        if secs.is_finite() && (0.0..=3.0e8).contains(&secs) {
            Some(secs as u64)
        } else {
            None
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod os {
    pub fn pressure_level() -> Option<u8> {
        None
    }
    pub fn used_memory() -> Option<u64> {
        None
    }
    pub fn idle_seconds() -> Option<u64> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_real_look_at_this_machine_makes_sense() {
        let mut s = Sampler::new();
        let me = std::process::id();
        let a = s.sample();
        assert!(a.mem.total > 0 && a.mem.used > 0 && a.mem.used <= a.mem.total);
        assert!(a.procs.len() > 1);
        let mine = a.procs.iter().find(|p| p.pid == me).expect("this process is in the table");
        assert!(mine.rss > 0 && mine.start > 0);
        assert!((0.0..=100.0).contains(&a.cpu));
    }

    #[test]
    fn a_child_started_with_a_task_number_is_seen_with_it() {
        let mut child = std::process::Command::new("sleep").arg("5").env(crate::tree::TAG, "4242").spawn().expect("sleep starts");
        let mut s = Sampler::new();
        let me = std::process::id();
        let a = s.sample();
        let seen = a.procs.iter().find(|p| p.pid == child.id()).map(|p| (p.ppid, p.tag));
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(seen, Some((me, Some(4242))));
    }
}
