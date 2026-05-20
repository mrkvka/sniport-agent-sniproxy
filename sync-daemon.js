const { execSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const net = require('net');

const SYNC_INTERVAL = parseInt(process.env.SYNC_INTERVAL || '30', 10) * 1000;
const LISTEN_PORT = parseInt(process.env.LISTEN_PORT || '443', 10);
const PROC_PATH = process.env.PROC_PATH || '/host-proc';
const DATA_DIR = process.env.DATA_DIR || '/data';
const CONF_PATH = path.join(DATA_DIR, 'sniproxy.conf');
const CONF_BACKUP = path.join(DATA_DIR, 'sniproxy.conf.bak');
const PID_FILE = path.join(DATA_DIR, 'sniproxy.pid');

let sniproxyProcess = null;

function log(level, msg, data) {
  const entry = { ts: new Date().toISOString(), level, msg };
  if (data) entry.data = data;
  console.log(JSON.stringify(entry));
}

const CONTAINER_NAME = process.env.REMNANODE_CONTAINER || 'remnanode';

function findRwCoreInfo() {
  const procDir = PROC_PATH;
  const entries = fs.readdirSync(procDir).filter(e => /^\d+$/.test(e));

  for (const pid of entries) {
    try {
      const cmdline = fs.readFileSync(path.join(procDir, pid, 'cmdline'), 'utf8');
      if (cmdline.includes('rw-core') && cmdline.includes('get-config')) {
        const parts = cmdline.split('\0').filter(Boolean);
        for (const part of parts) {
          const match = part.match(/http\+unix:\/\/(.+?)\/internal\/get-config\?token=(.+)/);
          if (match) {
            return { pid, socketPath: match[1], token: match[2] };
          }
        }
      }
    } catch (e) {
      // process may have exited
    }
  }
  return null;
}

function fetchConfig(socketPath, token) {
  return new Promise((resolve, reject) => {
    const script = `
      const http = require('http');
      const options = {socketPath: '${socketPath}', path: '/internal/get-config?token=${token}'};
      http.get(options, (res) => {
        let d = '';
        res.on('data', (c) => d += c);
        res.on('end', () => process.stdout.write(d));
      }).on('error', (e) => { process.stderr.write(e.message); process.exit(1); });
    `.replace(/\n/g, '');

    const proc = require('child_process').execSync(
      `docker exec ${CONTAINER_NAME} node -e "${script.replace(/"/g, '\\"')}"`,
      { encoding: 'utf8', timeout: 10000 }
    );

    try {
      resolve(JSON.parse(proc));
    } catch (e) {
      reject(new Error(`Failed to parse config: ${e.message}`));
    }
  });
}

function extractInbounds(config) {
  const inbounds = (config.inbounds || []).filter(i => {
    const rs = (i.streamSettings || {}).realitySettings;
    return rs && rs.serverNames && rs.serverNames.length > 0 && i.port !== 61000;
  });

  return inbounds.map(i => ({
    port: i.port,
    serverName: i.streamSettings.realitySettings.serverNames[0],
  }));
}

function generateSniproxyConf(inbounds) {
  if (inbounds.length === 0) return null;

  const fallbackPort = inbounds[0].port;
  const tableEntries = inbounds
    .map(i => {
      const escaped = i.serverName.replace(/\./g, '\\.');
      return `    ^${escaped}$    127.0.0.1:${i.port}`;
    })
    .join('\n');

  return `user daemon
pidfile /var/run/sniproxy.pid

error_log {
    syslog daemon
    priority notice
}

listen ${LISTEN_PORT} {
    proto tls
    table auto_nodes
    fallback 127.0.0.1:${fallbackPort}
}

table auto_nodes {
${tableEntries}
}
`;
}

function md5(str) {
  return crypto.createHash('md5').update(str).digest('hex');
}

function getCurrentConf() {
  try {
    return fs.readFileSync(CONF_PATH, 'utf8');
  } catch {
    return '';
  }
}

function writeSniproxyConf(content) {
  const current = getCurrentConf();
  if (current) {
    fs.writeFileSync(CONF_BACKUP, current);
  }
  fs.writeFileSync(CONF_PATH, content);
}

function rollbackConf() {
  try {
    if (fs.existsSync(CONF_BACKUP)) {
      fs.copyFileSync(CONF_BACKUP, CONF_PATH);
      log('warn', 'Rolled back to previous config');
      return true;
    }
  } catch (e) {
    log('error', 'Rollback failed', { error: e.message });
  }
  return false;
}

function startSniproxy() {
  if (sniproxyProcess && !sniproxyProcess.killed) {
    return;
  }

  if (!fs.existsSync(CONF_PATH)) {
    log('warn', 'No config file, cannot start sniproxy');
    return;
  }

  log('info', 'Starting sniproxy');
  sniproxyProcess = spawn('sniproxy', ['-f', '-c', CONF_PATH], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  sniproxyProcess.stdout.on('data', (d) => log('info', `sniproxy: ${d.toString().trim()}`));
  sniproxyProcess.stderr.on('data', (d) => log('warn', `sniproxy: ${d.toString().trim()}`));

  sniproxyProcess.on('exit', (code) => {
    log('warn', 'sniproxy exited', { code });
    sniproxyProcess = null;
  });
}

function reloadSniproxy() {
  if (sniproxyProcess && !sniproxyProcess.killed) {
    log('info', 'Stopping sniproxy for config reload');
    sniproxyProcess.kill('SIGTERM');
    sniproxyProcess = null;
  }

  setTimeout(() => {
    startSniproxy();
    setTimeout(() => {
      if (!isPortListening(LISTEN_PORT)) {
        log('error', `Port ${LISTEN_PORT} not listening after reload, rolling back`);
        if (rollbackConf()) {
          startSniproxy();
        }
      } else {
        log('info', 'sniproxy reloaded successfully');
      }
    }, 2000);
  }, 500);
}

function isPortListening(port) {
  try {
    const output = execSync(`ss -tlnp | grep ":${port}"`, { encoding: 'utf8', timeout: 3000 });
    return output.includes(`:${port}`);
  } catch {
    return false;
  }
}

async function syncOnce() {
  const rwCore = findRwCoreInfo();
  if (!rwCore) {
    log('warn', 'rw-core process not found, waiting...');
    return;
  }

  let config;
  try {
    config = await fetchConfig(rwCore.socketPath, rwCore.token);
  } catch (e) {
    log('error', 'Failed to fetch config from rw-core', { error: e.message });
    return;
  }

  const inbounds = extractInbounds(config);
  if (inbounds.length === 0) {
    log('warn', 'No Reality inbounds found in config');
    return;
  }

  const newConf = generateSniproxyConf(inbounds);
  if (!newConf) return;

  const currentConf = getCurrentConf();
  if (md5(newConf) === md5(currentConf)) {
    if (!sniproxyProcess || sniproxyProcess.killed) {
      startSniproxy();
    }
    return;
  }

  log('info', 'Config changed, updating sniproxy', {
    inbounds: inbounds.map(i => `${i.serverName}:${i.port}`),
  });

  writeSniproxyConf(newConf);
  reloadSniproxy();
}

async function waitForRwCore() {
  log('info', 'Waiting for rw-core to become available...');
  while (true) {
    const rwCore = findRwCoreInfo();
    if (rwCore) {
      try {
        await fetchConfig(rwCore.socketPath, rwCore.token);
        log('info', 'rw-core is ready');
        return;
      } catch {
        // not ready yet
      }
    }
    await new Promise(r => setTimeout(r, 3000));
  }
}

async function main() {
  log('info', 'sniproxy-sync starting', {
    syncInterval: SYNC_INTERVAL / 1000,
    listenPort: LISTEN_PORT,
    procPath: PROC_PATH,
  });

  fs.mkdirSync(DATA_DIR, { recursive: true });

  await waitForRwCore();
  await syncOnce();

  setInterval(async () => {
    try {
      await syncOnce();
    } catch (e) {
      log('error', 'Sync cycle failed', { error: e.message });
    }
  }, SYNC_INTERVAL);
}

process.on('SIGTERM', () => {
  log('info', 'Received SIGTERM, shutting down');
  if (sniproxyProcess) sniproxyProcess.kill('SIGTERM');
  process.exit(0);
});

process.on('SIGINT', () => {
  log('info', 'Received SIGINT, shutting down');
  if (sniproxyProcess) sniproxyProcess.kill('SIGTERM');
  process.exit(0);
});

main().catch(e => {
  log('error', 'Fatal error', { error: e.message, stack: e.stack });
  process.exit(1);
});
