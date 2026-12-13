/**
 * Per-frame lightning timing shared between Lightning (writer) and Rain (reader), so rain can
 * show drops frozen by a return stroke without any wiring in main.ts.
 */
export const flashState = {
  /** 0..1: share of this frame's flash light that came from sub-millisecond return strokes. */
  strokeFrac: 0,
  /** 0..1: where in the exposure the brightest stroke fell (0 = start/tail, 1 = end/head). */
  strokePhase: 0.5,
};
