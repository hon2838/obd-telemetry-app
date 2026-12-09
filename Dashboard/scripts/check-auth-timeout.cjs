// Exercise the real proxy against a slow HTTP backend, including denial paths.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const { NextRequest } = require('next/server');

async function main() {
  let authMeHits = 0;
  const server = http.createServer((req, res) => {
    authMeHits++;
    const cookie = req.headers.cookie;
    if (cookie === 'obd_session=slow') {
      const timer = setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ mustChangePassword: false }));
      }, 6000);
      res.on('close', () => clearTimeout(timer));
    } else if (cookie === 'obd_session=stalled') {
      // Leave the socket open until the proxy's abort deadline closes it.
    } else {
      res.writeHead(cookie === 'obd_session=invalid' ? 401 : 503, { 'Content-Type': 'application/json' });
      res.end('{}');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  process.env.INTERNAL_API_URL = `http://127.0.0.1:${server.address().port}`;
  const filename = path.resolve(__dirname, '../proxy.ts');
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = Module._nodeModulePaths(path.dirname(filename));
  compiled._compile(output, filename);
  const request = (urlPath, session) => new NextRequest(`https://dashboard.example${urlPath}`, session ? {
    headers: { Cookie: `obd_session=${session}` },
  } : undefined);
  try {
    // Public-Fastify and HTML page routes keep full /api/auth/me gate + timeout handling
    for (const gatedPath of ['/overview', '/api/agent/latest', '/api/drives/../agent/latest']) {
      const slow = await compiled.exports.proxy(request(gatedPath, 'slow'));
      assert.equal(slow.headers.get('x-middleware-next'), '1', `Slow valid session on ${gatedPath} must proceed`);
      const invalid = await compiled.exports.proxy(request(gatedPath, 'invalid'));
      assert.equal(invalid.status, gatedPath.startsWith('/api/') ? 401 : 307, `Invalid credentials on ${gatedPath} must remain denied`);
      const unavailable = await compiled.exports.proxy(request(gatedPath, 'unavailable'));
      assert.equal(unavailable.status, 503, `Unavailable auth on ${gatedPath} must fail closed`);
    }

    const started = performance.now();
    const stalled = await compiled.exports.proxy(request('/api/agent/latest', 'stalled'));
    assert.equal(stalled.status, 503, 'A stalled authentication request must fail closed');
    assert.ok(performance.now() - started < 18000, 'Authentication must keep a bounded deadline');

    // Known backend-protected API routes reject missing cookies locally and skip duplicate /api/auth/me hops
    const hitsBefore = authMeHits;
    const unauthProtected = await compiled.exports.proxy(request('/api/telemetry/latest', null));
    assert.equal(unauthProtected.status, 401, 'Missing cookie on protected API route must return 401');
    const directProtected = await compiled.exports.proxy(request('/api/telemetry/latest', 'slow'));
    assert.equal(directProtected.headers.get('x-middleware-next'), '1', 'Known protected API route must forward directly');
    const directOverview = await compiled.exports.proxy(request('/api/drives/overview', 'slow'));
    assert.equal(directOverview.headers.get('x-middleware-next'), '1', 'Compact overview API route must forward directly');
    assert.equal(authMeHits, hitsBefore, 'Known protected API routes must not make duplicate /api/auth/me calls');

    console.log('Authentication timeout & protected-route trim checks passed.');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
