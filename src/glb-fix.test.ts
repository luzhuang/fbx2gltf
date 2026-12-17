import { describe, expect, it } from "vitest";
import { encodeGLB, fixGLB, parseGLB, type GLTFJson } from "./glb-fix";

function putF32(buf: Uint8Array, off: number, val: number): void {
  new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setFloat32(off, val, true);
}

function getF32(buf: Uint8Array, off: number): number {
  return new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getFloat32(off, true);
}

describe("fixGLB", () => {
  it("prunes unused skins, fixes skin.skeleton to joint LCA, and densifies sparse accessors", () => {
    // BIN layout:
    // bv0 (0..128): 2x MAT4
    // bv1 (128..132): uint16 sparse indices [1, 3]
    // bv2 (132..156): VEC3 float sparse values [(1,2,3), (4,5,6)]
    // bv3 (156..180): VEC2 float base count=3 filled with 10s
    // bv4 (180..181): uint8 sparse index [2]
    // padding (181..184)
    // bv5 (184..192): VEC2 float override (99, 100)
    const bin = new Uint8Array(192);
    const view = new DataView(bin.buffer);

    view.setUint16(128, 1, true);
    view.setUint16(130, 3, true);
    putF32(bin, 132, 1);
    putF32(bin, 136, 2);
    putF32(bin, 140, 3);
    putF32(bin, 144, 4);
    putF32(bin, 148, 5);
    putF32(bin, 152, 6);

    for (let i = 0; i < 6; i++) {
      putF32(bin, 156 + i * 4, 10);
    }
    bin[180] = 2;
    putF32(bin, 184, 99);
    putF32(bin, 188, 100);

    const root: GLTFJson = {
      asset: { version: "2.0" },
      buffers: [{ byteLength: bin.byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 128 },
        { buffer: 0, byteOffset: 128, byteLength: 4 },
        { buffer: 0, byteOffset: 132, byteLength: 24 },
        { buffer: 0, byteOffset: 156, byteLength: 24 },
        { buffer: 0, byteOffset: 180, byteLength: 1 },
        { buffer: 0, byteOffset: 184, byteLength: 8 },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 2, type: "MAT4" },
        { bufferView: 0, componentType: 5126, count: 1, type: "MAT4" },
        {
          componentType: 5126,
          count: 4,
          type: "VEC3",
          sparse: {
            count: 2,
            indices: { bufferView: 1, componentType: 5123 },
            values: { bufferView: 2 },
          },
        },
        {
          bufferView: 3,
          componentType: 5126,
          count: 3,
          type: "VEC2",
          sparse: {
            count: 1,
            indices: { bufferView: 4, componentType: 5121 },
            values: { bufferView: 5 },
          },
        },
      ],
      nodes: [
        { name: "Root", children: [1, 2] },
        { name: "JointA" },
        { name: "JointB" },
        { name: "Mesh1", skin: 1 },
        { name: "Mesh2", skin: 3 },
      ],
      skins: [
        { joints: [1] },
        { inverseBindMatrices: 0, joints: [1, 2], skeleton: 1 },
        { joints: [2] },
        { inverseBindMatrices: 1, joints: [2], skeleton: 2 },
      ],
    };

    const raw = encodeGLB(root, bin, true);
    const { bytes, stats, summary } = fixGLB(raw);

    expect(stats).toEqual({
      prunedSkins: 2,
      fixedSkeletons: 1,
      densifiedSparse: 2,
    });
    expect(summary.skins).toBe(2);
    const parsed = parseGLB(bytes);
    expect(parsed.root.accessors?.every((a) => !a.sparse && a.bufferView !== undefined)).toBe(true);
    expect(parsed.root.skins).toHaveLength(2);
    expect(parsed.root.skins?.[0].skeleton).toBe(0);
    expect(parsed.root.nodes?.[3].skin).toBe(0);
    expect(parsed.root.nodes?.[4].skin).toBe(1);

    const acc2 = parsed.root.accessors?.[2]!;
    expect(acc2.sparse).toBeUndefined();
    const bv2 = parsed.root.bufferViews?.[acc2.bufferView!]!;
    const off2 = bv2.byteOffset!;
    expect(getF32(parsed.bin, off2 + 0)).toBe(0);
    expect(getF32(parsed.bin, off2 + 12)).toBe(1);
    expect(getF32(parsed.bin, off2 + 16)).toBe(2);
    expect(getF32(parsed.bin, off2 + 20)).toBe(3);
    expect(getF32(parsed.bin, off2 + 36)).toBe(4);
    expect(getF32(parsed.bin, off2 + 44)).toBe(6);

    const acc3 = parsed.root.accessors?.[3]!;
    const off3 = parsed.root.bufferViews?.[acc3.bufferView!]!.byteOffset!;
    expect(getF32(parsed.bin, off3 + 0)).toBe(10);
    expect(getF32(parsed.bin, off3 + 8)).toBe(10);
    expect(getF32(parsed.bin, off3 + 16)).toBe(99);
    expect(getF32(parsed.bin, off3 + 20)).toBe(100);
  });

  it("materializes one default identity matrix per joint and preserves them on reimport", () => {
    const raw = encodeGLB({
      asset: { version: "2.0" },
      nodes: [{ children: [1] }, {}, { skin: 0 }],
      skins: [{ joints: [0, 1] }],
    }, new Uint8Array(0), false);
    const { bytes } = fixGLB(raw);
    const { root, bin } = parseGLB(bytes);
    const acc = root.accessors![root.skins![0].inverseBindMatrices!];
    expect(acc).toMatchObject({ type: "MAT4", componentType: 5126, count: 2 });
    const offset = root.bufferViews![acc.bufferView!].byteOffset!;
    for (let i = 0; i < 32; i++) expect(getF32(bin, offset + i * 4)).toBe(i % 16 % 5 === 0 ? 1 : 0);
    expect(fixGLB(bytes).bytes).toEqual(bytes);
  });

  it("materializes unnamed morph defaults without overriding node weights", () => {
    const raw = encodeGLB({
      asset: { version: "2.0" },
      nodes: [{ mesh: 0 }, { mesh: 0, weights: [0.7] }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, targets: [{ POSITION: 1 }] }] }],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
        { componentType: 5126, count: 3, type: "VEC3" },
      ],
      buffers: [{ byteLength: 36 }],
      bufferViews: [{ buffer: 0, byteLength: 36 }],
    }, new Uint8Array(36), true);
    const { bytes, summary } = fixGLB(raw);
    const { root, bin } = parseGLB(bytes);
    expect(summary.targetCount).toBe(1);
    expect(root.meshes![0].weights).toEqual([0]);
    expect(root.nodes![1].weights).toEqual([0.7]);
    expect(root.accessors![1].bufferView).toBe(1);
    expect(bin.slice(36)).toEqual(new Uint8Array(36));
  });

  it("preserves four-byte vertex alignment for sparse RGB colors", () => {
    const raw = encodeGLB({
      asset: { version: "2.0" },
      meshes: [{ primitives: [{ attributes: { COLOR_0: 0 } }] }],
      buffers: [{ byteLength: 7 }],
      bufferViews: [{ buffer: 0, byteLength: 1 }, { buffer: 0, byteOffset: 4, byteLength: 3 }],
      accessors: [{
        componentType: 5121, type: "VEC3", normalized: true, count: 3,
        sparse: { count: 1, indices: { bufferView: 0, componentType: 5121 }, values: { bufferView: 1 } },
      }],
    }, new Uint8Array([1, 0, 0, 0, 17, 23, 255]), true);
    const { root, bin } = parseGLB(fixGLB(raw).bytes);
    const view = root.bufferViews![root.accessors![0].bufferView!];
    expect(view.byteStride).toBe(4);
    expect(bin.slice(view.byteOffset!)).toEqual(new Uint8Array([
      0, 0, 0, 255, 17, 23, 255, 255, 0, 0, 0, 255,
    ]));
  });

  it("removes skins key when all skins are unused", () => {
    const raw = encodeGLB(
      {
        asset: { version: "2.0" },
        nodes: [{ name: "Empty" }],
        skins: [{ joints: [0] }],
      },
      new Uint8Array(0),
      false
    );
    const { bytes, stats } = fixGLB(raw);
    expect(stats.prunedSkins).toBe(1);
    const parsed = parseGLB(bytes);
    expect(parsed.root.skins).toBeUndefined();
  });
});
