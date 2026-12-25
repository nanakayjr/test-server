import fs from 'node:fs';
import os from 'node:os';

const prevCpuSamples = new Map();

export function getSystemTelemetry(hostname, runningCount, totalCount) {
  const totalMemMb = Math.round(os.totalmem() / (1024 * 1024));
  const freeMemMb = Math.round(os.freemem() / (1024 * 1024));
  return {
    hostname,
    totalMemMb,
    freeMemMb,
    usedMemMb: totalMemMb - freeMemMb,
    cpuCount: os.cpus().length,
    loadAvg1m: Number(os.loadavg()[0].toFixed(2)),
    runningCount,
    totalCount,
  };
}

// shortcut: per-PID CPU/RAM reads Linux /proc directly; returns null on Windows/macOS dev hosts
export function getProcessTelemetry(pid) {
  if (!pid || process.platform !== 'linux') return null;
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const rssMatch = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    const rssMb = rssMatch ? Number((Number(rssMatch[1]) / 1024).toFixed(1)) : 0;

    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const afterComm = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const utime = Number(afterComm[11] || 0);
    const stime = Number(afterComm[12] || 0);
    const totalTicks = utime + stime;
    const now = Date.now();

    let cpuPercent = 0;
    const prev = prevCpuSamples.get(pid);
    if (prev && now > prev.ts) {
      const elapsedSec = (now - prev.ts) / 1000;
      const deltaSec = (totalTicks - prev.ticks) / 100; // USER_HZ is 100 on Linux ARM64/x86_64
      cpuPercent = Math.max(0, Number(((deltaSec / elapsedSec) * 100).toFixed(1)));
    }
    prevCpuSamples.set(pid, { ticks: totalTicks, ts: now });
    return { rssMb, cpuPercent };
  } catch {
    prevCpuSamples.delete(pid);
    return null;
  }
}
