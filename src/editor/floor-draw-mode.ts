import { createId, type Floor, type Point, type Room } from '../domain/models';
import { formatArea, roomArea } from '../geometry';

export interface FloorDrawModeOptions {
  floor: Floor;
  units: 'metric' | 'imperial';
  onRoomAdded?(room: Room): void;
  onDrawingComplete?(): void;
  onRequestComplete?(): void;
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

/**
 * Floor draw mode allows users to draw multiple rooms on a floor plan,
 * then set their sizes using wall thickness. Rooms are drawn as rectangles.
 */
export class FloorDrawMode {
  readonly element: HTMLElement;
  private floor: Floor;
  private readonly units: 'metric' | 'imperial';
  private readonly onRoomAdded: FloorDrawModeOptions['onRoomAdded'];
  private readonly onDrawingComplete: FloorDrawModeOptions['onDrawingComplete'];
  private readonly onRequestComplete: FloorDrawModeOptions['onRequestComplete'];
  private readonly svg: SVGSVGElement;
  private viewBox: ViewBox = { x: -1, y: -1, width: 14, height: 11 };
  private panOrigin: Point | null = null;
  private originalViewBox: ViewBox | null = null;
  private pinchDistance = 0;
  private pinchStartViewBox: ViewBox | null = null;
  private readonly pointers = new Map<number, PointerSnapshot>();
  private isDrawing = false;
  private drawStart: Point | null = null;
  private drawCurrent: Point | null = null;
  private showGrid = true;
  private draftRooms: { id: string; points: Point[] }[] = [];

  constructor(options: FloorDrawModeOptions) {
    this.floor = structuredClone(options.floor);
    this.units = options.units;
    this.onRoomAdded = options.onRoomAdded;
    this.onDrawingComplete = options.onDrawingComplete;
    this.onRequestComplete = options.onRequestComplete;

    this.element = document.createElement('div');
    this.element.className = 'floor-draw-mode';

    this.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.svg.setAttribute('viewBox', `${this.viewBox.x} ${this.viewBox.y} ${this.viewBox.width} ${this.viewBox.height}`);
    this.svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    this.svg.setAttribute('role', 'application');
    this.svg.setAttribute('aria-label', `Floor plan draw mode for ${this.floor.name}`);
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
    document.addEventListener('keydown', this.handleKeyDown);
  }

  private handlePointerDown(event: PointerEvent): void {
    const target = event.target as Element;
    if (target.closest('[data-draft-room]')) {
      return;
    }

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

    if (this.pointers.size === 1) {
      this.isDrawing = true;
      this.drawStart = snapshot.world;
      this.drawCurrent = snapshot.world;
    }

    if (this.pointers.size === 2) {
      const pointers = Array.from(this.pointers.values());
      const p1 = pointers[0];
      const p2 = pointers[1];
      this.pinchDistance = Math.hypot(p2.screenX - p1.screenX, p2.screenY - p1.screenY);
      this.pinchStartViewBox = { ...this.viewBox };
      this.isDrawing = false;
    }

    event.preventDefault();
  }

  private handlePointerMove(event: PointerEvent): void {
    const snapshot = this.pointers.get(event.pointerId);
    if (!snapshot) return;

    snapshot.screenX = event.clientX;
    snapshot.screenY = event.clientY;
    snapshot.world = this.screenToWorld({ screenX: event.clientX, screenY: event.clientY });

    if (this.pointers.size === 1 && this.isDrawing && this.drawStart) {
      this.drawCurrent = snapshot.world;
      this.render();
    } else if (this.pointers.size === 1 && this.panOrigin && this.originalViewBox) {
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

    if (this.isDrawing && this.drawStart && this.drawCurrent && this.pointers.size === 0) {
      this.completeDrawing();
      this.isDrawing = false;
      this.drawStart = null;
      this.drawCurrent = null;
      this.render();
    }

    if (this.pointers.size === 0) {
      this.panOrigin = null;
      this.originalViewBox = null;
      this.isDrawing = false;
    }

    if (this.pointers.size === 1) {
      this.pinchDistance = 0;
      this.pinchStartViewBox = null;
    }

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

  private handleKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      this.isDrawing = false;
      this.drawStart = null;
      this.drawCurrent = null;
      this.render();
    } else if (event.key === 'Enter' && !(event.target instanceof HTMLElement && event.target.closest('button, input, select, textarea, dialog'))) {
      if (this.onRequestComplete) this.onRequestComplete();
      else this.finalizeDraftRooms();
    }
  };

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
    if (this.floor.rooms.length === 0) {
      this.viewBox = { x: 0, y: 0, width: 10, height: 8 };
      this.updateSvgViewBox();
      return;
    }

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
      .floor-draw-mode svg { background: #fafafa; }
      .floor-room { fill: #ffffff; stroke: #333; stroke-width: 0.05; }
      .floor-room-label { font-size: 0.3px; font-weight: bold; pointer-events: none; }
      .floor-room-area { font-size: 0.2px; fill: #666; pointer-events: none; }
      .draft-room { fill: #e6f2ff; stroke: #0066cc; stroke-width: 0.08; cursor: pointer; }
      .draft-room:hover { fill: #ccebff; }
      .draft-room-outline { fill: none; stroke: #0066cc; stroke-width: 0.05; stroke-dasharray: 0.2,0.1; }
      .floor-grid { stroke: #e0e0e0; stroke-width: 0.02; }
      .floor-grid-label { font-size: 0.15px; fill: #999; }
    `;
    defs.append(style);
    this.svg.append(defs);

    if (this.showGrid) {
      this.svg.append(this.buildGrid());
    }

    for (const room of this.floor.rooms) {
      if (room.points.length < 3) continue;
      const group = this.buildRoom(room);
      this.svg.append(group);
    }

    for (const draft of this.draftRooms) {
      const group = this.buildDraftRoom(draft);
      this.svg.append(group);
    }

    if (this.isDrawing && this.drawStart && this.drawCurrent) {
      const preview = this.buildDrawPreview();
      this.svg.append(preview);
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

    const polygon = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
    const points = room.points.map((p) => `${p.xMeters},${p.yMeters}`).join(' ');
    polygon.setAttribute('points', points);
    polygon.setAttribute('class', 'floor-room');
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

  private buildDraftRoom(draft: { id: string; points: Point[] }): SVGElement {
    const group = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    group.setAttribute('data-draft-room', draft.id);
    group.addEventListener('click', (event) => {
      event.stopPropagation();
      this.removeDraftRoom(draft.id);
      this.render();
    });

    const polygon = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
    const points = draft.points.map((p) => `${p.xMeters},${p.yMeters}`).join(' ');
    polygon.setAttribute('points', points);
    polygon.setAttribute('class', 'draft-room');
    group.append(polygon);

    const bounds = this.calculatePointsBounds(draft.points);
    const centerX = (bounds.minX + bounds.maxX) / 2;
    const centerY = (bounds.minY + bounds.maxY) / 2;

    const deleteText = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    deleteText.setAttribute('x', String(centerX));
    deleteText.setAttribute('y', String(centerY));
    deleteText.setAttribute('class', 'floor-room-label');
    deleteText.setAttribute('text-anchor', 'middle');
    deleteText.setAttribute('font-size', '0.4');
    deleteText.setAttribute('fill', '#0066cc');
    deleteText.textContent = '✕';
    group.append(deleteText);

    return group;
  }

  private buildDrawPreview(): SVGElement {
    if (!this.drawStart || !this.drawCurrent) return document.createElementNS('http://www.w3.org/2000/svg', 'g');

    const group = document.createElementNS('http://www.w3.org/2000/svg', 'g');

    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    const minX = Math.min(this.drawStart.xMeters, this.drawCurrent.xMeters);
    const maxX = Math.max(this.drawStart.xMeters, this.drawCurrent.xMeters);
    const minY = Math.min(this.drawStart.yMeters, this.drawCurrent.yMeters);
    const maxY = Math.max(this.drawStart.yMeters, this.drawCurrent.yMeters);

    rect.setAttribute('x', String(minX));
    rect.setAttribute('y', String(minY));
    rect.setAttribute('width', String(maxX - minX));
    rect.setAttribute('height', String(maxY - minY));
    rect.setAttribute('class', 'draft-room-outline');
    group.append(rect);

    const dimensionsText = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    const width = maxX - minX;
    const height = maxY - minY;
    dimensionsText.setAttribute('x', String((minX + maxX) / 2));
    dimensionsText.setAttribute('y', String((minY + maxY) / 2));
    dimensionsText.setAttribute('class', 'floor-room-label');
    dimensionsText.setAttribute('text-anchor', 'middle');
    dimensionsText.setAttribute('fill', '#0066cc');
    dimensionsText.textContent = `${width.toFixed(2)}m × ${height.toFixed(2)}m`;
    group.append(dimensionsText);

    return group;
  }

  private completeDrawing(): void {
    if (!this.drawStart || !this.drawCurrent) return;

    const minX = Math.min(this.drawStart.xMeters, this.drawCurrent.xMeters);
    const maxX = Math.max(this.drawStart.xMeters, this.drawCurrent.xMeters);
    const minY = Math.min(this.drawStart.yMeters, this.drawCurrent.yMeters);
    const maxY = Math.max(this.drawStart.yMeters, this.drawCurrent.yMeters);

    if (maxX - minX < 0.01 || maxY - minY < 0.01) return;

    const points: Point[] = [
      { xMeters: minX, yMeters: minY },
      { xMeters: maxX, yMeters: minY },
      { xMeters: maxX, yMeters: maxY },
      { xMeters: minX, yMeters: maxY },
    ];

    this.draftRooms.push({
      id: createId(),
      points,
    });
  }

  private removeDraftRoom(id: string): void {
    this.draftRooms = this.draftRooms.filter((r) => r.id !== id);
  }

  private finalizeDraftRooms(): void {
    for (const draft of this.draftRooms) {
      const room: Room = {
        id: createId(),
        name: `Room ${this.floor.rooms.length + 1}`,
        points: draft.points,
        walls: [],
        doors: [],
        windows: [],
        openings: [],
        objects: [],
        measurements: [],
        photos: [],
        notes: [],
      };
      this.floor.rooms.push(room);
      this.onRoomAdded?.(room);
    }
    this.draftRooms = [];
    this.onDrawingComplete?.();
  }

  private calculateRoomBounds(room: Room): { minX: number; maxX: number; minY: number; maxY: number } {
    return this.calculatePointsBounds(room.points);
  }

  private calculatePointsBounds(points: Point[]): { minX: number; maxX: number; minY: number; maxY: number } {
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

    return { minX, maxX, minY, maxY };
  }

  getFloor(): Floor {
    return this.floor;
  }

  setFloor(floor: Floor): void {
    this.floor = structuredClone(floor);
    this.draftRooms = [];
    this.svg.replaceChildren();
    this.render();
  }

  getDraftRooms(): { id: string; points: Point[] }[] {
    return this.draftRooms;
  }

  finalize(): void {
    this.finalizeDraftRooms();
  }

  dispose(): void {
    this.svg.removeEventListener('pointerdown', (event) => this.handlePointerDown(event));
    this.svg.removeEventListener('pointermove', (event) => this.handlePointerMove(event));
    this.svg.removeEventListener('pointerup', (event) => this.handlePointerUp(event));
    this.svg.removeEventListener('wheel', (event) => this.handleWheel(event));
    document.removeEventListener('keydown', this.handleKeyDown);
  }
}
