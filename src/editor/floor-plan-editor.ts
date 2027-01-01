import { createId, DEFAULT_DOOR_HEIGHT_METERS, DEFAULT_DOOR_WIDTH_METERS, DEFAULT_WINDOW_HEIGHT_METERS, DEFAULT_WINDOW_SILL_HEIGHT_METERS, type Door, type EditingLayer, type Measurement, type Point, type Room, type RoomObject, type Wall, type Window } from '../domain/models';
import { cornerAngleDegrees, distanceBetween, formatArea, formatLength, nearestPointOnSegment, perpendicularPoint, pointOnWall, polygonIssues, roomArea, roomHeight, setCornerAngle, snapPoint, wallElevation, type WallElevation } from '../geometry';

export type EditorTool = 'select' | 'wall' | 'room' | 'door' | 'window' | 'object' | 'measure';
export type EditorSelection = { type: 'wall' | 'room' | 'object' | 'door' | 'window'; id: string } | null;
export type ClearanceSide = 'left' | 'right' | 'floor' | 'ceiling';

export interface FloorPlanEditorOptions {
  room: Room;
  units: 'metric' | 'imperial';
  layer?: EditingLayer;
  onChange(room: Room, completed: boolean): void;
  onSelection(selection: EditorSelection): void;
  onMeasure?(wall: Wall): void;
  onMeasureObject?(id: string): void;
  onMeasureClearance?(id: string, side: ClearanceSide): void;
  onOpening?(kind: OpeningKind, id: string): void;
}

export type OpeningKind = 'door' | 'window';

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

export class FloorPlanEditor {
  readonly element: HTMLElement;
  private room: Room;
  private readonly units: 'metric' | 'imperial';
  private readonly layer: EditingLayer | undefined;
  private readonly onChange: FloorPlanEditorOptions['onChange'];
  private readonly onSelection: FloorPlanEditorOptions['onSelection'];
  private readonly onMeasure: FloorPlanEditorOptions['onMeasure'];
  private readonly onMeasureObject: FloorPlanEditorOptions['onMeasureObject'];
  private readonly onMeasureClearance: FloorPlanEditorOptions['onMeasureClearance'];
  private readonly onOpening: FloorPlanEditorOptions['onOpening'];
  private readonly svg: SVGSVGElement;
  private readonly controls: HTMLElement;
  private readonly viewControls: HTMLElement;
  private readonly summary: HTMLElement;
  private tool: EditorTool = 'select';
  private selection: EditorSelection = null;
  private readonly measuredClearanceAxes = new Set<'horizontal' | 'vertical'>();
  private drawingPoints: Point[] = [];
  private draftEnd: Point | null = null;
  private draftRectangle: Point[] = [];
  private wallStart: Point | null = null;
  private objectStart: Point | null = null;
  private view = 'floor';
  private resizingObject = false;
  private readonly pointers = new Map<number, PointerSnapshot>();
  private dragOrigin: Point | null = null;
  private dragEndpoint: 'start' | 'end' | null = null;
  private originalRoom: Room | null = null;
  private panOrigin: Point | null = null;
  private originalViewBox: ViewBox | null = null;
  private pinchDistance = 0;
  private pinchStartViewBox: ViewBox | null = null;
  private doubleClickSelection: EditorSelection = null;
  private lastPointerUpAt = 0;
  private lastPointerSelection: EditorSelection = null;
  private lastHandledDoubleClickAt = 0;
  private viewBox: ViewBox = { x: -1, y: -1, width: 14, height: 11 };
  private readonly undoStack: Room[] = [];
  private redoStack: Room[] = [];
  private copiedWall: Wall | null = null;
  private showGrid = true;
  private snap = true;
  private rightAngles = true;

  constructor(options: FloorPlanEditorOptions) {
    this.room = structuredClone(options.room);
    this.ensureBoundaryWalls();
    this.units = options.units;
    this.layer = options.layer;
    this.onChange = options.onChange;
    this.onSelection = options.onSelection;
    this.onMeasure = options.onMeasure;
    this.onMeasureObject = options.onMeasureObject;
    this.onMeasureClearance = options.onMeasureClearance;
    this.onOpening = options.onOpening;
    this.syncSplitOpenings();
    this.syncMeasuredWallLocks();
    this.element = document.createElement('div');
    this.element.className = 'floor-editor';

    this.controls = document.createElement('div');
    this.controls.className = 'editor-tool-row';
    this.controls.setAttribute('aria-label', 'Floor plan tools');
    this.viewControls = document.createElement('div');
    this.viewControls.className = 'editor-view-row';
    this.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.svg.classList.add('editor-svg');
    this.svg.setAttribute('role', 'application');
    this.svg.setAttribute('tabindex', '0');
    this.svg.setAttribute('aria-label', `Editable floor plan for ${this.room.name}`);
    this.svg.setAttribute('aria-describedby', 'editor-keyboard-help');
    this.svg.setAttribute('aria-keyshortcuts', 'ArrowUp ArrowDown Enter Delete Backspace Escape Ctrl+Z Ctrl+Shift+Z Ctrl+Y');
    this.summary = document.createElement('div');
    this.summary.className = 'editor-summary';
    this.summary.setAttribute('aria-live', 'polite');
    this.summary.id = 'editor-summary';
    const keyboardHelp = document.createElement('p');
    keyboardHelp.className = 'visually-hidden';
    keyboardHelp.id = 'editor-keyboard-help';
    keyboardHelp.textContent = 'Focus the plan, use Up and Down to select geometry, Enter to edit or measure, Delete to remove, and Control or Command with Z for undo or Shift Z for redo. Tool shortcuts: V select, W wall, R room, D door, N window, O object, M measure. Escape returns to Select.';

    this.element.append(this.viewControls, this.buildUtilityRow(), keyboardHelp, this.svg, this.summary, this.controls);
    this.bindPointerEvents();
    this.bindKeyboardEvents();
    this.render();
    this.fitDrawing();
  }

  setRoom(room: Room): void {
    this.room = structuredClone(room);
    this.ensureBoundaryWalls();
    this.syncSplitOpenings();
    this.syncMeasuredWallLocks();
    this.selection = null;
    this.measuredClearanceAxes.clear();
    this.render();
  }

  getRoom(): Room {
    return structuredClone(this.room);
  }

  setTool(tool: EditorTool): void {
    if (!this.allowedTools().includes(tool)) return;
    this.tool = tool;
    this.draftEnd = null;
    this.draftRectangle = [];
    this.wallStart = null;
    this.objectStart = null;
    this.drawingPoints = [];
    this.render();
  }

  undo(): void {
    const previous = this.undoStack.pop();
    if (!previous) return;
    this.redoStack.push(structuredClone(this.room));
    this.room = previous;
    this.selection = null;
    this.measuredClearanceAxes.clear();
    this.onSelection(null);
    this.onChange(structuredClone(this.room), true);
    this.render();
  }

  redo(): void {
    const next = this.redoStack.pop();
    if (!next) return;
    this.undoStack.push(structuredClone(this.room));
    this.room = next;
    this.onChange(structuredClone(this.room), true);
    this.render();
  }

  splitSelection(): void {
    const wall = this.selectedWall();
    if (!wall || wall.locked) return;
    this.beginAction();
    const midpoint = { xMeters: (wall.start.xMeters + wall.end.xMeters) / 2, yMeters: (wall.start.yMeters + wall.end.yMeters) / 2 };
    const second = structuredClone(wall);
    second.id = createId();
    second.start = structuredClone(midpoint);
    delete second.lengthMeters;
    wall.end = structuredClone(midpoint);
    delete wall.lengthMeters;
    this.room.walls.splice(this.room.walls.indexOf(wall) + 1, 0, second);
    this.commitAction();
  }

  joinSelection(): void {
    const wall = this.selectedWall();
    if (!wall || wall.locked) return;
    const neighbor = this.room.walls.find((candidate) => candidate.id !== wall.id && distanceBetween(candidate.start, wall.end) < 0.05);
    if (!neighbor) return;
    const firstVector = { xMeters: wall.end.xMeters - wall.start.xMeters, yMeters: wall.end.yMeters - wall.start.yMeters };
    const secondVector = { xMeters: neighbor.end.xMeters - neighbor.start.xMeters, yMeters: neighbor.end.yMeters - neighbor.start.yMeters };
    if (Math.abs(firstVector.xMeters * secondVector.yMeters - firstVector.yMeters * secondVector.xMeters) > 0.001) return;
    this.beginAction();
    wall.end = structuredClone(neighbor.end);
    delete wall.lengthMeters;
    this.room.walls = this.room.walls.filter((candidate) => candidate.id !== neighbor.id);
    this.room.doors.forEach((door) => { if (door.wallId === neighbor.id) door.wallId = wall.id; });
    this.room.windows.forEach((window) => { if (window.wallId === neighbor.id) window.wallId = wall.id; });
    this.commitAction();
  }

  duplicateSelection(): void {
    const source = this.selectedWall();
    if (!source) return;
    this.beginAction();
    const wall = structuredClone(source);
    wall.id = createId();
    wall.start.yMeters += 0.25;
    wall.end.yMeters += 0.25;
    delete wall.lengthMeters;
    this.room.walls.push(wall);
    this.selection = { type: 'wall', id: wall.id };
    this.commitAction();
  }

  copySelection(): void {
    const wall = this.selectedWall();
    this.copiedWall = wall ? structuredClone(wall) : null;
  }

  pasteSelection(): void {
    if (!this.copiedWall) return;
    this.beginAction();
    const wall = structuredClone(this.copiedWall);
    wall.id = createId();
    wall.start.yMeters += 0.5;
    wall.end.yMeters += 0.5;
    delete wall.lengthMeters;
    wall.locked = false;
    this.room.walls.push(wall);
    this.selection = { type: 'wall', id: wall.id };
    this.commitAction();
  }

  toggleLockSelection(): void {
    const wall = this.selectedWall();
    if (!wall) return;
    this.beginAction();
    wall.locked = !wall.locked;
    this.commitAction();
  }

  canPaste(): boolean {
    return this.copiedWall !== null;
  }

  rotateSelection(): void {
    if (this.selection?.type === 'object') {
      const object = this.room.objects.find((candidate) => candidate.id === this.selection?.id);
      if (!object || object.wallMount || object.xMeters === undefined || object.yMeters === undefined || !this.canEditSelection(this.selection)) return;
      const angle = object.rotationRadians ?? 0;
      const nextAngle = angle + Math.PI / 2;
      const halfWidth = object.widthMeters / 2;
      const halfDepth = object.depthMeters / 2;
      this.beginAction();
      object.xMeters += (Math.cos(angle) - Math.cos(nextAngle)) * halfWidth - (Math.sin(angle) - Math.sin(nextAngle)) * halfDepth;
      object.yMeters += (Math.sin(angle) - Math.sin(nextAngle)) * halfWidth + (Math.cos(angle) - Math.cos(nextAngle)) * halfDepth;
      object.rotationRadians = nextAngle;
      this.commitAction();
      return;
    }
    const wall = this.selectedWall();
    if (!wall) return;
    this.beginAction();
    const center = { xMeters: (wall.start.xMeters + wall.end.xMeters) / 2, yMeters: (wall.start.yMeters + wall.end.yMeters) / 2 };
    wall.start = rotatePoint(wall.start, center);
    wall.end = rotatePoint(wall.end, center);
    delete wall.lengthMeters;
    this.commitAction();
  }

  deleteSelection(): void {
    if (!this.selection || !this.canEditSelection(this.selection)) return;
    this.beginAction();
    if (this.selection.type === 'object') {
      this.room.objects = this.room.objects.filter((object) => object.id !== this.selection?.id);
    } else if (this.selection.type === 'wall') {
      this.room.walls = this.room.walls.filter((wall) => wall.id !== this.selection?.id);
      this.room.doors = this.room.doors.filter((door) => door.wallId !== this.selection?.id && door.rightWallId !== this.selection?.id);
      this.room.windows = this.room.windows.filter((window) => window.wallId !== this.selection?.id && window.rightWallId !== this.selection?.id);
    } else if (this.selection.type === 'door' || this.selection.type === 'window') {
      this.removeOpening(this.selection.type, this.selection.id);
    } else {
      this.room.points = [];
      this.room.walls = [];
      this.room.doors = [];
      this.room.windows = [];
    }
    this.selection = null;
    this.onSelection(null);
    this.commitAction();
  }

  getSelectedWall(): Wall | null {
    return this.selectedWall() ? structuredClone(this.selectedWall() as Wall) : null;
  }

  setWallLength(lengthMeters: number, measurement?: Measurement): boolean {
    const wall = this.selectedWall();
    if (!wall || wall.locked || !Number.isFinite(lengthMeters) || lengthMeters <= 0) return false;
    const previousPoints = structuredClone(this.room.points);
    const boundaryEdgeIndex = this.findBoundaryEdgeIndex(previousPoints, wall.start, wall.end);
    const movedVertexIndex = previousPoints.findIndex((point) => distanceBetween(point, wall.end) < 1e-6);
    const wallsWereClosed = this.room.walls.every((candidate, index) => distanceBetween(candidate.end, this.room.walls[(index + 1) % this.room.walls.length].start) < 0.05);
    this.beginAction();
    this.resizeWall(wall, lengthMeters);
    if (!wallsWereClosed && boundaryEdgeIndex !== null && movedVertexIndex >= 0) {
      this.preserveOppositeBoundary(previousPoints, boundaryEdgeIndex, movedVertexIndex);
    }
    this.commitAction(measurement);
    return true;
  }

  canRectangularizeRoom(): boolean {
    if (this.room.points.length !== 4 || this.room.walls.length < 4 || !this.canEditSelection({ type: 'room', id: this.room.id })) return false;
    const nextPoints = this.rectangularizedPoints();
    if (!nextPoints) return false;
    return this.room.walls.every((wall) => {
      if (!wall.locked) return true;
      const edgeIndex = this.findBoundaryEdgeIndex(this.room.points, wall.start, wall.end);
      if (edgeIndex === null) return true;
      const nextStart = this.projectPointBetweenEdges(wall.start, this.room.points, nextPoints, edgeIndex);
      const nextEnd = this.projectPointBetweenEdges(wall.end, this.room.points, nextPoints, edgeIndex);
      return Math.abs(distanceBetween(nextStart, nextEnd) - distanceBetween(wall.start, wall.end)) <= 0.001;
    });
  }

  rectangularizeRoom(): boolean {
    if (!this.canRectangularizeRoom()) return false;
    const previousPoints = structuredClone(this.room.points);
    const nextPoints = this.rectangularizedPoints();
    if (!nextPoints) return false;
    const oldWallLengths = new Map(this.room.walls.map((wall) => [wall.id, distanceBetween(wall.start, wall.end)]));
    this.beginAction();
    this.room.points = nextPoints;
    for (const wall of this.room.walls) {
      const edgeIndex = this.findBoundaryEdgeIndex(previousPoints, wall.start, wall.end);
      if (edgeIndex === null) continue;
      wall.start = this.projectPointBetweenEdges(wall.start, previousPoints, nextPoints, edgeIndex);
      wall.end = this.projectPointBetweenEdges(wall.end, previousPoints, nextPoints, edgeIndex);
      delete wall.lengthMeters;
    }
    for (const opening of [...this.room.doors, ...this.room.windows]) {
      if (opening.rightWallId) continue;
      const wall = this.room.walls.find((candidate) => candidate.id === opening.wallId);
      const previousLength = oldWallLengths.get(opening.wallId) ?? 0;
      const nextLength = wall ? distanceBetween(wall.start, wall.end) : 0;
      if (previousLength <= 1e-9) continue;
      const ratio = nextLength / previousLength;
      opening.offsetMeters *= ratio;
      opening.widthMeters *= ratio;
    }
    this.commitAction();
    return true;
  }

  private rectangularizedPoints(): Point[] | null {
    if (this.room.points.length !== 4) return null;
    const edgeLengths = this.room.points.map((point, index) => distanceBetween(point, this.room.points[(index + 1) % 4]));
    const width = (edgeLengths[0] + edgeLengths[2]) / 2;
    const height = (edgeLengths[1] + edgeLengths[3]) / 2;
    if (width <= 1e-6 || height <= 1e-6) return null;
    const firstEdge = { xMeters: this.room.points[1].xMeters - this.room.points[0].xMeters, yMeters: this.room.points[1].yMeters - this.room.points[0].yMeters };
    const firstLength = edgeLengths[0];
    if (firstLength <= 1e-6) return null;
    const axis = { xMeters: firstEdge.xMeters / firstLength, yMeters: firstEdge.yMeters / firstLength };
    let normal = { xMeters: -axis.yMeters, yMeters: axis.xMeters };
    const towardInterior = (this.room.points[2].xMeters - this.room.points[1].xMeters) * normal.xMeters + (this.room.points[2].yMeters - this.room.points[1].yMeters) * normal.yMeters;
    if (towardInterior < 0) normal = { xMeters: -normal.xMeters, yMeters: -normal.yMeters };
    const origin = this.room.points[0];
    return [
      structuredClone(origin),
      { xMeters: origin.xMeters + axis.xMeters * width, yMeters: origin.yMeters + axis.yMeters * width },
      { xMeters: origin.xMeters + axis.xMeters * width + normal.xMeters * height, yMeters: origin.yMeters + axis.yMeters * width + normal.yMeters * height },
      { xMeters: origin.xMeters + normal.xMeters * height, yMeters: origin.yMeters + normal.yMeters * height },
    ];
  }

  applySelectedMeasurement(measurement: Measurement): boolean {
    const selection = this.selection;
    const value = measurement.valueMeters;
    if (!selection || selection.type === 'room' || selection.id !== measurement.targetId || !Number.isFinite(value) || value < 0.001 || value > 1_000_000 || !this.canEditSelection(selection)) return false;
    if (selection.type === 'wall') {
      const wall = this.selectedWall();
      if (!wall || wall.locked) return false;
      this.setWallLength(value, measurement);
      return true;
    }
    if (selection.type === 'object') return value <= 1000 && this.updateObject(selection.id, { widthMeters: value }, measurement);
    const found = this.getOpening(selection.type, selection.id);
    if (!found) return false;
    return this.updateOpening(selection.type, selection.id, distanceBetween(found.wall.start, found.wall.end), found.opening.offsetMeters, value, undefined, measurement);
  }

  getSelectedClearances(): Array<{ side: ClearanceSide; valueMeters: number }> {
    if (this.view === 'floor' || this.selection?.type !== 'object') return [];
    const object = this.room.objects.find((candidate) => candidate.id === this.selection?.id);
    const elevation = wallElevation(this.room, this.view);
    if (!object || !elevation || !this.canEditSelection(this.selection)) return [];
    const projection = this.projectObjectOnWall(object, elevation);
    if (!projection) return [];
    const bottom = object.wallMount?.elevationMeters ?? object.elevationMeters ?? 0;
    return [
      ...(!projection.clipped && !this.measuredClearanceAxes.has('horizontal') ? [{ side: 'left' as const, valueMeters: projection.offset }, { side: 'right' as const, valueMeters: elevation.length - projection.offset - projection.width }] : []),
      ...(!this.measuredClearanceAxes.has('vertical') ? [{ side: 'floor' as const, valueMeters: bottom }, { side: 'ceiling' as const, valueMeters: roomHeight(this.room) - bottom - object.heightMeters }] : []),
    ];
  }

  applyObjectClearance(side: ClearanceSide, measurement: Measurement): boolean {
    const selection = this.selection;
    const clearance = this.getSelectedClearances().find((candidate) => candidate.side === side);
    const elevation = this.view === 'floor' ? null : wallElevation(this.room, this.view);
    const object = selection?.type === 'object' ? this.room.objects.find((candidate) => candidate.id === selection.id) : undefined;
    if (!clearance || !elevation || !object || measurement.targetId !== object.id || !Number.isFinite(measurement.valueMeters) || measurement.valueMeters < 0.001) return false;
    const projection = this.projectObjectOnWall(object, elevation);
    if (!projection) return false;
    const vertical = side === 'floor' || side === 'ceiling';
    const maximum = vertical ? roomHeight(this.room) - object.heightMeters : elevation.length - projection.width;
    if (measurement.valueMeters > maximum) return false;
    const delta = (measurement.valueMeters - clearance.valueMeters) * (side === 'right' ? -1 : 1);
    const mountedElevation = object.wallMount ? wallElevation(this.room, object.wallMount.wallId) : null;
    if (!vertical && object.wallMount && !mountedElevation) return false;
    if (!vertical && !object.wallMount && (object.xMeters === undefined || object.yMeters === undefined)) return false;
    this.beginAction();
    if (vertical) {
      const bottom = side === 'floor' ? measurement.valueMeters : maximum - measurement.valueMeters;
      if (object.wallMount) object.wallMount.elevationMeters = bottom;
      else object.elevationMeters = bottom;
    } else this.moveObjectAlongElevation(object, elevation, mountedElevation, delta);
    this.measuredClearanceAxes.add(vertical ? 'vertical' : 'horizontal');
    this.commitAction({ ...measurement, clearance: { side, wallId: this.view } });
    return true;
  }

  private moveObjectAlongElevation(object: RoomObject, elevation: WallElevation, mountedElevation: WallElevation | null, delta: number): void {
    if (object.wallMount && mountedElevation && elevation.wallIds.includes(object.wallMount.wallId)) {
      const direction = mountedElevation.axis.xMeters * elevation.axis.xMeters + mountedElevation.axis.yMeters * elevation.axis.yMeters < 0 ? -1 : 1;
      object.wallMount.offsetMeters += delta * direction;
    } else {
      if (object.wallMount && mountedElevation) {
        const origin = pointOnWall(mountedElevation, object.wallMount.offsetMeters);
        object.xMeters = origin.xMeters;
        object.yMeters = origin.yMeters;
        object.rotationRadians = Math.atan2(mountedElevation.axis.yMeters, mountedElevation.axis.xMeters);
        object.elevationMeters = object.wallMount.elevationMeters;
        delete object.wallMount;
      }
      object.xMeters = object.xMeters! + elevation.axis.xMeters * delta;
      object.yMeters = object.yMeters! + elevation.axis.yMeters * delta;
    }
  }

  getCornerAngle(): number | null {
    const wall = this.selectedWall();
    return wall ? cornerAngleDegrees(this.room.walls, this.room.walls.indexOf(wall)) : null;
  }

  setCornerAngle(degrees: number): boolean {
    const wall = this.selectedWall();
    if (!wall) return false;
    const previousWalls = structuredClone(this.room.walls);
    const preview = structuredClone(this.room.walls);
    if (!setCornerAngle(preview, this.room.walls.indexOf(wall), degrees)) return false;
    this.beginAction();
    setCornerAngle(this.room.walls, this.room.walls.indexOf(wall), degrees);
    this.syncPolygonFromWalls(previousWalls);
    this.commitAction();
    return true;
  }

  getOpening(kind: OpeningKind, id: string): { opening: Door | Window; wall: Wall } | null {
    const opening = (kind === 'door' ? this.room.doors : this.room.windows).find((candidate) => candidate.id === id);
    if (!opening) return null;
    const leftWall = this.room.walls.find((candidate) => candidate.id === opening.wallId);
    if (!leftWall) return null;
    const rightWall = opening.rightWallId ? this.room.walls.find((candidate) => candidate.id === opening.rightWallId) : null;
    if (rightWall) {
      const logicalWall = structuredClone(leftWall);
      logicalWall.end = structuredClone(rightWall.end);
      delete logicalWall.lengthMeters;
      return { opening: { ...structuredClone(opening), offsetMeters: distanceBetween(leftWall.start, leftWall.end) }, wall: logicalWall };
    }
    return structuredClone({ opening, wall: leftWall });
  }

  updateOpening(kind: OpeningKind, id: string, wallLengthMeters: number, offsetMeters: number, widthMeters: number, heightMeters?: number, measurement?: Measurement, sillHeightMeters?: number): boolean {
    if (!this.canEditSelection({ type: kind, id })) return false;
    const openings = kind === 'door' ? this.room.doors : this.room.windows;
    const opening = openings.find((candidate) => candidate.id === id);
    const leftWall = opening ? this.room.walls.find((candidate) => candidate.id === opening.wallId) : undefined;
    if (!opening || !leftWall || wallLengthMeters <= 0 || widthMeters <= 0 || offsetMeters < 0) return false;
    if (offsetMeters + widthMeters > wallLengthMeters + 1e-9) return false;
    const rightWall = opening.rightWallId ? this.room.walls.find((candidate) => candidate.id === opening.rightWallId) : undefined;
    if (opening.rightWallId && (!rightWall || offsetMeters <= 0 || offsetMeters + widthMeters >= wallLengthMeters)) return false;
    const previousPoints = structuredClone(this.room.points);
    const boundaryEdgeIndex = rightWall ? this.findBoundaryEdgeIndex(previousPoints, leftWall.start, rightWall.end) : null;
    this.beginAction();
    if (rightWall) {
      this.resizeSplitOpening(leftWall, rightWall, wallLengthMeters, offsetMeters, widthMeters);
      if (boundaryEdgeIndex !== null) this.preserveOppositeBoundary(previousPoints, boundaryEdgeIndex);
    }
    else if (Math.abs(wallLengthMeters - distanceBetween(leftWall.start, leftWall.end)) > 1e-9) this.resizeWall(leftWall, wallLengthMeters);
    opening.offsetMeters = offsetMeters;
    opening.widthMeters = widthMeters;
    if (heightMeters !== undefined) opening.heightMeters = heightMeters;
    if (sillHeightMeters !== undefined && kind === 'window') (opening as Window).sillHeightMeters = sillHeightMeters;
    this.commitAction(measurement);
    return true;
  }

  getWallOpenings(): Array<{ kind: OpeningKind; opening: Door | Window }> {
    const wall = this.selectedWall();
    if (!wall) return [];
    return [
      ...this.room.doors.filter((door) => door.wallId === wall.id || door.rightWallId === wall.id).map((opening) => ({ kind: 'door' as const, opening: structuredClone(opening) })),
      ...this.room.windows.filter((window) => window.wallId === wall.id || window.rightWallId === wall.id).map((opening) => ({ kind: 'window' as const, opening: structuredClone(opening) })),
    ];
  }

  addDoorToSelectedWall(widthMeters = DEFAULT_DOOR_WIDTH_METERS): void {
    this.addOpening('door', widthMeters);
  }

  addWindowToSelectedWall(widthMeters = 1.2): void {
    this.addOpening('window', widthMeters);
  }

  private addOpening(type: 'door' | 'window', widthMeters: number): void {
    const wall = this.selectedWall();
    if (!wall) return;
    const length = distanceBetween(wall.start, wall.end);
    if (length <= widthMeters + 0.1) return;
    const offsetMeters = (length - widthMeters) / 2;
    const opening = { id: createId(), wallId: wall.id, offsetMeters, widthMeters };
    const existing = [...this.room.doors, ...this.room.windows].filter((candidate) => !candidate.rightWallId && candidate.wallId === wall.id);
    if (!this.canSplitWallForOpenings(wall, [...existing, opening])) return;
    this.beginAction();
    this.splitWallForOpenings(wall, [...existing, opening]);
    if (type === 'door') this.room.doors.push(opening as Door);
    else this.room.windows.push(opening as Window);
    this.commitAction();
    this.onOpening?.(type, opening.id);
  }

  private buildUtilityRow(): HTMLElement {
    const row = document.createElement('div');
    row.className = 'editor-utility-row';
    row.append(
      this.actionButton('-', 'Zoom out', () => this.zoomAtCenter(0.8)),
      this.actionButton('+', 'Zoom in', () => this.zoomAtCenter(1.25)),
      this.actionButton('Fit', 'Fit drawing', () => this.fitDrawing()),
      this.actionButton('Grid', 'Toggle grid', (button) => {
        this.showGrid = !this.showGrid;
        button?.classList.toggle('is-active', this.showGrid);
        button?.setAttribute('aria-pressed', String(this.showGrid));
        this.render();
      }, this.showGrid),
      this.actionButton('Snap', 'Toggle snapping', (button) => {
        this.snap = !this.snap;
        button?.classList.toggle('is-active', this.snap);
        button?.setAttribute('aria-pressed', String(this.snap));
      }, this.snap),
      this.actionButton('90°', 'Toggle right-angle corners while drawing', (button) => {
        this.rightAngles = !this.rightAngles;
        button?.classList.toggle('is-active', this.rightAngles);
        button?.setAttribute('aria-pressed', String(this.rightAngles));
      }, this.rightAngles),
    );
    row.querySelector('[aria-label="Toggle grid"]')?.setAttribute('aria-pressed', String(this.showGrid));
    row.querySelector('[aria-label="Toggle snapping"]')?.setAttribute('aria-pressed', String(this.snap));
    row.querySelector('[aria-label="Toggle right-angle corners while drawing"]')?.setAttribute('aria-pressed', String(this.rightAngles));
    return row;
  }

  private actionButton(text: string, label: string, action: (button?: HTMLButtonElement) => void, active = false): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = active ? 'editor-icon-button is-active' : 'editor-icon-button';
    button.textContent = text;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.addEventListener('click', () => action(button));
    return button;
  }

  private bindPointerEvents(): void {
    this.svg.addEventListener('pointerdown', (event) => this.pointerDown(event));
    this.svg.addEventListener('pointermove', (event) => this.pointerMove(event));
    this.svg.addEventListener('pointerup', (event) => this.pointerUp(event));
    this.svg.addEventListener('pointercancel', (event) => this.pointerUp(event, true));
    this.svg.addEventListener('pointerleave', () => {
      this.draftEnd = null;
      this.draftRectangle = [];
      this.renderGeometryOnly();
    });
    this.svg.addEventListener('dblclick', (event) => {
      event.preventDefault();
      if (performance.now() - this.lastHandledDoubleClickAt < 500) return;
      const target = (event.target as Element).closest<SVGElement>('[data-wall-id], [data-opening-id], [data-object-id], [data-room-id]');
      this.handleDoubleClick(this.doubleClickSelection ? null : target, this.doubleClickSelection);
    });
  }

  private bindKeyboardEvents(): void {
    this.svg.addEventListener('keydown', (event) => {
      if (event.target !== this.svg) return;
      this.handleKeyboardEvent(event);
    });
  }

  private handleKeyboardEvent(event: KeyboardEvent): void {
    if (this.handleHistoryShortcut(event) || this.handleToolShortcut(event)) return;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        event.preventDefault();
        this.cycleKeyboardSelection(event.key === 'ArrowDown' ? 1 : -1);
        break;
      case 'Enter':
        event.preventDefault();
        this.editKeyboardSelection();
        break;
      case 'Delete':
      case 'Backspace':
        event.preventDefault();
        this.deleteSelection();
        break;
      case 'Escape':
        event.preventDefault();
        if (this.tool !== 'select') this.setTool('select');
        else this.select(null);
        break;
    }
  }

  private handleHistoryShortcut(event: KeyboardEvent): boolean {
    if (!event.ctrlKey && !event.metaKey) return false;
    const key = event.key.toLowerCase();
    if (key !== 'z' && key !== 'y') return false;
    event.preventDefault();
    if (key === 'y' || event.shiftKey) this.redo();
    else this.undo();
    return true;
  }

  private handleToolShortcut(event: KeyboardEvent): boolean {
    if (event.altKey) return false;
    const tool = ({ v: 'select', w: 'wall', r: 'room', d: 'door', n: 'window', o: 'object', m: 'measure' } as Record<string, EditorTool>)[event.key.toLowerCase()];
    if (!tool || !this.allowedTools().includes(tool)) return false;
    event.preventDefault();
    this.setTool(tool);
    return true;
  }

  private cycleKeyboardSelection(direction: -1 | 1): void {
    const options: NonNullable<EditorSelection>[] = [
      ...this.room.walls.map((wall) => ({ type: 'wall' as const, id: wall.id })),
      ...this.room.doors.map((door) => ({ type: 'door' as const, id: door.id })),
      ...this.room.windows.map((window) => ({ type: 'window' as const, id: window.id })),
      ...this.room.objects.map((object) => ({ type: 'object' as const, id: object.id })),
      ...(this.room.points.length >= 3 ? [{ type: 'room' as const, id: this.room.id }] : []),
    ].filter((selection) => this.canEditSelection(selection));
    if (!options.length) return;
    const currentIndex = options.findIndex((selection) => selection.type === this.selection?.type && selection.id === this.selection.id);
    const nextIndex = (currentIndex + direction + options.length) % options.length;
    this.select(options[nextIndex]);
  }

  private editKeyboardSelection(): void {
    if (this.selection?.type === 'wall') {
      const wall = this.selectedWall();
      if (wall) this.onMeasure?.(structuredClone(wall));
    } else if (this.selection?.type === 'object') {
      this.onMeasureObject?.(this.selection.id);
    } else if (this.selection?.type === 'door' || this.selection?.type === 'window') {
      this.onOpening?.(this.selection.type, this.selection.id);
    } else if (this.selection?.type === 'room') {
      this.fitSelection();
    }
  }

  private handleDoubleClick(target: SVGElement | null, fallback: EditorSelection = null): void {
    if (target?.dataset.openingId && (target.dataset.openingType === 'door' || target.dataset.openingType === 'window')) {
      fallback = { type: target.dataset.openingType, id: target.dataset.openingId };
    } else if (target?.dataset.wallId) fallback = { type: 'wall', id: target.dataset.wallId };
    else if (target?.dataset.objectId) fallback = { type: 'object', id: target.dataset.objectId };
    if (fallback && !this.canEditSelection(fallback)) return;
    if (fallback?.type === 'door' || fallback?.type === 'window') {
      this.select(fallback);
      this.onOpening?.(fallback.type, fallback.id);
      return;
    }
    if (fallback?.type === 'wall') {
      const wall = this.room.walls.find((candidate) => candidate.id === fallback.id);
      if (!wall) return;
      this.select(fallback);
      this.onMeasure?.(structuredClone(wall));
      return;
    }
    if (fallback?.type === 'object') {
      this.select(fallback);
      this.onMeasureObject?.(fallback.id);
      return;
    }
    this.fitSelection();
  }

  private pointerDown(event: PointerEvent): void {
    if (event.button > 0) return;
    event.preventDefault();
    try {
      this.svg.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic and interrupted pointer events may not have an active capture.
    }
    const world = this.pointerWorld(event);
    this.pointers.set(event.pointerId, { id: event.pointerId, screenX: event.clientX, screenY: event.clientY, world });

    if (this.pointers.size === 2) {
      const [first, second] = [...this.pointers.values()];
      this.pinchDistance = Math.hypot(second.screenX - first.screenX, second.screenY - first.screenY);
      this.pinchStartViewBox = { ...this.viewBox };
      return;
    }

    const dimension = (event.target as Element).closest<SVGGElement>('[data-dimension-part]');
    if ((this.tool === 'select' || this.tool === 'measure') && dimension) {
      this.endImmediatePointer(event.pointerId);
      this.editDimension(dimension);
      return;
    }

    let target = (event.target as Element).closest<SVGElement>('[data-wall-id], [data-opening-id], [data-object-id], [data-room-id]');
    if (this.tool === 'select') target = this.nearestSelectionTarget(world, target);
    if (this.tool === 'measure' && (target?.dataset.wallId || target?.dataset.openingId || target?.dataset.objectId)) this.endImmediatePointer(event.pointerId);
    this.doubleClickSelection = target?.dataset.openingId && (target.dataset.openingType === 'door' || target.dataset.openingType === 'window')
      ? { type: target.dataset.openingType, id: target.dataset.openingId }
      : target?.dataset.wallId
        ? { type: 'wall', id: target.dataset.wallId }
        : target?.dataset.objectId
          ? { type: 'object', id: target.dataset.objectId }
          : null;
    if (event.pointerType === 'mouse' && this.tool === 'wall' && this.wallStart) return;
    if (this.handleToolPointer(world, target)) return;
    this.handleSelectionPointer(world, target);
  }

  private endImmediatePointer(pointerId: number): void {
    this.pointers.delete(pointerId);
    if (this.svg.hasPointerCapture?.(pointerId)) this.svg.releasePointerCapture(pointerId);
  }

  private editDimension(dimension: SVGGElement): void {
    const openingId = dimension.dataset.dimensionOpeningId;
    if (openingId) {
      const door = this.room.doors.find((opening) => opening.id === openingId);
      const window = this.room.windows.find((opening) => opening.id === openingId);
      const selection: EditorSelection = door ? { type: 'door', id: door.id } : window ? { type: 'window', id: window.id } : null;
      if (!selection || !this.canEditSelection(selection)) return;
      this.select(selection);
      this.onOpening?.(selection.type as 'door' | 'window', selection.id);
      return;
    }
    const wallId = dimension.dataset.dimensionWallId;
    const wall = this.room.walls.find((candidate) => candidate.id === wallId);
    if (!wall || !this.canEditSelection({ type: 'wall', id: wall.id })) return;
    this.select({ type: 'wall', id: wall.id });
    if (!wall.locked) this.onMeasure?.(structuredClone(wall));
  }

  private handleToolPointer(world: Point, target: SVGElement | null): boolean {
    if (this.tool === 'wall') this.addWallPoint(world);
    else if (this.tool === 'room') this.addRoomPoint(world);
    else if (this.tool === 'door' || this.tool === 'window') this.handleOpeningPointer(world, target);
    else if (this.tool === 'object') this.addObjectPoint(world);
    else if (this.tool === 'measure') this.handleMeasurePointer(target);
    else return false;
    return true;
  }

  private handleOpeningPointer(world: Point, target: SVGElement | null): void {
    const wall = this.room.walls.find((candidate) => candidate.id === target?.dataset.wallId);
    if (!wall) return;
    this.select({ type: 'wall', id: wall.id });
    this.addOpeningAt(this.tool, wall, world);
  }

  private handleMeasurePointer(target: SVGElement | null): void {
    if (target?.dataset.openingId && (target.dataset.openingType === 'door' || target.dataset.openingType === 'window')) {
      const selection = { type: target.dataset.openingType, id: target.dataset.openingId } as const;
      if (!this.canEditSelection(selection)) return;
      this.select(selection);
      this.onOpening?.(selection.type, selection.id);
      return;
    }
    if (target?.dataset.objectId) {
      if (!this.canEditSelection({ type: 'object', id: target.dataset.objectId })) return;
      this.select({ type: 'object', id: target.dataset.objectId });
      this.onMeasureObject?.(target.dataset.objectId);
      return;
    }
    const wall = this.room.walls.find((candidate) => candidate.id === target?.dataset.wallId);
    if (!wall) return;
    if (!this.canEditSelection({ type: 'wall', id: wall.id })) return;
    this.select({ type: 'wall', id: wall.id });
    this.onMeasure?.(structuredClone(wall));
  }

  private nearestSelectionTarget(world: Point, target: SVGElement | null): SVGElement | null {
    if (target?.dataset.endpoint || target?.dataset.resizeObject === 'true') return target;
    const matrix = this.svg.getScreenCTM?.();
    const scale = matrix ? Math.hypot(matrix.a, matrix.b) : 0;
    const tolerance = scale ? 20 / scale : this.viewBox.width * 20 / Math.max(this.svg.clientWidth, 300);
    let nearest: SVGElement | null = null;
    let nearestDistance = tolerance;
    const candidates = this.svg.querySelectorAll<SVGElement>('line.editor-wall, line.editor-opening, rect.editor-object');
    for (const candidate of candidates) {
      let selection: EditorSelection = null;
      if (candidate.dataset.openingId && (candidate.dataset.openingType === 'door' || candidate.dataset.openingType === 'window')) {
        selection = { type: candidate.dataset.openingType, id: candidate.dataset.openingId };
      } else if (candidate.dataset.wallId) selection = { type: 'wall', id: candidate.dataset.wallId };
      else if (candidate.dataset.objectId) selection = { type: 'object', id: candidate.dataset.objectId };
      if (!selection || !this.canEditSelection(selection)) continue;
      const distance = this.selectionTargetDistance(world, candidate, selection);
      if (distance <= nearestDistance) {
        nearest = candidate;
        nearestDistance = distance;
      }
    }
    return nearest ?? target;
  }

  private selectionTargetDistance(world: Point, candidate: SVGElement, selection: NonNullable<EditorSelection>): number {
    if (candidate.tagName.toLowerCase() === 'line') {
      const start = { xMeters: Number(candidate.getAttribute('x1')), yMeters: Number(candidate.getAttribute('y1')) };
      const end = { xMeters: Number(candidate.getAttribute('x2')), yMeters: Number(candidate.getAttribute('y2')) };
      return distanceBetween(world, nearestPointOnSegment(world, start, end));
    }
    const x = Number(candidate.getAttribute('x'));
    const y = Number(candidate.getAttribute('y'));
    const object = this.room.objects.find((item) => item.id === selection.id);
    const elevation = this.view === 'floor' && object?.wallMount ? wallElevation(this.room, object.wallMount.wallId) : null;
    const angle = elevation ? Math.atan2(elevation.axis.yMeters, elevation.axis.xMeters) : this.view === 'floor' ? object?.rotationRadians ?? 0 : 0;
    const dx = world.xMeters - x;
    const dy = world.yMeters - y;
    const localX = dx * Math.cos(angle) + dy * Math.sin(angle);
    const localY = -dx * Math.sin(angle) + dy * Math.cos(angle);
    const width = Number(candidate.getAttribute('width'));
    const height = Number(candidate.getAttribute('height'));
    return Math.hypot(Math.max(-localX, 0, localX - width), Math.max(-localY, 0, localY - height));
  }

  private handleSelectionPointer(world: Point, target: SVGElement | null): void {
    const selection: EditorSelection = target?.dataset.openingId && (target.dataset.openingType === 'door' || target.dataset.openingType === 'window')
      ? { type: target.dataset.openingType, id: target.dataset.openingId }
      : target?.dataset.wallId ? { type: 'wall', id: target.dataset.wallId }
        : target?.dataset.objectId ? { type: 'object', id: target.dataset.objectId }
          : target?.dataset.roomId ? { type: 'room', id: target.dataset.roomId } : null;
    if (selection && !this.canEditSelection(selection)) return;
    if (target?.dataset.openingId && (target.dataset.openingType === 'door' || target.dataset.openingType === 'window')) {
      this.select({ type: target.dataset.openingType, id: target.dataset.openingId });
      return;
    }
    if (target?.dataset.wallId) {
      this.select({ type: 'wall', id: target.dataset.wallId });
      if (this.selectedWall()?.locked) return;
      this.dragOrigin = world;
      this.dragEndpoint = target.dataset.endpoint === 'start' || target.dataset.endpoint === 'end' ? target.dataset.endpoint : null;
      this.originalRoom = structuredClone(this.room);
      return;
    }
    if (target?.dataset.objectId) {
      this.select({ type: 'object', id: target.dataset.objectId });
      this.dragOrigin = world;
      this.resizingObject = target.dataset.resizeObject === 'true';
      this.originalRoom = structuredClone(this.room);
      return;
    }
    if (target?.dataset.roomId) {
      this.select({ type: 'room', id: target.dataset.roomId });
      return;
    }
    this.selection = null;
    this.onSelection(null);
    this.panOrigin = world;
    this.originalViewBox = { ...this.viewBox };
    this.render();
  }

  private pointerMove(event: PointerEvent): void {
    if (event.pointerType === 'mouse' && (this.tool === 'wall' || this.tool === 'room')) {
      this.draftRectangle = this.draggedRoomRectangle(event);
      const count = this.drawingPoints.length;
      const from = this.drawingPoints[count - 1];
      const last = this.room.walls.at(-1);
      const chained = from && last && distanceBetween(last.end, from) < 1e-9 ? last : null;
      const previous = this.tool === 'wall' ? chained?.start : this.drawingPoints[count - 2];
      this.draftEnd = from ? this.constrainRightAngle(this.normalizedPoint(this.pointerWorld(event)), previous, from) : null;
      this.renderGeometryOnly();
      return;
    }
    const pointer = this.pointers.get(event.pointerId);
    if (!pointer) return;
    const world = this.pointerWorld(event);
    this.pointers.set(event.pointerId, { ...pointer, screenX: event.clientX, screenY: event.clientY, world });

    if (this.handlePinchMove()) return;
    if (this.handleObjectDrag(world)) return;
    if (this.handleWallDrag(world)) return;
    this.handlePanMove(world);
  }

  private draggedRoomRectangle(event: PointerEvent): Point[] {
    const pointer = this.pointers.get(event.pointerId);
    if (event.pointerType !== 'mouse' || this.tool !== 'room' || this.drawingPoints.length !== 1 || !pointer) return [];
    if (Math.hypot(event.clientX - pointer.screenX, event.clientY - pointer.screenY) < 4) return [];
    const start = this.drawingPoints[0];
    const end = this.normalizedPoint(this.pointerWorld(event));
    if (Math.abs(end.xMeters - start.xMeters) < 0.1 || Math.abs(end.yMeters - start.yMeters) < 0.1) return [];
    return [start, { xMeters: end.xMeters, yMeters: start.yMeters }, end, { xMeters: start.xMeters, yMeters: end.yMeters }];
  }

  private handlePinchMove(): boolean {
    if (this.pointers.size !== 2 || !this.pinchStartViewBox) return false;
    const [first, second] = [...this.pointers.values()];
    const distance = Math.max(1, Math.hypot(second.screenX - first.screenX, second.screenY - first.screenY));
    const factor = this.pinchDistance / distance;
    this.viewBox.width = this.pinchStartViewBox.width * factor;
    this.viewBox.height = this.pinchStartViewBox.height * factor;
    const midpoint = { xMeters: (first.world.xMeters + second.world.xMeters) / 2, yMeters: (first.world.yMeters + second.world.yMeters) / 2 };
    this.viewBox.x = midpoint.xMeters - this.viewBox.width / 2;
    this.viewBox.y = midpoint.yMeters - this.viewBox.height / 2;
    this.updateViewBox();
    return true;
  }

  private handleObjectDrag(world: Point): boolean {
    if (!this.dragOrigin || this.selection?.type !== 'object' || !this.originalRoom) return false;
    if (world.xMeters !== this.dragOrigin.xMeters || world.yMeters !== this.dragOrigin.yMeters) this.measuredClearanceAxes.clear();
    const original = this.originalRoom.objects.find((candidate) => candidate.id === this.selection?.id);
    const object = this.room.objects.find((candidate) => candidate.id === this.selection?.id);
    if (this.view !== 'floor' && original && object && (!original.wallMount || !wallElevation(this.room, this.view)?.wallIds.includes(original.wallMount.wallId))) return this.handleProjectedObjectDrag(world, original, object);
    if (original?.wallMount && object?.wallMount && this.view !== 'floor') {
      const elevation = wallElevation(this.room, this.view);
      const objectElevation = wallElevation(this.room, original.wallMount.wallId);
      if (!elevation || !objectElevation) return true;
      const direction = objectElevation.axis.xMeters * elevation.axis.xMeters + objectElevation.axis.yMeters * elevation.axis.yMeters < 0 ? -1 : 1;
      const deltaX = world.xMeters - this.dragOrigin.xMeters;
      const deltaY = world.yMeters - this.dragOrigin.yMeters;
      if (this.resizingObject) {
        const available = direction > 0 ? objectElevation.length - original.wallMount.offsetMeters : original.wallMount.offsetMeters + original.widthMeters;
        object.widthMeters = Math.max(0.01, Math.min(available, original.widthMeters + deltaX));
        if (direction < 0) object.wallMount.offsetMeters = original.wallMount.offsetMeters - (object.widthMeters - original.widthMeters);
        object.heightMeters = Math.max(0.01, Math.min(roomHeight(this.room) - object.wallMount.elevationMeters, original.heightMeters - deltaY));
      } else {
        const step = (value: number) => this.snap ? Math.round(value * 20) / 20 : value;
        object.wallMount.offsetMeters = Math.max(0, Math.min(objectElevation.length - object.widthMeters, step(original.wallMount.offsetMeters + deltaX * direction)));
        object.wallMount.elevationMeters = Math.max(0, Math.min(roomHeight(this.room) - object.heightMeters, step(original.wallMount.elevationMeters - deltaY)));
      }
      this.syncMountedObjects();
      this.renderGeometryOnly();
      return true;
    }
    if (!original || !object || original.xMeters === undefined || original.yMeters === undefined) return true;
    const moved = this.normalizedPoint({ xMeters: original.xMeters + world.xMeters - this.dragOrigin.xMeters, yMeters: original.yMeters + world.yMeters - this.dragOrigin.yMeters });
    const elevation = original.wallMount ? wallElevation(this.room, original.wallMount.wallId) : null;
    if (elevation && object.wallMount) {
      object.wallMount.offsetMeters = Math.max(0, Math.min(elevation.length - object.widthMeters, (moved.xMeters - elevation.start.xMeters) * elevation.axis.xMeters + (moved.yMeters - elevation.start.yMeters) * elevation.axis.yMeters));
      this.syncMountedObjects();
    } else {
      object.xMeters = moved.xMeters;
      object.yMeters = moved.yMeters;
    }
    this.renderGeometryOnly();
    return true;
  }

  private handleProjectedObjectDrag(world: Point, original: RoomObject, object: RoomObject): boolean {
    const elevation = wallElevation(this.room, this.view);
    if (!elevation || !this.dragOrigin) return true;
    const deltaX = world.xMeters - this.dragOrigin.xMeters;
    const deltaY = world.yMeters - this.dragOrigin.yMeters;
    if (deltaX === 0 && deltaY === 0) {
      Object.assign(object, structuredClone(original));
      if (original.elevationMeters === undefined) delete object.elevationMeters;
      if (original.rotationRadians === undefined) delete object.rotationRadians;
      this.renderGeometryOnly();
      return true;
    }
    const mountedElevation = original.wallMount ? wallElevation(this.originalRoom!, original.wallMount.wallId) : null;
    const origin = mountedElevation && original.wallMount ? pointOnWall(mountedElevation, original.wallMount.offsetMeters) : { xMeters: original.xMeters, yMeters: original.yMeters };
    if (origin.xMeters === undefined || origin.yMeters === undefined) return true;
    const angle = mountedElevation ? Math.atan2(mountedElevation.axis.yMeters, mountedElevation.axis.xMeters) : original.rotationRadians ?? 0;
    const axis = { xMeters: Math.cos(angle), yMeters: Math.sin(angle) };
    const depthAxis = { xMeters: -axis.yMeters, yMeters: axis.xMeters };
    const bottom = original.wallMount?.elevationMeters ?? original.elevationMeters ?? 0;
    const horizontalMove = this.resizingObject ? deltaX : this.snap ? Math.round(deltaX * 20) / 20 : deltaX;
    if (original.wallMount && horizontalMove === 0) {
      Object.assign(object, structuredClone(original));
      object.wallMount = structuredClone(original.wallMount);
      if (original.rotationRadians === undefined) delete object.rotationRadians;
      if (original.elevationMeters === undefined) delete object.elevationMeters;
      if (this.resizingObject) object.heightMeters = Math.max(0.01, Math.min(roomHeight(this.room) - bottom, original.heightMeters - deltaY));
      else object.wallMount.elevationMeters = Math.max(0, Math.min(roomHeight(this.room) - original.heightMeters, this.snap ? Math.round((bottom - deltaY) * 20) / 20 : bottom - deltaY));
      this.syncMountedObjects();
      this.renderGeometryOnly();
      return true;
    }
    if (original.wallMount) {
      delete object.wallMount;
      object.rotationRadians = angle;
      object.elevationMeters = bottom;
    }
    if (this.resizingObject) {
      const widthComponent = axis.xMeters * elevation.axis.xMeters + axis.yMeters * elevation.axis.yMeters;
      const depthComponent = depthAxis.xMeters * elevation.axis.xMeters + depthAxis.yMeters * elevation.axis.yMeters;
      const horizontalWidth = Math.abs(widthComponent) >= Math.abs(depthComponent);
      const component = horizontalWidth ? widthComponent : depthComponent;
      const originalSize = horizontalWidth ? original.widthMeters : original.depthMeters;
      const size = Math.max(0.01, Math.min(1000, originalSize + deltaX / Math.abs(component)));
      const sizeAxis = horizontalWidth ? axis : depthAxis;
      if (horizontalWidth) object.widthMeters = size;
      else object.depthMeters = size;
      const shift = component < 0 ? size - originalSize : 0;
      object.xMeters = origin.xMeters - sizeAxis.xMeters * shift;
      object.yMeters = origin.yMeters - sizeAxis.yMeters * shift;
      object.heightMeters = Math.max(0.01, Math.min(roomHeight(this.room) - bottom, original.heightMeters - deltaY));
    } else {
      object.xMeters = origin.xMeters + elevation.axis.xMeters * horizontalMove;
      object.yMeters = origin.yMeters + elevation.axis.yMeters * horizontalMove;
      const height = bottom - deltaY;
      object.elevationMeters = Math.max(0, Math.min(roomHeight(this.room) - original.heightMeters, this.snap ? Math.round(height * 20) / 20 : height));
    }
    this.renderGeometryOnly();
    return true;
  }

  private handleWallDrag(world: Point): boolean {
    if (!this.dragOrigin || this.selection?.type !== 'wall' || !this.originalRoom) return false;
    const source = this.originalRoom.walls.find((wall) => wall.id === this.selection?.id);
    const wall = this.selectedWall();
    if (!source || !wall) return false;
    const delta = { xMeters: world.xMeters - this.dragOrigin.xMeters, yMeters: world.yMeters - this.dragOrigin.yMeters };
    if (this.dragEndpoint) this.moveConnectedEndpoint(source, wall, this.dragEndpoint, delta);
    else this.moveWholeWall(source, wall, delta);
    delete wall.lengthMeters;
    this.syncPolygonFromWalls(this.originalRoom.walls);
    this.syncMountedObjects();
    this.renderGeometryOnly();
    return true;
  }

  private moveConnectedEndpoint(source: Wall, wall: Wall, endpoint: 'start' | 'end', delta: Point): void {
    const sourcePoint = source[endpoint];
    const movedPoint = { xMeters: sourcePoint.xMeters + delta.xMeters, yMeters: sourcePoint.yMeters + delta.yMeters };
    wall[endpoint] = movedPoint;
    for (const originalNeighbor of this.originalRoom?.walls ?? []) {
      if (originalNeighbor.id === wall.id) continue;
      const currentNeighbor = this.room.walls.find((candidate) => candidate.id === originalNeighbor.id);
      if (!currentNeighbor) continue;
      if (distanceBetween(originalNeighbor.start, sourcePoint) < 0.05) currentNeighbor.start = structuredClone(movedPoint);
      if (distanceBetween(originalNeighbor.end, sourcePoint) < 0.05) currentNeighbor.end = structuredClone(movedPoint);
    }
  }

  private moveWholeWall(source: Wall, wall: Wall, delta: Point): void {
    const connected = (this.originalRoom?.walls ?? []).some((other) => other.id !== source.id && [source.start, source.end].some((point) => distanceBetween(other.start, point) < 0.05 || distanceBetween(other.end, point) < 0.05));
    let move = delta;
    if (connected) {
      // Slide along the wall's normal so connected walls follow and the shape keeps its angles.
      const length = distanceBetween(source.start, source.end) || 1;
      const normal = { xMeters: -(source.end.yMeters - source.start.yMeters) / length, yMeters: (source.end.xMeters - source.start.xMeters) / length };
      const amount = delta.xMeters * normal.xMeters + delta.yMeters * normal.yMeters;
      move = { xMeters: normal.xMeters * amount, yMeters: normal.yMeters * amount };
    }
    this.moveConnectedEndpoint(source, wall, 'start', move);
    this.moveConnectedEndpoint(source, wall, 'end', move);
  }

  private handlePanMove(world: Point): void {
    if (!this.panOrigin || !this.originalViewBox) return;
    this.viewBox.x = this.originalViewBox.x - (world.xMeters - this.panOrigin.xMeters);
    this.viewBox.y = this.originalViewBox.y - (world.yMeters - this.panOrigin.yMeters);
    this.updateViewBox();
  }

  private finishDrawingGesture(event: PointerEvent, cancelled: boolean): void {
    if (cancelled) return;
    const rectangle = this.draggedRoomRectangle(event);
    if (rectangle.length) {
      this.drawingPoints = rectangle;
      this.finishRoom();
    }
    if (this.pointers.has(event.pointerId) && event.pointerType === 'mouse' && this.tool === 'wall') {
      this.addWallPoint(this.pointerWorld(event));
    }
  }

  private pointerUp(event: PointerEvent, cancelled = false): void {
    this.finishDrawingGesture(event, cancelled);
    this.draftRectangle = [];
    this.draftEnd = null;
    this.pointers.delete(event.pointerId);
    if (this.dragOrigin && this.originalRoom) {
      const changed = JSON.stringify(this.room) !== JSON.stringify(this.originalRoom);
      if (changed) {
        this.syncSplitOpenings();
        this.undoStack.push(this.originalRoom);
        this.redoStack = [];
        this.onChange(structuredClone(this.room), true);
      } else if (this.doubleClickSelection) {
        const now = performance.now();
        const sameSelection = this.lastPointerSelection?.type === this.doubleClickSelection.type && this.lastPointerSelection.id === this.doubleClickSelection.id;
        if (sameSelection && now - this.lastPointerUpAt < 450) {
          this.lastPointerUpAt = 0;
          this.lastPointerSelection = null;
          this.lastHandledDoubleClickAt = now;
          this.handleDoubleClick(null, this.doubleClickSelection);
        } else {
          this.lastPointerUpAt = now;
          this.lastPointerSelection = structuredClone(this.doubleClickSelection);
        }
      }
    }
    this.dragOrigin = null;
    this.resizingObject = false;
    this.dragEndpoint = null;
    this.originalRoom = null;
    this.panOrigin = null;
    this.originalViewBox = null;
    if (this.pointers.size < 2) {
      this.pinchDistance = 0;
      this.pinchStartViewBox = null;
    }
    this.render();
  }

  private addWallPoint(world: Point): void {
    const last = this.room.walls[this.room.walls.length - 1];
    const chained = this.wallStart && last && distanceBetween(last.end, this.wallStart) < 1e-9 ? last : null;
    const point = this.constrainRightAngle(this.normalizedPoint(world), chained?.start, this.wallStart);
    if (!this.wallStart) {
      this.wallStart = point;
      this.drawingPoints = [point];
      this.render();
      return;
    }
    if (distanceBetween(this.wallStart, point) < 0.05) return;
    this.beginAction();
    this.room.walls.push({ id: createId(), start: this.wallStart, end: point, thicknessMeters: 0.15 });
    this.wallStart = point;
    this.drawingPoints = [point];
    this.commitAction();
  }

  private constrainRightAngle(point: Point, previous?: Point | null, from?: Point | null): Point {
    if (!this.rightAngles || !from) return point;
    if (!previous) {
      const horizontal = Math.abs(point.xMeters - from.xMeters) >= Math.abs(point.yMeters - from.yMeters);
      return horizontal ? { xMeters: point.xMeters, yMeters: from.yMeters } : { xMeters: from.xMeters, yMeters: point.yMeters };
    }
    return perpendicularPoint(previous, from, point);
  }

  private addObjectPoint(world: Point): void {
    const point = this.view === 'floor' ? this.normalizedPoint(world) : { xMeters: this.snap ? Math.round(world.xMeters * 20) / 20 : world.xMeters, yMeters: this.snap ? Math.round(world.yMeters * 20) / 20 : world.yMeters };
    const elevation = this.view === 'floor' ? null : wallElevation(this.room, this.view);
    if (this.view !== 'floor' && (!elevation || point.xMeters < 0 || point.xMeters > elevation.length || point.yMeters < -roomHeight(this.room) || point.yMeters > 0)) return;
    if (!this.objectStart) {
      this.objectStart = point;
      this.render();
      return;
    }
    const width = Math.abs(point.xMeters - this.objectStart.xMeters);
    const depth = Math.abs(point.yMeters - this.objectStart.yMeters);
    if (width < 0.05 || depth < 0.05) return;
    if (this.view !== 'floor' && (!elevation || Math.min(point.xMeters, this.objectStart.xMeters) < 0 || Math.max(point.xMeters, this.objectStart.xMeters) > elevation.length || Math.min(point.yMeters, this.objectStart.yMeters) < -roomHeight(this.room) || Math.max(point.yMeters, this.objectStart.yMeters) > 0)) return;
    this.beginAction();
    const object: RoomObject = {
      id: createId(),
      name: `Object ${this.room.objects.length + 1}`,
      ...(this.layer === 'technician' || this.layer === 'designer' ? { layer: this.layer } : {}),
      widthMeters: width,
      depthMeters: elevation ? 0.05 : depth,
      heightMeters: elevation ? depth : 1,
      xMeters: Math.min(point.xMeters, this.objectStart.xMeters),
      yMeters: Math.min(point.yMeters, this.objectStart.yMeters),
      ...(elevation ? { wallMount: { wallId: this.view, offsetMeters: Math.min(point.xMeters, this.objectStart.xMeters), elevationMeters: -Math.max(point.yMeters, this.objectStart.yMeters) } } : {}),
    };
    this.room.objects.push(object);
    this.objectStart = null;
    this.selection = { type: 'object', id: object.id };
    this.onSelection(this.selection);
    this.commitAction();
  }

  updateObject(id: string, changes: Partial<Pick<RoomObject, 'name' | 'widthMeters' | 'depthMeters' | 'heightMeters'>>, measurement?: Measurement): boolean {
    const object = this.room.objects.find((candidate) => candidate.id === id);
    if (!object || !this.canEditSelection({ type: 'object', id })) return false;
    const elevation = object.wallMount ? wallElevation(this.room, object.wallMount.wallId) : null;
    if (elevation && ((changes.widthMeters ?? object.widthMeters) > elevation.length || (changes.heightMeters ?? object.heightMeters) > roomHeight(this.room))) return false;
    this.beginAction();
    Object.assign(object, changes);
    if (elevation && object.wallMount) {
      object.wallMount.offsetMeters = Math.min(object.wallMount.offsetMeters, elevation.length - object.widthMeters);
      object.wallMount.elevationMeters = Math.min(object.wallMount.elevationMeters, roomHeight(this.room) - object.heightMeters);
    }
    this.commitAction(measurement);
    return true;
  }

  updateWallMount(id: string, offsetMeters: number, elevationMeters: number): boolean {
    const object = this.room.objects.find((candidate) => candidate.id === id);
    if (!object?.wallMount || !this.canEditSelection({ type: 'object', id })) return false;
    const elevation = wallElevation(this.room, object.wallMount.wallId);
    if (!elevation || !Number.isFinite(offsetMeters) || !Number.isFinite(elevationMeters) || offsetMeters < 0 || elevationMeters < 0 || offsetMeters + object.widthMeters > elevation.length || elevationMeters + object.heightMeters > roomHeight(this.room)) return false;
    this.beginAction();
    object.wallMount.offsetMeters = offsetMeters;
    object.wallMount.elevationMeters = elevationMeters;
    this.commitAction();
    return true;
  }

  detachObjectFromWall(id: string): void {
    const object = this.room.objects.find((candidate) => candidate.id === id);
    if (!object?.wallMount || !this.canEditSelection({ type: 'object', id })) return;
    this.beginAction();
    const elevation = wallElevation(this.room, object.wallMount.wallId);
    if (elevation) {
      const point = pointOnWall(elevation, object.wallMount.offsetMeters);
      object.xMeters = point.xMeters;
      object.yMeters = point.yMeters;
      object.rotationRadians = Math.atan2(elevation.axis.yMeters, elevation.axis.xMeters);
    }
    object.elevationMeters = object.wallMount.elevationMeters;
    delete object.wallMount;
    this.selection = null;
    this.commitAction();
    this.onSelection(null);
  }

  private addRoomPoint(world: Point): void {
    const raw = this.normalizedPoint(world);
    if (this.drawingPoints.length >= 3 && distanceBetween(raw, this.drawingPoints[0]) <= this.roomClosureTolerance()) {
      this.finishRoom();
      return;
    }
    const count = this.drawingPoints.length;
    const point = count >= 1 ? this.constrainRightAngle(raw, this.drawingPoints[count - 2], this.drawingPoints[count - 1]) : raw;
    this.drawingPoints.push(point);
    this.render();
  }

  finishRoom(): void {
    if (this.drawingPoints.length < 3) return;
    if (this.rightAngles && this.drawingPoints.length >= 4) {
      // Make the last corner 90° too, so the closing wall is perpendicular to the previous one.
      const points = this.drawingPoints;
      points[points.length - 1] = perpendicularPoint(points[points.length - 3], points[points.length - 2], points[0]);
    }
    const issues = polygonIssues(this.drawingPoints);
    if (issues.length) {
      this.summary.textContent = issues.join(' ');
      return;
    }
    this.beginAction();
    this.room.points = structuredClone(this.drawingPoints);
    this.room.walls = this.drawingPoints.map((point, index) => ({
      id: createId(),
      start: structuredClone(point),
      end: structuredClone(this.drawingPoints[(index + 1) % this.drawingPoints.length]),
      thicknessMeters: 0.15,
    }));
    this.room.doors = [];
    this.room.windows = [];
    this.drawingPoints = [];
    this.draftEnd = null;
    this.selection = { type: 'room', id: this.room.id };
    this.commitAction();
  }

  private addOpeningAt(type: EditorTool, wall: Wall, world: Point): void {
    const point = nearestPointOnSegment(world, wall.start, wall.end);
    const wallLength = distanceBetween(wall.start, wall.end);
    const width = type === 'door' ? Math.min(DEFAULT_DOOR_WIDTH_METERS, wallLength * 0.7) : Math.min(1.2, wallLength * 0.7);
    const fromStart = distanceBetween(wall.start, point);
    const minimumSide = 0.05;
    const offset = Math.max(minimumSide, Math.min(wallLength - width - minimumSide, fromStart - width / 2));
    const opening = { id: createId(), wallId: wall.id, offsetMeters: offset, widthMeters: width };
    const existing = [...this.room.doors, ...this.room.windows].filter((candidate) => !candidate.rightWallId && candidate.wallId === wall.id);
    if (!this.canSplitWallForOpenings(wall, [...existing, opening])) return;
    this.beginAction();
    this.splitWallForOpenings(wall, [...existing, opening]);
    if (type === 'door') this.room.doors.push(opening as Door);
    else this.room.windows.push(opening as Window);
    this.commitAction();
  }

  private canSplitWallForOpenings(wall: Wall, openings: Array<Door | Window>): boolean {
    const length = distanceBetween(wall.start, wall.end);
    const sorted = [...openings].sort((left, right) => left.offsetMeters - right.offsetMeters);
    let cursor = 0;
    for (const opening of sorted) {
      if (opening.offsetMeters - cursor <= 0.05 || opening.widthMeters <= 0) return false;
      cursor = opening.offsetMeters + opening.widthMeters;
      if (cursor > length + 1e-9) return false;
    }
    return length - cursor > 0.05;
  }

  private splitWallForOpenings(wall: Wall, openings: Array<Door | Window>): void {
    const sorted = [...openings].sort((left, right) => left.offsetMeters - right.offsetMeters);
    const originalStart = structuredClone(wall.start);
    const originalEnd = structuredClone(wall.end);
    const angle = Math.atan2(originalEnd.yMeters - originalStart.yMeters, originalEnd.xMeters - originalStart.xMeters);
    const pointAt = (distance: number) => ({
      xMeters: originalStart.xMeters + Math.cos(angle) * distance,
      yMeters: originalStart.yMeters + Math.sin(angle) * distance,
    });
    const segments: Wall[] = [];
    let cursor = 0;
    for (let index = 0; index <= sorted.length; index += 1) {
      const end = index === sorted.length ? distanceBetween(originalStart, originalEnd) : sorted[index].offsetMeters;
      const segment = index === 0 ? wall : { ...structuredClone(wall), id: createId() };
      segment.start = pointAt(cursor);
      segment.end = pointAt(end);
      delete segment.lengthMeters;
      segments.push(segment);
      if (index < sorted.length) cursor = sorted[index].offsetMeters + sorted[index].widthMeters;
    }
    sorted.forEach((opening, index) => {
      opening.wallId = segments[index].id;
      opening.rightWallId = segments[index + 1].id;
    });
    const wallIndex = this.room.walls.indexOf(wall);
    this.room.walls.splice(wallIndex, 1, ...segments);
    const migratedIds = new Set(sorted.map((opening) => opening.id));
    const lastSegmentId = segments[segments.length - 1].id;
    for (const otherOpening of [...this.room.doors, ...this.room.windows]) {
      if (migratedIds.has(otherOpening.id)) continue;
      if (otherOpening.wallId === wall.id) otherOpening.wallId = lastSegmentId;
    }
  }

  private resizeSplitOpening(leftWall: Wall, rightWall: Wall, totalLength: number, offsetMeters: number, widthMeters: number): void {
    const oldEnd = structuredClone(rightWall.end);
    const angle = Math.atan2(rightWall.end.yMeters - leftWall.start.yMeters, rightWall.end.xMeters - leftWall.start.xMeters);
    const pointAt = (distance: number) => ({
      xMeters: leftWall.start.xMeters + Math.cos(angle) * distance,
      yMeters: leftWall.start.yMeters + Math.sin(angle) * distance,
    });
    leftWall.end = pointAt(offsetMeters);
    rightWall.start = pointAt(offsetMeters + widthMeters);
    rightWall.end = pointAt(totalLength);
    delete leftWall.lengthMeters;
    delete rightWall.lengthMeters;
    this.moveConnectedPoint(oldEnd, rightWall.end, new Set([leftWall.id, rightWall.id]));
    this.room.points = this.room.points.map((point) => distanceBetween(point, oldEnd) < 0.05 ? structuredClone(rightWall.end) : point);
  }

  private findBoundaryEdgeIndex(points: Point[], start: Point, end: Point): number | null {
    if (points.length !== 4) return null;
    for (let index = 0; index < points.length; index += 1) {
      const edgeStart = points[index];
      const edgeEnd = points[(index + 1) % points.length];
      const dx = edgeEnd.xMeters - edgeStart.xMeters;
      const dy = edgeEnd.yMeters - edgeStart.yMeters;
      const lengthSquared = dx * dx + dy * dy;
      if (lengthSquared <= 1e-9) continue;
      const length = Math.sqrt(lengthSquared);
      const liesOnEdge = (point: Point) => {
        const px = point.xMeters - edgeStart.xMeters;
        const py = point.yMeters - edgeStart.yMeters;
        const projection = (px * dx + py * dy) / lengthSquared;
        const distance = Math.abs(dx * py - dy * px) / length;
        return distance <= 0.05 && projection >= -0.05 / length && projection <= 1 + 0.05 / length;
      };
      if (liesOnEdge(start) && liesOnEdge(end)) return index;
    }
    return null;
  }

  private preserveOppositeBoundary(previousPoints: Point[], edgeIndex: number, movedVertexIndex = (edgeIndex + 1) % 4): void {
    if (previousPoints.length !== 4) return;
    const oppositeIndex = movedVertexIndex === edgeIndex ? (edgeIndex + 3) % 4 : (edgeIndex + 2) % 4;
    const edgeStart = previousPoints[edgeIndex];
    const edgeEnd = previousPoints[(edgeIndex + 1) % 4];
    const oppositeStart = previousPoints[oppositeIndex];
    const oppositeEnd = previousPoints[(oppositeIndex + 1) % 4];
    const edge = { xMeters: edgeEnd.xMeters - edgeStart.xMeters, yMeters: edgeEnd.yMeters - edgeStart.yMeters };
    const opposite = { xMeters: oppositeEnd.xMeters - oppositeStart.xMeters, yMeters: oppositeEnd.yMeters - oppositeStart.yMeters };
    const edgeLength = Math.hypot(edge.xMeters, edge.yMeters);
    const oppositeLength = Math.hypot(opposite.xMeters, opposite.yMeters);
    const cross = edge.xMeters * opposite.yMeters - edge.yMeters * opposite.xMeters;
    const dot = edge.xMeters * opposite.xMeters + edge.yMeters * opposite.yMeters;
    if (Math.abs(edgeLength - oppositeLength) > 0.05 || Math.abs(cross) > edgeLength * oppositeLength * 1e-6 || dot >= 0) return;

    const selectedEnd = this.room.points[movedVertexIndex];
    const previousSelectedEnd = previousPoints[movedVertexIndex];
    const delta = { xMeters: selectedEnd.xMeters - previousSelectedEnd.xMeters, yMeters: selectedEnd.yMeters - previousSelectedEnd.yMeters };
    if (Math.hypot(delta.xMeters, delta.yMeters) <= 1e-9) return;
    const previousOppositeCorner = previousPoints[oppositeIndex];
    const nextOppositeCorner = { xMeters: previousOppositeCorner.xMeters + delta.xMeters, yMeters: previousOppositeCorner.yMeters + delta.yMeters };
    this.room.points[oppositeIndex] = nextOppositeCorner;
    this.moveConnectedPoint(previousOppositeCorner, nextOppositeCorner, new Set());
  }

  private projectPointBetweenEdges(point: Point, previousPoints: Point[], nextPoints: Point[], edgeIndex: number): Point {
    const start = previousPoints[edgeIndex];
    const end = previousPoints[(edgeIndex + 1) % 4];
    const dx = end.xMeters - start.xMeters;
    const dy = end.yMeters - start.yMeters;
    const lengthSquared = dx * dx + dy * dy;
    if (lengthSquared <= 1e-9) return structuredClone(point);
    const ratio = Math.max(0, Math.min(1, ((point.xMeters - start.xMeters) * dx + (point.yMeters - start.yMeters) * dy) / lengthSquared));
    const nextStart = nextPoints[edgeIndex];
    const nextEnd = nextPoints[(edgeIndex + 1) % 4];
    return { xMeters: nextStart.xMeters + (nextEnd.xMeters - nextStart.xMeters) * ratio, yMeters: nextStart.yMeters + (nextEnd.yMeters - nextStart.yMeters) * ratio };
  }

  private removeOpening(kind: OpeningKind, id: string): void {
    const openings = kind === 'door' ? this.room.doors : this.room.windows;
    const opening = openings.find((candidate) => candidate.id === id);
    if (!opening) return;
    const leftWall = this.room.walls.find((wall) => wall.id === opening.wallId);
    const rightWall = opening.rightWallId ? this.room.walls.find((wall) => wall.id === opening.rightWallId) : undefined;
    if (leftWall && rightWall) {
      leftWall.end = structuredClone(rightWall.end);
      delete leftWall.lengthMeters;
      this.room.walls = this.room.walls.filter((wall) => wall.id !== rightWall.id);
      for (const otherOpening of [...this.room.doors, ...this.room.windows]) {
        if (otherOpening.id === id) continue;
        if (otherOpening.wallId === rightWall.id) otherOpening.wallId = leftWall.id;
        if (otherOpening.rightWallId === rightWall.id) otherOpening.rightWallId = leftWall.id;
      }
    }
    if (kind === 'door') this.room.doors = this.room.doors.filter((candidate) => candidate.id !== id);
    else this.room.windows = this.room.windows.filter((candidate) => candidate.id !== id);
  }

  private moveConnectedPoint(from: Point, to: Point, excludedWallIds: Set<string>): void {
    for (const wall of this.room.walls) {
      if (excludedWallIds.has(wall.id)) continue;
      if (distanceBetween(wall.start, from) < 0.05) wall.start = structuredClone(to);
      if (distanceBetween(wall.end, from) < 0.05) wall.end = structuredClone(to);
    }
  }

  private select(selection: EditorSelection): void {
    if (selection?.type !== this.selection?.type || selection?.id !== this.selection?.id) this.measuredClearanceAxes.clear();
    this.selection = selection;
    this.onSelection(selection);
    this.render();
  }

  private selectedWall(): Wall | null {
    if (this.selection?.type !== 'wall') return null;
    if (!this.canEditSelection(this.selection)) return null;
    return this.room.walls.find((wall) => wall.id === this.selection?.id) ?? null;
  }

  private beginAction(): void {
    this.undoStack.push(structuredClone(this.room));
    this.redoStack = [];
  }

  private commitAction(measurement?: Measurement): void {
    if (measurement) this.room.measurements.push(measurement);
    this.syncSplitOpenings();
    this.syncMeasuredWallLocks();
    this.syncMountedObjects();
    this.onChange(structuredClone(this.room), true);
    this.render();
  }

  private syncMeasuredWallLocks(): void {
    const measuredWallIds = new Set(this.room.measurements.filter((measurement) => measurement.targetType === 'wall').map((measurement) => measurement.targetId));
    for (const wall of this.room.walls) {
      if (measuredWallIds.has(wall.id) && wall.locked === undefined) wall.locked = true;
    }
  }

  private syncMountedObjects(): void {
    for (const object of this.room.objects) {
      if (!object.wallMount) continue;
      const elevation = wallElevation(this.room, object.wallMount.wallId);
      if (!elevation) {
        delete object.wallMount;
        continue;
      }
      const point = pointOnWall(elevation, object.wallMount.offsetMeters);
      object.xMeters = point.xMeters;
      object.yMeters = point.yMeters;
    }
  }

  private syncSplitOpenings(): void {
    const openings = [...this.room.doors, ...this.room.windows]
      .flatMap((opening) => {
        if (!opening.rightWallId) return [];
        const leftWall = this.room.walls.find((wall) => wall.id === opening.wallId);
        const rightWall = this.room.walls.find((wall) => wall.id === opening.rightWallId);
        return leftWall && rightWall ? [{ opening, leftWall, rightWall }] : [];
      });
    const nextOpeningByWall = new Map(openings.map((item) => [item.leftWall.id, item]));
    const incomingWallIds = new Set(openings.map((item) => item.rightWall.id));
    const starts = openings.filter((item) => !incomingWallIds.has(item.leftWall.id));

    for (const start of starts) {
      const chain = [start.leftWall];
      const visited = new Set<string>([start.leftWall.id]);
      let current = start;
      while (!visited.has(current.rightWall.id)) {
        chain.push(current.rightWall);
        visited.add(current.rightWall.id);
        const next = nextOpeningByWall.get(current.rightWall.id);
        if (!next) break;
        current = next;
      }
      const first = chain[0].start;
      const finalWall = chain.at(-1);
      if (!finalWall) continue;
      const last = finalWall.end;
      const dx = last.xMeters - first.xMeters;
      const dy = last.yMeters - first.yMeters;
      const length = Math.hypot(dx, dy);
      if (length <= 1e-9) continue;
      const project = (point: Point): Point => {
        const distance = Math.max(0, Math.min(length, ((point.xMeters - first.xMeters) * dx + (point.yMeters - first.yMeters) * dy) / length));
        return { xMeters: first.xMeters + dx / length * distance, yMeters: first.yMeters + dy / length * distance };
      };
      for (const wall of chain) {
        wall.start = project(wall.start);
        wall.end = project(wall.end);
        delete wall.lengthMeters;
      }
    }

    for (const { opening, leftWall, rightWall } of openings) {
      opening.offsetMeters = distanceBetween(leftWall.start, leftWall.end);
      opening.widthMeters = distanceBetween(leftWall.end, rightWall.start);
    }
  }

  /** Moves the wall's end point and keeps the room connected; a perpendicular next wall is translated so rectangles shrink instead of tearing. */
  private resizeWall(wall: Wall, lengthMeters: number): void {
    const walls = this.room.walls;
    const previousWalls = structuredClone(walls);
    const oldEnd = structuredClone(wall.end);
    const angle = Math.atan2(wall.end.yMeters - wall.start.yMeters, wall.end.xMeters - wall.start.xMeters);
    const newEnd = {
      xMeters: wall.start.xMeters + Math.cos(angle) * lengthMeters,
      yMeters: wall.start.yMeters + Math.sin(angle) * lengthMeters,
    };
    const delta = { xMeters: newEnd.xMeters - oldEnd.xMeters, yMeters: newEnd.yMeters - oldEnd.yMeters };
    wall.end = newEnd;
    wall.lengthMeters = lengthMeters;
    const index = walls.indexOf(wall);
    const next = walls[(index + 1) % walls.length];
    const following = walls[(index + 2) % walls.length];
    const closed = walls.length >= 3 && walls.every((candidate, i) => distanceBetween(i === index ? oldEnd : candidate.end, walls[(i + 1) % walls.length].start) < 0.05);
    const opening = [...this.room.doors, ...this.room.windows].find((candidate) => candidate.wallId === wall.id && candidate.rightWallId);
    const continuation = opening?.rightWallId ? walls.find((candidate) => candidate.id === opening.rightWallId) : undefined;
    if (continuation) {
      continuation.start = { xMeters: continuation.start.xMeters + delta.xMeters, yMeters: continuation.start.yMeters + delta.yMeters };
    } else if (!closed && (distanceBetween(next.start, oldEnd) < 0.05 || this.room.points.some((point) => distanceBetween(point, next.start) < 1e-6))) {
      next.start = structuredClone(newEnd);
    }
    if (closed && next !== wall) {
      const cross = (a: Wall) => (a.end.xMeters - a.start.xMeters) * (wall.end.yMeters - wall.start.yMeters) - (a.end.yMeters - a.start.yMeters) * (wall.end.xMeters - wall.start.xMeters);
      const dot = (a: Wall, b: Wall) => (a.end.xMeters - a.start.xMeters) * (b.end.xMeters - b.start.xMeters) + (a.end.yMeters - a.start.yMeters) * (b.end.yMeters - b.start.yMeters);
      const perpendicular = Math.abs(dot(next, wall)) < 1e-6 * Math.max(1, distanceBetween(next.start, next.end) * distanceBetween(wall.start, wall.end));
      const parallel = following !== wall && following !== next && Math.abs(cross(following)) < 1e-6 * Math.max(1, distanceBetween(following.start, following.end) * distanceBetween(wall.start, wall.end));
      next.start = structuredClone(newEnd);
      if (perpendicular && parallel) {
        next.end = { xMeters: next.end.xMeters + delta.xMeters, yMeters: next.end.yMeters + delta.yMeters };
        following.start = structuredClone(next.end);
      }
      delete next.lengthMeters;
      if (perpendicular && parallel) delete following.lengthMeters;
    }
    this.syncPolygonFromWalls(previousWalls);
  }

  private syncPolygonFromWalls(previousWalls?: Wall[]): void {
    if (this.room.points.length === this.room.walls.length) {
      this.room.points = this.room.walls.map((wall) => structuredClone(wall.start));
      return;
    }
    if (!previousWalls) return;
    const currentWalls = new Map(this.room.walls.map((wall) => [wall.id, wall]));
    this.room.points = this.room.points.map((point) => {
      const source = previousWalls.find((wall) => distanceBetween(wall.start, point) < 1e-6 || distanceBetween(wall.end, point) < 1e-6);
      const current = source ? currentWalls.get(source.id) : undefined;
      if (!source || !current) return point;
      return distanceBetween(source.start, point) < 1e-6 ? structuredClone(current.start) : structuredClone(current.end);
    });
  }

  private ensureBoundaryWalls(): void {
    if (this.room.walls.length > 0 || this.room.points.length < 3) return;
    this.room.walls = this.room.points.map((start, index) => ({
      id: createId(),
      start: structuredClone(start),
      end: structuredClone(this.room.points[(index + 1) % this.room.points.length]),
      thicknessMeters: 0.15,
    }));
  }

  private roomClosureTolerance(): number {
    const width = Math.max(this.svg.clientWidth, 280);
    return Math.min(0.6, Math.max(0.25, this.viewBox.width * 14 / width));
  }

  private normalizedPoint(point: Point): Point {
    if (!this.snap) return point;
    const endpoints = this.room.walls.flatMap((wall) => [wall.start, wall.end]);
    return snapPoint(point, 0.1, [...endpoints, ...this.room.points, ...(this.drawingPoints[0] ? [this.drawingPoints[0]] : [])]);
  }

  private render(): void {
    this.renderViewControls();
    this.renderGeometryOnly();
    this.renderTools();
    const area = roomArea(this.room);
    const selected = this.selectedWall();
    const issues = polygonIssues(this.room.points).filter(() => this.room.points.length > 0);
    this.summary.textContent = this.summaryText(area, selected, issues);
  }

  private summaryText(area: number, selected: Wall | null, issues: string[]): string {
    if (this.view !== 'floor') return this.tool === 'object' ? 'Choose two corners on the wall.' : 'Wall elevation';
    if (selected) return `${formatLength(distanceBetween(selected.start, selected.end), this.units)} selected`;
    if (area > 0) {
      const issueText = issues.length ? ` · ${issues[0]}` : '';
      return `${formatArea(area, this.units)} plan${issueText}`;
    }
    return toolHint(this.tool, this.drawingPoints.length);
  }

  private renderViewControls(): void {
    this.viewControls.replaceChildren();
    const select = document.createElement('select');
    select.className = 'room-selector';
    select.setAttribute('aria-label', 'Editor view');
    select.append(new Option('Floor plan', 'floor'));
    const included = new Set<string>();
    for (const wall of this.room.walls) {
      if (included.has(wall.id)) continue;
      const elevation = wallElevation(this.room, wall.id);
      if (!elevation) continue;
      elevation.wallIds.forEach((id) => included.add(id));
      select.append(new Option(`Wall ${select.options.length} (${formatLength(elevation.length, this.units)})`, wall.id));
    }
    select.value = this.view;
    select.addEventListener('change', () => {
      this.view = select.value;
      this.tool = 'select';
      this.objectStart = null;
      this.wallStart = null;
      this.drawingPoints = [];
      this.draftEnd = null;
      this.draftRectangle = [];
      this.selection = null;
      this.measuredClearanceAxes.clear();
      this.onSelection(null);
      this.svg.setAttribute('aria-label', this.view === 'floor' ? `Editable floor plan for ${this.room.name}` : `Editable wall elevation for ${this.room.name}`);
      this.fitDrawing();
    });
    this.viewControls.append(select);
    if (this.view === 'floor' || this.layer !== 'technician') return;
    const elevation = wallElevation(this.room, this.view);
    if (!elevation) return;
    const objects = this.room.objects.filter((object) => (object.layer ?? 'designer') === 'technician' && (!object.wallMount || !elevation.wallIds.includes(object.wallMount.wallId)));
    const picker = document.createElement('select');
    picker.className = 'room-selector';
    picker.setAttribute('aria-label', 'Object to place on wall');
    picker.append(new Option('Choose object', ''));
    for (const object of objects) picker.append(new Option(object.name, object.id));
    const place = this.actionButton('Place', 'Place object on wall', () => {
      const object = this.room.objects.find((candidate) => candidate.id === picker.value);
      if (!object || !this.canEditSelection({ type: 'object', id: object.id })) return;
      this.beginAction();
      object.wallMount = { wallId: this.view, offsetMeters: Math.max(0, (elevation.length - object.widthMeters) / 2), elevationMeters: Math.max(0, Math.min(0.3, roomHeight(this.room) - object.heightMeters)) };
      delete object.elevationMeters;
      delete object.rotationRadians;
      this.selection = { type: 'object', id: object.id };
      this.commitAction();
      this.onSelection(this.selection);
    });
    place.disabled = objects.length === 0;
    this.viewControls.append(picker, place);
  }

  private renderWallElevation(): void {
    const elevation = wallElevation(this.room, this.view);
    if (!elevation) return;
    const height = roomHeight(this.room);
    const wall = svgElement('rect', 'editor-elevation-wall');
    wall.setAttribute('x', '0');
    wall.setAttribute('y', String(-height));
    wall.setAttribute('width', String(elevation.length));
    wall.setAttribute('height', String(height));
    this.svg.append(wall);
    for (const [kind, openings] of [['door', this.room.doors], ['window', this.room.windows]] as const) {
      for (const opening of openings) {
        if (!elevation.wallIds.includes(opening.wallId)) continue;
        const segment = this.room.walls.find((candidate) => candidate.id === opening.wallId);
        if (!segment) continue;
        const right = opening.rightWallId ? this.room.walls.find((candidate) => candidate.id === opening.rightWallId) : undefined;
        const segmentLength = distanceBetween(segment.start, segment.end);
        if (!segmentLength) continue;
        const point = right ? segment.end : { xMeters: segment.start.xMeters + (segment.end.xMeters - segment.start.xMeters) * opening.offsetMeters / segmentLength, yMeters: segment.start.yMeters + (segment.end.yMeters - segment.start.yMeters) * opening.offsetMeters / segmentLength };
        const offset = (point.xMeters - elevation.start.xMeters) * elevation.axis.xMeters + (point.yMeters - elevation.start.yMeters) * elevation.axis.yMeters;
        const segmentDirection = (segment.end.xMeters - segment.start.xMeters) * elevation.axis.xMeters + (segment.end.yMeters - segment.start.yMeters) * elevation.axis.yMeters;
        const openingHeight = Math.min(height, opening.heightMeters ?? (kind === 'door' ? DEFAULT_DOOR_HEIGHT_METERS : DEFAULT_WINDOW_HEIGHT_METERS));
        const sill = kind === 'window' ? Math.min((opening as Window).sillHeightMeters ?? DEFAULT_WINDOW_SILL_HEIGHT_METERS, Math.max(0, height - openingHeight)) : 0;
        const rect = svgElement('rect', `editor-elevation-opening editor-elevation-${kind}`);
        rect.setAttribute('x', String(offset - (segmentDirection < 0 ? opening.widthMeters : 0)));
        rect.setAttribute('y', String(-sill - openingHeight));
        rect.setAttribute('width', String(opening.widthMeters));
        rect.setAttribute('height', String(openingHeight));
        this.svg.append(rect);
      }
    }
    const projectedObjects = this.room.objects.flatMap((object) => {
      const projection = this.projectObjectOnWall(object, elevation);
      return projection ? [{ object, ...projection }] : [];
    }).sort((first, second) => first.distance - second.distance);
    let selectedHandle: SVGElement | null = null;
    let selectedProjection: { offset: number; width: number; top: number; height: number } | null = null;
    for (const { object, offset, width, top } of projectedObjects) {
      const editable = this.canEditSelection({ type: 'object', id: object.id });
      if (editable) {
        const hit = svgElement('rect', 'editor-elevation-hit');
        const minimum = Math.max(0.16, this.viewBox.width * 36 / Math.max(this.svg.clientWidth, 300));
        const hitWidth = Math.max(width, minimum);
        const hitHeight = Math.max(object.heightMeters, minimum);
        hit.setAttribute('x', String(offset + (width - hitWidth) / 2));
        hit.setAttribute('y', String(top + (object.heightMeters - hitHeight) / 2));
        hit.setAttribute('width', String(hitWidth));
        hit.setAttribute('height', String(hitHeight));
        hit.dataset.objectId = object.id;
        this.svg.append(hit);
      }
      const rect = svgElement('rect', 'editor-object editor-elevation-object');
      rect.setAttribute('x', String(offset));
      rect.setAttribute('y', String(top));
      rect.setAttribute('width', String(width));
      rect.setAttribute('height', String(object.heightMeters));
      rect.dataset.objectId = object.id;
      if (!editable) rect.style.pointerEvents = 'none';
      if (this.selection?.type === 'object' && this.selection.id === object.id) rect.classList.add('is-selected');
      const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
      title.textContent = object.name;
      rect.append(title);
      this.svg.append(rect);
      if (editable && this.selection?.type === 'object' && this.selection.id === object.id) {
        selectedProjection = { offset, width, top, height: object.heightMeters };
        const handle = this.pointMarker({ xMeters: offset + width + 0.1, yMeters: top - 0.1 });
        handle.dataset.objectId = object.id;
        handle.dataset.resizeObject = 'true';
        selectedHandle = handle;
      }
    }
    if (selectedProjection) this.renderClearanceGuides(selectedProjection, elevation.length, height);
    if (selectedHandle) this.svg.append(selectedHandle);
    if (this.objectStart) this.svg.append(this.pointMarker(this.objectStart));
  }

  private renderClearanceGuides(projection: { offset: number; width: number; top: number; height: number }, wallWidth: number, wallHeight: number): void {
    const centerX = projection.offset + projection.width / 2;
    const centerY = projection.top + projection.height / 2;
    const endpoints: Record<ClearanceSide, [number, number, number, number]> = {
      left: [0, centerY, projection.offset, centerY],
      right: [projection.offset + projection.width, centerY, wallWidth, centerY],
      floor: [centerX, projection.top + projection.height, centerX, 0],
      ceiling: [centerX, -wallHeight, centerX, projection.top],
    };
    for (const clearance of this.getSelectedClearances()) {
      const [x1, y1, x2, y2] = endpoints[clearance.side];
      const group = svgElement('g', 'editor-clearance');
      group.dataset.clearance = clearance.side;
      group.setAttribute('role', 'button');
      group.setAttribute('tabindex', '0');
      group.setAttribute('aria-label', `Measure ${clearance.side} clearance: ${formatLength(Math.max(0, clearance.valueMeters), this.units)}`);
      const hit = svgElement('line', 'editor-clearance-hit');
      hit.setAttribute('x1', String(x1));
      hit.setAttribute('y1', String(y1));
      hit.setAttribute('x2', String(x2));
      hit.setAttribute('y2', String(y2));
      const line = svgElement('line', 'editor-clearance-line');
      line.setAttribute('x1', String(x1));
      line.setAttribute('y1', String(y1));
      line.setAttribute('x2', String(x2));
      line.setAttribute('y2', String(y2));
      const label = svgElement('text', 'editor-clearance-label');
      label.setAttribute('x', String((x1 + x2) / 2));
      label.setAttribute('y', String((y1 + y2) / 2 - 0.04));
      label.textContent = formatLength(Math.max(0, clearance.valueMeters), this.units);
      group.append(hit, line, label);
      group.addEventListener('pointerdown', (event) => event.stopPropagation());
      group.addEventListener('click', () => {
        if (this.selection?.type === 'object') this.onMeasureClearance?.(this.selection.id, clearance.side);
      });
      group.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        if (this.selection?.type === 'object') this.onMeasureClearance?.(this.selection.id, clearance.side);
      });
      this.svg.append(group);
    }
  }

  private projectObjectOnWall(object: RoomObject, elevation: WallElevation): { offset: number; width: number; top: number; distance: number; clipped: boolean } | null {
    const mountedElevation = object.wallMount ? wallElevation(this.room, object.wallMount.wallId) : null;
    if (object.wallMount && mountedElevation && elevation.wallIds.includes(object.wallMount.wallId)) {
      const point = pointOnWall(mountedElevation, object.wallMount.offsetMeters);
      const direction = mountedElevation.axis.xMeters * elevation.axis.xMeters + mountedElevation.axis.yMeters * elevation.axis.yMeters;
      const offset = (point.xMeters - elevation.start.xMeters) * elevation.axis.xMeters + (point.yMeters - elevation.start.yMeters) * elevation.axis.yMeters - (direction < 0 ? object.widthMeters : 0);
      return { offset, width: object.widthMeters, top: -object.wallMount.elevationMeters - object.heightMeters, distance: 0, clipped: offset < -0.000001 || offset + object.widthMeters > elevation.length + 0.000001 };
    }
    if (!mountedElevation && (object.xMeters === undefined || object.yMeters === undefined)) return null;
    const points = this.room.points.length ? this.room.points : this.room.walls.flatMap((wall) => [wall.start, wall.end]);
    if (!points.length) return null;
    const center = { xMeters: (Math.min(...points.map((point) => point.xMeters)) + Math.max(...points.map((point) => point.xMeters))) / 2, yMeters: (Math.min(...points.map((point) => point.yMeters)) + Math.max(...points.map((point) => point.yMeters))) / 2 };
    const normal = { xMeters: -elevation.axis.yMeters, yMeters: elevation.axis.xMeters };
    const centerDistance = (center.xMeters - elevation.start.xMeters) * normal.xMeters + (center.yMeters - elevation.start.yMeters) * normal.yMeters;
    const sign = centerDistance < 0 ? -1 : 1;
    const origin = mountedElevation && object.wallMount ? pointOnWall(mountedElevation, object.wallMount.offsetMeters) : { xMeters: object.xMeters ?? 0, yMeters: object.yMeters ?? 0 };
    const axis = mountedElevation?.axis ?? { xMeters: Math.cos(object.rotationRadians ?? 0), yMeters: Math.sin(object.rotationRadians ?? 0) };
    const corners = [[0, 0], [object.widthMeters, 0], [0, object.depthMeters], [object.widthMeters, object.depthMeters]].map(([along, depth]) => ({
      xMeters: origin.xMeters + along * axis.xMeters - depth * axis.yMeters - elevation.start.xMeters,
      yMeters: origin.yMeters + along * axis.yMeters + depth * axis.xMeters - elevation.start.yMeters,
    }));
    const offsets = corners.map((point) => point.xMeters * elevation.axis.xMeters + point.yMeters * elevation.axis.yMeters);
    const distances = corners.map((point) => sign * (point.xMeters * normal.xMeters + point.yMeters * normal.yMeters));
    const minDistance = Math.min(...distances);
    const maxDistance = Math.max(...distances);
    const offset = Math.max(0, Math.min(...offsets));
    const end = Math.min(elevation.length, Math.max(...offsets));
    if (end <= offset || maxDistance < 0 || minDistance > Math.abs(centerDistance)) return null;
    const clipped = Math.min(...offsets) < -0.000001 || Math.max(...offsets) > elevation.length + 0.000001;
    return { offset, width: end - offset, top: -(object.wallMount?.elevationMeters ?? object.elevationMeters ?? 0) - object.heightMeters, distance: Math.max(0, minDistance), clipped };
  }

  private renderGeometryOnly(): void {
    this.updateViewBox();
    this.svg.replaceChildren();
    if (this.showGrid) this.svg.append(this.buildGrid());
    if (this.view !== 'floor') {
      this.renderWallElevation();
      return;
    }
    if (this.room.points.length >= 3) {
      const polygon = svgElement('polygon', 'editor-room');
      polygon.setAttribute('points', this.room.points.map((point) => `${point.xMeters},${point.yMeters}`).join(' '));
      polygon.dataset.roomId = this.room.id;
      if (this.layer && this.layer !== 'builder') polygon.style.pointerEvents = 'none';
      if (this.selection?.type === 'room') polygon.classList.add('is-selected');
      this.svg.append(polygon);
    }
    for (const wall of this.room.walls) this.svg.append(...this.buildWall(wall));
    this.renderWallDimensions();
    const objects = [...this.room.objects].sort((first, second) => Number(this.canEditSelection({ type: 'object', id: first.id })) - Number(this.canEditSelection({ type: 'object', id: second.id })));
    for (const object of objects) this.svg.append(...this.buildObject(object));
    for (const door of this.room.doors) this.svg.append(this.buildOpening(door, 'door'));
    for (const window of this.room.windows) this.svg.append(this.buildOpening(window, 'window'));
    if (this.drawingPoints.length) {
      const points = document.createDocumentFragment();
      for (const point of this.drawingPoints) points.append(this.pointMarker(point));
      if (this.drawingPoints.length > 1) {
        const path = svgElement('polyline', 'editor-draft');
        path.setAttribute('points', this.drawingPoints.map((point) => `${point.xMeters},${point.yMeters}`).join(' '));
        points.prepend(path);
      }
      this.svg.append(points);
    }
    this.renderDrawingPreview();
    if (this.wallStart) this.svg.append(this.pointMarker(this.wallStart));
    if (this.objectStart) this.svg.append(this.pointMarker(this.objectStart));
  }

  private renderDrawingPreview(): void {
    if (this.draftRectangle.length) {
      const [start, , end] = this.draftRectangle;
      const preview = svgElement('g', 'editor-drawing-preview');
      preview.style.pointerEvents = 'none';
      const outline = svgElement('polygon', 'editor-draft');
      outline.setAttribute('points', this.draftRectangle.map((point) => `${point.xMeters},${point.yMeters}`).join(' '));
      const dimension = svgElement('text', 'editor-dimension');
      dimension.setAttribute('x', String((start.xMeters + end.xMeters) / 2));
      dimension.setAttribute('y', String(Math.min(start.yMeters, end.yMeters) - 0.18));
      dimension.textContent = `~ ${formatLength(Math.abs(end.xMeters - start.xMeters), this.units)} x ${formatLength(Math.abs(end.yMeters - start.yMeters), this.units)}`;
      preview.append(outline, dimension);
      this.svg.append(preview);
      return;
    }
    const draftStart = this.drawingPoints.at(-1);
    if (draftStart && this.draftEnd) {
      const preview = svgElement('g', 'editor-drawing-preview');
      preview.style.pointerEvents = 'none';
      const line = svgElement('line', 'editor-draft');
      line.setAttribute('x1', String(draftStart.xMeters));
      line.setAttribute('y1', String(draftStart.yMeters));
      line.setAttribute('x2', String(this.draftEnd.xMeters));
      line.setAttribute('y2', String(this.draftEnd.yMeters));
      const dimension = svgElement('text', 'editor-dimension');
      dimension.setAttribute('x', String((draftStart.xMeters + this.draftEnd.xMeters) / 2));
      dimension.setAttribute('y', String((draftStart.yMeters + this.draftEnd.yMeters) / 2 - 0.18));
      dimension.textContent = `~ ${formatLength(distanceBetween(draftStart, this.draftEnd), this.units)}`;
      preview.append(line, dimension);
      this.svg.append(preview);
    }
  }

  private buildWall(wall: Wall): SVGElement[] {
    const hit = svgElement('line', 'editor-wall-hit');
    const line = svgElement('line', 'editor-wall');
    for (const item of [hit, line]) {
      item.setAttribute('x1', String(wall.start.xMeters));
      item.setAttribute('y1', String(wall.start.yMeters));
      item.setAttribute('x2', String(wall.end.xMeters));
      item.setAttribute('y2', String(wall.end.yMeters));
      item.dataset.wallId = wall.id;
      if (this.layer && this.layer !== 'builder') item.style.pointerEvents = 'none';
    }
    const elements: SVGElement[] = [hit, line];
    if (wall.locked) {
      const lock = svgElement('g', 'editor-wall-lock');
      lock.dataset.wallLock = wall.id;
      lock.setAttribute('aria-label', 'Measured wall locked');
      const x = (wall.start.xMeters + wall.end.xMeters) / 2 + 0.22;
      const y = (wall.start.yMeters + wall.end.yMeters) / 2 - 0.2;
      const shackle = svgElement('path', 'editor-wall-lock-shackle');
      shackle.setAttribute('d', `M ${x + 0.025} ${y} v -0.035 a 0.035 0.035 0 0 1 0.07 0 v 0.035`);
      shackle.setAttribute('fill', 'none');
      const body = svgElement('rect', 'editor-wall-lock-body');
      body.setAttribute('x', String(x));
      body.setAttribute('y', String(y));
      body.setAttribute('width', '0.12');
      body.setAttribute('height', '0.09');
      const title = svgElement('title', 'editor-wall-lock-title');
      title.textContent = 'Measured wall locked';
      lock.append(shackle, body, title);
      elements.push(lock);
    }
    if (this.selection?.type === 'wall' && this.selection.id === wall.id) {
      line.classList.add('is-selected');
      const startMarker = this.pointMarker(wall.start);
      const endMarker = this.pointMarker(wall.end);
      for (const [marker, endpoint] of [[startMarker, 'start'], [endMarker, 'end']] as const) {
        marker.dataset.wallId = wall.id;
        marker.dataset.endpoint = endpoint;
      }
      return [...elements, startMarker, endMarker];
    }
    return elements;
  }

  private renderWallDimensions(): void {
    const openings = [...this.room.doors, ...this.room.windows].flatMap((opening) => {
      if (!opening.rightWallId) return [];
      const leftWall = this.room.walls.find((wall) => wall.id === opening.wallId);
      const rightWall = this.room.walls.find((wall) => wall.id === opening.rightWallId);
      return leftWall && rightWall ? [{ opening, leftWall, rightWall }] : [];
    });
    const nextOpeningByWall = new Map(openings.map((item) => [item.leftWall.id, item]));
    const incomingWallIds = new Set(openings.map((item) => item.rightWall.id));
    const dimensionedWallIds = new Set<string>();

    for (const firstOpening of openings.filter((item) => !incomingWallIds.has(item.leftWall.id))) {
      const chain = [firstOpening.leftWall];
      const chainOpenings: Array<(typeof openings)[number]> = [];
      const visited = new Set([firstOpening.leftWall.id]);
      let current = firstOpening;
      while (!visited.has(current.rightWall.id)) {
        chain.push(current.rightWall);
        chainOpenings.push(current);
        visited.add(current.rightWall.id);
        const next = nextOpeningByWall.get(current.rightWall.id);
        if (!next) break;
        current = next;
      }
      const start = chain[0].start;
      const finalWall = chain.at(-1);
      if (!finalWall) continue;
      const end = finalWall.end;
      const normal = this.outwardDimensionNormal(start, end);
      const dimensions = svgElement('g', 'editor-wall-dimensions');
      dimensions.dataset.wallId = chain[0].id;
      const overall = this.buildDimensionLine(start, end, normal, 0.82, 'overall');
      overall.dataset.dimensionOpeningId = firstOpening.opening.id;
      dimensions.append(overall);
      chain.forEach((wall, index) => {
        dimensionedWallIds.add(wall.id);
        const part = index === 0 ? 'left' : index === chain.length - 1 ? 'right' : 'wall';
        const segment = this.buildDimensionLine(wall.start, wall.end, normal, 0.38, part);
        segment.dataset.dimensionWallId = wall.id;
        dimensions.append(segment);
        const opening = chainOpenings[index];
        if (opening) {
          const openingPart = opening.opening.id;
          const openingGroup = this.buildDimensionLine(wall.end, opening.rightWall.start, normal, 0.38, this.room.doors.some((door) => door.id === openingPart) ? 'door' : 'window');
          openingGroup.dataset.dimensionOpeningId = openingPart;
          dimensions.append(openingGroup);
        }
      });
      this.svg.append(dimensions);
    }

    const overlayByWall = new Map<string, Array<Door | Window>>();
    for (const opening of [...this.room.doors, ...this.room.windows].filter((candidate) => !candidate.rightWallId)) {
      const wallOpenings = overlayByWall.get(opening.wallId) ?? [];
      wallOpenings.push(opening);
      overlayByWall.set(opening.wallId, wallOpenings);
    }
    for (const [wallId, wallOpenings] of overlayByWall) {
      const wall = this.room.walls.find((candidate) => candidate.id === wallId);
      if (!wall || dimensionedWallIds.has(wall.id)) continue;
      dimensionedWallIds.add(wall.id);
      const length = distanceBetween(wall.start, wall.end);
      if (length <= 1e-9) continue;
      const axis = { xMeters: (wall.end.xMeters - wall.start.xMeters) / length, yMeters: (wall.end.yMeters - wall.start.yMeters) / length };
      const pointAt = (distance: number): Point => ({ xMeters: wall.start.xMeters + axis.xMeters * distance, yMeters: wall.start.yMeters + axis.yMeters * distance });
      const normal = this.outwardDimensionNormal(wall.start, wall.end);
      const dimensions = svgElement('g', 'editor-wall-dimensions');
      dimensions.dataset.wallId = wall.id;
      const overall = this.buildDimensionLine(wall.start, wall.end, normal, 0.82, 'overall');
      overall.dataset.dimensionOpeningId = wallOpenings[0].id;
      dimensions.append(overall);
      let cursor = 0;
      const sortedOpenings = [...wallOpenings].sort((left, right) => left.offsetMeters - right.offsetMeters);
      sortedOpenings.forEach((opening, index) => {
        const openingStart = Math.max(cursor, Math.min(length, opening.offsetMeters));
        const openingEnd = Math.max(openingStart, Math.min(length, opening.offsetMeters + opening.widthMeters));
        if (openingStart > cursor) {
          const segment = this.buildDimensionLine(pointAt(cursor), pointAt(openingStart), normal, 0.38, index === 0 ? 'left' : 'wall');
          segment.dataset.dimensionWallId = wall.id;
          dimensions.append(segment);
        }
        const openingGroup = this.buildDimensionLine(pointAt(openingStart), pointAt(openingEnd), normal, 0.38, this.room.doors.some((door) => door.id === opening.id) ? 'door' : 'window');
        openingGroup.dataset.dimensionOpeningId = opening.id;
        dimensions.append(openingGroup);
        cursor = openingEnd;
      });
      if (cursor < length) {
        const segment = this.buildDimensionLine(pointAt(cursor), wall.end, normal, 0.38, 'right');
        segment.dataset.dimensionWallId = wall.id;
        dimensions.append(segment);
      }
      this.svg.append(dimensions);
    }

    for (const wall of this.room.walls) {
      if (dimensionedWallIds.has(wall.id)) continue;
      const normal = this.outwardDimensionNormal(wall.start, wall.end);
      const dimensions = svgElement('g', 'editor-wall-dimensions');
      dimensions.dataset.wallId = wall.id;
      const overall = this.buildDimensionLine(wall.start, wall.end, normal, 0.38, 'overall');
      overall.dataset.dimensionWallId = wall.id;
      dimensions.append(overall);
      this.svg.append(dimensions);
    }
    this.hideOverlappingDimensionLabels();
  }

  private hideOverlappingDimensionLabels(): void {
    const labels = [...this.svg.querySelectorAll<SVGTextElement>('.editor-dimension')]
      .filter((label) => label.style.visibility !== 'hidden')
      .map((label) => {
        const fontSize = Number.parseFloat(label.style.fontSize);
        const angle = Number(label.getAttribute('transform')?.match(/^rotate\(([-\d.]+)/)?.[1] ?? 0) * Math.PI / 180;
        const halfTextWidth = label.textContent!.length * fontSize * 0.52 / 2;
        const halfTextHeight = fontSize / 2;
        const halfWidth = Math.abs(Math.cos(angle)) * halfTextWidth + Math.abs(Math.sin(angle)) * halfTextHeight;
        const halfHeight = Math.abs(Math.sin(angle)) * halfTextWidth + Math.abs(Math.cos(angle)) * halfTextHeight;
        const group = label.closest<SVGGElement>('.editor-dimension-group');
        return {
          label,
          x: Number(label.getAttribute('x')),
          y: Number(label.getAttribute('y')),
          halfWidth,
          halfHeight,
          priority: group?.dataset.dimensionPart === 'overall' ? 1 : 0,
        };
      })
      .sort((left, right) => right.priority - left.priority || right.halfWidth - left.halfWidth);
    const visible: typeof labels = [];
    for (const candidate of labels) {
      const overlaps = visible.some((other) =>
        Math.abs(candidate.x - other.x) < candidate.halfWidth + other.halfWidth + 0.03
        && Math.abs(candidate.y - other.y) < candidate.halfHeight + other.halfHeight + 0.03,
      );
      if (overlaps) candidate.label.style.visibility = 'hidden';
      else visible.push(candidate);
    }
  }

  private outwardDimensionNormal(start: Point, end: Point): Point {
    const length = distanceBetween(start, end) || 1;
    let normal = { xMeters: -(end.yMeters - start.yMeters) / length, yMeters: (end.xMeters - start.xMeters) / length };
    if (this.room.points.length) {
      const center = this.room.points.reduce((sum, point) => ({ xMeters: sum.xMeters + point.xMeters / this.room.points.length, yMeters: sum.yMeters + point.yMeters / this.room.points.length }), { xMeters: 0, yMeters: 0 });
      const midpoint = { xMeters: (start.xMeters + end.xMeters) / 2, yMeters: (start.yMeters + end.yMeters) / 2 };
      const towardCenter = (center.xMeters - midpoint.xMeters) * normal.xMeters + (center.yMeters - midpoint.yMeters) * normal.yMeters;
      if (towardCenter > 0) normal = { xMeters: -normal.xMeters, yMeters: -normal.yMeters };
    }
    return normal;
  }

  private buildDimensionLine(start: Point, end: Point, normal: Point, offset: number, part: string): SVGGElement {
    const length = distanceBetween(start, end);
    const group = svgElement('g', 'editor-dimension-group');
    group.dataset.dimensionPart = part;
    group.dataset.valueMeters = String(length);
    group.style.pointerEvents = 'all';
    if (length <= 1e-9) return group;

    const axis = { xMeters: (end.xMeters - start.xMeters) / length, yMeters: (end.yMeters - start.yMeters) / length };
    const dimensionStart = { xMeters: start.xMeters + normal.xMeters * offset, yMeters: start.yMeters + normal.yMeters * offset };
    const dimensionEnd = { xMeters: end.xMeters + normal.xMeters * offset, yMeters: end.yMeters + normal.yMeters * offset };
    const addLine = (from: Point, to: Point, className: string) => {
      const hit = svgElement('line', 'editor-dimension-hit');
      hit.setAttribute('x1', String(from.xMeters));
      hit.setAttribute('y1', String(from.yMeters));
      hit.setAttribute('x2', String(to.xMeters));
      hit.setAttribute('y2', String(to.yMeters));
      group.append(hit);
      const line = svgElement('line', className);
      line.setAttribute('x1', String(from.xMeters));
      line.setAttribute('y1', String(from.yMeters));
      line.setAttribute('x2', String(to.xMeters));
      line.setAttribute('y2', String(to.yMeters));
      group.append(line);
    };
    addLine(start, dimensionStart, 'editor-dimension-extension');
    addLine(end, dimensionEnd, 'editor-dimension-extension');
    addLine(dimensionStart, dimensionEnd, 'editor-dimension-line');
    const tick = 0.055;
    addLine({ xMeters: dimensionStart.xMeters - normal.xMeters * tick, yMeters: dimensionStart.yMeters - normal.yMeters * tick }, { xMeters: dimensionStart.xMeters + normal.xMeters * tick, yMeters: dimensionStart.yMeters + normal.yMeters * tick }, 'editor-dimension-tick');
    addLine({ xMeters: dimensionEnd.xMeters - normal.xMeters * tick, yMeters: dimensionEnd.yMeters - normal.yMeters * tick }, { xMeters: dimensionEnd.xMeters + normal.xMeters * tick, yMeters: dimensionEnd.yMeters + normal.yMeters * tick }, 'editor-dimension-tick');
    const label = svgElement('text', 'editor-dimension');
    const midpoint = { xMeters: (dimensionStart.xMeters + dimensionEnd.xMeters) / 2 + normal.xMeters * 0.07, yMeters: (dimensionStart.yMeters + dimensionEnd.yMeters) / 2 + normal.yMeters * 0.07 };
    let angle = Math.atan2(axis.yMeters, axis.xMeters) * 180 / Math.PI;
    if (angle > 90) angle -= 180;
    if (angle < -90) angle += 180;
    label.setAttribute('x', String(midpoint.xMeters));
    label.setAttribute('y', String(midpoint.yMeters));
    label.setAttribute('transform', `rotate(${angle} ${midpoint.xMeters} ${midpoint.yMeters})`);
    label.textContent = formatLength(length, this.units);
    const fontSize = Math.min(0.28, length * 0.85 / (label.textContent.length * 0.52));
    if (fontSize < 0.12) label.style.visibility = 'hidden';
    else label.style.fontSize = `${fontSize}px`;
    group.append(label);
    return group;
  }

  private buildObject(object: RoomObject): SVGElement[] {
    if (object.xMeters === undefined || object.yMeters === undefined) return [];
    const rect = svgElement('rect', 'editor-object');
    rect.setAttribute('x', String(object.xMeters));
    rect.setAttribute('y', String(object.yMeters));
    rect.setAttribute('width', String(object.widthMeters));
    rect.setAttribute('height', String(object.depthMeters));
    rect.dataset.objectId = object.id;
    const elevation = object.wallMount ? wallElevation(this.room, object.wallMount.wallId) : null;
    const angle = elevation ? Math.atan2(elevation.axis.yMeters, elevation.axis.xMeters) : object.rotationRadians ?? 0;
    if (angle) rect.setAttribute('transform', `rotate(${angle * 180 / Math.PI} ${object.xMeters} ${object.yMeters})`);
    if (this.selection?.type === 'object' && this.selection.id === object.id) rect.classList.add('is-selected');
    const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
    title.textContent = object.name;
    rect.append(title);
    if (Math.min(object.widthMeters, object.depthMeters) < 0.35) {
      const marker = svgElement('line', 'editor-object-marker');
      const centerX = String(object.xMeters + object.widthMeters / 2);
      const centerY = String(object.yMeters + object.depthMeters / 2);
      marker.setAttribute('x1', centerX);
      marker.setAttribute('x2', centerX);
      marker.setAttribute('y1', centerY);
      marker.setAttribute('y2', centerY);
      if (angle) marker.setAttribute('transform', rect.getAttribute('transform')!);
      marker.dataset.objectId = object.id;
      marker.append(title.cloneNode(true));
      if (this.selection?.type === 'object' && this.selection.id === object.id) marker.classList.add('is-selected');
      if (!this.canEditSelection({ type: 'object', id: object.id })) {
        marker.style.pointerEvents = 'none';
        rect.style.pointerEvents = 'none';
      }
      return [marker, rect];
    }
    const width = svgElement('text', 'editor-dimension');
    width.setAttribute('x', String(object.xMeters + object.widthMeters / 2));
    width.setAttribute('y', String(object.yMeters - 0.12));
    width.textContent = formatLength(object.widthMeters, this.units);
    const depth = svgElement('text', 'editor-dimension');
    depth.setAttribute('x', String(object.xMeters + object.widthMeters + 0.12));
    depth.setAttribute('y', String(object.yMeters + object.depthMeters / 2));
    depth.style.textAnchor = 'start';
    depth.textContent = formatLength(object.depthMeters, this.units);
    const label = svgElement('text', 'editor-dimension');
    label.setAttribute('x', String(object.xMeters + object.widthMeters / 2));
    label.setAttribute('y', String(object.yMeters + object.depthMeters / 2 + 0.1));
    label.textContent = object.name;
    for (const item of [width, depth, label]) item.dataset.objectId = object.id;
    if (!this.canEditSelection({ type: 'object', id: object.id })) {
      for (const item of [rect, width, depth, label]) item.style.pointerEvents = 'none';
    }
    return [rect, width, depth, label];
  }

  private buildOpening(opening: Door | Window, type: 'door' | 'window'): SVGElement {
    const leftWall = this.room.walls.find((candidate) => candidate.id === opening.wallId);
    if (!leftWall) return svgElement('g', 'editor-opening-missing');
    const rightWall = opening.rightWallId ? this.room.walls.find((candidate) => candidate.id === opening.rightWallId) : undefined;
    const wallEnd = rightWall?.end ?? leftWall.end;
    const wallLength = distanceBetween(leftWall.start, wallEnd);
    const angle = Math.atan2(wallEnd.yMeters - leftWall.start.yMeters, wallEnd.xMeters - leftWall.start.xMeters);
    const offset = rightWall ? distanceBetween(leftWall.start, leftWall.end) : opening.offsetMeters;
    const start = rightWall ? structuredClone(leftWall.end) : { xMeters: leftWall.start.xMeters + Math.cos(angle) * offset, yMeters: leftWall.start.yMeters + Math.sin(angle) * offset };
    const end = rightWall ? structuredClone(rightWall.start) : { xMeters: start.xMeters + Math.cos(angle) * Math.min(opening.widthMeters, wallLength), yMeters: start.yMeters + Math.sin(angle) * Math.min(opening.widthMeters, wallLength) };
    const line = svgElement('line', `editor-opening editor-${type}`);
    line.setAttribute('x1', String(start.xMeters));
    line.setAttribute('y1', String(start.yMeters));
    line.setAttribute('x2', String(end.xMeters));
    line.setAttribute('y2', String(end.yMeters));
    line.dataset.openingId = opening.id;
    line.dataset.openingType = type;
    if (this.layer && this.layer !== 'builder') line.style.pointerEvents = 'none';
    if (this.selection?.id === opening.id && this.selection.type === type) line.classList.add('is-selected');
    return line;
  }

  private buildGrid(): SVGElement {
    const group = svgElement('g', 'editor-grid');
    const spacing = 1;
    for (let x = Math.floor(this.viewBox.x); x <= this.viewBox.x + this.viewBox.width; x += spacing) {
      group.append(gridLine(x, this.viewBox.y, x, this.viewBox.y + this.viewBox.height, 'minor'));
    }
    for (let y = Math.floor(this.viewBox.y); y <= this.viewBox.y + this.viewBox.height; y += spacing) {
      group.append(gridLine(this.viewBox.x, y, this.viewBox.x + this.viewBox.width, y, 'minor'));
    }
    return group;
  }

  private pointMarker(point: Point): SVGElement {
    const marker = svgElement('circle', 'editor-point');
    marker.setAttribute('cx', String(point.xMeters));
    marker.setAttribute('cy', String(point.yMeters));
    marker.setAttribute('r', String(Math.max(0.08, this.viewBox.width / 150)));
    return marker;
  }

  private renderTools(): void {
    this.controls.replaceChildren();
    const tools: Array<[EditorTool, string]> = [['select', 'Select'], ['wall', 'Wall'], ['room', 'Room'], ['door', 'Door'], ['window', 'Window'], ['object', 'Object'], ['measure', 'Measure']];
    const shortcuts: Record<EditorTool, string> = { select: 'V', wall: 'W', room: 'R', door: 'D', window: 'N', object: 'O', measure: 'M' };
    for (const [tool, label] of tools) {
      if (!this.allowedTools().includes(tool)) continue;
      const button = this.actionButton(label, `${label} tool`, () => this.setTool(tool), this.tool === tool);
      button.setAttribute('aria-pressed', String(this.tool === tool));
      button.setAttribute('aria-keyshortcuts', shortcuts[tool]);
      this.controls.append(button);
    }
    const undo = this.actionButton('Undo', 'Undo last edit', () => this.undo());
    const redo = this.actionButton('Redo', 'Redo last edit', () => this.redo());
    const paste = this.actionButton('Paste', 'Paste copied wall', () => this.pasteSelection());
    undo.disabled = this.undoStack.length === 0;
    redo.disabled = this.redoStack.length === 0;
    paste.disabled = !this.canPaste();
    this.controls.append(undo, redo);
    if (!this.layer || this.layer === 'builder') this.controls.append(paste);
    if (this.tool === 'room' && this.drawingPoints.length >= 3) {
      this.controls.append(this.actionButton('Finish room', 'Complete room outline', () => this.finishRoom()));
    }
  }

  private allowedTools(): EditorTool[] {
    if (this.view !== 'floor') return this.layer === 'technician' || !this.layer ? ['select', 'object', 'measure'] : ['select', 'measure'];
    if (!this.layer) return ['select', 'wall', 'room', 'door', 'window', 'object', 'measure'];
    if (this.layer === 'builder') return ['select', 'wall', 'room', 'door', 'window', 'measure'];
    return ['select', 'object', 'measure'];
  }

  private canEditSelection(selection: NonNullable<EditorSelection>): boolean {
    if (!this.layer) return true;
    if (selection.type !== 'object') return this.layer === 'builder';
    const object = this.room.objects.find((candidate) => candidate.id === selection.id);
    return !!object && (object.layer ?? 'designer') === this.layer;
  }

  private pointerWorld(event: PointerEvent): Point {
    const svgPoint = this.svg.createSVGPoint();
    svgPoint.x = event.clientX;
    svgPoint.y = event.clientY;
    const matrix = this.svg.getScreenCTM();
    const transformed = matrix ? svgPoint.matrixTransform(matrix.inverse()) : svgPoint;
    return { xMeters: transformed.x, yMeters: transformed.y };
  }

  private updateViewBox(): void {
    this.svg.setAttribute('viewBox', `${this.viewBox.x} ${this.viewBox.y} ${this.viewBox.width} ${this.viewBox.height}`);
  }

  private zoomAtCenter(factor: number): void {
    const center = { x: this.viewBox.x + this.viewBox.width / 2, y: this.viewBox.y + this.viewBox.height / 2 };
    this.viewBox.width /= factor;
    this.viewBox.height /= factor;
    this.viewBox.x = center.x - this.viewBox.width / 2;
    this.viewBox.y = center.y - this.viewBox.height / 2;
    this.updateViewBox();
  }

  private fitDrawing(): void {
    if (this.view !== 'floor') {
      const elevation = wallElevation(this.room, this.view);
      if (elevation) {
        this.viewBox = { x: -0.3, y: -roomHeight(this.room) - 0.3, width: elevation.length + 0.6, height: roomHeight(this.room) + 0.6 };
        this.render();
        return;
      }
      this.view = 'floor';
    }
    const objectCorners = this.room.objects.flatMap((object) => {
      if (object.xMeters === undefined || object.yMeters === undefined) return [];
      const elevation = object.wallMount ? wallElevation(this.room, object.wallMount.wallId) : null;
      const angle = elevation ? Math.atan2(elevation.axis.yMeters, elevation.axis.xMeters) : object.rotationRadians ?? 0;
      return [[0, 0], [object.widthMeters, 0], [0, object.depthMeters], [object.widthMeters, object.depthMeters]].map(([width, depth]) => ({
        xMeters: object.xMeters! + width * Math.cos(angle) - depth * Math.sin(angle),
        yMeters: object.yMeters! + width * Math.sin(angle) + depth * Math.cos(angle),
      }));
    });
    const points = [...this.room.points, ...this.room.walls.flatMap((wall) => [wall.start, wall.end]), ...objectCorners];
    if (!points.length) {
      this.viewBox = { x: -1, y: -1, width: 14, height: 11 };
    } else {
      const minX = Math.min(...points.map((point) => point.xMeters));
      const maxX = Math.max(...points.map((point) => point.xMeters));
      const minY = Math.min(...points.map((point) => point.yMeters));
      const maxY = Math.max(...points.map((point) => point.yMeters));
      const width = Math.max(2, maxX - minX + 2);
      const height = Math.max(2, maxY - minY + 2);
      this.viewBox = { x: minX - 1, y: minY - 1, width, height };
    }
    this.render();
  }

  private fitSelection(): void {
    const wall = this.selectedWall();
    if (!wall) return this.fitDrawing();
    const width = Math.max(2, Math.abs(wall.end.xMeters - wall.start.xMeters) + 2);
    const height = Math.max(2, Math.abs(wall.end.yMeters - wall.start.yMeters) + 2);
    this.viewBox = {
      x: Math.min(wall.start.xMeters, wall.end.xMeters) - 1,
      y: Math.min(wall.start.yMeters, wall.end.yMeters) - 1,
      width,
      height,
    };
    this.updateViewBox();
  }
}

function svgElement<K extends keyof SVGElementTagNameMap>(tag: K, className: string): SVGElementTagNameMap[K] {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  element.classList.add(...className.split(' '));
  return element;
}

function gridLine(x1: number, y1: number, x2: number, y2: number, className: string): SVGLineElement {
  const line = svgElement('line', `grid-line ${className}`);
  line.setAttribute('x1', String(x1));
  line.setAttribute('y1', String(y1));
  line.setAttribute('x2', String(x2));
  line.setAttribute('y2', String(y2));
  return line;
}

function rotatePoint(point: Point, center: Point): Point {
  const x = point.xMeters - center.xMeters;
  const y = point.yMeters - center.yMeters;
  return { xMeters: center.xMeters - y, yMeters: center.yMeters + x };
}

function toolHint(tool: EditorTool, roomPointCount: number): string {
  return {
    select: 'Click or tap an item to select it. Drag empty space to pan.',
    wall: 'Click or tap the start and end points, or drag with a mouse.',
    room: roomPointCount ? `${roomPointCount} room vertices · select the first point or Finish room` : 'Click or tap each corner, then select the first point. With a mouse, drag to draw a rectangle.',
    door: 'Click or tap a wall to place a door.',
    window: 'Click or tap a wall to place a window.',
    object: 'Click or tap two opposite corners to draw an object.',
    measure: 'Click or tap a wall or object to enter its measured size.',
  }[tool];
}
