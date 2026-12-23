/* 字幕樣式的【跨路契約】。

   同一份生效樣式（effStyle 的結果）必須被渲染成兩種東西：
     src/substyle.js  styleToCss()          → HTML 預覽（編輯時看到的）
     src/substyle.js  styleToAssStyleLine() → ASS → mpv/libass ＋ FFmpeg 燒錄

   為什麼不合併成一份：CSS 與 ASS 是兩種本質不同的排版系統，
   字級度量（em vs face 的 ascent/descent）、外框語義（置中描邊 vs 向外擴）、旋轉方向（順時針 vs 逆時針）
   都不一樣。正確的接縫是「共用同一份生效樣式，各自渲染成自己的表達」。

   既然無法合併，就必須有機制阻止它們漂掉——就是這支測試。
   對照 tests/imageGeomContract.test.js，那是幾何側的同一種守衛；
   在 v5.9.0 之前，樣式側（也就是 §0.1 三路一致真正在講的那條）沒有任何守衛，
   styleToCss() 被 0 支測試碰到。

   【這支測什麼、不測什麼】
   測的是「兩邊對同一個樣式欄位的回應是否對應」，不是「兩邊字串相等」——
   後者永遠不可能成立。每一條斷言都對應一個具體的、會靜默壞掉的不一致。 */
import { describe, expect, it } from 'vitest';
import {
  STYLE_DEFAULTS, styleToCss, styleToAssStyleLine, hexToAssColor, ASS_PLAY_RES,
  assJoinLines, assJoinVertical, cueAssTags, effectiveSubtitleLineSpacing,
  subtitleBackgroundGap, subtitleBackgroundCssMetrics, verticalAssCols,
} from '../src/substyle.js';

const style = (over = {}) => ({ ...STYLE_DEFAULTS, ...over });

/* Style 行的欄位順序見 styleToAssStyleLine()：
   Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,
   Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,
   BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding */
const ASS_FIELDS = [
  'Name', 'Fontname', 'Fontsize', 'PrimaryColour', 'SecondaryColour', 'OutlineColour', 'BackColour',
  'Bold', 'Italic', 'Underline', 'StrikeOut', 'ScaleX', 'ScaleY', 'Spacing', 'Angle',
  'BorderStyle', 'Outline', 'Shadow', 'Alignment', 'MarginL', 'MarginR', 'MarginV', 'Encoding',
];
function assFields(st) {
  const line = styleToAssStyleLine('Default', st, ASS_PLAY_RES.y).replace(/^Style:\s*/, '');
  const parts = line.split(',');
  const out = {};
  ASS_FIELDS.forEach((k, i) => { out[k] = parts[i]; });
  return out;
}

/* CSS 是一串 `k:v;`，取單一屬性來比對。 */
function cssProp(css, prop) {
  const m = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`).exec(css);
  return m ? m[1].trim() : null;
}

/* 樣式矩陣：涵蓋每一個兩邊都會表達的欄位，且刻意包含互斥組合（bgBox 開/關、直書開/關）。 */
const MATRIX = [
  { label: '預設', over: {} },
  { label: '大字級', over: { fontSize: 96 } },
  { label: '舊專案的極小字級仍按畫面比例呈現', over: { fontSize: 8 } },
  { label: '非白字色', over: { color: '#ffee00' } },
  { label: '不粗體', over: { bold: false } },
  { label: '斜體', over: { italic: true } },
  { label: '字距', over: { letterSpacing: 4 } },
  { label: '厚外框', over: { outline: 6, outlineColor: '#3399ff' } },
  { label: '無外框', over: { outline: 0 } },
  { label: '陰影', over: { shadow: 3 } },
  { label: '旋轉正角', over: { angle: 15 } },
  { label: '旋轉負角', over: { angle: -22.5 } },
  { label: '直書', over: { vertical: true, letterSpacing: 3 } },
  { label: '背景色塊', over: { bgBox: true, bgColor: '#101020', bgAlpha: 0.6 } },
  { label: '背景色塊＋陰影', over: { bgBox: true, shadow: 4 } },
  { label: '背景色塊＋直書', over: { bgBox: true, vertical: true } },
  { label: '上錨中對齊', over: { valign: 'top', align: 'center' } },
  { label: '中錨右對齊', over: { valign: 'middle', align: 'right' } },
  { label: '下錨左對齊', over: { valign: 'bottom', align: 'left' } },
];

describe('字幕樣式跨路契約：CSS ↔ ASS', () => {
  for (const { label, over } of MATRIX) {
    describe(label, () => {
      const st = style(over);
      const css = styleToCss(st, 1);
      const ass = assFields(st);

      /* 保留使用者既有的 CSS 字級。此純契約沒有載入字型，ASS 因而保留舊後援；
         已載入 face 的換算與像素一致性另由 subtitlePreviewExportRendering 驗證。 */
      it('未載入字型的後援保留原 ASS 字級，CSS 維持既有 0.75 倍且無像素下限', () => {
        const expected = Number(ass.Fontsize) * 0.75;
        expect(cssProp(css, 'font-size')).toBe(`${expected}px`);
      });

      it('主色：CSS 十六進位 ↔ ASS &HAABBGGRR', () => {
        expect(cssProp(css, 'color')).toBe(st.color);
        expect(ass.PrimaryColour).toBe(hexToAssColor(st.color));
      });

      it('粗體／斜體：CSS 700/400 ↔ ASS -1/0（符合 ASS v4+ 規範與 MPC-HC／PotPlayer GDI 權重）', () => {
        expect(cssProp(css, 'font-weight')).toBe(st.bold ? '700' : '400');
        expect(ass.Bold).toBe(st.bold ? '-1' : '0');
        expect(cssProp(css, 'font-style')).toBe(st.italic ? 'italic' : 'normal');
        expect(ass.Italic).toBe(st.italic ? '-1' : '0');
      });

      /* 旋轉方向相反：CSS 順時針為正，ASS \frz 逆時針為正。
         符號寫錯的話字幕會往反方向轉，預覽與匯出各轉一邊。 */
      it('旋轉：CSS deg 與 ASS Angle 互為相反數', () => {
        const cssT = cssProp(css, 'transform');
        if (!st.angle) {
          expect(cssT).toBeNull();
          expect(Number(ass.Angle)).toBe(0);
        } else {
          expect(cssT).toBe(`rotate(${st.angle}deg)`);
          expect(Number(ass.Angle)).toBe(-st.angle);
        }
      });

      /* 直書時 ASS 是逐字拆列自己定位，Spacing 必須歸零，
         否則同一份樣式在 mpv 會多出一份字距、和預覽對不上。 */
      it('直書：CSS 走 writing-mode，ASS 的 Spacing 必須歸零', () => {
        if (st.vertical) {
          expect(cssProp(css, 'writing-mode')).toBe('vertical-lr');
          expect(cssProp(css, 'text-orientation')).toBe('upright');
          expect(Number(ass.Spacing)).toBe(0);
        } else {
          expect(cssProp(css, 'writing-mode')).toBeNull();
          expect(Number(ass.Spacing)).toBe(st.letterSpacing);
        }
      });

      /* 外框語義不同：ASS 向外擴 N，CSS 是置中描邊 → 視覺對應寬度為 2N。
         係數掉了會讓預覽的框比匯出細一半。 */
      it('外框：無背景色塊時 CSS stroke = ASS Outline × 2；有色塊時改用 BorderStyle 3', () => {
        if (st.bgBox) {
          expect(Number(ass.BorderStyle)).toBe(3);
          expect(cssProp(css, 'background')).not.toBeNull();
          // libass 的原生 BorderStyle=3 是方角；HTML 也必須同形，避免預覽與輸出漂移。
          expect(cssProp(css, 'border-radius')).toBe('0');
          expect(ass.BackColour).toBe(hexToAssColor(st.bgColor, st.bgAlpha));
          expect(ass.OutlineColour).toBe(ass.BackColour);
        } else {
          expect(Number(ass.BorderStyle)).toBe(1);
          expect(cssProp(css, 'background')).toBeNull();
          expect(Number(ass.Outline)).toBe(st.outline);
          if (st.outline > 0) {
            expect(cssProp(css, '-webkit-text-stroke'))
              .toBe(`${(st.outline * 2).toFixed(1)}px ${st.outlineColor}`);
            expect(ass.OutlineColour).toBe(hexToAssColor(st.outlineColor));
            expect(parseFloat(cssProp(css,'font-size'))).toBeGreaterThan(0);
          } else {
            expect(cssProp(css, '-webkit-text-stroke')).toBeNull();
          }
        }
      });

      /* 陰影：兩邊要嘛都有、要嘛都沒有。BorderStyle=3 由最小 Outline 撐出色塊；
         不可在使用者選 0 時偷加 Shadow，否則半透明底色會整塊被重複合成而變深。 */
      it('陰影：兩路同時存在或同時不存在', () => {
        const hasCssShadow = cssProp(css, 'text-shadow') !== null || cssProp(css, 'filter') !== null || cssProp(css, 'box-shadow') !== null;
        if (st.bgBox) {
          expect(Number(ass.Shadow)).toBe(st.shadow);
          expect(hasCssShadow).toBe(st.shadow > 0);
        } else {
          expect(Number(ass.Shadow)).toBe(st.shadow);
          expect(hasCssShadow).toBe(st.shadow > 0);
        }
      });

      it('行距：CSS 保留使用者值，背景盒另套不重疊的安全下限', () => {
        const boxGap = subtitleBackgroundGap(st);
        const expected = Math.max(st.lineSpacing, 1 + boxGap / st.fontSize);
        expect(Number(cssProp(css, 'line-height'))).toBeCloseTo(expected, 6);
      });

      /* Alignment 是 numpad：垂直基數（下1/中4/上7）＋ 水平（左0/中1/右2）。
         直書一律上錨——CSS 那邊也是靠 writing-mode 從頂端往下排。 */
      it('對齊：ASS Alignment 與生效樣式的 align／valign 對應（直書強制上錨）', () => {
        const vbase = { top: 7, middle: 4, bottom: 1 }[st.vertical ? 'top' : st.valign];
        const acol = { left: 0, center: 1, right: 2 }[st.align];
        expect(Number(ass.Alignment)).toBe(vbase + acol);
      });
    });
  }

  /* 契約的邊界：字級縮放基準是【畫面高 ÷ PlayResY】（鐵律 §0.2），
     所以 ratio 進來時只有 CSS 這一路會變——ASS 的 Fontsize 永遠是原始值，
     由 libass 依輸出高度自己等比縮放。這條防的是有人「順手」把 ratio 也乘進 ASS。 */
  it('ratio 只作用在 CSS：ASS Fontsize 不隨預覽縮放改變', () => {
    const st = style({ fontSize: 60 });
    const fontsizeAt = () => assFields(st).Fontsize;
    const before = fontsizeAt();
    expect(cssProp(styleToCss(st, 1), 'font-size')).toBe('45px');
    expect(cssProp(styleToCss(st, 0.5), 'font-size')).toBe('22.5px');
    expect(fontsizeAt()).toBe(before);
    expect(Number(before)).toBe(60);
  });

  it.each([
    { fontSize:10, cssFont:7.5, padX:3.75, padY:1.5 },
    { fontSize:40, cssFont:30, padX:15, padY:6 },
    { fontSize:60, cssFont:45, padX:22.5, padY:9 },
    { fontSize:81, cssFont:60.75, padX:30.375, padY:12.15 },
    { fontSize:300, cssFont:225, padX:112.5, padY:45 },
  ])('字級 $fontSize 的文字與底框隨畫面高度等比縮小，不設固定預覽像素下限', ({fontSize,cssFont,padX,padY}) => {
    const st=style({fontSize,bgBox:true,outline:0,shadow:0,lineSpacing:2});
    for(const ratio of [1,0.5,0.25,0.125]){
      const metrics=subtitleBackgroundCssMetrics(st,ratio);
      expect(metrics.fontSize).toBeCloseTo(cssFont*ratio,8);
      expect(metrics.lineHeight).toBeCloseTo(cssFont*2*ratio,8);
      expect(metrics.padX).toBeCloseTo(padX*ratio,8);
      expect(metrics.padY).toBeCloseTo(padY*ratio,8);
      const css=styleToCss(st,ratio);
      expect(parseFloat(cssProp(css,'font-size'))).toBeCloseTo(cssFont*ratio,8);
      const padding=cssProp(css,'padding').split(' ').map(parseFloat);
      const margin=cssProp(css,'margin').split(' ').map(parseFloat);
      expect(padding[0]).toBeCloseTo(padY*ratio,8);
      expect(padding[1]).toBeCloseTo(padX*ratio,8);
      expect(margin[0]).toBeCloseTo(-padY*ratio,8);
      expect(margin[1]).toBeCloseTo(-padX*ratio,8);
    }
    expect(Number(assFields(st).Fontsize)).toBe(fontSize);
  });

  it('ASS Style 行的欄位數固定為 23（欄位錯位會讓 libass 整行忽略）', () => {
    const line = styleToAssStyleLine('Default', style(), ASS_PLAY_RES.y).replace(/^Style:\s*/, '');
    expect(line.split(',')).toHaveLength(23);
  });

  describe('背景盒幾何安全距離', () => {
    it('由上下兩側 outline 與向下 shadow 推導，並替零外擴保留最小可見邊界', () => {
      expect(subtitleBackgroundGap(style())).toBe(0);
      expect(subtitleBackgroundGap(style({ bgBox: true, outline: 2, shadow: 0 }))).toBe(5);
      expect(subtitleBackgroundGap(style({ bgBox: true, outline: 0, shadow: 0 }))).toBe(3);
      expect(subtitleBackgroundGap(style({ bgBox: true, outline: 2.5, shadow: 0.5 }))).toBe(7);
    });

    it('使用者要求更大的行距時不會被安全下限縮回去', () => {
      const st = style({ bgBox: true, fontSize: 80, outline: 2, lineSpacing: 1.5 });
      expect(effectiveSubtitleLineSpacing(st)).toBe(1.5);
    });

    it('水平 ASS spacer 關閉自己的底色，下一行前恢復有效邊界', () => {
      const st = style({ bgBox: true, fontSize: 80, outline: 2, shadow: 0, lineSpacing: 1 });
      expect(assJoinLines(['上行', '下行'], st))
        .toBe('上行\\N{\\fs5\\bord0\\shad0}\\h\\N{\\fs80\\bord2\\shad0}下行');
    });

    it('直書的字距與欄距使用同一安全下限', () => {
      const st = style({
        bgBox: true, vertical: true, fontSize: 80, outline: 2, shadow: 0,
        lineSpacing: 1, letterSpacing: 0, align: 'left', posX: 0,
      });
      expect(assJoinVertical(['甲', '乙'], st))
        .toBe('甲\\N{\\fs5\\bord0\\shad0}\\h\\N{\\fs80\\bord2\\shad0}乙');
      const columns = verticalAssCols(st, '甲\n乙', 1920, 1080);
      expect(columns[1].x - columns[0].x).toBe(85);
    });

    it('outline=0 仍產生置中的最小背景盒，且逐句 override 不會把它關掉', () => {
      const st = style({ bgBox: true, outline: 0, shadow: 0 });
      expect(Number(assFields(st).Outline)).toBe(1);
      expect(Number(assFields(st).Shadow)).toBe(0);
      expect(cueAssTags({ outline: 0 }, st)).toBe('{\\bord1}');
    });
  });
});
