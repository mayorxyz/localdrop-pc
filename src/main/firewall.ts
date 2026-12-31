import { execFile } from 'node:child_process';
import { DISCOVERY_PORT, DEFAULT_PORT, type FirewallStatus } from '../shared/protocol';

const UDP_RULE_NAME = 'localdrop LAN Discovery (UDP 45454)';
const TCP_RULE_NAME = 'localdrop File Transfer (TCP 45455)';

function runFile(
  file: string,
  args: string[],
  timeoutMs = 10_000
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const code = typeof (error as { code?: unknown }).code === 'number'
          ? (error as { code: number }).code
          : 1;
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? error.message), exitCode: code });
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 });
    });
  });
}

function hasPrivateAndPublic(ruleOutput: string): boolean {
  const lower = ruleOutput.toLowerCase();
  const hasPrivate = lower.includes('private');
  const hasPublic = lower.includes('public');
  const enabled = lower.includes('enabled:') ? /enabled:\s*yes/i.test(ruleOutput) : true;
  return enabled && hasPrivate && hasPublic;
}

/**
 * Checks whether Windows Firewall allows localdrop inbound traffic
 * on both Private and Public network profiles for UDP 45454 and TCP 45455.
 */
export async function checkWindowsFirewall(httpPort = DEFAULT_PORT): Promise<FirewallStatus> {
  if (process.platform !== 'win32') {
    return {
      platform: process.platform,
      supported: false,
      allowed: true,
      message: 'Firewall rule check applies only on Windows.',
    };
  }

  const tcpRuleName = httpPort === DEFAULT_PORT ? TCP_RULE_NAME : `localdrop File Transfer (TCP ${httpPort})`;
  const [udpRes, tcpRes] = await Promise.all([
    runFile('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${UDP_RULE_NAME}`]),
    runFile('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${tcpRuleName}`]),
  ]);

  const udpOk = udpRes.exitCode === 0 && hasPrivateAndPublic(udpRes.stdout);
  const tcpOk = tcpRes.exitCode === 0 && hasPrivateAndPublic(tcpRes.stdout);

  if (udpOk && tcpOk) {
    return {
      platform: 'win32',
      supported: true,
      allowed: true,
      message: `Allowed on Private and Public networks (UDP ${DISCOVERY_PORT}, TCP ${httpPort}).`,
    };
  }

  return {
    platform: 'win32',
    supported: true,
    allowed: false,
    message: `Windows Firewall rule needed for Private and Public networks (UDP ${DISCOVERY_PORT}, TCP ${httpPort}).`,
  };
}

/**
 * Adds Windows Firewall inbound allow rules on both Private and Public profiles
 * for UDP 45454 (discovery) and TCP 45455 (or configured HTTP transfer port).
 * Triggers a standard Windows UAC elevation prompt when run non-elevated.
 */
export async function allowWindowsFirewall(httpPort = DEFAULT_PORT): Promise<FirewallStatus> {
  if (process.platform !== 'win32') {
    return {
      platform: process.platform,
      supported: false,
      allowed: true,
      message: 'Automatic firewall rules are only needed on Windows.',
    };
  }

  const safePort = Number.isInteger(httpPort) && httpPort >= 1024 && httpPort <= 65535
    ? httpPort
    : DEFAULT_PORT;
  const tcpRuleName = safePort === DEFAULT_PORT ? TCP_RULE_NAME : `localdrop File Transfer (TCP ${safePort})`;

  // Fixed, strictly validated numeric arguments — no user-controlled text interpolated
  const netshCommands = [
    `netsh advfirewall firewall delete rule name="${UDP_RULE_NAME}" >nul 2>&1`,
    `netsh advfirewall firewall add rule name="${UDP_RULE_NAME}" dir=in action=allow protocol=UDP localport=${DISCOVERY_PORT} profile=private,public`,
    `netsh advfirewall firewall delete rule name="${tcpRuleName}" >nul 2>&1`,
    `netsh advfirewall firewall add rule name="${tcpRuleName}" dir=in action=allow protocol=TCP localport=${safePort} profile=private,public`,
  ].join(' & ');

  // Try direct execution first (succeeds silently if already running as admin)
  const direct = await runFile('cmd.exe', ['/c', netshCommands], 12_000);
  if (direct.exitCode === 0) {
    return checkWindowsFirewall(safePort);
  }

  // Request standard Windows UAC elevation prompt
  const psScript = `Start-Process cmd.exe -Verb RunAs -Wait -ArgumentList '/c ${netshCommands.replace(/'/g, "''")}'`;
  const elevated = await runFile(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    30_000
  );

  const after = await checkWindowsFirewall(safePort);
  if (after.allowed) return after;

  return {
    platform: 'win32',
    supported: true,
    allowed: false,
    message:
      elevated.exitCode !== 0
        ? 'Firewall permission prompt was declined or blocked. Run as Administrator to allow UDP 45454 and TCP ' +
          `${safePort} on Private and Public networks.`
        : 'Could not verify Windows Firewall rules. Allow UDP 45454 and TCP ' +
          `${safePort} in Windows Defender Firewall.`,
  };
}
