import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import sharp from 'sharp'
import { SEVEN_ZIP } from '../src/utils/archiveExtractor.js'
import { prepareBatchPackage, clearBatchPackage, finishBatchPackage, packageMatchesPhotos } from '../src/services/batchPackage.service.js'
import { parseArchiveList, safeMember } from '../src/utils/batchArchive.js'

const stl = Buffer.alloc(134)
stl.writeUInt32LE(1, 80)
const pic = await sharp({ create: { width: 20, height: 20, channels: 3, background: 'pink' } }).png().toBuffer()
const picture = 'STL_123_foto_123.png'
const rar = 'C:/Program Files/WinRAR/rar.exe'
const has7z = (() => { try { execFileSync(SEVEN_ZIP, ['i'], { windowsHide: true }); return true } catch { return false } })()
const check = (name, fn) => test(name, { skip: !has7z }, fn)

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stlhub-package-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = path.join(root, 'uploads/telegram_downloads_organized/Lote Ø con espacios')
  const write = (name, value, dir = source) => {
    const f = path.join(dir, name)
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, value)
    return f
  }
  write(picture, pic)
  const archive = (name, entries, flags = []) => {
    const dir = fs.mkdtempSync(path.join(root, 'data-'))
    for (const [n, v] of Object.entries(entries)) write(n, v, dir)
    const output = path.join(root, name)
    const tool = name.endsWith('.rar') ? rar : SEVEN_ZIP
    execFileSync(tool, ['a', ...flags, output, ...fs.readdirSync(dir)], { cwd: dir, windowsHide: true, stdio: 'pipe' })
    return output
  }
  const unpack = output => {
    const dir = fs.mkdtempSync(path.join(root, 'read-'))
    execFileSync(SEVEN_ZIP, ['x', '-y', '-o' + dir, output], { cwd: root, windowsHide: true })
    return fs.readdirSync(dir, { recursive: true }).filter(f => fs.statSync(path.join(dir, f)).isFile())
      .map(f => f.replaceAll('\\', '/')).sort()
  }
  return { root, source, write, archive, unpack, prep: () => prepareBatchPackage(source, { root, reserveBytes: 0 }) }
}

check('ZIP limpio reutilizado, galería externa fuera y caché invalidada al cambiar el origen', async t => {
  const { root, source, archive, write, prep } = fixture(t)
  const zip = write('main.zip', fs.readFileSync(archive('source.zip', { 'sub/base.stl': stl, 'readme.txt': 'Guía de montaje' })))
  const result = await prep()
  assert.equal(result.archive, zip)
  assert.equal(result.bytes, fs.statSync(zip).size)
  assert.equal(result.images.length, 1)
  assert.equal(result.version, (await prep()).version)
  write('otra pieza.OBJ', 'v 0 1 2')
  const next = await prep()
  assert.notEqual(result.version, next.version)
  assert.equal(next.models, 2)
  assert.equal(next.ext, '7z')
  await clearBatchPackage(source, root)
  assert.equal(fs.existsSync(zip), true)
  assert.equal(fs.existsSync(next.archive), false)
})

check('quita ejecutables, accesos, anuncios y previews sin modificar el ZIP ni las mallas', async t => {
  const { archive, write, unpack, prep, root } = fixture(t)
  const input = archive('ad.zip', {
    'sub/pieza.stl': stl, 'Join telegram.txt': 't.me/dummy', 'Leer.txt': 'Join our channel',
    'canal.html': 'advert', 'pago.url': 'link', 'licencia.txt': 'Copyright by artist',
    'setup.EXE': 'mock', 'sub/a.PS1': 'mock', 'sub/obj.stl.cmd': 'mock',
    'Canal.png': await sharp(pic).resize(15).png().toBuffer(),
    'sub/GUÍA.txt': 'Instrucciones de montaje', 'sub/pieza 2.lys': 'PROYECTO',
    'sub/._foto.png': Buffer.from([0, 5, 22, 7]), 'sub/firmware.dat': Buffer.from('7f454c460001','hex'),
  })
  const original = fs.readFileSync(input)
  const file = write('modelo.zip', original)
  const out = await prep()
  assert.deepEqual(fs.readFileSync(file), original)
  assert.equal(out.edited, 1)
  assert.equal(out.ext, 'zip')
  assert.deepEqual(unpack(out.archive), ['licencia.txt', 'sub/GUÍA.txt', 'sub/pieza 2.lys', 'sub/pieza.stl'])
  assert.deepEqual(execFileSync(SEVEN_ZIP, ['x', '-so', out.archive, 'sub/pieza.stl'], { windowsHide: true }), stl)
  assert.equal(out.images.length, 2)
  assert.ok(out.images.every(n => fs.existsSync(path.join(root, 'uploads', n))))
})

check('repara las fotos internas al reutilizar la caché sin modificar la entrega ni las externas', async t => {
  const { root, archive, write, prep, source } = fixture(t)
  const internal = await sharp(pic).resize(15).png().toBuffer()
  write('modelo.zip', fs.readFileSync(archive('modelo.zip', { 'modelo.stl': stl, 'foto.png': internal })))
  const external = path.join(source, picture)
  const before = fs.statSync(external)
  const first = await prep()
  const preview = path.join(root, 'uploads', first.images.find(n => n.startsWith('batch_previews/')))
  if (process.platform !== 'win32') {
    fs.chmodSync(path.dirname(preview), 0o700)
    fs.chmodSync(preview, 0o600)
  }
  const next = await prep()
  assert.deepEqual(next.images, first.images)
  assert.equal(next.mtime, first.mtime)
  assert.deepEqual(fs.readFileSync(preview), internal)
  assert.equal(fs.statSync(external).mode, before.mode)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.dirname(preview)).mode & 0o7777, 0o2710)
    assert.equal(fs.statSync(preview).mode & 0o7777, 0o640)
  }
})

check('ZIP disfrazado de ejecutable se recupera. Doble extensión ejecutable se omite', async t => {
  const { archive, write, unpack, prep } = fixture(t)
  write('modelo.EXE', fs.readFileSync(archive('fake.zip', { 'figura.STL': stl, 'photo.js': 'mock' })))
  write('otra.stl.exe', 'mock')
  const out = await prep()
  assert.equal(out.ext, 'zip')
  assert.deepEqual(unpack(out.archive), ['figura.STL'])
})

check('no confunde SCP con Telegram y protege piezas nuevas al limpiar tras una subida', async t => {
  const { root, source, archive, write, prep } = fixture(t)
  fs.unlinkSync(path.join(source, picture))
  write('demo.zip', fs.readFileSync(archive('preview.zip', { 'Pieza.STL': stl, 'IMG.jpg': pic, 'ad.url': 'link' })))
  const [a, b] = await Promise.all([prep(), prep()])
  assert.equal(a.archive, b.archive)
  assert.equal(a.images.length, 1)
  assert.equal(packageMatchesPhotos(source, a.images, root), true)
  assert.equal(packageMatchesPhotos(path.join(root, 'uploads/batch_imports', path.basename(source)), a.images, root), false)
  const late = write('late.stl', stl)
  assert.equal(await finishBatchPackage(source, a.version, root), false)
  assert.ok(fs.existsSync(late))
  const now = await prep()
  assert.equal(now.models, 2)
  assert.equal(await finishBatchPackage(source, now.version, root), true)
  assert.equal(fs.existsSync(source), false)
  assert.equal(fs.existsSync(now.archive), false)
})

check('un 3MF con contenido activo no se mutila ni se publica y un STL sin extensión se recupera', async t => {
  const { archive, write, prep, unpack } = fixture(t)
  const project = fs.readFileSync(archive('project.zip', { '3D/3dmodel.model': '<model/>', 'x.bat': 'mock' }))
  const f = write('model.3mf', project)
  await assert.rejects(prep(), /Proyecto 3D/)
  assert.deepEqual(fs.readFileSync(f), project)
  fs.unlinkSync(f)
  write('figure', stl)
  write('setup.sh', '#!/bin/sh')
  write('Readme.txt', 'https://t.me/advert')
  write('Assembly.txt', 'Print settings and assembly')
  assert.deepEqual(unpack((await prep()).archive), ['Assembly.txt', 'figure.stl'])
})

check('la inspección rechaza comprimidos excesivamente anidados sin borrar el primero', async t => {
  const { archive, write, prep } = fixture(t)
  let entries = { 'piece.stl': stl }
  for (let n = 0; n < 6; ++n) entries = { 'inner.zip': fs.readFileSync(archive('layer' + n + '.zip', entries)) }
  const f = write('top.zip', fs.readFileSync(archive('nested.zip', entries)))
  await assert.rejects(prep(), /niveles/)
  assert.equal(fs.existsSync(f), true)
})

check('archivo anidado contaminado se limpia desde el interior sin perder piezas homónimas', async t => {
  const { archive, write, unpack, prep } = fixture(t)
  const nested = archive('inner.7z', { 'base.stl': stl, 'run.sh': '#!/bin/sh', 'add.html': 'promo' })
  const deep = archive('middle.zip', { 'inner.7z': fs.readFileSync(nested), 'base.stl': stl })
  write('big.zip', fs.readFileSync(archive('outer.zip', { 'part.zip': fs.readFileSync(deep), 'base.stl': stl })))
  const out = await prep()
  assert.equal(out.models, 3)
  assert.deepEqual(unpack(out.archive), ['big/base.stl', 'big/part/base.stl', 'big/part/inner/base.stl'])
})

check('proyectos 3MF, texturas y datos de impresión se conservan sin desarmar', async t => {
  const { archive, write, unpack, prep } = fixture(t)
  const project = fs.readFileSync(archive('3mf.zip', { '3D/3dmodel.model': '<model/>', 'Metadata/thumbnail.png': pic }))
  write('pieza.3mf', project)
  write('archivo.obj', 'mtllib forma.mtl')
  write('forma.mtl', 'map_Kd color.png')
  write('color.png', pic)
  write('textures/albedo.png', pic)
  write('part.scad', 'cube(12);')
  write('print.gcode', '; start')
  const out = await prep()
  assert.equal(out.images.length, 1)
  assert.deepEqual(unpack(out.archive), ['archivo.obj', 'color.png', 'forma.mtl', 'part.scad', 'pieza.3mf', 'print.gcode', 'textures/albedo.png'])
  assert.deepEqual(execFileSync(SEVEN_ZIP, ['x', '-so', out.archive, 'pieza.3mf'], { windowsHide: true }), project)
})

check('volúmenes 7z.001 reales se inspeccionan juntos. Una parte ausente impide entregar incluso con otros STL', async t => {
  const { root, archive, write, prep, unpack } = fixture(t)
  archive('split.7z', { 'one.obj': randomBytes(3600) }, ['-v1k'])
  const parts = fs.readdirSync(root).filter(n => n.startsWith('split.7z.')).sort()
  for (const name of parts) if (!name.endsWith('002')) write(name, fs.readFileSync(path.join(root, name)))
  write('extra.stl', stl)
  await assert.rejects(prep(), /volúmenes/)
  write(parts[1], fs.readFileSync(path.join(root, parts[1])))
  const out = await prep()
  assert.deepEqual(unpack(out.archive), ['extra.stl', ...parts])
})

test('RAR real por partes con publicidad y modelo se reconstruye sin la publicidad', { skip: !has7z || !fs.existsSync(rar) }, async t => {
  const { root, archive, write, unpack, prep } = fixture(t)
  archive('rarpack.rar', { 'a.obj': randomBytes(540_000), 'AD.url': 'publicidad' }, ['-v200k'])
  for (const name of fs.readdirSync(root).filter(n => n.endsWith('.rar'))) write(name, fs.readFileSync(path.join(root, name)))
  assert.deepEqual(unpack((await prep()).archive), ['rarpack/a.obj'])
})

check('rechaza archivo cifrado o dañado, enlaces y paquete sin modelo sin borrar el origen', async t => {
  const { source, archive, write, prep } = fixture(t)
  const f = write('a.zip', fs.readFileSync(archive('bad.zip', { 'bad.exe': 'mock' })))
  await assert.rejects(prep(), /modelo reconocible/)
  write('a.zip', fs.readFileSync(archive('sealed.zip', { 'model.stl': stl }, ['-ptest-only'])))
  await assert.rejects(prep(), /cifrado/)
  write('a.zip', 'broken')
  write('b.stl', stl)
  await assert.rejects(prep())
  assert.equal(fs.readFileSync(f, 'utf8'), 'broken')
  fs.linkSync(path.join(source, 'b.stl'), path.join(source, 'c.stl'))
  await assert.rejects(prep(), /enlazado/)
})

test('no se aceptan rutas ambiguas, enlaces ni entradas duplicadas', () => {
  for (const s of ['../a.stl', '/etc/a', 'dir/../b', 'C:\\foo', 'base. ', 'a\\..\\b', 'a:b', 'a\nb']) assert.throws(() => safeMember(s))
  const list = '\nType = zip\n----------\nPath = a.stl\nSize = 10\n'
  assert.throws(() => parseArchiveList(list + 'Attributes = lrwxrwxrwx\n'))
  assert.throws(() => parseArchiveList(list + 'Hard Link = file1\n'))
  assert.throws(() => parseArchiveList(list + '\nPath = a.STL\nSize = 4\n'))
})
