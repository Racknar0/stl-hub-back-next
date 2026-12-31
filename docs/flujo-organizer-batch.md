# De Telegram Organizer a Upload Batch

## Orden de trabajo y pausas

1. **Organizer.** Clasifica en orden de llegada. Agrupa cada modelo con sus partes y fotos. Lleva a la papelera recuperable la publicidad y las copias confirmadas, dejando una entrega completa.
2. **Upload Batch.** Escanea las carpetas clasificadas. Genera los metadatos que falten, revisa el resultado y corrige los errores evidentes. Compara con Similares antes de seleccionar las fichas.
3. **Revisión previa a la subida.** Selecciona solo el lote revisado. Comprueba portadas, galería, QR y publicidad de canales de Telegram, incluidas las imágenes extraídas. Revisa también las omisiones de la inspección automática del paquete.
4. **Subida.** Si la orden incluye subir y no quedan dudas, usa Auto distribuir con el peso final de cada paquete, verifica principal y respaldos y confirma el lote en la cola habitual. Informa al arrancar y comprueba el resultado.

**Una duda que necesite al usuario pausa el lote completo en la etapa actual.** Resuelve automáticamente lo evidente. Ante una asociación incierta, posible duplicado, foto incorrecta, QR o enlace que no se pueda ocultar sin estropear la imagen, o una duda de contenido o permisos, aplica estas reglas.

- Avisa en el chat en cuanto lo detectes. Indica la etapa, cuántos casos hay, sus ID o nombres, el motivo, dónde verlos y qué decisión falta. Si hay varios ya identificados, envía una sola lista. Si los filtros no muestran todos los casos, enlaza el informe con las excepciones.
- Guarda el punto de pausa y los ID afectados en el manifiesto. En Organizer, no inicies el escaneo de Upload Batch. En Upload Batch, no avances otras fichas, no repartas cuentas y no envíes una parte del lote mientras esperas. Si hay trabajos ya enviados, informa de su estado y deja que terminen sin reiniciar servicios ni repetir envíos.
- Espera a que el usuario comunique que lo resolvió o indique qué hacer con los casos señalados. El paso del tiempo o un cambio de contador no sustituyen su aviso. Vuelve a leer la cola y los archivos afectados, respeta las decisiones manuales y retoma en el punto guardado. Evita repetir comprobaciones ya válidas sobre archivos sin cambios.
- Si todo está claro y la orden ya autoriza la subida, continúa sin pedir otro visto bueno. No esperes una respuesta por cada modelo ni publiques por tandas mientras revisas los demás, salvo instrucción expresa.

## Alcance de la orden

- «Organiza» detiene el trabajo tras preparar las carpetas. «Revisa» o «déjamelo listo» llega hasta los borradores y las excepciones, sin subir.
- «Súbeme todos los que hay en el Organizer» incluye clasificar, escanear, completar metadatos, revisar, asignar y enviar a la cola normal de subida. El worker puede publicar al terminar. Limita la autorización a los archivos presentes al comenzar, salvo indicación expresa. No mezcles borradores previos ni descargados después. Una petición de explicar o implementar el flujo no es una orden de subida.
- Codex coordina el recorrido desde el chat. El sistema manual sigue disponible. Usa los servicios y controladores del proyecto y las rutas administrativas con permisos existentes. Respeta AGENTS.md. No escribas directamente en MySQL, no copies código al VPS ni expongas secretos. Usa ssh-vps default. Si falta acceso, documenta el bloqueo. No simules una ejecución.

## 1. Cerrar el lote

Registra hora, canal, nombres, tamaños, identificadores, carpetas existentes y borradores previos. Verifica que no estén cambiando y aparta descargas incompletas. Guarda en AI-Worker un manifiesto por ejecución que relacione origen, destino, ID del borrador y motivo. Reanuda usando ese manifiesto si se interrumpe.

## 2. Organizer

- La descarga guarda el canal, mensaje y adjunto en TelegramFileHistory. La consulta administrativa `GET /api/telegram/history?channelName=...` devuelve las métricas del canal. Añade `&messageId=...` para consultar el archivo o usa `?assetId=...` para buscar la procedencia de una publicación. Los bytes evitados son una estimación por archivo omitido y trabajo. Las partes de un modelo comparten ficha.
- En el listado, `identicalTo` y la marca COPIA indican igualdad binaria. Antes de apartar una copia, comprueba que queda una entrega íntegra y que no se rompe un conjunto multipartes. Dos comprimidos diferentes de la misma escultura aún requieren Similares. Para recuperar un archivo usa el mismo ID inicial y final y pulsa Recuperar una copia. No altera el avance normal.
- Para incorporar manifiestos verificados del mismo canal, empaqueta en orden cronológico con `node scripts/import-telegram-history.js --pack Canal Resultado.json`. Pasa la salida por entrada estándar al mismo script con `--preview` y comprueba los totales antes de `--apply`. Repite con `--index` para verificar las huellas de las rutas aún disponibles en el VPS. No se descargan archivos de MEGA. No atribuyas fecha de descarga ni huella a archivos ausentes.
- Recorre en orden de llegada las descargas de uploads/telegram_downloads. Usa las operaciones de src/routes/telegram/organizer.routes.js. Verifica visualmente qué imágenes pertenecen a cada archivo. Un anuncio intercalado no cambia la asociación.
- Agrupa entregas multipartes completas y variantes complementarias del mismo modelo en una carpeta. Conserva nombres y extensión de los volúmenes. No mezcles esculturas diferentes de un mismo personaje.
- Ante falta de foto busca en el archivo, también en archivos anidados de imágenes. Lee solo entradas de imagen acotadas, sin ejecutar contenido, con límites de tamaño y tiempo. Si se confirma que no hay ninguna foto útil, manda a papelera recuperable. Un archivo ilegible o una asociación incierta queda aparte para revisión.
- Separa publicidad y duplicados comprobados antes del Batch. Compara contenido, no solo títulos. Respeta material adicional y versiones. Conserva un ejemplar íntegro. Nada de purgas globales. Verifica los recuentos en origen, papelera y uploads/telegram_downloads_organized.

## 3. Borradores y Similares

### Inspección automática de la descarga

El escaneo prepara la entrega antes de repartir cuentas. El worker vuelve a comprobar el origen al subir y aprovecha la preparación anterior si sigue vigente. No se necesita un botón adicional ni se aprueba automáticamente ningún aviso de QR, permisos, contenido o duplicados.

- Dentro de cada carpeta se comprueban los volúmenes, las firmas y los comprimidos anidados. Nunca ejecutes lo que contienen. Se separan los renders para la galería y se excluyen de la descarga los ejecutables, scripts, accesos directos y anuncios detectados. Se conservan las texturas identificadas, proyectos 3D, instrucciones, créditos y licencias. La clasificación es preventiva y no equivale a un antivirus.
- Si un ZIP, RAR o 7z único está limpio se puede entregar tal cual. Cuando sea posible se quitan entradas de una copia del ZIP sin recomprimir las mallas. En los otros casos se prepara un 7z con compresión rápida para piezas sueltas y sin recomprimir archivos ya empaquetados. Pueden quedar comprimidos limpios dentro de la descarga.
- El escáner omite entregas ilegibles, incompletas, cifradas, sin modelo reconocido o sin foto válida. Puede terminar de inspeccionar las demás en segundo plano. Consulta `skippedPackages` en la respuesta del escaneo y en `scan-status`. Conserva los originales y corrige lo verificable. Si hace falta una decisión, avisa y pausa el lote antes de avanzar. No purgues ni fuerces la inclusión del paquete.
- El peso de cada ficha escaneada corresponde al archivo preparado. Las fotos internas pueden figurar bajo `batch_previews/`. El paquete temporal está en `tmp/batch-packages/`, fuera de las descargas públicas. No edites esos temporales. Tras una subida correcta se limpia el origen solo si sigue coincidiendo con lo inspeccionado.

### Revisión del lote

1. Escanea el origen Telegram. Comprueba /api/batch-imports/scan-status y la cola. Vincula los nuevos ID a las carpetas del manifiesto antes de actuar. Reescanea si se añadieron fotos. Evita incluir borradores ajenos durante operaciones globales.
2. Completa metadatos con el flujo habitual. Revisa títulos ES/EN, descripción, categorías, etiquetas y clasificación adulta. Nunca uses «adult swim» como sinónimo de «adultos». Mantén la clasificación de contenido adulto cuando corresponda. No publiques contenido prohibido o sin autorización. No inventes datos de impresión.
3. Compara la galería con los candidatos de Similares publicados. Prioriza pose, base, escultura y contenido del paquete. El porcentaje por sí solo no basta. Conserva distintas versiones o escalas y señala las dudas. No borres el modelo del catálogo.
4. Desde /var/www/backend importa el informe privado por stdin con node scripts/import-batch-codex.js. Formato JSON {"report":"lote-AAAAMMDD-inicio-fin","rows":[{"id":123,"state":"review","reason":"Escala distinta","candidateId":456,"folder":"Carpeta exacta","title":"Título"}]}. Usa clear si no hay duplicado y review para dudosos y copias confirmadas. archive solo documenta descartes históricos ya retirados. La importación preserva decisiones previas.
5. Para duplicados nuevos confirmados usa la decisión discard en POST /api/batch-imports/items/:id/codex con la versión de la cola. Es reversible. Omite el descartado en todas las etapas siguientes. No reemplaces decisiones humanas. Verifica los contadores y las carpetas.
6. Si quedan dudosos, avisa y pausa todo el lote. Indica el total real del filtro de Upload Batch, cuántos son nuevos y cuántos venían de antes. Facilita una lista por lote con motivos y fichas para comparar. Distingue posibles duplicados de bloqueos de foto, contenido y permisos.
7. En Dudosos, «Conservar todos» afecta a los borradores del filtro y se puede deshacer en grupo. Conserva la ficha como borrador sin aprobar QR ni iniciar la subida. Cuando el usuario avise que terminó, comprueba estados y versiones. Respeta los descartes, selecciona los ID resueltos del lote y continúa con la revisión de fotos.

## 4. Fotos, QR y enlaces de canales

- Espera el escaneo de cada borrador. Comprueba todas las fotos del lote y los hallazgos en GET /api/batch-imports/items/:id/qr. Las originales se conservan hasta la limpieza habitual del lote.
- Conserva nombres, créditos y marcas diagonales aunque estén repetidas. Descarta el aviso, no la foto. Solo oculta QR reales y enlaces claros si es seguro. No apruebes masivamente los recuadros. Un QR decodificado nunca se puede ignorar.
- Para borradores con hallazgos, envía por stdin a node scripts/review-batch-photos.js --preview una lista JSON como [{"id":123}]. Devuelve una línea por modelo con token y vistas JPEG en base64 para las fotos modificadas. Procesa grupos pequeños. Compara original y simulación. Comprueba portada, cara, figura, base y detalles. No imprimas los JPEG en el chat. La vista previa no guarda cambios.
- La política propone conservar marcas y difuminar enlaces periféricos o QR confirmados. Zonas centrales o de más del 5 % en fotos únicas o 10 % en galerías, QR inciertos y enlaces incompletos quedan pendientes. Para señalar otra duda usa overrides con el ID del hallazgo y el valor review. Para un falso positivo inequívoco usa discard. Repite la simulación si cambias algo.
- Aplica solo tras comprobar el resultado. Envía la misma lista con el token de cada vista previa y los mismos overrides a node scripts/review-batch-photos.js --apply. Ante cambios de huella, error, falta de fotos o vista fallida, reevalúa el caso. No fuerces una aprobación.
- Para ajustar una zona usa la operación QR existente con path, findingId, decision blur y box en píxeles del original orientado. Para portada usa la misma ruta POST con {"action":"cover","path":"ruta exacta de la galería"}. Respeta la elegida por el usuario. Excluye una imagen inutilizable solo si hay otra adecuada. Nunca dejes una galería vacía. Los casos pendientes de Codex se revisan en Fotos. Dudosos y Fotos son filtros independientes.
- Consulta de nuevo la cola. Guarda en el manifiesto los motivos y excepciones. Si queda algo sospechoso, avisa y pausa antes de distribuir cuentas. Si solo se pidió revisar, termina aquí.

## 5. Subida autorizada y verificación

- Selecciona únicamente ID del manifiesto con estado editable, fotos verificadas y presentables, metadatos completos y sin decisiones pendientes. Excluye review y discard, errores, galerías vacías y otros lotes. No pulses aprobar todos para desbloquearlos.
- Usa la distribución habitual entre cuentas elegibles. Comprueba capacidad libre de principal y respaldos, límites vigentes de la aplicación y espacio reservado en cola. No asignes por encima del límite. Guarda la asignación solo para los ID elegibles.
- Confirma solo esos ID en POST /api/batch-imports/confirm. Registra confirmedIds y rechazos por QR o capacidad. Comprueba el estado real antes de reintentar para no duplicar. Supervisa principal, respaldo, errores, createdAssetId y publicación. Verifica que portada y galería final se vean bien. Una fila en cola aún no acredita una subida.
- Entrega totales conciliados, enlace al manifiesto, incidencias y casos que requieren intervención. Conserva el historial recuperable y no purgues los originales como parte de una subida ordinaria.
