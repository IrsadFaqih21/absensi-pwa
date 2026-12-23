/**
 * xlsx-builder.js — Zero-dependency ECMA-376 OOXML (.xlsx) generator
 * Builds styled Excel workbooks (borders, fills, fonts, frozen panes,
 * column widths, merged headers, and live COUNTIF formulas with cached values)
 * 100% offline inside the browser.
 */

const XlsxBuilder = (() => {
  const encoder = new TextEncoder();

  // ---- CRC-32 table (IEEE 802.3) ----
  const CRC_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC_TABLE[i] = c >>> 0;
  }

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  // ---- Minimal Store-mode ZIP writer (100% Excel / LibreOffice / Sheets compatible) ----
  function buildZip(entries) {
    const now = new Date();
    const dosTime =
      ((now.getHours() & 0x1f) << 11) |
      ((now.getMinutes() & 0x3f) << 5) |
      ((now.getSeconds() >> 1) & 0x1f);
    const dosDate =
      (((Math.max(now.getFullYear(), 1980) - 1980) & 0x7f) << 9) |
      (((now.getMonth() + 1) & 0x0f) << 5) |
      (now.getDate() & 0x1f);

    const localChunks = [];
    const centralChunks = [];
    let offset = 0;

    for (const entry of entries) {
      const nameBytes = encoder.encode(entry.name);
      const dataBytes =
        entry.content instanceof Uint8Array
          ? entry.content
          : encoder.encode(entry.content);
      const crc = crc32(dataBytes);
      const size = dataBytes.length;

      // Local File Header (30 bytes + filename)
      const localHeader = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(localHeader.buffer);
      lv.setUint32(0, 0x04034b50, true); // signature
      lv.setUint16(4, 20, true);         // version needed (2.0)
      lv.setUint16(6, 0x0800, true);     // UTF-8 filename flag
      lv.setUint16(8, 0, true);          // method: store
      lv.setUint16(10, dosTime, true);
      lv.setUint16(12, dosDate, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);      // compressed size
      lv.setUint32(22, size, true);      // uncompressed size
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);         // extra length
      localHeader.set(nameBytes, 30);

      localChunks.push(localHeader, dataBytes);

      // Central Directory Header (46 bytes + filename)
      const centralHeader = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(centralHeader.buffer);
      cv.setUint32(0, 0x02014b50, true); // signature
      cv.setUint16(4, 20, true);         // version made by
      cv.setUint16(6, 20, true);         // version needed
      cv.setUint16(8, 0x0800, true);     // UTF-8 flag
      cv.setUint16(10, 0, true);         // method: store
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);         // extra length
      cv.setUint16(32, 0, true);         // comment length
      cv.setUint16(34, 0, true);         // disk number
      cv.setUint16(36, 0, true);         // internal attrs
      cv.setUint32(38, 0, true);         // external attrs
      cv.setUint32(42, offset, true);    // local header offset
      centralHeader.set(nameBytes, 46);

      centralChunks.push(centralHeader);
      offset += localHeader.length + dataBytes.length;
    }

    let centralSize = 0;
    for (const c of centralChunks) centralSize += c.length;

    // End of Central Directory (22 bytes)
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    const totalLen = offset + centralSize + eocd.length;
    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const chunk of localChunks) {
      out.set(chunk, pos);
      pos += chunk.length;
    }
    for (const chunk of centralChunks) {
      out.set(chunk, pos);
      pos += chunk.length;
    }
    out.set(eocd, pos);
    return out;
  }

  // ---- XML & Column helpers ----
  function xmlEscape(value) {
    return String(value ?? '')
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function colLetter(colIndex1Based) {
    let n = colIndex1Based;
    let s = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      s = String.fromCharCode(65 + rem) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  }

  function cellStr(ref, text, styleId = 0) {
    if (text === '' || text === null || text === undefined) {
      return `<c r="${ref}" s="${styleId}"/>`;
    }
    const safe = xmlEscape(text);
    const spaceAttr = /^\s|\s$/.test(safe) ? ' xml:space="preserve"' : '';
    return `<c r="${ref}" t="inlineStr" s="${styleId}"><is><t${spaceAttr}>${safe}</t></is></c>`;
  }

  function cellNum(ref, num, styleId = 0) {
    const val = Number.isFinite(num) ? num : 0;
    return `<c r="${ref}" s="${styleId}"><v>${val}</v></c>`;
  }

  function cellFormula(ref, formula, cachedVal, styleId = 0) {
    const val = Number.isFinite(cachedVal) ? cachedVal : 0;
    return `<c r="${ref}" s="${styleId}"><f>${xmlEscape(formula)}</f><v>${val}</v></c>`;
  }

  // ---- Style definitions (strict ECMA-376 order) ----
  // Style IDs:
  //  0: Default
  //  1: Title banner (bold 14pt white on deep teal #0F766E)
  //  2: Subtitle (10pt slate on soft teal #F0FDFA)
  //  3: Table header (bold 10pt white on slate #1E293B, centered, bordered, wrapped)
  //  4: Table header weekend (bold 10pt amber-100 on slate #334155, centered, bordered, wrapped)
  //  5: Text left bordered
  //  6: Text center bordered
  //  7: Number center bordered
  //  8: Weekend empty cell (light slate #F1F5F9, centered, bordered)
  //  9: Status H (bold dark emerald #065F46 on #D1FAE5, centered, bordered)
  // 10: Status I (bold dark blue #1E40AF on #DBEAFE, centered, bordered)
  // 11: Status S (bold dark amber #92400E on #FEF3C7, centered, bordered)
  // 12: Status A (bold dark rose #9F1239 on #FFE4E6, centered, bordered)
  // 13: Total col bold center bordered (soft grey #F8FAFC)
  // 14: Summary footer row bold center bordered (#E2E8F0)
  // 15: Summary footer row bold left bordered (#E2E8F0)
  // 16: Percentage cell (0.0%, bold center bordered, #F8FAFC)
  function buildStylesXml() {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="0.0%"/>
  </numFmts>
  <fonts count="9">
    <font><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
    <font><b/><sz val="14"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><sz val="10"/><color rgb="FF334155"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF065F46"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF1E40AF"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF92400E"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF9F1239"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
  </fonts>
  <fills count="12">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF0F766E"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF0FDFA"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1E293B"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF475569"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFD1FAE5"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFDBEAFE"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEF3C7"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFFE4E6"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="17">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="left" vertical="center" indent="1"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="left" vertical="center" indent="1"/></xf>
    <xf numFmtId="0" fontId="3" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="3" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="4" fillId="7" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="5" fillId="8" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="6" fillId="9" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="7" fillId="10" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="8" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="8" fillId="11" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="8" fillId="11" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="164" fontId="8" fillId="6" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
  </cellXfs>
  <cellStyles count="1">
    <cellStyle name="Normal" xfId="0" builtinId="0"/>
  </cellStyles>
</styleSheet>`;
  }

  const DAY_SHORT = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
  const DAY_FULL = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
  const STATUS_LABEL = {
    H: 'Hadir',
    I: 'Izin',
    S: 'Sakit',
    A: 'Alpha'
  };
  const STATUS_STYLE = {
    H: 9,
    I: 10,
    S: 11,
    A: 12
  };

  function parseIsoDate(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  function formatIdDate(dateStr) {
    const [y, m, d] = dateStr.split('-');
    return `${d}/${m}/${y}`;
  }

  /**
   * Generate a complete .xlsx workbook Uint8Array
   * @param {Object} opts
   * @param {string} opts.orgName
   * @param {string} opts.periodLabel
   * @param {string[]} opts.dates Array of YYYY-MM-DD (1 to 31 days)
   * @param {Array} opts.employees Sorted employees to include
   * @param {Map<string, Object>} opts.attendanceMap Map keyed by `${employeeId}_${date}`
   */
  function generateAttendanceWorkbook({ orgName, periodLabel, dates, employees, attendanceMap }) {
    const numDates = dates.length;
    const totalCols = 4 + numDates + 5; // No, NIP, Nama, Jabatan + dates + H, I, S, A, % Hadir
    const lastColLetter = colLetter(totalCols);
    const firstDateCol = 5;
    const lastDateCol = 4 + numDates;
    const firstDateLetter = colLetter(firstDateCol);
    const lastDateLetter = colLetter(lastDateCol);

    const colH = lastDateCol + 1;
    const colI = lastDateCol + 2;
    const colS = lastDateCol + 3;
    const colA = lastDateCol + 4;
    const colPct = lastDateCol + 5;

    // ---- Sheet 1: Rekap_Absensi (Matrix up to 31 days) ----
    const s1Cols = [
      `<col min="1" max="1" width="5" customWidth="1"/>`,
      `<col min="2" max="2" width="14" customWidth="1"/>`,
      `<col min="3" max="3" width="26" customWidth="1"/>`,
      `<col min="4" max="4" width="18" customWidth="1"/>`,
      `<col min="${firstDateCol}" max="${lastDateCol}" width="5.5" customWidth="1"/>`,
      `<col min="${colH}" max="${colA}" width="7.5" customWidth="1"/>`,
      `<col min="${colPct}" max="${colPct}" width="9.5" customWidth="1"/>`
    ].join('');

    const s1Rows = [];
    const titleText = orgName
      ? `REKAP ABSENSI KARYAWAN — ${orgName.toUpperCase()}`
      : 'REKAP ABSENSI KARYAWAN';
    const exportedText = `Periode: ${periodLabel} (${numDates} hari)   |   Diekspor: ${new Date().toLocaleString('id-ID')}   |   Keterangan: H = Hadir, I = Izin, S = Sakit, A = Alpha`;

    // Row 1: Title banner
    let r1Cells = cellStr('A1', titleText, 1);
    for (let c = 2; c <= totalCols; c++) r1Cells += cellStr(`${colLetter(c)}1`, '', 1);
    s1Rows.push(`<row r="1" ht="28" customHeight="1">${r1Cells}</row>`);

    // Row 2: Subtitle
    let r2Cells = cellStr('A2', exportedText, 2);
    for (let c = 2; c <= totalCols; c++) r2Cells += cellStr(`${colLetter(c)}2`, '', 2);
    s1Rows.push(`<row r="2" ht="20" customHeight="1">${r2Cells}</row>`);

    // Row 3: Blank spacer
    s1Rows.push(`<row r="3" ht="8" customHeight="1"></row>`);

    // Row 4: Table Headers
    let r4Cells =
      cellStr('A4', 'No', 3) +
      cellStr('B4', 'NIP / ID', 3) +
      cellStr('C4', 'Nama Karyawan', 3) +
      cellStr('D4', 'Jabatan / Divisi', 3);

    const weekendFlags = [];
    dates.forEach((dStr, idx) => {
      const dt = parseIsoDate(dStr);
      const dayOfWeek = dt.getDay();
      const isWeekend = dayOfWeek === 0; // Minggu highlighted
      weekendFlags.push(isWeekend);
      const dayNum = String(dt.getDate()).padStart(2, '0');
      const monthNum = String(dt.getMonth() + 1).padStart(2, '0');
      const headerLabel = `${dayNum}/${monthNum}\n${DAY_SHORT[dayOfWeek]}`;
      r4Cells += cellStr(`${colLetter(firstDateCol + idx)}4`, headerLabel, isWeekend ? 4 : 3);
    });

    r4Cells +=
      cellStr(`${colLetter(colH)}4`, 'Hadir', 3) +
      cellStr(`${colLetter(colI)}4`, 'Izin', 3) +
      cellStr(`${colLetter(colS)}4`, 'Sakit', 3) +
      cellStr(`${colLetter(colA)}4`, 'Alpha', 3) +
      cellStr(`${colLetter(colPct)}4`, '% Hadir', 3);

    s1Rows.push(`<row r="4" ht="30" customHeight="1">${r4Cells}</row>`);

    // Employee data rows (starting at row 5)
    const firstDataRow = 5;
    let sumH = 0;
    let sumI = 0;
    let sumS = 0;
    let sumA = 0;

    employees.forEach((emp, i) => {
      const rowNum = firstDataRow + i;
      let cH = 0;
      let cI = 0;
      let cS = 0;
      let cA = 0;

      const displayName = emp.isActive ? emp.name : `${emp.name} (Arsip)`;
      let cells =
        cellNum(`A${rowNum}`, i + 1, 7) +
        cellStr(`B${rowNum}`, emp.nip || '-', 6) +
        cellStr(`C${rowNum}`, displayName, 5) +
        cellStr(`D${rowNum}`, emp.role || '-', 5);

      dates.forEach((dStr, dIdx) => {
        const rec = attendanceMap.get(`${emp.id}_${dStr}`);
        const st = rec ? rec.status : '';
        if (st === 'H') cH++;
        else if (st === 'I') cI++;
        else if (st === 'S') cS++;
        else if (st === 'A') cA++;

        const ref = `${colLetter(firstDateCol + dIdx)}${rowNum}`;
        const styleId = st && STATUS_STYLE[st] ? STATUS_STYLE[st] : (weekendFlags[dIdx] ? 8 : 6);
        cells += cellStr(ref, st, styleId);
      });

      sumH += cH;
      sumI += cI;
      sumS += cS;
      sumA += cA;

      const rangeRef = `${firstDateLetter}${rowNum}:${lastDateLetter}${rowNum}`;
      const colHRef = `${colLetter(colH)}${rowNum}`;
      const colIRef = `${colLetter(colI)}${rowNum}`;
      const colSRef = `${colLetter(colS)}${rowNum}`;
      const colARef = `${colLetter(colA)}${rowNum}`;
      const totalMarked = cH + cI + cS + cA;
      const pctVal = totalMarked > 0 ? cH / totalMarked : 0;

      cells +=
        cellFormula(colHRef, `COUNTIF(${rangeRef},"H")`, cH, 13) +
        cellFormula(colIRef, `COUNTIF(${rangeRef},"I")`, cI, 13) +
        cellFormula(colSRef, `COUNTIF(${rangeRef},"S")`, cS, 13) +
        cellFormula(colARef, `COUNTIF(${rangeRef},"A")`, cA, 13) +
        cellFormula(
          `${colLetter(colPct)}${rowNum}`,
          `IF(SUM(${colHRef}:${colARef})=0,0,${colHRef}/SUM(${colHRef}:${colARef}))`,
          pctVal,
          16
        );

      s1Rows.push(`<row r="${rowNum}" ht="20" customHeight="1">${cells}</row>`);
    });

    // Summary footer row
    const lastDataRow = firstDataRow + employees.length - 1;
    const footerRow = Math.max(firstDataRow, lastDataRow + 1);
    let footerCells =
      cellStr(`A${footerRow}`, '', 14) +
      cellStr(`B${footerRow}`, '', 14) +
      cellStr(`C${footerRow}`, `TOTAL (${employees.length} Karyawan)`, 15) +
      cellStr(`D${footerRow}`, '', 14);

    dates.forEach((dStr, dIdx) => {
      const colL = colLetter(firstDateCol + dIdx);
      let dayPresent = 0;
      for (const emp of employees) {
        const rec = attendanceMap.get(`${emp.id}_${dStr}`);
        if (rec && rec.status === 'H') dayPresent++;
      }
      if (employees.length > 0) {
        footerCells += cellFormula(
          `${colL}${footerRow}`,
          `COUNTIF(${colL}${firstDataRow}:${colL}${lastDataRow},"H")`,
          dayPresent,
          14
        );
      } else {
        footerCells += cellNum(`${colL}${footerRow}`, 0, 14);
      }
    });

    const grandMarked = sumH + sumI + sumS + sumA;
    const grandPct = grandMarked > 0 ? sumH / grandMarked : 0;

    if (employees.length > 0) {
      const hL = colLetter(colH);
      const iL = colLetter(colI);
      const sL = colLetter(colS);
      const aL = colLetter(colA);
      footerCells +=
        cellFormula(`${hL}${footerRow}`, `SUM(${hL}${firstDataRow}:${hL}${lastDataRow})`, sumH, 14) +
        cellFormula(`${iL}${footerRow}`, `SUM(${iL}${firstDataRow}:${iL}${lastDataRow})`, sumI, 14) +
        cellFormula(`${sL}${footerRow}`, `SUM(${sL}${firstDataRow}:${sL}${lastDataRow})`, sumS, 14) +
        cellFormula(`${aL}${footerRow}`, `SUM(${aL}${firstDataRow}:${aL}${lastDataRow})`, sumA, 14) +
        cellFormula(
          `${colLetter(colPct)}${footerRow}`,
          `IF(SUM(${hL}${footerRow}:${aL}${footerRow})=0,0,${hL}${footerRow}/SUM(${hL}${footerRow}:${aL}${footerRow}))`,
          grandPct,
          16
        );
    } else {
      footerCells +=
        cellNum(`${colLetter(colH)}${footerRow}`, 0, 14) +
        cellNum(`${colLetter(colI)}${footerRow}`, 0, 14) +
        cellNum(`${colLetter(colS)}${footerRow}`, 0, 14) +
        cellNum(`${colLetter(colA)}${footerRow}`, 0, 14) +
        cellNum(`${colLetter(colPct)}${footerRow}`, 0, 16);
    }
    s1Rows.push(`<row r="${footerRow}" ht="22" customHeight="1">${footerCells}</row>`);

    const sheet1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews>
    <sheetView tabSelected="1" workbookViewId="0">
      <pane xSplit="4" ySplit="4" topLeftCell="E5" activePane="bottomRight" state="frozen"/>
    </sheetView>
  </sheetViews>
  <sheetFormatPr defaultRowHeight="20"/>
  <cols>${s1Cols}</cols>
  <sheetData>${s1Rows.join('')}</sheetData>
  <mergeCells count="2">
    <mergeCell ref="A1:${lastColLetter}1"/>
    <mergeCell ref="A2:${lastColLetter}2"/>
  </mergeCells>
  <pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/>
</worksheet>`;

    // ---- Sheet 2: Detail_Harian (Flat log with shift & notes) ----
    const s2Cols = [
      `<col min="1" max="1" width="6" customWidth="1"/>`,
      `<col min="2" max="2" width="13" customWidth="1"/>`,
      `<col min="3" max="3" width="11" customWidth="1"/>`,
      `<col min="4" max="4" width="14" customWidth="1"/>`,
      `<col min="5" max="5" width="26" customWidth="1"/>`,
      `<col min="6" max="6" width="18" customWidth="1"/>`,
      `<col min="7" max="7" width="11" customWidth="1"/>`,
      `<col min="8" max="8" width="12" customWidth="1"/>`,
      `<col min="9" max="9" width="36" customWidth="1"/>`
    ].join('');

    const s2Rows = [];
    let s2r1 = cellStr('A1', `LOG DETAIL ABSENSI HARIAN — ${periodLabel}`, 1);
    for (let c = 2; c <= 9; c++) s2r1 += cellStr(`${colLetter(c)}1`, '', 1);
    s2Rows.push(`<row r="1" ht="26" customHeight="1">${s2r1}</row>`);
    s2Rows.push(`<row r="2" ht="8" customHeight="1"></row>`);
    s2Rows.push(
      `<row r="3" ht="24" customHeight="1">` +
        cellStr('A3', 'No', 3) +
        cellStr('B3', 'Tanggal', 3) +
        cellStr('C3', 'Hari', 3) +
        cellStr('D3', 'NIP / ID', 3) +
        cellStr('E3', 'Nama Karyawan', 3) +
        cellStr('F3', 'Jabatan / Divisi', 3) +
        cellStr('G3', 'Shift', 3) +
        cellStr('H3', 'Status', 3) +
        cellStr('I3', 'Catatan', 3) +
      `</row>`
    );

    let detailIdx = 0;
    for (const dStr of dates) {
      const dayName = DAY_FULL[parseIsoDate(dStr).getDay()];
      const dDisp = formatIdDate(dStr);
      for (const emp of employees) {
        const rec = attendanceMap.get(`${emp.id}_${dStr}`);
        if (!rec || (!rec.status && !rec.note)) continue;
        detailIdx++;
        const rNum = 3 + detailIdx;
        const stStyle = rec.status && STATUS_STYLE[rec.status] ? STATUS_STYLE[rec.status] : 6;
        const stLabel = STATUS_LABEL[rec.status] || '-';
        const shiftLabel = rec.shift ? `Shift ${rec.shift}` : '-';
        s2Rows.push(
          `<row r="${rNum}" ht="20" customHeight="1">` +
            cellNum(`A${rNum}`, detailIdx, 7) +
            cellStr(`B${rNum}`, dDisp, 6) +
            cellStr(`C${rNum}`, dayName, 6) +
            cellStr(`D${rNum}`, emp.nip || '-', 6) +
            cellStr(`E${rNum}`, emp.isActive ? emp.name : `${emp.name} (Arsip)`, 5) +
            cellStr(`F${rNum}`, emp.role || '-', 5) +
            cellStr(`G${rNum}`, shiftLabel, 6) +
            cellStr(`H${rNum}`, stLabel, stStyle) +
            cellStr(`I${rNum}`, rec.note || '', 5) +
          `</row>`
        );
      }
    }

    if (detailIdx === 0) {
      s2Rows.push(
        `<row r="4" ht="22" customHeight="1">` +
          cellStr('A4', 'Belum ada data absensi tercatat pada periode ini.', 5) +
          cellStr('B4', '', 5) + cellStr('C4', '', 5) + cellStr('D4', '', 5) +
          cellStr('E4', '', 5) + cellStr('F4', '', 5) + cellStr('G4', '', 5) +
          cellStr('H4', '', 5) + cellStr('I4', '', 5) +
        `</row>`
      );
    }

    const s2Merges =
      detailIdx === 0
        ? `<mergeCells count="2"><mergeCell ref="A1:I1"/><mergeCell ref="A4:I4"/></mergeCells>`
        : `<mergeCells count="1"><mergeCell ref="A1:I1"/></mergeCells>`;

    const sheet2Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews>
    <sheetView workbookViewId="0">
      <pane ySplit="3" topLeftCell="A4" activePane="bottomLeft" state="frozen"/>
    </sheetView>
  </sheetViews>
  <sheetFormatPr defaultRowHeight="20"/>
  <cols>${s2Cols}</cols>
  <sheetData>${s2Rows.join('')}</sheetData>
  ${s2Merges}
  <pageMargins left="0.5" right="0.5" top="0.5" bottom="0.5" header="0.3" footer="0.3"/>
</worksheet>`;

    // ---- Package XML files ----
    const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

    const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

    const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Rekap_Absensi" sheetId="1" r:id="rId1"/>
    <sheet name="Detail_Harian" sheetId="2" r:id="rId2"/>
  </sheets>
  <calcPr calcId="171027" fullCalcOnLoad="1"/>
</workbook>`;

    const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

    return buildZip([
      { name: '[Content_Types].xml', content: contentTypesXml },
      { name: '_rels/.rels', content: rootRelsXml },
      { name: 'xl/workbook.xml', content: workbookXml },
      { name: 'xl/_rels/workbook.xml.rels', content: workbookRelsXml },
      { name: 'xl/styles.xml', content: buildStylesXml() },
      { name: 'xl/worksheets/sheet1.xml', content: sheet1Xml },
      { name: 'xl/worksheets/sheet2.xml', content: sheet2Xml }
    ]);
  }

  return {
    generateAttendanceWorkbook
  };
})();
