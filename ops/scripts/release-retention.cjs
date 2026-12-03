const fs = require('node:fs');
const path = require('node:path');

const releaseId = /^echo-\d{14}-[a-f0-9]{8}$/;
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const exists = name => fs.lstatSync(name, { throwIfNoEntry: false });

// Only descend through real child directories. In particular a Windows dependency
// junction belongs to the checkout, so unlink the junction itself.
function removeChild(parent, name, removed) {
  if (path.basename(name) !== name || !name || name === '.' || name === '..') throw Error('Invalid cleanup target');
  if (fs.realpathSync(parent) !== parent) throw Error('Unexpected cleanup parent: ' + parent);
  const target = path.join(parent, name);
  const stat = exists(target);
  if (!stat) return;
  if (stat.isSymbolicLink()) fs.unlinkSync(target);
  else if (stat.isDirectory()) fs.rmSync(target, { recursive: true, maxRetries: 2 });
  else if (stat.isFile()) fs.unlinkSync(target);
  else throw Error('Unexpected artifact type: ' + target);
  removed.push(target);
}

function realDir(root, id) {
  const dir = path.join(root, id);
  return exists(dir)?.isDirectory() && fs.realpathSync(dir) === dir ? dir : null;
}

function cleanupServer({ music, login, jobs, backups, current, inUse }) {
  const removed = [];
  const completed = [];
  for (const entry of fs.readdirSync(backups, { withFileTypes: true })) {
    if (!entry.isDirectory() || !releaseId.test(entry.name)) continue;
    const backup = realDir(backups, entry.name);
    const stamp = backup && exists(path.join(backup, 'deployment-complete'));
    if (stamp?.isFile()) completed.push({ id: entry.name, time: stamp.mtimeMs });
  }
  const keep = new Set([current, ...completed.filter(item => item.id !== current)
    .sort((a, b) => b.time - a.time || b.id.localeCompare(a.id)).slice(0, 2).map(item => item.id)]);
  function protect(name) {
    if (!name || !path.isAbsolute(name)) return;
    for (const candidate of [name, fs.existsSync(name) && fs.realpathSync(name)].filter(Boolean)) {
      for (const root of [music, login, jobs, backups]) {
        const id = path.relative(root, candidate).split(path.sep)[0];
        if (releaseId.test(id)) keep.add(id);
      }
    }
  }
  for (const name of inUse) protect(name);
  // Iterating the Set also visits newly discovered dependency owners.
  for (const id of keep) {
    for (const root of [music, login]) {
      for (const name of ['node_modules', '.next']) protect(path.join(root, id, name));
    }
  }
  for (const item of completed) {
    if (keep.has(item.id)) continue;
    const job = realDir(jobs, item.id);
    if (job) {
      const result = path.join(job, 'result.json');
      if (!exists(result)?.isFile()) continue;
      const state = readJson(result);
      if (state.id !== item.id || state.status !== 'success') continue;
      for (const name of ['release.tar.gz', 'music', 'login', 'ops']) removeChild(job, name, removed);
    }
    for (const root of [music, login]) {
      const dir = realDir(root, item.id);
      if (!dir) continue;
      for (const name of ['.next', 'node_modules']) removeChild(dir, name, removed);
    }
  }
  return removed;
}

function cleanupLocal(temp, current, verifyHistoricalArchive = () => false) {
  const root = fs.realpathSync(temp);
  const stages = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^echo-publish-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    const dir = realDir(root, entry.name);
    if (!dir || !exists(path.join(dir, 'receipt.json'))?.isFile()) continue;
    let receipt;
    try { receipt = readJson(path.join(dir, 'receipt.json')); } catch { continue; }
    if (receipt.schema !== 2 || receipt.verified !== true || !releaseId.test(receipt.id)) continue;
    const archive = path.join(dir, receipt.id + '.tar.gz');
    if (path.resolve(receipt.archive || '.') !== archive) continue;
    stages.push({ dir, receipt, archive });
  }
  const ids = [...new Set(stages.map(s => s.receipt.id))].filter(id => id !== current).sort().reverse();
  const keep = new Set([current, ...ids.slice(0, 2)]);
  const removed = [];
  for (const { dir, receipt, archive } of stages) {
    if (!exists(archive)?.isFile()) continue;
    for (const name of ['music', 'login']) {
      const source = realDir(dir, name);
      if (source && exists(path.join(source, 'node_modules'))?.isSymbolicLink()) removeChild(source, 'node_modules', removed);
    }
    for (const name of ['music', 'login', 'release', 'music.tar', 'login.tar']) removeChild(dir, name, removed);
    if (!keep.has(receipt.id) && (receipt.githubVerified === true || verifyHistoricalArchive(receipt))) {
      removeChild(dir, path.basename(archive), removed);
    }
  }
  return removed;
}

module.exports = { cleanupServer, cleanupLocal };
