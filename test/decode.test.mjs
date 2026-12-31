// Drive the built .wasm (all four variants) from Node exactly as a page would,
// and hold it to the same reference MD5s as the native tests. Run
// `scripts/build.sh` first; `npm test` does both.
//
// What this proves that `cargo test` cannot: the wasm-bindgen surface, the
// pointer/length hand-off through wasm memory, that the SIMD build's RGBA is
// byte-identical to the baseline's, that the threads builds decode the same
// pictures on 1, 2, 4 and 8 threads with each thread a Worker on the shared
// memory, and how fast each variant is under V8.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testdata = path.join(root, 'testdata');

const fixtures = readdirSync(testdata)
  .filter((f) => f.endsWith('.ref'))
  .map((f) => {
    const name = f.replace(/\.ref$/, '');
    const [w, h, frames, pixFmt, md5] = readFileSync(path.join(testdata, f), 'utf8').trim().split(/\s+/);
    return { name, w: +w, h: +h, frames: +frames, pixFmt, md5, ivf: readFileSync(path.join(testdata, `${name}.ivf`)) };
  })
  .sort((a, b) => a.name.localeCompare(b.name));
assert.ok(fixtures.length >= 6, 'committed fixtures present');

// The same probe js/detect.js uses: a module containing one v128 op.
const nodeHasSimd = WebAssembly.validate(
  new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]),
);

async function load(variant) {
  const dir = path.join(root, 'pkg', variant);
  const mod = await import(pathToFileURL(path.join(dir, 'wasm_av1.js')).href);
  const bytes = readFileSync(path.join(dir, 'wasm_av1_bg.wasm'));
  const wasm = await mod.default({ module_or_path: bytes });
  return { mod, wasm, variant };
}

/** Decode a whole IVF, hashing packed frames; returns {frames, md5, first, decodeMs}. */
function decodeAll({ mod, wasm }, ivf, { rgba = false, applyGrain = true } = {}) {
  const dec = new mod.Av1Decoder(undefined, applyGrain);
  dec.setSourceIvf(ivf);
  const md5 = createHash('md5');
  const rgbaMd5 = createHash('md5');
  let frames = 0;
  let first = null;
  let decodeMs = 0;
  let convertMs = 0;
  let guard = 0;
  while (!dec.finished()) {
    const t0 = performance.now();
    dec.run();
    decodeMs += performance.now() - t0;
    while (dec.nextFrame()) {
      // Views are rebuilt per frame: memory may have grown during run().
      const view = new Uint8Array(wasm.memory.buffer, dec.framePtr(), dec.frameLen());
      md5.update(view);
      if (!first) {
        first = {
          w: dec.frameWidth(), h: dec.frameHeight(), bitDepth: dec.frameBitDepth(),
          bps: dec.frameBytesPerSample(), layout: dec.frameLayout(), pts: dec.framePts(),
          matrix: dec.frameMatrix(), fullRange: dec.frameFullRange(),
          planes: [0, 1, 2].map((i) => [dec.planeOffset(i), dec.planeStride(i), dec.planeWidth(i), dec.planeHeight(i)]),
        };
      }
      if (rgba) {
        const t1 = performance.now();
        const ptr = dec.convertToRgba();
        convertMs += performance.now() - t1;
        rgbaMd5.update(new Uint8Array(wasm.memory.buffer, ptr, dec.rgbaLen()));
      }
      frames++;
    }
    assert.ok(++guard < 100000, 'decoder never finished');
  }
  const stats = dec.stats();
  dec.free();
  return { frames, md5: md5.digest('hex'), rgbaMd5: rgba ? rgbaMd5.digest('hex') : null, first, decodeMs, convertMs, stats };
}

const layoutOf = { yuv420p: 1, yuv420p10le: 1, yuv444p: 3, gray: 0 };

for (const variant of ['baseline', 'simd']) {
  test(`${variant}: every fixture matches ffmpeg's MD5`, { skip: variant === 'simd' && !nodeHasSimd && 'node lacks wasm SIMD' }, async () => {
    const m = await load(variant);
    assert.equal(m.mod.simdEnabled(), variant === 'simd', 'simdEnabled() reports the build');
    assert.match(m.mod.version(), /^\d+\.\d+\.\d+/);
    for (const fx of fixtures) {
      const r = decodeAll(m, fx.ivf);
      assert.equal(r.frames, fx.frames, `${fx.name}: frame count`);
      assert.equal(r.md5, fx.md5, `${fx.name}: MD5`);
      assert.deepEqual([r.first.w, r.first.h], [fx.w, fx.h], `${fx.name}: size`);
      assert.equal(r.first.layout, layoutOf[fx.pixFmt], `${fx.name}: layout`);
      assert.equal(r.first.bps, fx.pixFmt.endsWith('10le') ? 2 : 1, `${fx.name}: bytes/sample`);
      assert.equal(r.first.pts, 0, `${fx.name}: first pts`);
      assert.equal(r.stats.framesOut, fx.frames);
      assert.equal(r.stats.decodeErrors, 0);
      // Plane geometry is self-consistent: Y at 0, U after Y, V after U.
      const [y, u, v] = r.first.planes;
      assert.equal(y[0], 0);
      assert.equal(y[1], fx.w * r.first.bps);
      if (r.first.layout !== 0) {
        assert.equal(u[0], y[1] * y[3]);
        assert.equal(v[0], u[0] + u[1] * u[3]);
      }
    }
  });
}

for (const variant of ['baseline', 'simd']) {
  test(`${variant}: applyGrain false leaves the film grain out, and changes nothing else`, { skip: variant === 'simd' && !nodeHasSimd && 'node lacks wasm SIMD' }, async () => {
    const m = await load(variant);
    for (const fx of fixtures) {
      const r = decodeAll(m, fx.ivf, { applyGrain: false });
      assert.equal(r.frames, fx.frames, `${fx.name}: frame count`);
      assert.equal(r.stats.decodeErrors, 0);
      // The reference MD5s are of pictures with their grain: without it the
      // grain fixture must differ, and a stream that carries none must not.
      if (fx.name.includes('grain')) assert.notEqual(r.md5, fx.md5, `${fx.name}: grain left out`);
      else assert.equal(r.md5, fx.md5, `${fx.name}: MD5`);
    }
  });
}

// The threads builds, with real threads: test/threads-node.mjs decodes every
// fixture on N threads, each wasm thread a worker_threads Worker on the
// shared memory. One process per run, so that a decoder left waiting for a
// thread is a failed test and not a hung one.
for (const variant of ['threads', 'simd-threads']) {
  for (const threads of [1, 2, 4, 8]) {
    test(`${variant}, ${threads} thread${threads > 1 ? 's' : ''}: every fixture matches ffmpeg's MD5`, { skip: variant === 'simd-threads' && !nodeHasSimd && 'node lacks wasm SIMD' }, () => {
      const run = spawnSync(process.execPath, [path.join(root, 'test', 'threads-node.mjs'), variant, String(threads)], { encoding: 'utf8', timeout: 120000 });
      assert.equal(run.error, undefined, `did not finish: ${run.error?.message}`);
      assert.equal(run.status, 0, run.stderr);
      const r = JSON.parse(run.stdout);
      assert.equal(r.threadsSupported, true, 'threadsSupported() reports the build');
      assert.equal(r.simd, variant === 'simd-threads', 'simdEnabled() reports the build');
      assert.equal(r.applied, threads, 'the decoder runs with the threads asked for');
      // The decoding thread is one of them; the rest are Workers, asked for once.
      assert.equal(r.spawned, threads - 1, 'thread Workers asked for');
      for (const fx of fixtures) {
        // Before the Workers are up, and once they are waiting for work.
        for (const pass of ['cold', 'warm']) {
          assert.equal(r[pass][fx.name].frames, fx.frames, `${fx.name}, ${pass}: frame count`);
          assert.equal(r[pass][fx.name].md5, fx.md5, `${fx.name}, ${pass}: MD5`);
        }
      }
    });
  }
}

test('SIMD and baseline RGBA output are byte-identical', { skip: !nodeHasSimd && 'node lacks wasm SIMD' }, async () => {
  const base = await load('baseline');
  const simd = await load('simd');
  // 177x99 has an odd width (SIMD tail path) and odd height (last chroma row);
  // 320x180 is the plain vectorised case; 10-bit and 4:4:4 take the scalar
  // path in both builds and must still agree.
  for (const fx of fixtures) {
    const a = decodeAll(base, fx.ivf, { rgba: true });
    const b = decodeAll(simd, fx.ivf, { rgba: true });
    assert.equal(a.md5, b.md5, `${fx.name}: planes`);
    assert.equal(a.rgbaMd5, b.rgbaMd5, `${fx.name}: RGBA`);
  }
});

test('push mode: temporal units fed one at a time decode identically', async () => {
  const m = await load('baseline');
  const fx = fixtures.find((f) => f.name.includes('320x180'));
  const reference = decodeAll(m, fx.ivf);

  // Split the IVF into its frames in JS (12-byte frame headers after the 32-byte file header).
  const buf = fx.ivf;
  const units = [];
  let pos = 32;
  while (pos + 12 <= buf.length) {
    const size = buf.readUInt32LE(pos);
    const pts = Number(buf.readBigUInt64LE(pos + 4));
    units.push({ data: buf.subarray(pos + 12, pos + 12 + size), pts });
    pos += 12 + size;
  }
  assert.equal(units.length, fx.frames);

  const dec = new m.mod.Av1Decoder(4);
  const md5 = createHash('md5');
  let frames = 0;
  const drain = () => {
    while (dec.nextFrame()) {
      md5.update(new Uint8Array(m.wasm.memory.buffer, dec.framePtr(), dec.frameLen()));
      frames++;
    }
  };
  for (const u of units) {
    dec.pushTemporalUnit(u.data, u.pts);
    // Keep the ring bounded, like a player would between segments.
    let r;
    do {
      r = dec.run();
      drain();
    } while (r === m.mod.RunResult.Consumed || r === m.mod.RunResult.Full);
  }
  assert.equal(dec.finished(), false);
  dec.endOfStream();
  while (!dec.finished()) {
    dec.run();
    drain();
  }
  assert.equal(frames, reference.frames);
  assert.equal(md5.digest('hex'), reference.md5);
  assert.equal(dec.width(), fx.w);
  dec.free();
});

test('errors: non-IVF input throws, decoder stays usable', async () => {
  const m = await load('baseline');
  const dec = new m.mod.Av1Decoder();
  assert.throws(() => dec.setSourceIvf(new Uint8Array([1, 2, 3])), /IVF/);
  assert.throws(() => dec.run(), /no source/);
  const fx = fixtures[0];
  dec.setSourceIvf(fx.ivf);
  const r = dec.runUntilFull();
  assert.ok(r === m.mod.RunResult.Full || r === m.mod.RunResult.EndOfStream);
  assert.ok(dec.framesBuffered() > 0);
  dec.free();
});

test('speed: decode + convert, ms/frame per variant (informational)', { skip: !nodeHasSimd && 'node lacks wasm SIMD' }, async () => {
  const fx = fixtures.find((f) => f.name.includes('320x180'));
  const rows = [];
  for (const variant of ['baseline', 'simd']) {
    const m = await load(variant);
    decodeAll(m, fx.ivf, { rgba: true }); // warm up the JIT
    let best = null;
    for (let i = 0; i < 5; i++) {
      const r = decodeAll(m, fx.ivf, { rgba: true });
      if (!best || r.decodeMs < best.decodeMs) best = r;
    }
    rows.push({ variant, decode: (best.decodeMs / best.frames).toFixed(3), convert: (best.convertMs / best.frames).toFixed(4) });
  }
  console.log(`\n  ${fx.name}: ms/frame (best of 5)`);
  for (const r of rows) console.log(`    ${r.variant.padEnd(9)} decode ${r.decode}  yuv->rgba ${r.convert}`);
});

test('container: MP4, fragmented MP4 and WebM decode to the IVF reference (rivet-container in wasm)', async () => {
  const m = await load('baseline');
  assert.equal(m.mod.containerSupport(), true, 'default build carries the container feature');
  const ref = fixtures.find((f) => f.name === 'testsrc-320x180-8bit');
  for (const [ext, timescale] of [['mp4', 12288], ['fmp4', 12288], ['webm', 1e9]]) {
    const bytes = readFileSync(path.join(testdata, `testsrc-320x180-8bit.${ext}`));
    const dec = new m.mod.Av1Decoder();
    dec.setSourceContainer(bytes);
    assert.equal(dec.width(), 320, ext);
    assert.equal(dec.timeBaseNum(), 1, ext);
    assert.equal(dec.timeBaseDen(), timescale, `${ext}: timescale`);
    // MP4 knows its sample count; Matroska has no such field (0 = unknown).
    assert.equal(dec.frameCountHint(), ext === 'webm' ? 0 : 48, `${ext}: frame count hint`);
    if (ext !== 'webm') assert.ok(Math.abs(dec.frameRateHint() - 24) < 0.05, `${ext}: fps ${dec.frameRateHint()}`);
    const md5 = createHash('md5');
    let frames = 0;
    let firstPts = null;
    while (!dec.finished()) {
      dec.run();
      while (dec.nextFrame()) {
        if (firstPts === null) firstPts = dec.framePts();
        md5.update(new Uint8Array(m.wasm.memory.buffer, dec.framePtr(), dec.frameLen()));
        frames++;
      }
    }
    assert.equal(frames, ref.frames, `${ext}: frames`);
    assert.equal(md5.digest('hex'), ref.md5, `${ext}: MD5`);
    assert.equal(firstPts, 0, `${ext}: first pts`);
    dec.free();
  }
  // Not a container, not AV1: clean errors, decoder survives.
  const dec = new m.mod.Av1Decoder();
  assert.throws(() => dec.setSourceContainer(new Uint8Array(100)), /container/);
  dec.setSourceIvf(ref.ivf);
  assert.ok(dec.runUntilFull() !== undefined);
  dec.free();
});

test('segment-fed: CMAF init + media segments pushed one at a time (rivet demux, no reset)', async () => {
  const m = await load('simd');
  const ref = fixtures.find((f) => f.name === 'testsrc-320x180-8bit');
  const dec = new m.mod.Av1Decoder(4);
  dec.setInitSegment(readFileSync(path.join(testdata, 'cmaf', 'init.mp4')));
  assert.equal(dec.timeBaseDen(), 0, 'no time base before a segment');
  const md5 = createHash('md5');
  let frames = 0;
  let lastPts = null;
  const drain = () => {
    while (dec.nextFrame()) {
      const pts = dec.framePts();
      if (lastPts !== null) assert.equal(pts - lastPts, 512, 'pts continue across segments');
      lastPts = pts;
      md5.update(new Uint8Array(m.wasm.memory.buffer, dec.framePtr(), dec.frameLen()));
      frames++;
    }
  };
  let samples = 0;
  for (const seg of ['seg0.m4s', 'seg1.m4s']) {
    samples += dec.pushSegment(readFileSync(path.join(testdata, 'cmaf', seg)));
    let r;
    do { r = dec.run(); drain(); } while (r === m.mod.RunResult.Consumed || r === m.mod.RunResult.Full);
  }
  assert.equal(dec.timeBaseNum(), 1);
  assert.equal(dec.timeBaseDen(), 12288);
  assert.equal(dec.finished(), false);
  dec.endOfStream();
  while (!dec.finished()) { dec.run(); drain(); }
  assert.equal(samples, ref.frames);
  assert.equal(frames, ref.frames);
  assert.equal(md5.digest('hex'), ref.md5);
  dec.free();
});

test('seamless rung switch through the JS Decoder: truncate at a boundary, new init, other rung', async () => {
  const m = await load('simd');
  const { Decoder } = await import('../js/decoder.js');
  const rt = { mod: m.mod, wasm: m.wasm, variant: 'simd', simd: true, threads: false, version: m.mod.version() };
  const read = (rel) => readFileSync(path.join(testdata, rel));
  // Reference: each rung on its own.
  const whole = (dir) => {
    const d = new Decoder(rt, { maxBuffered: 8 });
    d.setInitSegment(read(`${dir}/init.mp4`));
    d.pushSegment(read(`${dir}/seg0.m4s`));
    d.pushSegment(read(`${dir}/seg1.m4s`));
    d.endOfStream();
    const out = [];
    while (!d.finished) { d.run(); let f; while ((f = d.nextFrame())) out.push({ pts: f.pts, w: f.width, h: f.height, md5: createHash('md5').update(f.data).digest('hex') }); }
    d.free();
    return out;
  };
  const hi = whole('cmaf');
  const lo = whole('cmaf-lo');
  assert.equal(hi.length, 48);
  assert.equal(lo.length, 48);

  const dec = new Decoder(rt, { maxBuffered: 4 });
  dec.setInitSegment(read('cmaf/init.mp4'));
  assert.equal(dec.pushSegment(read('cmaf/seg0.m4s')), 24);
  assert.equal(dec.pushSegment(read('cmaf/seg1.m4s')), 24);
  const range = dec.lastSegmentRange();
  assert.equal(range.firstPts, 24 * 512, 'the boundary, exactly');
  assert.equal(range.lastPts, 47 * 512);
  const got = [];
  const drain = () => { let f; while ((f = dec.nextFrame())) got.push({ pts: f.pts, w: f.width, h: f.height, md5: createHash('md5').update(f.data).digest('hex') }); };
  while (got.length < 8) { dec.run(); drain(); }
  // The decoder has not reached the boundary: switch there.
  const r = dec.switchStream({ boundaryPts: range.firstPts, init: read('cmaf-lo/init.mp4') });
  assert.equal(r.ok, true);
  assert.equal(r.dropped, 24);
  assert.equal(dec.pushSegment(read('cmaf-lo/seg1.m4s')), 24);
  dec.endOfStream();
  while (!dec.finished) { dec.run(); drain(); }
  assert.equal(got.length, 48);
  for (let i = 1; i < got.length; i++) assert.equal(got[i].pts - got[i - 1].pts, 512, 'pts run on');
  assert.deepEqual(got.slice(0, 24).map((f) => [f.w, f.h, f.md5]), hi.slice(0, 24).map((f) => [f.w, f.h, f.md5]), 'high half exact');
  assert.deepEqual(got.slice(24).map((f) => [f.w, f.h, f.md5]), lo.slice(24).map((f) => [f.w, f.h, f.md5]), 'low half exact');
  // Too late is reported, not done.
  const late = new Decoder(rt, { maxBuffered: 4 });
  late.setInitSegment(read('cmaf/init.mp4'));
  late.pushSegment(read('cmaf/seg0.m4s'));
  late.pushSegment(read('cmaf/seg1.m4s'));
  let n = 0;
  while (n < 30) { late.run(); while (late.nextFrame()) n++; }
  const r2 = late.switchStream({ boundaryPts: 24 * 512, init: read('cmaf-lo/init.mp4') });
  assert.equal(r2.ok, false);
  assert.ok(r2.front > 24 * 512);
  late.free();
  dec.free();
});

test('BandwidthEstimator: two EWMAs, the estimate is the lower (a slow-down is believed at once)', async () => {
  const { BandwidthEstimator } = await import('../js/hls.js');
  const b = new BandwidthEstimator();
  assert.equal(b.estimate, 0);
  // Ten 1 s downloads of 1 MB: 8 Mb/s.
  for (let i = 0; i < 10; i++) b.sample(1, 1_000_000);
  assert.ok(Math.abs(b.estimate - 8e6) / 8e6 < 0.01, `steady: ${b.estimate}`);
  // Then a 4 s download of 1 MB (2 Mb/s): the fast average drops well below 8, the estimate follows it.
  b.sample(4, 1_000_000);
  assert.ok(b.estimate < 5e6, `slow-down believed: ${b.estimate}`);
  // A burst (1 MB in 0.1 s = 80 Mb/s) does not swing it back up as far as the burst says.
  b.sample(0.1, 1_000_000);
  assert.ok(b.estimate < 20e6, `burst not believed: ${b.estimate}`);
  // Trivial samples are ignored.
  const c = new BandwidthEstimator({ defaultEstimate: 123 });
  c.sample(0, 100);
  c.sample(1, 0);
  assert.equal(c.estimate, 123);
});

/**
 * An `HlsAv1Video` of four 4 s segments with the decoder left out: only its
 * asking for segments is under test. `fails(url)` says whether a fetch does.
 * `run(ms)` lets time pass in the player's own 250 ms ticks.
 */
async function hlsWithoutDecoder(t, fails) {
  const { HlsAv1Video } = await import('../js/hls.js');
  let now = 1000;
  let clock = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const asked = [];
  const errors = [];
  const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="init.mp4"\n'
    + [0, 1, 2, 3].map((i) => `#EXTINF:4,\nseg-${i}.m4s\n`).join('') + '#EXT-X-ENDLIST\n';
  const v = new HlsAv1Video({ getContext: () => ({}) }, {
    renderer: '2d',
    clock: () => clock,
    prefetchSeconds: 2,
    onerror: (e) => errors.push({ message: e.message, fatal: e.fatal, at: now }),
    fetchText: async () => playlist,
    fetchBytes: async (url) => {
      if (url.endsWith('init.mp4')) return new Uint8Array(1);
      asked.push({ url: url.replace(/^.*\/r\//, ''), at: now });
      if (fails(url)) throw new Error('HTTP 503');
      return new Uint8Array(1);
    },
  });
  v.player.init = async () => {};
  v.player.openStream = async () => {};
  v.player.play = () => {};
  v.player.pause = () => {};
  v.player.src = {
    flush() {}, setInitSegment() {}, endOfStream() {},
    pushSegment: async () => ({ samples: 1, firstPts: 0, lastPts: 0 }),
    switchStream: async () => ({ ok: true }),
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const run = async (ms) => {
    for (let passed = 0; passed < ms; passed += 250) {
      now += 250;
      t.mock.timers.tick(250);
      await settle();
    }
  };
  t.after(() => v.stop());
  await v.selectVariant('https://media.test/r/720/index.m3u8');
  v.start();
  await settle();
  return { v, asked, errors, run, settle, setClock: (seconds) => { clock = seconds; } };
}

test('HlsAv1Video: a segment that keeps failing is asked for after 0.5, 1, 2, 4 and 8 s, then never', async (t) => {
  const { asked, errors, run } = await hlsWithoutDecoder(t, () => true);
  await run(60_000);
  assert.deepEqual([...new Set(asked.map((a) => a.url))], ['720/seg-0.m4s']);
  const waits = asked.map((a, i) => a.at - (asked[i - 1]?.at ?? a.at));
  assert.deepEqual(waits, [0, 500, 1000, 2000, 4000, 8000]);
  assert.deepEqual(errors.map((e) => e.fatal), [false, false, false, false, false, true]);
  assert.equal(errors.at(-1).message, 'HTTP 503', 'the last error is the cause itself');
});

test('HlsAv1Video: a segment that arrives in the end starts the count again', async (t) => {
  let left = 4;
  const { asked, errors, run, setClock } = await hlsWithoutDecoder(t, () => left-- > 0);
  await run(10_000);
  assert.equal(errors.length, 4);
  assert.equal(asked.at(-1).url, '720/seg-0.m4s');
  // The next segment fails too: it gets all its own tries, from the shortest wait.
  left = Infinity;
  setClock(3);
  await run(60_000);
  const next = asked.filter((a) => a.url === '720/seg-1.m4s');
  assert.deepEqual(next.slice(1).map((a, i) => a.at - next[i].at), [500, 1000, 2000, 4000, 8000]);
  assert.equal(errors.filter((e) => e.fatal).length, 1);
});

test('HlsAv1Video: a seek leaves the failing segment, and what it was waiting for, behind', async (t) => {
  const { v, asked, errors, run, settle, setClock } = await hlsWithoutDecoder(t, (url) => url.endsWith('seg-0.m4s'));
  await run(2_000);
  const before = asked.length;
  setClock(9);
  v.seek(9);
  await settle();
  assert.equal(asked.at(-1).url, '720/seg-2.m4s', 'asked for at once, not after the wait');
  await run(60_000);
  assert.ok(asked.slice(before).every((a) => a.url !== '720/seg-0.m4s'));
  assert.ok(errors.every((e) => !e.fatal));
});

test('HlsAv1Video: a failure that comes in after a seek says nothing about the segment now wanted', async (t) => {
  let fail;
  const { v, asked, errors, run, setClock } = await hlsWithoutDecoder(t, () => false);
  v.fetchBytes = (url) => new Promise((resolve, reject) => {
    asked.push({ url: url.replace(/^.*\/r\//, '') });
    fail = () => reject(new Error('HTTP 503'));
  });
  setClock(3);
  await run(250);
  assert.equal(asked.at(-1).url, '720/seg-1.m4s');
  setClock(13);
  v.seek(13);
  fail();
  await run(500);
  assert.equal(asked.at(-1).url, '720/seg-3.m4s', 'the next tick asks, with no wait');
  assert.deepEqual(errors, []);
});

test('HlsAv1Video: after giving up, a seek or start() asks again, and so does another rung', async (t) => {
  let down = true;
  const { v, asked, errors, run } = await hlsWithoutDecoder(t, (url) => down && url.includes('/720/'));
  const gaveUp = () => errors.filter((e) => e.fatal).length;
  await run(20_000);
  assert.equal(gaveUp(), 1);
  for (const [i, again] of [() => v.seek(0), () => v.start()].entries()) {
    const before = asked.length;
    again();
    await run(20_000);
    assert.equal(asked.length - before, 6);
    assert.equal(gaveUp(), i + 2);
  }
  assert.equal(await v.selectVariant('https://media.test/r/480/index.m3u8'), 'boundary');
  await run(500);
  assert.equal(asked.at(-1).url, '480/seg-0.m4s');
  assert.equal(gaveUp(), 3);
});
