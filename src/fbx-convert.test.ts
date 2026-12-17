import { AnimationMixer, Box3 } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { convertFBXBytes } from "./fbx-convert";
import { parseGLB } from "./glb-fix";

// FBXLoader collapses the single parent group into the root. Its animated
// Y scale must remain independent of the file's conversion to meters.
function animatedTriangle(unit: number | undefined, length: number) {
  return new TextEncoder().encode(`; FBX 7.4.0 project file
FBXHeaderExtension:  {
	FBXVersion: 7400
}
GlobalSettings:  {
	Properties70:  {
		P: "UpAxis", "int", "Integer", "",1
		${unit === undefined ? "" : `P: "UnitScaleFactor", "double", "Number", "",${unit}`}
	}
}
Objects:  {
	Geometry: 11, "Geometry::Tri", "Mesh" {
		Vertices: *9 {
			a: 0,0,0,${length},0,0,0,${length},0
		}
		PolygonVertexIndex: *3 {
			a: 0,1,-3
		}
	}
	Model: 12, "Model::Tri", "Mesh" {
		Properties70:  {
			P: "Lcl Scaling", "Lcl Scaling", "", "A",1,2,1
		}
	}
	Model: 13, "Model::Parent", "Null" {
		Properties70:  {
			P: "Lcl Translation", "Lcl Translation", "", "A",0,${length},0
		}
	}
	AnimationCurve: 14, "AnimCurve::", "" {
		KeyTime: *2 {
			a: 0,46186158000
		}
		KeyValueFloat: *2 {
			a: 1,3
		}
	}
	AnimationCurveNode: 15, "AnimCurveNode::S", "" {
	}
	AnimationLayer: 16, "AnimLayer::Layer", "" {
	}
	AnimationStack: 17, "AnimStack::Stretch", "" {
	}
}
Connections:  {
	C: "OO",11,12
	C: "OO",12,13
	C: "OO",13,0
	C: "OP",14,15,"d|Y"
	C: "OP",15,13,"Lcl Scaling"
	C: "OO",15,16
	C: "OO",16,17
}
`);
}

beforeEach(() => {
  // GLTFExporter uses the browser FileReader API for its binary output.
  vi.stubGlobal("FileReader", class {
    result!: ArrayBuffer;
    onloadend!: () => void;
    async readAsArrayBuffer(blob: Blob) {
      this.result = await blob.arrayBuffer();
      this.onloadend();
    }
  });
});
afterEach(() => vi.unstubAllGlobals());

it.each([
  [1, 100],
  [100, 1],
  [0.1, 1000],
  [undefined, 100],
] as const)("converts FBX unit %s to meters without altering root animation", async (unit, length) => {
  const { bytes } = await convertFBXBytes(animatedTriangle(unit, length));
  const { scene, animations } = await new GLTFLoader().parseAsync(bytes.buffer, "");
  const bounds = new Box3().setFromObject(scene);
  expect(bounds.min.y).toBeCloseTo(1);
  expect(bounds.max.y).toBeCloseTo(3);
  const mixer = new AnimationMixer(scene);
  mixer.clipAction(animations[0]).play();
  mixer.setTime(0.5);
  bounds.setFromObject(scene);
  expect(bounds.min.y).toBeCloseTo(1);
  expect(bounds.max.y).toBeCloseTo(5);
});

function layeredTriangles(opacity: number, mapping = "ByPolygon") {
  return new TextEncoder().encode(`; FBX 7.4.0 project file
FBXHeaderExtension:  {
	FBXVersion: 7400
}
Objects:  {
	Geometry: 1, "Geometry::Layers", "Mesh" {
		Vertices: *27 {
			a: 0,0,0,1,0,0,0,1,0,0,0,1,1,0,1,0,1,1,0,0,2,1,0,2,0,1,2
		}
		PolygonVertexIndex: *9 {
			a: 0,1,-3,3,4,-6,6,7,-9
		}
		LayerElementMaterial: 0 {
			MappingInformationType: "${mapping}"
			ReferenceInformationType: "IndexToDirect"
			Materials: *${mapping === "AllSame" ? "1" : "3"} {
				a: ${mapping === "AllSame" ? "1" : "0,1,0"}
			}
		}
	}
	Model: 2, "Model::Layers", "Mesh" {
	}
	Material: 3, "Material::A", "" {
		ShadingModel: "phong"
		Properties70:  {
			P: "Opacity", "double", "Number", "",${opacity}
		}
	}
	Material: 4, "Material::B", "" {
		ShadingModel: "phong"
	}
}
Connections:  {
	C: "OO",1,2
	C: "OO",2,0
	C: "OO",3,2
	C: "OO",4,2
}
`);
}

it.each([
  [0.5, [0, 1, 0]],
  [1, [0, 1]],
] as const)("only coalesces opaque groups (opacity %s)", async (opacity, expected) => {
  const { bytes } = await convertFBXBytes(layeredTriangles(opacity));
  const { root } = parseGLB(bytes);
  const primitives = root.meshes![0].primitives!;
  expect(primitives.map((p) => p.material)).toEqual(expected);
  expect(primitives.reduce((sum, p) => sum + root.accessors![p.indices!].count, 0)).toBe(9);
});

it("reports ambiguous multi-material meshes instead of silently dropping geometry", async () => {
  await expect(convertFBXBytes(layeredTriangles(1, "AllSame"))).rejects.toThrow("Layers");
});
