import "./style.css";
import { zipSync } from "fflate";
import { convertFBXBytes } from "./fbx-convert";
import { fixGLB, type FixStats, type GLBSummary } from "./glb-fix";
import { GalaceanPreview, type BlendShapeControl } from "./galacean-preview";

const TEXTURE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp"]);

interface QueueItem {
  id: number;
  srcName: string;
  outName: string;
  kind: "fbx" | "glb";
  status: "pending" | "processing" | "done" | "error";
  outBytes?: Uint8Array;
  stats?: FixStats;
  summary?: GLBSummary;
  warnings?: string[];
  errorMsg?: string;
}

const dropzone = document.getElementById("dropzone") as HTMLElement;
const inputFiles = document.getElementById("inputFiles") as HTMLInputElement;
const inputFolder = document.getElementById("inputFolder") as HTMLInputElement;
const btnPickFiles = document.getElementById("btnPickFiles") as HTMLButtonElement;
const btnPickFolder = document.getElementById("btnPickFolder") as HTMLButtonElement;
const btnDownloadAll = document.getElementById("btnDownloadAll") as HTMLButtonElement;
const btnClear = document.getElementById("btnClear") as HTMLButtonElement;
const queueStats = document.getElementById("queueStats") as HTMLElement;
const queueList = document.getElementById("queueList") as HTMLUListElement;

const previewCanvas = document.getElementById("previewCanvas") as HTMLCanvasElement;
const previewFileTitle = document.getElementById("previewFileTitle") as HTMLElement;
const previewBadge = document.getElementById("previewBadge") as HTMLElement;
const previewErrorBox = document.getElementById("previewErrorBox") as HTMLElement;
const btnResetCamera = document.getElementById("btnResetCamera") as HTMLButtonElement;
const controlsPanel = document.getElementById("controlsPanel") as HTMLElement;
const animSection = document.getElementById("animSection") as HTMLElement;
const animSelect = document.getElementById("animSelect") as HTMLSelectElement;
const btnPlayPause = document.getElementById("btnPlayPause") as HTMLButtonElement;
const blendShapeSection = document.getElementById("blendShapeSection") as HTMLElement;
const blendShapeList = document.getElementById("blendShapeList") as HTMLElement;
const btnResetShapes = document.getElementById("btnResetShapes") as HTMLButtonElement;

const preview = new GalaceanPreview(previewCanvas);
const items: QueueItem[] = [];
const queuedTasks: Array<{ item: QueueItem; file: File }> = [];
const companionTextures = new Map<string, File>();
let nextId = 1;
let activePreviewId: number | null = null;
let activeBlendControls: BlendShapeControl[] = [];
let processing = false;

btnPickFiles.addEventListener("click", () => inputFiles.click());
btnPickFolder.addEventListener("click", () => inputFolder.click());

inputFiles.addEventListener("change", async () => {
  if (inputFiles.files?.length) {
    await enqueueFiles(Array.from(inputFiles.files));
    inputFiles.value = "";
  }
});

inputFolder.addEventListener("change", async () => {
  if (inputFolder.files?.length) {
    await enqueueFiles(Array.from(inputFolder.files));
    inputFolder.value = "";
  }
});

dropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropzone.classList.add("dragover");
});

dropzone.addEventListener("dragleave", () => {
  dropzone.classList.remove("dragover");
});

dropzone.addEventListener("drop", async (e) => {
  e.preventDefault();
  dropzone.classList.remove("dragover");
  const dt = e.dataTransfer;
  if (!dt) return;
  const collected = await collectDroppedFiles(dt);
  if (collected.length > 0) {
    await enqueueFiles(collected);
  }
});

btnClear.addEventListener("click", () => {
  items.length = 0;
  queuedTasks.length = 0;
  companionTextures.clear();
  activePreviewId = null;
  renderQueue();
  resetPreviewUI();
});

btnDownloadAll.addEventListener("click", () => {
  const doneItems = items.filter((it) => it.status === "done" && it.outBytes);
  if (doneItems.length === 0) return;

  const filesMap: Record<string, Uint8Array> = {};
  const usedNames = new Set<string>();
  for (const it of doneItems) {
    let name = it.outName;
    if (usedNames.has(name)) {
      const stem = name.replace(/\.glb$/i, "");
      let n = 2;
      while (usedNames.has(`${stem}_${n}.glb`)) n++;
      name = `${stem}_${n}.glb`;
    }
    usedNames.add(name);
    filesMap[name] = it.outBytes!;
  }
  const zipped = zipSync(filesMap, { level: 0 });
  triggerDownload(new Blob([zipped as unknown as BlobPart], { type: "application/zip" }), "galacean-glb-models.zip");
});

btnResetCamera.addEventListener("click", () => {
  preview.resetCamera();
});

animSelect.addEventListener("change", () => {
  preview.playClip(animSelect.value);
  btnPlayPause.textContent = "暂停";
});

btnPlayPause.addEventListener("click", () => {
  const nextPaused = !preview.getPaused();
  preview.setPaused(nextPaused);
  btnPlayPause.textContent = nextPaused ? "播放" : "暂停";
});

btnResetShapes.addEventListener("click", () => {
  for (const ctrl of activeBlendControls) {
    ctrl.reset();
  }
  const sliders = blendShapeList.querySelectorAll<HTMLInputElement>("input[type='range']");
  sliders.forEach((s) => {
    s.value = "0";
  });
  const vals = blendShapeList.querySelectorAll<HTMLElement>(".shape-val");
  vals.forEach((v) => {
    v.textContent = "0.00";
  });
});

async function collectDroppedFiles(dt: DataTransfer): Promise<File[]> {
  const dtItems = dt.items;
  if (!dtItems || dtItems.length === 0) {
    return Array.from(dt.files);
  }
  const entries: FileSystemEntry[] = [];
  for (const item of Array.from(dtItems)) {
    const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => FileSystemEntry | null }).webkitGetAsEntry?.();
    if (entry) entries.push(entry);
  }
  if (entries.length === 0) {
    return Array.from(dt.files);
  }
  const out: File[] = [];
  for (const entry of entries) {
    await walkEntry(entry, out);
  }
  return out;
}

async function walkEntry(entry: FileSystemEntry, out: File[]): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => {
      (entry as FileSystemFileEntry).file(resolve, reject);
    });
    out.push(file);
    return;
  }
  if (entry.isDirectory) {
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const readBatch = (): Promise<FileSystemEntry[]> =>
      new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    while (true) {
      const batch = await readBatch();
      if (batch.length === 0) break;
      for (const child of batch) {
        await walkEntry(child, out);
      }
    }
  }
}

async function enqueueFiles(files: File[]): Promise<void> {
  const modelFiles: Array<{ file: File; kind: "fbx" | "glb" }> = [];
  for (const file of files) {
    const ext = getExtLower(file.name);
    if (ext === ".fbx") {
      modelFiles.push({ file, kind: "fbx" });
    } else if (ext === ".glb") {
      modelFiles.push({ file, kind: "glb" });
    } else if (TEXTURE_EXTS.has(ext)) {
      companionTextures.set(file.name.toLowerCase(), file);
    }
  }

  if (modelFiles.length === 0) {
    renderQueue();
    return;
  }

  for (const entry of modelFiles) {
    const outName =
      entry.kind === "fbx"
        ? entry.file.name.replace(/\.fbx$/i, ".glb")
        : entry.file.name.replace(/\.glb$/i, "_fixed.glb");
    const item: QueueItem = {
      id: nextId++,
      srcName: entry.file.name,
      outName,
      kind: entry.kind,
      status: "pending",
    };
    items.push(item);
    queuedTasks.push({ item, file: entry.file });
  }

  renderQueue();
  await drainQueue();
}

async function drainQueue(): Promise<void> {
  if (processing) return;
  processing = true;
  let autoPreviewItem: QueueItem | null = null;

  try {
    while (queuedTasks.length > 0) {
      const next = queuedTasks.shift()!;
      const { item, file } = next;
      if (!items.includes(item)) continue;
      item.status = "processing";
      renderQueue();
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (item.kind === "fbx") {
          const res = await convertFBXBytes(bytes, companionTextures);
          item.outBytes = res.bytes;
          item.stats = res.stats;
          item.summary = res.summary;
          item.warnings = res.warnings;
        } else {
          const res = fixGLB(bytes);
          item.outBytes = res.bytes;
          item.stats = res.stats;
          item.summary = res.summary;
          item.warnings = [];
        }
        item.status = "done";
        if (!autoPreviewItem) {
          autoPreviewItem = item;
        }
      } catch (err) {
        item.status = "error";
        item.errorMsg = err instanceof Error ? err.message : String(err);
      }
      renderQueue();
    }
  } finally {
    processing = false;
  }

  if (autoPreviewItem && activePreviewId === null && items.includes(autoPreviewItem)) {
    await previewItem(autoPreviewItem);
  }
}

async function previewItem(item: QueueItem): Promise<void> {
  if (!item.outBytes) return;
  activePreviewId = item.id;
  renderQueue();

  previewFileTitle.textContent = item.outName;
  setPreviewBadge("status-loading", "正在加载进 Galacean 1.1.0-beta.17 ...");
  previewErrorBox.classList.add("hidden");
  btnResetCamera.disabled = false;

  try {
    const report = await preview.loadGLB(item.outBytes);
    setPreviewBadge("status-pass", `✅ Galacean 1.1.0-beta.17 加载通过 (${report.rendererCount} 渲染器)`);
    renderPreviewControls(report.animations, report.blendShapes);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setPreviewBadge("status-fail", "❌ Galacean 加载失败");
    previewErrorBox.textContent = `报错详情：${msg}`;
    previewErrorBox.classList.remove("hidden");
    renderPreviewControls([], []);
  }
}

function renderPreviewControls(animations: string[], blendShapes: BlendShapeControl[]): void {
  activeBlendControls = blendShapes;
  const hasAnim = animations.length > 0;
  const hasShapes = blendShapes.length > 0;

  controlsPanel.classList.toggle("hidden", !hasAnim && !hasShapes);

  animSection.classList.toggle("hidden", !hasAnim);
  animSelect.innerHTML = "";
  for (const name of animations) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = name;
    animSelect.appendChild(opt);
  }
  btnPlayPause.textContent = "暂停";

  blendShapeSection.classList.toggle("hidden", !hasShapes);
  blendShapeList.innerHTML = "";
  for (const ctrl of blendShapes) {
    const row = document.createElement("div");
    row.className = "shape-item";

    const head = document.createElement("div");
    head.className = "shape-item-head";
    const nameEl = document.createElement("span");
    nameEl.className = "shape-item-name";
    nameEl.title = ctrl.name;
    nameEl.textContent = ctrl.name;

    const valEl = document.createElement("span");
    valEl.className = "shape-val";
    valEl.textContent = "0.00";
    head.append(nameEl, valEl);

    const slider = document.createElement("input");
    slider.type = "range";
    slider.min = "0";
    slider.max = "1";
    slider.step = "0.01";
    slider.value = "0";
    slider.addEventListener("input", () => {
      const v = Number(slider.value);
      valEl.textContent = v.toFixed(2);
      ctrl.applyWeight(v);
    });

    row.append(head, slider);
    blendShapeList.appendChild(row);
  }
}

function resetPreviewUI(): void {
  previewFileTitle.textContent = "尚未加载模型";
  setPreviewBadge("status-idle", "未加载");
  previewErrorBox.classList.add("hidden");
  btnResetCamera.disabled = true;
  renderPreviewControls([], []);
}

function setPreviewBadge(cls: string, text: string): void {
  previewBadge.className = `status-badge ${cls}`;
  previewBadge.textContent = text;
}

function renderQueue(): void {
  const doneCount = items.filter((it) => it.status === "done").length;
  const errCount = items.filter((it) => it.status === "error").length;
  const texCount = companionTextures.size;

  btnClear.disabled = items.length === 0 && texCount === 0;
  btnDownloadAll.disabled = doneCount === 0;
  queueStats.textContent =
    items.length === 0
      ? texCount > 0
        ? `已缓存 ${texCount} 张贴图，请继续拖入 .fbx`
        : "暂无文件"
      : `共 ${items.length} 个（成功 ${doneCount}，失败 ${errCount}${texCount > 0 ? ` · 配套贴图 ${texCount}` : ""}）`;

  queueList.innerHTML = "";
  if (items.length === 0) {
    const empty = document.createElement("li");
    empty.className = "empty-hint";
    empty.textContent = "拖入模型后将自动开始转换，完成后可直接下载或点击“Galacean 预览”检验效果。";
    queueList.appendChild(empty);
    return;
  }

  for (const item of items) {
    const li = document.createElement("li");
    li.className = `queue-item${item.id === activePreviewId ? " active" : ""}`;

    const top = document.createElement("div");
    top.className = "item-top";

    const nameWrap = document.createElement("div");
    nameWrap.className = "item-name-wrap";
    const nameEl = document.createElement("span");
    nameEl.className = "item-name";
    nameEl.textContent = item.status === "done" ? item.outName : item.srcName;
    nameEl.title = item.srcName;
    const tagEl = document.createElement("span");
    tagEl.className = "item-tag";
    tagEl.textContent = item.kind === "fbx" ? "FBX → GLB" : "GLB 修复";
    nameWrap.append(nameEl, tagEl);

    const actions = document.createElement("div");
    actions.className = "item-actions";
    if (item.status === "done" && item.outBytes) {
      const btnPrev = document.createElement("button");
      btnPrev.type = "button";
      btnPrev.className = "btn btn-sm";
      btnPrev.textContent = item.id === activePreviewId ? "预览中" : "Galacean 预览";
      btnPrev.addEventListener("click", () => {
        void previewItem(item);
      });

      const btnDl = document.createElement("button");
      btnDl.type = "button";
      btnDl.className = "btn btn-primary btn-sm";
      btnDl.textContent = "下载 .glb";
      btnDl.addEventListener("click", () => {
        const blob = new Blob([item.outBytes! as unknown as BlobPart], { type: "model/gltf-binary" });
        triggerDownload(blob, item.outName);
      });
      actions.append(btnPrev, btnDl);
    } else {
      const stateEl = document.createElement("span");
      stateEl.className = "muted";
      stateEl.textContent =
        item.status === "pending" ? "排队中" : item.status === "processing" ? "转换中..." : "转换失败";
      actions.appendChild(stateEl);
    }
    top.append(nameWrap, actions);
    li.appendChild(top);

    if (item.status === "done" && item.summary && item.outBytes) {
      const meta = document.createElement("div");
      meta.className = "item-meta";
      const animTxt =
        item.summary.animations.length > 0
          ? `${item.summary.animations.map((a) => a.name).join(", ")}`
          : "无动画";
      const bsTxt = item.summary.targetNames.length > 0 ? `${item.summary.targetNames.length} 个口型` : "无口型";
      meta.textContent = `${formatSize(item.outBytes.byteLength)} · 网格 ${item.summary.meshes} · 蒙皮 ${item.summary.skins} · 动画 ${animTxt} · ${bsTxt}`;
      li.appendChild(meta);

      const badges = document.createElement("div");
      badges.className = "fix-badges";
      if (item.stats && item.stats.prunedSkins > 0) badges.appendChild(makeBadge(`清理废弃蒙皮 ${item.stats.prunedSkins}`, "ok"));
      if (item.stats && item.stats.fixedSkeletons > 0) badges.appendChild(makeBadge(`修正骨骼根 ${item.stats.fixedSkeletons}`, "ok"));
      if (item.stats && item.stats.densifiedSparse > 0) badges.appendChild(makeBadge(`稠密化 sparse ${item.stats.densifiedSparse}`, "ok"));
      if (!item.summary.hasSecondWeightSet) badges.appendChild(makeBadge("4 骨骼权重", "ok"));
      if (item.warnings?.length) {
        for (const w of item.warnings) {
          badges.appendChild(makeBadge(w, "warn"));
        }
      }
      if (badges.childElementCount > 0) {
        li.appendChild(badges);
      }
    }

    if (item.status === "error" && item.errorMsg) {
      const errEl = document.createElement("div");
      errEl.className = "item-error";
      errEl.textContent = item.errorMsg;
      li.appendChild(errEl);
    }

    queueList.appendChild(li);
  }
}

function makeBadge(text: string, tone: "ok" | "warn"): HTMLElement {
  const span = document.createElement("span");
  span.className = tone === "ok" ? "badge-ok" : "badge-warn";
  span.textContent = text;
  return span;
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function getExtLower(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx).toLowerCase() : "";
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
