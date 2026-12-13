/// <reference lib="webworker" />
import { OceanFieldSolver, type SolverInit } from './cpuOceanCore';

let solver: OceanFieldSolver | null = null;

interface StepMsg {
  type: 'step';
  time: number;
  dx: Float32Array;
  dz: Float32Array;
  dy: Float32Array;
  vy: Float32Array;
}

self.onmessage = (e: MessageEvent<{ type: 'init'; init: SolverInit } | StepMsg>) => {
  const m = e.data;
  if (m.type === 'init') {
    solver = new OceanFieldSolver(m.init);
    return;
  }
  if (!solver) return;
  solver.solve(m.time, m.dx, m.dz, m.dy, m.vy);
  (self as unknown as Worker).postMessage(m, [m.dx.buffer, m.dz.buffer, m.dy.buffer, m.vy.buffer]);
};
