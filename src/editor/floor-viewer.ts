import { type Floor, type Point, type Room } from '../domain/models';
import { formatArea, polygonArea } from '../geometry';
import { connectedRooms, doorSegment, doorsAlign, roomOutline, snapRoomTranslation, translateRoom } from './floor-connections';

export interface FloorViewerOptions {
  floor: Floor;
  units: 'metric' | 'imperial';
  onRoomClick?(room: Room): void;
  onRoomDoubleClick?(room: Room): void;
  onRoomsMoved?(rooms: Room[]): boolean;
}

interface ViewBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface PointerSnapshot {
  id: number;
  screenX: number;
  screenY: number;
  world: Point;
}

export class FloorViewer {
  readonly element: HTMLElement;
  private floor: Floor;
  private readonly units: 'metric' | 'imperial';
  private readonly onRoomClick: FloorViewerOptions['onRoomClick'];
  private readonly onRoomDoubleClick: FloorViewerOptions['onRoomDoubleClick'];
  private readonly onRoomsMoved: FloorViewerOptions['onRoomsMoved'];
  private readonly svg: SVGSVGElement;
  private viewBox: ViewBox = { x: -1, y: -1, width: 14, height: 11 };
  private panOrigin: Point | null = null;
  private originalViewBox: ViewBox | null = null;
  private pinchDistance = 0;
  private pinchStartViewBox: ViewBox | null = null;
  private readonly pointers = new Map<number, PointerSnapshot>();
  private lastPointerUpAt = 0;
  private lastHandledDoubleClickAt = 0;
  private selectedRoomId: string | null = null;
  private drag: { rooms: Room[]; stationary: Room[]; shapes: SVGElement[]; origin: PointerSnapshot; delta: Point | null } | null = null;
  private suppressClick = false;
  private showGrid = true;

  constructor(options: FloorViewerOptions) {
    this.floor = structuredClone(options.floor);
    this.units = options.units;
    this.onRoomClick = options.onRoomClick;
    this.onRoomDoubleClick = options.onRoomDoubleClick;
    this.onRoomsMoved = options.onRoomsMoved;

    this.element = document.createElement('div');
    this.element.className = 'floor-viewer';

    this.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.svg.setAttribute('viewBox', `${this.viewBox.x} ${this.viewBox.y} ${this.viewBox.width} ${this.viewBox.height}`);
    this.svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    this.svg.setAttribute('role', 'application');
    this.svg.setAttribute('aria-label', `Floor plan for ${this.floor.name}`);
    this.element.append(this.svg);

    this.addEventListeners();
    this.fitViewToContent();
    this.render();
  }

  private addEventListeners(): void {
    this.svg.addEventListener('pointerdown', (event) => this.handlePointerDown(event));
    this.svg.addEventListener('pointermove', (event) => this.handlePointerMove(event));
    this.svg.addEventListener('pointerup', (event) => this.handlePointerUp(event));
    this.svg.addEventListener('pointercancel', (event) => this.handlePointerUp(event, true));
    this.svg.addEventListener('lostpointercapture', (event) => {
      if (event.target === this.svg) this.handlePointerUp(event, true);
    });
    this.svg.addEventListener('wheel', (event) => this.handleWheel(event), { passive: false });
    this.svg.addEventListener('keydown', (event) => this.handleKeyDown(event));
  }

  private handlePointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    this.suppressClick = false;
    if (this.pointers.size === 0) {
      this.panOrigin = this.screenToWorld({ screenX: event.clientX, screenY: event.clientY });
      this.originalViewBox = { ...this.viewBox };
    }

    const snapshot: PointerSnapshot = {
      id: event.pointerId,
      screenX: event.clientX,
      screenY: event.clientY,
      world: this.screenToWorld({ screenX: event.clientX, screenY: event.clientY }),
    };
    this.pointers.set(event.pointerId, snapshot);

    const target = (event.target as Element).closest<SVGGElement>('[data-room-id]');
    const room = this.floor.rooms.find((candidate) => candidate.id === target?.dataset.roomId);
    if (this.pointers.size === 1 && this.onRoomsMoved && target && room) {
      const rooms = connectedRooms(this.floor.rooms, room);
      const ids = new Set(rooms.map(({ id }) => id));
      this.drag = {
        rooms, stationary: this.floor.rooms.filter(({ id }) => !ids.has(id)), origin: { ...snapshot }, delta: null,
        shapes: [...this.svg.querySelectorAll<SVGElement>('[data-room-id], [data-door-room]')]
          .filter((shape) => ids.has(shape.dataset.roomId ?? shape.dataset.doorRoom ?? '')),
      };
    }
    if (this.pointers.size === 2) {
      this.clearDrag();
      this.suppressClick = true;
      const pointers = Array.from(this.pointers.values());
      const p1 = pointers[0];
      const p2 = pointers[1];
      this.pinchDistance = Math.hypot(p2.screenX - p1.screenX, p2.screenY - p1.screenY);
      this.pinchStartViewBox = { ...this.viewBox };
    }
    if (!target || this.pointers.size > 1) this.svg.setPointerCapture?.(event.pointerId);

    event.preventDefault();
  }

  private clearDrag(): void {
    this.drag?.shapes.forEach((shape) => shape.removeAttribute('transform'));
    this.drag = null;
  }

  private updateDrag(event: PointerEvent, ending = false): void {
    const drag = this.drag;
    if (!drag) return;
    const { origin, shapes, rooms, stationary } = drag;
    if (!drag.delta && Math.hypot(event.clientX - origin.screenX, event.clientY - origin.screenY) < 5) return;
    if (!ending && !drag.delta) this.svg.setPointerCapture?.(event.pointerId);
    this.suppressClick = true;
    const rect = this.svg.getBoundingClientRect();
    const zoom = Math.min(rect.width / this.viewBox.width, rect.height / this.viewBox.height);
    const world = this.screenToWorld({ screenX: event.clientX, screenY: event.clientY });
    const delta = snapRoomTranslation(rooms, stationary, {
      xMeters: world.xMeters - origin.world.xMeters,
      yMeters: world.yMeters - origin.world.yMeters,
    }, Math.min(0.3, 12 / zoom));
    drag.delta = delta;
    shapes.forEach((shape) => shape.setAttribute('transform', `translate(${delta.xMeters} ${delta.yMeters})`));
  }

  private handlePointerMove(event: PointerEvent): void {
    const snapshot = this.pointers.get(event.pointerId);
    if (!snapshot) return;

    snapshot.screenX = event.clientX;
    snapshot.screenY = event.clientY;
    snapshot.world = this.screenToWorld({ screenX: event.clientX, screenY: event.clientY });

    if (this.drag && this.drag.origin.id === event.pointerId) {
      this.updateDrag(event);
    } else if (this.pointers.size === 1 && this.panOrigin && this.originalViewBox && !this.suppressClick) {
      const delta = {
        x: this.panOrigin.xMeters - snapshot.world.xMeters,
        y: this.panOrigin.yMeters - snapshot.world.yMeters,
      };
      this.viewBox = {
        x: this.viewBox.x + delta.x,
        y: this.viewBox.y + delta.y,
        width: this.originalViewBox.width,
        height: this.originalViewBox.height,
      };
      this.updateSvgViewBox();
    } else if (this.pointers.size === 2) {
      const pointers = Array.from(this.pointers.values());
      const p1 = pointers[0];
      const p2 = pointers[1];
      const newDistance = Math.hypot(p2.screenX - p1.screenX, p2.screenY - p1.screenY);
      if (this.pinchDistance > 0 && this.pinchStartViewBox) {
        const ratio = newDistance / this.pinchDistance;
        this.viewBox = {
          x: this.pinchStartViewBox.x,
          y: this.pinchStartViewBox.y,
          width: this.pinchStartViewBox.width / ratio,
          height: this.pinchStartViewBox.height / ratio,
        };
        this.updateSvgViewBox();
      }
    }

    event.preventDefault();
  }

  private handlePointerUp(event: PointerEvent, canceled = false): void {
    if (!this.pointers.delete(event.pointerId)) return;
    if (this.drag?.origin.id === event.pointerId) {
      if (!canceled) this.updateDrag(event, true);
      const { rooms, delta } = this.drag;
      this.clearDrag();
      if (!canceled && delta && (delta.xMeters !== 0 || delta.yMeters !== 0)) {
        const moved = rooms.map((room) => translateRoom(room, delta));
        if (this.onRoomsMoved?.(moved)) {
          const updates = new Map(moved.map((room) => [room.id, room]));
          this.floor.rooms = this.floor.rooms.map((room) => updates.get(room.id) ?? room);
          this.render();
        }
      }
    }

    if (this.pointers.size === 0) {
      this.panOrigin = null;
      this.originalViewBox = null;
    }

    if (this.pointers.size === 1) {
      this.pinchDistance = 0;
      this.pinchStartViewBox = null;
    }

    if (canceled || this.suppressClick) return;
    const now = performance.now();
    if (now - this.lastPointerUpAt < 300) {
      const target = (event.target as Element).closest<SVGElement>('[data-room-id]');
      if (target && now - this.lastHandledDoubleClickAt > 300) {
        this.lastHandledDoubleClickAt = now;
        const roomId = target.dataset.roomId;
        if (roomId) {
          const room = this.floor.rooms.find((r) => r.id === roomId);
          if (room) this.onRoomDoubleClick?.(room);
        }
      }
    }
    this.lastPointerUpAt = now;

    event.preventDefault();
  }

  private handleWheel(event: WheelEvent): void {
    event.preventDefault();
    if (this.pointers.size) return;
    const scale = event.deltaY > 0 ? 1.2 : 0.8;
    const pos = this.screenToWorld({ screenX: event.clientX, screenY: event.clientY });
    this.viewBox = {
      x: pos.xMeters - (pos.xMeters - this.viewBox.x) * scale,
      y: pos.yMeters - (pos.yMeters - this.viewBox.y) * scale,
      width: this.viewBox.width * scale,
      height: this.viewBox.height * scale,
    };
    this.updateSvgViewBox();
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      this.selectedRoomId = null;
      this.render();
    }
  }

  private screenToWorld(screen: { screenX: number; screenY: number }): Point {
    const rect = this.svg.getBoundingClientRect();
    const scale = Math.min(rect.width / this.viewBox.width, rect.height / this.viewBox.height) || 1;
    const x = (screen.screenX - rect.left - rect.width / 2) / scale;
    const y = (screen.screenY - rect.top - rect.height / 2) / scale;
    return {
      xMeters: this.viewBox.x + this.viewBox.width / 2 + x,
      yMeters: this.viewBox.y + this.viewBox.height / 2 + y,
    };
  }

  private fitViewToContent(): void {
    const points = this.floor.rooms.flatMap(roomOutline);
    if (points.length === 0) return;

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    for (const point of points) {
      minX = Math.min(minX, point.xMeters);
      maxX = Math.max(maxX, point.xMeters);
      minY = Math.min(minY, point.yMeters);
      maxY = Math.max(maxY, point.yMeters);
    }

    if (minX === Infinity) return;

    const padding = 1;
    const width = maxX - minX + 2 * padding;
    const height = maxY - minY + 2 * padding;
    this.viewBox = {
      x: minX - padding,
      y: minY - padding,
      width,
      height,
    };
    this.updateSvgViewBox();
  }

  private updateSvgViewBox(): void {
    this.svg.setAttribute('viewBox', `${this.viewBox.x} ${this.viewBox.y} ${this.viewBox.width} ${this.viewBox.height}`);
    this.svg.querySelector('.floor-grid')?.replaceWith(this.buildGrid());
  }

  private render(): void {
    this.svg.replaceChildren();
    
    const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
    const style = document.createElementNS('http://www.w3.org/2000/svg', 'style');
    style.textContent = `
      .floor-viewer svg { background: #fafafa; }
      .floor-room { fill: #fffdf8; stroke: #45675b; stroke-width: 0.055; cursor: pointer; }
      .floor-room:hover { fill: #eef4ed; }
      .floor-room.selected { stroke: #e85d3f; stroke-width: 0.09; fill: #fff0e9; }
      .floor-room-label { fill: #173b33; font-size: 0.3px; font-weight: bold; pointer-events: none; }
      .floor-room-area { fill: #66736f; font-size: 0.2px; pointer-events: none; }
      .floor-door { stroke: #e85d3f; stroke-width: 0.12; pointer-events: none; }
      .floor-grid { stroke: #ccd5ce; stroke-width: 0.015; }
      .floor-empty-state { fill: #66736f; font-family: sans-serif; text-anchor: middle; pointer-events: none; }
      .floor-empty-panel { fill: #fffdf8; fill-opacity: 0.95; stroke: #c9d0c9; stroke-width: 0.02; }
      .floor-empty-title { fill: #173b33; font-size: 0.42px; font-weight: bold; }
      .floor-empty-hint { font-size: 0.25px; }
    `;
    defs.append(style);
    this.svg.append(defs);

    if (this.showGrid) {
      this.svg.append(this.buildGrid());
    }

    for (const room of this.floor.rooms) {
      const group = this.buildRoom(room);
      if (group) this.svg.append(group);
    }
    const seen = new Set<string>();
    for (const line of this.svg.querySelectorAll<SVGLineElement>('[data-shared-door]')) {
      const id = line.dataset.sharedDoor;
      if (!id) continue;
      if (seen.has(id)) {
        line.remove();
        continue;
      }
      seen.add(id);
      this.svg.append(line);
    }

    if (!this.floor.rooms.some((room) => roomOutline(room).length >= 3)) {
      this.svg.append(this.buildEmptyState());
    }
  }

  private buildEmptyState(): SVGGElement {
    const group = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    group.setAttribute('class', 'floor-empty-state');
    const centerX = this.viewBox.x + this.viewBox.width / 2;
    const centerY = this.viewBox.y + this.viewBox.height / 2;
    const panel = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    panel.setAttribute('x', String(centerX - 4.5));
    panel.setAttribute('y', String(centerY - 0.6));
    panel.setAttribute('width', '9');
    panel.setAttribute('height', '1.2');
    panel.setAttribute('rx', '0.08');
    panel.setAttribute('class', 'floor-empty-panel');
    const title = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    title.setAttribute('x', String(centerX));
    title.setAttribute('y', String(centerY - 0.08));
    title.setAttribute('class', 'floor-empty-title');
    title.textContent = this.floor.rooms.length === 0 ? 'Draw your first room' : 'No room outlines yet';
    const hint = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    hint.setAttribute('x', String(centerX));
    hint.setAttribute('y', String(centerY + 0.32));
    hint.setAttribute('class', 'floor-empty-hint');
    hint.textContent = 'Choose Draw mode to sketch one or more rooms';
    group.append(panel, title, hint);
    return group;
  }

  private buildGrid(): SVGElement {
    const grid = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    grid.setAttribute('class', 'floor-grid');

    const step = Math.max(1, Math.ceil(Math.max(this.viewBox.width, this.viewBox.height) / 100));
    const minX = Math.floor(this.viewBox.x / step) * step;
    const maxX = Math.ceil((this.viewBox.x + this.viewBox.width) / step) * step;
    const minY = Math.floor(this.viewBox.y / step) * step;
    const maxY = Math.ceil((this.viewBox.y + this.viewBox.height) / step) * step;

    for (let x = minX; x <= maxX; x += step) {
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      line.setAttribute('x1', String(x));
      line.setAttribute('y1', String(minY));
      line.setAttribute('x2', String(x));
      line.setAttribute('y2', String(maxY));
      grid.append(line);
    }

    for (let y = minY; y <= maxY; y += step) {
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      line.setAttribute('x1', String(minX));
      line.setAttribute('y1', String(y));
      line.setAttribute('x2', String(maxX));
      line.setAttribute('y2', String(y));
      grid.append(line);
    }

    return grid;
  }

  private buildRoom(room: Room): SVGElement | null {
    const points = roomOutline(room);
    if (points.length < 3) return null;

    const group = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    group.setAttribute('data-room-id', room.id);
    group.addEventListener('click', (event) => {
      event.stopPropagation();
      if (this.suppressClick) return;
      this.selectedRoomId = room.id;
      this.onRoomClick?.(room);
      this.render();
    });

    const polygon = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
    polygon.setAttribute('points', points.map((point) => `${point.xMeters},${point.yMeters}`).join(' '));
    polygon.setAttribute('class', `floor-room ${this.selectedRoomId === room.id ? 'selected' : ''}`);
    if (this.onRoomsMoved) polygon.style.cursor = 'grab';
    group.append(polygon);

    const bounds = this.calculateRoomBounds(points);
    const centerX = (bounds.minX + bounds.maxX) / 2;
    const centerY = (bounds.minY + bounds.maxY) / 2;

    const nameText = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    nameText.setAttribute('x', String(centerX));
    nameText.setAttribute('y', String(centerY - 0.15));
    nameText.setAttribute('class', 'floor-room-label');
    nameText.setAttribute('text-anchor', 'middle');
    nameText.textContent = room.name;
    group.append(nameText);

    const areaText = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    areaText.setAttribute('x', String(centerX));
    areaText.setAttribute('y', String(centerY + 0.15));
    areaText.setAttribute('class', 'floor-room-area');
    areaText.setAttribute('text-anchor', 'middle');
    areaText.textContent = formatArea(polygonArea(points), this.units);
    group.append(areaText);

    for (const door of room.doors) {
      const segment = doorSegment(room, door);
      if (!segment) continue;
      const [start, end] = segment;
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      line.setAttribute('class', 'floor-door');
      line.setAttribute('x1', String(start.xMeters));
      line.setAttribute('y1', String(start.yMeters));
      line.setAttribute('x2', String(end.xMeters));
      line.setAttribute('y2', String(end.yMeters));
      if (this.floor.rooms.some((other) => other.id !== room.id && other.doors.some((peer) =>
        peer.id === door.id && doorsAlign(room, door, other, peer)))) {
        line.dataset.sharedDoor = door.id;
        line.dataset.doorRoom = room.id;
      }
      group.append(line);
    }

    return group;
  }

  private calculateRoomBounds(points: Point[]): { minX: number; maxX: number; minY: number; maxY: number } {
    return points.reduce((bounds, point) => ({
      minX: Math.min(bounds.minX, point.xMeters),
      maxX: Math.max(bounds.maxX, point.xMeters),
      minY: Math.min(bounds.minY, point.yMeters),
      maxY: Math.max(bounds.maxY, point.yMeters),
    }), { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity });
  }

  getFloor(): Floor {
    return this.floor;
  }

  setFloor(floor: Floor): void {
    this.floor = structuredClone(floor);
    this.svg.replaceChildren();
    this.render();
  }

  dispose(): void {
    this.svg.removeEventListener('pointerdown', (event) => this.handlePointerDown(event));
    this.svg.removeEventListener('pointermove', (event) => this.handlePointerMove(event));
    this.svg.removeEventListener('pointerup', (event) => this.handlePointerUp(event));
    this.svg.removeEventListener('wheel', (event) => this.handleWheel(event));
    document.removeEventListener('keydown', (event) => this.handleKeyDown(event));
  }
}
