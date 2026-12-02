#!/usr/bin/env python3
"""
按 Android TV 图标规范重新生成 AnTun 的安卓图标资源。

规范要点（developer.android.com/design/ui/tv/guides/system/tv-app-icon-guidelines）：
  * android:icon   1:1，mdpi 80 → xxxhdpi 320；API 26+ 用自适应图标（108dp 画布 / 72dp 安全区）
  * android:banner 16:9，mdpi 160x90 → xxxhdpi 640x360，**必须含应用名文字**，
    标识要落在安全区内，不加边框

原来的资源只有 drawable/banner.xml（layer-list，没有固有尺寸）和单张 128px 图标，
电视启动器拿不到 16:9 位图就退回方形图标 —— 这就是 Sony 桌面上显示成方块的原因。

产物：
  res/mipmap-{m,h,xh,xxh,xxxh}dpi/ic_launcher.png            1:1 传统图标
  res/mipmap-{...}/ic_launcher_foreground.png                自适应前景（白 A + 弧线）
  res/mipmap-{...}/ic_launcher_background.png                自适应背景（渐变）
  res/mipmap-anydpi-v26/ic_launcher.xml                      自适应图标声明
  res/mipmap-{...}/banner.png                                16:9 横幅（含 AnTun 字标）

用法：python scripts/gen-app-icons.py
"""

import os
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(ROOT, "android", "app", "src", "main", "res")

# 品牌色：对角渐变 蓝紫(#7C86FF) → 中心紫(#7B6EFF) → 右下青(#2FA6E6)
GRAD_STOPS = [(0.00, (124, 134, 255)), (0.48, (123, 110, 255)), (0.90, (38, 175, 225)), (1.00, (32, 180, 235))]
# 横幅底色：原来是一片纯黑 #0B0F14，在电视启动器的深色墙纸上等同于「没有背景」。
# 改成深蓝紫对角渐变 + 左侧品牌光晕：保留深色气质，但不至于和启动器糊成一片。
# 注意不要再调亮到品牌渐变的亮度 —— 徽标本身就是紫渐变方块，底色同亮度会把图标吃掉。
BANNER_BG_TOP = (16, 20, 38)
BANNER_BG_BOTTOM = (34, 28, 62)
FONT_BOLD = "C:/Windows/Fonts/segoeuib.ttf"

DENSITIES = [("mdpi", 1.0), ("hdpi", 1.5), ("xhdpi", 2.0), ("xxhdpi", 3.0), ("xxxhdpi", 4.0)]
LAUNCHER_DP = 80      # 1:1 图标的 mdpi 基准尺寸
BANNER_DP = (160, 90)  # 16:9 横幅的 mdpi 基准尺寸
ADAPTIVE_DP = 108     # 自适应图标画布


def _lerp(a, b, t):
    return tuple(int(round(a[i] + (b[i] - a[i]) * t)) for i in range(3))


def _color_at(t):
    for i in range(len(GRAD_STOPS) - 1):
        t0, c0 = GRAD_STOPS[i]
        t1, c1 = GRAD_STOPS[i + 1]
        if t <= t1:
            local = 0.0 if t1 == t0 else (t - t0) / (t1 - t0)
            return _lerp(c0, c1, max(0.0, min(1.0, local)))
    return GRAD_STOPS[-1][1]


_GRAD_CACHE = {}


def gradient(size):
    """135° 线性渐变。先算 256x256 再放大 —— 渐变本身平滑，放大不损失细节，
    纯 Python 逐像素算到 4096 太慢。"""
    if size in _GRAD_CACHE:
        return _GRAD_CACHE[size].copy()
    small = 256
    img = Image.new("RGB", (small, small))
    px = img.load()
    for y in range(small):
        for x in range(small):
            px[x, y] = _color_at((x + y) / (2.0 * (small - 1)))
    out = img.resize((size, size), Image.BICUBIC) if size != small else img
    _GRAD_CACHE[size] = out
    return out.copy()


def render_glyph(px):
    """白色「A」+ 装饰弧线，透明底。px 是成品边长，内部按 4 倍绘制后降采样抗锯齿。"""
    ss = 4
    s = px * ss
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    def P(x, y):
        return (x * s, y * s)

    # ---- 主体「A」：两条圆头粗笔 ----
    apex = (0.515, 0.262)
    left_foot = (0.305, 0.738)
    right_foot = (0.695, 0.738)
    w = 0.086 * s
    white = (255, 255, 255, 255)
    for foot in (left_foot, right_foot):
        d.line([P(*apex), P(*foot)], fill=white, width=int(w))
        for pt in (apex, foot):
            x, y = P(*pt)
            d.ellipse([x - w / 2, y - w / 2, x + w / 2, y + w / 2], fill=white)

    # ---- 装饰弧线：同一个圆上的三段弧，右侧留缺口 ----
    cx, cy, r = 0.515, 0.515, 0.372
    box = [P(cx - r, cy - r)[0], P(cx - r, cy - r)[1], P(cx + r, cy + r)[0], P(cx + r, cy + r)[1]]
    arc_w = int(0.017 * s)
    soft = (255, 255, 255, 135)
    for start, end in ((202, 236), (272, 332), (20, 84)):
        d.arc(box, start=start, end=end, fill=soft, width=arc_w)
    # 弧线末端的小圆点（右上）与左侧远点
    for ang, rr, rad, col in ((335, 0.372, 0.013, (150, 235, 255, 235)), (163, 0.335, 0.011, (255, 255, 255, 170))):
        import math
        a = math.radians(ang)
        x = (cx + rr * math.cos(a)) * s
        y = (cy + rr * math.sin(a)) * s
        rr2 = rad * s
        d.ellipse([x - rr2, y - rr2, x + rr2, y + rr2], fill=col)

    return img.resize((px, px), Image.LANCZOS)


def render_mark(px, radius_ratio=0.215):
    """完整的应用图标：圆角渐变方块 + 白色字标。banner 里的徽标也用这个。"""
    base = gradient(px).convert("RGBA")
    mask = Image.new("L", (px, px), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, px - 1, px - 1], radius=px * radius_ratio, fill=255)
    base.putalpha(mask)
    base.alpha_composite(render_glyph(px))
    return base


def banner_background(w, h):
    """横幅底色：135° 深蓝紫渐变 + 左侧品牌紫光晕（右下补一点青）。
    渐变只在 256 见方里逐像素算一次再拉伸 —— 纯 Python 直接算 2560x1440 太慢。"""
    small = 256
    g = Image.new("RGB", (small, small))
    px = g.load()
    for y in range(small):
        for x in range(small):
            px[x, y] = _lerp(BANNER_BG_TOP, BANNER_BG_BOTTOM, (x + y) / (2.0 * (small - 1)))

    glow = Image.new("RGBA", (small, small), (0, 0, 0, 0))
    d = ImageDraw.Draw(glow)
    d.ellipse([-60, -70, 160, 140], fill=(91, 110, 245, 86))     # 左中偏上：品牌紫
    d.ellipse([170, 120, 320, 260], fill=(47, 166, 230, 42))     # 右下：品牌青
    glow = glow.filter(ImageFilter.GaussianBlur(30))

    out = g.resize((w, h), Image.BICUBIC).convert("RGBA")
    out.alpha_composite(glow.resize((w, h), Image.BICUBIC))
    return out


def render_banner(w, h):
    """16:9 横幅 = 深蓝紫渐变底 + 徽标 + AnTun 字标，整体居中并留足安全边距。"""
    ss = 4
    W, H = w * ss, h * ss
    img = banner_background(W, H)

    # 徽标高度先按 0.50H 起算，字标按 0.30H 起算，最后整组等比缩进安全区
    badge = int(H * 0.50)
    font_size = int(H * 0.30)
    font = ImageFont.truetype(FONT_BOLD, font_size)
    text = "AnTun"
    bbox = font.getbbox(text)
    text_w, text_h = bbox[2] - bbox[0], bbox[3] - bbox[1]
    gap = int(badge * 0.24)
    group_w = badge + gap + text_w
    group_h = max(badge, text_h)

    # 安全区：横向 78%、纵向 66%（规范要求标识不贴边、不加边框）
    scale = min(W * 0.78 / group_w, H * 0.66 / group_h, 1.0)
    badge = int(badge * scale)
    gap = int(gap * scale)
    font_size = max(8, int(font_size * scale))
    font = ImageFont.truetype(FONT_BOLD, font_size)
    bbox = font.getbbox(text)
    text_w, text_h = bbox[2] - bbox[0], bbox[3] - bbox[1]
    group_w = badge + gap + text_w
    group_h = max(badge, text_h)

    x0 = (W - group_w) // 2
    y0 = (H - group_h) // 2
    img.alpha_composite(render_mark(badge), (x0, y0 + (group_h - badge) // 2))

    d = ImageDraw.Draw(img)
    # 文字按 bbox 偏移贴合基线，避免 Segoe UI 自带的上下留白把整组顶偏
    tx = x0 + badge + gap - bbox[0]
    ty = y0 + (group_h - text_h) // 2 - bbox[1]
    d.text((tx, ty), text, font=font, fill=(255, 255, 255, 255))

    return img.resize((w, h), Image.LANCZOS)


def save(img, rel_path):
    path = os.path.join(RES, rel_path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.save(path, "PNG", optimize=True)
    print(f"  {rel_path}  {img.size[0]}x{img.size[1]}")


def main():
    icon_master = render_mark(1024)
    glyph_master = render_glyph(1024)
    adaptive_bg_master = gradient(1024).convert("RGBA")

    print("1:1 传统图标")
    for name, mult in DENSITIES:
        px = int(LAUNCHER_DP * mult)
        save(icon_master.resize((px, px), Image.LANCZOS), f"mipmap-{name}/ic_launcher.png")

    print("自适应图标图层（108dp 画布 / 72dp 安全区）")
    for name, mult in DENSITIES:
        px = int(ADAPTIVE_DP * mult)
        save(adaptive_bg_master.resize((px, px), Image.LANCZOS), f"mipmap-{name}/ic_launcher_background.png")
        # 前景层：字标缩到画布的 62%，保证落在 72dp 安全区里，任何遮罩都裁不到
        fg = Image.new("RGBA", (px, px), (0, 0, 0, 0))
        inner = int(px * 0.62)
        g = glyph_master.resize((inner, inner), Image.LANCZOS)
        off = (px - inner) // 2
        fg.alpha_composite(g, (off, off))
        save(fg, f"mipmap-{name}/ic_launcher_foreground.png")

    print("16:9 横幅（含应用名）")
    for name, mult in DENSITIES:
        w, h = int(BANNER_DP[0] * mult), int(BANNER_DP[1] * mult)
        save(render_banner(w, h), f"mipmap-{name}/banner.png")


if __name__ == "__main__":
    main()
