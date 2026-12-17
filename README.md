# Galacean FBX → GLB 在线转换与验真工具

纯静态前端工具，支持直接部署到 **GitHub Pages** 或任意内网静态托管。所有 FBX 解析、GLB 打包、兼容性修复与 `@galacean/engine@1.1.0-beta.17` 预览都在用户浏览器本地完成，**模型资产不上传任何服务器**。

## 核心功能

- **零安装拖拽转换**：支持同时拖入多个 `.fbx`、配套贴图（`.png` / `.jpg` / `.jpeg` / `.webp`）、整包文件夹，或直接拖入已有 `.glb` 做兼容修复。
- **按实际尺寸导出**：按 FBX 的 `UnitScaleFactor / 100` 换算为米，未声明单位时按厘米处理。需要换算时在原根节点上方增加一层统一缩放，保留根节点位移和动画。已有 GLB 保持原尺寸。若旧版输出曾在项目中手动缩小，请在替换模型时移除对应补偿。
- **贴图与材质**：等待内嵌和外部图片解码，优先按模型相对路径和同目录匹配，其他目录只有文件名唯一时才采用。透明材质保留原有绘制顺序。多材质网格若缺少可识别的面分组，转换会提示清理未用材质槽或按面分配后重新导出。
- **自动修复 Galacean 1.1.x 兼容问题**：
  - 清理未被节点引用的 `skin`，对省略 `inverseBindMatrices` 的有效蒙皮按关节数补齐单位矩阵；
  - 将各 `skin.skeleton` 修正为关节树真实最近公共祖先（LCA），消除 `SKIN_SKELETON_INVALID`；
  - 稠密化 `sparse` accessor，补齐省略的全零属性和形变默认权重；
  - FBX 导入时将每顶点骨骼影响限制为最多 4 根并归一化（`JOINTS_0` / `WEIGHTS_0`），剔除无法加载的失效外部贴图引用以免中断导出。
- **内置 `@galacean/engine@1.1.0-beta.17` 实时 3D 预览与验真**：当场查看转换结果，切换/播停骨骼动画，拖动 `viseme_*` 等 BlendShape 滑块验真。
- **批量一键打包 `.zip`**：多文件转换后直接打包下载全部 `.glb`。

## 本地开发与构建

```bash
npm install
npm run dev      # 启动本地开发服务器
npm test         # 运行单测与转换测试
npm run build    # 类型检查并生成纯静态产物到 dist/
```

## 部署到 GitHub Pages

1. 推送至 GitHub 仓库的 `main` 分支（免费版 GitHub 账号需将仓库设为 `Public`）；
2. 打开仓库 `Settings → Pages`，将 `Build and deployment → Source` 设为 **GitHub Actions**；
3. 推送后 `.github/workflows/deploy.yml` 会自动运行测试、构建并部署 `dist/`。
