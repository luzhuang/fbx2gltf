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

function inferImageMime(fileName: string): string | undefined {
  const dot = fileName.lastIndexOf(".");
  if (dot < 0) return undefined;
  switch (fileName.slice(dot + 1).toLowerCase()) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    default:
      return undefined;
  }
}

/**
 * Convert an FBX binary buffer in-memory to a Galacean-compatible GLB buffer.
 * Companion textures (matched by lowercase basename) are bound via Blob URLs;
 * missing external texture paths are safely cleared before export so GLTFExporter never aborts.
 * Geometries undergo lossless vertex deduplication, material-group coalescing, and compact U8 skin indices.
 */
export async function convertFBXBytes(
  fbxBytes: Uint8Array,
  textureFiles?: Map<string, Blob | Uint8Array>
): Promise<ConvertFBXResult> {
  const manager = new THREE.LoadingManager();
  const createdBlobUrls: string[] = [];
  const urlToMime = new Map<string, string>();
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
      const mime = (matched instanceof Blob && matched.type) || inferImageMime(base) || "";
      const blob =
        matched instanceof Blob
          ? matched
          : new Blob([matched as unknown as BlobPart], mime ? { type: mime } : undefined);
      const blobUrl = URL.createObjectURL(blob);
      createdBlobUrls.push(blobUrl);
      if (mime) {
        urlToMime.set(blobUrl, mime);
      }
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

    await prepareMaterialTextures(group, urlToMime);
    optimizeSceneGeometries(group);

    if (missingTextureNames.size > 0) {
      warnings.push(`未附带外部贴图，已跳过: ${Array.from(missingTextureNames).join(", ")}`);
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
    for (const u of createdBlobUrls) {
      URL.revokeObjectURL(u);
    }
  }
}

async function prepareMaterialTextures(
  root: THREE.Object3D,
  urlToMime: Map<string, string>
): Promise<void> {
  const visitedTex = new Set<THREE.Texture>();
  const texturesToInspect: THREE.Texture[] = [];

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
        const img = tex.image as { width?: number; data?: unknown; src?: unknown } | undefined;
        if (!img || (!(typeof img.width === "number" && img.width > 0) && !img.data)) {
          tex.dispose();
          matRecord[slot] = null;
          continue;
        }
        if (!visitedTex.has(tex)) {
          visitedTex.add(tex);
          texturesToInspect.push(tex);
        }
      }
    }
  });

  for (const tex of texturesToInspect) {
    if (tex.userData?.mimeType) continue;
    const src = typeof (tex.image as { src?: unknown } | undefined)?.src === "string"
      ? ((tex.image as { src: string }).src)
      : "";
    if (!src) continue;

    let mime = urlToMime.get(src);
    if (!mime && /^data:image\/jpe?g[;,]/i.test(src)) {
      mime = "image/jpeg";
    } else if (!mime && src.startsWith("blob:") && typeof fetch === "function") {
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
      tex.userData ??= {};
      tex.userData.mimeType = "image/jpeg";
    }
  }
}

type TypedArrayCtor = new (length: number) => THREE.TypedArray;

interface AttributeChannel {
  array: THREE.TypedArray;
  itemSize: number;
  isFloat: boolean;
}

function hasInterleavedAttributes(geom: THREE.BufferGeometry): boolean {
  for (const attr of Object.values(geom.attributes)) {
    if ("isInterleavedBufferAttribute" in attr && attr.isInterleavedBufferAttribute) {
      return true;
    }
  }
  for (const targets of Object.values(geom.morphAttributes)) {
    for (const attr of targets) {
      if ("isInterleavedBufferAttribute" in attr && attr.isInterleavedBufferAttribute) {
        return true;
      }
    }
  }
  return false;
}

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

function selectCompactSkinIndexCtor(
  attr: THREE.BufferAttribute,
  newToOld: number[]
): TypedArrayCtor | undefined {
  const { itemSize, array } = attr;
  let maxJoint = 0;
  for (let i = 0; i < newToOld.length; i++) {
    const base = newToOld[i] * itemSize;
    for (let k = 0; k < itemSize; k++) {
      const val = array[base + k];
      if (!Number.isInteger(val) || val < 0) {
        return undefined;
      }
      if (val > maxJoint) maxJoint = val;
    }
  }
  if (maxJoint <= 255) return Uint8Array;
  if (maxJoint <= 65535) return Uint16Array;
  return undefined;
}

/**
 * Deduplicate identical vertices across all base + morph attributes (100% lossless),
 * coalesce fragmented same-material geometry groups, and compact skinIndex to Uint8Array when joints <= 256.
 */
function optimizeGeometryLossless(geom: THREE.BufferGeometry): THREE.BufferGeometry {
  const posAttr = geom.attributes.position;
  if (!posAttr || posAttr.count === 0 || hasInterleavedAttributes(geom)) {
    return geom;
  }

  const origIndex = geom.index ? geom.index.array : null;
  const totalVertRefs = origIndex ? origIndex.length : posAttr.count;
  if (totalVertRefs === 0) {
    return geom;
  }

  const hasGroups = geom.groups.length > 0;
  const matBuckets = new Map<number, number[]>();
  if (hasGroups) {
    for (const g of geom.groups) {
      const mi = g.materialIndex ?? 0;
      const end = Math.min(g.start + g.count, totalVertRefs);
      if (end <= g.start) continue;
      let bucket = matBuckets.get(mi);
      if (!bucket) {
        bucket = [];
        matBuckets.set(mi, bucket);
      }
      for (let i = g.start; i < end; i++) {
        bucket.push(origIndex ? origIndex[i] : i);
      }
    }
    if (matBuckets.size === 0) {
      return geom;
    }
  } else {
    const bucket = new Array<number>(totalVertRefs);
    for (let i = 0; i < totalVertRefs; i++) {
      bucket[i] = origIndex ? origIndex[i] : i;
    }
    matBuckets.set(0, bucket);
  }

  type MorphAttributeKey = keyof THREE.BufferGeometry["morphAttributes"];
  const attrEntries = Object.entries(geom.attributes) as Array<[string, THREE.BufferAttribute]>;
  const morphEntries = (
    Object.entries(geom.morphAttributes) as Array<[MorphAttributeKey, THREE.BufferAttribute[] | undefined]>
  ).filter((entry): entry is [MorphAttributeKey, THREE.BufferAttribute[]] => Array.isArray(entry[1]));
  const channels: AttributeChannel[] = [];
  for (const [, attr] of attrEntries) {
    channels.push({
      array: attr.array,
      itemSize: attr.itemSize,
      isFloat: attr.array instanceof Float32Array || attr.array instanceof Float64Array,
    });
  }
  for (const [, targets] of morphEntries) {
    for (const attr of targets) {
      channels.push({
        array: attr.array,
        itemSize: attr.itemSize,
        isFloat: attr.array instanceof Float32Array || attr.array instanceof Float64Array,
      });
    }
  }

  const f32Tmp = new Float32Array(1);
  const u32Tmp = new Uint32Array(f32Tmp.buffer);
  const normBits = (val: number, isFloat: boolean): number => {
    if (!isFloat) return val >>> 0;
    f32Tmp[0] = val === 0 ? 0 : val;
    return u32Tmp[0];
  };

  const hashVertex = (vi: number): number => {
    let h = 2166136261 >>> 0;
    for (let c = 0; c < channels.length; c++) {
      const ch = channels[c];
      const base = vi * ch.itemSize;
      for (let k = 0; k < ch.itemSize; k++) {
        h ^= normBits(ch.array[base + k], ch.isFloat);
        h = Math.imul(h, 16777619) >>> 0;
      }
    }
    return h;
  };

  const equalVertex = (a: number, b: number): boolean => {
    if (a === b) return true;
    for (let c = 0; c < channels.length; c++) {
      const ch = channels[c];
      const ba = a * ch.itemSize;
      const bb = b * ch.itemSize;
      for (let k = 0; k < ch.itemSize; k++) {
        const va = ch.array[ba + k];
        const vb = ch.array[bb + k];
        if (normBits(va, ch.isFloat) !== normBits(vb, ch.isFloat)) {
          return false;
        }
        // Preserve distinct Float64 precision if any non-FBXLoader geometry supplies Float64Array.
        if (ch.array instanceof Float64Array && va !== vb) {
          return false;
        }
      }
    }
    return true;
  };

  const hashBuckets = new Map<number, number[]>();
  const newToOld: number[] = [];
  const newIndices: number[] = [];
  const newGroups: Array<{ start: number; count: number; materialIndex: number }> = [];

  for (const [matIdx, vertRefs] of matBuckets.entries()) {
    const start = newIndices.length;
    for (let i = 0; i < vertRefs.length; i++) {
      const oldVi = vertRefs[i];
      const h = hashVertex(oldVi);
      let candidates = hashBuckets.get(h);
      let found = -1;
      if (candidates) {
        for (let j = 0; j < candidates.length; j++) {
          const candNew = candidates[j];
          if (equalVertex(newToOld[candNew], oldVi)) {
            found = candNew;
            break;
          }
        }
      } else {
        candidates = [];
        hashBuckets.set(h, candidates);
      }
      if (found === -1) {
        found = newToOld.length;
        newToOld.push(oldVi);
        candidates.push(found);
      }
      newIndices.push(found);
    }
    if (hasGroups) {
      newGroups.push({ start, count: newIndices.length - start, materialIndex: matIdx });
    }
  }

  const out = new THREE.BufferGeometry();
  out.name = geom.name;
  out.morphTargetsRelative = geom.morphTargetsRelative;
  out.userData = { ...geom.userData };

  for (const [name, attr] of attrEntries) {
    const ctorOverride = name === "skinIndex" ? selectCompactSkinIndexCtor(attr, newToOld) : undefined;
    out.setAttribute(name, rebuildAttributeForUniqueVertices(attr, newToOld, ctorOverride));
  }

  for (const [mName, targets] of morphEntries) {
    out.morphAttributes[mName] = targets.map((attr) => rebuildAttributeForUniqueVertices(attr, newToOld));
  }

  // Max vertex index must stay <= 65534 for Uint16 to avoid glTF 2.0's forbidden 0xFFFF primitive restart value.
  const idxArr = newToOld.length <= 65535 ? new Uint16Array(newIndices) : new Uint32Array(newIndices);
  out.setIndex(new THREE.BufferAttribute(idxArr, 1));

  for (const g of newGroups) {
    out.addGroup(g.start, g.count, g.materialIndex);
  }
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

function optimizeSceneGeometries(root: THREE.Object3D): void {
  const optimizedCache = new Map<THREE.BufferGeometry, THREE.BufferGeometry>();
  const toDispose = new Set<THREE.BufferGeometry>();

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const orig = mesh.geometry;
    let opt = optimizedCache.get(orig);
    if (!opt) {
      opt = optimizeGeometryLossless(orig);
      optimizedCache.set(orig, opt);
    }
    if (opt !== orig) {
      mesh.geometry = opt;
      toDispose.add(orig);
    }
  });

  for (const orig of toDispose) {
    orig.dispose();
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
