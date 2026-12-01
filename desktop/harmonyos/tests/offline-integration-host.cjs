// Host adapters for the HarmonyOS bridge test. Every asset is generated in memory.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ts = require('typescript');

function makeWav(durationMs = 3000, frequency = 440) {
  const sampleRate = 8000;
  const samples = Math.round(sampleRate * durationMs / 1000);
  const file = Buffer.alloc(44 + samples * 2);
  file.write('RIFF', 0);
  file.writeUInt32LE(file.length - 8, 4);
  file.write('WAVEfmt ', 8);
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(1, 22);
  file.writeUInt32LE(sampleRate, 24);
  file.writeUInt32LE(sampleRate * 2, 28);
  file.writeUInt16LE(2, 32);
  file.writeUInt16LE(16, 34);
  file.write('data', 36);
  file.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    file.writeInt16LE(Math.round(1800 * Math.sin(2 * Math.PI * frequency * i / sampleRate)), 44 + i * 2);
  }
  return file;
}

function createKits() {
  const c = fs.constants;
  const fileIo = {
    OpenMode: { READ_ONLY: c.O_RDONLY, WRITE_ONLY: c.O_WRONLY, READ_WRITE: c.O_RDWR,
      CREATE: c.O_CREAT, TRUNC: c.O_TRUNC, EXCL: c.O_EXCL },
    openSync: (name, flags) => ({ fd: fs.openSync(name, flags) }),
    closeSync: file => fs.closeSync(typeof file === 'number' ? file : file.fd),
    writeSync(fd, data, options = {}) {
      const bytes = Buffer.from(data);
      return fs.writeSync(fd, bytes, 0, options.length ?? bytes.length, options.offset ?? null);
    },
    readSync(fd, data, options = {}) {
      const bytes = Buffer.from(data);
      return fs.readSync(fd, bytes, 0, options.length ?? bytes.length, options.offset ?? null);
    },
    readTextSync: name => fs.readFileSync(name, 'utf8'),
    mkdirSync: (name, recursive = false) => fs.mkdirSync(name, { recursive }),
    fsyncSync: fs.fsyncSync,
    accessSync: fs.existsSync,
    unlinkSync: fs.unlinkSync,
    renameSync: fs.renameSync,
    listFileSync: name => fs.readdirSync(name),
    statSync(target) {
      const stat = typeof target === 'string' ? fs.statSync(target) : fs.fstatSync(target);
      return { size: stat.size, mtime: Math.floor(stat.mtimeMs / 1000), isFile: () => stat.isFile() };
    },
  };
  const hash = {
    hash: async (name, algorithm) => crypto.createHash(algorithm).update(await fs.promises.readFile(name)).digest('hex'),
    createHash(algorithm) {
      const digest = crypto.createHash(algorithm);
      return { update: data => digest.update(Buffer.from(data)), digest: () => digest.digest('hex') };
    },
  };
  const statfs = { getFreeSizeSync(dir) {
    const { bavail, bsize } = fs.statfsSync(dir);
    return bavail * bsize;
  } };
  const media = {
    async createAVMetadataExtractor() {
      return {
        async fetchMetadata() {
          const { fd } = this.fdSrc;
          const header = Buffer.alloc(44);
          if (fs.readSync(fd, header, 0, header.length, 0) !== header.length ||
              header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
              header.toString('ascii', 36, 40) !== 'data' || header.readUInt16LE(20) !== 1 ||
              fs.fstatSync(fd).size !== 44 + header.readUInt32LE(40)) throw new Error('invalid PCM fixture');
          return { duration: String(Math.round(header.readUInt32LE(40) * 1000 / header.readUInt32LE(28))),
            hasAudio: 'yes', sampleRate: String(header.readUInt32LE(24)), mimeType: 'audio/wav' };
        },
        async release() {},
      };
    },
  };
  return {
    '@kit.CoreFileKit': { fileIo, hash, statfs },
    '@kit.MediaKit': { media },
    '@kit.ArkTS': { util: { generateRandomUUID: () => crypto.randomUUID() }, url: { URL } },
    '@kit.ArkWeb': { webview: {} },
  };
}

// Load the same application modules imported by Index.ets. Only named platform
// dependencies are substituted. Each loader models a separate process.
function loadArkModules(replacements) {
  const base = path.resolve(__dirname, '../entry/src/main/ets/offline');
  const modules = new Map();
  function load(id) {
    if (Object.hasOwn(replacements, id)) return replacements[id];
    if (!/^\.\/[A-Za-z0-9]+$/.test(id)) throw new Error('Unexpected Harmony dependency ' + id);
    if (!modules.has(id)) {
      const filename = path.join(base, id + '.ets');
      const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
      });
      const module = { exports: {} };
      modules.set(id, module);
      new Function('exports', 'module', 'require', outputText)(module.exports, module, load);
    }
    return modules.get(id).exports;
  }
  return load;
}

module.exports = { makeWav, createKits, loadArkModules };

// RCP and the network/cookie kits are in-memory. The real OfflineTransfer still
// resolves metadata, scopes its two requests, consumes chunks and checks limits.
function createTransport(kits) {
  const site = 'https://echo.miningqwq.cn';
  const cookie = 'session=synthetic-session';
  const fixtures = new Map();
  const pending = new Map();
  const calls = [];
  const network = { online: true, metered: false };
  const arrayBuffer = bytes => Uint8Array.from(bytes).buffer;
  kits['@kit.ArkTS'].util.TextDecoder = {
    create: () => ({ decodeToString: bytes => new TextDecoder().decode(bytes) }),
  };
  kits['@kit.NetworkKit'] = { connection: {
    NetCap: { NET_CAPABILITY_VALIDATED: 1, NET_CAPABILITY_NOT_METERED: 2 },
    getDefaultNetSync: () => ({ netId: network.online ? 10 : 0 }),
    getNetCapabilitiesSync: () => ({ networkCap: network.metered ? [1] : [1, 2] }),
  } };
  kits['@kit.ArkWeb'].webview.WebCookieManager = { fetchCookieSync: () => cookie };
  kits['@kit.RemoteCommunicationKit'] = { rcp: {
    Request: class { constructor(url, method, headers) { Object.assign(this, { url, method, headers }); } },
    createSession() {
      let resume;
      let cancelled = false;
      return {
        cancel() { cancelled = true; resume?.(); },
        close() {},
        async fetch(request) {
          calls.push(request);
          if (!network.online) throw Error('offline');
          const url = new URL(request.url);
          if (url.origin === site) {
            const match = /^\/api\/music\/track\/(\d+)\/(?:download-url|play-url)$/.exec(url.pathname);
            const fixture = fixtures.get(match?.[1]);
            if (!fixture || request.headers.cookie !== cookie) return { statusCode: 403 };
            const data = { trackId: match[1], sourceTrackId: match[1], access: 'free', preview: false,
              resolvedVia: 'primary', offline: fixture.source };
            request.destination(arrayBuffer(Buffer.from(JSON.stringify({ code: 0, data }))));
            return { statusCode: 200 };
          }
          const fixture = Array.from(fixtures.values()).find(item => item.source.url === request.url);
          if (!fixture || request.headers.cookie || request.headers.authorization) throw Error('unexpected CDN request');
          const midpoint = Math.floor(fixture.body.length / 2);
          request.destination(arrayBuffer(fixture.body.subarray(0, midpoint)));
          if (fixture.hold) {
            await new Promise(resolve => {
              resume = resolve;
              pending.set(fixture, resolve);
            });
            pending.delete(fixture);
          }
          if (cancelled) throw Error('cancelled');
          request.destination(arrayBuffer(fixture.body.subarray(midpoint)));
          return { statusCode: 200 };
        },
      };
    },
  } };
  function add(id, { hold = false, durationMs = 3000, expectedDurationMs = durationMs, frequency = 440 } = {}) {
    const body = makeWav(durationMs, frequency);
    const source = { url: 'https://fixture.music.126.net/' + id + '?token=synthetic-cdn',
      level: 'exhigh', mime: 'audio/wav', bytes: body.length,
      md5: crypto.createHash('md5').update(body).digest('hex'), durationMs: expectedDurationMs };
    const fixture = { body, source, hold };
    fixtures.set(id, fixture);
    return fixture;
  }
  return { add, network, calls, pending, release(fixture) { pending.get(fixture)?.(); } };
}
module.exports.createTransport = createTransport;

// Execute the exact script passed to ArkWeb.runJavaScript in a fresh document.
// The host delivers a MessagePort only when the target origin equals this page.
async function attachDocument(load, service, media, site, cold, options = {}) {
  const vm = require('node:vm');
  const { MessageChannel } = require('node:worker_threads');
  const { OfflineChannel, SAVED_PAGE } = load('./OfflineChannel');
  const href = options.url ?? (cold ? SAVED_PAGE : site + '/');
  const location = new URL(href);
  const window = new EventTarget();
  const ready = new Promise(resolve => window.addEventListener('mining-offline-ready', resolve, { once: true }));
  const realm = { self: window, top: options.subframe ? {} : window, window, location, Event, setTimeout, clearTimeout };
  const pages = [];
  const controller = {
    getUrl: () => href,
    async runJavaScript(source) { return vm.runInNewContext(source, realm); },
    createWebMessagePorts() {
      const { port1, port2 } = new MessageChannel();
      pages.push(port2);
      return [{ onMessageEvent(callback) { port1.on('message', callback); },
        postMessageEvent: data => port1.postMessage(data), close: () => port1.close() }, port2];
    },
    postMessage(label, ports, origin) {
      if (location.origin === origin) window.dispatchEvent(Object.assign(new Event('message'), { data: label, ports }));
    },
  };
  let returns = 0;
  const channel = new OfflineChannel(controller, service, media, cold, () => { returns++; });
  await channel.connect();
  const close = () => { channel.reset(); for (const port of pages) port.close(); };
  if (options.expectBridge !== false) {
    let timer;
    try {
      await Promise.race([ready, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('MiningOffline handshake timed out')), 2500);
      })]);
    } catch (e) { close(); throw e; } finally { clearTimeout(timer); }
  }
  return { window, close, async request(command, data) {
    return structuredClone(await window.MiningOffline.request(command, data));
  }, returnCount: () => returns };
}
module.exports.attachDocument = attachDocument;

async function launch(dir, cold = false, online = true) {
  const kits = createKits();
  const transport = createTransport(kits);
  transport.network.online = online;
  const site = 'https://echo.miningqwq.cn';
  const load = loadArkModules(kits);
  const store = new (load('./OfflineStore').OfflineStore)(dir);
  const service = new (load('./OfflineService').OfflineService)(store, site);
  const media = new (load('./OfflineMedia').OfflineMedia)(site, store);
  const document = await attachDocument(load, service, media, site, cold);
  return { ...document, transport, media, store, close() { document.close(); service.close(); } };
}

// Entry for a fresh Node process. No fixtures or issuing document are retained.
async function probeCold(dir, lookup) {
  const app = await launch(dir, true, false);
  try {
    const row = await app.request('find', lookup);
    const opened = app.media.open(row.url);
    if (!opened) throw Error('saved media unavailable after process restart');
    try {
      const digest = crypto.createHash('sha256').update(fs.readFileSync(opened.file.fd)).digest('hex');
      return { digest, status: row.status, bytes: row.bytes, networkRequests: app.transport.calls.length };
    } finally { fs.closeSync(opened.file.fd); }
  } finally { app.close(); }
}
module.exports.launch = launch;
module.exports.probeCold = probeCold;

// The child exits without close() while a partial download still owns a file.
// This leaves the exact on-disk state of an interrupted host process.
async function beginInterruptedDownload(dir) {
  const app = await launch(dir);
  const fixture = app.transport.add('601', { hold: true });
  const row = await app.request('start', { kind: 'download', quality: 'lossless', unmeteredOnly: true,
    source: fixture.source, track: { id: '601', name: '进程重启测试', artist: 'PCM fixture' } });
  const deadline = Date.now() + 10000;
  do {
    const observed = (await app.request('list')).entries.find(candidate => candidate.id === row.id);
    if (observed?.status === 'transferring' && observed.writtenBytes > 0) {
      return { id: row.id, status: observed.status, partialBytes: observed.writtenBytes };
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  throw Error('partial synthetic transfer was never observed');
}
module.exports.beginInterruptedDownload = beginInterruptedDownload;
