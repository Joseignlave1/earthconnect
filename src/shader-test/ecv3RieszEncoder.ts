import { getPipelineCompileQueue, type DeferredComputePipeline } from './pipeline-queue.ts'
import { VIRTUAL_TILE_INNER, VIRTUAL_TILE_SIZE } from './virtual-tiles.ts'

export const ECV3_FLAG_RIESZ8 = 2
export const ECV3_FLAG_RIESZ_RESIDUAL = 4
export const ECV3_FLAG_RIESZ_DCT = 8

function decodeFloat16Local(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1
  const exp = (bits >>> 10) & 0x1f
  const frac = bits & 0x03ff
  if (exp === 0) return sign * 2 ** -14 * (frac / 1024)
  if (exp === 31) return frac === 0 ? sign * Infinity : Number.NaN
  return sign * 2 ** (exp - 15) * (1 + frac / 1024)
}

export function unpackEcv3RieszParams(aux: number): { scale: number; nzPower: number } {
  const rawScale = decodeFloat16Local(aux & 0xffff)
  const rawNz = decodeFloat16Local((aux >>> 16) & 0xffff)
  return {
    scale: Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 90,
    nzPower: Number.isFinite(rawNz) && rawNz > 0 ? rawNz : 0,
  }
}

export function isEcv3RieszTile(entry: { flags: number }): boolean {
  return (entry.flags & ECV3_FLAG_RIESZ8) !== 0
}

export function isEcv3RieszResidual(entry: { flags: number }): boolean {
  return (entry.flags & ECV3_FLAG_RIESZ_RESIDUAL) !== 0
}

export function isEcv3RieszDct(entry: { flags: number }): boolean {
  return (entry.flags & ECV3_FLAG_RIESZ_DCT) !== 0
}

const RIESZ_FFT_SIZE = VIRTUAL_TILE_SIZE // 512
const RIESZ_PIXELS = RIESZ_FFT_SIZE * RIESZ_FFT_SIZE // 262,144
export const RIESZ_PARENT_GRAD_CAPACITY = 64 // 64 non-leaf parent layers * 1 MiB (packed f16x2) = 64 MiB

const rieszFftCommonWgsl = /* wgsl */ `
const N: u32 = 512u;
const PI: f32 = 3.141592653589793;
const TWO_PI: f32 = 6.283185307179586;
const HALF_PI_OVER_N: f32 = 0.0030679615757712823; // pi / 1024
const DCT_C0_FWD: f32 = 0.04419417382415922; // sqrt(1 / 512)
const DCT_CK_FWD: f32 = 0.0625; // sqrt(2 / 512)
const DCT_C0_INV: f32 = 22.627416997969522; // sqrt(512)
const DCT_CK_INV: f32 = 16.0; // sqrt(512 / 2)

struct RieszParams {
  scale: f32,
  nzPower: f32,
  aspectX: f32,
  aspectY: f32,
  srcWidth: u32,
  srcHeight: u32,
  // bit 0: hasParent residual, bit 1: DCT-II/DST-II symmetric Riesz
  modeFlags: u32,
  parentOx: u32,
  parentOy: u32,
  parentGradLayer: i32,
  parentNormalLayer: i32,
  writeGradLayer: i32,
}

var<workgroup> smem: array<vec2f, 512>;

fn bitrev9(v: u32) -> u32 {
  return reverseBits(v) >> 23u;
}

fn fft512(tid: u32, dir: f32) {
  for (var s = 0u; s < 9u; s++) {
    let halfLen = 1u << s;
    let blockLen = halfLen << 1u;
    let block = tid / halfLen;
    let j = tid % halfLen;
    let i0 = block * blockLen + j;
    let i1 = i0 + halfLen;
    let angle = dir * (TWO_PI / f32(blockLen)) * f32(j);
    let w = vec2f(cos(angle), sin(angle));
    let a = smem[i0];
    let b = smem[i1];
    let wb = vec2f(w.x * b.x - w.y * b.y, w.x * b.y + w.y * b.x);
    smem[i0] = a + wb;
    smem[i1] = a - wb;
    workgroupBarrier();
  }
}

fn dctFwdVal(k: u32, y: vec2f) -> f32 {
  let ang = HALF_PI_OVER_N * f32(k);
  let sc = select(DCT_CK_FWD, DCT_C0_FWD, k == 0u);
  return (y.x * cos(ang) + y.y * sin(ang)) * sc;
}

fn dctInvInput(k: u32, c: f32, cRev: f32) -> vec2f {
  if (k == 0u) {
    return vec2f(c * DCT_C0_INV, 0.0);
  }
  let ang = HALF_PI_OVER_N * f32(k);
  let cs = cos(ang);
  let sn = sin(ang);
  let re = c * DCT_CK_INV;
  let im = cRev * DCT_CK_INV;
  return vec2f(re * cs + im * sn, re * sn - im * cs);
}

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
`

const rieszRowFwdWgsl = /* wgsl */ `
${rieszFftCommonWgsl}

@group(0) @binding(0) var srcU: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> outA: array<vec2f>;
@group(0) @binding(2) var<uniform> p: RieszParams;

fn sampleU(x: i32, y: i32) -> f32 {
  let sw = i32(p.srcWidth);
  let sh = i32(p.srcHeight);
  if (sw == 512 && sh == 512) {
    return textureLoad(srcU, vec2i(x, y), 0).r;
  }
  let fx = (f32(x) + 0.5) * (f32(sw) / 512.0) - 0.5;
  let fy = (f32(y) + 0.5) * (f32(sh) / 512.0) - 0.5;
  let ix = i32(floor(fx));
  let iy = i32(floor(fy));
  let maxX = sw - 1;
  let maxY = sh - 1;
  let wx = catmullWeights(fx - f32(ix));
  if (sh == 512) {
    let sy = clamp(y, 0, maxY);
    let v =
      textureLoad(srcU, vec2i(clamp(ix - 1, 0, maxX), sy), 0).r * wx[0] +
      textureLoad(srcU, vec2i(clamp(ix, 0, maxX), sy), 0).r * wx[1] +
      textureLoad(srcU, vec2i(clamp(ix + 1, 0, maxX), sy), 0).r * wx[2] +
      textureLoad(srcU, vec2i(clamp(ix + 2, 0, maxX), sy), 0).r * wx[3];
    return clamp(v, 0.0, 1.0);
  }
  let wy = catmullWeights(fy - f32(iy));
  var sum = 0.0;
  for (var j = 0; j < 4; j++) {
    let sy = clamp(iy + j - 1, 0, maxY);
    let r =
      textureLoad(srcU, vec2i(clamp(ix - 1, 0, maxX), sy), 0).r * wx[0] +
      textureLoad(srcU, vec2i(clamp(ix, 0, maxX), sy), 0).r * wx[1] +
      textureLoad(srcU, vec2i(clamp(ix + 1, 0, maxX), sy), 0).r * wx[2] +
      textureLoad(srcU, vec2i(clamp(ix + 2, 0, maxX), sy), 0).r * wx[3];
    sum += r * wy[j];
  }
  return clamp(sum, 0.0, 1.0);
}

@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wgId: vec3u, @builtin(local_invocation_index) tid: u32) {
  let y = wgId.x;
  let invScale = 1.0 / max(p.scale, 1e-4);
  let base = y * N;
  if ((p.modeFlags & 2u) != 0u) {
    let uEven = (sampleU(i32(2u * tid), i32(y)) * 255.0 - 128.0) * invScale;
    let uOdd = (sampleU(i32(2u * tid + 1u), i32(y)) * 255.0 - 128.0) * invScale;
    smem[bitrev9(tid)] = vec2f(uEven, 0.0);
    smem[bitrev9(511u - tid)] = vec2f(uOdd, 0.0);
    workgroupBarrier();
    fft512(tid, -1.0);
    outA[base + tid] = vec2f(dctFwdVal(tid, smem[tid]), 0.0);
    outA[base + tid + 256u] = vec2f(dctFwdVal(tid + 256u, smem[tid + 256u]), 0.0);
    return;
  }
  let u0 = (sampleU(i32(tid), i32(y)) * 255.0 - 128.0) * invScale;
  let u1 = (sampleU(i32(tid + 256u), i32(y)) * 255.0 - 128.0) * invScale;
  smem[bitrev9(tid)] = vec2f(u0, 0.0);
  smem[bitrev9(tid + 256u)] = vec2f(u1, 0.0);
  workgroupBarrier();
  fft512(tid, -1.0);
  outA[base + tid] = smem[tid];
  outA[base + tid + 256u] = smem[tid + 256u];
}
`

const rieszColFwdRieszWgsl = /* wgsl */ `
${rieszFftCommonWgsl}

@group(0) @binding(0) var<storage, read> inA: array<vec2f>;
@group(0) @binding(1) var<storage, read_write> outX: array<vec2f>;
@group(0) @binding(2) var<storage, read_write> outY: array<vec2f>;
@group(0) @binding(3) var<uniform> p: RieszParams;

// Exact analytic 5x5 Gaussian-derivative unit-norm Riesz multipliers (Mx, My) = (Hx/G, Hy/G).
// Hx and Hy are purely imaginary: (a + i*b) * (i*m) = (-b*m, a*m).
fn applyRiesz(kx: u32, ky: u32, fu: vec2f) -> array<vec2f, 2> {
  let wx = (TWO_PI / 512.0) * f32(kx);
  let wy = (TWO_PI / 512.0) * f32(ky);
  let sx = (6.0 + 8.0 * cos(wx) + 2.0 * cos(2.0 * wx)) * 0.0625;
  let sy = (6.0 + 8.0 * cos(wy) + 2.0 * cos(2.0 * wy)) * 0.0625;
  let dxIm = (2.0 * sin(wx) + sin(2.0 * wx)) * 0.25;
  let dyIm = (2.0 * sin(wy) + sin(2.0 * wy)) * 0.25;
  let hxIm = -sy * dxIm * p.aspectX;
  let hyIm = dyIm * sx * p.aspectY;
  let g = sqrt(hxIm * hxIm + hyIm * hyIm);
  if (g <= 1e-6) {
    return array<vec2f, 2>(vec2f(0.0), vec2f(0.0));
  }
  let invG = 1.0 / g;
  let mx = hxIm * invG;
  let my = hyIm * invG;
  return array<vec2f, 2>(vec2f(-fu.y * mx, fu.x * mx), vec2f(-fu.y * my, fu.x * my));
}

fn applyDctRiesz(kx: u32, ky: u32, fu: f32) -> vec2f {
  let wx = (PI / 512.0) * f32(kx);
  let wy = (PI / 512.0) * f32(ky);
  let sx = (6.0 + 8.0 * cos(wx) + 2.0 * cos(2.0 * wx)) * 0.0625;
  let sy = (6.0 + 8.0 * cos(wy) + 2.0 * cos(2.0 * wy)) * 0.0625;
  let dx = (2.0 * sin(wx) + sin(2.0 * wx)) * 0.25;
  let dy = (2.0 * sin(wy) + sin(2.0 * wy)) * 0.25;
  let hx = sy * dx * p.aspectX;
  let hy = -dy * sx * p.aspectY;
  let g = sqrt(hx * hx + hy * hy);
  if (g <= 1e-6) {
    return vec2f(0.0);
  }
  let invG = fu / g;
  return vec2f(hx * invG, hy * invG);
}

@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wgId: vec3u, @builtin(local_invocation_index) tid: u32) {
  let x = wgId.x;
  if ((p.modeFlags & 2u) != 0u) {
    smem[bitrev9(tid)] = vec2f(inA[(2u * tid) * N + x].x, 0.0);
    smem[bitrev9(511u - tid)] = vec2f(inA[(2u * tid + 1u) * N + x].x, 0.0);
    workgroupBarrier();
    fft512(tid, -1.0);
    let fu0 = dctFwdVal(tid, smem[tid]);
    let fu1 = dctFwdVal(tid + 256u, smem[tid + 256u]);
    let r0 = applyDctRiesz(x, tid, fu0);
    let r1 = applyDctRiesz(x, tid + 256u, fu1);
    let dstColX = (x + 511u) & 511u;
    let dstRowY0 = (tid + 511u) & 511u;
    let dstRowY1 = tid + 255u;
    outX[tid * N + dstColX] = vec2f(select(r0.x, 0.0, x == 0u), 0.0);
    outX[(tid + 256u) * N + dstColX] = vec2f(select(r1.x, 0.0, x == 0u), 0.0);
    outY[dstRowY0 * N + x] = vec2f(select(r0.y, 0.0, tid == 0u), 0.0);
    outY[dstRowY1 * N + x] = vec2f(r1.y, 0.0);
    return;
  }
  smem[bitrev9(tid)] = inA[tid * N + x];
  smem[bitrev9(tid + 256u)] = inA[(tid + 256u) * N + x];
  workgroupBarrier();
  fft512(tid, -1.0);
  let r0 = applyRiesz(x, tid, smem[tid]);
  let r1 = applyRiesz(x, tid + 256u, smem[tid + 256u]);
  outX[tid * N + x] = r0[0];
  outY[tid * N + x] = r0[1];
  outX[(tid + 256u) * N + x] = r1[0];
  outY[(tid + 256u) * N + x] = r1[1];
}
`

const rieszColInvWgsl = /* wgsl */ `
${rieszFftCommonWgsl}

struct ColInvMode {
  // 0 = FFT inverse, 1 = IDCT-II, 2 = IDST-II
  mode: u32,
}

@group(0) @binding(0) var<storage, read> inSpec: array<vec2f>;
@group(0) @binding(1) var<storage, read_write> outCol: array<vec2f>;
@group(0) @binding(2) var<uniform> cfg: ColInvMode;

@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wgId: vec3u, @builtin(local_invocation_index) tid: u32) {
  let x = wgId.x;
  let k0 = tid;
  let k1 = tid + 256u;
  if (cfg.mode == 0u) {
    smem[bitrev9(k0)] = inSpec[k0 * N + x];
    smem[bitrev9(k1)] = inSpec[k1 * N + x];
    workgroupBarrier();
    fft512(tid, 1.0);
    outCol[k0 * N + x] = smem[k0];
    outCol[k1 * N + x] = smem[k1];
    return;
  }
  let isSin = cfg.mode == 2u;
  let i0 = select(k0, 511u - k0, isSin);
  let i1 = select(k1, 511u - k1, isSin);
  let r0 = select(512u - k0, k0 - 1u, isSin);
  let r1 = select(512u - k1, k1 - 1u, isSin);
  let c0 = inSpec[i0 * N + x].x;
  let c0Rev = select(0.0, inSpec[r0 * N + x].x, k0 > 0u);
  let c1 = inSpec[i1 * N + x].x;
  let c1Rev = inSpec[r1 * N + x].x;
  smem[bitrev9(k0)] = dctInvInput(k0, c0, c0Rev);
  smem[bitrev9(k1)] = dctInvInput(k1, c1, c1Rev);
  workgroupBarrier();
  fft512(tid, 1.0);
  let invN = 1.0 / 512.0;
  let evenVal = smem[tid].x * invN;
  let oddSign = select(1.0, -1.0, isSin);
  let oddVal = smem[511u - tid].x * invN * oddSign;
  outCol[(2u * tid) * N + x] = vec2f(evenVal, 0.0);
  outCol[(2u * tid + 1u) * N + x] = vec2f(oddVal, 0.0);
}
`

const rieszRowInvComposeWgsl = /* wgsl */ `
${rieszFftCommonWgsl}

@group(0) @binding(0) var<storage, read> inAx: array<vec2f>;
@group(0) @binding(1) var<storage, read> inBy: array<vec2f>;
@group(0) @binding(2) var<storage, read_write> parentGradBuf: array<u32>;
@group(0) @binding(3) var parentNormalTex: texture_2d_array<f32>;
@group(0) @binding(4) var outNormal: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(5) var<uniform> p: RieszParams;

fn loadParentGradAt(px: i32, py: i32) -> vec2f {
  let cx = clamp(px, 0, 511);
  let cy = clamp(py, 0, 511);
  if (p.parentGradLayer >= 0) {
    let idx = u32(p.parentGradLayer) * 262144u + u32(cy) * N + u32(cx);
    return unpack2x16float(parentGradBuf[idx]);
  }
  let n = textureLoad(parentNormalTex, vec2i(cx, cy), p.parentNormalLayer, 0).rgb;
  let nx = n.x * 2.0 - 1.0;
  let ny = n.y * 2.0 - 1.0;
  let nz = max(n.z, 0.05);
  return vec2f(nx / nz, ny / nz);
}

fn sampleParentGrad(x: u32, y: u32) -> vec2f {
  let fx = 0.75 + f32(p.parentOx) * 254.0 + 0.5 * f32(x);
  let fy = 0.75 + f32(p.parentOy) * 254.0 + 0.5 * f32(y);
  let ix = i32(floor(fx));
  let iy = i32(floor(fy));
  let wx = catmullWeights(fx - f32(ix));
  let wy = catmullWeights(fy - f32(iy));
  var sum = vec2f(0.0);
  for (var j = 0; j < 4; j++) {
    let sy = iy + j - 1;
    let r =
      loadParentGradAt(ix - 1, sy) * wx[0] +
      loadParentGradAt(ix, sy) * wx[1] +
      loadParentGradAt(ix + 1, sy) * wx[2] +
      loadParentGradAt(ix + 2, sy) * wx[3];
    sum += r * wy[j];
  }
  return sum;
}

fn finishPixel(x: u32, y: u32, dgx: f32, dgy: f32) {
  var g = vec2f(dgx, dgy);
  if ((p.modeFlags & 1u) != 0u) {
    let pg = sampleParentGrad(x, y);
    let nzP = inverseSqrt(pg.x * pg.x + pg.y * pg.y + 1.0);
    let wMod = select(1.0, pow(nzP, p.nzPower), p.nzPower > 0.0);
    g = pg + g / max(wMod, 0.05);
  }
  g = clamp(g, vec2f(-64.0), vec2f(64.0));
  if (p.writeGradLayer >= 0) {
    let idx = u32(p.writeGradLayer) * 262144u + y * N + x;
    parentGradBuf[idx] = pack2x16float(g);
  }
  let tn = normalize(vec3f(g.x, g.y, 1.0));
  textureStore(outNormal, vec2i(i32(x), i32(y)), vec4f(tn.x * 0.5 + 0.5, tn.y * 0.5 + 0.5, max(0.0, tn.z), 1.0));
}

@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wgId: vec3u, @builtin(local_invocation_index) tid: u32) {
  let y = wgId.x;
  let base = y * N;
  if ((p.modeFlags & 2u) != 0u) {
    let k0 = tid;
    let k1 = tid + 256u;
    let invN = 1.0 / 512.0;
    // IDST-II along row for dgx (inAx holds Gx after col IDCT-II)
    let x0 = inAx[base + (511u - k0)].x;
    let x0Rev = select(0.0, inAx[base + (k0 - 1u)].x, k0 > 0u);
    let x1 = inAx[base + (511u - k1)].x;
    let x1Rev = inAx[base + (k1 - 1u)].x;
    smem[bitrev9(k0)] = dctInvInput(k0, x0, x0Rev);
    smem[bitrev9(k1)] = dctInvInput(k1, x1, x1Rev);
    workgroupBarrier();
    fft512(tid, 1.0);
    let dgxEven = smem[tid].x * invN;
    let dgxOdd = -smem[511u - tid].x * invN;
    workgroupBarrier();
    // IDCT-II along row for dgy (inBy holds Gy after col IDST-II)
    let y0 = inBy[base + k0].x;
    let y0Rev = select(0.0, inBy[base + (512u - k0)].x, k0 > 0u);
    let y1 = inBy[base + k1].x;
    let y1Rev = inBy[base + (512u - k1)].x;
    smem[bitrev9(k0)] = dctInvInput(k0, y0, y0Rev);
    smem[bitrev9(k1)] = dctInvInput(k1, y1, y1Rev);
    workgroupBarrier();
    fft512(tid, 1.0);
    let dgyEven = smem[tid].x * invN;
    let dgyOdd = smem[511u - tid].x * invN;
    finishPixel(2u * tid, y, dgxEven, dgyEven);
    finishPixel(2u * tid + 1u, y, dgxOdd, dgyOdd);
    return;
  }
  let invN2 = 1.0 / 262144.0;

  // Inverse row FFT for dgx
  smem[bitrev9(tid)] = inAx[base + tid];
  smem[bitrev9(tid + 256u)] = inAx[base + tid + 256u];
  workgroupBarrier();
  fft512(tid, 1.0);
  let dgx0 = smem[tid].x * invN2;
  let dgx1 = smem[tid + 256u].x * invN2;
  workgroupBarrier();

  // Inverse row FFT for dgy
  smem[bitrev9(tid)] = inBy[base + tid];
  smem[bitrev9(tid + 256u)] = inBy[base + tid + 256u];
  workgroupBarrier();
  fft512(tid, 1.0);
  let dgy0 = smem[tid].x * invN2;
  let dgy1 = smem[tid + 256u].x * invN2;

  finishPixel(tid, y, dgx0, dgy0);
  finishPixel(tid + 256u, y, dgx1, dgy1);
}
`

type DeferredRieszPipelines = {
  rowFwd: DeferredComputePipeline
  colFwdRiesz: DeferredComputePipeline
  colInv: DeferredComputePipeline
  rowInvCompose: DeferredComputePipeline
}

const deferredRieszPipelinesCache = new WeakMap<GPUDevice, DeferredRieszPipelines>()

/** Queue async compilation of the 4 ECV3 Bounded Riesz 2D FFT compute pipelines. */
export function warmRieszPipelines(device: GPUDevice): DeferredRieszPipelines {
  let handles = deferredRieszPipelinesCache.get(device)
  if (!handles) {
    const queue = getPipelineCompileQueue(device)
    const reg = (order: number, label: string, code: string) =>
      queue.registerCompute(order, () => ({
        label,
        layout: 'auto',
        compute: {
          module: device.createShaderModule({ label, code }),
          entryPoint: 'main',
        },
      }))
    handles = {
      rowFwd: reg(18, 'ECV3 Riesz row forward FFT', rieszRowFwdWgsl),
      colFwdRiesz: reg(19, 'ECV3 Riesz col forward FFT + multiply', rieszColFwdRieszWgsl),
      colInv: reg(20, 'ECV3 Riesz col inverse FFT', rieszColInvWgsl),
      rowInvCompose: reg(21, 'ECV3 Riesz row inverse FFT + compose', rieszRowInvComposeWgsl),
    }
    deferredRieszPipelinesCache.set(device, handles)
  }
  return handles
}

export type RieszNormalParams = {
  scale: number
  nzPower: number
  radiusMeters: number
  cols: number
  rows: number
  tx: number
  ty: number
  srcWidth: number
  srcHeight: number
  hasParent: boolean
  isDct?: boolean
  parentGradLayer: number
  parentNormalLayer: number
  writeGradLayer: number
}

function externalImageSize(source: ImageBitmap | VideoFrame): [number, number] {
  if ('displayWidth' in source) return [source.displayWidth, source.displayHeight]
  return [source.width, source.height]
}

/**
 * Reconstructs a 512x512 unit-normal tile (plus optional packed f16 parent gradient layer for
 * non-leaf tiles) from a single-channel 8-bit Bounded Riesz AV1 image via a 512x512 radix-2 2D FFT.
 */
export class RieszToNormalEncoder {
  private readonly device: GPUDevice
  private readonly capacity: number
  private readonly pipelines: DeferredRieszPipelines
  private readonly srcScratch: GPUTexture
  private readonly bufA: GPUBuffer
  private readonly bufB: GPUBuffer
  private readonly bufX: GPUBuffer
  private readonly bufY: GPUBuffer
  readonly parentGradBuf: GPUBuffer
  private readonly paramBuffer: GPUBuffer
  private readonly colInvModeBuf: GPUBuffer
  private readonly uniformStride: number
  private readonly paramData = new ArrayBuffer(48)
  private readonly paramF32 = new Float32Array(this.paramData)
  private readonly paramU32 = new Uint32Array(this.paramData)
  private readonly paramI32 = new Int32Array(this.paramData)

  constructor(device: GPUDevice, capacity: number, parentGradCapacity = RIESZ_PARENT_GRAD_CAPACITY) {
    this.device = device
    this.capacity = Math.max(1, capacity)
    this.pipelines = warmRieszPipelines(device)
    this.srcScratch = device.createTexture({
      label: 'ECV3 Riesz mono input scratch',
      size: [RIESZ_FFT_SIZE, RIESZ_FFT_SIZE, this.capacity],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    })
    const complexBytes = RIESZ_PIXELS * 8 // 512*512 * vec2f = 2 MiB
    const makeScratch = (label: string) =>
      device.createBuffer({ label, size: complexBytes, usage: GPUBufferUsage.STORAGE })
    this.bufA = makeScratch('ECV3 Riesz FFT bufA')
    this.bufB = makeScratch('ECV3 Riesz FFT bufB')
    this.bufX = makeScratch('ECV3 Riesz FFT bufX')
    this.bufY = makeScratch('ECV3 Riesz FFT bufY')
    this.parentGradBuf = device.createBuffer({
      label: 'ECV3 Riesz non-leaf parent gradient cache (f16x2)',
      size: Math.max(1, parentGradCapacity) * RIESZ_PIXELS * 4,
      usage: GPUBufferUsage.STORAGE,
    })
    this.uniformStride = Math.max(48, device.limits.minUniformBufferOffsetAlignment)
    this.paramBuffer = device.createBuffer({
      label: 'ECV3 Riesz params',
      size: this.uniformStride * this.capacity,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    this.colInvModeBuf = device.createBuffer({
      label: 'ECV3 Riesz colInv modes',
      size: this.uniformStride * 3,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    const modeWord = new Uint32Array(1)
    for (let m = 0; m < 3; m++) {
      modeWord[0] = m
      device.queue.writeBuffer(this.colInvModeBuf, m * this.uniformStride, modeWord)
    }
  }

  /** Stage decoded mono 8-bit Riesz source image into the batch's scratch layer. */
  stage(source: ImageBitmap | VideoFrame, batchIndex: number): { srcWidth: number; srcHeight: number } | null {
    const [srcWidth, srcHeight] = externalImageSize(source)
    if (srcWidth <= 0 || srcHeight <= 0 || srcWidth > RIESZ_FFT_SIZE || srcHeight > RIESZ_FFT_SIZE) return null
    const layer = batchIndex % this.capacity
    this.device.queue.copyExternalImageToTexture(
      { source },
      { texture: this.srcScratch, origin: [0, 0, layer], premultipliedAlpha: false },
      [srcWidth, srcHeight],
    )
    return { srcWidth, srcHeight }
  }

  encode(
    encoder: GPUCommandEncoder,
    batchIndex: number,
    params: RieszNormalParams,
    parentNormalArrayView: GPUTextureView,
    outNormalView: GPUTextureView,
  ) {
    const layer = batchIndex % this.capacity
    const latMid = Math.PI * 0.5 - ((params.ty + 0.5) * Math.PI) / params.rows
    const dxM = Math.max(
      params.radiusMeters * Math.max(Math.cos(latMid), 0.02) * ((2 * Math.PI) / (params.cols * VIRTUAL_TILE_INNER)),
      1.0,
    )
    const dyM = Math.max(params.radiusMeters * (Math.PI / (params.rows * VIRTUAL_TILE_INNER)), 1.0)
    const dxy = Math.sqrt(dxM * dyM)

    this.paramF32[0] = Math.max(params.scale, 1e-4)
    this.paramF32[1] = Math.max(params.nzPower, 0)
    this.paramF32[2] = dxy / dxM
    this.paramF32[3] = dxy / dyM
    this.paramU32[4] = params.srcWidth
    this.paramU32[5] = params.srcHeight
    this.paramU32[6] = (params.hasParent ? 1 : 0) | (params.isDct ? 2 : 0)
    this.paramU32[7] = params.tx & 1
    this.paramU32[8] = params.ty & 1
    this.paramI32[9] = params.parentGradLayer
    this.paramI32[10] = params.parentNormalLayer
    this.paramI32[11] = params.writeGradLayer

    const uniformOffset = layer * this.uniformStride
    this.device.queue.writeBuffer(this.paramBuffer, uniformOffset, this.paramData)
    const uniformBinding: GPUBufferBinding = { buffer: this.paramBuffer, offset: uniformOffset, size: 48 }

    const pRowFwd = this.pipelines.rowFwd.get()
    const pColFwd = this.pipelines.colFwdRiesz.get()
    const pColInv = this.pipelines.colInv.get()
    const pRowInv = this.pipelines.rowInvCompose.get()

    const srcView = this.srcScratch.createView({
      dimension: '2d',
      baseArrayLayer: layer,
      arrayLayerCount: 1,
      baseMipLevel: 0,
      mipLevelCount: 1,
    })

    const bgRowFwd = this.device.createBindGroup({
      layout: pRowFwd.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: srcView },
        { binding: 1, resource: { buffer: this.bufA } },
        { binding: 2, resource: uniformBinding },
      ],
    })
    const bgColFwd = this.device.createBindGroup({
      layout: pColFwd.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.bufA } },
        { binding: 1, resource: { buffer: this.bufX } },
        { binding: 2, resource: { buffer: this.bufY } },
        { binding: 3, resource: uniformBinding },
      ],
    })
    const modeXOffset = (params.isDct ? 1 : 0) * this.uniformStride
    const modeYOffset = (params.isDct ? 2 : 0) * this.uniformStride
    const bgColInvX = this.device.createBindGroup({
      layout: pColInv.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.bufX } },
        { binding: 1, resource: { buffer: this.bufA } },
        { binding: 2, resource: { buffer: this.colInvModeBuf, offset: modeXOffset, size: 4 } },
      ],
    })
    const bgColInvY = this.device.createBindGroup({
      layout: pColInv.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.bufY } },
        { binding: 1, resource: { buffer: this.bufB } },
        { binding: 2, resource: { buffer: this.colInvModeBuf, offset: modeYOffset, size: 4 } },
      ],
    })
    const bgRowInv = this.device.createBindGroup({
      layout: pRowInv.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.bufA } },
        { binding: 1, resource: { buffer: this.bufB } },
        { binding: 2, resource: { buffer: this.parentGradBuf } },
        { binding: 3, resource: parentNormalArrayView },
        { binding: 4, resource: outNormalView },
        { binding: 5, resource: uniformBinding },
      ],
    })

    const pass = encoder.beginComputePass({ label: 'ECV3 Riesz 2D FFT -> normal' })
    pass.setPipeline(pRowFwd)
    pass.setBindGroup(0, bgRowFwd)
    pass.dispatchWorkgroups(RIESZ_FFT_SIZE)

    pass.setPipeline(pColFwd)
    pass.setBindGroup(0, bgColFwd)
    pass.dispatchWorkgroups(RIESZ_FFT_SIZE)

    pass.setPipeline(pColInv)
    pass.setBindGroup(0, bgColInvX)
    pass.dispatchWorkgroups(RIESZ_FFT_SIZE)
    pass.setBindGroup(0, bgColInvY)
    pass.dispatchWorkgroups(RIESZ_FFT_SIZE)

    pass.setPipeline(pRowInv)
    pass.setBindGroup(0, bgRowInv)
    pass.dispatchWorkgroups(RIESZ_FFT_SIZE)
    pass.end()
  }

  destroy() {
    this.srcScratch.destroy()
    this.bufA.destroy()
    this.bufB.destroy()
    this.bufX.destroy()
    this.bufY.destroy()
    this.parentGradBuf.destroy()
    this.paramBuffer.destroy()
    this.colInvModeBuf.destroy()
  }
}
