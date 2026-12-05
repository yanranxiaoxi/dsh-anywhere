import { spawn, spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, copyFileSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:https';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startSessionBridge } from './session-bridge.mjs';

const workspace = '/home/node/workspace';
const startupFile = `${workspace}/.dsh-startup.sh`;
const runDir = '/run/dsh-anywhere';
const launchFile = `${runDir}/launch-url`;
const port = 3080;
const proxyPort = 4180;
const upstream = `https://127.0.0.1:${port}`;

function required(name) {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`Missing ${name}`);
  return value;
}

function httpsUrl(name) {
  let url;
  try { url = new URL(required(name)); } catch { throw new Error(`${name} must be an HTTPS URL`); }
  if (url.protocol !== 'https:' || url.href !== `${url.origin}${url.pathname}`) {
    throw new Error(`${name} must be an HTTPS URL without credentials, query, or fragment`);
  }
  return url;
}

function list(value = '') {
  return [...new Set(value.split(',').map(item => item.trim()).filter(Boolean))];
}

function localUsers() {
  const encoded = process.env.DSH_LOCAL_HTPASSWD_B64;
  if (!encoded) return '';
  const entries = Buffer.from(encoded, 'base64').toString('utf8').trim();
  const users = new Set();
  for (const line of entries.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_.@-]+):\$2[aby]\$(?:0[4-9]|[12]\d|3[01])\$[./A-Za-z0-9]{53}$/.exec(line);
    if (!match || users.has(match[1])) throw new Error('DSH_LOCAL_HTPASSWD_B64 must contain unique username:bcrypt entries');
    users.add(match[1]);
  }
  return `${entries.replaceAll('\r\n', '\n')}\n`;
}

function configuration() {
  const publicUrl = httpsUrl('DSH_PUBLIC_URL');
  if (publicUrl.pathname !== '/') throw new Error('DSH_PUBLIC_URL must use the root path');
  const issuer = httpsUrl('OAUTH2_PROXY_OIDC_ISSUER_URL');
  const clientId = required('OAUTH2_PROXY_CLIENT_ID');
  required('OAUTH2_PROXY_CLIENT_SECRET');
  required('OAUTH2_PROXY_COOKIE_SECRET');
  const groups = list(process.env.DSH_ALLOWED_GROUPS);
  const emails = list(process.env.DSH_ALLOWED_EMAILS);
  if (!groups.length && !emails.length) throw new Error('Set DSH_ALLOWED_GROUPS and/or DSH_ALLOWED_EMAILS');
  if (groups.some(group => /[\x00-\x1f\x7f]/.test(group) || group === '*')) throw new Error('Invalid DSH_ALLOWED_GROUPS');
  if (emails.some(email => !/^[^\s@*]+@[^\s@*]+\.[^\s@*]+$/u.test(email))) {
    throw new Error('DSH_ALLOWED_EMAILS must contain exact email addresses');
  }
  const users = localUsers();
  const cookieExpire = process.env.OAUTH2_PROXY_COOKIE_EXPIRE?.trim() || '12h';
  const cookieRefresh = process.env.OAUTH2_PROXY_COOKIE_REFRESH?.trim() || (users ? '0' : '2m');
  // OAuth2 Proxy's OIDC refresh validation rejects local sessions without an ID token.
  if (users && cookieRefresh !== '0' && cookieRefresh !== '0s') {
    throw new Error('Set OAUTH2_PROXY_COOKIE_REFRESH=0 or disable DSH_LOCAL_HTPASSWD_B64; OAuth2 Proxy cannot refresh htpasswd sessions');
  }
  return { publicUrl, issuer, clientId, groups, emails, users, cookieExpire, cookieRefresh };
}

function workspaceEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !name.startsWith('OAUTH2_PROXY_') && !['DSH_LOCAL_HTPASSWD_B64', 'DSH_OIDC_CA_B64'].includes(name)));
}

function prepareStartupScript() {
  try {
    copyFileSync(new URL('./startup.sh', import.meta.url), startupFile, constants.COPYFILE_EXCL);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  if (!lstatSync(startupFile).isFile()) throw new Error(`${startupFile} must be a regular file`);
}

async function start(config) {
  const { publicUrl, issuer, clientId, groups, emails, users, cookieExpire, cookieRefresh } = config;
  const temp = mkdtempSync(`${runDir}/instance-`);
  const cert = `${temp}/loopback.crt`;
  const key = `${temp}/loopback.key`;
  const children = new Set();
  let stopping = false;
  let bridge;
  let launchQuery;

  function stop(code) {
    if (stopping) return;
    stopping = true;
    process.exitCode = code;
    bridge?.close();
    for (const child of children) child.kill('SIGTERM');
    const timer = setTimeout(() => {
      for (const child of children) child.kill('SIGKILL');
    }, 8000);
    timer.unref();
  }

  function launch(program, args, env, stdout = 'inherit', optional = false) {
    const child = spawn(program, args, { cwd: workspace, env, stdio: ['ignore', stdout, 'inherit'] });
    children.add(child);
    child.once('error', err => {
      console.error(`${optional ? startupFile : program}: ${err.message}`);
      children.delete(child);
      if (!optional) stop(1);
    });
    child.once('exit', (code, signal) => {
      children.delete(child);
      if (optional) {
        if (!stopping && code !== 0) console.error(`${startupFile} failed (${signal ?? `exit ${code}`}); services remain running`);
        return;
      }
      if (!stopping) console.error(`${program} exited; stopping container`);
      stop(1);
    });
    return child;
  }

  process.once('SIGTERM', () => stop(0));
  process.once('SIGINT', () => stop(0));
  process.once('exit', () => {
    rmSync(launchFile, { force: true });
    rmSync(temp, { recursive: true, force: true });
  });
  rmSync(launchFile, { force: true });

  const dshEnv = workspaceEnvironment();

  const tls = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '3650',
    '-keyout', key, '-out', cert, '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'ignore' });
  if (tls.status !== 0) throw new Error('Could not create the DSH loopback TLS certificate');
  chmodSync(key, 0o600);
  const trustBundle = `${temp}/ca-bundle.crt`;
  writeFileSync(trustBundle, Buffer.concat([
    readFileSync('/etc/pki/tls/certs/ca-bundle.crt'), Buffer.from('\n'), readFileSync(cert),
  ]), { mode: 0o600 });

  const args = [
    '--provider=keycloak-oidc', `--oidc-issuer-url=${issuer.href.replace(/\/$/, '')}`,
    `--custom-templates-dir=${fileURLToPath(new URL('./templates/', import.meta.url))}`,
    `--provider-display-name=${process.env.DSH_LOGIN_BUTTON_TEXT?.trim() || '使用 Keycloak 登录'}`,
    `--client-id=${clientId}`, `--redirect-url=${publicUrl.origin}/oauth2/callback`,
    '--code-challenge-method=S256', `--scope=openid profile email${groups.length ? ' groups' : ''}`,
    `--http-address=0.0.0.0:${proxyPort}`,
    '--cookie-secure=true', '--cookie-samesite=lax',
    `--cookie-expire=${cookieExpire}`, `--cookie-refresh=${cookieRefresh}`,
    '--pass-host-header=true', '--proxy-websockets=true', '--upstream-timeout=1h',
    '--api-route=^/api(/|$)',
    '--pass-basic-auth=false', '--pass-user-headers=false', '--request-logging=false',
  ];
  const trusted = list(process.env.DSH_TRUSTED_PROXY_IPS);
  if (trusted.length) args.push('--reverse-proxy=true', ...trusted.map(ip => `--trusted-proxy-ip=${ip}`));
  if (emails.length) {
    const file = `${temp}/emails`;
    writeFileSync(file, `${emails.join('\n')}\n`, { mode: 0o600 });
    args.push(`--authenticated-emails-file=${file}`);
  } else {
    args.push('--email-domain=*');
  }
  for (const group of groups) args.push(`--allowed-group=${group}`);
  if (users) {
    const file = `${temp}/htpasswd`;
    writeFileSync(file, users, { mode: 0o600 });
    args.push(`--htpasswd-file=${file}`, '--display-htpasswd-form=true');
    if (groups.length) args.push('--htpasswd-user-group=' + groups[0]);
  }
  if (process.env.DSH_OIDC_CA_B64) {
    const file = `${temp}/oidc-ca.crt`;
    writeFileSync(file, Buffer.from(process.env.DSH_OIDC_CA_B64, 'base64'), { mode: 0o600 });
    args.push(`--provider-ca-file=${file}`, '--use-system-trust-store=true');
  }

  bridge = await startSessionBridge({ publicUrl, upstream, proxyPort, ca: readFileSync(cert), launchQuery: () => launchQuery });
  if (stopping) {
    bridge.close();
    return;
  }
  args.push(`--upstream=${bridge.url}`);

  const dsh = launch('dsh', [
    '--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', String(port),
    '--public-url', publicUrl.href, '--trusted-host', publicUrl.host, '--tls-cert', cert, '--tls-key', key,
  ], dshEnv, 'pipe');
  createInterface({ input: dsh.stdout }).on('line', line => {
    const prefix = 'dsh web: ';
    if (!line.startsWith(`${prefix}https://`)) {
      console.log(line);
      return;
    }
    try {
      const url = new URL(line.slice(prefix.length));
      if (url.origin !== publicUrl.origin || url.pathname !== '/' || !url.search) throw new Error();
      launchQuery = url.search;
      writeFileSync(launchFile, `${url.href}\n`, { mode: 0o600 });
      console.log('DSH started; browser sessions are established through OAuth2 Proxy');
    } catch {
      console.error('Could not record the DSH launch URL');
      stop(1);
    }
  });
  launch('oauth2-proxy', args, {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    SSL_CERT_FILE: trustBundle,
    OAUTH2_PROXY_CLIENT_SECRET: process.env.OAUTH2_PROXY_CLIENT_SECRET,
    OAUTH2_PROXY_COOKIE_SECRET: process.env.OAUTH2_PROXY_COOKIE_SECRET,
  });

  while (!stopping) {
    try {
      await healthcheck();
      break;
    } catch {
      if (!stopping) await delay(1000);
    }
  }
  if (stopping) return;

  try {
    prepareStartupScript();
    const startupEnv = { ...dshEnv };
    delete startupEnv.DEEPSEEK_API_KEY;
    launch('/bin/bash', [startupFile], startupEnv, 'inherit', true);
  } catch (err) {
    console.error(`${startupFile}: ${err.message}; services remain running`);
  }
}

async function healthcheck() {
  accessSync(launchFile);
  const signal = AbortSignal.timeout(3000);
  const response = await fetch('http://127.0.0.1:4180/ready', { signal });
  if (!response.ok) throw new Error('OAuth2 Proxy is not ready');
  await new Promise((resolve, reject) => {
    // This checks only reachability on loopback; the proxy independently verifies TLS.
    get(upstream, { rejectUnauthorized: false, signal }, response => {
      response.resume();
      if (response.statusCode < 500) resolve();
      else reject(new Error('DSH upstream is not ready'));
    }).on('error', reject);
  });
}

try {
  if (process.argv[2] === 'healthcheck') await healthcheck();
  else if (process.argv[2] === 'check-config') configuration();
  else await start(configuration());
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
