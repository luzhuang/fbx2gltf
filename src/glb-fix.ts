const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_VERSION = 2;
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"

const textDecoder = new TextDecoder("utf-8");
const textEncoder = new TextEncoder();

interface FixStats {
  prunedSkins: number;
  fixedSkeletons: number;
  densifiedSparse: number;
}

interface GLBSummary {
  meshes: number;
  skins: number;
  animations: string[];
  targetCount: number;
  hasSecondWeightSet: boolean;
}

export interface GLBOutput {
  bytes: Uint8Array;
  stats: FixStats;
  summary: GLBSummary;
}

interface GLTFBufferView {
  buffer?: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
  target?: number;
  [key: string]: unknown;
}

interface GLTFAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  count: number;
  type: string;
  normalized?: boolean;
  sparse?: {
    count: number;
    indices: {
      bufferView: number;
      byteOffset?: number;
      componentType: number;
    };
    values: {
      bufferView: number;
      byteOffset?: number;
    };
  };
  [key: string]: unknown;
}

interface GLTFNode {
  name?: string;
  children?: number[];
  skin?: number;
  mesh?: number;
  [key: string]: unknown;
}

interface GLTFSkin {
  name?: string;
  inverseBindMatrices?: number;
  skeleton?: number;
  joints: number[];
  [key: string]: unknown;
}

interface GLTFMesh {
  weights?: number[];
  name?: string;
  primitives?: Array<{
    attributes?: Record<string, number>;
    extensions?: Record<string, unknown>;
    indices?: number;
    targets?: Array<Record<string, number>>;
    [key: string]: unknown;
  }>;
  extras?: {
    targetNames?: string[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface GLTFAnimation {
  name?: string;
  [key: string]: unknown;
}

export interface GLTFJson {
  asset?: Record<string, unknown>;
  buffers?: Array<{ byteLength: number; uri?: string; [key: string]: unknown }>;
  bufferViews?: GLTFBufferView[];
  accessors?: GLTFAccessor[];
  nodes?: GLTFNode[];
  skins?: GLTFSkin[];
  meshes?: GLTFMesh[];
  animations?: GLTFAnimation[];
  [key: string]: unknown;
}

interface AccessorLayout {
  elemSize: number;
  cols: number;
  colBytes: number;
  padded: boolean;
}

interface ParsedGLB {
  root: GLTFJson;
  bin: Uint8Array;
  hadBin: boolean;
}

/**
 * Parse a GLB v2 binary buffer into its JSON root object and BIN chunk view.
 */
export function parseGLB(raw: Uint8Array): ParsedGLB {
  if (raw.byteLength < 12) {
    throw new Error(`Invalid GLB: file too small (${raw.byteLength} bytes)`);
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const magic = view.getUint32(0, true);
  const version = view.getUint32(4, true);
  const totalLen = view.getUint32(8, true);

  if (magic !== GLB_MAGIC) {
    throw new Error(`Invalid GLB magic: 0x${magic.toString(16)}`);
  }
  if (version !== GLB_VERSION) {
    throw new Error(`Unsupported GLB version: ${version}`);
  }
  if (totalLen > raw.byteLength || totalLen < 20) {
    throw new Error(`Invalid GLB length: ${totalLen} (buffer ${raw.byteLength})`);
  }

  let offset = 12;
  const jsonLen = view.getUint32(offset, true);
  const jsonType = view.getUint32(offset + 4, true);
  offset += 8;
  if (jsonType !== CHUNK_JSON || offset + jsonLen > totalLen) {
    throw new Error("Invalid GLB: corrupt JSON chunk");
  }
  const jsonText = textDecoder.decode(raw.subarray(offset, offset + jsonLen));
  const root = JSON.parse(jsonText) as GLTFJson;
  offset += jsonLen;

  let bin: Uint8Array = new Uint8Array(0);
  let hadBin = false;
  while (offset + 8 <= totalLen) {
    const chunkLen = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    offset += 8;
    if (offset + chunkLen > totalLen) {
      throw new Error(`Invalid GLB: truncated chunk (${chunkLen} bytes)`);
    }
    if (chunkType === CHUNK_BIN && !hadBin) {
      bin = raw.subarray(offset, offset + chunkLen);
      hadBin = true;
    }
    offset += chunkLen;
  }

  return { root, bin, hadBin };
}

/**
 * Serialize a glTF JSON object and optional BIN buffer back into a 4-byte aligned GLB v2 buffer.
 */
export function encodeGLB(root: GLTFJson, bin: Uint8Array, includeBin: boolean): Uint8Array {
  const rawJson = textEncoder.encode(JSON.stringify(root));
  const jsonPad = (4 - (rawJson.byteLength % 4)) % 4;
  const jsonChunkLen = rawJson.byteLength + jsonPad;

  const binPad = includeBin ? (4 - (bin.byteLength % 4)) % 4 : 0;
  const binChunkLen = includeBin ? bin.byteLength + binPad : 0;

  const totalLen = 12 + 8 + jsonChunkLen + (includeBin ? 8 + binChunkLen : 0);
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);

  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, GLB_VERSION, true);
  view.setUint32(8, totalLen, true);

  let offset = 12;
  view.setUint32(offset, jsonChunkLen, true);
  view.setUint32(offset + 4, CHUNK_JSON, true);
  offset += 8;
  out.set(rawJson, offset);
  out.fill(0x20, offset + rawJson.byteLength, offset + jsonChunkLen);
  offset += jsonChunkLen;

  if (includeBin) {
    view.setUint32(offset, binChunkLen, true);
    view.setUint32(offset + 4, CHUNK_BIN, true);
    offset += 8;
    out.set(bin, offset);
  }

  return out;
}

/**
 * Repair a GLB buffer for Galacean Engine compatibility:
 * 1) prune unreferenced skins and remap node.skin,
 * 2) set each skin.skeleton to its joints' lowest common ancestor (LCA),
 * 3) materialize sparse data and implicit glTF defaults needed by Galacean.
 */
export function fixGLB(raw: Uint8Array): GLBOutput {
  const { root, bin, hadBin } = parseGLB(raw);
  const stats: FixStats = {
    prunedSkins: 0,
    fixedSkeletons: 0,
    densifiedSparse: 0,
  };

  fixSkinsAndSkeletons(root, stats);
  const binOut = materializeAccessors(root, bin, stats);
  let modified = binOut !== bin || stats.prunedSkins > 0 || stats.fixedSkeletons > 0;
  for (const mesh of root.meshes ?? []) {
    // Galacean selects its morph-capable renderer only when weights are explicit.
    const count = mesh.primitives?.[0]?.targets?.length;
    if (count && !mesh.weights) {
      mesh.weights = new Array(count).fill(0);
      modified = true;
    }
  }
  const bytes = modified ? encodeGLB(root, binOut, hadBin || binOut !== bin) : raw;
  const summary = summarizeGLTF(root);
  return { bytes, stats, summary };
}

function fixSkinsAndSkeletons(root: GLTFJson, stats: FixStats): void {
  if (!root.skins?.length) {
    return;
  }
  const origSkins = root.skins;
  const nodes = Array.isArray(root.nodes) ? root.nodes : [];
  const used = new Array<boolean>(origSkins.length).fill(false);

  for (let ni = 0; ni < nodes.length; ni++) {
    const skinIdx = nodes[ni]?.skin;
    if (skinIdx !== undefined) {
      if (!Number.isInteger(skinIdx) || skinIdx < 0 || skinIdx >= origSkins.length) {
        throw new Error(`Node ${ni} references invalid skin index ${String(skinIdx)}`);
      }
      used[skinIdx] = true;
    }
  }

  const remap = new Array<number>(origSkins.length).fill(-1);
  const keptSkins: GLTFSkin[] = [];
  for (let oldIdx = 0; oldIdx < origSkins.length; oldIdx++) {
    if (!used[oldIdx]) {
      stats.prunedSkins++;
      continue;
    }
    const skin = origSkins[oldIdx];
    remap[oldIdx] = keptSkins.length;
    keptSkins.push(skin);
  }

  for (const node of nodes) {
    if (node.skin !== undefined) {
      node.skin = remap[node.skin];
    }
  }

  if (keptSkins.length === 0) {
    delete root.skins;
    return;
  }
  root.skins = keptSkins;

  const parent = new Array<number>(nodes.length).fill(-1);
  for (let ni = 0; ni < nodes.length; ni++) {
    const children = nodes[ni]?.children;
    if (!Array.isArray(children)) continue;
    for (const cIdx of children) {
      if (Number.isInteger(cIdx) && cIdx >= 0 && cIdx < nodes.length) {
        parent[cIdx] = ni;
      }
    }
  }

  for (const skin of keptSkins) {
    const joints = skin.joints;
    if (!Array.isArray(joints) || joints.length === 0) continue;
    const lca = findJointsLCA(joints, parent);
    if (lca < 0) {
      if (skin.skeleton !== undefined) {
        delete skin.skeleton;
        stats.fixedSkeletons++;
      }
    } else if (skin.skeleton !== lca) {
      skin.skeleton = lca;
      stats.fixedSkeletons++;
    }
  }
}

function findJointsLCA(joints: number[], parent: number[]): number {
  if (joints.length === 0) return -1;
  const j0 = joints[0];
  if (!Number.isInteger(j0) || j0 < 0 || j0 >= parent.length) return -1;
  if (joints.length === 1) return j0;

  const firstChain = ancestorChain(j0, parent);
  let common = new Set<number>(firstChain);

  for (let i = 1; i < joints.length; i++) {
    const ji = joints[i];
    if (!Number.isInteger(ji) || ji < 0 || ji >= parent.length) return -1;
    const chain = ancestorChain(ji, parent);
    const nextCommon = new Set<number>();
    for (const id of chain) {
      if (common.has(id)) {
        nextCommon.add(id);
      }
    }
    common = nextCommon;
    if (common.size === 0) return -1;
  }

  for (const id of firstChain) {
    if (common.has(id)) return id;
  }
  return -1;
}

function ancestorChain(idx: number, parent: number[]): number[] {
  const chain: number[] = [];
  const visited = new Set<number>();
  let cur = idx;
  while (cur >= 0 && cur < parent.length && !visited.has(cur)) {
    visited.add(cur);
    chain.push(cur);
    cur = parent[cur];
  }
  return chain;
}

function materializeAccessors(root: GLTFJson, bin: Uint8Array, stats: FixStats): Uint8Array {
  const bvs = root.bufferViews ?? [];
  const chunks: Uint8Array[] = [];
  let cursor = bin.byteLength;
  function append(data: Uint8Array, byteStride?: number): number {
    const offset = Math.ceil(cursor / 4) * 4;
    chunks.push(data);
    cursor = offset + data.byteLength;
    return bvs.push({ buffer: 0, byteOffset: offset, byteLength: data.byteLength, byteStride }) - 1;
  }

  const accessors = root.accessors ?? [];
  for (const skin of root.skins ?? []) {
    if (skin.inverseBindMatrices !== undefined) continue;
    const count = skin.joints.length;
    // glTF defaults to identity, but Galacean requires an explicit accessor.
    const matrices = new Float32Array(16 * count);
    for (let i = 0; i < matrices.length; i += 16) {
      matrices[i] = matrices[i + 5] = matrices[i + 10] = matrices[i + 15] = 1;
    }
    skin.inverseBindMatrices = accessors.push({
      bufferView: append(new Uint8Array(matrices.buffer)), componentType: 5126, count, type: "MAT4"
    }) - 1;
  }

  for (let ai = 0; ai < accessors.length; ai++) {
    const acc = accessors[ai];
    const sparse = acc.sparse;
    if (!sparse && acc.bufferView !== undefined) continue;
    // Draco supplies its own indices and attributes in place of a bufferView.
    if (!sparse && root.meshes?.some(mesh => mesh.primitives?.some(p =>
      p.extensions?.KHR_draco_mesh_compression && (p.indices === ai || Object.values(p.attributes ?? {}).includes(ai))
    ))) continue;

    const layout = getAccessorLayout(acc.componentType, acc.type);
    if (!layout) {
      throw new Error(`Accessor ${ai}: unsupported type=${acc.type} componentType=${acc.componentType}`);
    }
    if (!Number.isInteger(acc.count) || acc.count < 0) {
      throw new Error(`Accessor ${ai}: invalid count ${String(acc.count)}`);
    }

    const vertex = layout.elemSize % 4 !== 0 && root.meshes?.some(mesh => mesh.primitives?.some(p =>
      Object.values(p.attributes ?? {}).includes(ai) || p.targets?.some(target => Object.values(target).includes(ai))
    ));
    const stride = vertex ? Math.ceil(layout.elemSize / 4) * 4 : layout.elemSize;
    const dense = new Uint8Array(acc.count * stride);
    // Galacean fetches normalized RGB bytes/shorts as RGBA. The implicit
    // alpha is one, so its fourth component must be filled before copying RGB.
    if (vertex && acc.type === "VEC3" && acc.normalized &&
        root.meshes?.some(mesh => mesh.primitives?.some(p => p.attributes?.COLOR_0 === ai))) {
      for (let i = 0; i < dense.length; i += stride) dense.fill(255, i + layout.elemSize, i + stride);
    }
    const view = append(dense, vertex ? stride : undefined);
    if (!sparse) {
      acc.bufferView = view;
      continue;
    }

    // Copy baseline elements if a base bufferView exists.
    if (acc.bufferView !== undefined && acc.bufferView !== null) {
      const slice = resolveBVSlice(bvs, acc.bufferView, acc.byteOffset ?? 0, acc.count, layout.elemSize, bin.byteLength);
      for (let i = 0; i < acc.count; i++) {
        copyElementBytes(dense, i * stride, bin, slice.base + i * slice.stride, layout);
      }
    }

    const spCount = sparse.count;
    if (!Number.isInteger(spCount) || spCount < 0) {
      throw new Error(`Accessor ${ai}: invalid sparse count ${String(spCount)}`);
    }
    const idxInfo = sparse.indices;
    const valInfo = sparse.values;
    const idxCompSize = componentByteSize(idxInfo.componentType);
    if (idxInfo.componentType !== 5121 && idxInfo.componentType !== 5123 && idxInfo.componentType !== 5125) {
      throw new Error(`Accessor ${ai}: unsupported sparse index componentType ${idxInfo.componentType}`);
    }

    const idxSlice = resolveBVSlice(bvs, idxInfo.bufferView, idxInfo.byteOffset ?? 0, spCount, idxCompSize, bin.byteLength);
    const valSlice = resolveBVSlice(bvs, valInfo.bufferView, valInfo.byteOffset ?? 0, spCount, layout.elemSize, bin.byteLength);
    const binView = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);

    for (let k = 0; k < spCount; k++) {
      const iPos = idxSlice.base + k * idxSlice.stride;
      let elemIdx: number;
      if (idxInfo.componentType === 5121) {
        elemIdx = bin[iPos];
      } else if (idxInfo.componentType === 5123) {
        elemIdx = binView.getUint16(iPos, true);
      } else {
        elemIdx = binView.getUint32(iPos, true);
      }
      if (elemIdx >= acc.count) {
        throw new Error(`Accessor ${ai}: sparse index ${elemIdx} out of range [0, ${acc.count})`);
      }
      const vPos = valSlice.base + k * valSlice.stride;
      copyElementBytes(dense, elemIdx * stride, bin, vPos, layout);
    }

    acc.bufferView = view;
    delete acc.byteOffset;
    delete acc.sparse;
    stats.densifiedSparse++;
  }

  if (!chunks.length) return bin;
  if (root.buffers?.[0]?.uri !== undefined) throw new Error("请先将外部缓冲区打包到 GLB");
  root.accessors = accessors;
  root.bufferViews = bvs;
  root.buffers ??= [];
  root.buffers[0] = { ...root.buffers[0], byteLength: cursor };
  const binOut = new Uint8Array(cursor);
  binOut.set(bin);
  let offset = bin.byteLength;
  for (const chunk of chunks) {
    offset = Math.ceil(offset / 4) * 4;
    binOut.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return binOut;
}

function componentByteSize(componentType: number): number {
  switch (componentType) {
    case 5120:
    case 5121:
      return 1;
    case 5122:
    case 5123:
      return 2;
    case 5125:
    case 5126:
      return 4;
    default:
      return 0;
  }
}

function getAccessorLayout(componentType: number, accType: string): AccessorLayout | null {
  const cs = componentByteSize(componentType);
  if (cs === 0) return null;
  switch (accType) {
    case "SCALAR":
      return { elemSize: cs, cols: 1, colBytes: cs, padded: false };
    case "VEC2":
      return { elemSize: 2 * cs, cols: 1, colBytes: 2 * cs, padded: false };
    case "VEC3":
      return { elemSize: 3 * cs, cols: 1, colBytes: 3 * cs, padded: false };
    case "VEC4":
      return { elemSize: 4 * cs, cols: 1, colBytes: 4 * cs, padded: false };
    case "MAT2":
      if (cs < 4) {
        return { elemSize: 8, cols: 2, colBytes: 2 * cs, padded: true };
      }
      return { elemSize: 16, cols: 2, colBytes: 8, padded: false };
    case "MAT3":
      if (cs === 1) {
        return { elemSize: 12, cols: 3, colBytes: 3, padded: true };
      }
      if (cs === 2) {
        return { elemSize: 24, cols: 3, colBytes: 6, padded: true };
      }
      return { elemSize: 36, cols: 3, colBytes: 12, padded: false };
    case "MAT4":
      return { elemSize: 16 * cs, cols: 4, colBytes: 4 * cs, padded: false };
    default:
      return null;
  }
}

function resolveBVSlice(
  bvs: GLTFBufferView[],
  bvIdx: number,
  accOffset: number,
  count: number,
  minElemSize: number,
  binLen: number
): { base: number; stride: number } {
  if (!Number.isInteger(bvIdx) || bvIdx < 0 || bvIdx >= bvs.length) {
    throw new Error(`bufferView ${String(bvIdx)} out of range`);
  }
  const bv = bvs[bvIdx];
  if (bv.buffer !== undefined && bv.buffer !== 0) {
    throw new Error(`bufferView ${bvIdx} references non-zero buffer ${bv.buffer}`);
  }
  const bvOff = bv.byteOffset ?? 0;
  const bvLen = bv.byteLength;
  if (bvOff < 0 || bvLen < 0 || bvOff + bvLen > binLen) {
    throw new Error(`bufferView ${bvIdx} byte range [${bvOff}, ${bvOff + bvLen}) out of bin bounds ${binLen}`);
  }
  if (accOffset < 0) {
    throw new Error(`negative byteOffset ${accOffset}`);
  }
  const stride = bv.byteStride && bv.byteStride > 0 ? bv.byteStride : minElemSize;
  if (count > 0) {
    const needed = accOffset + (count - 1) * stride + minElemSize;
    if (needed > bvLen) {
      throw new Error(`slice exceeds bufferView ${bvIdx} length (${needed} > ${bvLen})`);
    }
  }
  return { base: bvOff + accOffset, stride };
}

function copyElementBytes(
  dst: Uint8Array,
  dstOff: number,
  src: Uint8Array,
  srcOff: number,
  layout: AccessorLayout
): void {
  if (!layout.padded) {
    dst.set(src.subarray(srcOff, srcOff + layout.elemSize), dstOff);
    return;
  }
  const colStride = layout.elemSize / layout.cols;
  for (let c = 0; c < layout.cols; c++) {
    const s = srcOff + c * colStride;
    dst.set(src.subarray(s, s + layout.colBytes), dstOff + c * colStride);
  }
}

function summarizeGLTF(root: GLTFJson): GLBSummary {
  const meshes = Array.isArray(root.meshes) ? root.meshes : [];
  const skins = Array.isArray(root.skins) ? root.skins : [];
  const animations = Array.isArray(root.animations) ? root.animations : [];
  const names = new Set<string>();
  let hasSecondWeightSet = false;
  for (const mesh of meshes) {
    const count = mesh.primitives?.[0]?.targets?.length ?? 0;
    for (let i = 0; i < count; i++) names.add(mesh.extras?.targetNames?.[i] || `blendShape${i}`);
    for (const prim of mesh.primitives ?? []) {
      const attrs = prim.attributes ?? {};
      if ("JOINTS_1" in attrs || "WEIGHTS_1" in attrs) hasSecondWeightSet = true;
    }
  }
  return {
    meshes: meshes.length,
    skins: skins.length,
    animations: animations.map((a, i) => a.name || `Clip_${i}`),
    targetCount: names.size,
    hasSecondWeightSet,
  };
}
