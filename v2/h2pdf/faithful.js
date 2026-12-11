/* =============================================================================
 * faithful.js —— 采集层（capture layer）
 * -----------------------------------------------------------------------------
 * 【这一层干什么】
 *   把一份 HTML 放进 iframe，让浏览器自己按 CSS 排好版（不写任何排版算法），
 *   然后用 Range/Node/几何 API 把版面"量"出来，转换成一组与设备无关的图元
 *   （items，见下），交给 emit.js 去写 PDF。
 *
 * 【为什么"不自己排版"是核心设计】
 *   试卷/讲义的视觉正确性 90% 来自 CSS 的断行、行高、字距、公式上下标定位。
 *   自研排版引擎永远追不上浏览器。所以这里的原则是：
 *   浏览器负责"排"，我们只负责"抄"——抄每个字符的 x/y、每根线的粗细、每块底的色。
 *
 * 【坐标系统（极其重要，改代码前必读）】
 *   全程使用 CSS px，原点在 iframe 视口左上角，y 轴向下。
 *   iframe 宽度 = 版心宽度（contentPx = A4 宽 - 左右页边距），所以 x 直接就是
 *   "版心内坐标"，只需要在 emit.js 里加左边距即可。
 *   y 是文档流中的绝对坐标（页与页之间连续，不分页），分页在 paginate() 里做。
 *   PDF 是 y 轴向上的，翻转只发生在 emit.js 的 Y() 一个地方。
 *   1 CSS px = 0.75 pt（96dpi → 72dpi），见 PT。
 *
 * 【item（图元）数据结构】
 *   每个 item 都是一个"能在 PDF 里一次性画完"的最小单位，共 5 种：
 *
 *   1) t:'g'  单个字形（一个字符 = 一个 item，这是零字体嵌入的代价）
 *        ch     字符本身（同形替换后的）
 *        f      字体对象（fontkit 的 font，用来取轮廓和度量）
 *        glyph  fontkit glyph，glyph.path.commands 就是轮廓
 *        size   字号（px）
 *        x      字符左边界（px）
 *        y      基线 y（px）
 *        c      [r,g,b,a]，a<1 时输出层会套 ExtGState
 *        bold   false=直接填充轮廓；true=描边加粗（仅在无真粗体字形时出现）
 *        w      字符所占宽度（px，来自 Range 矩形），画下划线要用
 *        u      'u'=下划线，'s'=删除线，''=无
 *        rot    旋转弧度（来自 computed transform 的 matrix）
 *        rx,ry  旋转中心
 *        _top/_bot  该图元纵向占位，分页用
 *
 *   2) t:'r'  矩形（边框、底色块、虚线段）
 *        x,y,w,h,c,dash(0实线/1虚线/2点线),rad(圆角),rot,rx,ry
 *   3) t:'gr' 线性渐变块（用 56 条切片模拟）
 *        x,y,w,h,ang,stops:[{c,p}],rad
 *   4) t:'sh' 阴影（用 8 层环形圆角矩形叠出模糊感）
 *        x,y,w,h,rad,ox,oy,blur,c
 *   5) t:'sp' 任意路径（SVG 图形、列表圆点、根号等）
 *        path:[{c:'M'|'L'|'C'|'Q'|'Z',p:[...]}], c, stroke(线宽px，0=填充), clip
 *
 * 【性能约定】
 *   一次采集要遍历文档里所有字符，逐个 getBoundingClientRect()。
 *   典型 4 页试卷 ≈ 3000 字符 → 2 秒内可完成。若引入"每个字符查多次 DOM"的写法，
 *   会立刻掉到十几秒，改动时请保持"每字符一次 range 查询"的预算。
 * ============================================================================= */
(function (global) {
  'use strict';

  var PT = 0.75;               // CSS px → pt（96dpi → 72dpi），emit.js 里用
  var A4W = 595.276, A4H = 841.89;   // A4 尺寸，单位 pt
  var MM = 96 / 25.4;          // 1mm 等于多少 CSS px（3.7795），用来把 mm 边距换成 px

  /* 数字格式化：PDF 内容流里的数字越短越好（体积），去掉尾随 0，并消灭 "-0"。
     "-0" 会让部分阅读器把 0 宽线判成非法，必须转成 "0"。 */
  function num(v) {
    var s = v.toFixed(2);
    if (s.indexOf('.') > -1) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s === '-0' ? '0' : s;
  }

  /* ---------------- 字体选择 ----------------
   * F 是 app2.html 里 init() 通过 setFonts() 塞进来的字体表，键名含义：
   *   CJK / CJKB   中文正文常规 / 粗体（Noto Serif CJK SC 子集，见 assets/）
   *   Main...      拉丁与数字（KaTeX_Main 四个字形：常规/粗/斜/粗斜）
   *   MI           数学斜体（KaTeX_Math-Italic），变量 x、y 用这个
   *   S1..S4       大号符号（括号、求和号、积分号放大时）
   *   AMS/CAL/SCR  特殊数学字体（\mathbb、\mathcal、\mathscr）
   *   SS/TT        无衬线、等宽
   *
   * pick() 的职责：给定 CSS 的 family/style/weight 和一个具体字符，
   * 挑出"用哪个字体文件画它"。为什么需要它：PDF 里我们不用字体，只抄轮廓，
   * 所以必须由我们自己把 CSS 字体名（"SimSun, serif"、"KaTeX_Main"）映射到本地
   * 已加载的字体对象。新增字体时：assets 里加文件 → build.py 的 MAP 加一项 →
   * app2.html 的 init() 里 fk.create() → 这里加一行分支。
   */

  var F = {};   // 已加载字体表（fontkit font 对象）
  var KX = null; // KaTeX 三件套资源 {fontCss, css, js, auto}

  /* 由 UI 层注入 KaTeX 资源：fontCss 是 @font-face（保证 iframe 里用真 KaTeX 字体度量，
     否则浏览器退回到系统字体，公式宽度全错，断行也跟着错）；
     css/js/auto 用来在页面只有裸 $...$ 时现场渲染公式。 */
  function setKatexAssets(o) { KX = o; }

  function setFonts(map) { F = map; }

  /* CSS 字体名 → 字体对象。判断顺序有讲究：KaTeX 系列必须排在前面，
     否则 "KaTeX_Main" 会被当成普通衬线字，公式里的数字会变成宋体。 */
  function pick(fam, style, weight, ch) {
    var f = (fam || '').toLowerCase();
    var bold = weight === 'bold' || parseInt(weight, 10) >= 600;
    var ital = style === 'italic' || style === 'oblique';

    if (f.indexOf('katex_size4') > -1) return F.S4;
    if (f.indexOf('katex_size3') > -1) return F.S3;
    if (f.indexOf('katex_size2') > -1) return F.S2;
    if (f.indexOf('katex_size1') > -1) return F.S1;
    if (f.indexOf('katex_ams') > -1) return F.AMS;
    if (f.indexOf('katex_caligraphic') > -1) return F.CAL;
    if (f.indexOf('katex_script') > -1) return F.SCR;
    if (f.indexOf('katex_sansserif') > -1) return bold ? F.SSB : F.SS;
    if (f.indexOf('katex_typewriter') > -1) return F.TT;
    if (f.indexOf('katex_math') > -1) return bold ? F.MBI : F.MI;
    if (f.indexOf('katex_main') > -1) {
      if (bold && ital) return F.MainBI;
      if (bold) return F.MainB;
      if (ital) return F.MainI;
      return F.Main;
    }
    // 正文一律用注入的中文衬线（浏览器排版用的就是它，度量才一致）
    // 注意：粗体子集只收了 3755 个常用字，缺字由 addGlyph() 里的"退回描边"兜底。
    if (bold && F.CJKB) return F.CJKB;
    return F.CJK;
  }

  /* ---------------- SVG 路径解析 ----------------
   * KaTeX 的根号、大括号、上下划线，以及页面里内嵌的 SVG 图形，
   * 都是 <svg><path d="...">。这里把 SVG path 语法解析成我们自己
   * 的中间表示 [{c:'M'|'L'|'C'|'Q'|'Z', p:[...]}]，全是绝对坐标。
   *
   * 关键点：SVG 的 y 轴向下，和 CSS 一致，所以这里不做任何翻转；
   * 到 emit.js 的 Y() 才统一翻成 PDF 的 y 轴向上。
   * 弧线 A 会在这里被拆成三次贝塞尔（PDF 没有弧的命令），见 arcToCurves。
   */

  function parsePathD(d) {
    // 返回 [{c:'M'|'L'|'C'|'Q'|'Z', p:[...]}]
    // 说明：S/T 的"隐式镜像控制点"在这里就地展开成 C/Q，A 展开成 C，
    // 这样下游只需要处理 4 种命令。H/V 也展开成 L。
    var out = [], i = 0, n = d.length, cur = null, cmd = '';
    var nums = [];
    function numAt() {
      while (i < n && /[\s,]/.test(d[i])) i++;
      var s = i;
      if (d[i] === '+' || d[i] === '-') i++;
      while (i < n && /[0-9.]/.test(d[i])) i++;
      if (d[i] === 'e' || d[i] === 'E') { i++; if (d[i] === '+' || d[i] === '-') i++; while (i < n && /[0-9]/.test(d[i])) i++; }
      return parseFloat(d.slice(s, i));
    }
    var startX = 0, startY = 0, px = 0, py = 0, lastC = null;
    while (i < n) {
      while (i < n && /[\s,]/.test(d[i])) i++;
      if (i >= n) break;
      if (/[A-Za-z]/.test(d[i])) { cmd = d[i]; i++; }
      else if (cmd === 'M') cmd = 'L';
      else if (cmd === 'm') cmd = 'l';
      var rel = cmd === cmd.toLowerCase();
      var C = cmd.toUpperCase();
      if (C === 'Z') { out.push({ c: 'Z', p: [] }); px = startX; py = startY; cmd = ''; continue; }
      if (C === 'M') {
        var x = numAt(), y = numAt();
        if (rel) { x += px; y += py; }
        px = x; py = y; startX = x; startY = y;
        out.push({ c: 'M', p: [x, y] });
      } else if (C === 'L') {
        var x2 = numAt(), y2 = numAt();
        if (rel) { x2 += px; y2 += py; }
        px = x2; py = y2;
        out.push({ c: 'L', p: [x2, y2] });
      } else if (C === 'H') {
        var x3 = numAt(); if (rel) x3 += px;
        px = x3; out.push({ c: 'L', p: [x3, py] });
      } else if (C === 'V') {
        var y3 = numAt(); if (rel) y3 += py;
        py = y3; out.push({ c: 'L', p: [px, y3] });
      } else if (C === 'C') {
        var a1 = numAt(), b1 = numAt(), a2 = numAt(), b2 = numAt(), a3 = numAt(), b3 = numAt();
        if (rel) { a1 += px; b1 += py; a2 += px; b2 += py; a3 += px; b3 += py; }
        out.push({ c: 'C', p: [a1, b1, a2, b2, a3, b3] });
        lastC = [a2, b2]; px = a3; py = b3;
      } else if (C === 'S') {
        var s1 = numAt(), t1 = numAt(), s2 = numAt(), t2 = numAt();
        if (rel) { s1 += px; t1 += py; s2 += px; t2 += py; }
        var rx = lastC ? 2 * px - lastC[0] : px, ry = lastC ? 2 * py - lastC[1] : py;
        out.push({ c: 'C', p: [rx, ry, s1, t1, s2, t2] });
        lastC = [s1, t1]; px = s2; py = t2;
      } else if (C === 'Q') {
        var q1 = numAt(), q2 = numAt(), q3 = numAt(), q4 = numAt();
        if (rel) { q1 += px; q2 += py; q3 += px; q4 += py; }
        out.push({ c: 'Q', p: [q1, q2, q3, q4] });
        px = q3; py = q4;
      } else if (C === 'T') {
        var u1 = numAt(), u2 = numAt();
        if (rel) { u1 += px; u2 += py; }
        out.push({ c: 'Q', p: [px, py, u1, u2] });
        px = u1; py = u2;
      } else if (C === 'A') {
        var rx0 = numAt(), ry0 = numAt(), rot = numAt(), laf = numAt(), sf = numAt(), ax = numAt(), ay = numAt();
        if (rel) { ax += px; ay += py; }
        var seg = arcToCurves(px, py, rx0, ry0, rot, laf, sf, ax, ay);
        for (var k = 0; k < seg.length; k++) out.push({ c: 'C', p: seg[k] });
        px = ax; py = ay;
      } else { numAt(); }
    }
    return out;
  }

  /* SVG 椭圆弧 → 若干段三次贝塞尔。
   * 按 SVG 规范（End-point parameterization）先把端点式换算成圆心式，
   * 再每 90° 切一段、用 k = 4/3·tan(θ/4) 把圆弧控制点换算成贝塞尔控制点。
   * 为什么不用 PDF 的弧命令：PDF 内容流里根本没有弧，只有贝塞尔；
   * 而且浏览器量出来的坐标可能被缩放，硬画弧会跟相邻直线对不上。 */
  function arcToCurves(x1, y1, rx, ry, phi, fa, fs, x2, y2) {
    if (rx === 0 || ry === 0) return [[x1, y1, x2, y2, x2, y2]];
    var rad = phi * Math.PI / 180, cs = Math.cos(rad), sn = Math.sin(rad);
    var dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
    var x1p = cs * dx + sn * dy, y1p = -sn * dx + cs * dy;
    rx = Math.abs(rx); ry = Math.abs(ry);
    var lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
    if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
    var sign = (fa === fs) ? -1 : 1;
    var co = Math.sqrt(Math.max(0, (rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p) /
      (rx * rx * y1p * y1p + ry * ry * x1p * x1p)));
    var cxp = sign * co * rx * y1p / ry, cyp = -sign * co * ry * x1p / rx;
    var cx = cs * cxp - sn * cyp + (x1 + x2) / 2, cy = sn * cxp + cs * cyp + (y1 + y2) / 2;
    function ang(ux, uy, vx, vy) {
      var d = Math.sqrt(ux * ux + uy * uy) * Math.sqrt(vx * vx + vy * vy);
      var c = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / d));
      var a = Math.acos(c);
      if (ux * vy - uy * vx < 0) a = -a;
      return a;
    }
    var th1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
    var dth = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
    if (!fs && dth > 0) dth -= 2 * Math.PI;
    if (fs && dth < 0) dth += 2 * Math.PI;
    var segs = Math.ceil(Math.abs(dth / (Math.PI / 2))), res = [], t = 4 / 3 * Math.tan(dth / (4 * segs));
    for (var s2 = 0; s2 < segs; s2++) {
      var a1 = th1 + s2 * dth / segs, a2 = a1 + dth / segs;
      var e1x = cx + rx * Math.cos(a1) * cs - ry * Math.sin(a1) * sn;
      var e1y = cy + rx * Math.cos(a1) * sn + ry * Math.sin(a1) * cs;
      var e2x = cx + rx * Math.cos(a2) * cs - ry * Math.sin(a2) * sn;
      var e2y = cy + rx * Math.cos(a2) * sn + ry * Math.sin(a2) * cs;
      var d1x = -rx * Math.sin(a1) * cs - ry * Math.cos(a1) * sn;
      var d1y = -rx * Math.sin(a1) * sn + ry * Math.cos(a1) * cs;
      var d2x = -rx * Math.sin(a2) * cs - ry * Math.cos(a2) * sn;
      var d2y = -rx * Math.sin(a2) * sn + ry * Math.cos(a2) * cs;
      res.push([e1x + t * d1x, e1y + t * d1y, e2x - t * d2x, e2y - t * d2y, e2x, e2y]);
    }
    return res;
  }

  /* ---------------- 采集 ---------------- */

  /* ---------------- 颜色 ---------------- */

  /* #rgb / #rrggbb → [r,g,b,1]，分量归一化到 0..1（PDF 的 rg 要 0..1）。
     注意：现代浏览器 getComputedStyle 的颜色几乎总是 rgb()/rgba() 形式，
     hexOf 主要给渐变字符串里的 # 色标用。 */
  function hexOf(h) {
    h = h.replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    return [r / 255, g / 255, b / 255, 1];
  }

  /* 任意 CSS 颜色串 → [r,g,b,a]。
     第 4 位 alpha 必须留着：emit.js 会据此生成 /ExtGState 的 /ca /CA。
     早期版本把 alpha 丢掉，导致试卷里 rgba(0,0,0,.45) 的淡红字被印成纯红，
     这是"CSS 兼容"里最容易被忽视也最明显的一类偏差。 */
  function rgbOf(s) {
    if (s && s[0] === '#') return hexOf(s);
    if (s === 'transparent') return [0, 0, 0, 0];
    var m = s && s.match(/rgba?\(([^)]+)\)/);
    if (!m) return [0, 0, 0, 1];
    var p = m[1].split(',').map(function (v) { return parseFloat(v); });
    var a = p.length > 3 ? p[3] : 1;
    if (!isFinite(a)) a = 1;
    return [p[0] / 255, p[1] / 255, p[2] / 255, a];
  }

  /* linear-gradient 解析
   * 只支持 linear-gradient；radial/conic 返回 null（用户当前场景用不到，
   * 见 README「已知不支持」）。解析步骤：
   *   1. 按顶层逗号切段（要跟踪括号深度，因为 rgba(...) 里有逗号）
   *   2. 首段可能是角度（180deg）或方向词（to right），转成角度：
   *      0deg = 向上，90deg = 向右，180deg = 向下（CSS 规范约定）
   *   3. 其余段解析颜色 + 百分比位置，缺位置按均分补齐
   * 注意进度条/标题栏这类装饰依赖它；如果哪天出现"整块变成空白"，
   * 先确认是不是这里返回了 null。 */
  function parseGradient(str) {
    if (!str || str.indexOf('gradient') < 0) return null;
    var m = str.match(/linear-gradient\(([\s\S]*)\)/);
    if (!m) return null;
    var body = m[1], parts = [], depth = 0, cur = '';
    for (var i = 0; i < body.length; i++) {
      var ch = body[i];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; }
      else cur += ch;
    }
    parts.push(cur);

    var ang = 180, k = 0;
    var first = parts[0].trim();
    var dm = first.match(/^(-?[\d.]+)deg$/);
    if (dm) { ang = parseFloat(dm[1]); k = 1; }
    else if (/^to\s/i.test(first)) {
      if (/right/i.test(first)) ang = 90;
      else if (/left/i.test(first)) ang = 270;
      else if (/top/i.test(first)) ang = 0;
      else ang = 180;
      k = 1;
    }

    var stops = [];
    for (var j = k; j < parts.length; j++) {
      var seg = parts[j].trim();
      var cm = seg.match(/(rgba?\([^)]+\)|#[0-9a-fA-F]{3,8}|transparent)/);
      if (!cm) continue;
      var col = cm[0] === 'transparent' ? [0, 0, 0, 0] : rgbOf(cm[0]);
      var pm = seg.match(/([\d.]+)%/);
      stops.push({ c: col, p: pm ? parseFloat(pm[1]) / 100 : null });
    }
    if (stops.length < 2) return null;
    if (stops[0].p === null) stops[0].p = 0;
    if (stops[stops.length - 1].p === null) stops[stops.length - 1].p = 1;
    for (var q = 1; q < stops.length - 1; q++) {
      if (stops[q].p === null) stops[q].p = q / (stops.length - 1);
    }
    return { ang: ang, stops: stops };
  }

  /* 伪元素 content → 纯文本。
     computedStyle 给的是带引号的 CSS 字符串，如 content: "\"Q7.\"" 。
     组卷工具常把题号、"密封线"之类放在 ::before 里，这一条直接决定这些字在不在。
     只取普通引号包裹的部分；url(...) 形式的图片伪元素直接放弃（不做位图）。 */
  function contentText(cs) {
    var c = cs && cs.content;
    if (!c || c === 'none' || c === 'normal') return '';
    if (c.indexOf('url(') > -1) return '';
    var out = '', re = /"((?:[^"\\]|\\.)*)"/g, m;
    while ((m = re.exec(c))) out += m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    return out;
  }
  /* 完全透明的颜色判定（alpha=0）。用来区分"有描边没填充"等情形。 */
  function isTransparent(s) {
    if (!s || s === 'transparent') return true;
    var m = s.match(/rgba?\(([^)]+)\)/);
    if (!m) return false;
    var p = m[1].split(',');
    return p.length > 3 && parseFloat(p[3]) === 0;
  }

  /* 这些 class 的元素绝对不采集：
       katex-mathml                          KaTeX 为无障碍/复制准备的隐藏 MathML（会把公式数一遍）
       katex-html > .hide-tail               根号的可伸缩尾巴（可视化用的重复片段）
       sr-only / visually-hidden / screen-reader   给读屏器的隐藏文本 */
  var SKIP_CLASS = /(katex-mathml|sr-only|hide-tail|visually-hidden|screen-reader)/;

  /* 某元素是否整体跳过：从自身向上最多 40 层找，命中 SKIP_CLASS 或遇到
     SCRIPT/STYLE/HEAD/NOSCRIPT 就跳过。
     为什么要向上找：这些隐藏节点通常外套一层 <span aria-hidden="true">，
     只判自身会漏掉，结果是公式被画两遍、出现重影。 */
  function skipped(el) {
    var n = el;
    var depth = 0;
    while (n && n.nodeType === 1 && depth < 40) {
      if (n.classList && n.classList.length) {
        for (var i = 0; i < n.classList.length; i++) {
          if (SKIP_CLASS.test(n.classList[i])) {
            // hide-tail 里是根号图形，需要保留；其余跳过
            if (n.classList[i] === 'hide-tail') { n = n.parentElement; depth++; continue; }
            return true;
          }
        }
      }
      var tag = n.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'HEAD' || tag === 'NOSCRIPT') return true;
      n = n.parentElement; depth++;
    }
    return false;
  }

  /* 把 ::before / ::after 的 content 变成真实文本节点，之后就能被正常采集。
   *
   * 为什么必须"实体化"：伪元素不在 DOM 里，TreeWalker 永远走不到，
   * Range 也量不到它的矩形。组卷工具的题号（content:"7."）、
   * 答题卡的"密封线"、章节前的装饰符，几乎全在伪元素里——
   * 不做这一步，这些字在 PDF 里就是整块消失（曾踩过，最难发现的一类 bug）。
   *
   * 做法：给每个元素建一个 <span data-h2p-ps="1">，把伪元素的字体/字号/颜色/
   * 字距/垂直对齐抄到 inline style 上，再插到首/尾。
   * 加了 data-h2p-ps 标记，重复调用 capture() 不会越插越多。
   * 副作用：插入会改变 DOM，进而可能改变布局（比如 flex 容器多一个子项）。
   * 因此只在 iframe 的副本里做，且采集完不再复用这个 iframe。 */
  function materializePseudos(doc, win) {
    var all = doc.querySelectorAll('body *');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el.getAttribute && el.getAttribute('data-h2p-ps') === '1') continue;
      for (var q = 0; q < 2; q++) {
        var pn = q === 0 ? '::before' : '::after';
        var cs;
        try { cs = win.getComputedStyle(el, pn); } catch (e) { continue; }
        if (!cs) continue;
        var t = contentText(cs);
        if (!t) continue;
        var sp = doc.createElement('span');
        sp.setAttribute('data-h2p-ps', '1');
        sp.textContent = t;
        sp.style.fontFamily = cs.fontFamily;
        sp.style.fontSize = cs.fontSize;
        sp.style.fontWeight = cs.fontWeight;
        sp.style.fontStyle = cs.fontStyle;
        sp.style.color = cs.color;
        sp.style.letterSpacing = cs.letterSpacing;
        sp.style.verticalAlign = cs.verticalAlign;
        if (q === 0) el.insertBefore(sp, el.firstChild);
        else el.appendChild(sp);
      }
      el.setAttribute('data-h2p-ps', '1');
    }
  }

  /* 同形替换表：字体里没有这些码位，就换成形近且有字形的字符。
   * 用"码位 → 码位"而不是"字符 → 字符"，是因为 \u00AD 这类不可见字符
   * 直接写在源码里会看不见、也容易在编辑器里被吃掉。
   * 目前最常触发的是 ✔(2714) 与 −(2212)：很多字体的减号是 U+2212，
   * 但 DejaVu/KaTeX 里只有 U+002D，不替换就会丢掉整题的行间负号。 */
  var ALIAS = { 0x2714: 0x2713, 0x2718: 0x2717, 0x2217: 0x002a, 0x2212: 0x002d,
    0x2010: 0x002d, 0x2011: 0x002d, 0x00ad: 0x002d, 0xff5e: 0x007e, 0x02c6: 0x005e };

  /* 画圆的贝塞尔近似：k = 0.5523 是 4 段三次贝塞尔拟合单位圆的标准系数。
   * 用于无序列表的圆点（::marker 不在 DOM，只能自己画）。 */
  function circlePath(cx, cy, r) {
    var k = 0.5523 * r;
    return [
      { c: 'M', p: [cx + r, cy] },
      { c: 'C', p: [cx + r, cy + k, cx + k, cy + r, cx, cy + r] },
      { c: 'C', p: [cx - k, cy + r, cx - r, cy + k, cx - r, cy] },
      { c: 'C', p: [cx - r, cy - k, cx - k, cy - r, cx, cy - r] },
      { c: 'C', p: [cx + k, cy - r, cx + r, cy - k, cx + r, cy] },
      { c: 'Z' }
    ];
  }

  /* KaTeX 在 iframe 里的渲染状态，失败时把原因带回去显示在界面上。
     ok = 渲染出的 .katex 节点数（-1 表示没跑过），err = 异常文本。
     排查经验：ok=0 且页面明明有公式，通常是 iframe 缺 allow-scripts，
     或 KX.css 没注入（只注入了 fontCss），此时公式会退化成一行纯文本。 */
  var KXST = { ok: -1, err: '' };

  /* ===========================================================================
   * capture(ifr) —— 采集主函数，一口气跑完 5 个阶段：
   *
   *   1.   文字：TreeWalker 遍历所有文本节点，逐字符量矩形 → t:'g'
   *   1.5 列表 marker：::marker 不在 DOM，按 li 的序号/圆点自己补
   *   2.   SVG：解析 path/rect/circle… 并套上 viewBox 变换 → t:'sp'
   *   3.   盒子：边框、底色、圆角、渐变、阴影 → t:'r' / 'gr' / 'sh'
   *   4.   分页禁区：记录 break-inside:avoid 的区域，供 paginate 避让
   *   5.   超宽检测：内容越过版心就告警（否则会被静默裁掉）
   *
   * 返回值 { items, blocks, missing, over, kx, width, height }
   *   注意 iframe 里的文档已被 materializePseudos 改动过，用完即弃。
   * =========================================================================== */
  function capture(ifr) {
    var doc = ifr.contentDocument, win = ifr.contentWindow;
    var body = doc.body;
    var items = [];
    var missMap = {};

    materializePseudos(doc, win);

    /* addGlyph —— 把"一个字符 × 一个位置"变成 t:'g' 图元。
     * 参数：ch 字符，font 字体对象，size 字号(px)，x 左边界，yBase 基线 y。
     *
     * 这里有三级降级，顺序不能乱：
     *   ① 原字体有字形 → 直接用
     *   ② 原字体没有 → 换一个 pick() 出来的字体再试（比如粗体缺字退常规）
     *   ③ 还不行 → 查 ALIAS 同形替换表
     *   ④ 粗体仍缺字 → 退回常规轮廓 + 描边加粗（见末尾 bold 处理）
     *   ⑤ 全失败 → 记进 missMap，界面提示"缺字形 N 个"
     *
     * 为什么要 yBase 而不是 top：PDF 里字形是按基线定位的，字体轮廓本身
     * 已经带了上伸/下伸；用 top 定位会让不同字体的行基线抖动，
     * 中文和公式混排时尤其明显。
     */
    function addGlyph(ch, font, size, x, yBase, color, bold, extra) {
      var g = safeGlyph(font, ch);
      if (!g) {
        var alt = pick('', '', bold ? '700' : '400', ch);
        if (alt && alt !== font) { font = alt; g = safeGlyph(font, ch); }
      }
      if (!g) {
        var cp0 = ch.codePointAt(0);
        var al0 = ALIAS[cp0];
        if (al0) {
          var ch0 = String.fromCodePoint(al0);
          var f0 = pick('', '', bold ? '700' : '400', ch0);
          if (f0) { var g0 = safeGlyph(f0, ch0); if (g0) { font = f0; g = g0; ch = ch0; } }
        }
      }
      // 粗体子集只收常用字：生僻字退回常规轮廓 + 描边加粗，绝不丢字
      if (!g && bold && F.CJK && font !== F.CJK) {
        var cpB = ch.codePointAt(0);
        if (cpB > 0x2E80) {           // 只对中日韩字符启用，公式字形不乱退
          var gr = safeGlyph(F.CJK, ch);
          if (gr) { font = F.CJK; g = gr; }
        }
      }
      if (!g) { missMap[ch] = 1; return; }
      if (F.CJKB && font === F.CJKB) bold = false;   // 已经是真粗体轮廓
      var asc = font.ascent / font.unitsPerEm * size;
      var desc = (-font.descent) / font.unitsPerEm * size;
      var it = {
        t: 'g', ch: ch, f: font, glyph: g, size: size, x: x, y: yBase,
        c: color, bold: bold, _top: yBase - asc, _bot: yBase + desc
      };
      if (extra) {
        if (extra.w) it.w = extra.w;
        if (extra.u) it.u = extra.u;
        if (extra.rot) { it.rot = extra.rot; it.rx = x + (extra.w || size * 0.5) / 2; it.ry = yBase - size * 0.28; }
      }
      items.push(it);
    }

    /* --- 1. 文字：逐字符测量 ---
     * 核心手法：Range 精确到单个字符，getBoundingClientRect() 得到它在
     * iframe 视口中的绝对矩形。这是整条链路能"保真"的根：
     * 断行、字距、公式上下标的位置全部由浏览器算好，我们只是把结果抄下来。
     *
     * 代价：每个字符一次 Range + 一次 getBoundingClientRect。
     * 3000 字的卷子约 1 秒，请不要在这层再加"每字符多次查询"的操作。
     */
    var walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT, null);
    var cacheStyle = new Map();
    var node;
    var range = doc.createRange();

    while ((node = walker.nextNode())) {
      var s = node.nodeValue;
      if (!s || !s.trim()) continue;
      var el = node.parentElement;
      if (!el || skipped(el)) continue;

      var cs = cacheStyle.get(el);
      if (!cs) { cs = win.getComputedStyle(el); cacheStyle.set(el, cs); }
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;

      var size = parseFloat(cs.fontSize);
      if (!size || size <= 0) continue;
      var color = rgbOf(cs.color);
      var bold = (parseInt(cs.fontWeight, 10) >= 600);
      /* 旋转：只认 2D 矩阵的旋转角。CSS 的 transform 计算值一律是 matrix(a,b,c,d,e,f)，
         旋转角 = atan2(b,a)。这里只取角度不取缩放/斜切——试卷里的 rotate 几乎只有
         "印章式斜盖"这一种用法，缩放交给字号本身即可。
         注意：旋转是绕过中心转的，中心点由 emit.js 用 rx/ry 计算，两处必须一致。 */
      var rotA = 0;
      if (cs.transform && cs.transform !== 'none') {
        var tm2 = cs.transform.match(/matrix\(([^)]+)\)/);
        if (tm2) {
          var tp = tm2[1].split(',').map(parseFloat);
          var an = Math.atan2(tp[1], tp[0]);
          if (Math.abs(an) > 0.004) rotA = an;
        }
      }
      /* 下划线/删除线：CSS 让浏览器画线，PDF 里得自己画。
         这里只记录"有/没有"，线的粗细和位置在 emit.js 里按字号推算。 */
      var deco = cs.textDecorationLine || cs.textDecoration || '';
      if (deco.indexOf('underline') > -1) deco = 'u';
      else if (deco.indexOf('line-through') > -1) deco = 's';
      else deco = '';

      // 逐字取矩形
      var n = s.length;
      if (n > 400) {   // 超长文本节点：按行框 + 字宽推进，避免过慢
        var rects = [];
        range.setStart(node, 0); range.setEnd(node, n);
        var rl = range.getClientRects();
        for (var li = 0; li < rl.length; li++) rects.push(rl[li]);
        var idx = 0;
        for (var ri = 0; ri < rects.length; ri++) {
          var rr = rects[ri];
          var cx = rr.left;
          while (idx < n) {
            var chx = s[idx];
            if (chx === '\n') { idx++; break; }
            if (cx > rr.right - 0.5) break;
            var w = 0;
            if (chx !== ' ' && chx !== '\t') {
              var fnt = pick(cs.fontFamily, cs.fontStyle, cs.fontWeight, chx);
              var gl = safeGlyph(fnt, chx);
              w = gl ? gl.advanceWidth / fnt.unitsPerEm * size : size * 0.5;
              if (cx + w > rr.right + w * 0.6) break;
              var asc = fnt.ascent / fnt.unitsPerEm;
              addGlyph(chx, fnt, size, cx, rr.top + asc * size, color, bold);
            } else { w = size * 0.28; }
            cx += w; idx++;
          }
        }
        continue;
      }

      for (var i = 0; i < n; i++) {
        var ch = s[i];
        if (ch === ' ' || ch === '\n' || ch === '\t' || ch === '\u200b' || ch === '\u00a0') continue;
        range.setStart(node, i); range.setEnd(node, i + 1);
        var r = range.getBoundingClientRect();
        if (!r || (r.width === 0 && r.height === 0)) continue;
        if (r.width === 0) continue;
        var fnt2 = pick(cs.fontFamily, cs.fontStyle, cs.fontWeight, ch);
        var asc2 = fnt2.ascent / fnt2.unitsPerEm;
        addGlyph(ch, fnt2, size, r.left, r.top + asc2 * size, color, bold,
          { w: r.width, u: deco, rot: rotA });
      }
    }

    /* --- 1.5 列表 marker（::marker 不在 DOM 中，需手工补） ---
     * 无序列表：自己画一个圆点（贝塞尔），半径按字号 0.145 倍，位置按 li 左边界往左退。
     * 有序列表：按同级 <li> 的序号推出 "1." "2."，逐字用字体 advance 累加排版。
     * 已知不足：只支持 decimal 与默认圆点，不支持 roman / 中文数字 / 自定义 counter。
     * 若要扩展，在 listStyleType 上做分支，别改这里的定位逻辑（那套偏移是实测调出来的）。 */
    var lis = doc.querySelectorAll('li');
    for (var li3 = 0; li3 < lis.length; li3++) {
      var li = lis[li3];
      if (skipped(li)) continue;
      var lcs = win.getComputedStyle(li);
      if (lcs.listStyleType === 'none') continue;
      var lr = li.getBoundingClientRect();
      if (lr.height < 2) continue;
      var lsize = parseFloat(lcs.fontSize);
      if (!lsize) continue;
      var lcolor = rgbOf(lcs.color);
      var lbold = parseInt(lcs.fontWeight, 10) >= 600;

      // 第一行基线
      var tw = doc.createTreeWalker(li, NodeFilter.SHOW_TEXT, null), tn = null, tEl = null;
      while ((tn = tw.nextNode())) { if (tn.nodeValue && tn.nodeValue.trim()) { tEl = tn; break; } }
      var baseY = lr.top + lsize * 0.8;
      if (tEl) {
        var lr2 = doc.createRange(); lr2.setStart(tEl, 0); lr2.setEnd(tEl, 1);
        var b2 = lr2.getBoundingClientRect();
        if (b2.height > 0) baseY = b2.top + lsize * 0.76;
      }

      var isOrdered = !!(li.parentElement && li.parentElement.tagName === 'OL');
      var markerX = lr.left - lsize * 0.42;
      if (!isOrdered) {
        var rr3 = lsize * 0.145;
        items.push({ t: 'sp', path: circlePath(markerX - rr3 * 1.3, baseY - lsize * 0.30, rr3),
          c: lcolor, _top: baseY - lsize * 0.45, _bot: baseY - lsize * 0.12 });
      } else {
        var idx = 1, sib = li;
        while ((sib = sib.previousElementSibling)) if (sib.tagName === 'LI') idx++;
        var label = idx + '.';
        var lw = 0, j4;
        for (j4 = 0; j4 < label.length; j4++) {
          var f4 = pick(lcs.fontFamily, lcs.fontStyle, lcs.fontWeight, label[j4]);
          var g4 = safeGlyph(f4, label[j4]);
          lw += g4 ? g4.advanceWidth / f4.unitsPerEm * lsize : lsize * 0.5;
        }
        var cx4 = markerX - lw;
        for (j4 = 0; j4 < label.length; j4++) {
          var ch4 = label[j4];
          var f5 = pick(lcs.fontFamily, lcs.fontStyle, lcs.fontWeight, ch4);
          var g5 = safeGlyph(f5, ch4);
          if (!g5) continue;
          var asc5 = f5.ascent / f5.unitsPerEm;
          addGlyph(ch4, f5, lsize, cx4, baseY, lcolor, lbold, { w: 0 });
          cx4 += g5.advanceWidth / f5.unitsPerEm * lsize;
        }
      }
    }

    /* --- 2. SVG 图形 ---
     * 处理顺序很重要：先按 viewBox 算出缩放 sc 与偏移 (ox,oy)，
     * 再把每个子图形的原始坐标乘进去，得到 CSS px 绝对坐标。
     * preserveAspectRatio 的三档对齐（xMin/xMax/xMid × YMin/YMax/YMid）必须都支持，
     * 因为 KaTeX 的大括号、根号用的是 viewBox + 特定对齐，错一档就会整体偏移。
     *
     * 裁剪：向上找 6 层，遇到 overflow != visible 的祖先就取交集，
     * 由 emit.js 用 W n 裁切。少了这一步，根号的尾巴会从行末伸出来。
     */
    var svgs = doc.querySelectorAll('svg');
    for (var si = 0; si < svgs.length; si++) {
      var svg = svgs[si];
      if (skipped(svg)) continue;
      var sr = svg.getBoundingClientRect();
      if (sr.width < 0.4 || sr.height < 0.4) continue;
      var vb = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
      if (vb.length !== 4 || !isFinite(vb[2])) continue;
      var par = (svg.getAttribute('preserveAspectRatio') || 'xMidYMid meet');
      var slice = par.indexOf('slice') > -1;
      var sx = sr.width / vb[2], sy = sr.height / vb[3];
      var sc = slice ? Math.max(sx, sy) : Math.min(sx, sy);
      var ox = sr.left - vb[0] * sc, oy = sr.top - vb[1] * sc;
      if (par.indexOf('xMin') > -1) ox = sr.left - vb[0] * sc;
      else if (par.indexOf('xMax') > -1) ox = sr.left + sr.width - vb[2] * sc - vb[0] * sc;
      else ox = sr.left + (sr.width - vb[2] * sc) / 2 - vb[0] * sc;
      if (par.indexOf('YMin') > -1) oy = sr.top - vb[1] * sc;
      else if (par.indexOf('YMax') > -1) oy = sr.top + sr.height - vb[3] * sc - vb[1] * sc;
      else oy = sr.top + (sr.height - vb[3] * sc) / 2 - vb[1] * sc;

      // 裁剪：取最近 overflow 祖先
      var clip = { l: -1e9, t: -1e9, r: 1e9, b: 1e9 };
      var anc = svg.parentElement, k2 = 0;
      while (anc && k2 < 6) {
        var acs = win.getComputedStyle(anc);
        if (acs.overflow !== 'visible' && acs.overflow !== '') {
          var ar = anc.getBoundingClientRect();
          clip = { l: Math.max(clip.l, ar.left), t: Math.max(clip.t, ar.top), r: Math.min(clip.r, ar.right), b: Math.min(clip.b, ar.bottom) };
        }
        anc = anc.parentElement; k2++;
      }

      var shapes = svg.querySelectorAll('path,rect,circle,ellipse,line,polygon,polyline');
      for (var pi = 0; pi < shapes.length; pi++) {
        var sh = shapes[pi];
        var sctx = win.getComputedStyle(sh);
        var fill = sctx.fill, stroke = sctx.stroke, sw = parseFloat(sctx.strokeWidth || 0);
        var col = null, isFill = true;
        if (!isTransparent(fill)) col = rgbOf(fill);
        else if (!isTransparent(stroke)) { col = rgbOf(stroke); isFill = false; }
        if (!col) continue;

        var segs = [];
        var tag = sh.tagName.toLowerCase();
        if (tag === 'path') segs = parsePathD(sh.getAttribute('d') || '');
        else if (tag === 'rect') {
          var rx0 = +sh.getAttribute('x') || 0, ry0 = +sh.getAttribute('y') || 0;
          var rw = +sh.getAttribute('width') || 0, rh = +sh.getAttribute('height') || 0;
          segs = parsePathD('M' + rx0 + ' ' + ry0 + 'H' + (rx0 + rw) + 'V' + (ry0 + rh) + 'H' + rx0 + 'Z');
        } else if (tag === 'circle' || tag === 'ellipse') {
          var ccx = +sh.getAttribute('cx') || 0, ccy = +sh.getAttribute('cy') || 0;
          var crx = tag === 'circle' ? (+sh.getAttribute('r') || 0) : (+sh.getAttribute('rx') || 0);
          var cry = tag === 'circle' ? (+sh.getAttribute('r') || 0) : (+sh.getAttribute('ry') || 0);
          segs = parsePathD('M' + (ccx - crx) + ' ' + ccy + 'A' + crx + ' ' + cry + ' 0 1 0 ' + (ccx + crx) + ' ' + ccy + 'A' + crx + ' ' + cry + ' 0 1 0 ' + (ccx - crx) + ' ' + ccy + 'Z');
        } else if (tag === 'line') {
          segs = parsePathD('M' + sh.getAttribute('x1') + ' ' + sh.getAttribute('y1') + 'L' + sh.getAttribute('x2') + ' ' + sh.getAttribute('y2'));
        } else {
          var pts = (sh.getAttribute('points') || '').trim();
          if (pts) segs = parsePathD('M' + pts.replace(/\s+/g, ' ').trim().replace(/ /g, ',') + (tag === 'polygon' ? 'Z' : ''));
        }
        if (!segs.length) continue;

        // 变换到 CSS px
        var path = [];
        for (var gi = 0; gi < segs.length; gi++) {
          var sg = segs[gi];
          if (sg.c === 'Z') { path.push({ c: 'Z' }); continue; }
          var pp = [];
          for (var qi = 0; qi < sg.p.length; qi += 2) {
            pp.push(sg.p[qi] * sc + ox, sg.p[qi + 1] * sc + oy);
          }
          path.push({ c: sg.c, p: pp });
        }
        var ymin = 1e9, ymax = -1e9;
        for (var yi = 0; yi < path.length; yi++) {
          var pp2 = path[yi].p;
          if (!pp2) continue;
          for (var yj = 1; yj < pp2.length; yj += 2) {
            if (pp2[yj] < ymin) ymin = pp2[yj];
            if (pp2[yj] > ymax) ymax = pp2[yj];
          }
        }
        if (ymin > 1e8) { ymin = sr.top; ymax = sr.bottom; }
        items.push({ t: 'sp', path: path, c: col, stroke: isFill ? 0 : Math.max(sw * sc, 0.4),
          clip: clip, _top: ymin, _bot: ymax });
      }
    }

    /* --- 3. 细线（边框 / 分数线上横线） ---
     * 只做"矩形描边"这一种模型：把四条边各自变成一个 t:'r' 矩形。
     * 为什么不描边：浏览器把 1px 边框画在哪、抗锯齿怎么分配，没法抄；
     * 用矩形填充反而和打印稿更接近（这条是拿真实试卷逐行对齐验过的）。
     *
     * 踩过的坑（改动前务必读）：
     *   ① 早期有 `if (height > 3.2) continue` 的高度过滤 —— 结果 110px 高的
     *      答题区虚线底边整段丢掉。现在不按高度过滤，按宽度<=0.3 过滤。
     *   ② 虚线的 dash 数组是按线宽推的（虚线 3.2 倍、点线 1 倍），
     *      不是 CSS 的 dash 值——CSS 的 dash 换算到 pt 后在不同阅读器不一致。
     *   ③ 表格的竖线以前从未采集，靠 borderLeft/right 这两行补上。
     * 上限：最多 900 条线、400 个底色/渐变/阴影，防止恶意页面卡死手机。
     */
    var all = doc.querySelectorAll('*');
    var lineCount = 0;
    for (var ai = 0; ai < all.length; ai++) {
      var el2 = all[ai];
      if (lineCount > 900) break;
      var tag2 = el2.tagName;
      if (tag2 === 'SCRIPT' || tag2 === 'STYLE' || tag2 === 'SVG' || tag2 === 'PATH') continue;
      var rr2 = el2.getBoundingClientRect();
      if (rr2.width < 1.2 || rr2.height < 0.6) continue;
      var cs2 = win.getComputedStyle(el2);
      if (cs2.display === 'none' || cs2.visibility === 'hidden') continue;

      var bl = parseFloat(cs2.borderLeftWidth) || 0;
      var br = parseFloat(cs2.borderRightWidth) || 0;
      var bt = parseFloat(cs2.borderTopWidth) || 0;
      var bb = parseFloat(cs2.borderBottomWidth) || 0;

      function dashOf(style) { return style === 'dashed' ? 1 : (style === 'dotted' ? 2 : 0); }
      function addLine(x, y, w, h, col, dash) {
        if (w < 0.3 || h < 0.3) return;
        items.push({ t: 'r', x: x, y: y, w: w, h: h, c: col, dash: dash || 0, _top: y, _bot: y + h });
        lineCount++;
      }

      if (bb > 0.2) addLine(rr2.left + bl, rr2.top + rr2.height - bb,
        Math.max(0.5, rr2.width - bl - br), bb, rgbOf(cs2.borderBottomColor), dashOf(cs2.borderBottomStyle));
      if (bt > 0.2) addLine(rr2.left + bl, rr2.top,
        Math.max(0.5, rr2.width - bl - br), bt, rgbOf(cs2.borderTopColor), dashOf(cs2.borderTopStyle));
      if (bl > 0.2) addLine(rr2.left, rr2.top, bl, rr2.height, rgbOf(cs2.borderLeftColor), dashOf(cs2.borderLeftStyle));
      if (br > 0.2) addLine(rr2.left + rr2.width - br, rr2.top, br, rr2.height, rgbOf(cs2.borderRightColor), dashOf(cs2.borderRightStyle));

      var bgImg = cs2.backgroundImage;
      var grad = parseGradient(bgImg);
      if (grad && rr2.width > 2 && rr2.height > 2 && lineCount < 400) {
        items.push({ t: 'gr', x: rr2.left, y: rr2.top, w: rr2.width, h: rr2.height,
          ang: grad.ang, stops: grad.stops, rad: parseFloat(cs2.borderTopLeftRadius) || 0,
          _top: rr2.top, _bot: rr2.top + rr2.height });
      }

      var sh = cs2.boxShadow;
      var shm = sh && sh.match(/(rgba?\([^)]+\))\s+(-?[\d.]+)px\s+(-?[\d.]+)px\s+([\d.]+)px/);
      if (shm && rr2.width > 4 && rr2.height > 4 && lineCount < 400) {
        var shc = rgbOf(shm[1]);
        items.push({ t: 'sh', x: rr2.left, y: rr2.top, w: rr2.width, h: rr2.height,
          rad: parseFloat(cs2.borderTopLeftRadius) || 0,
          ox: parseFloat(shm[2]), oy: parseFloat(shm[3]), blur: parseFloat(shm[4]),
          c: shc, _top: rr2.top - shm[4], _bot: rr2.top + rr2.height + shm[4] });
      }

      /* 近距离白 retains：底色块要跳过"近白纯色"，否则每页会多出成百个看不见的白色矩形，
         体积和渲染时间都白涨。但半透明白（alpha<1）不能跳 —— 它是压暗/压色效果的载体。 */
      var bg = cs2.backgroundColor;
      if (!isTransparent(bg) && lineCount < 400) {
        var bgc = rgbOf(bg);
        if (!(bgc[0] > 0.985 && bgc[1] > 0.985 && bgc[2] > 0.985) || bgc[3] < 0.999) {
          var rad = parseFloat(cs2.borderTopLeftRadius) || 0;
          var rotB = 0;
          if (cs2.transform && cs2.transform !== 'none') {
            var tb = cs2.transform.match(/matrix\(([^)]+)\)/);
            if (tb) {
              var bp = tb[1].split(',').map(parseFloat);
              var ba = Math.atan2(bp[1], bp[0]);
              if (Math.abs(ba) > 0.004) rotB = ba;
            }
          }
          items.push({ t: 'r', x: rr2.left, y: rr2.top, w: rr2.width, h: rr2.height, c: bgc,
            rad: rad, rot: rotB, rx: rr2.left + rr2.width / 2, ry: rr2.top + rr2.height / 2,
            _top: rr2.top, _bot: rr2.top + rr2.height });
        }
      }
    }

    /* --- 3.5 位图：把 <img> 的像素搬进 PDF ---
     *
     * 为什么必须有这一段：很多组卷工具（包括"真题拆卷"类工具）把整块题干
     * ——题干文字、坐标图、二维码、水印——直接导成一张 webp 塞进 <img>。
     * 这些内容根本不在文字层里，只采集字形的话那一道题就是一片白，
     * 用户看到的现象就是"图导不出来"。图像不是装饰，是正文的一部分。
     *
     * 做法：在文档自己的 canvas 里重画一遍再取 ImageData，然后以
     * /DeviceGray（或 /DeviceRGB）+ /FlateDecode 直接嵌成 Image XObject。
     *
     * 几个刻意的取舍：
     *   ① 采样尺寸 = 原始像素，不放大也不缩小。图在页面上早被 CSS 缩到版心宽，
     *      原始像素就是信息上限；降采样只会更模糊，放大只是徒增体积。
     *   ② 先判灰度再决定色彩空间：扫描件、截图常常是三通道但视觉上无彩，
     *      转 /DeviceGray 直接省掉 2/3 的原始字节，压完也小得多。
     *      容差 18 是给 webp 有损编码留下的色偏余量（实测水印区会差 1~6）。
     *   ③ 先铺白底再画图：webp 可能带透明通道，不铺底会露出黑底。
     *   ④ 不做矢量化描摹，也不做 OCR。位图就是位图 —— 硬描边会把抗锯齿文字
     *      变成锯齿块，比直接嵌图难看十倍。
     *   ⑤ 单张长边上限 1800px：手机 canvas 内存有限，超大图先降一档。
     */
    var imgs = doc.querySelectorAll('img');
    var imgN = 0;
    for (var mi = 0; mi < imgs.length; mi++) {
      var mel = imgs[mi];
      var mcs = win.getComputedStyle(mel);
      if (mcs.display === 'none' || mcs.visibility === 'hidden') continue;
      var mr = mel.getBoundingClientRect();
      if (mr.width < 2 || mr.height < 2) continue;
      var nw = mel.naturalWidth || 0, nh = mel.naturalHeight || 0;
      if (!nw || !nh) continue;                 // 图还没解码完，跳过比画个黑块好
      var cw = nw, chh = nh, MAXD = 1800;
      if (Math.max(cw, chh) > MAXD) {
        var sc2 = MAXD / Math.max(cw, chh);
        cw = Math.max(1, Math.round(cw * sc2));
        chh = Math.max(1, Math.round(chh * sc2));
      }
      var cv = doc.createElement('canvas');
      cv.width = cw; cv.height = chh;
      var c2d = cv.getContext('2d');
      var idat = null;
      try {
        c2d.fillStyle = '#fff';
        c2d.fillRect(0, 0, cw, chh);
        c2d.drawImage(mel, 0, 0, cw, chh);
        idat = c2d.getImageData(0, 0, cw, chh);
      } catch (e) { idat = null; }
      if (!idat) continue;                      // 极少数被污染的 canvas 直接放弃
      var dd = idat.data, np = cw * chh, k5;
      /* 判"能不能当灰度图存"：不是要求一个彩色像素都没有 —— 那太苛刻。
       * webp 有损编码会留下大面色偏，扫描件还会带纸张泛黄，逐像素严判会把
       * 几乎所有图都判成彩色，于是全部按 /DeviceRGB 存，体积直接三倍。
       * 改成看比例：明显有彩（通道差 > 40）的像素占不到 6%，就当灰度处理。
       * 这个判据放过的是"轻微偏色 / 小面积彩色水印"，抓住的是"真正的彩色示意图"。 */
      var colorful = 0, npix = np;
      for (k5 = 0; k5 < dd.length; k5 += 4) {
        var d1 = dd[k5] - dd[k5 + 1], d2 = dd[k5 + 1] - dd[k5 + 2], d3 = dd[k5] - dd[k5 + 2];
        var mx = Math.max(d1 < 0 ? -d1 : d1, d2 < 0 ? -d2 : d2, d3 < 0 ? -d3 : d3);
        if (mx > 40) { colorful++; if (colorful > npix * 0.06) break; }
      }
      var grayscale = colorful <= np * 0.06;
      var pix, p5;
      if (grayscale) {
        pix = new Uint8Array(np);
        for (k5 = 0, p5 = 0; k5 < dd.length; k5 += 4) {
          pix[p5++] = (dd[k5] * 0.299 + dd[k5 + 1] * 0.587 + dd[k5 + 2] * 0.114) | 0;
        }
      } else {
        pix = new Uint8Array(np * 3);
        for (k5 = 0, p5 = 0; k5 < dd.length; k5 += 4) {
          pix[p5++] = dd[k5]; pix[p5++] = dd[k5 + 1]; pix[p5++] = dd[k5 + 2];
        }
      }
      // 去重键：同一个 data URI 在多道题里复用时，PDF 里只该存一份
      var srcK = '';
      try {
        var sr0 = mel.currentSrc || mel.src || '';
        srcK = sr0.length + ':' + sr0.slice(0, 48) + '|' + sr0.slice(-48);
      } catch (e2) { srcK = 'n' + mi; }
      items.push({
        t: 'img', x: mr.left, y: mr.top, w: mr.width, h: mr.height,
        iw: cw, ih: chh, gray: grayscale, pix: pix, key: srcK,
        _top: mr.top, _bot: mr.bottom
      });
      imgN++;
    }

    /* --- 4. 分页禁区 ---
     * 记录 break-inside:avoid 的区块，paginate() 断页时会把断点往前挪，避开它。
     * 只收高度 > 20px 的块（太矮的块避让只会造成大面积空白）。
     * 超过一页高的块在 paginate 里会被过滤掉，否则无处安放。
     * 这类区块最典型的就是"一道题的题干 + 全部选项"裹在 <div class="q"> 里。 */
    var blocks = [];
    for (var bi3 = 0; bi3 < all.length && blocks.length < 500; bi3++) {
      var e4 = all[bi3];
      var tag4 = e4.tagName;
      if (tag4 === 'SCRIPT' || tag4 === 'STYLE') continue;
      var cs4;
      try { cs4 = win.getComputedStyle(e4); } catch (e) { continue; }
      if (tag4 === 'IMG') {
        // 位图天生不可分割：跨页切开就会出现半张图 + 半张图的残卷，
        // 所以不管作者写没写 break-inside，一律登记成禁区。
        var r4i = e4.getBoundingClientRect();
        if (r4i.height > 20) blocks.push({ t: r4i.top, b: r4i.bottom });
        continue;
      }
      if (cs4.breakInside === 'avoid' || cs4.pageBreakInside === 'avoid') {
        var r4 = e4.getBoundingClientRect();
        if (r4.height > 20) blocks.push({ t: r4.top, b: r4.bottom });
      }
    }

    // 按 y 排序是分页的前提：paginate 按 _top 顺序找"行"，顺序乱了会把页切碎。
    // 注意这里只按 _top 排，同一行的左右顺序由 emit 的绘制顺序决定；
    // 因为每个图元自带绝对坐标，绘制顺序对结果没有影响（除非有重叠遮挡）。
    items.sort(function (a, b) { return (a._top || 0) - (b._top || 0); });

    /* --- 5. 超宽检测：越过版心的图元会被裁掉，必须告警 ---
     * 背景：行间公式不会被浏览器折行（KaTeX 的 .katex-display 是 nowrap），
     * 一旦比版心宽，右边那截会直接跑到页面外，在打印稿上被静默裁掉。
     * 这里只做"检测 + 报出最宽那一行的文字"，不做自动缩放：
     * 自动缩放会让该行字号与上下文不一致，还会让分数线（独立图形对象）错位。
     * 判定阈值 0.5px，是为了容忍子像素舍入，避免正常页面误报。 */
    var LW = doc.documentElement.clientWidth;
    var over = { n: 0, max: 0, left: 0, w: LW, rows: [] };
    var ovG = [];
    for (var oi = 0; oi < items.length; oi++) {
      var oit = items[oi], rx = null, lx = null;
      if (oit.t === 'g') { rx = oit.x + (oit.w || oit.size * 0.6); lx = oit.x; }
      else if (oit.t === 'r' || oit.t === 'gr' || oit.t === 'sh') { rx = oit.x + oit.w; lx = oit.x; }
      if (rx == null) continue;
      if (rx > LW + 0.5) { over.n++; if (rx - LW > over.max) over.max = rx - LW; }
      if (lx < -0.5) { over.n++; if (-lx > over.left) over.left = -lx; }
      if (rx > LW + 0.5 && oit.t === 'g') ovG.push(oit);
    }
    if (ovG.length) {
      // 按纵向分带找出最宽的那一行，再按 x 排序拼出可辨认的片段
      var bands = {}, best = null;
      for (var gi = 0; gi < ovG.length; gi++) {
        var gg = ovG[gi], kb = Math.round((gg._top || 0) / 10);
        if (!bands[kb]) bands[kb] = [];
        bands[kb].push(gg);
      }
      for (var kk in bands) {
        var arr = bands[kk], mr = 0;
        for (var ai = 0; ai < arr.length; ai++) {
          var ar = arr[ai].x + (arr[ai].w || arr[ai].size * 0.6);
          if (ar > mr) mr = ar;
        }
        if (!best || mr > best.r) best = { r: mr, a: arr };
      }
      if (best) {
        best.a.sort(function (a, b) { return a.x - b.x; });
        var snip = '', lastx = -1e9;
        for (var si = 0; si < best.a.length && snip.length < 16; si++) {
          if (best.a[si].x < lastx) continue;      // 同 x 的上下标只取一次
          lastx = best.a[si].x + 1;
          snip += best.a[si].ch;
        }
        over.rows.push(snip);
      }
    }

    /* 返回给 UI / emit 的契约（改名会牵动 app2.html 与 emit.js，请一起改）：
         items    图元数组，已按 _top 排序
         blocks   [{t,b}] 分页禁区（px，绝对坐标）
         missing  缺字形字符数组（界面提示用，不影响出图）
         kx       KaTeX 渲染状态 {ok,err}
         over     超宽检测结果 {n,max,left,w,rows}
         images   成功嵌入的位图张数（>0 说明这份卷子含图片内容）
         width/height  文档总尺寸（px） */
    return {
      items: items,
      blocks: blocks,
      missing: Object.keys(missMap),
      kx: KXST,
      over: over,
      images: imgN,
      width: doc.documentElement.scrollWidth,
      height: Math.max(body.scrollHeight, doc.documentElement.scrollHeight)
    };
  }

  /* 安全取字形：没有字形时返回 null，绝不抛异常。
     fontkit 对缺字会抛 OutOfBounds，一个字符就足以中断整份文档的转换，所以必须挡。 */
  function safeGlyph(font, ch) {
    if (!font) return null;
    var cp = ch.codePointAt(0);
    if (!font.hasGlyphForCodePoint(cp)) return null;
    return font.glyphForCodePoint(cp);
  }

  /* 只有 load 一个对外入口，其余都是内部函数。
     load(html, widthPx, fontList, cb)
       html      源 HTML 字符串（可为完整文档或片段）
       widthPx   版心宽度（CSS px）= (210 - 左右边距mm) * 3.7795
       fontList  [{name:'H2PSerif', buf:ArrayBuffer}]，注册到 iframe 里
       cb(err, ifr)  排版与公式渲染都完成后回调
     ★ 关键实现约定（改动前必读）：
       ① sandbox 必须同时有 allow-same-origin（我们才能读 contentDocument）
          和 allow-scripts（否则 KaTeX 不执行，公式全空且不报错）；
       ② 必须干掉 body 的 max-width / margin，并设 html{overflow:hidden}。
          少了 overflow:hidden 会出现一条 15px 的滚动条，版心变窄 15px，
          于是"a≥1"这种临界行被提前折行，与浏览器打印稿对不上——这是最阴的一类 bug；
       ③ 统一把正文改成注入的中文字体，包括 <b>/<i>。为了让"浏览器排版用的字体"
          和"我们抄轮廓用的字体"是同一套，度量才能一致；否则断行位置会整体偏移；
       ④ 若页面里已有 .katex 就直接采集（作者已经渲染过，别重复渲染）；
          否则检测裸 $…$ / \[…\] 并现场跑 auto-render；
       ⑤ 等待策略：轮询 doc.fonts.status，最多 1.5 秒，之后还要再等 fonts.ready
          才回调。写死 setTimeout 会在大字体加载慢时拿到错误度量。 */
  global.H2PF = {
    capture: capture,
    setFonts: setFonts,
    setKatexAssets: setKatexAssets,
    PT: PT, A4W: A4W, A4H: A4H, MM: MM,
    safeGlyph: safeGlyph,
    pick: pick,
    load: function (html, widthPx, fontList, cb) {
      var ifr = document.createElement('iframe');
      ifr.setAttribute('sandbox', 'allow-same-origin allow-scripts');
      ifr.style.cssText = 'position:fixed;left:-20000px;top:0;border:0;width:' + widthPx + 'px;height:1200px;';
      document.body.appendChild(ifr);
      var done = false;
      function go() {
        if (done) return; done = true;
        var doc = ifr.contentDocument, win = ifr.contentWindow;
        if (!doc || !doc.body) { cb(new Error('无法解析该 HTML')); return; }
        // 注入统一字体，保证度量可预测
        try {
          fontList.forEach(function (ff) {
            var f = new win.FontFace(ff.name, ff.buf);
            f.load().then(function (loaded) { doc.fonts.add(loaded); }).catch(function () { });
          });
        } catch (e) { }
        var st = doc.createElement('style');
        st.textContent = 'html,body{font-family:"' + (fontList[0] && fontList[0].name) + '",serif !important;}' +
          'body b,body strong,body i,body em{font-family:inherit !important;}' +
          'html{overflow:hidden !important;}' +
          'body{margin:0 !important;padding:0 !important;max-width:none !important;' +
          'width:auto !important;min-height:0 !important;}';
        doc.head.appendChild(st);
        function finish() { setTimeout(function () { cb(null, ifr); }, 60); }

        function runKatex() {
          if (!KX) return;
          try {
            // 页面自带 KaTeX 字体就用它；没有就用我们内嵌的，保证度量真实
            var st2 = doc.createElement('style');
            st2.textContent = KX.fontCss;
            doc.head.appendChild(st2);

            if (doc.querySelector('.katex')) return;      // 已渲染，不重复处理
            var txt = (doc.body && doc.body.innerText) || '';
            if (!/[$]|\\\(|\\\[/.test(txt)) return;      // 没有公式标记

            var st3 = doc.createElement('style');
            st3.textContent = KX.css;
            doc.head.appendChild(st3);

            var s1 = doc.createElement('script'); s1.textContent = KX.js; doc.body.appendChild(s1);
            var s2 = doc.createElement('script'); s2.textContent = KX.auto; doc.body.appendChild(s2);
            win.renderMathInElement(doc.body, {
              delimiters: [
                { left: '$$', right: '$$', display: true },
                { left: '\\[', right: '\\]', display: true },
                { left: '\\(', right: '\\)', display: false },
                { left: '$', right: '$', display: false }
              ],
              throwOnError: false, strict: false, trust: false
            });
            KXST.ok = doc.querySelectorAll('.katex').length;
          } catch (e) { KXST.err = String(e && e.message || e); }
        }

        var waited = 0;
        var timer = setInterval(function () {
          waited += 60;
          var ready = true;
          try { ready = doc.fonts.status === 'loaded'; } catch (e) { ready = true; }
          if (ready || waited > 1500) {
            clearInterval(timer);
            runKatex();
            try {
              doc.fonts.ready.then(function () { finish(); }).catch(finish);
            } catch (e) { finish(); }
          }
        }, 60);
      }
      ifr.onload = function () { setTimeout(go, 50); };
      ifr.srcdoc = html;
      return ifr;
    }
  };

})(typeof window !== 'undefined' ? window : globalThis);