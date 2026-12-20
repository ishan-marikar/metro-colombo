export interface WalkFile {
  nodes: number[];
  edges: number[];
}

export interface Point {
  latitude: number;
  longitude: number;
}

export interface WalkGraph {
  lat: Float64Array;
  lng: Float64Array;
  from: Int32Array;
  to: Int32Array;
  /** 0 both ways, 1 only from→to, -1 only to→from. */
  way: Int8Array;
  length: Float64Array;
  around: number[][];
}

const METERS_PER_DEGREE = 111_195;
// How far a stop, pin or doorway may sit from a mapped path and still count as on it.
export const APPROACH_METERS = 50;
export const MAX_WALK_METERS = 800;

function flat(latitude: number): number {
  return Math.cos((latitude * Math.PI) / 180) * METERS_PER_DEGREE;
}

export function decodeWalkGraph(file: WalkFile): WalkGraph {
  const nodeCount = file.nodes.length / 2;
  const lat = new Float64Array(nodeCount);
  const lng = new Float64Array(nodeCount);
  let lastLat = 0;
  let lastLng = 0;
  for (let index = 0; index < nodeCount; index++) {
    lastLat += file.nodes[index * 2];
    lastLng += file.nodes[index * 2 + 1];
    lat[index] = lastLat / 1e5;
    lng[index] = lastLng / 1e5;
  }
  const edgeCount = file.edges.length / 3;
  const from = new Int32Array(edgeCount);
  const to = new Int32Array(edgeCount);
  const way = new Int8Array(edgeCount);
  const length = new Float64Array(edgeCount);
  const around: number[][] = Array.from({ length: nodeCount }, () => []);
  let lastFrom = 0;
  for (let edge = 0; edge < edgeCount; edge++) {
    lastFrom += file.edges[edge * 3];
    from[edge] = lastFrom;
    to[edge] = lastFrom + file.edges[edge * 3 + 1];
    way[edge] = file.edges[edge * 3 + 2];
    length[edge] = Math.hypot(
      (lat[from[edge]] - lat[to[edge]]) * METERS_PER_DEGREE,
      (lng[from[edge]] - lng[to[edge]]) * flat(lat[from[edge]]),
    );
    around[from[edge]].push(edge);
    around[to[edge]].push(edge);
  }
  return { lat, lng, from, to, way, length, around };
}

interface Snap {
  edge: number;
  /** Share of the edge from its `from` end. */
  along: number;
  meters: number;
}

export function snapToPath(
  graph: WalkGraph,
  point: Point,
  limit: number,
): Snap | null {
  const scale = flat(point.latitude);
  let best: Snap | null = null;
  for (let edge = 0; edge < graph.from.length; edge++) {
    const a = graph.from[edge];
    const b = graph.to[edge];
    const ax = (graph.lng[a] - point.longitude) * scale;
    const ay = (graph.lat[a] - point.latitude) * METERS_PER_DEGREE;
    const dx = (graph.lng[b] - graph.lng[a]) * scale;
    const dy = (graph.lat[b] - graph.lat[a]) * METERS_PER_DEGREE;
    const squared = dx * dx + dy * dy;
    const along = squared
      ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / squared))
      : 0;
    const meters = Math.hypot(ax + along * dx, ay + along * dy);
    if (meters <= limit && (!best || meters < best.meters))
      best = { edge, along, meters };
  }
  return best;
}

export type WalkDirection = "leaving" | "arriving";

export interface Walks {
  /** Null when no path within the limit is known, never a straight line. */
  meters: (target: Point) => number | null;
  /** The path itself, from the place to the target. */
  path: (target: Point) => Point[] | null;
}

/**
 * Walking metres between a place and any other point, along mapped paths only.
 */
export function walksAround(
  graph: WalkGraph,
  doors: readonly Point[],
  direction: WalkDirection,
  limit: number = MAX_WALK_METERS,
  approach: number = APPROACH_METERS,
): Walks {
  const reached = new Map<number, number>();
  // The node before each one, or the door (as -1 - its index) a walk set out from.
  const before = new Map<number, number>();
  const queue: [number, number][] = [];
  const visit = (node: number, meters: number, previous: number) => {
    if (meters > limit || meters >= (reached.get(node) ?? Infinity)) return;
    reached.set(node, meters);
    before.set(node, previous);
    let slot = queue.length;
    queue.push([node, meters]);
    while (slot > 0) {
      const parent = (slot - 1) >> 1;
      if (queue[parent][1] <= meters) break;
      [queue[slot], queue[parent]] = [queue[parent], queue[slot]];
      slot = parent;
    }
  };
  const pop = () => {
    const top = queue[0];
    const last = queue.pop()!;
    if (queue.length) {
      queue[0] = last;
      let slot = 0;
      for (;;) {
        let least = slot;
        for (const child of [slot * 2 + 1, slot * 2 + 2])
          if (child < queue.length && queue[child][1] < queue[least][1])
            least = child;
        if (least === slot) break;
        [queue[slot], queue[least]] = [queue[least], queue[slot]];
        slot = least;
      }
    }
    return top;
  };
  // Walking towards the place runs the same search with one-way paths reversed.
  const sign = direction === "leaving" ? 1 : -1;
  const open = (edge: number, forward: boolean) =>
    graph.way[edge] === 0 || graph.way[edge] * sign === (forward ? 1 : -1);

  const starts = doors.flatMap((door) => {
    const snap = snapToPath(graph, door, approach);
    return snap ? [{ ...snap, door }] : [];
  });
  for (const [index, start] of starts.entries()) {
    const length = graph.length[start.edge];
    if (open(start.edge, true))
      visit(
        graph.to[start.edge],
        start.meters + (1 - start.along) * length,
        -1 - index,
      );
    if (open(start.edge, false))
      visit(
        graph.from[start.edge],
        start.meters + start.along * length,
        -1 - index,
      );
  }
  while (queue.length) {
    const [node, meters] = pop();
    if (meters > (reached.get(node) ?? Infinity)) continue;
    for (const edge of graph.around[node]) {
      const forward = graph.from[edge] === node;
      if (!open(edge, forward)) continue;
      visit(
        forward ? graph.to[edge] : graph.from[edge],
        meters + graph.length[edge],
        node,
      );
    }
  }

  const inRange = (target: Point) =>
    doors.some(
      (door) =>
        Math.hypot(
          (door.latitude - target.latitude) * METERS_PER_DEGREE,
          (door.longitude - target.longitude) * flat(door.latitude),
        ) <= limit,
    );

  const reach = (target: Point) => {
    if (!inRange(target)) return null;
    const end = snapToPath(graph, target, APPROACH_METERS);
    if (!end) return null;
    const length = graph.length[end.edge];
    let best = { meters: Infinity, via: 0 };
    const offer = (meters: number, via: number) => {
      if (meters < best.meters) best = { meters, via };
    };
    const a = graph.from[end.edge];
    const b = graph.to[end.edge];
    if (open(end.edge, true))
      offer((reached.get(a) ?? Infinity) + end.along * length, a);
    if (open(end.edge, false))
      offer((reached.get(b) ?? Infinity) + (1 - end.along) * length, b);
    for (const [index, start] of starts.entries())
      if (start.edge === end.edge && open(end.edge, end.along >= start.along))
        offer(
          start.meters + Math.abs(end.along - start.along) * length,
          -1 - index,
        );
    const meters = Math.round(best.meters + end.meters);
    return meters <= limit ? { meters, via: best.via, end } : null;
  };
  const onEdge = ({ edge, along }: Snap): Point => {
    const a = graph.from[edge];
    const b = graph.to[edge];
    return {
      latitude: graph.lat[a] + along * (graph.lat[b] - graph.lat[a]),
      longitude: graph.lng[a] + along * (graph.lng[b] - graph.lng[a]),
    };
  };

  return {
    meters: (target) => reach(target)?.meters ?? null,
    path: (target) => {
      const found = reach(target);
      if (!found) return null;
      const points = [target, onEdge(found.end)];
      let at = found.via;
      while (at >= 0) {
        points.push({ latitude: graph.lat[at], longitude: graph.lng[at] });
        at = before.get(at) ?? -1;
      }
      const start = starts[-1 - at];
      points.push(onEdge(start), start.door);
      return points.reverse();
    },
  };
}
