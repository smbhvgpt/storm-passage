/**
 * Places the compass ribbon's marker labels so that none prints over another. Pure (no DOM): x in
 * pixels along the ribbon. The most important label is placed first; the next takes its usual side of
 * its mark, then the other side, and hides when neither is free.
 */
export interface LabelItem {
  /** Mark position (px) and the label's width (px, 0 = no label). */
  x: number;
  width: number;
  /** Higher is placed first; ties go to the mark nearer the centre of the ribbon. */
  rank: number;
  /** Usual side: true = left of the mark. */
  preferLeft: boolean;
  /** Result (kept from the last call: a label shown stays on its side until it would really collide). */
  left: boolean;
  shown: boolean;
}

/** Gap between a mark's centre and its label, and half the width of the mark itself (px). */
export const LABEL_GAP = 8;
const MARK_HALF = 6;
/** A hidden label needs this much more room to come back than a shown one needs to stay (px). */
const ROOM = 8;

export function layoutLabels(items: LabelItem[], n: number, ribbonWidth: number): void {
  // Insertion sort by importance (a handful of marks; no allocation).
  const mid = ribbonWidth / 2;
  for (let i = 1; i < n; i++) {
    const a = items[i];
    let j = i - 1;
    while (j >= 0 && (items[j].rank < a.rank || (items[j].rank === a.rank && Math.abs(items[j].x - mid) > Math.abs(a.x - mid)))) {
      items[j + 1] = items[j];
      j--;
    }
    items[j + 1] = a;
  }
  for (let i = 0; i < n; i++) {
    const a = items[i];
    const was = a.shown;
    const wasLeft = a.left;
    a.shown = false;
    if (a.width <= 0) continue;
    // A label already up keeps its side; otherwise the usual side is tried first.
    const first = was ? wasLeft : a.preferLeft;
    // Tries 0-1 keep clear of every mark; 2-3 may run over a less important one.
    for (let k = 0; k < 4 && !a.shown; k++) {
      const left = k % 2 === 0 ? first : !first;
      const room = was && left === wasLeft ? 0 : ROOM;
      const x0 = (left ? a.x - LABEL_GAP - a.width : a.x + LABEL_GAP) - room;
      const x1 = x0 + a.width + 2 * room;
      if (x0 + room < 0 || x1 - room > ribbonWidth) continue;
      let ok = true;
      for (let j = 0; j < n && ok; j++) {
        if (j === i) continue;
        const b = items[j];
        // Another mark, or a label already placed.
        if ((k < 2 || j < i) && x1 > b.x - MARK_HALF && x0 < b.x + MARK_HALF) ok = false;
        else if (j < i && b.shown) {
          const b0 = b.left ? b.x - LABEL_GAP - b.width : b.x + LABEL_GAP;
          if (x1 > b0 && x0 < b0 + b.width) ok = false;
        }
      }
      if (ok) {
        a.shown = true;
        a.left = left;
      }
    }
    if (!a.shown) a.left = a.preferLeft;
  }
}
