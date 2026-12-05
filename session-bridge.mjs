import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { pipeline, Transform } from 'node:stream';
import { checkServerIdentity } from 'node:tls';

const accountMenuStyle = `<style>
  [role="menu"][class*="_signedOutMenu"] [role="menuitem"]:has(
    [data-icon^="dsw-icon-user-outline-"],
    [data-icon^="dsw-icon-paper-plane-outline-"]
  ) { display: none !important; }
</style>`;

function watchProxySession() {
  let pending;
  let prompt;
  async function checkSession() {
    if (prompt || document.visibilityState !== 'visible') return;
    pending ??= fetch('/oauth2/auth', {
      cache: 'no-store', credentials: 'same-origin', redirect: 'manual', signal: AbortSignal.timeout(5000),
    }).then(response => {
      if (response.status !== 401) return;
      prompt = document.createElement('dialog');
      prompt.setAttribute('aria-label', '登录已失效');
      const heading = document.createElement('h2');
      heading.textContent = '登录已失效';
      const message = document.createElement('p');
      message.textContent = '请重新登录以继续使用 DSH。';
      const signIn = document.createElement('a');
      signIn.textContent = '重新登录';
      signIn.href = `/oauth2/sign_in?rd=${encodeURIComponent(location.pathname + location.search + location.hash)}`;
      prompt.append(heading, message, signIn);
      prompt.addEventListener('cancel', () => { prompt.remove(); prompt = undefined; });
      document.body.append(prompt);
      prompt.showModal();
    }).catch(() => {}).finally(() => { pending = undefined; });
    return pending;
  }

  const fetchRequest = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const response = await fetchRequest(...args);
    const url = response.url && new URL(response.url);
    if (url && url.origin === location.origin && /^\/api(?:\/|$)/.test(url.pathname)
      && (response.status === 401 || response.status === 403)) void checkSession();
    return response;
  };
  document.addEventListener('visibilitychange', checkSession);
  window.addEventListener('focus', checkSession);
  window.addEventListener('DOMContentLoaded', checkSession, { once: true });
  setInterval(checkSession, 60_000);
}

function customizePage() {
  const endHead = Buffer.from('</head>');
  const markup = Buffer.from(`${accountMenuStyle}<script>(${watchProxySession})();</script>`);
  let pending = Buffer.alloc(0);
  let inserted = false;
  return new Transform({
    transform(chunk, _, done) {
      if (inserted) return done(null, chunk);
      const data = Buffer.concat([pending, chunk]);
      const at = data.indexOf(endHead);
      if (at !== -1) {
        inserted = true;
        pending = Buffer.alloc(0);
        return done(null, Buffer.concat([data.subarray(0, at), markup, data.subarray(at)]));
      }
      const split = Math.max(0, data.length - endHead.length + 1);
      pending = data.subarray(split);
      done(null, data.subarray(0, split));
    },
    flush(done) { done(null, pending); },
  });
}

const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

function endToEnd(headers) {
  const clean = { ...headers };
  for (const name of [...hopHeaders, ...(headers.connection ?? '').toLowerCase().split(',').map(value => value.trim())]) {
    delete clean[name];
  }
  return clean;
}

function requestResponse(request, options) {
  return new Promise((resolve, reject) => {
    const outgoing = request(options, resolve);
    outgoing.once('error', reject);
    outgoing.end();
  });
}

function sessionCookies(headers) {
  const cookies = headers['set-cookie'] ?? [];
  return cookies.filter(cookie => /(?:^|;\s*)secure(?:;|$)/i.test(cookie)
    && /(?:^|;\s*)httponly(?:;|$)/i.test(cookie) && !/;\s*domain=/i.test(cookie));
}

function mergeCookies(original, issued) {
  const pairs = new Map();
  for (const part of [...(original ?? '').split(';'), ...issued.map(cookie => cookie.split(';', 1)[0])]) {
    const index = part.indexOf('=');
    if (index > 0) pairs.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return [...pairs].map(pair => pair.join('=')).join('; ');
}

export async function startSessionBridge({ publicUrl, upstream, proxyPort, ca, launchQuery }) {
  const backend = new URL(upstream);
  const options = {
    hostname: backend.hostname, port: backend.port, ca, servername: '',
    // The HTTP Host is public, but the TLS certificate identifies the loopback listener.
    checkServerIdentity: (_, certificate) => checkServerIdentity(backend.hostname, certificate),
  };
  const host = publicUrl.host;
  const sockets = new Set();

  function valid(req) {
    return req.headers.host === host && req.url.startsWith('/') && !req.url.startsWith('//');
  }

  async function exchange(req, signal) {
    // Independently check the proxy session: loopback is not an authentication boundary.
    const auth = await requestResponse(httpRequest, {
      hostname: '127.0.0.1', port: proxyPort, path: '/oauth2/auth', signal,
      headers: { host, cookie: req.headers.cookie ?? '' },
    });
    auth.resume();
    if (auth.statusCode !== 202) return [];
    const query = launchQuery();
    if (!query) return [];
    const response = await requestResponse(httpsRequest, { ...options, path: `/${query}`, headers: { host }, signal });
    response.resume();
    return response.statusCode === 303 ? sessionCookies(response.headers) : [];
  }

  function answer(res, upstreamResponse, issued = [], customize = false) {
    const headers = endToEnd(upstreamResponse.headers);
    const inject = customize && upstreamResponse.statusCode === 200
      && /^text\/html\b/i.test(headers['content-type'] ?? '')
      && (!headers['content-encoding'] || headers['content-encoding'] === 'identity');
    if (inject) {
      for (const name of ['content-length', 'etag', 'last-modified', 'accept-ranges']) delete headers[name];
      headers['cache-control'] = 'no-store';
    }
    if (issued.length) {
      headers['set-cookie'] = [...issued, ...(headers['set-cookie'] ?? [])];
      headers['cache-control'] = 'no-store';
    }
    res.writeHead(upstreamResponse.statusCode, headers);
    if (inject) pipeline(upstreamResponse, customizePage(), res, () => {});
    else pipeline(upstreamResponse, res, () => {});
  }

  const server = createServer((req, res) => {
    if (!valid(req)) {
      res.writeHead(400).end();
      return;
    }
    const headers = endToEnd(req.headers);
    const entry = ['/', '/index.html'].includes(req.url.split('?', 1)[0]);
    const customize = entry && req.method === 'GET';
    if (customize) {
      headers['accept-encoding'] = 'identity';
      for (const name of ['if-none-match', 'if-modified-since', 'range', 'if-range']) delete headers[name];
    }
    const backendRequest = { ...options, path: req.url, method: req.method, headers };
    const outgoing = httpsRequest(backendRequest, async response => {
      const document = req.method === 'GET' && (req.headers['sec-fetch-mode'] === 'navigate'
        || (req.headers['sec-fetch-mode'] === undefined && /\btext\/html\b/i.test(req.headers.accept ?? '')));
      if (response.statusCode !== 401 || !document || !entry
        || Number(req.headers['content-length'] ?? 0) !== 0 || req.headers['transfer-encoding']) {
        answer(res, response, [], customize);
        return;
      }
      try {
        const signal = AbortSignal.timeout(5000);
        const issued = await exchange(req, signal);
        if (!issued.length) {
          answer(res, response);
          return;
        }
        const retry = await requestResponse(httpsRequest, {
          ...backendRequest, headers: { ...headers, cookie: mergeCookies(headers.cookie, issued) }, signal,
        });
        response.resume();
        answer(res, retry, issued, customize);
      } catch {
        answer(res, response);
      }
    });
    outgoing.once('error', err => {
      if (res.destroyed) return;
      console.error(`DSH bridge upstream request failed: ${err.code ?? 'unknown error'}`);
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    res.once('close', () => outgoing.destroy());
    req.pipe(outgoing);
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (!valid(req) || req.headers.upgrade?.toLowerCase() !== 'websocket') {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const outgoing = httpsRequest({
      ...options, path: req.url, method: req.method,
      headers: { ...endToEnd(req.headers), connection: 'Upgrade', upgrade: 'websocket' },
    });
    socket.once('close', () => outgoing.destroy());
    outgoing.once('upgrade', (response, peer, remainder) => {
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${response.rawHeaders.map((value, i) => i % 2 ? `${value}\r\n` : `${value}: `).join('')}\r\n`);
      if (remainder.length) socket.write(remainder);
      if (head.length) peer.write(head);
      pipeline(socket, peer, () => {});
      pipeline(peer, socket, () => {});
    });
    outgoing.once('response', response => {
      response.resume();
      socket.end(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\nConnection: close\r\n\r\n`);
    });
    outgoing.once('error', () => socket.destroy());
    outgoing.end();
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
