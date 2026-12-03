const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('first-play stereo FLAC produces spatial PCM and independent EQ at common rates', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'member-pcm-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = path.join(root, process.platform === 'win32' ? 'member-pcm.exe' : 'member-pcm'),
    bank = path.join(root, 'kernels');
  const source = path.join(__dirname, 'member-pcm.cpp');
  if (process.platform === 'win32') {
    // Run from a Visual Studio developer shell for native Windows pipes and paths.
    execFileSync('cl', ['/nologo', '/EHsc', '/O2', '/std:c++17', '/D_USE_MATH_DEFINES', source, '/Fe:' + run], { cwd: root });
  } else {
    execFileSync(process.env.CXX || 'c++', ['-O2', '-std=c++17', source, '-o', run]);
  }
  execFileSync(run, ['clock']);
  const android = path.join(__dirname, '../../android/app/src/main/java/cn/miningqwq/music');
  execFileSync('javac', [
    '-d',
    root,
    ...['FrozenStage', 'Stereo48k', 'StreamEq'].map((name) => path.join(android, name + '.java')),
    path.join(__dirname, 'AndroidMemberPcm.java'),
  ]);
  const kernels = require('../../../public/audio/mining-kernels.json')['48000'];
  fs.writeFileSync(bank, Buffer.concat(kernels.map((k) => Buffer.from(k, 'base64'))));
  const ffmpeg = (args, input) =>
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], { input, maxBuffer: 4 * 1024 * 1024 });
  for (const rate of [32000, 44100, 48000, 88200, 96000, 192000]) {
    // Opposite-polarity bass and center high band exercise both spatial buses and EQ.
    const signal = '0.1*sin(2*PI*440*t)+0.2*sin(2*PI*7200*t)';
    const side = '0.08*sin(2*PI*330*t)';
    const flac = ffmpeg([
      '-f',
      'lavfi',
      '-i',
      `aevalsrc=${signal}+${side}|${signal}-${side}:s=${rate}:d=1`,
      '-c:a',
      'flac',
      '-f',
      'flac',
      'pipe:1',
    ]);
    const decoded = ffmpeg(['-i', 'pipe:0', '-f', 'f32le', 'pipe:1'], flac);
    const render = (route, eq) => {
      const pcm = execFileSync(run, [bank, String(rate), route, eq], { input: decoded });
      return new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
    };
    const dry = render('dry', 'off'),
      wet = render('mining', 'off');
    assert.equal(dry.length, 96000);
    assert.equal(wet.length, dry.length + 2 * 912);
    // Compare aligned samples after the transition. A different volume alone
    // cannot satisfy the stereo spatial residual.
    function residual(a, b, delay = 0) {
      let aa = 0,
        ab = 0,
        bb = 0;
      for (let i = 48000; i < 92000; i++) {
        const x = a[i],
          y = b[i + delay];
        aa += x * x;
        ab += x * y;
        bb += y * y;
      }
      assert.ok(aa > 10 && bb > 10);
      return Math.sqrt(Math.max(0, 1 - (ab * ab) / (aa * bb)));
    }
    const spatial = residual(dry, wet, 2 * 912);
    assert.ok(spatial > 0.05, `rate=${rate}, spatial=${spatial}`);
    for (const [name, off] of [
      ['dry', dry],
      ['mining', wet],
    ]) {
      const on = render(name, 'on');
      const java = execFileSync(
        'java',
        ['-cp', root, 'cn.miningqwq.music.AndroidMemberPcm', bank, String(rate), name, 'on'],
        { input: decoded },
      );
      const androidPcm = new Float32Array(java.buffer, java.byteOffset, java.length / 4);
      assert.equal(androidPcm.length, dry.length);
      let maxError = 0;
      for (let i = 48000; i < 92000; i++) maxError = Math.max(maxError, Math.abs(androidPcm[i] - on[i]));
      assert.ok(maxError < 0.0001, `rate=${rate}, route=${name}, Android/Harmony sample error=${maxError}`);
      const delta = residual(off, on);
      assert.ok(delta > 0.005, `rate=${rate}, route=${name}, EQ=${delta}`);
    }
  }
});
