import type { DecodedHeight10 } from './ecv3Decoders.ts'
import { getPipelineCompileQueue, type DeferredComputePipeline } from './pipeline-queue.ts'
import { VIRTUAL_TILE_GUTTER, VIRTUAL_TILE_INNER, VIRTUAL_TILE_SIZE } from './virtual-tiles.ts'

const heightToNormalWgsl = (sampleType: 'u32' | 'f32') => /* wgsl */ `
struct HeightNormalParams {
  relief: f32,
  dyM: f32,
  dxEqM: f32,
  latTopRad: f32,
  dLatPerPx: f32,
  tileSize: u32,
  spanM: f32,
  invMaxVal: f32,
  srcWidth: u32,
  srcHeight: u32,
  _pad0: u32,
  _pad1: u32,
}

@group(0) @binding(0) var height: texture_2d<${sampleType}>;
@group(0) @binding(1) var outNormal: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var<uniform> p: HeightNormalParams;

// 5x5 Gaussian-derivative kernel (wSmooth=[1,4,6,4,1]/16, wDeriv=[-1,-2,0,2,1]/8 => scale 1/128).
// Fits strictly within GUTTER=2 for all inner pixels [2..509] (zero tile seams).
// Each 8x8 workgroup stages a 12x12 shared-memory apron once, cutting global loads from 25/px to ~2.25/px.
const W_SMOOTH = array<f32, 5>(1.0, 4.0, 6.0, 4.0, 1.0);
const W_DERIV  = array<f32, 5>(-1.0, -2.0, 0.0, 2.0, 1.0);

var<workgroup> tileH: array<f32, 144>;

fn catmullWeights(t: f32) -> array<f32, 4> {
  let t2 = t * t;
  let t3 = t2 * t;
  return array<f32, 4>(
    -0.5 * t + t2 - 0.5 * t3,
    1.0 - 2.5 * t2 + 1.5 * t3,
    0.5 * t + 2.0 * t2 - 1.5 * t3,
    -0.5 * t2 + 0.5 * t3,
  );
}

fn loadHeightSample(pos: vec2i) -> f32 {
  let sw = i32(p.srcWidth);
  let sh = i32(p.srcHeight);
  let sizeI = i32(p.tileSize);
  if (sw == sizeI && sh == sizeI) {
    let clamped = clamp(pos, vec2i(0), vec2i(sizeI - 1));
    return f32(textureLoad(height, clamped, 0).r);
  }
  let fx = (f32(pos.x) + 0.5) * (f32(sw) / f32(sizeI)) - 0.5;
  let fy = (f32(pos.y) + 0.5) * (f32(sh) / f32(sizeI)) - 0.5;
  let ix = i32(floor(fx));
  let iy = i32(floor(fy));
  let wx = catmullWeights(fx - f32(ix));
  let wy = catmullWeights(fy - f32(iy));
  let maxX = sw - 1;
  let maxY = sh - 1;
  var sum = 0.0;
  for (var j = 0; j < 4; j++) {
    let sy = clamp(iy + j - 1, 0, maxY);
    let r0 = f32(textureLoad(height, vec2i(clamp(ix - 1, 0, maxX), sy), 0).r);
    let r1 = f32(textureLoad(height, vec2i(clamp(ix, 0, maxX), sy), 0).r);
    let r2 = f32(textureLoad(height, vec2i(clamp(ix + 1, 0, maxX), sy), 0).r);
    let r3 = f32(textureLoad(height, vec2i(clamp(ix + 2, 0, maxX), sy), 0).r);
    sum += (r0 * wx[0] + r1 * wx[1] + r2 * wx[2] + r3 * wx[3]) * wy[j];
  }
  return sum;
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(local_invocation_index) localIdx: u32,
) {
  let sizeI = i32(p.tileSize);
  let base = vec2i(wgId.xy) * 8 - vec2i(2);
  for (var idx = localIdx; idx < 144u; idx = idx + 64u) {
    let lx = i32(idx % 12u);
    let ly = i32(idx / 12u);
    tileH[idx] = loadHeightSample(base + vec2i(lx, ly)) * p.invMaxVal * p.spanM;
  }
  workgroupBarrier();

  let x = i32(gid.x);
  let y = i32(gid.y);
  if (x >= sizeI || y >= sizeI) { return; }

  let cx = i32(lid.x) + 2;
  let cy = i32(lid.y) + 2;
  var gx = 0.0;
  var gy = 0.0;
  for (var dy = -2; dy <= 2; dy++) {
    let wsY = W_SMOOTH[dy + 2];
    let wdY = W_DERIV[dy + 2];
    let rowBase = (cy + dy) * 12 + cx;
    for (var dx = -2; dx <= 2; dx++) {
      let h = tileH[rowBase + dx];
      gx += h * W_DERIV[dx + 2] * wsY;
      gy += h * W_SMOOTH[dx + 2] * wdY;
    }
  }
  let dhEast  = gx * 0.0078125 * p.relief;
  let dhSouth = gy * 0.0078125 * p.relief;

  let lat = p.latTopRad - (f32(y) + 0.5) * p.dLatPerPx;
  let dxM = max(p.dxEqM * max(cos(lat), 0.02), 1.0);
  let dyM = max(p.dyM, 1.0);

  let tn = normalize(vec3f(-dhEast / dxM, dhSouth / dyM, 1.0));
  textureStore(outNormal, vec2i(x, y), vec4f(tn.x * 0.5 + 0.5, tn.y * 0.5 + 0.5, max(0.0, tn.z), 1.0));
}
`

const albedoCompositeWgsl = /* wgsl */ `
struct AlbedoCompositeParams {
  tileSize: u32,
  srcWidth: u32,
  srcHeight: u32,
  hasAlpha: u32,
}

@group(0) @binding(0) var srcRgb: texture_2d<f32>;
@group(0) @binding(1) var srcAlpha: texture_2d<f32>;
@group(0) @binding(2) var outTile: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(3) var<uniform> p: AlbedoCompositeParams;

fn catmullWeights(t: f32) -> array<f32, 4> {
  let t2 = t * t;
  let t3 = t2 * t;
  return array<f32, 4>(
    -0.5 * t + t2 - 0.5 * t3,
    1.0 - 2.5 * t2 + 1.5 * t3,
    0.5 * t + 2.0 * t2 - 1.5 * t3,
    -0.5 * t2 + 0.5 * t3,
  );
}

fn sampleRgb(pos: vec2i) -> vec3f {
  let sw = i32(p.srcWidth);
  let sh = i32(p.srcHeight);
  let sizeI = i32(p.tileSize);
  if (sw == sizeI && sh == sizeI) {
    return textureLoad(srcRgb, pos, 0).rgb;
  }
  let fx = (f32(pos.x) + 0.5) * (f32(sw) / f32(sizeI)) - 0.5;
  let fy = (f32(pos.y) + 0.5) * (f32(sh) / f32(sizeI)) - 0.5;
  let ix = i32(floor(fx));
  let iy = i32(floor(fy));
  let maxX = sw - 1;
  let maxY = sh - 1;
  let wx = catmullWeights(fx - f32(ix));
  if (sh == sizeI) {
    let sy = clamp(pos.y, 0, maxY);
    let c =
      textureLoad(srcRgb, vec2i(clamp(ix - 1, 0, maxX), sy), 0).rgb * wx[0] +
      textureLoad(srcRgb, vec2i(clamp(ix, 0, maxX), sy), 0).rgb * wx[1] +
      textureLoad(srcRgb, vec2i(clamp(ix + 1, 0, maxX), sy), 0).rgb * wx[2] +
      textureLoad(srcRgb, vec2i(clamp(ix + 2, 0, maxX), sy), 0).rgb * wx[3];
    return clamp(c, vec3f(0.0), vec3f(1.0));
  }
  let wy = catmullWeights(fy - f32(iy));
  var sum = vec3f(0.0);
  for (var j = 0; j < 4; j++) {
    let sy = clamp(iy + j - 1, 0, maxY);
    let r =
      textureLoad(srcRgb, vec2i(clamp(ix - 1, 0, maxX), sy), 0).rgb * wx[0] +
      textureLoad(srcRgb, vec2i(clamp(ix, 0, maxX), sy), 0).rgb * wx[1] +
      textureLoad(srcRgb, vec2i(clamp(ix + 1, 0, maxX), sy), 0).rgb * wx[2] +
      textureLoad(srcRgb, vec2i(clamp(ix + 2, 0, maxX), sy), 0).rgb * wx[3];
    sum += r * wy[j];
  }
  return clamp(sum, vec3f(0.0), vec3f(1.0));
}

fn sampleAlpha(pos: vec2i) -> f32 {
  if (p.hasAlpha == 0u) { return 1.0; }
  let sw = i32(p.srcWidth);
  let sh = i32(p.srcHeight);
  let sizeI = i32(p.tileSize);
  if (sw == sizeI && sh == sizeI) {
    return textureLoad(srcAlpha, pos, 0).r;
  }
  let fx = (f32(pos.x) + 0.5) * (f32(sw) / f32(sizeI)) - 0.5;
  let fy = (f32(pos.y) + 0.5) * (f32(sh) / f32(sizeI)) - 0.5;
  let ix = i32(floor(fx));
  let iy = i32(floor(fy));
  let tx = clamp(fx - f32(ix), 0.0, 1.0);
  let ty = clamp(fy - f32(iy), 0.0, 1.0);
  let x0 = clamp(ix, 0, sw - 1);
  let x1 = clamp(ix + 1, 0, sw - 1);
  let y0 = clamp(iy, 0, sh - 1);
  let y1 = clamp(iy + 1, 0, sh - 1);
  let a00 = textureLoad(srcAlpha, vec2i(x0, y0), 0).r;
  let a10 = textureLoad(srcAlpha, vec2i(x1, y0), 0).r;
  let a01 = textureLoad(srcAlpha, vec2i(x0, y1), 0).r;
  let a11 = textureLoad(srcAlpha, vec2i(x1, y1), 0).r;
  return mix(mix(a00, a10, tx), mix(a01, a11, tx), ty);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let sizeI = i32(p.tileSize);
  let x = i32(gid.x);
  let y = i32(gid.y);
  if (x >= sizeI || y >= sizeI) { return; }
  let pos = vec2i(x, y);
  textureStore(outTile, pos, vec4f(sampleRgb(pos), sampleAlpha(pos)));
}
`

type DeferredHeightPipelines = { u16: DeferredComputePipeline; bitmap: DeferredComputePipeline }
const deferredHeightPipelinesCache = new WeakMap<GPUDevice, DeferredHeightPipelines>()
const deferredAlbedoCompositeCache = new WeakMap<GPUDevice, DeferredComputePipeline>()

/** Queue async compilation of the two ECV3 height-to-normal pipelines before the first tile arrives. */
export function warmHeightPipelines(device: GPUDevice): DeferredHeightPipelines {
  let handles = deferredHeightPipelinesCache.get(device)
  if (!handles) {
    const queue = getPipelineCompileQueue(device)
    const reg = (order: number, label: string, sampleType: 'u32' | 'f32') =>
      queue.registerCompute(order, () => ({
        label,
        layout: 'auto',
        compute: {
          module: device.createShaderModule({ label, code: heightToNormalWgsl(sampleType) }),
          entryPoint: 'main',
        },
      }))
    handles = {
      u16: reg(16, 'ECV3 height10 to normal', 'u32'),
      bitmap: reg(72, 'ECV3 bitmap height to normal', 'f32'),
    }
    deferredHeightPipelinesCache.set(device, handles)
  }
  return handles
}

/** Queue async compilation of the ECV3 albedo resize / dual-OBU alpha composite pipeline. */
export function warmAlbedoCompositePipeline(device: GPUDevice): DeferredComputePipeline {
  let handle = deferredAlbedoCompositeCache.get(device)
  if (!handle) {
    const queue = getPipelineCompileQueue(device)
    handle = queue.registerCompute(17, () => ({
      label: 'ECV3 albedo composite',
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ label: 'ECV3 albedo composite', code: albedoCompositeWgsl }),
        entryPoint: 'main',
      },
    }))
    deferredAlbedoCompositeCache.set(device, handle)
  }
  return handle
}

export type HeightNormalParams = {
  spanM: number
  relief: number
  radiusMeters: number
  cols: number
  rows: number
  ty: number
}

function externalImageSize(source: ImageBitmap | VideoFrame): [number, number] {
  if ('displayWidth' in source) return [source.displayWidth, source.displayHeight]
  return [source.width, source.height]
}

/** Fuse height unpacking (including sub-resolution Catmull-Rom upsampling) into normals. */
export class HeightToNormalEncoder {
  private readonly device: GPUDevice
  private readonly capacity: number
  private readonly tileSize: number
  private readonly pipelines: DeferredHeightPipelines
  private readonly heightU16Scratch: GPUTexture
  private heightBitmapScratch: GPUTexture | null = null
  private readonly paramBuffer: GPUBuffer
  private readonly uniformStride: number
  private readonly normalData = new ArrayBuffer(48)
  private readonly normalF32 = new Float32Array(this.normalData)
  private readonly normalU32 = new Uint32Array(this.normalData)

  constructor(device: GPUDevice, capacity: number, tileSize = VIRTUAL_TILE_SIZE) {
    this.device = device
    this.capacity = capacity
    this.tileSize = tileSize
    this.pipelines = warmHeightPipelines(device)
    this.heightU16Scratch = this.createHeightScratch('r16uint')
    this.uniformStride = Math.max(48, device.limits.minUniformBufferOffsetAlignment)
    this.paramBuffer = device.createBuffer({
      label: 'ECV3 height-to-normal params',
      size: this.uniformStride * capacity,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
  }

  private createHeightScratch(format: 'r16uint' | 'rgba16float') {
    const usage = GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
    return this.device.createTexture({
      label: `ECV3 ${format} height staging`,
      size: [this.tileSize, this.tileSize, this.capacity],
      format,
      usage: format === 'rgba16float' ? usage | GPUTextureUsage.RENDER_ATTACHMENT : usage,
    })
  }

  private stageInput(source: DecodedHeight10 | ImageBitmap, layer: number) {
    const origin = [0, 0, layer]
    if ('yPlane' in source) {
      const srcWidth = source.width ?? this.tileSize
      const srcHeight = source.height ?? this.tileSize
      this.device.queue.writeTexture(
        { texture: this.heightU16Scratch, origin },
        source.yPlane,
        { bytesPerRow: source.bytesPerRow, rowsPerImage: srcHeight },
        [srcWidth, srcHeight],
      )
      return {
        texture: this.heightU16Scratch,
        pipeline: this.pipelines.u16.get(),
        invMaxVal: 1 / Math.max(1, source.maxVal),
        srcWidth,
        srcHeight,
      }
    }
    const srcWidth = Math.min(this.tileSize, source.width || this.tileSize)
    const srcHeight = Math.min(this.tileSize, source.height || this.tileSize)
    const texture = (this.heightBitmapScratch ??= this.createHeightScratch('rgba16float'))
    this.device.queue.copyExternalImageToTexture({ source }, { texture, origin }, [srcWidth, srcHeight])
    return { texture, pipeline: this.pipelines.bitmap.get(), invMaxVal: 1, srcWidth, srcHeight }
  }

  private writeParams(
    { relief, radiusMeters, cols, rows, ty, spanM }: HeightNormalParams,
    invMaxVal: number,
    srcWidth: number,
    srcHeight: number,
    offset: number,
  ) {
    const totalY = rows * VIRTUAL_TILE_INNER
    const totalX = cols * VIRTUAL_TILE_INNER
    const dLatPerPx = Math.PI / totalY
    this.normalF32[0] = relief
    this.normalF32[1] = (Math.PI * radiusMeters) / totalY
    this.normalF32[2] = (2 * Math.PI * radiusMeters) / totalX
    this.normalF32[3] = Math.PI * 0.5 - (ty * VIRTUAL_TILE_INNER - VIRTUAL_TILE_GUTTER) * dLatPerPx
    this.normalF32[4] = dLatPerPx
    this.normalU32[5] = this.tileSize
    this.normalF32[6] = spanM
    this.normalF32[7] = invMaxVal
    this.normalU32[8] = srcWidth
    this.normalU32[9] = srcHeight
    this.normalU32[10] = 0
    this.normalU32[11] = 0
    this.device.queue.writeBuffer(this.paramBuffer, offset, this.normalData)
  }

  encode(
    encoder: GPUCommandEncoder,
    source: DecodedHeight10 | ImageBitmap,
    params: HeightNormalParams,
    layer: number,
    output: GPUTextureView,
  ) {
    const { texture, pipeline, invMaxVal, srcWidth, srcHeight } = this.stageInput(source, layer)
    const offset = layer * this.uniformStride
    this.writeParams(params, invMaxVal, srcWidth, srcHeight, offset)
    const bindings = this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: texture.createView({ dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1 }) },
        { binding: 1, resource: output },
        { binding: 2, resource: { buffer: this.paramBuffer, offset, size: this.normalData.byteLength } },
      ],
    })
    const groupCount = Math.ceil(this.tileSize / 8)
    const pass = encoder.beginComputePass({ label: 'ECV3 height-to-normal' })
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, bindings)
    pass.dispatchWorkgroups(groupCount, groupCount)
    pass.end()
  }

  destroy() {
    this.heightU16Scratch.destroy()
    this.heightBitmapScratch?.destroy()
    this.paramBuffer.destroy()
  }
}

/** Lazily-allocated GPU resampler and dual-OBU alpha compositor for rectangular or coastal albedo tiles. */
export class AlbedoTileCompositor {
  private readonly device: GPUDevice
  private readonly capacity: number
  private readonly tileSize: number
  private readonly pipeline: DeferredComputePipeline
  private readonly paramBuffer: GPUBuffer
  private readonly uniformStride: number
  private readonly paramU32 = new Uint32Array(4)
  private rgbScratch: GPUTexture | null = null
  private alphaScratch: GPUTexture | null = null

  constructor(device: GPUDevice, capacity: number, tileSize = VIRTUAL_TILE_SIZE) {
    this.device = device
    this.capacity = capacity
    this.tileSize = tileSize
    this.pipeline = warmAlbedoCompositePipeline(device)
    this.uniformStride = Math.max(16, device.limits.minUniformBufferOffsetAlignment)
    this.paramBuffer = device.createBuffer({
      label: 'ECV3 albedo composite params',
      size: this.uniformStride * capacity,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
  }

  private createScratch(label: string) {
    return this.device.createTexture({
      label,
      size: [this.tileSize, this.tileSize, this.capacity],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    })
  }

  stage(
    source: ImageBitmap | VideoFrame,
    alphaSource: ImageBitmap | VideoFrame | undefined,
    layer: number,
  ): { srcWidth: number; srcHeight: number; hasAlpha: boolean } | null {
    const [rawW, rawH] = externalImageSize(source)
    const srcWidth = Math.min(this.tileSize, rawW || this.tileSize)
    const srcHeight = Math.min(this.tileSize, rawH || this.tileSize)
    const rgbTex = (this.rgbScratch ??= this.createScratch('ECV3 albedo rgb scratch'))
    this.device.queue.copyExternalImageToTexture(
      { source },
      { texture: rgbTex, origin: [0, 0, layer], colorSpace: 'srgb', premultipliedAlpha: false },
      [srcWidth, srcHeight],
    )
    if (alphaSource) {
      const alphaTex = (this.alphaScratch ??= this.createScratch('ECV3 albedo alpha scratch'))
      this.device.queue.copyExternalImageToTexture(
        { source: alphaSource },
        { texture: alphaTex, origin: [0, 0, layer], colorSpace: 'srgb', premultipliedAlpha: false },
        [srcWidth, srcHeight],
      )
    }
    return { srcWidth, srcHeight, hasAlpha: Boolean(alphaSource) }
  }

  encode(
    encoder: GPUCommandEncoder,
    layer: number,
    srcWidth: number,
    srcHeight: number,
    hasAlpha: boolean,
    output: GPUTextureView,
  ) {
    const rgbTex = this.rgbScratch
    if (!rgbTex) return
    const alphaTex = hasAlpha && this.alphaScratch ? this.alphaScratch : rgbTex
    const offset = layer * this.uniformStride
    this.paramU32[0] = this.tileSize
    this.paramU32[1] = srcWidth
    this.paramU32[2] = srcHeight
    this.paramU32[3] = hasAlpha ? 1 : 0
    this.device.queue.writeBuffer(this.paramBuffer, offset, this.paramU32)
    const pipeline = this.pipeline.get()
    const bindings = this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: rgbTex.createView({ dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1 }) },
        { binding: 1, resource: alphaTex.createView({ dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1 }) },
        { binding: 2, resource: output },
        { binding: 3, resource: { buffer: this.paramBuffer, offset, size: this.paramU32.byteLength } },
      ],
    })
    const groupCount = Math.ceil(this.tileSize / 8)
    const pass = encoder.beginComputePass({ label: 'ECV3 albedo composite' })
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, bindings)
    pass.dispatchWorkgroups(groupCount, groupCount)
    pass.end()
  }

  destroy() {
    this.rgbScratch?.destroy()
    this.alphaScratch?.destroy()
    this.paramBuffer.destroy()
  }
}
