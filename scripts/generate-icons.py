"""여백 앱 아이콘(PNG)을 만든다. 사용법: python3 scripts/generate-icons.py"""

from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "public" / "icons"
BLUE = (11, 47, 209, 255)
WHITE = (255, 255, 255, 255)


def draw_icon(size: int, scale: float = 1.0) -> Image.Image:
    """32x32 격자의 로고를 그린다. scale < 1이면 가운데를 기준으로 안쪽에 배치한다."""
    canvas = 1024
    img = Image.new("RGBA", (canvas, canvas), BLUE)
    draw = ImageDraw.Draw(img)

    def rect(x: float, y: float, w: float, h: float) -> None:
        cx = cy = 16.0
        x0 = cx + (x - cx) * scale
        y0 = cy + (y - cy) * scale
        x1 = cx + (x + w - cx) * scale
        y1 = cy + (y + h - cy) * scale
        unit = canvas / 32.0
        draw.rectangle([round(x0 * unit), round(y0 * unit), round(x1 * unit) - 1, round(y1 * unit) - 1], fill=WHITE)

    rect(7, 7, 18, 5)
    rect(7, 15, 18, 2)
    rect(7, 20, 18, 2)
    rect(7, 25, 10, 2)
    return img.resize((size, size), Image.Resampling.LANCZOS)


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    draw_icon(192).save(OUT / "icon-192.png", optimize=True)
    draw_icon(512).save(OUT / "icon-512.png", optimize=True)
    draw_icon(512, scale=0.76).save(OUT / "icon-maskable-512.png", optimize=True)
    draw_icon(180).save(OUT / "apple-touch-icon.png", optimize=True)
    print("아이콘을 만들었습니다:", sorted(p.name for p in OUT.iterdir()))


if __name__ == "__main__":
    main()
