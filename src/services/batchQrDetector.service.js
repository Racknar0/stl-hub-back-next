import { readFile } from 'node:fs/promises'
import sharp from 'sharp'

const inputOptions = { limitInputPixels: 36_000_000 }
const readerOptions = {
  formats: ['QRCode'],
  maxNumberOfSymbols: 16,
  returnErrors: true,
  tryDenoise: true,
}

let modulePromise

function getReader() {
  modulePromise ??= (async () => {
    const reader = await import('zxing-wasm/reader')
    const wasmBinary = await readFile(new URL(import.meta.resolve('zxing-wasm/reader/zxing_reader.wasm')))
    await reader.prepareZXingModule({ overrides: { wasmBinary }, fireImmediately: true })
    return reader
  })().catch(error => {
    modulePromise = undefined
    throw error
  })
  return modulePromise
}

export function boundedBox(points, scaleX, scaleY, width, height) {
  const x = points.map(point => point?.x * scaleX)
  const y = points.map(point => point?.y * scaleY)
  if (![...x, ...y].every(Number.isFinite)) return null
  const left = Math.max(0, Math.floor(Math.min(...x)))
  const top = Math.max(0, Math.floor(Math.min(...y)))
  const right = Math.min(width, Math.ceil(Math.max(...x)))
  const bottom = Math.min(height, Math.ceil(Math.max(...y)))
  return right > left && bottom > top ? { left, top, width: right - left, height: bottom - top } : null
}

export async function inspectBatchQrImage(input) {
  const metadata = await sharp(input, inputOptions).metadata()
  const rotated = metadata.orientation >= 5 && metadata.orientation <= 8
  const width = rotated ? metadata.height : metadata.width
  const height = rotated ? metadata.width : metadata.height
  const { data, info } = await sharp(input, inputOptions)
    .rotate()
    .resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#fff' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  const { readBarcodes } = await getReader()
  const codes = await readBarcodes({ data, width: info.width, height: info.height }, readerOptions)
  const findings = []
  for (const code of codes) {
    const { topLeft, topRight, bottomRight, bottomLeft } = code.position
    const box = boundedBox([topLeft, topRight, bottomRight, bottomLeft], width / info.width, height / info.height, width, height)
    if (box) findings.push({ kind: code.isValid ? 'decoded' : 'possible', box })
    else if (code.isValid) throw new Error('No se pudo ubicar un QR leído')
  }
  return { width, height, findings }
}

function intersects(a, b) {
  return a.left < b.left + b.width && b.left < a.left + a.width &&
    a.top < b.top + b.height && b.top < a.top + a.height
}

export function blurRegions({ width, height, findings }) {
  const unique = new Map()
  for (const f of findings) {
    if (f.decision !== 'blur') continue
    const box = f.manualBox || f.box
    const key = [box.left, box.top, box.width, box.height].join(',')
    if (!unique.has(key) || f.kind !== 'text') unique.set(key, { box, kind: f.kind })
  }
  const regions = [...unique.values()].map(({box, kind}) => {
    // En un enlace horizontal el margen depende de la altura de la letra, no del largo del enlace.
    const pad = kind === 'text' ? Math.max(2, Math.min(6, Math.ceil(Math.min(box.width, box.height) * 0.08)))
      : Math.max(8, Math.ceil(Math.max(box.width, box.height) * 0.18))
    return boundedBox([
      { x: box.left - pad, y: box.top - pad },
      { x: box.left + box.width + pad, y: box.top + box.height + pad },
    ], 1, 1, width, height)
  })
  if (regions.some(region => !region)) throw new Error('La zona a desenfocar no es válida')
  return regions
}

export async function blurBatchQrImage(input, { width, height, findings }) {
  const approved = findings.filter(finding => finding.decision === 'blur')
  const regions = blurRegions({ width, height, findings })
  if (!regions.length) return null

  const verificationRegions = [
    ...regions,
    ...approved.filter(finding => finding.kind === 'decoded' && finding.detectedBox).map(finding => finding.detectedBox),
  ]
  const original = await sharp(input, inputOptions).rotate().png().toBuffer()
  for (const strength of [0.32, 0.65]) {
    const layers = []
    for (const region of regions) {
      const sigma = Math.min(1000, Math.max(12, Math.min(region.width, region.height) * strength))
      const patch = await sharp(original, inputOptions).extract(region).blur(sigma).png().toBuffer()
      layers.push({ input: patch, left: region.left, top: region.top })
    }
    const edited = await sharp(original, inputOptions).composite(layers).png().toBuffer()
    const review = await inspectBatchQrImage(edited)
    const stillReadable = review.findings.some(finding =>
      finding.kind === 'decoded' && verificationRegions.some(region => intersects(region, finding.box)))
    if (!stillReadable) return edited
  }
  throw new Error('Un QR se sigue leyendo después del desenfoque')
}
