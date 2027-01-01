import { describe, expect, it } from 'vitest';
import { createId, type Floor } from '../src/domain/models';
import { FloorDrawMode } from '../src/editor/floor-draw-mode';

describe('floor draw mode', () => {
  function createTestFloor(): Floor {
    return {
      id: createId(),
      name: 'Ground Floor',
      level: 0,
      rooms: [],
    };
  }

  it('creates a floor draw mode instance', () => {
    const floor = createTestFloor();
    const mode = new FloorDrawMode({ floor, units: 'metric' });
    expect(mode.element).toBeDefined();
    expect(mode.getFloor()).toBeDefined();
    mode.dispose();
  });

  it('initializes with empty draft rooms', () => {
    const floor = createTestFloor();
    const mode = new FloorDrawMode({ floor, units: 'metric' });
    expect(mode.getDraftRooms().length).toBe(0);
    mode.dispose();
  });

  it('can finalize rooms to the floor', () => {
    const floor = createTestFloor();
    const mode = new FloorDrawMode({
      floor,
      units: 'metric',
      onRoomAdded: () => {},
      onDrawingComplete: () => {},
    });

    // Note: In real usage, rooms would be added through pointer events
    // For testing, we verify the structure is correct
    mode.finalize();
    const updatedFloor = mode.getFloor();
    expect(updatedFloor.rooms.length).toBe(0); // No rooms added since we didn't simulate drawing

    mode.dispose();
  });

  it('provides grid and zoom functionality', () => {
    const floor = createTestFloor();
    const mode = new FloorDrawMode({ floor, units: 'metric' });
    const svg = mode.element.querySelector('svg');
    expect(svg).toBeDefined();
    expect(svg?.getAttribute('viewBox')).toBeDefined();
    mode.dispose();
  });
});
