/**
 * macOS Seatbelt sandbox for the `bash` tool — an ADDITIONAL layer under the
 * confirmation prompt, the allowlist and the auto-mode classifier, never a
 * replacement for them. Every bash command (allowlisted and `--trust`ed ones
 * included) runs as `/usr/bin/sandbox-exec -p <policy> -D NAME=value … /bin/sh -c <cmd>`.
 *
 * Policy (deny-by-default; the process/sysctl/mach/pty base is adapted from
 * openai/codex `seatbelt_base_policy.sbpl`, itself modelled on Chrome's):
 *
 *  - READS: allowed everywhere. Read confinement is already enforced on
 *    sprite's own read tools, and bash reads sit behind the confirmation gate;
 *    blocking reads here would break compilers, git, language runtimes.
 *  - WRITES: only the workspace (canonical git root, `.git` included so
 *    `git commit` works), the temp dirs, a few /dev nodes, and common per-user
 *    dev caches (CACHE_DIRS below) so `npm install`, `git`, `cargo`, `go` etc.
 *    still work. Sprite's config dir is explicitly denied afterwards, so no
 *    future widening of the allowed set can re-open it.
 *  - NETWORK: ALLOWED. Deliberate: blocking it would break installs and
 *    fetches, and exfiltration is what the confirmation prompt and the
 *    auto-mode classifier are for. The sandbox limits what a command can
 *    *modify on disk*, not what it can send out.
 *
 * Paths are passed as `-D NAME=value` parameters (never spliced into the
 * policy text) and canonicalized first (`/var` → `/private/var`, `/tmp` →
 * `/private/tmp`), because Seatbelt matches real paths.
 *
 * Off-switch: `SPRITE_SANDBOX=0` (read by sprite itself; SAFE_ENV_KEYS does
 * not forward it to bash). Non-macOS, or no `/usr/bin/sandbox-exec`: behaviour
 * is unchanged from before.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Hardcoded so a hostile PATH can't substitute its own sandbox-exec. */
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** Per-user dev caches (relative to $HOME) that stay writable. Keep short. */
export const CACHE_DIRS = [
  ".npm",
  ".cache",
  "Library/Caches",
  ".pnpm-store",
  ".yarn",
  ".cargo/registry",
  ".bun/install/cache",
  "go/pkg/mod",
] as const;

/** /dev nodes commands may write to. */
const DEV_LITERALS = [
  "/dev/null",
  "/dev/tty",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/dtracehelper",
] as const;

/** Is the sandbox switched on and usable here? */
export function sandboxEnabled(): boolean {
  if (process.env.SPRITE_SANDBOX === "0") return false;
  if (process.platform !== "darwin") return false;
  return fs.existsSync(SANDBOX_EXEC);
}

/** realpath of the deepest existing ancestor + the missing tail. */
export function canonical(p: string): string {
  const abs = path.resolve(p);
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...tail);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

const BASE_POLICY = `(version 1)
(deny default)

; child processes inherit the policy of their parent
(allow process-exec)
(allow process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))

; sysctls (codex base list, plus what node/git/python commonly query)
(allow sysctl-read
  (sysctl-name "hw.activecpu") (sysctl-name "hw.busfrequency_compat")
  (sysctl-name "hw.byteorder") (sysctl-name "hw.cacheconfig")
  (sysctl-name "hw.cachelinesize_compat") (sysctl-name "hw.cpufamily")
  (sysctl-name "hw.cpufrequency_compat") (sysctl-name "hw.cputype")
  (sysctl-name "hw.l1dcachesize_compat") (sysctl-name "hw.l1icachesize_compat")
  (sysctl-name "hw.l2cachesize_compat") (sysctl-name "hw.l3cachesize_compat")
  (sysctl-name "hw.logicalcpu_max") (sysctl-name "hw.machine")
  (sysctl-name "hw.model") (sysctl-name "hw.memsize") (sysctl-name "hw.ncpu")
  (sysctl-name "hw.nperflevels")
  (sysctl-name-prefix "hw.optional.arm.") (sysctl-name-prefix "hw.optional.armv8_")
  (sysctl-name "hw.packages") (sysctl-name "hw.pagesize_compat")
  (sysctl-name "hw.pagesize") (sysctl-name "hw.physicalcpu")
  (sysctl-name "hw.physicalcpu_max") (sysctl-name "hw.logicalcpu")
  (sysctl-name "hw.cpufrequency") (sysctl-name "hw.tbfrequency_compat")
  (sysctl-name "hw.vectorunit") (sysctl-name "machdep.cpu.brand_string")
  (sysctl-name "kern.argmax") (sysctl-name "kern.hostname")
  (sysctl-name "kern.maxfilesperproc") (sysctl-name "kern.maxproc")
  (sysctl-name "kern.osproductversion") (sysctl-name "kern.osrelease")
  (sysctl-name "kern.ostype") (sysctl-name "kern.osvariant_status")
  (sysctl-name "kern.osversion") (sysctl-name "kern.secure_kernel")
  (sysctl-name "kern.sysv.semmns") (sysctl-name "kern.usrstack64")
  (sysctl-name "kern.version") (sysctl-name "sysctl.proc_cputype")
  (sysctl-name "vm.loadavg")
  (sysctl-name-prefix "hw.perflevel") (sysctl-name-prefix "kern.proc.pgrp.")
  (sysctl-name-prefix "kern.proc.pid.") (sysctl-name-prefix "net.routetable."))
(allow sysctl-write (sysctl-name "kern.grade_cputype"))

(allow iokit-open (iokit-registry-entry-class "RootDomainUserClient"))

; user-info lookups, power management, DNS/network configuration
(allow mach-lookup
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.PowerManagement.control")
  (global-name "com.apple.system.notification_center")
  (global-name "com.apple.SystemConfiguration.configd")
  (global-name "com.apple.SystemConfiguration.DNSConfiguration")
  (global-name "com.apple.SystemConfiguration.NetworkInformation")
  (global-name "com.apple.dnssd.service")
  (global-name "com.apple.trustd")
  (global-name "com.apple.TrustEvaluationAgent")
  (global-name "com.apple.symptomsd")
  (global-name "com.apple.networkd")
  (global-name "com.apple.nsurlsessiond")
  (global-name "com.apple.system.logger")
  (global-name "com.apple.security.syspolicy")
  (global-name "com.apple.security.agentd")
  (global-name "com.apple.ocspd")
  (global-name "com.apple.SecurityServer")
  (global-name "com.apple.trustd.agent")
  (global-name "com.apple.securityd")
  (global-name "com.apple.logd")
  (global-name "com.apple.diagnosticd")
  (global-name "com.apple.cfprefsd.daemon")
  (global-name "com.apple.cfprefsd.agent")
  (global-name "com.apple.FSEvents")
  (global-name "com.apple.coreservices.launchservicesd"))


(allow ipc-posix-sem)
(allow ipc-posix-shm-read-data ipc-posix-shm-write-create ipc-posix-shm-write-unlink
  (ipc-posix-name-regex #"^/__KMP_REGISTERED_LIB_[0-9]+$"))

; ptys
(allow pseudo-tty)
(allow file-read* file-write* file-ioctl (literal "/dev/ptmx"))
(allow file-read* file-write*
  (require-all (regex #"^/dev/ttys[0-9]+") (extension "com.apple.sandbox.pty")))
(allow file-ioctl (regex #"^/dev/ttys[0-9]+"))

; reads: everywhere (see header)
(allow file-read*)
(allow file-ioctl)

; network: allowed (see header)
(allow network*)
(allow system-socket)
`;

export type SandboxInputs = {
  /** Canonical workspace root (git root). */
  workspace: string;
  /** sprite's config dir; writes are denied even if something widens the set. */
  configDir: string;
  home?: string;
  /** Extra temp dirs (defaults: os.tmpdir(), $TMPDIR, /private/tmp). */
  tmpDirs?: string[];
};

export type SandboxSpec = {
  policy: string;
  /** NAME → canonical path, passed as `-D NAME=value`. */
  params: Record<string, string>;
};

/**
 * In a linked worktree or submodule `.git` is a FILE (`gitdir: <path>`) and
 * the real repository data lives outside the workspace — `git commit` writes
 * there (index, refs, objects). Resolve that gitdir and its `commondir` so
 * normal git work keeps working. Empty for an ordinary `.git` directory.
 */
export function gitDirRoots(workspace: string): string[] {
  const out: string[] = [];
  try {
    const dotgit = path.join(workspace, ".git");
    if (!fs.statSync(dotgit).isFile()) return out;
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, "utf8"));
    if (!m) return out;
    const gitdir = canonical(path.resolve(workspace, m[1].trim()));
    out.push(gitdir);
    try {
      const common = fs.readFileSync(path.join(gitdir, "commondir"), "utf8").trim();
      out.push(canonical(path.resolve(gitdir, common)));
    } catch {}
  } catch {}
  return out;
}

/** Writable roots, canonical and de-duplicated. Pure given its inputs + fs. */
export function writableRoots(inp: SandboxInputs): string[] {
  const home = inp.home ?? os.homedir();
  const tmps = [os.tmpdir(), process.env.TMPDIR, "/private/tmp", ...(inp.tmpDirs ?? [])]
    .filter((t): t is string => !!t)
    .map((t) => {
      const c = canonical(t);
      // /private/var/folders/xx/yy/T → whole per-user folder, so the sibling
      // C (caches) and 0 dirs that tools use under it work too.
      return path.basename(c) === "T" ? path.dirname(c) : c;
    });
  const caches = CACHE_DIRS.map((d) => canonical(path.join(home, d)));
  const ws = canonical(inp.workspace);
  return [...new Set([ws, ...gitDirRoots(ws), ...tmps, ...caches])];
}

export function buildSandbox(inp: SandboxInputs): SandboxSpec {
  const params: Record<string, string> = {};
  const roots = writableRoots(inp);
  roots.forEach((r, i) => (params[`WRITE_${i}`] = r));
  params.CONFIG_DIR = canonical(inp.configDir);
  const allowWrite =
    `(allow file-write*\n` +
    DEV_LITERALS.map((d) => `  (literal "${d}")\n`).join("") +
    `  (regex #"^/dev/fd/")\n` +
    roots.map((_, i) => `  (subpath (param "WRITE_${i}"))\n`).join("") +
    `)\n`;
  // Last, so it wins over every allow above.
  const denyConfig = `(deny file-write* (subpath (param "CONFIG_DIR")))\n`;
  return { policy: BASE_POLICY + allowWrite + denyConfig, params };
}

/** argv for spawn(SANDBOX_EXEC, …). */
export function sandboxArgs(spec: SandboxSpec, command: string): string[] {
  const d = Object.entries(spec.params).flatMap(([k, v]) => ["-D", `${k}=${v}`]);
  return ["-p", spec.policy, ...d, "/bin/sh", "-c", command];
}

export const SANDBOX_DENIAL_NOTE =
  '[sandbox: a write outside the workspace was blocked. If it\'s needed, rerun with "sandbox": false — the user will be asked.]';

/** Does this failed command's output look like a Seatbelt write denial? */
export function looksSandboxDenied(output: string): boolean {
  return /operation not permitted|deny(\(\d+\))? file-write|\bEPERM\b/i.test(output);
}
