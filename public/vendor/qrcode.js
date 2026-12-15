/* =========================================================
 * 轻量二维码生成器（纯 JavaScript，无任何第三方依赖）
 * 用途：前台「手机访问」按钮，把局域网地址生成二维码，供手机扫码打开。
 * 实现：QR Code Model 2，字节模式（UTF-8），纠错等级 L/M/Q/H，
 *      版本 1 ~ 10 自动选择，含掩码自动择优。
 * 对外接口：VPQR.encode(text[, ecLevel])  → { size, modules }
 *          VPQR.render(host, text, opts) → 在 host 里画出二维码（SVG）
 * ========================================================= */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.VPQR = factory();
})(typeof window !== 'undefined' ? window : this, function () {
  'use strict';

  /* ---------------- GF(256) 运算表（生成多项式 0x11d） ---------------- */
  var EXP = new Uint8Array(512);
  var LOG = new Uint8Array(256);
  (function () {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (var j = 255; j < 512; j++) EXP[j] = EXP[j - 255];
  })();

  function gmul(a, b) {
    if (!a || !b) return 0;
    return EXP[LOG[a] + LOG[b]];
  }

  /* 生成 n 阶生成多项式，系数按降幂排列，首项为 1 */
  function genPoly(n) {
    var poly = [1];
    for (var i = 0; i < n; i++) {
      var next = [];
      for (var k = 0; k <= poly.length; k++) next.push(0);
      for (var j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gmul(poly[j], EXP[i]);
      }
      poly = next;
    }
    return poly;
  }

  /* 里德-所罗门纠错码：对 data 计算 ecLen 个纠错码字 */
  function rsEncode(data, ecLen) {
    var gen = genPoly(ecLen);
    var res = new Array(data.length + ecLen);
    var i, j;
    for (i = 0; i < data.length; i++) res[i] = data[i];
    for (i = data.length; i < res.length; i++) res[i] = 0;
    for (i = 0; i < data.length; i++) {
      var factor = res[i];
      if (factor) {
        for (j = 0; j < gen.length; j++) res[i + j] ^= gmul(gen[j], factor);
      }
    }
    return res.slice(data.length);
  }

  /* ---------------- 规格参数表 ---------------- */
  /* 每个版本 [L, M, Q, H]，每项为若干组 [块数, 该组总码字, 该组数据码字] */
  var RS_TABLE = {
    1: [[[1, 26, 19]], [[1, 26, 16]], [[1, 26, 13]], [[1, 26, 9]]],
    2: [[[1, 44, 34]], [[1, 44, 28]], [[1, 44, 22]], [[1, 44, 16]]],
    3: [[[1, 70, 55]], [[1, 70, 44]], [[2, 35, 17]], [[2, 35, 13]]],
    4: [[[1, 100, 80]], [[2, 50, 32]], [[2, 50, 24]], [[4, 25, 9]]],
    5: [[[1, 134, 108]], [[2, 67, 43]], [[2, 33, 15], [2, 34, 16]], [[2, 33, 11], [2, 34, 12]]],
    6: [[[2, 86, 68]], [[4, 43, 27]], [[4, 43, 19]], [[4, 43, 15]]],
    7: [[[2, 98, 78]], [[4, 49, 31]], [[2, 32, 14], [4, 33, 15]], [[4, 39, 13], [1, 40, 14]]],
    8: [[[2, 121, 97]], [[2, 60, 38], [2, 61, 39]], [[4, 40, 18], [2, 41, 19]], [[4, 40, 14], [2, 41, 15]]],
    9: [[[2, 146, 116]], [[3, 58, 36], [2, 59, 37]], [[4, 36, 16], [4, 37, 17]], [[4, 36, 12], [4, 37, 13]]],
    10: [[[2, 86, 68], [2, 87, 69]], [[4, 69, 43], [1, 70, 44]], [[6, 43, 19], [2, 44, 20]], [[6, 43, 15], [2, 44, 16]]]
  };

  var EC_INDEX = { L: 0, M: 1, Q: 2, H: 3 };
  var EC_BITS = { L: 1, M: 0, Q: 3, H: 2 };

  /* 校正图形中心坐标 */
  var ALIGN = {
    1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
    6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50]
  };

  /* 各版本末尾补位比特数 */
  function remainderBits(v) {
    if (v === 1) return 0;
    if (v <= 6) return 7;
    return 0;
  }

  function utf8Bytes(str) {
    str = String(str == null ? '' : str);
    if (typeof TextEncoder !== 'undefined') {
      var arr = new TextEncoder().encode(str);
      var out = [];
      for (var i = 0; i < arr.length; i++) out.push(arr[i]);
      return out;
    }
    var esc = unescape(encodeURIComponent(str));
    var res = [];
    for (var k = 0; k < esc.length; k++) res.push(esc.charCodeAt(k) & 0xff);
    return res;
  }

  function blockInfo(version, ec) {
    var groups = RS_TABLE[version][EC_INDEX[ec] || 1];
    var blocks = [];
    var totalData = 0;
    for (var i = 0; i < groups.length; i++) {
      var g = groups[i];
      for (var n = 0; n < g[0]; n++) {
        blocks.push({ total: g[1], dataLen: g[2] });
        totalData += g[2];
      }
    }
    return { blocks: blocks, totalData: totalData };
  }

  function countBits(version) {
    return version <= 9 ? 8 : 16;
  }

  function pickVersion(len, ec) {
    for (var v = 1; v <= 10; v++) {
      var info = blockInfo(v, ec);
      var need = 4 + countBits(v) + len * 8;
      if (need <= info.totalData * 8) return v;
    }
    return -1;
  }

  /* ---------------- 数据编码：字节模式 ---------------- */
  function makeDataCodewords(bytes, version, ec) {
    var info = blockInfo(version, ec);
    var bits = [];
    function push(val, len) {
      for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    }
    push(4, 4);                          // 字节模式
    push(bytes.length, countBits(version)); // 字符数
    for (var i = 0; i < bytes.length; i++) push(bytes[i], 8);

    var capBits = info.totalData * 8;
    // 结束符：最多补 4 个 0
    for (var t = 0; t < 4 && bits.length < capBits; t++) bits.push(0);
    // 补齐到字节边界
    while (bits.length % 8 !== 0) bits.push(0);
    // 补位字节 0xEC / 0x11 交替
    var pad = [0xEC, 0x11];
    var pi = 0;
    while (bits.length < capBits) {
      push(pad[pi % 2], 8);
      pi++;
    }

    var cw = [];
    for (var b = 0; b < bits.length; b += 8) {
      var val = 0;
      for (var k = 0; k < 8; k++) val = (val << 1) | bits[b + k];
      cw.push(val);
    }

    // 按块切分并各自计算纠错
    var out = [];
    var pos = 0;
    for (var bi = 0; bi < info.blocks.length; bi++) {
      var blk = info.blocks[bi];
      var d = cw.slice(pos, pos + blk.dataLen);
      pos += blk.dataLen;
      out.push({ data: d, ec: rsEncode(d, blk.total - blk.dataLen) });
    }
    return out;
  }

  /* 交错排列：先按列取各块数据码字，再按列取各块纠错码字 */
  function interleave(blocks) {
    var out = [];
    var i, b;
    var maxData = 0;
    var maxEc = 0;
    for (i = 0; i < blocks.length; i++) {
      if (blocks[i].data.length > maxData) maxData = blocks[i].data.length;
      if (blocks[i].ec.length > maxEc) maxEc = blocks[i].ec.length;
    }
    for (i = 0; i < maxData; i++) {
      for (b = 0; b < blocks.length; b++) {
        if (i < blocks[b].data.length) out.push(blocks[b].data[i]);
      }
    }
    for (i = 0; i < maxEc; i++) {
      for (b = 0; b < blocks.length; b++) {
        if (i < blocks[b].ec.length) out.push(blocks[b].ec[i]);
      }
    }
    return out;
  }

  /* ---------------- 矩阵绘制 ---------------- */
  function newMatrix(size) {
    var m = [];
    for (var r = 0; r < size; r++) {
      var row = [];
      for (var c = 0; c < size; c++) row.push(null);
      m.push(row);
    }
    return m;
  }

  function bch15_5(data) {
    var d = data << 10;
    for (var i = 14; i >= 10; i--) if ((d >>> i) & 1) d ^= (0x537 << (i - 10));
    return (data << 10) | (d & 0x3ff);
  }

  function bch18_6(ver) {
    var d = ver << 12;
    for (var i = 17; i >= 12; i--) if ((d >>> i) & 1) d ^= (0x1f25 << (i - 12));
    return (ver << 12) | (d & 0xfff);
  }

  function maskAt(p, i, j) {
    switch (p) {
      case 0: return (i + j) % 2 === 0;
      case 1: return i % 2 === 0;
      case 2: return j % 3 === 0;
      case 3: return (i + j) % 3 === 0;
      case 4: return (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0;
      case 5: return ((i * j) % 2) + ((i * j) % 3) === 0;
      case 6: return (((i * j) % 2) + ((i * j) % 3)) % 2 === 0;
      case 7: return (((i + j) % 2) + ((i * j) % 3)) % 2 === 0;
      default: return false;
    }
  }

  /* 计算掩码惩罚分（分数越低越好） */
  function penalty(m) {
    var size = m.length;
    var score = 0;
    var r, c, i;

    // 规则 1：同行 / 同列连续同色 5 个以上
    for (r = 0; r < size; r++) {
      var runC = 1;
      for (c = 1; c < size; c++) {
        if (m[r][c] === m[r][c - 1]) runC++;
        else { if (runC >= 5) score += 3 + (runC - 5); runC = 1; }
      }
      if (runC >= 5) score += 3 + (runC - 5);
    }
    for (c = 0; c < size; c++) {
      var runR = 1;
      for (r = 1; r < size; r++) {
        if (m[r][c] === m[r - 1][c]) runR++;
        else { if (runR >= 5) score += 3 + (runR - 5); runR = 1; }
      }
      if (runR >= 5) score += 3 + (runR - 5);
    }

    // 规则 2：2×2 同色方块
    for (r = 0; r < size - 1; r++) {
      for (c = 0; c < size - 1; c++) {
        var v = m[r][c];
        if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
      }
    }

    // 规则 3：出现 1:1:3:1:1 且一侧有 4 个浅色（类定位图形）
    var P1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    var P2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    function hit(arr, off) {
      for (var k = 0; k < 11; k++) if (arr[off + k] !== P1[k]) return false;
      return true;
    }
    function hit2(arr, off) {
      for (var k = 0; k < 11; k++) if (arr[off + k] !== P2[k]) return false;
      return true;
    }
    for (r = 0; r < size; r++) {
      var line = m[r];
      for (c = 0; c + 11 <= size; c++) {
        if (hit(line, c) || hit2(line, c)) score += 40;
      }
    }
    for (c = 0; c < size; c++) {
      var colv = [];
      for (r = 0; r < size; r++) colv.push(m[r][c]);
      for (i = 0; i + 11 <= size; i++) {
        if (hit(colv, i) || hit2(colv, i)) score += 40;
      }
    }

    // 规则 4：黑色比例偏离 50% 的程度
    var dark = 0;
    for (r = 0; r < size; r++) for (c = 0; c < size; c++) if (m[r][c]) dark++;
    var ratio = (dark * 100) / (size * size);
    score += Math.floor(Math.abs(ratio - 50) / 5) * 10;
    return score;
  }

  /* 画出所有功能模块（定位/分隔/定时/校正/格式区/版本区），
   * 并记录一张 reserved 表；数据填充只写 reserved 为空的位置。 */
  function buildBase(version) {
    var size = version * 4 + 17;
    var m = newMatrix(size);
    var reserved = newMatrix(size);
    var r, c, i, j;

    function set(y, x, v) {
      if (y < 0 || x < 0 || y >= size || x >= size) return;
      m[y][x] = v;
      reserved[y][x] = 1;
    }

    // 定位图形：7×7 图案 + 朝内并环绕的 1 格分隔带（越界部分自动忽略）
    function finderAt(fr, fc) {
      for (var rr = -1; rr <= 7; rr++) {
        for (var cc = -1; cc <= 7; cc++) {
          var v = 0;
          if (rr >= 0 && rr <= 6 && cc >= 0 && cc <= 6) {
            var dark = (rr === 0 || rr === 6 || cc === 0 || cc === 6) ||
                       (rr >= 2 && rr <= 4 && cc >= 2 && cc <= 4);
            v = dark ? 1 : 0;
          }
          set(fr + rr, fc + cc, v);
        }
      }
    }
    finderAt(0, 0);
    finderAt(0, size - 7);
    finderAt(size - 7, 0);

    // 定时图形：第 6 行与第 6 列，深浅交替
    for (var t = 8; t <= size - 9; t++) {
      var bit = (t % 2 === 0) ? 1 : 0;
      set(6, t, bit);
      set(t, 6, bit);
    }

    // 校正图形：5×5，跳过与定位图形重叠的三个角
    var centers = ALIGN[version] || [];
    for (i = 0; i < centers.length; i++) {
      for (j = 0; j < centers.length; j++) {
        var cy = centers[i], cx = centers[j];
        if ((cy <= 8 && cx <= 8) || (cy <= 8 && cx >= size - 9) || (cy >= size - 9 && cx <= 8)) continue;
        for (r = -2; r <= 2; r++) {
          for (c = -2; c <= 2; c++) {
            var darkA = Math.max(Math.abs(r), Math.abs(c)) !== 1;
            set(cy + r, cx + c, darkA ? 1 : 0);
          }
        }
      }
    }

    // 格式信息区：第 8 行与第 8 列的两段（共 31 格，含右下固定黑块）
    for (c = 0; c <= 8; c++) if (c !== 6) reserved[8][c] = 1;
    for (c = size - 8; c < size; c++) reserved[8][c] = 1;
    for (r = 0; r <= 8; r++) if (r !== 6) reserved[r][8] = 1;
    for (r = size - 8; r < size; r++) reserved[r][8] = 1;

    // 版本信息区（版本 7 起）：右上 3×6 与左下 6×3
    if (version >= 7) {
      for (i = 0; i < 6; i++) {
        for (j = 0; j < 3; j++) {
          reserved[i][size - 11 + j] = 1;
          reserved[size - 11 + j][i] = 1;
        }
      }
      var vb = bch18_6(version);
      for (i = 0; i < 18; i++) {
        var b = (vb >> i) & 1;
        set(Math.floor(i / 3), i % 3 + size - 11, b);
        set(i % 3 + size - 11, Math.floor(i / 3), b);
      }
    }

    return { m: m, reserved: reserved, size: size };
  }

  function placeData(base, words, maskPattern) {
    var m = base.m;
    var res = base.reserved;
    var size = base.size;
    var byteIndex = 0;
    var bitIndex = 7;
    var row = size - 1;
    var inc = -1;

    for (var col = size - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (;;) {
        for (var c = 0; c < 2; c++) {
          var cc = col - c;
          if (!res[row][cc]) {
            var dark = false;
            if (byteIndex < words.length) dark = ((words[byteIndex] >>> bitIndex) & 1) === 1;
            if (maskAt(maskPattern, row, cc)) dark = !dark;
            m[row][cc] = dark ? 1 : 0;
            bitIndex--;
            if (bitIndex === -1) { byteIndex++; bitIndex = 7; }
          }
        }
        row += inc;
        if (row < 0 || row >= size) { row -= inc; inc = -inc; break; }
      }
    }
    return m;
  }

  function writeFormat(m, ecLevel, maskPattern) {
    var size = m.length;
    var data = (EC_BITS[ecLevel] << 3) | maskPattern;
    var fmt = bch15_5(data) ^ 0x5412;
    for (var i = 0; i < 15; i++) {
      var bit = (fmt >> i) & 1;
      if (i < 6) m[i][8] = bit;
      else if (i < 8) m[i + 1][8] = bit;
      else m[size - 15 + i][8] = bit;

      if (i < 8) m[8][size - i - 1] = bit;
      else if (i < 9) m[8][15 - i - 1 + 1] = bit;
      else m[8][15 - i - 1] = bit;
    }
    m[size - 8][8] = 1;   // 固定黑模块
  }

  /* ---------------- 对外主函数 ---------------- */
  function encode(text, ecLevel) {
    ecLevel = EC_BITS[ecLevel] === undefined ? 'M' : ecLevel;
    var bytes = utf8Bytes(text);
    var version = pickVersion(bytes.length, ecLevel);
    if (version < 0) throw new Error('内容过长，无法生成二维码');

    var blocks = makeDataCodewords(bytes, version, ecLevel);
    var words = interleave(blocks);

    var best = null;
    for (var mask = 0; mask < 8; mask++) {
      var base = buildBase(version);
      var m = placeData(base, words, mask);
      writeFormat(m, ecLevel, mask);
      var p = penalty(m);
      if (best === null || p < best.score) best = { score: p, modules: m, mask: mask };
    }
    return { size: best.modules.length, modules: best.modules, version: version, ecLevel: ecLevel, mask: best.mask };
  }

  /* 在 host 容器里画出二维码；opts: { size, quiet, dark, light, alt } */
  function render(host, text, opts) {
    if (!host) return null;
    opts = opts || {};
    var quiet = opts.quiet === undefined ? 4 : opts.quiet;
    var box = Number(opts.size) || 240;
    var dark = opts.dark || '#0f1115';
    var light = opts.light || '#ffffff';

    var q;
    try {
      q = encode(text, opts.ecLevel || 'M');
    } catch (e) {
      host.innerHTML = '<div class="qr-err">' + (e && e.message ? e.message : '二维码生成失败') + '</div>';
      return null;
    }

    var n = q.size + quiet * 2;
    var parts = [];
    for (var r = 0; r < q.size; r++) {
      for (var c = 0; c < q.size; c++) {
        if (q.modules[r][c]) parts.push('M' + (c + quiet) + ',' + (r + quiet) + 'h1v1h-1z');
      }
    }
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + n + ' ' + n + '" ' +
      'width="' + box + '" height="' + box + '" shape-rendering="crispEdges" ' +
      'role="img" aria-label="' + (opts.alt || '二维码') + '">' +
      '<rect width="' + n + '" height="' + n + '" fill="' + light + '"/>' +
      '<path fill="' + dark + '" d="' + parts.join('') + '"/>' +
      '</svg>';

    host.innerHTML = svg;
    var el = host.firstChild;
    return { svg: svg, matrix: q.modules, size: q.size, version: q.version, mask: q.mask };
  }

  return { encode: encode, render: render, version: 1 };
});
