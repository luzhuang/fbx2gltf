import {
  Animator,
  AssetType,
  BlinnPhongMaterial,
  BoundingBox,
  Color,
  DirectLight,
  Entity,
  GLTFResource,
  MeshRenderer,
  ModelMesh,
  SkinnedMeshRenderer,
  Vector3,
  WebGLEngine,
  Camera,
} from "@galacean/engine";

export interface BlendShapeControl {
  name: string;
  applyWeight: (value: number) => void;
  initialWeight: number;
}

interface PreviewLoadReport {
  animations: string[];
  blendShapes: BlendShapeControl[];
  rendererCount: number;
}

export class GalaceanPreview {
  private engine: WebGLEngine | null = null;
  private camera: Camera | null = null;
  private current: { resource: GLTFResource; blobUrl: string } | null = null;
  private resizeObserver: ResizeObserver | null = null;

  // Spherical orbit camera state
  private target = new Vector3(0, 0.8, 0);
  private defaultTarget = new Vector3(0, 0.8, 0);
  private radius = 3.2;
  private defaultRadius = 3.2;
  private theta = 0.45;
  private phi = 1.22;
  private readonly defaultTheta = 0.45;
  private readonly defaultPhi = 1.22;

  private activeAnimator: Animator | null = null;
  private cleanupOrbit: (() => void) | null = null;

  constructor(private readonly canvas: HTMLCanvasElement) {}

  private async init(): Promise<void> {
    if (this.engine) return;
    const engine = await WebGLEngine.create({
      canvas: this.canvas,
      graphicDeviceOptions: { antialias: true, alpha: false },
    });
    engine.canvas.resizeByClientSize();

    const scene = engine.sceneManager.activeScene;
    scene.background.solidColor = new Color(0.08, 0.1, 0.14, 1);
    scene.ambientLight.diffuseSolidColor = new Color(0.32, 0.35, 0.42, 1);

    const root = scene.createRootEntity("PreviewScene");

    const keyLightEntity = root.createChild("KeyLight");
    keyLightEntity.transform.setRotation(-42, 35, 0);
    const keyLight = keyLightEntity.addComponent(DirectLight);
    keyLight.intensity = 1.35;
    keyLight.color = new Color(1, 0.98, 0.95, 1);

    const fillLightEntity = root.createChild("FillLight");
    fillLightEntity.transform.setRotation(25, -140, 0);
    const fillLight = fillLightEntity.addComponent(DirectLight);
    fillLight.intensity = 0.55;
    fillLight.color = new Color(0.75, 0.85, 1, 1);

    const camEntity = root.createChild("PreviewCamera");
    const cam = camEntity.addComponent(Camera);

    this.engine = engine;
    this.camera = cam;
    this.updateCameraTransform();
    this.attachOrbitControls();

    this.resizeObserver = new ResizeObserver(() => {
      const oldAspect = cam.aspectRatio;
      engine.canvas.resizeByClientSize();
      if (this.current && oldAspect !== cam.aspectRatio) {
        const ratio = this.fitFactor(cam.aspectRatio) / this.fitFactor(oldAspect);
        this.defaultRadius *= ratio;
        this.radius *= ratio;
        this.updateCameraTransform();
      }
    });
    this.resizeObserver.observe(this.canvas);

    engine.pause();
  }

  async loadGLB(glbBytes: Uint8Array): Promise<PreviewLoadReport> {
    await this.init();
    const engine = this.engine!;
    const blobUrl = URL.createObjectURL(new Blob([glbBytes as BlobPart], { type: "model/gltf-binary" }));
    try {
      // Galacean 1.1 selects its binary parser by URL suffix.
      const resource = await engine.resourceManager.load<GLTFResource>({
        url: `${blobUrl}#.glb`,
        type: AssetType.GLTF,
      });
      this.current = { resource, blobUrl };
      const root = resource.defaultSceneRoot;
      engine.sceneManager.activeScene.addRootEntity(root);
      const rendererCount = this.frameCameraToModel(root);
      this.activeAnimator = root.getComponent(Animator);
      const states = this.activeAnimator?.animatorController?.layers[0].stateMachine.states ?? [];
      const animations = states.map((state) => state.name);
      if (animations.length) this.playClip(animations[0]);
      const blendShapes = this.inspectBlendShapes(root);
      engine.resume();
      return { animations, blendShapes, rendererCount };
    } catch (err) {
      if (this.current) this.clear();
      else {
        URL.revokeObjectURL(blobUrl);
        engine.resourceManager.gc();
      }
      throw err;
    }
  }

  playClip(clipName: string): void {
    if (!this.activeAnimator) return;
    this.activeAnimator.speed = 1;
    this.activeAnimator.play(clipName, 0, 0);
  }

  setPaused(paused: boolean): void {
    if (this.activeAnimator) this.activeAnimator.speed = paused ? 0 : 1;
  }

  getPaused(): boolean {
    return this.activeAnimator?.speed === 0;
  }

  resetCamera(): void {
    this.target.copyFrom(this.defaultTarget);
    this.radius = this.defaultRadius;
    this.theta = this.defaultTheta;
    this.phi = this.defaultPhi;
    this.updateCameraTransform();
  }

  dispose(): void {
    this.clear();
    this.cleanupOrbit?.();
    this.cleanupOrbit = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.engine?.destroy();
    this.camera = null;
    this.engine = null;
  }

  clear(): void {
    if (!this.current) return;
    const { resource, blobUrl } = this.current;
    this.current = null;
    this.activeAnimator = null;
    const engine = this.engine!;
    engine.pause();
    for (const root of resource.sceneRoots) root.destroy();
    engine.resourceManager.gc();
    URL.revokeObjectURL(blobUrl);
    engine.update();
  }

  private fitFactor(aspect: number): number {
    const halfFov = this.camera!.fieldOfView * Math.PI / 360;
    const halfAngle = Math.atan(Math.tan(halfFov) * Math.min(1, aspect));
    return 1.1 / Math.sin(halfAngle);
  }

  private frameCameraToModel(root: Entity): number {
    const renderers: MeshRenderer[] = [];
    root.getComponentsIncludeChildren(MeshRenderer, renderers);
    if (!renderers.length) throw new Error("默认场景没有可预览的网格");

    // The 1.1 loader caches a single BlinnPhongMaterial for primitives
    // without a material. It reuses that instance even after scene GC.
    for (const renderer of renderers) {
      const material = renderer.getMaterial();
      if (material instanceof BlinnPhongMaterial) material.isGCIgnored = true;
    }
    const bounds = renderers[0].bounds.clone();
    for (let i = 1; i < renderers.length; i++) BoundingBox.merge(bounds, renderers[i].bounds, bounds);
    bounds.getCenter(this.defaultTarget);
    const extent = new Vector3();
    bounds.getExtent(extent);
    this.defaultRadius = (extent.length() || 1) * this.fitFactor(this.camera!.aspectRatio);
    this.resetCamera();
    return renderers.length;
  }

  private inspectBlendShapes(rootEntity: Entity): BlendShapeControl[] {
    const skRenderers: SkinnedMeshRenderer[] = [];
    rootEntity.getComponentsIncludeChildren(SkinnedMeshRenderer, skRenderers);

    const grouped = new Map<string, Array<{ renderer: SkinnedMeshRenderer; index: number }>>();
    for (const sk of skRenderers) {
      const shapes = sk.mesh instanceof ModelMesh ? sk.mesh.blendShapes : [];
      for (let i = 0; i < shapes.length; i++) {
        const name = shapes[i].name || `blendShape${i}`;
        let list = grouped.get(name);
        if (!list) {
          list = [];
          grouped.set(name, list);
        }
        list.push({ renderer: sk, index: i });
      }
    }

    const controls: BlendShapeControl[] = [];
    for (const [name, targets] of grouped) {
      controls.push({
        name,
        initialWeight: targets[0].renderer.blendShapeWeights[targets[0].index],
        applyWeight: (value: number) => {
          for (const item of targets) {
            const weights = item.renderer.blendShapeWeights;
            if (weights && item.index < weights.length) {
              weights[item.index] = value;
            }
          }
        },
      });
    }
    return controls;
  }

  private updateCameraTransform(): void {
    if (!this.camera) return;
    this.camera.nearClipPlane = this.radius * 0.005;
    this.camera.farClipPlane = this.defaultRadius * 80;
    const sinPhi = Math.sin(this.phi);
    const x = this.target.x + this.radius * sinPhi * Math.sin(this.theta);
    const y = this.target.y + this.radius * Math.cos(this.phi);
    const z = this.target.z + this.radius * sinPhi * Math.cos(this.theta);
    this.camera.entity.transform.setPosition(x, y, z);
    this.camera.entity.transform.lookAt(this.target);
  }

  private attachOrbitControls(): void {
    const canvas = this.canvas;
    let mode: "none" | "orbit" | "pan" = "none";
    let lastX = 0;
    let lastY = 0;

    const onPointerDown = (e: PointerEvent) => {
      canvas.setPointerCapture(e.pointerId);
      lastX = e.clientX;
      lastY = e.clientY;
      mode = e.button === 2 || e.button === 1 || e.shiftKey ? "pan" : "orbit";
    };

    const onPointerMove = (e: PointerEvent) => {
      if (mode === "none") return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;

      if (mode === "orbit") {
        this.theta -= dx * 0.008;
        this.phi = Math.min(Math.PI - 0.06, Math.max(0.06, this.phi - dy * 0.008));
      } else {
        const panScale = this.radius * 0.0018;
        const rightX = Math.cos(this.theta);
        const rightZ = -Math.sin(this.theta);
        this.target.x -= dx * panScale * rightX;
        this.target.z -= dx * panScale * rightZ;
        this.target.y += dy * panScale;
      }
      this.updateCameraTransform();
    };

    const onPointerUp = (e: PointerEvent) => {
      if (canvas.hasPointerCapture(e.pointerId)) {
        canvas.releasePointerCapture(e.pointerId);
      }
      mode = "none";
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = Math.exp(e.deltaY * 0.0012);
      const minR = this.defaultRadius * 0.08;
      const maxR = this.defaultRadius * 12;
      this.radius = Math.min(maxR, Math.max(minR, this.radius * factor));
      this.updateCameraTransform();
    };

    const onContextMenu = (e: MouseEvent) => e.preventDefault();

    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", onPointerUp);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("contextmenu", onContextMenu);

    this.cleanupOrbit = () => {
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerUp);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("contextmenu", onContextMenu);
    };
  }
}
