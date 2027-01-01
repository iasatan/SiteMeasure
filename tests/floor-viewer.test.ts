import { describe, expect, it, vi } from 'vitest';
import { createId, createProject, createRoom, type Floor, type Room } from '../src/domain/models';
import { FloorViewer } from '../src/editor/floor-viewer';
import { addSharedDoor, connectedRooms, doorSegment, doorsAlign, sharedDoorSites, snapRoomTranslation, translateRoom } from '../src/editor/floor-connections';
import { remapProjectIds } from '../src/data/local-storage-repository';

function rectangle(name: string, x: number, y = 0): Room {
  const room = createRoom(name);
  room.points = [
    { xMeters: x, yMeters: y }, { xMeters: x + 3, yMeters: y },
    { xMeters: x + 3, yMeters: y + 2 }, { xMeters: x, yMeters: y + 2 },
  ];
  return room;
}

describe('floor viewer', () => {
  function createTestFloor(rooms: Room[] = []): Floor {
    return {
      id: createId(),
      name: 'Ground floor',
      level: 0,
      rooms,
    };
  }

  function pointer(target: Element, type: string, x: number, y: number, id = 1): void {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
    Object.defineProperties(event, {
      pointerId: { value: id },
      pointerType: { value: 'touch' },
    });
    target.dispatchEvent(event);
  }

  it('continues a touch drag when implicit room capture transfers to the canvas', () => {
    const room = rectangle('Kitchen', 0);
    const onRoomsMoved = vi.fn<(rooms: Room[]) => boolean>(() => true);
    const onRoomClick = vi.fn();
    const viewer = new FloorViewer({ floor: createTestFloor([room]), units: 'metric', onRoomsMoved, onRoomClick });
    const svg = viewer.element.querySelector('svg')!;
    const polygon = svg.querySelector('polygon')!;
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 400));

    pointer(polygon, 'pointerdown', 200, 200);
    pointer(polygon, 'pointermove', 220, 200);
    pointer(polygon, 'lostpointercapture', 220, 200);
    pointer(svg, 'pointermove', 250, 200);
    pointer(svg, 'pointerup', 250, 200);

    expect(onRoomsMoved).toHaveBeenCalledOnce();
    expect(onRoomsMoved.mock.calls[0][0][0].points[0].xMeters).toBeCloseTo(0.5);
    expect(viewer.getFloor().rooms[0].points[0].xMeters).toBeCloseTo(0.5);
    expect(onRoomClick).not.toHaveBeenCalled();
  });

  it('cancels a touch drag when the canvas loses capture', () => {
    const room = rectangle('Kitchen', 0);
    const onRoomsMoved = vi.fn(() => true);
    const viewer = new FloorViewer({ floor: createTestFloor([room]), units: 'metric', onRoomsMoved });
    const svg = viewer.element.querySelector('svg')!;
    const group = svg.querySelector('[data-room-id]')!;
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 400));

    pointer(group, 'pointerdown', 200, 200);
    pointer(group, 'pointermove', 220, 200);
    expect(group.hasAttribute('transform')).toBe(true);
    pointer(svg, 'lostpointercapture', 220, 200);
    pointer(svg, 'pointerup', 250, 200);

    expect(group.hasAttribute('transform')).toBe(false);
    expect(onRoomsMoved).not.toHaveBeenCalled();
    expect(viewer.getFloor().rooms[0].points).toEqual(room.points);
  });

  it('shows an empty state without emitting invalid SVG coordinates', () => {
    const viewer = new FloorViewer({ floor: createTestFloor([createRoom()]), units: 'metric' });
    const svg = viewer.element.querySelector('svg');

    expect(svg?.querySelector('.floor-empty-title')?.textContent).toBe('No room outlines yet');
    expect(svg?.querySelector('polygon')).toBeNull();
    expect([...svg!.querySelectorAll('text')].every((text) =>
      Number.isFinite(Number(text.getAttribute('x'))) && Number.isFinite(Number(text.getAttribute('y'))))).toBe(true);
  });

  it('renders a room outline from its closed walls when points are missing', () => {
    const room = createRoom('Kitchen');
    const corners = [
      { xMeters: 0, yMeters: 0 },
      { xMeters: 4, yMeters: 0 },
      { xMeters: 4, yMeters: 3 },
      { xMeters: 0, yMeters: 3 },
    ];
    room.walls = corners.map((start, index) => ({
      id: createId(),
      start,
      end: corners[(index + 1) % corners.length],
      thicknessMeters: 0.1,
    }));

    const viewer = new FloorViewer({ floor: createTestFloor([room]), units: 'metric' });
    const svg = viewer.element.querySelector('svg');

    expect(svg?.querySelector('polygon')?.getAttribute('points')).toBe('0,0 4,0 4,3 0,3');
    expect(svg?.querySelector('.floor-room-area')?.textContent).toBe('12.00 m²');
    expect(svg?.querySelector('.floor-empty-title')).toBeNull();
  });

  it('snaps facing walls without moving the room along the wall or joining overlapping interiors', () => {
    const kitchen = rectangle('Kitchen', 0);
    const hall = rectangle('Hall', 4);
    const delta = snapRoomTranslation([hall], [kitchen], { xMeters: -0.9, yMeters: 0.2 }, 0.2);
    expect(delta).toEqual({ xMeters: -1, yMeters: 0.2 });
    expect(sharedDoorSites([kitchen, translateRoom(hall, delta)])).toHaveLength(1);
    expect(sharedDoorSites([kitchen, rectangle('Overlap', 0)])).toHaveLength(0);
    expect(sharedDoorSites([kitchen, rectangle('Corner only', 3, 1.9)])).toHaveLength(0);
  });

  it('creates one doorway across reversed wall directions and preserves the pairing when copied or moved', () => {
    const first = rectangle('Kitchen', 0);
    const second = rectangle('Hall', 3, 0.5);
    const [site] = sharedDoorSites([first, second]);
    const [a, b] = addSharedDoor(site);
    const project = createProject('Connections');
    project.buildings[0].floors[0].rooms = [a, b];
    const floor = remapProjectIds(project).buildings[0].floors[0];
    const [copyA, copyB] = floor.rooms;
    expect(doorsAlign(copyA, copyA.doors[0], copyB, copyB.doors[0])).toBe(true);
    expect(connectedRooms(floor.rooms, copyA)).toEqual(floor.rooms);
    expect(sharedDoorSites(floor.rooms)).toHaveLength(0);
    expect(doorSegment(a, a.doors[0])?.[0].yMeters).toBeCloseTo(0.95);
    const [movedA, movedB] = floor.rooms.map((room) => translateRoom(room, { xMeters: 5, yMeters: -2 }));
    expect(doorsAlign(movedA, movedA.doors[0], movedB, movedB.doors[0])).toBe(true);

    const viewer = new FloorViewer({ floor, units: 'metric' });
    expect(viewer.element.querySelectorAll('[data-shared-door]')).toHaveLength(1);
  });

  it('does not offer a door through an occupied wall', () => {
    const [a] = addSharedDoor(sharedDoorSites([rectangle('Kitchen', 0), rectangle('Hall', 3)])[0]);
    a.windows.push({ ...a.doors[0], id: createId(), offsetMeters: 0, widthMeters: 2 });
    a.doors = [];
    expect(sharedDoorSites([a, rectangle('Hall', 3)])).toHaveLength(0);
  });
});
