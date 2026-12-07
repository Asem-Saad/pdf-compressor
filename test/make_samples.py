#!/usr/bin/env python3
"""Generate the QA sample corpus into test/samples/. Run: python3 test/make_samples.py"""
import io, os, zlib, random
import numpy as np
from PIL import Image
from reportlab import rl_config
rl_config.useA85 = 0  # realistic: raw binary streams (no ASCII85 wrapper)
from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import letter, A4
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'samples')
os.makedirs(OUT, exist_ok=True)
rng = np.random.default_rng(42)
random.seed(42)

FONT = 'Helvetica'
for p in ['/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf']:
    if os.path.exists(p):
        pdfmetrics.registerFont(TTFont('EmbFont', p))
        FONT = 'EmbFont'
        break

WORDS = ('lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore '
         'et dolore magna aliqua compression image stream object xref trailer page font glyph').split()


def para(n):
    return ' '.join(random.choice(WORDS) for _ in range(n))


def photo(w, h, seed=0, mode='RGB'):
    """Photo-like: smooth gradients + blobs + noise (hard to compress)."""
    r = np.random.default_rng(seed)
    y, x = np.mgrid[0:h, 0:w].astype(np.float32)
    chans = []
    for c in range(3):
        fx, fy, ph = r.uniform(1, 6), r.uniform(1, 6), r.uniform(0, 6.28)
        base = 128 + 90 * np.sin(x / w * fx * 3.14 + ph) * np.cos(y / h * fy * 3.14)
        for _ in range(6):
            cx, cy, rad = r.uniform(0, w), r.uniform(0, h), r.uniform(w / 15, w / 4)
            base += r.uniform(-80, 80) * np.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * rad ** 2))
        base += r.normal(0, 18, (h, w))
        chans.append(np.clip(base, 0, 255).astype(np.uint8))
    img = Image.fromarray(np.stack(chans, -1), 'RGB')
    return img.convert(mode) if mode != 'RGB' else img


def jpeg_bytes(img, q=92):
    b = io.BytesIO(); img.save(b, 'JPEG', quality=q); return b.getvalue()


def text_page(c, title, lines=40, top=750):
    c.setFont(FONT, 16); c.drawString(72, top, title)
    c.setFont(FONT, 10)
    yy = top - 28
    for _ in range(lines):
        c.drawString(72, yy, para(14)); yy -= 15
        if yy < 60: break


def save(name, fn):
    path = os.path.join(OUT, name)
    fn(path)
    print(f'{name:22s} {os.path.getsize(path):>10,d} bytes')


# ---------- reportlab-based ----------
def text_only(path):
    c = canvas.Canvas(path, pagesize=letter)
    for i in range(5):
        text_page(c, f'Text only - page {i + 1} ({FONT})', 45); c.showPage()
    c.save()


def photo_jpeg(path):
    c = canvas.Canvas(path, pagesize=letter)
    for i in range(3):
        img = photo(2000, 1500, seed=i)
        c.drawImage(ImageReader(io.BytesIO(jpeg_bytes(img, 95))), 36, 200, width=540, height=405)
        c.setFont(FONT, 12); c.drawString(36, 640, f'Photo page {i + 1}')
        c.showPage()
    c.save()


def png_alpha(path):
    c = canvas.Canvas(path, pagesize=letter)
    img = photo(900, 700, seed=7).convert('RGBA')
    a = np.zeros((700, 900), np.uint8)
    yy, xx = np.mgrid[0:700, 0:900]
    a[((xx - 450) ** 2 / 450 ** 2 + (yy - 350) ** 2 / 350 ** 2) < 1] = 255
    a = np.where(a > 0, (xx * 255 // 900).astype(np.uint8) | 64, 0).astype(np.uint8)
    img.putalpha(Image.fromarray(a, 'L'))
    c.setFillColorRGB(1, 0.9, 0.6); c.rect(0, 0, 612, 792, fill=1, stroke=0)
    c.drawImage(ImageReader(img), 56, 200, width=500, height=389, mask='auto')
    c.setFillColorRGB(0, 0, 0); c.setFont(FONT, 14); c.drawString(56, 620, 'RGBA PNG -> Flate + SMask')
    c.showPage(); c.save()


def scanned(path):
    c = canvas.Canvas(path, pagesize=letter)
    for i in range(10):
        w, h = 1275, 1650  # 150 dpi letter
        r = np.random.default_rng(100 + i)
        arr = np.full((h, w), 235, np.float32) + r.normal(0, 10, (h, w))
        for line in range(60):  # fake text lines
            y0 = 120 + line * 24
            if y0 + 10 > h - 100: break
            x = 120
            while x < w - 150:
                wl = int(r.integers(20, 90))
                arr[y0:y0 + 10, x:x + wl] -= r.uniform(120, 190)
                x += wl + int(r.integers(8, 20))
        img = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), 'L').rotate(r.uniform(-1, 1), fillcolor=235)
        c.drawImage(ImageReader(io.BytesIO(jpeg_bytes(img, 90))), 0, 0, width=612, height=792)
        c.showPage()
    c.save()


def mixed(path):
    c = canvas.Canvas(path, pagesize=letter)
    for i in range(4):
        text_page(c, f'Mixed report - page {i + 1}', 12)
        # vector bar chart
        c.setStrokeColorRGB(0, 0, 0); c.line(72, 300, 300, 300); c.line(72, 300, 72, 500)
        for b in range(8):
            c.setFillColorRGB(random.random(), random.random(), random.random())
            c.rect(80 + b * 27, 300, 20, random.uniform(20, 190), fill=1, stroke=0)
        # vector line chart
        c.setStrokeColorRGB(0.1, 0.3, 0.8); c.setLineWidth(2)
        pts = [(330 + k * 25, 320 + random.uniform(0, 170)) for k in range(10)]
        for a, b in zip(pts, pts[1:]): c.line(*a, *b)
        c.setLineWidth(1)
        img = photo(1400, 900, seed=20 + i)
        c.drawImage(ImageReader(io.BytesIO(jpeg_bytes(img, 90))), 72, 60, width=360, height=231)
        c.showPage()
    c.save()


def rotated(path):
    c = canvas.Canvas(path, pagesize=letter)
    text_page(c, 'Page 1: normal', 20); c.showPage()
    c.setPageRotation(90)
    text_page(c, 'Page 2: /Rotate 90', 20)
    c.drawImage(ImageReader(io.BytesIO(jpeg_bytes(photo(800, 600, seed=3), 90))), 72, 72, width=300, height=225)
    c.showPage(); c.save()


def tiny(path):
    c = canvas.Canvas(path, pagesize=A4); c.showPage(); c.save()


def encrypted(path):
    from pypdf import PdfReader, PdfWriter
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=letter)
    for i in range(2):
        text_page(c, f'Owner-password encrypted - page {i + 1}', 15)
        c.drawImage(ImageReader(io.BytesIO(jpeg_bytes(photo(1000, 700, seed=40 + i), 92))), 72, 72, width=400, height=280)
        c.showPage()
    c.save()
    w = PdfWriter(clone_from=PdfReader(io.BytesIO(buf.getvalue())))
    w.encrypt(user_password='', owner_password='owner-secret', algorithm='AES-128')
    with open(path, 'wb') as f: w.write(f)


def a85_filters(path):
    # Edge case: filter chain [/ASCII85Decode /DCTDecode] (reportlab with useA85=1)
    rl_config.useA85 = 1
    try:
        c = canvas.Canvas(path, pagesize=letter)
        c.setFont(FONT, 14); c.drawString(72, 700, 'JPEG inside ASCII85 filter chain')
        c.drawImage(ImageReader(io.BytesIO(jpeg_bytes(photo(900, 600, seed=50), 92))), 72, 300, width=450, height=300)
        c.showPage(); c.save()
    finally:
        rl_config.useA85 = 0


def not_a_pdf(path):
    with open(path, 'wb') as f: f.write(os.urandom(4096))


# ---------- hand-written raw PDFs (exact control of image dicts) ----------
def raw_image_pdf(path, img_dict, img_data, pw=612, ph=792, draw=(56, 200, 500, 375), label=b'raw image'):
    """One page, one image XObject /Im0 with given dict entries (bytes) and stream data."""
    x, y, w, h = draw
    content = (b'BT /F1 14 Tf 56 %d Td (' % (y + h + 20) + label + b') Tj ET\n' +
               b'q %d 0 0 %d %d %d cm /Im0 Do Q\n' % (w, h, x, y))
    objs = [
        b'<< /Type /Catalog /Pages 2 0 R >>',
        b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %d %d] /Resources << /Font << /F1 5 0 R >> /XObject << /Im0 6 0 R >> >> /Contents 4 0 R >>' % (pw, ph),
        b'<< /Length %d >>\nstream\n' % len(content) + content + b'\nendstream',
        b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        b'<< /Type /XObject /Subtype /Image ' + img_dict + b' /Length %d >>\nstream\n' % len(img_data) + img_data + b'\nendstream',
    ]
    out = bytearray(b'%PDF-1.5\n%\xe2\xe3\xcf\xd3\n')
    offs = []
    for i, o in enumerate(objs, 1):
        offs.append(len(out)); out += b'%d 0 obj\n' % i + o + b'\nendobj\n'
    xref = len(out)
    out += b'xref\n0 %d\n0000000000 65535 f \n' % (len(objs) + 1)
    for o in offs: out += b'%010d 00000 n \n' % o
    out += b'trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (len(objs) + 1, xref)
    with open(path, 'wb') as f: f.write(out)


def png_predictor(path):
    w, h = 1200, 900
    arr = np.asarray(photo(w, h, seed=11))
    # PNG "Up" filter (type 2) on every row, as /Predictor 15 allows per-row filter bytes.
    rows = []
    prev = np.zeros(w * 3, np.uint8)
    for r in range(h):
        cur = arr[r].reshape(-1)
        rows.append(b'\x02' + ((cur.astype(np.int16) - prev) % 256).astype(np.uint8).tobytes())
        prev = cur.astype(np.int16)
    data = zlib.compress(b''.join(rows), 9)
    d = (b'/Width %d /Height %d /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode '
         b'/DecodeParms << /Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns %d >>' % (w, h, w))
    raw_image_pdf(path, d, data, draw=(56, 200, 500, 375), label=b'Flate + /Predictor 15 (PNG Up)')


def grayscale(path):
    w, h = 1400, 1050
    img = photo(w, h, seed=12, mode='L')
    data = zlib.compress(img.tobytes(), 9)
    d = b'/Width %d /Height %d /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode' % (w, h)
    raw_image_pdf(path, d, data, label=b'8-bit DeviceGray Flate image')


def cmyk_jpeg(path):
    w, h = 1600, 1200
    img = photo(w, h, seed=13).convert('CMYK')
    data = jpeg_bytes(img, 92)  # PIL writes Adobe APP14 with inverted CMYK
    d = (b'/Width %d /Height %d /ColorSpace /DeviceCMYK /BitsPerComponent 8 /Filter /DCTDecode '
         b'/Decode [1 0 1 0 1 0 1 0]' % (w, h))
    raw_image_pdf(path, d, data, label=b'CMYK JPEG (DCTDecode, DeviceCMYK, inverted Decode)')


if __name__ == '__main__':
    for name, fn in [('text_only.pdf', text_only), ('photo_jpeg.pdf', photo_jpeg), ('png_alpha.pdf', png_alpha),
                     ('png_predictor.pdf', png_predictor), ('grayscale.pdf', grayscale), ('cmyk_jpeg.pdf', cmyk_jpeg),
                     ('scanned.pdf', scanned), ('mixed.pdf', mixed), ('rotated.pdf', rotated),
                     ('encrypted.pdf', encrypted), ('a85_filters.pdf', a85_filters), ('not_a_pdf.pdf', not_a_pdf), ('tiny.pdf', tiny)]:
        save(name, fn)
