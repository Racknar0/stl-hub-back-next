// Ensayo privado, sin llamadas a redes sociales. Una lámina por canal si aún no existe.
import { letterSheet } from '../src/services/horizontalScenes.js';

const prepare=process.argv.includes('--prepare');
const receipts=process.argv.slice(2).filter(s=>/^[a-f0-9]{64}$/.test(s));
if (!prepare && receipts.length!==3) throw new Error('Usa --prepare o los tres hashes revisados');
for (const [index,theme] of ['atelier','gallery','studio'].entries()) {
  const {cost,cached,hash}=await letterSheet(theme,{prepare,approve:receipts[index]});
  console.log(JSON.stringify({theme,hash,cost,cached}));
}
