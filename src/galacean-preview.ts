import {
  Animator,
  AssetType,
  BoundingBox,
  Color,
  DirectLight,
  Entity,
  GLTFResource,
  MeshRenderer,
  ModelMesh,
  Renderer,
  SkinnedMeshRenderer,
  Vector3,
  WebGLEngine,
  Camera,
} from "@galacean/engine";

export interface BlendShapeControl {
  name: string;
  applyWeight: (value: number) => void;
  reset: () => void;
}

export interface PreviewLoadReport {
  animations: string[];
  blendShapes: BlendShapeControl[];
  rendererCount: number;
}

export class GalaceanPreview {
  private engine: WebGLEngine | null = null;
  private cameraEntity: Entity | null = null;
  private camera: Camera | null = null;
  private currentRoot: Entity | null = null;
  private currentBlobUrl: string | null = null;
  private loadSeq = 0;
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
  private activeClip = "";
  private isPlaying = true;
  private cleanupOrbit: (() => void) | null = null;

  constructor(private readonly canvas: HTMLCanvasElement) {}

  async init(): Promise<void> {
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
    cam.nearClipPlane = 0.05;
    cam.farClipPlane = 2000;

    this.engine = engine;
    this.cameraEntity = camEntity;
    this.camera = cam;
    this.updateCameraTransform();
    this.attachOrbitControls();

    this.resizeObserver = new ResizeObserver(() => {
      this.engine?.canvas.resizeByClientSize();
    });
    this.resizeObserver.observe(this.canvas);

    engine.run();
  }

  async loadGLB(glbBytes: Uint8Array): Promise<PreviewLoadReport> {
    await this.init();
    const engine = this.engine!;
    const seq = ++this.loadSeq;

    const copy = new Uint8Array(glbBytes.byteLength);
    copy.set(glbBytes);
    const blobUrl = URL.createObjectURL(new Blob([copy], { type: "model/gltf-binary" }));

    let resource: GLTFResource | null = null;
    try {
      // Galacean 1.1.0-beta.17 checks file extension on URL to choose GLB vs JSON parser.
      resource = await engine.resourceManager.load<GLTFResource>({
        url: `${blobUrl}#.glb`,
        type: AssetType.GLTF,
      });

      if (seq !== this.loadSeq) {
        resource.defaultSceneRoot?.destroy();
        URL.revokeObjectURL(blobUrl);
        throw new Error("Superseded by newer preview load");
      }

      this.clearCurrentModel();
      this.currentBlobUrl = blobUrl;

      const rootEntity = resource.defaultSceneRoot;
      const sceneRoot = engine.sceneManager.activeScene.getRootEntity(0) ?? engine.sceneManager.activeScene.createRootEntity("PreviewScene");
      sceneRoot.addChild(rootEntity);
      this.currentRoot = rootEntity;

      const rendererCount = this.frameCameraToModel(rootEntity);
      const { animations, animator } = this.inspectAnimations(rootEntity);
      this.activeAnimator = animator;
      this.activeClip = animations[0] ?? "";
      this.isPlaying = true;
      if (this.activeAnimator && this.activeClip) {
        this.activeAnimator.speed = 1;
        this.activeAnimator.play(this.activeClip, 0, 0);
      }

      const blendShapes = this.inspectBlendShapes(rootEntity);
      return {
        animations,
        blendShapes,
        rendererCount,
      };
    } catch (err) {
      if (!this.currentBlobUrl || this.currentBlobUrl !== blobUrl) {
        URL.revokeObjectURL(blobUrl);
      }
      throw err;
    }
  }

  playClip(clipName: string): void {
    if (!this.activeAnimator || !clipName) return;
    this.activeClip = clipName;
    this.isPlaying = true;
    this.activeAnimator.speed = 1;
    this.activeAnimator.play(clipName, 0, 0);
  }

  setPaused(paused: boolean): void {
    this.isPlaying = !paused;
    if (this.activeAnimator) {
      this.activeAnimator.speed = paused ? 0 : 1;
    }
  }

  getPaused(): boolean {
    return !this.isPlaying;
  }

  resetCamera(): void {
    this.target.copyFrom(this.defaultTarget);
    this.radius = this.defaultRadius;
    this.theta = this.defaultTheta;
    this.phi = this.defaultPhi;
    this.updateCameraTransform();
  }

  dispose(): void {
    this.clearCurrentModel();
    this.cleanupOrbit?.();
    this.cleanupOrbit = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.engine?.destroy();
    this.engine = null;
  }

  private clearCurrentModel(): void {
    this.activeAnimator = null;
    this.activeClip = "";
    if (this.currentRoot) {
      this.currentRoot.destroy();
      this.currentRoot = null;
    }
    this.engine?.resourceManager.gc();
    if (this.currentBlobUrl) {
      URL.revokeObjectURL(this.currentBlobUrl);
      this.currentBlobUrl = null;
    }
  }

  private frameCameraToModel(rootEntity: Entity): number {
    const renderers: Renderer[] = [];
    rootEntity.getComponentsIncludeChildren(Renderer, renderers);

    const bounds = new BoundingBox(new Vector3(-0.5, 0, -0.5), new Vector3(0.5, 1.5, 0.5));
    let hasBounds = false;
    for (const r of renderers) {
      if (!(r instanceof MeshRenderer) && !(r instanceof SkinnedMeshRenderer)) {
        continue;
      }
      const rb = r.bounds;
      if (!Number.isFinite(rb.min.x) || !Number.isFinite(rb.max.x)) continue;
      if (!hasBounds) {
        bounds.min.copyFrom(rb.min);
        bounds.max.copyFrom(rb.max);
        hasBounds = true;
      } else {
        BoundingBox.merge(bounds, rb, bounds);
      }
    }

    const center = new Vector3();
    const extent = new Vector3();
    bounds.getCenter(center);
    bounds.getExtent(extent);
    const diag = Math.max(extent.length() * 2, 0.1);

    this.defaultTarget.copyFrom(center);
    this.defaultRadius = Math.max(diag * 1.45, 0.4);
    if (this.camera) {
      this.camera.nearClipPlane = Math.max(this.defaultRadius * 0.005, 0.01);
      this.camera.farClipPlane = Math.max(this.defaultRadius * 80, 1000);
    }
    this.resetCamera();
    return renderers.length;
  }

  private inspectAnimations(rootEntity: Entity): { animations: string[]; animator: Animator | null } {
    const animators: Animator[] = [];
    rootEntity.getComponentsIncludeChildren(Animator, animators);
    const animator = animators[0] ?? null;
    if (!animator?.animatorController) {
      return { animations: [], animator };
    }
    const animations: string[] = [];
    for (const layer of animator.animatorController.layers) {
      const states = layer.stateMachine?.states ?? [];
      for (const st of states) {
        if (st.name && !animations.includes(st.name)) {
          animations.push(st.name);
        }
      }
    }
    return { animations, animator };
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
        applyWeight: (value: number) => {
          for (const item of targets) {
            const weights = item.renderer.blendShapeWeights;
            if (weights && item.index < weights.length) {
              weights[item.index] = value;
            }
          }
        },
        reset: () => {
          for (const item of targets) {
            const weights = item.renderer.blendShapeWeights;
            if (weights && item.index < weights.length) {
              weights[item.index] = 0;
            }
          }
        },
      });
    }
    return controls;
  }

  private updateCameraTransform(): void {
    if (!this.cameraEntity) return;
    const sinPhi = Math.sin(this.phi);
    const x = this.target.x + this.radius * sinPhi * Math.sin(this.theta);
    const y = this.target.y + this.radius * Math.cos(this.phi);
    const z = this.target.z + this.radius * sinPhi * Math.cos(this.theta);
    this.cameraEntity.transform.setPosition(x, y, z);
    this.cameraEntity.transform.lookAt(this.target);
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
      const minR = Math.max(this.defaultRadius * 0.08, 0.05);
      const maxR = Math.max(this.defaultRadius * 12, 50);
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
