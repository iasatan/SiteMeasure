import { createId, DEFAULT_DOOR_HEIGHT_METERS, DEFAULT_DOOR_WIDTH_METERS as DOOR_WIDTH, type Door, type Point, type Room, type Wall } from '../domain/models';
import { distanceBetween, nearestPointOnSegment } from '../geometry';

const EPSILON = 0.001;
const JAMB = 0.05;

export function roomOutline(room: Room): Point[] {
  if (room.points.length >= 3 && room.points.every((point) =>
    Number.isFinite(point.xMeters) && Number.isFinite(point.yMeters))) return room.points;
  if (room.walls.length >= 3 && room.walls.every((wall, index) =>
    distanceBetween(wall.end, room.walls[(index + 1) % room.walls.length].start) < 0.05)) return room.walls.map((wall) => wall.start);
  return [];
}

const add = (a: Point, b: Point): Point => ({ xMeters: a.xMeters + b.xMeters, yMeters: a.yMeters + b.yMeters });
const subtract = (a: Point, b: Point): Point => ({ xMeters: a.xMeters - b.xMeters, yMeters: a.yMeters - b.yMeters });
const scale = (point: Point, factor: number): Point => ({ xMeters: point.xMeters * factor, yMeters: point.yMeters * factor });
const dot = (a: Point, b: Point): number => a.xMeters * b.xMeters + a.yMeters * b.yMeters;

interface Edge {
  start: Point;
  end: Point;
  axis: Point;
  interior: Point;
  length: number;
  wall?: Wall;
}

function boundaryEdges(room: Room): Edge[] {
  const points = roomOutline(room);
  const winding = Math.sign(points.reduce((area, a, index) => {
    const b = points[(index + 1) % points.length];
    return area + a.xMeters * b.yMeters - a.yMeters * b.xMeters;
  }, 0));
  if (!winding) return [];

  return points.flatMap((start, index) => {
    const end = points[(index + 1) % points.length];
    const length = distanceBetween(start, end);
    if (length < EPSILON) return [];
    const axis = scale(subtract(end, start), 1 / length);
    const interior = { xMeters: -axis.yMeters * winding, yMeters: axis.xMeters * winding };
    if (!room.walls.length) return [{ start, end, length, axis, interior }];
    return room.walls.flatMap((wall) => {
      if (![wall.start, wall.end].every((point) => distanceBetween(point, nearestPointOnSegment(point, start, end)) <= EPSILON)) return [];
      const wallLength = distanceBetween(wall.start, wall.end);
      return wallLength < EPSILON ? [] : [{
        ...wall, wall, length: wallLength, axis: scale(subtract(wall.end, wall.start), 1 / wallLength), interior,
      }];
    });
  });
}

function overlap(a: Edge, b: Edge, delta: Point) {
  if (dot(a.interior, b.interior) > -1 + 1e-8) return null;
  const start = add(a.start, delta);
  const first = dot(subtract(b.start, start), a.axis);
  const second = dot(subtract(b.end, start), a.axis);
  const low = Math.max(0, Math.min(first, second));
  const high = Math.min(a.length, Math.max(first, second));
  if (high - low < EPSILON) return null;
  return { low, high, gap: dot(subtract(b.start, start), a.interior) };
}

export function snapRoomTranslation(moving: Room[], stationary: Room[], delta: Point, tolerance: number): Point {
  let bestGap = tolerance;
  let result = delta;
  const fixedEdges = stationary.flatMap(boundaryEdges);
  for (const a of moving.flatMap(boundaryEdges)) {
    for (const b of fixedEdges) {
      const shared = overlap(a, b, delta);
      if (!shared || Math.abs(shared.gap) >= bestGap) continue;
      bestGap = Math.abs(shared.gap);
      result = add(delta, scale(a.interior, shared.gap));
    }
  }
  return result;
}

export function translateRoom(room: Room, delta: Point): Room {
  return {
    ...room,
    points: room.points.map((point) => add(point, delta)),
    walls: room.walls.map((wall) => ({ ...wall, start: add(wall.start, delta), end: add(wall.end, delta) })),
    objects: room.objects.map((object) => ({
      ...object,
      ...(object.xMeters === undefined ? {} : { xMeters: object.xMeters + delta.xMeters }),
      ...(object.yMeters === undefined ? {} : { yMeters: object.yMeters + delta.yMeters }),
    })),
  };
}

export function doorSegment(room: Room, door: Door): [Point, Point] | null {
  const wall = room.walls.find((candidate) => candidate.id === door.wallId);
  if (!wall) return null;
  const right = room.walls.find((candidate) => candidate.id === door.rightWallId);
  if (right) return [wall.end, right.start];
  const length = distanceBetween(wall.start, wall.end);
  if (length < EPSILON || door.offsetMeters + door.widthMeters > length + EPSILON) return null;
  const axis = scale(subtract(wall.end, wall.start), 1 / length);
  return [add(wall.start, scale(axis, door.offsetMeters)), add(wall.start, scale(axis, door.offsetMeters + door.widthMeters))];
}

export function doorsAlign(a: Room, first: Door, b: Room, second: Door): boolean {
  const one = doorSegment(a, first);
  const two = doorSegment(b, second);
  return !!one && !!two && (distanceBetween(one[0], two[0]) <= EPSILON && distanceBetween(one[1], two[1]) <= EPSILON
    || distanceBetween(one[0], two[1]) <= EPSILON && distanceBetween(one[1], two[0]) <= EPSILON)
    && (first.heightMeters ?? DEFAULT_DOOR_HEIGHT_METERS) === (second.heightMeters ?? DEFAULT_DOOR_HEIGHT_METERS);
}

export function connectedRooms(rooms: Room[], first: Room): Room[] {
  const connected = [first];
  const seen = new Set([first.id]);
  for (const room of connected) {
    for (const candidate of rooms) {
      if (seen.has(candidate.id) || !room.doors.some((door) => candidate.doors.some((other) =>
        door.id === other.id && doorsAlign(room, door, candidate, other)))) continue;
      connected.push(candidate);
      seen.add(candidate.id);
    }
  }
  return connected;
}

export interface DoorSite {
  rooms: [Room, Room];
  edges: [Edge, Edge];
  start: Point;
  end: Point;
}

export function sharedDoorSites(rooms: Room[]): DoorSite[] {
  const sites: DoorSite[] = [];
  const edges = rooms.map(boundaryEdges);
  rooms.forEach((first, index) => {
    for (let other = index + 1; other < rooms.length; other += 1) {
      const second = rooms[other];
      if (first.doors.some((door) => second.doors.some((peer) =>
        door.id === peer.id && doorsAlign(first, door, second, peer)))) continue;
      let best: { site: DoorSite; length: number } | undefined;
      for (const a of edges[index]) {
        for (const b of edges[other]) {
          const shared = overlap(a, b, { xMeters: 0, yMeters: 0 });
          if (!shared || Math.abs(shared.gap) > EPSILON) continue;
          let free = [[shared.low + JAMB, shared.high - JAMB]];
          for (const [room, edge] of [[first, a], [second, b]] as const) {
            if (!edge.wall) continue;
            for (const opening of [...room.doors, ...room.windows]) {
              if (opening.wallId !== edge.wall.id || opening.rightWallId) continue;
              const from = add(edge.start, scale(edge.axis, opening.offsetMeters));
              const to = add(from, scale(edge.axis, opening.widthMeters));
              const offsets = [from, to].map((point) => dot(subtract(point, a.start), a.axis));
              const low = Math.min(...offsets) - JAMB;
              const high = Math.max(...offsets) + JAMB;
              free = free.flatMap(([start, end]) => high <= start || low >= end
                ? [[start, end]] : [[start, Math.min(end, low)], [Math.max(start, high), end]]);
            }
          }
          const span = free.filter(([start, end]) => end - start >= DOOR_WIDTH)
            .sort(([aStart, aEnd], [bStart, bEnd]) => (bEnd - bStart) - (aEnd - aStart))[0];
          if (!span) continue;
          const length = span[1] - span[0];
          if (best && best.length >= length) continue;
          const start = add(a.start, scale(a.axis, (span[0] + span[1] - DOOR_WIDTH) / 2));
          best = { length, site: { rooms: [first, second], edges: [a, b], start, end: add(start, scale(a.axis, DOOR_WIDTH)) } };
        }
      }
      if (best) sites.push(best.site);
    }
  });
  return sites;
}

export function addSharedDoor(site: DoorSite): Room[] {
  // Both room plans store the opening under the same ID, with offsets measured from their own wall starts.
  const id = createId();
  return site.rooms.map((room, index) => {
    const edge = site.edges[index];
    const points = roomOutline(room);
    const walls = room.walls.length ? room.walls : points.map((start, i) => ({
      id: createId(), start, end: points[(i + 1) % points.length], thicknessMeters: 0.15,
    }));
    const wall = edge.wall ?? walls[points.indexOf(edge.start)];
    const offsetMeters = Math.min(...[site.start, site.end].map((point) => dot(subtract(point, edge.start), edge.axis)));
    return {
      ...room, walls,
      doors: [...room.doors, { id, wallId: wall.id, offsetMeters, widthMeters: DOOR_WIDTH, heightMeters: DEFAULT_DOOR_HEIGHT_METERS }],
    };
  });
}
