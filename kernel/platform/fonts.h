// The font files (fonts/), in the order of src/font/fonts.ts's faces:
// fontdata.c embeds them (only in the kernel proper: a kernel without them, a test
// case's, draws no text).
#ifndef JSOS_FONTS_H
#define JSOS_FONTS_H

#define FONT_FILES(X) \
  X(sans, "DejaVuSans.ttf") \
  X(sans_b, "DejaVuSans-Bold.ttf") \
  X(sans_i, "DejaVuSans-Oblique.ttf") \
  X(sans_bi, "DejaVuSans-BoldOblique.ttf") \
  X(mono, "DejaVuSansMono.ttf") \
  X(mono_b, "DejaVuSansMono-Bold.ttf") \
  X(mono_i, "DejaVuSansMono-Oblique.ttf") \
  X(mono_bi, "DejaVuSansMono-BoldOblique.ttf") \
  X(serif, "DejaVuSerif.ttf") \
  X(serif_b, "DejaVuSerif-Bold.ttf") \
  X(serif_i, "DejaVuSerif-Italic.ttf") \
  X(serif_bi, "DejaVuSerif-BoldItalic.ttf") \
  X(arabic, "NotoSansArabic-Regular.ttf") \
  X(arabic_b, "NotoSansArabic-Bold.ttf") \
  X(hebrew, "NotoSansHebrew-Regular.ttf") \
  X(hebrew_b, "NotoSansHebrew-Bold.ttf") \
  X(devanagari, "NotoSansDevanagari-Regular.ttf") \
  X(devanagari_b, "NotoSansDevanagari-Bold.ttf") \
  X(thai, "NotoSansThai-Regular.ttf") \
  X(thai_b, "NotoSansThai-Bold.ttf") \
  X(px8, "SansSerif8-Regular.ttf") \
  X(px8_b, "SansSerif8-Bold.ttf") \
  X(px8_i, "SansSerif8-Italic.ttf") \
  X(px8_bi, "SansSerif8-BoldItalic.ttf") \
  X(px10, "SansSerif10-Regular.ttf") \
  X(px10_b, "SansSerif10-Bold.ttf") \
  X(px10_i, "SansSerif10-Italic.ttf") \
  X(px10_bi, "SansSerif10-BoldItalic.ttf") \
  X(px12, "SansSerif12-Regular.ttf") \
  X(px12_b, "SansSerif12-Bold.ttf") \
  X(px12_i, "SansSerif12-Italic.ttf") \
  X(px12_bi, "SansSerif12-BoldItalic.ttf") \
  X(pxm, "Fixedsys-Regular.ttf") \
  X(pxm_b, "Fixedsys-Bold.ttf") \
  X(pxm_i, "Fixedsys-Italic.ttf") \
  X(pxm_bi, "Fixedsys-BoldItalic.ttf") \
  X(segoe, "windows/segoeui.ttf") \
  X(segoe_b, "windows/seguisb.ttf") \
  X(segoe_i, "windows/segoeuii.ttf") \
  X(segoe_bi, "windows/seguisbi.ttf")

#endif
