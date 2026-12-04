import * as THREE from "three";
import { FBXLoader } from "three/examples/jsm/loaders/FBXLoader.js";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";
import { fixGLB, type GLBOutput } from "./glb-fix";

const MATERIAL_TEXTURE_SLOTS = [
  "map",
  "normalMap",
  "roughnessMap",
  "metalnessMap",
  "aoMap",
  "emissiveMap",
  "alphaMap",
  "bumpMap",
  "specularMap",
  "lightMap",
] as const;

export interface ConvertFBXResult extends GLBOutput {
  warnings: string[];
}

function extractBasenameLower(rawUrl: string): string {
  const clean = rawUrl.split("?")[0].split("#")[0].replace(/\\/g, "/");
  const idx = clean.lastIndexOf("/");
  return (idx >= 0 ? clean.slice(idx + 1) : clean).toLowerCase();
}

/**
 * Convert an FBX binary buffer in-memory to a Galacean-compatible GLB buffer.
 * Companion textures (matched by lowercase basename) are bound via Blob URLs;
 * missing external texture paths are safely cleared before export so GLTFExporter never aborts.
 */
export async function convertFBXBytes(
  fbxBytes: Uint8Array,
  textureFiles?: Map<string, Blob | Uint8Array>
): Promise<ConvertFBXResult> {
  const manager = new THREE.LoadingManager();
  const createdBlobUrls: string[] = [];
  const missingTextureNames = new Set<string>();
  const warnings: string[] = [];
  let requestedAssets = 0;
  let loadSettled = false;

  let settleDone: (() => void) | null = null;
  const allLoaded = new Promise<void>((resolve) => {
    settleDone = resolve;
  });

  manager.onLoad = () => {
    loadSettled = true;
    settleDone?.();
  };

  manager.setURLModifier((url) => {
    if (url.startsWith("data:") || url.startsWith("blob:")) {
      return url;
    }
    requestedAssets++;
    const base = extractBasenameLower(url);
    const matched = base ? textureFiles?.get(base) : undefined;
    if (matched) {
      const blob = matched instanceof Blob ? matched : new Blob([matched as unknown as BlobPart]);
      const blobUrl = URL.createObjectURL(blob);
      createdBlobUrls.push(blobUrl);
      return blobUrl;
    }
    if (base) {
      missingTextureNames.add(base);
    }
    // Avoid triggering HTTP 404 requests against GitHub Pages when a companion texture is omitted.
    return "data:application/octet-stream;base64,";
  });

  let group: THREE.Group | null = null;
  try {
    const ab = fbxBytes.buffer.slice(fbxBytes.byteOffset, fbxBytes.byteOffset + fbxBytes.byteLength) as ArrayBuffer;
    const loader = new FBXLoader(manager);
    group = loader.parse(ab, "");

    if (requestedAssets > 0 && !loadSettled) {
      await Promise.race([
        allLoaded,
        new Promise<void>((resolve) => setTimeout(resolve, 4000)),
      ]);
    }

    stripInvalidMaterialTextures(group);

    if (missingTextureNames.size > 0) {
      warnings.push(`未附带外部贴图，已跳过: ${Array.from(missingTextureNames).join(", ")}`);
    }

    const exporter = new GLTFExporter();
    const glbBuffer = await exporter.parseAsync(group, {
      binary: true,
      animations: group.animations ?? [],
    });

    if (!(glbBuffer instanceof ArrayBuffer)) {
      throw new Error("GLTFExporter did not return binary ArrayBuffer");
    }

    const fixed = fixGLB(new Uint8Array(glbBuffer));
    return { ...fixed, warnings };
  } finally {
    if (group) {
      disposeObject3D(group);
    }
    for (const u of createdBlobUrls) {
      URL.revokeObjectURL(u);
    }
  }
}

function stripInvalidMaterialTextures(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of materials) {
      if (!mat) continue;
      const matRecord = mat as unknown as Record<string, THREE.Texture | null | undefined>;
      for (const slot of MATERIAL_TEXTURE_SLOTS) {
        const tex = matRecord[slot];
        if (!tex) continue;
        const img = tex.image as { width?: number; data?: unknown } | undefined;
        if (!img || (!(typeof img.width === "number" && img.width > 0) && !img.data)) {
          tex.dispose();
          matRecord[slot] = null;
        }
      }
    }
  });
}

function disposeObject3D(root: THREE.Object3D): void {
  const disposedMats = new Set<THREE.Material>();
  const disposedTex = new Set<THREE.Texture>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    mesh.geometry?.dispose?.();
    if (!mesh.material) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of materials) {
      if (!mat || disposedMats.has(mat)) continue;
      disposedMats.add(mat);
      const matRecord = mat as unknown as Record<string, unknown>;
      for (const slot of MATERIAL_TEXTURE_SLOTS) {
        const tex = matRecord[slot];
        if (tex instanceof THREE.Texture && !disposedTex.has(tex)) {
          disposedTex.add(tex);
          tex.dispose();
        }
      }
      mat.dispose();
    }
  });
}
