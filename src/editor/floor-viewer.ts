import { type Floor, type Point, type Room } from '../domain/models';
import { formatArea, roomArea } from '../geometry';

export interface FloorViewerOptions {
  floor: Floor;
  units: 'metric' | 'imperial';
  onRoomClick?(room: Room): void;
  onRoomDoubleClick?(room: Room): void;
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
  private showGrid = true;

  constructor(options: FloorViewerOptions) {
    this.floor = structuredClone(options.floor);
    this.units = options.units;
    this.onRoomClick = options.onRoomClick;
    this.onRoomDoubleClick = options.onRoomDoubleClick;

    this.element = document.createElement('div');
    this.element.className = 'floor-viewer';

    this.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.svg.setAttribute('viewBox', `${this.viewBox.x} ${this.viewBox.y} ${this.viewBox.width} ${this.viewBox.height}`);
    this.svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    this.svg.setAttribute('role', 'application');
    this.svg.setAttribute('aria-label', `Floor plan for ${this.floor.name}`);
    this.element.append(this.svg);

    this.addEventListeners();
    this.render();
    this.fitViewToContent();
  }

  private addEventListeners(): void {
    this.svg.addEventListener('pointerdown', (event) => this.handlePointerDown(event));
    this.svg.addEventListener('pointermove', (event) => this.handlePointerMove(event));
    this.svg.addEventListener('pointerup', (event) => this.handlePointerUp(event));
    this.svg.addEventListener('pointercancel', (event) => this.handlePointerUp(event));
    this.svg.addEventListener('wheel', (event) => this.handleWheel(event), { passive: false });
    document.addEventListener('keydown', (event) => this.handleKeyDown(event));
  }

  private handlePointerDown(event: PointerEvent): void {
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

    if (this.pointers.size === 2) {
      const pointers = Array.from(this.pointers.values());
      const p1 = pointers[0];
      const p2 = pointers[1];
      this.pinchDistance = Math.hypot(p2.screenX - p1.screenX, p2.screenY - p1.screenY);
      this.pinchStartViewBox = { ...this.viewBox };
    }

    event.preventDefault();
  }

  private handlePointerMove(event: PointerEvent): void {
    const snapshot = this.pointers.get(event.pointerId);
    if (!snapshot) return;

    snapshot.screenX = event.clientX;
    snapshot.screenY = event.clientY;
    snapshot.world = this.screenToWorld({ screenX: event.clientX, screenY: event.clientY });

    if (this.pointers.size === 1 && this.panOrigin && this.originalViewBox) {
      const delta = {
        x: this.panOrigin.xMeters - snapshot.world.xMeters,
        y: this.panOrigin.yMeters - snapshot.world.yMeters,
      };
      this.viewBox = {
        x: this.originalViewBox.x + delta.x,
        y: this.originalViewBox.y + delta.y,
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

  private handlePointerUp(event: PointerEvent): void {
    this.pointers.delete(event.pointerId);

    if (this.pointers.size === 0) {
      this.panOrigin = null;
      this.originalViewBox = null;
    }

    if (this.pointers.size === 1) {
      this.pinchDistance = 0;
      this.pinchStartViewBox = null;
    }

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
    const scale = event.deltaY > 0 ? 1.2 : 0.8;
    const pos = this.screenToWorld({ screenX: event.clientX, screenY: event.clientY });
    this.viewBox = {
      x: pos.xMeters - (pos.xMeters - this.viewBox.x) / scale,
      y: pos.yMeters - (pos.yMeters - this.viewBox.y) / scale,
      width: this.viewBox.width * scale,
      height: this.viewBox.height * scale,
    };
    this.updateSvgViewBox();
    event.preventDefault();
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      this.selectedRoomId = null;
      this.render();
    }
  }

  private screenToWorld(screen: { screenX: number; screenY: number }): Point {
    const rect = this.svg.getBoundingClientRect();
    const x = (screen.screenX - rect.left) / rect.width;
    const y = (screen.screenY - rect.top) / rect.height;
    return {
      xMeters: this.viewBox.x + x * this.viewBox.width,
      yMeters: this.viewBox.y + y * this.viewBox.height,
    };
  }

  private fitViewToContent(): void {
    if (this.floor.rooms.length === 0) return;

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    for (const room of this.floor.rooms) {
      for (const point of room.points) {
        minX = Math.min(minX, point.xMeters);
        maxX = Math.max(maxX, point.xMeters);
        minY = Math.min(minY, point.yMeters);
        maxY = Math.max(maxY, point.yMeters);
      }
    }

    if (minX === Infinity) return;

    const padding = 1;
    const width = maxX - minX + 2 * padding;
    const height = maxY - minY + 2 * padding;
    const aspectRatio = this.svg.clientWidth / this.svg.clientHeight || 1;

    this.viewBox = {
      x: minX - padding,
      y: minY - padding,
      width: Math.max(width, height * aspectRatio),
      height: Math.max(height, width / aspectRatio),
    };
    this.updateSvgViewBox();
  }

  private updateSvgViewBox(): void {
    this.svg.setAttribute('viewBox', `${this.viewBox.x} ${this.viewBox.y} ${this.viewBox.width} ${this.viewBox.height}`);
  }

  private render(): void {
    this.svg.replaceChildren();
    
    const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
    const style = document.createElementNS('http://www.w3.org/2000/svg', 'style');
    style.textContent = `
      .floor-viewer svg { background: #fafafa; }
      .floor-room { fill: #ffffff; stroke: #333; stroke-width: 0.05; cursor: pointer; }
      .floor-room:hover { fill: #f0f0f0; }
      .floor-room.selected { stroke: #0066cc; stroke-width: 0.1; fill: #e6f2ff; }
      .floor-room-label { font-size: 0.3; font-weight: bold; pointer-events: none; }
      .floor-room-area { font-size: 0.2; fill: #666; pointer-events: none; }
      .floor-grid { stroke: #e0e0e0; stroke-width: 0.02; }
      .floor-grid-label { font-size: 0.15; fill: #999; }
    `;
    defs.append(style);
    this.svg.append(defs);

    if (this.showGrid) {
      this.svg.append(this.buildGrid());
    }

    for (const room of this.floor.rooms) {
      const group = this.buildRoom(room);
      this.svg.append(group);
    }
  }

  private buildGrid(): SVGElement {
    const grid = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    grid.setAttribute('class', 'floor-grid');

    const step = 1;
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

  private buildRoom(room: Room): SVGElement {
    const group = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    group.setAttribute('data-room-id', room.id);
    group.addEventListener('click', (event) => {
      event.stopPropagation();
      this.selectedRoomId = room.id;
      this.onRoomClick?.(room);
      this.render();
    });

    const polygon = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
    const points = room.points.map((p) => `${p.xMeters},${p.yMeters}`).join(' ');
    polygon.setAttribute('points', points);
    polygon.setAttribute('class', `floor-room ${this.selectedRoomId === room.id ? 'selected' : ''}`);
    group.append(polygon);

    const bounds = this.calculateRoomBounds(room);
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
    areaText.textContent = formatArea(roomArea(room), this.units);
    group.append(areaText);

    return group;
  }

  private calculateRoomBounds(room: Room): { minX: number; maxX: number; minY: number; maxY: number } {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    for (const point of room.points) {
      minX = Math.min(minX, point.xMeters);
      maxX = Math.max(maxX, point.xMeters);
      minY = Math.min(minY, point.yMeters);
      maxY = Math.max(maxY, point.yMeters);
    }

    return { minX, maxX, minY, maxY };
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
