// @/gfx: 2D and 3D graphics for apps, by DirectX's names, drawn by the GPU
// where the system reaches one (the HAL: on the web, through WebGPU) and by
// the CPU where it doesn't (the HEL), without the app knowing. An app has a
// <SwapChain>, and draws each frame on its context:
//
//   const KNOT = CreateTorusKnot();
//   <SwapChain width={320} height={240} onRender={(context, ms) => {
//     context.Clear(0x000040);
//     context.SetTransform("WORLD", MatrixRotationAxis([0, 1, 0], ms / 1000));
//     context.SetMaterial({ Diffuse: 0xc0c0c0 });
//     context.DrawIndexedPrimitive(KNOT);
//     context.ColorFill(0, 0, 40, 8, 0xff0000);
//   }} />
export {
  CreateSphere,
  CreateSurface,
  CreateTorusKnot,
  DeviceContext,
} from "./context";
export type {
  Light,
  Material,
  Mesh,
  Rect,
  Texture,
  TransformState,
} from "./context";
export { CreateDevice, EnumAdapters } from "./device";
export type { AdapterDesc, Device, Hal, PresentResult } from "./device";
export * from "./math";
export { RaytracingAccelerationStructure } from "./rays";
export type { Capsule, DispatchRaysDesc } from "./rays";
export {
  FUZZ,
  LIQUID,
  MASKED,
  NO_CAMERA,
  NO_SHADOW,
  ROUND,
  SKY,
  TRIANGLE,
  TextureTable,
  TriangleAccelerationStructure,
} from "./triangles";
export type {
  DispatchTriangleRaysDesc,
  PixelTexture,
  PointLight,
} from "./triangles";
export { SwapChain } from "./swapchain";
export type { FrameStatistics } from "./swapchain";
