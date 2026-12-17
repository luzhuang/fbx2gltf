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

interface ConvertFBXResult extends GLBOutput {
  warnings: string[];
}

const MISSING_IMAGE = "data:application/octet-stream;base64,";

function matchTexture(files: ReadonlyMap<string, Blob>, directory: string, path: string): Blob | undefined {
  const parts: string[] = [];
  for (const part of (directory + path).split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  const exact = files.get(parts.join("/"));
  if (exact) return exact;
  const name = parts.at(-1);

  // FBXLoader may strip the original Windows directory. Never guess between namesakes.
  let match: Blob | undefined;
  for (const [key, file] of files) {
    if (key !== name && !key.endsWith("/" + name)) continue;
    if (match) return undefined;
    match = file;
  }
  return match;
}

/**
 * Convert an FBX binary buffer in-memory to a Galacean-compatible GLB buffer.
 * Companion textures (matched relative to the model) are bound via Blob URLs;
 * missing external texture paths are safely cleared before export so GLTFExporter never aborts.
 * Geometries undergo lossless vertex deduplication, material-group coalescing, and compact U8 skin indices.
 */
export async function convertFBXBytes(
  fbxBytes: Uint8Array,
  textureFiles?: ReadonlyMap<string, Blob>,
  directory = ""
): Promise<ConvertFBXResult> {
  const manager = new THREE.LoadingManager();
  const urlToMime = new Map<string, string>();
  const missingTextureNames = new Set<string>();
  const warnings: string[] = [];
  let texturesLoaded: Promise<void> | undefined;
  manager.onStart = () => {
    texturesLoaded = new Promise<void>((resolve) => {
      manager.onLoad = resolve;
    });
  };
  manager.onError = (url) => {
    if (url !== MISSING_IMAGE) warnings.push("贴图解码失败，已跳过");
  };

  manager.setURLModifier((url) => {
    if (url.startsWith("data:")) return url;
    if (url.startsWith("blob:")) {
      // FBXLoader creates object URLs for embedded binary images.
      urlToMime.set(url, "");
      return url;
    }
    const path = url.split(/[?#]/, 1)[0].replace(/\\/g, "/").normalize().toLowerCase();
    const matched = textureFiles && matchTexture(textureFiles, directory, path);
    if (matched) {
      const blobUrl = URL.createObjectURL(matched);
      urlToMime.set(blobUrl, matched.type || (/\.jpe?g$/.test(path) ? "image/jpeg" : ""));
      return blobUrl;
    }
    missingTextureNames.add(path);
    return MISSING_IMAGE;
  });

  let group: THREE.Group | null = null;
  try {
    const ab = fbxBytes.buffer;
    const input = ab instanceof ArrayBuffer && ab.byteLength === fbxBytes.byteLength ? ab : fbxBytes.slice().buffer;
    group = new FBXLoader(manager).parse(input, "");
    await texturesLoaded;
    await prepareMaterialTextures(group, urlToMime);
    optimizeSceneGeometries(group);

    if (missingTextureNames.size > 0) {
      warnings.push(`找不到唯一匹配的外部贴图，已跳过: ${Array.from(missingTextureNames).join(", ")}`);
    }

    // FBX units are centimeters by default. Keep conversion above the
    // authored root so its translation and animated scale stay intact.
    const metersPerUnit = (group.userData.unitScaleFactor ?? 1) / 100;
    let root = group;
    if (metersPerUnit !== 1) {
      root = new THREE.Group();
      root.scale.setScalar(metersPerUnit);
      root.add(group);
    }
    const exporter = new GLTFExporter();
    const glbBuffer = await exporter.parseAsync(root, {
      binary: true,
      animations: group.animations,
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
    for (const u of urlToMime.keys()) {
      URL.revokeObjectURL(u);
    }
  }
}

async function prepareMaterialTextures(
  root: THREE.Object3D,
  urlToMime: Map<string, string>
): Promise<void> {
  const visitedTex = new Set<THREE.Texture>();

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
          continue;
        }
        visitedTex.add(tex);
      }
    }
  });

  for (const tex of visitedTex) {
    if (tex.userData?.mimeType) continue;
    const src = typeof (tex.image as { src?: unknown } | undefined)?.src === "string"
      ? ((tex.image as { src: string }).src)
      : "";
    if (!src) continue;

    let mime = urlToMime.get(src);
    if (!mime && /^data:image\/jpe?g[;,]/i.test(src)) {
      mime = "image/jpeg";
    } else if (!mime && src.startsWith("blob:")) {
      try {
        const blob = await fetch(src).then((r) => r.blob());
        if (blob.type) {
          urlToMime.set(src, blob.type);
          mime = blob.type;
        }
      } catch {
        // Ignore blob inspection failure; GLTFExporter safely defaults to PNG.
      }
    }

    const normalized = mime?.split(";")[0].trim().toLowerCase();
    // Only preserve JPEG; @galacean/engine@1.1.0-beta.17 does not implement EXT_texture_webp.
    if (normalized === "image/jpeg" || normalized === "image/jpg") {
      tex.userData.mimeType = "image/jpeg";
    }
  }
}

type TypedArrayCtor = new (length: number) => THREE.TypedArray;

function rebuildAttributeForUniqueVertices(
  srcAttr: THREE.BufferAttribute,
  newToOld: number[],
  ctorOverride?: TypedArrayCtor
): THREE.BufferAttribute {
  const { itemSize, array, normalized, name } = srcAttr;
  const Ctor = ctorOverride ?? (array.constructor as TypedArrayCtor);
  const dst = new Ctor(newToOld.length * itemSize);
  for (let i = 0; i < newToOld.length; i++) {
    const srcBase = newToOld[i] * itemSize;
    const dstBase = i * itemSize;
    for (let k = 0; k < itemSize; k++) {
      dst[dstBase + k] = array[srcBase + k];
    }
  }
  const rebuilt = new THREE.BufferAttribute(dst, itemSize, normalized);
  if (name) {
    rebuilt.name = name;
  }
  return rebuilt;
}

// FBXLoader expands faces to non-indexed Float32 attributes and Uint16 joints.
function optimizeGeometryLossless(geom: THREE.BufferGeometry, mergeGroups: boolean): THREE.BufferGeometry {
  const count = geom.attributes.position.count;
  type MorphAttributeKey = keyof THREE.BufferGeometry["morphAttributes"];
  const attrEntries = Object.entries(geom.attributes) as Array<[string, THREE.BufferAttribute]>;
  const morphEntries = (
    Object.entries(geom.morphAttributes) as Array<[MorphAttributeKey, THREE.BufferAttribute[] | undefined]>
  ).filter((entry): entry is [MorphAttributeKey, THREE.BufferAttribute[]] => Array.isArray(entry[1]));
  const channels = attrEntries.map(([, attr]) => attr);
  for (const [, targets] of morphEntries) channels.push(...targets);

  const f32 = new Float32Array(1);
  const bits = new Uint32Array(f32.buffer);
  function hashVertex(index: number): number {
    let hash = 2166136261;
    for (const { array, itemSize } of channels) {
      for (let k = 0; k < itemSize; k++) {
        f32[0] = array[index * itemSize + k] || 0;
        hash = Math.imul(hash ^ bits[0], 16777619);
      }
    }
    return hash;
  }

  function equalVertex(a: number, b: number): boolean {
    for (const { array, itemSize } of channels) {
      for (let k = 0; k < itemSize; k++) {
        if (array[a * itemSize + k] !== array[b * itemSize + k]) return false;
      }
    }
    return true;
  }

  // One collision chain per hash, with 1-based links so zero ends the chain.
  const heads = new Map<number, number>();
  const previous = new Uint32Array(count);
  const newToOld: number[] = [];
  const indices = new Uint32Array(count);
  let cursor = 0;
  function append(start: number, size: number) {
    for (let i = start; i < start + size; i++) {
      const hash = hashVertex(i);
      const head = heads.get(hash) ?? 0;
      let link = head;
      while (link && !equalVertex(newToOld[link - 1], i)) link = previous[link - 1];
      if (!link) {
        previous[newToOld.length] = head;
        link = newToOld.push(i);
        heads.set(hash, link);
      }
      indices[cursor++] = link - 1;
    }
  }

  const out = new THREE.BufferGeometry();
  if (mergeGroups && geom.groups.length) {
    const buckets = new Map<number, typeof geom.groups>();
    for (const group of geom.groups) {
      const material = group.materialIndex ?? 0;
      const bucket = buckets.get(material);
      if (bucket) bucket.push(group);
      else buckets.set(material, [group]);
    }
    for (const [material, groups] of buckets) {
      const start = cursor;
      for (const group of groups) append(group.start, group.count);
      out.addGroup(start, cursor - start, material);
    }
  } else {
    append(0, count);
    for (const group of geom.groups) out.addGroup(group.start, group.count, group.materialIndex);
  }
  out.name = geom.name;
  out.morphTargetsRelative = geom.morphTargetsRelative;
  out.userData = { ...geom.userData };

  for (const [name, attr] of attrEntries) {
    const ctorOverride = name === "skinIndex" && attr.array.every((joint) => joint <= 255) ? Uint8Array : undefined;
    out.setAttribute(name, rebuildAttributeForUniqueVertices(attr, newToOld, ctorOverride));
  }

  for (const [mName, targets] of morphEntries) {
    out.morphAttributes[mName] = targets.map((attr) => rebuildAttributeForUniqueVertices(attr, newToOld));
  }

  // Max vertex index must stay <= 65534 for Uint16 to avoid glTF 2.0's forbidden 0xFFFF primitive restart value.
  out.setIndex(new THREE.BufferAttribute(newToOld.length <= 65535 ? new Uint16Array(indices) : indices, 1));
  return out;
}

function optimizeSceneGeometries(root: THREE.Object3D): void {
  const instances = new Map<THREE.BufferGeometry, THREE.Mesh[]>();
  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const { geometry, material } = obj;
    if (Array.isArray(material) && !geometry.groups.length) {
      // GLTFExporter silently omits this mesh. FBXLoader discarded its AllSame material index.
      throw new Error(`网格“${obj.name}”有多个材质但缺少面分组，请清理未使用的材质槽或按面分配材质后重新导出 FBX`);
    }
    const meshes = instances.get(geometry);
    if (meshes) meshes.push(obj);
    else instances.set(geometry, [obj]);
  });
  for (const [geometry, meshes] of instances) {
    // Reordering transparent draws changes blending for every instance sharing this geometry.
    const merge = meshes.every(({ material }) =>
      Array.isArray(material) ? material.every((m) => !m.transparent) : !material.transparent
    );
    const optimized = optimizeGeometryLossless(geometry, merge);
    for (const mesh of meshes) mesh.geometry = optimized;
    geometry.dispose();
  }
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
