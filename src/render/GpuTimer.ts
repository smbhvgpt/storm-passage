const MAX_PENDING = 6;

/**
 * Measures GPU time per frame with EXT_disjoint_timer_query_webgl2. Results arrive a few
 * frames late; `ms` holds a smoothed value (or -1 if the extension is unavailable, as in Safari).
 */
export class GpuTimer {
  ms = -1;
  /** Every finished reading, unsmoothed (ms). */
  onSample: ((ms: number) => void) | null = null;
  private ext: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  private pending: WebGLQuery[] = [];
  private free: WebGLQuery[] = [];
  private active: WebGLQuery | null = null;
  private stalled = 0;

  constructor(private gl: WebGL2RenderingContext) {
    this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2') as { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  }

  get available(): boolean {
    return this.ext !== null;
  }

  begin(): void {
    if (!this.ext || this.active) return;
    // Results far behind: leave this frame unmeasured. A query still in flight must not be reused,
    // and dropping the oldest would mean a slow GPU never delivers a reading at all.
    if (this.pending.length >= MAX_PENDING) {
      if (++this.stalled > 120) this.drop();
      return;
    }
    const q = this.free.pop() ?? this.gl.createQuery();
    if (!q) return;
    this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, q);
    this.active = q;
  }

  end(): void {
    if (!this.ext) return;
    if (this.active) {
      this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
      this.pending.push(this.active);
      this.active = null;
    }
    this.poll();
  }

  private poll(): void {
    const gl = this.gl;
    while (this.pending.length > 0) {
      const q = this.pending[0];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
      // The clock was disturbed (reading the flag clears it): nothing in flight can be trusted.
      if (gl.getParameter(this.ext!.GPU_DISJOINT_EXT)) {
        this.drop();
        break;
      }
      const v = (gl.getQueryParameter(q, gl.QUERY_RESULT) as number) / 1e6;
      this.pending.shift();
      this.free.push(q);
      this.stalled = 0;
      this.ms = this.ms < 0 ? v : this.ms * 0.9 + v * 0.1;
      this.onSample?.(v);
    }
  }

  private drop(): void {
    for (const q of this.pending) this.gl.deleteQuery(q);
    this.pending.length = 0;
    this.stalled = 0;
  }
}
