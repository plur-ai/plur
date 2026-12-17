/**
 * A force layout for a graph of tens of thousands of nodes, without a
 * dependency: Fruchterman-Reingold with repulsion approximated over a quadtree
 * (Barnes-Hut). Starts from a fixed spiral, so the same graph gives the same picture.
 *
 * @module
 */

/** One link between two node indexes; a stronger link pulls harder. */
export interface LayoutLink { readonly a: number; readonly b: number; readonly s: number }

/** A cell this much smaller than its distance counts as one body. */
const THETA = 1
/** Deep enough for distinct points; nodes on one spot share the last cell. */
const MAX_DEPTH = 24
/** Pull towards the centre: keeps small clusters with no link to the rest near it. */
const GRAVITY = 1.5

/** Positions for `n` nodes, centred on 0 with nearly all of them within a radius of 1. */
export function layoutGraph(n: number, links: readonly LayoutLink[], iterations = 80): Array<[number, number]> {
  if (n === 0) return []
  const x = new Float64Array(n), y = new Float64Array(n), fx = new Float64Array(n), fy = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const r = 0.5 * Math.sqrt((i + 0.5) / n), a = i * 2.399963229728653 // the golden angle
    x[i] = r * Math.cos(a); y[i] = r * Math.sin(a)
  }
  const k = 1 / Math.sqrt(n), tree = new QuadTree(n)
  for (let step = 0; step < iterations; step++) {
    fx.fill(0); fy.fill(0)
    tree.build(x, y)
    for (let i = 0; i < n; i++) {
      tree.repel(i, x, y, k * k, fx, fy)
      fx[i] -= GRAVITY * x[i]; fy[i] -= GRAVITY * y[i]
    }
    for (const { a, b, s } of links) {
      const dx = x[a] - x[b], dy = y[a] - y[b], f = s * Math.hypot(dx, dy) / k
      fx[a] -= dx * f; fy[a] -= dy * f; fx[b] += dx * f; fy[b] += dy * f
    }
    const heat = 0.1 * (1 - step / iterations)
    for (let i = 0; i < n; i++) {
      const len = Math.max(0.01, Math.hypot(fx[i], fy[i]))
      x[i] += fx[i] * heat / len; y[i] += fy[i] * heat / len
    }
  }
  return normalise(x, y)
}

/** Centre the picture, scale it to a radius of 1, and pull far small components back towards it. */
function normalise(x: Float64Array, y: Float64Array): Array<[number, number]> {
  const n = x.length
  let mx = 0, my = 0
  for (let i = 0; i < n; i++) { mx += x[i] / n; my += y[i] / n }
  const radii = Float64Array.from(x, (v, i) => Math.hypot(v - mx, y[i] - my)).sort()
  const scale = radii[Math.floor((n - 1) * 0.99)] || 1
  return Array.from(x, (v, i) => {
    const px = (v - mx) / scale, py = (y[i] - my) / scale, r = Math.hypot(px, py)
    const f = r > 1 ? (1 + Math.log(r) * 0.25) / r : 1
    return [px * f, py * f]
  })
}

class QuadTree {
  private child: Int32Array
  private mass: Float64Array
  private cx: Float64Array
  private cy: Float64Array
  /** The one body in a leaf, or -1. */
  private body: Int32Array
  private cells = 0
  private size = 0
  private x0 = 0
  private y0 = 0
  private stack: number[] = []

  constructor(n: number) {
    const cap = Math.max(64, n * 4)
    this.child = new Int32Array(cap * 4)
    this.mass = new Float64Array(cap)
    this.cx = new Float64Array(cap)
    this.cy = new Float64Array(cap)
    this.body = new Int32Array(cap)
  }

  private cell(): number {
    const c = this.cells++
    if (c >= this.mass.length) this.grow()
    this.child.fill(-1, c * 4, c * 4 + 4)
    this.mass[c] = 0; this.cx[c] = 0; this.cy[c] = 0; this.body[c] = -1
    return c
  }

  private grow(): void {
    const bigger = <T extends Int32Array | Float64Array>(a: T): T => {
      const b = new (a.constructor as new (n: number) => T)(a.length * 2)
      b.set(a)
      return b
    }
    this.child = bigger(this.child); this.mass = bigger(this.mass)
    this.cx = bigger(this.cx); this.cy = bigger(this.cy); this.body = bigger(this.body)
  }

  build(x: Float64Array, y: Float64Array): void {
    let x1 = -Infinity, y1 = -Infinity
    this.x0 = Infinity; this.y0 = Infinity
    for (let i = 0; i < x.length; i++) {
      this.x0 = Math.min(this.x0, x[i]); this.y0 = Math.min(this.y0, y[i])
      x1 = Math.max(x1, x[i]); y1 = Math.max(y1, y[i])
    }
    this.size = Math.max(x1 - this.x0, y1 - this.y0, 1e-9) * 1.0001
    this.cells = 0
    this.cell()
    for (let i = 0; i < x.length; i++) this.insert(i, x, y)
    for (let c = 0; c < this.cells; c++) { this.cx[c] /= this.mass[c]; this.cy[c] /= this.mass[c] }
  }

  private insert(i: number, x: Float64Array, y: Float64Array): void {
    let c = 0, left = this.x0, top = this.y0, half = this.size / 2
    for (let depth = 0; ; depth++) {
      const empty = this.mass[c] === 0
      this.mass[c] += 1; this.cx[c] += x[i]; this.cy[c] += y[i]
      if (empty) { this.body[c] = i; return }
      if (depth >= MAX_DEPTH) { this.body[c] = -1; return }
      const sitting = this.body[c]
      if (sitting >= 0) {
        // The leaf had one body: move it one level down, then go on with this one.
        this.body[c] = -1
        const d = this.down(c, x[sitting], y[sitting], left, top, half)
        this.mass[d] = 1; this.cx[d] = x[sitting]; this.cy[d] = y[sitting]; this.body[d] = sitting
      }
      const next = this.down(c, x[i], y[i], left, top, half)
      if (x[i] >= left + half) left += half
      if (y[i] >= top + half) top += half
      half /= 2
      c = next
    }
  }

  private down(c: number, px: number, py: number, left: number, top: number, half: number): number {
    const q = c * 4 + (px >= left + half ? 1 : 0) + (py >= top + half ? 2 : 0)
    if (this.child[q] < 0) { const made = this.cell(); this.child[q] = made }
    return this.child[q]
  }

  /** Add to (fx, fy) the push every other body gives body `i`. */
  repel(i: number, x: Float64Array, y: Float64Array, k2: number, fx: Float64Array, fy: Float64Array): void {
    const stack = this.stack
    stack.length = 0
    stack.push(0, this.size)
    while (stack.length > 0) {
      const size = stack.pop()!, c = stack.pop()!
      if (this.body[c] === i) continue
      const dx = x[i] - this.cx[c], dy = y[i] - this.cy[c], d2 = dx * dx + dy * dy
      const leaf = this.body[c] >= 0 || this.child[c * 4] + this.child[c * 4 + 1] + this.child[c * 4 + 2] + this.child[c * 4 + 3] === -4
      if (leaf || size * size < THETA * THETA * d2) {
        const f = k2 * this.mass[c] / Math.max(d2, 1e-4)
        fx[i] += dx * f; fy[i] += dy * f
        continue
      }
      for (let q = 0; q < 4; q++) if (this.child[c * 4 + q] >= 0) stack.push(this.child[c * 4 + q], size / 2)
    }
  }
}
