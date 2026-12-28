import multer from 'multer';
import os from 'node:os';
import fs from 'node:fs/promises';
import { importMedia } from '../services/horizontalLibrary.js';

export function uploadLibrary(db,kind) {
  const accept = multer({dest:os.tmpdir(),limits:{files:20,fileSize:(kind==='music'?10:30)*1024*1024,fields:0}}).array('files',20);
  return (req,res) => accept(req,res,async err=>{
    if (err) return res.status(400).json({error:err.message});
    const files = req.files || [];
    try { res.json(await importMedia(db,files,kind)); }
    catch(e) { res.status(e.status||500).json({error:e.status?e.message:'Error al guardar el recurso'}); }
    finally { await Promise.allSettled(files.map(f=>fs.unlink(f.path))); }
  });
}
