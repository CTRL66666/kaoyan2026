/* =============================================================================
 * emit.js —— 输出层（PDF writer）
 * -----------------------------------------------------------------------------
 * 【这一层干什么】
 *   把 faithful.js 采集到的图元（items）写成 PDF 内容流，并手工拼出
 *   PDF 文件结构（对象表 / xref / trailer）。
 *
 * 【为什么自己写 PDF，而不用 pdf-lib / jsPDF】
 *   1) 我们要的输出是"纯路径"，不需要字体嵌入。现成库都以"嵌入字体 + 文本"为核心，
 *      拿它们的 drawSvgPath 画几千个字形反而更慢，还会带上用不到的功能。
 *   2) pdf-lib 实测踩不通：zh1.otf(CFF) subset 报 invalid、TTF subset 字符映射错位
 *      （画"与"得"传"）、drawSvgPath 内部下发 `1 0 0 -1 0 0 cm` 会把内容翻出页面。
 *   3) 手写内容流体积最小、行为最可控，且不依赖任何第三方库。
 *
 * 【坐标系（唯一的翻转点）】
 *   faithful.js 给的坐标是 CSS px、y 向下、原点在版心左上角。
 *   PDF 是 pt、y 向上、原点在纸张左下角。转换只发生在下面两个函数：
 *       X(px) = px * 0.75 + 左边距pt
 *       Y(py) = 页高pt - ((py - top) * 0.75 + 上边距pt)
 *   其中 top 是本页在连续文档里的起始 y（px），分页时确定。
 *   ★ 任何"上下颠倒/整体偏移"的 bug，先查这两个式子，别在别处找。
 *
 * 【ExtGState（半透明）】
 *   PDF 没有 rgba，要靠图形状态里的 /ca（填充）与 /CA（描边）。build() 会先扫一遍
 *   所有图元的 alpha，去重后生成 /GS0 /GS1 …，挂到每页的 Resources 上，
 *   绘制时用 `q /GS3 gs … Q` 包起来。
 *
 * 【体积控制（两根杠杆，顺序不要反）】
 *   ① Flate 压缩内容流：坐标数字重复度极高，通常压到 25%~35%。
 *   ② 字形复用：同字同形只画一次轮廓（Form XObject），页面里只写 `cm Do`。
 *      重复率低于 70% 时反而不划算（对象头开销 > 省下的轮廓），build() 会自动判断。
 *   实测 4 页试卷：883KB（未压）→ 273KB（只压缩）→ 103KB（压缩 + 复用），
 *   比 Chromium 自带打印（嵌字体）的 260KB 小一半以上。
 *   数字统一走 n()：两位小数、去尾 0、把 "-0" 变 "0"。
 * ============================================================================= */
(function (global) {
  'use strict';

  var A4W = 595.276, A4H = 841.89;
  var PX = 0.75;              // px → pt
  var MM = 2.834645669;       // 1mm = 2.8346pt（注意与 faithful.js 里的 96/25.4 是不同单位！）

  function n(v) {
    var s = v.toFixed(2);
    if (s.indexOf('.') > -1) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s === '-0' ? '0' : s;
  }

  /* ---------- 字形路径（字体单位 → 页面坐标） ----------
   * 输入：fontkit 的 glyph 对象（glyph.path.commands 是字体单位下的轮廓）
   * 输出：PDF 路径操作符串，坐标已经换算成页面 pt。
   *
   * 关键：字体单位是 y 向上的（和 PDF 一致），所以这里不用翻转，
   * 只需乘 scale = sizePt / unitsPerEm，再平移到基线 (bx,by)。
   * 之前的实现用 drawSvgPath，它默认假设 y 向下而插入了一次翻转，
   * 导致字形上下颠倒 —— 自己写反而省事。
   *
   * 二次贝塞尔用 'v'，三次用 'c'，闭合用 'h'。不要用 'y'（PDF 里没有）。
   */
  function glyphOps(font, g, sizePt, bx, by) {
    var k = sizePt / font.unitsPerEm;
    var out = '';
    var cmds = g.path.commands;
    for (var i = 0; i < cmds.length; i++) {
      var c = cmds[i], a = c.args;
      switch (c.command) {
        case 'moveTo': out += n(bx + a[0] * k) + ' ' + n(by + a[1] * k) + ' m '; break;
        case 'lineTo': out += n(bx + a[0] * k) + ' ' + n(by + a[1] * k) + ' l '; break;
        case 'quadraticCurveTo':
          out += n(bx + a[0] * k) + ' ' + n(by + a[1] * k) + ' ' + n(bx + a[2] * k) + ' ' + n(by + a[3] * k) + ' v '; break;
        case 'bezierCurveTo':
          out += n(bx + a[0] * k) + ' ' + n(by + a[1] * k) + ' ' +
            n(bx + a[2] * k) + ' ' + n(by + a[3] * k) + ' ' +
            n(bx + a[4] * k) + ' ' + n(by + a[5] * k) + ' c '; break;
        case 'closePath': out += 'h '; break;
      }
    }
    return out;
  }

  /* 圆角矩形 → 路径。r 小于 0.2pt 时退化成 `re`（原生矩形），又快又小。
     四角用 k = 0.5523 * r 的标准贝塞尔近似。
     注意入参 (x,y) 是左下角（PDF 坐标），y 向上，所以这里和 CSS 的
     "左上角 + 高度"写法不同：调用处一律传 Y(y + h) 把 CSS 的下边 y 换成 PDF 的上边。 */
  function roundRectOps(x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    if (r < 0.2) return n(x) + ' ' + n(y) + ' ' + n(w) + ' ' + n(h) + ' re ';
    var k = 0.5523 * r;
    return n(x + r) + ' ' + n(y) + ' m ' +
      n(x + w - r) + ' ' + n(y) + ' l ' +
      n(x + w - r + k) + ' ' + n(y) + ' ' + n(x + w) + ' ' + n(y + r - k) + ' ' + n(x + w) + ' ' + n(y + r) + ' c ' +
      n(x + w) + ' ' + n(y + h - r) + ' l ' +
      n(x + w) + ' ' + n(y + h - r + k) + ' ' + n(x + w - r + k) + ' ' + n(y + h) + ' ' + n(x + w - r) + ' ' + n(y + h) + ' c ' +
      n(x + r) + ' ' + n(y + h) + ' l ' +
      n(x + r - k) + ' ' + n(y + h) + ' ' + n(x) + ' ' + n(y + h - r + k) + ' ' + n(x) + ' ' + n(y + h - r) + ' c ' +
      n(x) + ' ' + n(y + r) + ' l ' +
      n(x) + ' ' + n(y + r - k) + ' ' + n(x + r - k) + ' ' + n(y) + ' ' + n(x + r) + ' ' + n(y) + ' c h ';
  }

  /* ---------- 图元 → 内容流 ----------
   * 输入：一页的 items（已切片）+ {top 本页起始px, ml 左边距mm, mt 上边距mm, gsMap 透明度表}
   * 输出：该页的内容流字符串（不含 stream 包裹，由 build 包）
   *
   * 优化点（别删）：
   *   · cur 记录"当前填充色"，颜色没变就不重复下发 rg，能省 30% 体积；
   *   · 半透明图元才包 q/Q + gs，不透明的不包，省大量操作符；
   *   · 旋转用 cm 矩阵整体变换，而不是逐个坐标算，代码短且不易错。
   */
  function emit(items, opt) {
    opt = opt || {};
    var top = opt.top || 0;              // 本页在文档中的起始 px
    var offX = (opt.ml || 16) * MM;      // 左页边距 pt
    var offY = (opt.mt || 18) * MM;      // 上页边距 pt

    function X(x) { return x * PX + offX; }
    function Y(y) { return A4H - ((y - top) * PX + offY); }

    var parts = [];
    var cur = null;
    var gsMap = opt.gsMap || null;

    /* 下划线 / 删除线：按字符矩形宽度画一条线，逐字画（不合并），
       这样换行、字距、公式内局部下划线都能对得上。
       竖直位置是相对基线的经验值：下划线 +0.13 字高，删除线 -0.27 字高。 */
    function drawDeco(it, pre, suf) {
      var uw = it.w * PX;
      var uy = it.u === 'u' ? Y(it.y + it.size * 0.13) : Y(it.y - it.size * 0.27);
      var ut = Math.max(0.5, it.size * PX * 0.052);
      parts.push(pre + 'q ' + n(ut) + ' w 0 j ' + n(it.c[0]) + ' ' + n(it.c[1]) + ' ' +
        n(it.c[2]) + ' RG ' + n(X(it.x)) + ' ' + n(uy) + ' m ' + n(X(it.x) + uw) + ' ' + n(uy) + ' l S Q ' + suf);
    }

    /* 绘制层级：背景必须在文字之下。
     *
     * ★ 这里是真实翻过车的地方：早期按 items 的 _top 顺序一路画下去，
     *   碰到「黄色荧光笔」<span class="hl" style="background:#fff3a3"> 就出事——
     *   色块矩形的 _top 来自行盒，字形的 _top 来自基线减 ascent，两者错开几像素，
     *   排序后色块落到了字后面，把整段文字盖住。用户看到的现象就是"高亮上的字消失了"。
     *   靠调 sort 比较符治不了：这是"谁是背景"的语义问题，不是坐标问题。
     *
     * 所以显式分两层（0 = 垫底，1 = 上层）：
     *   0 层：纯色块、渐变、阴影 —— CSS 里它们天然在内容之下
     *   1 层：文字、曲线、虚线、位图、下划线
     * 同层内保持 capture 的原顺序（用下标做次级键，sort 不稳定也不会乱），
     * 这样多个嵌套底色仍是"外层先画、内层后画"，颜色叠压关系与浏览器一致。 */
    function zOf(it) {
      if (it.t === 'gr' || it.t === 'sh') return 0;         // 渐变、阴影：最底
      // 'r' 有两种出身：底色块（无 dash 字段）和边框细线（addLine 会带 dash:0/1/2）。
      // 底色必须最底，边框要压在底色上，所以靠"有没有 dash 字段"区分，不能靠颜色。
      if (it.t === 'r') return ('dash' in it) ? 1 : 0;
      return 1;                                             // 文字、曲线、虚线、位图
    }
    var order = [], oi;
    for (oi = 0; oi < items.length; oi++) order.push(oi);
    order.sort(function (a, b) {
      var d = zOf(items[a]) - zOf(items[b]);
      return d || (a - b);
    });

    for (var qi = 0; qi < order.length; qi++) {
      var i = order[qi];
      var it = items[i];
      var key = it.c ? (it.c[0].toFixed(3) + '|' + it.c[1].toFixed(3) + '|' + it.c[2].toFixed(3)) : '0|0|0';

      // 旋转图元：绕自身中心旋转
      var rotPre = '';
      if (it.rot) {
        var ca2 = Math.cos(it.rot), sa2 = Math.sin(it.rot);
        var pcx = X(it.rx), pcy = Y(it.ry);
        rotPre = 'q ' + n(ca2) + ' ' + n(sa2) + ' ' + n(-sa2) + ' ' + n(ca2) + ' ' +
          n(pcx - ca2 * pcx + sa2 * pcy) + ' ' + n(pcy - sa2 * pcx - ca2 * pcy) + ' cm ';
      }

      // 半透明图元：整体包一层 graphics state
      var pre = '', suf = '';
      var al = it.c && it.c.length > 3 ? it.c[3] : 1;
      if (gsMap && al < 0.999 && al > 0.002) {
        var nm = gsMap[al.toFixed(2)];
        if (nm) { pre = 'q ' + nm + ' gs '; suf = ' Q '; }
      }
      var rotSuf = rotPre ? ' Q ' : '';
      pre = rotPre + pre;
      suf = suf + rotSuf;

      if (it.t === 'g') {
        var g = it.glyph;
        if (!g || !g.path) continue;
        /* 字形有三种画法：
             ① 复用（it._xk 命中）：页面里只写 `q s 0 0 s x y cm /F7 Do Q`，
                字形轮廓在 Form XObject 里存了一份，同字同形只存一次。
                ★ 这是体积的第二根杠杆：中文试卷里"的""是""求"这类字反复出现，
                  复用后内容流从"每字一段轮廓"变成"每字一行引用"。
             ② 常规 → 轮廓填充 `f`（最快、最像；未复用时的兜底）
             ③ 粗体 → 轮廓 + 描边 `B`（字体粗体子集没有这个字时的兜底）
                描边宽度取 0.03 字号且不小于 0.22pt：低了打印机会吃掉，高了笔画糊成一团。 */
        if (!cur) { parts.push('0 0 0 rg 0 0 0 RG '); cur = '0.000|0.000|0.000'; }
        if (key !== cur) { parts.push(n(it.c[0]) + ' ' + n(it.c[1]) + ' ' + n(it.c[2]) + ' rg '); cur = key; }

        if (it._xk && opt.xmap) {
          var xn = opt.xmap[it._xk];
          if (xn) {
            if (opt.used) opt.used[xn] = 1;
            var ss = it.size * PX;
            // XObject 的轮廓是"1em 单位、基线在原点"，所以用 cm 按字号缩放再平移到基线
            parts.push(pre + 'q ' + n(ss) + ' 0 0 ' + n(ss) + ' ' +
              n(X(it.x)) + ' ' + n(Y(it.y)) + ' cm ' + xn + ' Do Q ' + suf);
            if (it.u && it.w) drawDeco(it, pre, suf);
            continue;
          }
        }

        var ops = glyphOps(it.f, g, it.size * PX, X(it.x), Y(it.y));
        if (!ops) continue;
        if (it.bold) {
          parts.push(pre + 'q ' + n(Math.max(0.22, it.size * PX * 0.03)) + ' w 1 j 1 J ' +
            n(it.c[0]) + ' ' + n(it.c[1]) + ' ' + n(it.c[2]) + ' RG ' + ops + 'h B Q ' + suf);
        } else {
          parts.push(pre + ops + 'h f ' + suf);
        }
        if (it.u && it.w) drawDeco(it, pre, suf);
      } else if (it.t === 'img') {
        /* 位图：`q W 0 0 H x y cm /ImN Do Q`
         * PDF 图像坐标系原点在左下、第一行像素对应图像顶部，
         * 所以 cm 里用正的 w/h 就自动摆正，不需要再翻 y。
         * 平移量要传"图框的底边"（it.y + it.h），不是顶边。 */
        var inm = opt.imgmap && opt.imgmap[it.key];
        if (!inm) continue;
        if (opt.usedImg) opt.usedImg[inm] = 1;
        parts.push(pre + 'q ' + n(it.w * PX) + ' 0 0 ' + n(it.h * PX) + ' ' +
          n(X(it.x)) + ' ' + n(Y(it.y + it.h)) + ' cm ' + inm + ' Do Q ' + suf);
      } else if (it.t === 'r') {
        var cs = n(it.c[0]) + ' ' + n(it.c[1]) + ' ' + n(it.c[2]);
        var w = it.w * PX, h = it.h * PX;
        if (it.dash) {
          /* 虚线：用描边 + dash 数组画一条中心线。
             点线 [线宽, 2.2×线宽]，虚线 [3.2×线宽, 2.6×线宽]。
             为什么用"线"不用"一排小矩形"：小矩形在低分辨率打印下会断续，
             而 dash 由阅读器按设备分辨率重算，任何缩放都锐利。
             方向判定：宽 >= 高 视为横线，否则竖线（答题区的虚线框就是这么来的）。 */
          var horiz = it.w >= it.h;
          var lw = (horiz ? h : w);
          var dash = it.dash === 2 ? [lw, lw * 2.2] : [lw * 3.2, lw * 2.6];
          var x1, y1, x2, y2;
          if (horiz) {
            y1 = Y(it.y + it.h / 2); x1 = X(it.x); x2 = X(it.x + it.w); y2 = y1;
          } else {
            x1 = X(it.x + it.w / 2); x2 = x1; y1 = Y(it.y); y2 = Y(it.y + it.h);
          }
          parts.push(pre + 'q ' + n(lw) + ' w 0 J ' + cs + ' RG [' + n(dash[0]) + ' ' + n(dash[1]) + '] 0 d ' +
            n(x1) + ' ' + n(y1) + ' m ' + n(x2) + ' ' + n(y2) + ' l S Q ' + suf);
        } else {
          if (pre) {
            parts.push(pre + cs + ' rg ' + roundRectOps(X(it.x), Y(it.y + it.h), w, h, (it.rad || 0) * PX) + 'f ' + suf);
          } else {
            if (key !== cur) { parts.push(cs + ' rg '); cur = key; }
            parts.push(roundRectOps(X(it.x), Y(it.y + it.h), w, h, (it.rad || 0) * PX) + 'f ');
          }
        }
      } else if (it.t === 'sh') {
        /* 阴影近似：由外向内叠环形圆角矩形，越靠内层数越多 → 视觉模糊
         *
         * 原理：画 8 层"外框 - 内框"的环（f* 奇偶填充挖空中间），
         * 每层 alpha = 基色 × 0.26，往外扩的距离按 blur 线性递减。
         * ★ 第一版是把 8 个实心圆角矩形直接叠上去，结果叠成一块灰板 ——
         *   必须用"环形"（f* 挖洞）才对，这是本文件里最容易改错的一段。
         * 局限：只支持单层外阴影；inset 与多层阴影不支持。 */
        var LY = 8;
        var base = it.c[3] === undefined ? 1 : it.c[3];
        var buf = '';
        var half = it.blur * 0.62;
        for (var li = 0; li < LY; li++) {
          var padO = half * (1 - li / LY);
          var padI = half * (1 - (li + 1) / LY);
          var al2 = Math.min(0.98, base * 0.26);
          var gs3 = '';
          if (gsMap) {
            var nm3 = gsMap[al2.toFixed(2)];
            if (nm3) gs3 = nm3 + ' gs ';
          }
          var ox0 = it.x + it.ox, oy0 = it.y + it.oy;
          buf += 'q ' + gs3 + n(it.c[0]) + ' ' + n(it.c[1]) + ' ' + n(it.c[2]) + ' rg ' +
            roundRectOps(X(ox0 - padO), Y(oy0 + it.h + padO),
              (it.w + padO * 2) * PX, (it.h + padO * 2) * PX, (it.rad + padO) * PX) +
            roundRectOps(X(ox0 - padI), Y(oy0 + it.h + padI),
              (it.w + padI * 2) * PX, (it.h + padI * 2) * PX, (it.rad + padI) * PX) +
            'f* Q ';
        }
        parts.push(buf);
      } else if (it.t === 'gr') {
        /* 线性渐变：切成 56 条窄矩形，按位置插值取色
         *
         * 为什么切条而不是用 PDF 的 /Shading：PDF 的 Shading 需要 Patten 对象，
         * 体积大、且跨阅读器对渐变坐标的解释有差异；切条是纯矩形填充，
         * 任何阅读器、任何打印机表现都一致。
         * 56 条是体积与平滑度的折中：再多体积涨，再少能看出色带。
         * 圆角靠 clip（W n）裁出来；角度只区分"横向/纵向 + 是否反向"，
         * 不支持 45° 这类斜向渐变（会按最近的水平/垂直方向处理）。
         * 段宽 +0.6pt 是为了消除相邻切片之间的白缝。 */
        var st = it.stops;
        function pick1(u) {
          u = u < 0 ? 0 : (u > 1 ? 1 : u);
          for (var z = 0; z < st.length - 1; z++) {
            var a3 = st[z], b3 = st[z + 1];
            if (u <= b3.p || z === st.length - 2) {
              var span = b3.p - a3.p;
              var f3 = span > 1e-6 ? (u - a3.p) / span : 0;
              f3 = f3 < 0 ? 0 : (f3 > 1 ? 1 : f3);
              return [a3.c[0] + (b3.c[0] - a3.c[0]) * f3,
                      a3.c[1] + (b3.c[1] - a3.c[1]) * f3,
                      a3.c[2] + (b3.c[2] - a3.c[2]) * f3,
                      (a3.c[3] === undefined ? 1 : a3.c[3]) * (1 - f3) + (b3.c[3] === undefined ? 1 : b3.c[3]) * f3];
            }
          }
          return [0, 0, 0, 1];
        }
        var angN = ((it.ang % 360) + 360) % 360;
        var horiz = Math.abs(angN - 90) < 45 || Math.abs(angN - 270) < 45;
        var rev = angN > 180 && angN < 360;
        var N = 56;
        var clipG = it.rad
          ? 'q ' + roundRectOps(X(it.x), Y(it.y + it.h), it.w * PX, it.h * PX, it.rad * PX) + 'W n '
          : 'q ';
        var segs = clipG;
        for (var gi = 0; gi < N; gi++) {
          var t0 = gi / N, t1 = (gi + 1) / N;
          var col = pick1(rev ? 1 - (t0 + t1) / 2 : (t0 + t1) / 2);
          if (col[3] < 0.01) continue;
          var rx, ry, rw, rh;
          if (horiz) {
            rx = X(it.x + it.w * t0); rw = it.w * PX / N + 0.6;
            ry = Y(it.y + it.h); rh = it.h * PX;
          } else {
            rx = X(it.x); rw = it.w * PX;
            ry = Y(it.y + it.h * (1 - t1)); rh = it.h * PX / N + 0.6;
          }
          var aCol = col[3];
          var gpre2 = '';
          if (aCol < 0.999 && gsMap) {
            var gnm = gsMap[aCol.toFixed(2)];
            if (gnm) gpre2 = gnm + ' gs ';
          }
          segs += 'q ' + gpre2 + n(col[0]) + ' ' + n(col[1]) + ' ' + n(col[2]) + ' rg ' +
            n(rx) + ' ' + n(ry) + ' ' + n(rw) + ' ' + n(rh) + ' re f Q ';
        }
        parts.push(segs + 'Q ');
      } else if (it.t === 'sp') {
        /* 任意路径：SVG 图形、列表圆点、根号等
         * 填充用 `f`（非零环绕）；描边用 `S`，线宽下限 0.4pt（再细会在部分打印机上消失）。
         * clip 是本图元要裁到的矩形，用 `re W n` 建剪裁区 —— 根号的尾巴就靠它不越界。 */
        var clipStr = '';
        if (it.clip) {
          clipStr = 'q ' + n(X(it.clip.l)) + ' ' + n(Y(it.clip.b)) + ' ' +
            n((it.clip.r - it.clip.l) * PX) + ' ' + n((it.clip.b - it.clip.t) * PX) + ' re W n ';
        }
        var ps = '';
        for (var j = 0; j < it.path.length; j++) {
          var sg = it.path[j];
          if (sg.c === 'Z') { ps += 'h '; continue; }
          if (sg.c === 'M') ps += n(X(sg.p[0])) + ' ' + n(Y(sg.p[1])) + ' m ';
          else if (sg.c === 'L') ps += n(X(sg.p[0])) + ' ' + n(Y(sg.p[1])) + ' l ';
          else if (sg.c === 'C') {
            ps += n(X(sg.p[0])) + ' ' + n(Y(sg.p[1])) + ' ' +
              n(X(sg.p[2])) + ' ' + n(Y(sg.p[3])) + ' ' +
              n(X(sg.p[4])) + ' ' + n(Y(sg.p[5])) + ' c ';
          } else if (sg.c === 'Q') {
            ps += n(X(sg.p[0])) + ' ' + n(Y(sg.p[1])) + ' ' +
              n(X(sg.p[2])) + ' ' + n(Y(sg.p[3])) + ' v ';
          }
        }
        if (!ps) continue;
        var colStr = n(it.c[0]) + ' ' + n(it.c[1]) + ' ' + n(it.c[2]);
        if (it.stroke) {
          parts.push(pre + clipStr + 'q ' + n(it.stroke * PX) + ' w 1 j 1 J ' + colStr + ' RG ' + ps + 'S Q' + suf);
        } else {
          parts.push(pre + clipStr + colStr + ' rg ' + ps + 'f ' + (clipStr ? 'Q ' : '') + suf);
        }
      }
    }
    return parts.join('\n');
  }

  /* ---------- 分页 ----------
   * 输入：全部 items（连续文档，y 不分页）+ 边距 + 禁区 blocks
   * 输出：[{top, items}]，top 是该页在连续文档里的起始 y（px），emit 用它做 Y() 平移。
   *
   * 三条铁律（都是踩过坑写上去的）：
   *   ① 只在"行之间"断页，绝不在行中间断。行判定：相邻图元 _top 差 < 8px 视为同一行。
   *      否则一道题会被从中间切开，还会把整行割断。
   *   ② 断点不能落在 break-inside:avoid 的块内，命中就往前挪到块首。
   *   ③ 每页 top 必须取"该页第一个图元的 _top"（而不是上一页 top + 页高），
   *      否则页间会累积误差，越到后面越偏。
   */
  function paginate(items, opt) {
    opt = opt || {};
    var mtPt = (opt.mt === undefined ? 18 : opt.mt) * MM;
    var mbPt = (opt.mb === undefined ? 18 : opt.mb) * MM;
    var pageH = (A4H - mtPt - mbPt) / PX;               // px

    var n = items.length;
    var pages = [];
    if (!n) return [{ top: 0, items: [] }];

    // 禁区：break-inside:avoid 的块（高过一页的忽略）
    var blocks = (opt.blocks || []).filter(function (b) { return b.b - b.t > 20 && b.b - b.t < pageH * 0.94; });
    blocks.sort(function (a, b) { return a.t - b.t; });

    function lineEnd(j) {                                // 同一行的结束下标（_top 间距 < 8px）
      var k = j + 1;
      while (k < n && items[k]._top - items[k - 1]._top < 8) k++;
      return k;
    }
    function lineBot(j, k) {
      var b = -1e9;
      for (var q = j; q < k; q++) { var bb = items[q]._bot; if (bb > b) b = bb; }
      return b;
    }

    var i = 0, guard = 0;
    while (i < n && guard++ < 500) {
      var top0 = pages.length ? items[i]._top : 0;
      var limit = top0 + pageH;

      var j = i;
      while (j < n) {
        var k = lineEnd(j);
        if (lineBot(j, k) > limit && j > i) break;
        j = k;
      }
      if (j <= i) j = lineEnd(i);                        // 单行超高，强制收一行

      // 断点不得落在 avoid 块内部
      if (j < n) {
        var g2 = 0, moved = true;
        while (moved && g2++ < 12) {
          moved = false;
          for (var bi = 0; bi < blocks.length; bi++) {
            var bl = blocks[bi];
            if (bl.t < items[j]._top - 1 && bl.b > items[j]._top + 1) {
              var m = j;
              while (m > i + 1 && items[m - 1]._top >= bl.t - 1) m--;
              if (m < j && m > i) { j = m; moved = true; }
              break;
            }
          }
        }
      }
      if (j <= i) j = lineEnd(i);

      pages.push({ top: top0, items: items.slice(i, j) });
      i = j;
    }
    return pages;
  }

  /* ---------- 字节写入器 ----------
   * PDF 里既有 ASCII（对象头、xref），也有二进制（Flate 压缩后的内容流），
   * 所以不能再拼字符串。这里按"块"收集，最后一次拼成 Uint8Array。
   * len 记的是字节数 —— xref 偏移必须用它；压缩前后字符数与字节数不再相等。
   */
  function Writer() { this.parts = []; this.len = 0; }
  Writer.prototype.ascii = function (s) { this.parts.push(s); this.len += s.length; };
  Writer.prototype.bin = function (u8) { this.parts.push(u8); this.len += u8.length; };
  Writer.prototype.out = function () {
    var u = new Uint8Array(this.len), o = 0, i, j, p;
    for (i = 0; i < this.parts.length; i++) {
      p = this.parts[i];
      if (typeof p === 'string') {
        for (j = 0; j < p.length; j++) u[o++] = p.charCodeAt(j) & 0xff;
      } else {
        u.set(p, o); o += p.length;
      }
    }
    return u;
  };

  /* 字符串 → 字节：内容流是纯 ASCII（坐标与操作符），逐字节截断即可。 */
  function strBytes(s) {
    var n2 = s.length, arr = new Uint8Array(n2), i;
    for (i = 0; i < n2; i++) arr[i] = s.charCodeAt(i) & 0xff;
    return arr;
  }

  /* Flate 压缩内容流 —— 这是体积的第一根大杠杆。
   * 原理：我们的内容流是"每字一段轮廓"，同一字符的路径会重复出现很多次，
   *       坐标数字重复度极高，deflate 通常能压到 25%~35%。
   * 用浏览器原生 CompressionStream('deflate')：它输出 zlib 容器，
   *       正好是 PDF /FlateDecode 需要的东西（不要用 'deflate-raw'）。
   * 环境不支持时返回 null，退化为不压缩：文件大但完全有效，绝不能因此失败。
   */
  var ZMODE = 'none';          // 'native' | 'pako' | 'none'，界面会显示出来便于排查

  function deflate(u8) {
    // ① 原生 CompressionStream：最快，Chrome 103+ / Safari 16.4+ 才有
    if (typeof CompressionStream !== 'undefined') {
      try {
        var cs = new CompressionStream('deflate');
        var wr = cs.writable.getWriter();
        wr.write(u8);
        wr.close();
        return new Response(cs.readable).arrayBuffer()
          .then(function (b) { ZMODE = 'native'; return new Uint8Array(b); })
          .catch(function () { return viaPako(u8); });
      } catch (e) { return viaPako(u8); }
    }
    return viaPako(u8);
  }

  /* ② pako 兜底：老浏览器（旧 Android WebView、iOS 16.4 前的 Safari）没有 CompressionStream，
     不兜底就只能输出未压缩文件 —— 体积会回到 800KB 级，看起来像"压缩没生效"。
     pako.deflate 默认输出 zlib 容器（含头与 adler32），正是 /FlateDecode 要的格式。 */
  function viaPako(u8) {
    try {
      if (typeof pako !== 'undefined' && pako.deflate) {
        var out = pako.deflate(u8, { level: 9 });
        ZMODE = 'pako';
        return Promise.resolve(out);
      }
    } catch (e) { }
    ZMODE = 'none';
    return Promise.resolve(null);
  }

  /* ---------- PDF 组装（异步：内容流要过压缩器） ----------
   * 对象编号约定（改结构时务必同步）：
   *   1        Catalog
   *   2        Pages
   *   3,5,7…   Page 对象
   *   4,6,8…   Content stream（紧跟其 Page）
   *   之后     ExtGState（/GS0 /GS1 …）
   *   最后     Form XObject（/F0 /F1 …，字形轮廓，仅供 Do 引用）
   * 没有 Info / 没有字体 / 没有位图 —— "零字体、零位图"就体现在这里。
   * 返回 Uint8Array（不再是字符串），调用方直接 new Blob([bytes])。
   */
  function build(pages, opt) {
    opt = opt || {};
    var nPages = pages.length;
    var pageIdx = [], idx = 3, i;
    for (i = 0; i < nPages; i++) { pageIdx.push(idx); idx += 2; }

    /* 收集半透明：同一个 alpha 值只建一个 ExtGState，页面上用名字引用。
       阴影每层的 alpha（base×0.26）也要预先登记，否则 emit 时找不到名字会退回不透明。 */
    var alphaSet = {};
    for (var ai2 = 0; ai2 < nPages; ai2++) {
      var its = pages[ai2].items;
      for (var aj = 0; aj < its.length; aj++) {
        var itj = its[aj];
        var a2 = itj.c && itj.c.length > 3 ? itj.c[3] : 1;
        if (a2 < 0.999 && a2 > 0.002) alphaSet[a2.toFixed(2)] = 1;
        if (itj.t === 'sh') {
          var s2 = Math.min(0.98, a2 * 0.26).toFixed(2);
          if (parseFloat(s2) > 0.005) alphaSet[s2] = 1;
        }
        if (itj.t === 'gr' && itj.stops) {
          for (var gq = 0; gq < itj.stops.length; gq++) {
            var ga = itj.stops[gq].c[3];
            if (ga !== undefined && ga < 0.999 && ga > 0.002) alphaSet[ga.toFixed(2)] = 1;
          }
        }
      }
    }
    var aKeys = Object.keys(alphaSet).sort();
    var gsMap = {}, gsNames = '', gsBase = 3 + 2 * nPages;
    for (var ak = 0; ak < aKeys.length; ak++) {
      gsMap[aKeys[ak]] = '/GS' + ak;
      gsNames += '/GS' + ak + ' ' + (gsBase + ak) + ' 0 R ';
    }
    var resStr = '/Resources << /ProcSet [/PDF]' +
      (gsNames ? ' /ExtGState << ' + gsNames + '>>' : '') + ' >>';

    /* ---- 字形去重：每个"字体 + 字形编号"只画一次轮廓，页面里用 Do 引用 ----
     * 为什么能省这么多：内容流原本是"每出现一个字就写一遍轮廓"，
     * 一个中文字约 100~200 段贝塞尔、800 字节左右；同一页"的"出现十几次就写十几遍。
     * 去重后轮廓只存一份（约 500 个不同字形 × 800B），页面里每字仅一行 `cm Do`。
     * 粗体（描边）不参与复用：描边宽度依赖字号，缩小复用会让笔画比例失真。
     */
    var xmap = {}, xobjs = [], xCount = 0;
    var LIMIT = 8000;                       // 保护上限，极端文档不至于把手机拖死
    if (opt.reuse !== false) {
      var fmap = new Map(), flist = [];
      function fontIx(f) {
        if (!fmap.has(f)) { fmap.set(f, flist.length); flist.push(f); }
        return fmap.get(f);
      }
      /* 先数一遍重复率，再决定用不用复用。
         复用不是稳赚：每个 XObject 都有独立的 "N 0 obj … stream … endobj" 开销（约 90 字节），
         当字形几乎各不相同（数学公式、英文为主的短文档）时，这份开销会超过省下的轮廓，
         实测 1 页 demo 反而从 35KB 涨到 61KB。所以只在重复率够高时才开。 */
      var gTotal = 0, gUniq = {};
      for (var pj = 0; pj < nPages; pj++) {
        var itsC = pages[pj].items;
        for (var cj = 0; cj < itsC.length; cj++) {
          var ic = itsC[cj];
          if (ic.t !== 'g' || ic.bold || !ic.glyph || !ic.glyph.path) continue;
          gTotal++;
          gUniq[fontIx(ic.f) + ':' + ic.glyph.id] = 1;
        }
      }
      var nUniq = Object.keys(gUniq).length;
      var useReuse = gTotal > 0 && (nUniq / gTotal) < 0.7;
      if (useReuse) {
        for (var pi = 0; pi < nPages; pi++) {
          var itsX = pages[pi].items;
          for (var xj = 0; xj < itsX.length; xj++) {
            var ix = itsX[xj];
            if (ix.t !== 'g' || ix.bold || !ix.glyph || !ix.glyph.path) continue;
            var kx = fontIx(ix.f) + ':' + ix.glyph.id;
            ix._xk = kx;
            if (!xmap[kx] && xCount < LIMIT) {
              xmap[kx] = '/F' + xCount;
              xobjs.push({ key: kx, font: ix.f, glyph: ix.glyph });
              xCount++;
            }
          }
        }
      }
    }

    /* ---- 位图收集 ----
     * 同一个 src（组卷工具经常把同一张"坐标网格图"复用到多道题）只存一份对象，
     * 页面里各自摆各自的位置和缩放。
     * 图像必须在压缩阶段一起过 deflate：原始灰度字节动辄几百 KB，
     * 不压的话前面辛苦省下来的体积一次全还回去。 */
    var imgList = [], imgMap = {}, imgCount = 0;
    for (var pi2 = 0; pi2 < nPages; pi2++) {
      var itsI = pages[pi2].items;
      for (var ij = 0; ij < itsI.length; ij++) {
        var iti = itsI[ij];
        if (iti.t !== 'img') continue;
        var ik = iti.key || ('k' + imgCount);
        if (!imgMap[ik]) { imgMap[ik] = '/Im' + imgCount; imgList.push(iti); imgCount++; }
      }
    }

    /* 先同步生成每页内容流（纯计算），再统一压缩 */
    var contents = [], pageUsed = [], pageUsedImg = [];
    for (var p = 0; p < nPages; p++) {
      var used = {}, usedI = {};
      contents.push(emit(pages[p].items, {
        top: pages[p].top, ml: opt.ml, mt: opt.mt, gsMap: gsMap,
        xmap: xmap, used: used, imgmap: imgMap, usedImg: usedI
      }));
      pageUsed.push(used);
      pageUsedImg.push(usedI);
    }

    // XObject 的轮廓同样走压缩：500 个字形 × 800 字节，压完能再省一半
    var xopsArr = [];
    for (var xo0 = 0; xo0 < xobjs.length; xo0++) {
      xopsArr.push(glyphOps(xobjs[xo0].font, xobjs[xo0].glyph, 1, 0, 0) + 'f');
    }
    var toZip = contents.concat(xopsArr);
    for (var zi = 0; zi < imgList.length; zi++) toZip.push(imgList[zi].pix);

    return Promise.all(toZip.map(function (c) {
      return deflate(typeof c === 'string' ? strBytes(c) : c);
    }))
      .then(function (zips) {
        var w = new Writer();
        var offsets = {};      // 对象号 → 字节偏移（xref 用）

        function obj(num, head, bytes) {
          offsets[num] = w.len;
          w.ascii(num + ' 0 obj\n' + head);
          if (bytes) { w.ascii('stream\n'); w.bin(bytes); w.ascii('\nendstream'); }
          w.ascii('\nendobj\n');
        }

        w.ascii('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n');

        obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
        var kids = pageIdx.map(function (v) { return v + ' 0 R'; }).join(' ');
        obj(2, '<< /Type /Pages /Count ' + nPages + ' /Kids [' + kids + '] >>');

        var xBase = gsBase + aKeys.length;
        var iBase = xBase + xCount;
        for (var q = 0; q < nPages; q++) {
          var cIdx = pageIdx[q] + 1;
          // 每页只挂自己用到的那些字形 / 位图，字典体积才不会随总数膨胀
          var xd = '';
          for (var uk in pageUsed[q]) xd += uk + ' ' + (xBase + parseInt(uk.slice(2), 10)) + ' 0 R ';
          for (var uim in pageUsedImg[q]) xd += uim + ' ' + (iBase + parseInt(uim.slice(3), 10)) + ' 0 R ';
          var resP = '/Resources << /ProcSet [/PDF]' +
            (gsNames ? ' /ExtGState << ' + gsNames + '>>' : '') +
            (xd ? ' /XObject << ' + xd + '>>' : '') + ' >>';
          obj(pageIdx[q], '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' +
            n(A4W) + ' ' + n(A4H) + '] /Contents ' + cIdx + ' 0 R ' + resP + ' >>');
          var body = contents[q], zip = zips[q];
          if (zip) obj(cIdx, '<< /Length ' + zip.length + ' /Filter /FlateDecode >>', zip);
          else obj(cIdx, '<< /Length ' + body.length + ' >>', strBytes(body));
        }

        for (var ag = 0; ag < aKeys.length; ag++) {
          obj(gsBase + ag, '<< /Type /ExtGState /ca ' + aKeys[ag] + ' /CA ' + aKeys[ag] + ' >>');
        }

        /* XObject：1em 单位、基线在 (0,0) 的字形轮廓。
           页面里用 `q s 0 0 s x y cm /Fn Do Q` 缩放平移，所以一份轮廓能服务所有字号。
           内部不写颜色/alpha —— 由外部图形状态继承，这样同一字形可以是黑、是红、是半透明。 */
        for (var xi = 0; xi < xobjs.length; xi++) {
          var xo = xobjs[xi], xg = xo.glyph;
          var up = xo.font.unitsPerEm;
          /* BBox 必须覆盖整个字形，否则 Do 时会被裁掉；fontkit 的 glyph.bbox
             在部分 CFF 字形上给出 NaN，所以这里改为从路径点自己算，稳得多。 */
          var bx0 = 1e9, by0 = 1e9, bx1 = -1e9, by1 = -1e9;
          var cmds = xg.path && xg.path.commands || [];
          for (var ci = 0; ci < cmds.length; ci++) {
            var ar = cmds[ci].args || [];
            for (var cj = 0; cj + 1 < ar.length; cj += 2) {
              var pxv = ar[cj], pyv = ar[cj + 1];
              if (!isFinite(pxv) || !isFinite(pyv)) continue;
              if (pxv < bx0) bx0 = pxv; if (pxv > bx1) bx1 = pxv;
              if (pyv < by0) by0 = pyv; if (pyv > by1) by1 = pyv;
            }
          }
          if (bx0 > bx1) { bx0 = 0; by0 = 0; bx1 = up; by1 = up; }
          var box = [n((bx0 - 2) / up), n((by0 - 2) / up), n((bx1 + 2) / up), n((by1 + 2) / up)].join(' ');
          var zx = zips[nPages + xi];
          if (zx) {
            obj(xBase + xi, '<< /Type /XObject /Subtype /Form /BBox [' + box +
              '] /Resources << >> /Length ' + zx.length + ' /Filter /FlateDecode >>', zx);
          } else {
            var xops = xopsArr[xi];
            obj(xBase + xi, '<< /Type /XObject /Subtype /Form /BBox [' + box +
              '] /Resources << >> /Length ' + xops.length + ' >>', strBytes(xops));
          }
        }

        /* 位图：一图一对象，无 /SMask（webp 的透明通道在采集时已铺白底）。
           /Interpolate true 让阅读器在缩放时做插值，打印出来边缘更顺，
           不会出现"最近邻"那种硬像素块。 */
        for (var xi2 = 0; xi2 < imgList.length; xi2++) {
          var im2 = imgList[xi2];
          var zpi = zips[nPages + xCount + xi2];
          var csn = im2.gray ? '/DeviceGray' : '/DeviceRGB';
          var head2 = '<< /Type /XObject /Subtype /Image /Width ' + im2.iw + ' /Height ' + im2.ih +
            ' /ColorSpace ' + csn + ' /BitsPerComponent 8 /Interpolate true /Length ';
          if (zpi) {
            obj(iBase + xi2, head2 + zpi.length + ' /Filter /FlateDecode >>', zpi);
          } else {
            obj(iBase + xi2, head2 + im2.pix.length + ' >>', im2.pix);
          }
        }

        var cnt = 3 + 2 * nPages + aKeys.length + xCount + imgCount;
        var xrefPos = w.len;
        var xref = 'xref\n0 ' + cnt + '\n0000000000 65535 f \n';
        for (var r = 1; r < cnt; r++) xref += ('0000000000' + (offsets[r] || 0)).slice(-10) + ' 00000 n \n';
        w.ascii(xref + 'trailer\n<< /Size ' + cnt + ' /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n');

        return w.out();
      });
  }

  global.H2PO = { emit: emit, paginate: paginate, build: build, strBytes: strBytes,
    zipMode: function () { return ZMODE; }, A4W: A4W, A4H: A4H, MM: MM, PX: PX };

})(typeof window !== 'undefined' ? window : globalThis);