// The worker reports two sets of 30 third-octave levels (in 0.1 dBFS)
// per 4800 stereo frames. Keep only the session's small, bounded summary.
const STRIDE = 60;
const MISSING = -9999;
const STEP = 4800;

export class MiningGains {
  private readonly values: Int16Array;
  private readonly ready: Uint8Array;
  constructor(frames: number) {
    this.ready = new Uint8Array(Math.ceil(frames / STEP));
    this.values = new Int16Array(this.ready.length * STRIDE);
  }

  // A seek starts on a multiple of PHASE (44 steps); skip its preroll.
  writer(startFrame = 0, firstFrame = 0) {
    let tail = "";
    return (chunk: Buffer) => {
      const lines = (tail + chunk.toString("ascii")).split("\n");
      tail = lines.pop()!.slice(-512);
      for (const line of lines) {
        if (!/^G \d{1,5}(?: -?\d{1,4}){60}\r?$/.test(line)) continue;
        const [offset, ...row] = line.slice(2).split(" ").map(Number);
        const at = startFrame / STEP + offset;
        if (at >= this.ready.length || at * STEP < firstFrame || (startFrame && this.ready[at])) continue;
        this.values.set(row, at * STRIDE);
        this.ready[at] = 1;
      }
    };
  }

  read(start: number) {
    const rows = [];
    for (let i = start; i < start + 150 && this.ready[i]; i++) {
      const row = this.values.subarray(i * STRIDE, (i + 1) * STRIDE);
      rows.push(Array.from(row, value => value === MISSING ? null : value / 10));
    }
    return { start, rows, end: start + rows.length >= this.ready.length };
  }
}
