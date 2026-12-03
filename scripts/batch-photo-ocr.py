import base64
from contextlib import redirect_stdout
import json
import re
import sys

import cv2
import numpy as np
from rapidocr_onnxruntime import RapidOCR


TELEGRAM_LINK = re.compile(r'\b(?:t\s*\.\s*me|telegram\s*\.\s*me)\s*/\s*[\w+/-]+', re.I)
SOCIAL_TEXT = re.compile(r'@\s*[a-z0-9_]{4,}|\btelegram\b', re.I)


def recognize(engine, encoded):
    image = cv2.imdecode(np.frombuffer(base64.b64decode(encoded, validate=True), dtype=np.uint8), cv2.IMREAD_GRAYSCALE)
    if image is None:
        raise ValueError('No se pudo leer la imagen para OCR')
    with redirect_stdout(sys.stderr):
        lines, _ = engine(cv2.cvtColor(image, cv2.COLOR_GRAY2BGR), use_cls=False)

    findings = []
    for corners, line, _ in lines or []:
        link = TELEGRAM_LINK.search(line)
        if link or SOCIAL_TEXT.search(line):
            findings.append({
                'type': 'telegramLink' if link else 'socialText',
                'text': line.strip()[:200],
                'points': [{'x': float(x), 'y': float(y)} for x, y in corners],
            })
    return findings


if __name__ == '__main__':
    cv2.setNumThreads(1)
    with redirect_stdout(sys.stderr):
        engine = RapidOCR(intra_op_num_threads=1, inter_op_num_threads=1)
    for request in sys.stdin:
        try:
            response = {'findings': recognize(engine, json.loads(request)['image'])}
        except Exception as error:
            print(str(error), file=sys.stderr, flush=True)
            response = {'error': 'No se pudo analizar el texto de la foto'}
        print(json.dumps(response, ensure_ascii=True), flush=True)
