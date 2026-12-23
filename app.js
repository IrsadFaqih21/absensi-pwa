/**
 * app.js — Main UI & business logic for Absensi Lokal PWA
 */

(() => {
  'use strict';

  // ---- Local Date Helpers (avoids UTC shift in WIB/WITA/WIT) ----
  const MONTHS_ID = [
    'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
    'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
  ];
  const DAYS_ID = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

  function toLocalIsoDate(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function parseLocalIso(isoStr) {
    const [y, m, d] = isoStr.split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  function addDays(isoStr, delta) {
    const dt = parseLocalIso(isoStr);
    dt.setDate(dt.getDate() + delta);
    return toLocalIsoDate(dt);
  }

  function formatReadableDate(isoStr) {
    const dt = parseLocalIso(isoStr);
    return `${DAYS_ID[dt.getDay()]}, ${dt.getDate()} ${MONTHS_ID[dt.getMonth()]} ${dt.getFullYear()}`;
  }

  function getDateList(startIso, endIso) {
    const list = [];
    const cur = parseLocalIso(startIso);
    const end = parseLocalIso(endIso);
    let safety = 0;
    while (cur <= end && safety < 400) {
      list.push(toLocalIsoDate(cur));
      cur.setDate(cur.getDate() + 1);
      safety++;
    }
    return list;
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  async function hashPin(pin) {
    const input = `AbsensiLokalPIN::${pin}`;
    if (window.crypto && window.crypto.subtle) {
      const buf = new TextEncoder().encode(input);
      const digest = await window.crypto.subtle.digest('SHA-256', buf);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
    // Simple deterministic fallback for non-secure contexts
    let h = 2166136261;
    for (let i = 0; i < input.length; i++) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  }

  const DEFAULT_ORG_NAME = 'SPBU 34.154.15 CIPUTAT';

  // ---- Application State ----
  const state = {
    currentTab: 'absensi',
    selectedDate: toLocalIsoDate(new Date()),
    employees: [],
    dayAttendance: new Map(), // employeeId -> record
    attFilter: 'recorded', // 'recorded' | 'unmarked' | 'all'
    entryStatus: 'H',
    entryShift: '1',
    empFilter: 'active',
    reportMode: 'month', // 'month' | 'range'
    orgName: DEFAULT_ORG_NAME,
    pinHash: null,
    lastBackupAt: null,
    linkedFileHandle: null,
    pendingRestoreData: null,
    deferredInstallPrompt: null
  };

  const STATUS_TEXT = {
    H: 'Hadir',
    I: 'Izin',
    S: 'Sakit',
    A: 'Alpha'
  };

  // ---- DOM Shortcuts ----
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  // ---- Toast (Top-Right Notification) ----
  function showToast(message, type = 'default') {
    const container = $('#toast-container');
    const el = document.createElement('div');
    el.className = `toast ${type === 'ok' ? 'toast-ok' : type === 'error' ? 'toast-error' : ''}`;
    if (type === 'ok') {
      el.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg><span>${escapeHtml(message)}</span>`;
    } else {
      el.textContent = message;
    }
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3000);
  }

  // ---- Confirm Modal ----
  function showConfirm(title, message, okLabel = 'Lanjutkan', danger = true) {
    return new Promise((resolve) => {
      const modal = $('#confirm-modal');
      $('#confirm-title').textContent = title;
      $('#confirm-message').textContent = message;
      const okBtn = $('#confirm-ok-btn');
      okBtn.textContent = okLabel;
      okBtn.className = danger ? 'btn btn-danger' : 'btn btn-primary';
      modal.classList.remove('hidden');

      const cleanup = (result) => {
        modal.classList.add('hidden');
        okBtn.removeEventListener('click', onOk);
        $('#confirm-cancel-btn').removeEventListener('click', onCancel);
        $('#confirm-cancel-x').removeEventListener('click', onCancel);
        resolve(result);
      };
      const onOk = () => cleanup(true);
      const onCancel = () => cleanup(false);

      okBtn.addEventListener('click', onOk);
      $('#confirm-cancel-btn').addEventListener('click', onCancel);
      $('#confirm-cancel-x').addEventListener('click', onCancel);
    });
  }

  // ---- Network Status ----
  function updateNetworkBadge() {
    const badge = $('#network-badge');
    if (navigator.onLine) {
      badge.textContent = 'Online';
      badge.className = 'pill pill-ok';
    } else {
      badge.textContent = 'Mode Offline';
      badge.className = 'pill pill-muted';
    }
  }

  // ---- Backup Reminder ----
  function updateBackupReminder() {
    const badge = $('#backup-reminder-badge');
    if (state.employees.length === 0) {
      badge.classList.add('hidden');
      return;
    }
    if (!state.lastBackupAt) {
      badge.textContent = 'Belum pernah backup';
      badge.classList.remove('hidden');
      return;
    }
    const diffDays = (Date.now() - new Date(state.lastBackupAt).getTime()) / (1000 * 60 * 60 * 24);
    if (diffDays >= 7) {
      badge.textContent = `Backup ${Math.floor(diffDays)} hari lalu`;
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
  }

  // ---- Tabs ----
  function switchTab(tabName) {
    state.currentTab = tabName;
    $$('.nav-tab').forEach((btn) => {
      const isActive = btn.dataset.tab === tabName;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });
    $$('.tab-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `tab-${tabName}`);
    });

    if (tabName === 'absensi' || tabName === 'input') {
      loadDayAttendance();
    } else if (tabName === 'karyawan') {
      renderEmployeesTable();
    } else if (tabName === 'laporan') {
      renderReportPreview();
    } else if (tabName === 'pengaturan') {
      refreshSettingsInfo();
    }
  }

  // =========================================================================
  // TAB 1: ABSENSI HARIAN (PILIH KARYAWAN -> SIMPAN)
  // =========================================================================
  function setEntryStatus(status) {
    state.entryStatus = status;
    $$('[data-pick-status]').forEach((btn) => {
      btn.classList.toggle('selected', btn.dataset.pickStatus === status);
    });
  }

  function setEntryShift(shift) {
    state.entryShift = shift;
    $$('[data-pick-shift]').forEach((btn) => {
      btn.classList.toggle('selected', btn.dataset.pickShift === shift);
    });
  }

  function getRoleGroupLabel(role) {
    const r = String(role || '').trim().toUpperCase().replace(/\s+/g, ' ');
    if (r.includes('OPERATOR')) return 'OPERATOR';
    if (r.includes('CLEANING') || r === 'CS' || r === 'OB') return 'CLEANING SERVICE';
    if (r.includes('SECURITY') || r.includes('SEKURITI') || r.includes('SATPAM')) return 'SECURITY';
    return r || 'LAINNYA';
  }

  function populateEmployeeDropdown(keepSelectedId = '') {
    const activeEmps = state.employees.filter((e) => e.isActive);
    const select = $('#entry-employee');
    const prevVal = keepSelectedId !== undefined ? String(keepSelectedId) : select.value;

    // Group options while keeping exact OPERATOR -> CLEANING SERVICE -> SECURITY order
    const groupOrder = [];
    const groups = new Map();
    for (const emp of activeEmps) {
      const grp = getRoleGroupLabel(emp.role);
      if (!groups.has(grp)) {
        groups.set(grp, []);
        groupOrder.push(grp);
      }
      groups.get(grp).push(emp);
    }

    const parts = ['<option value="">-- Pilih Karyawan --</option>'];
    for (const grpName of groupOrder) {
      const emps = groups.get(grpName);
      parts.push(`<optgroup label="${escapeHtml(grpName)}">`);
      for (const emp of emps) {
        const rec = state.dayAttendance.get(emp.id);
        const shiftPart = rec && rec.shift ? ` • Shift ${rec.shift}` : '';
        const stLabel = rec && rec.status ? ` ✓ ${STATUS_TEXT[rec.status]}${shiftPart}` : '';
        const label = emp.role ? `${emp.name} (${emp.role})${stLabel}` : `${emp.name}${stLabel}`;
        parts.push(`<option value="${emp.id}">${escapeHtml(label)}</option>`);
      }
      parts.push('</optgroup>');
    }
    select.innerHTML = parts.join('');

    if (prevVal && activeEmps.some((e) => String(e.id) === prevVal)) {
      select.value = prevVal;
    } else {
      select.value = '';
    }
    syncEntryFormFromSelectedEmployee();
  }

  function syncEntryFormFromSelectedEmployee() {
    const empId = Number($('#entry-employee').value);
    const hint = $('#form-existing-hint');
    if (!empId) {
      hint.classList.add('hidden');
      $('#entry-note').value = '';
      setEntryStatus('H');
      setEntryShift('1');
      return;
    }

    const existing = state.dayAttendance.get(empId);
    if (existing && (existing.status || existing.note)) {
      const shTxt = existing.shift ? `, Shift ${existing.shift}` : '';
      hint.textContent = existing.status
        ? `Sudah tercatat (${STATUS_TEXT[existing.status]}${shTxt}) — ubah lalu simpan`
        : 'Sudah ada catatan — ubah lalu simpan';
      hint.classList.remove('hidden');
      setEntryStatus(existing.status || 'H');
      setEntryShift(existing.shift || '1');
      $('#entry-note').value = existing.note || '';
    } else {
      hint.classList.add('hidden');
      setEntryStatus('H');
      setEntryShift('1');
      $('#entry-note').value = '';
    }
  }

  async function loadDayAttendance(preselectEmpId = '') {
    const readable = formatReadableDate(state.selectedDate);
    $('#attendance-date').value = state.selectedDate;
    $('#attendance-date-label').textContent = readable;
    $('#input-attendance-date').value = state.selectedDate;
    $('#input-date-label').textContent = readable;

    const records = await AbsensiDB.getAttendanceByDate(state.selectedDate);
    state.dayAttendance = new Map();
    for (const r of records) {
      state.dayAttendance.set(r.employeeId, r);
    }
    populateEmployeeDropdown(preselectEmpId);
    renderAbsensiTable();
  }

  function renderAbsensiTable() {
    const activeEmps = state.employees.filter((e) => e.isActive);
    const query = ($('#absensi-search').value || '').trim().toLowerCase();

    // Update daily stats across ALL active employees
    let cH = 0, cI = 0, cS = 0, cA = 0, cUnmarked = 0;
    for (const emp of activeEmps) {
      const rec = state.dayAttendance.get(emp.id);
      const st = rec ? rec.status : '';
      if (st === 'H') cH++;
      else if (st === 'I') cI++;
      else if (st === 'S') cS++;
      else if (st === 'A') cA++;
      else cUnmarked++;
    }
    const cRecorded = activeEmps.length - cUnmarked;

    $('#stat-total').textContent = activeEmps.length;
    $('#stat-h').textContent = cH;
    $('#stat-i').textContent = cI;
    $('#stat-s').textContent = cS;
    $('#stat-a').textContent = cA;
    $('#stat-unmarked').textContent = cUnmarked;
    $('#count-att-recorded').textContent = cRecorded;
    $('#count-att-unmarked').textContent = cUnmarked;
    $('#input-progress-label').textContent = `${cRecorded} dari ${activeEmps.length} karyawan tercatat`;

    if (activeEmps.length === 0) {
      $('#absensi-empty').classList.remove('hidden');
      $('#absensi-main-area').classList.add('hidden');
      $('#input-empty').classList.remove('hidden');
      $('#input-form-area').classList.add('hidden');
      return;
    }

    $('#absensi-empty').classList.add('hidden');
    $('#absensi-main-area').classList.remove('hidden');
    $('#input-empty').classList.add('hidden');
    $('#input-form-area').classList.remove('hidden');

    const filtered = activeEmps.filter((e) => {
      const rec = state.dayAttendance.get(e.id);
      const hasStatus = Boolean(rec && rec.status);
      if (state.attFilter === 'recorded' && !hasStatus) return false;
      if (state.attFilter === 'unmarked' && hasStatus) return false;
      if (!query) return true;
      return (
        e.name.toLowerCase().includes(query) ||
        (e.role || '').toLowerCase().includes(query)
      );
    });

    const tbody = $('#absensi-tbody');
    if (filtered.length === 0) {
      const emptyMsg =
        state.attFilter === 'recorded'
          ? 'Belum ada kehadiran tersimpan pada tanggal ini. Buka menu Input Kehadiran untuk mulai mencatat.'
          : state.attFilter === 'unmarked'
            ? 'Semua karyawan aktif sudah tercatat kehadirannya pada tanggal ini.'
            : 'Tidak ditemukan karyawan yang cocok dengan pencarian.';
      tbody.innerHTML = `<tr><td colspan="6" class="muted" style="text-align:center;padding:24px;">${emptyMsg}</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered
      .map((emp, idx) => {
        const rec = state.dayAttendance.get(emp.id);
        const st = rec ? rec.status : '';
        const sh = rec ? rec.shift : '';
        const note = rec ? rec.note : '';
        const metaText = emp.role || '-';
        const shiftHtml = sh
          ? `<span class="shift-badge">Shift ${escapeHtml(sh)}</span>`
          : `<span class="muted">-</span>`;
        const badgeHtml = st
          ? `<span class="status-badge status-badge-${st}">${STATUS_TEXT[st]} (${st})</span>`
          : `<span class="status-badge status-badge-empty">Belum diisi</span>`;

        const actionBtns = st
          ? `<button type="button" class="btn btn-outline btn-sm" data-att-action="edit" data-id="${emp.id}">Ubah</button>
             <button type="button" class="btn btn-danger-outline btn-sm" data-att-action="delete" data-id="${emp.id}">Hapus</button>`
          : `<button type="button" class="btn btn-primary btn-sm" data-att-action="pick" data-id="${emp.id}">Input</button>`;

        return `
          <tr>
            <td>${idx + 1}</td>
            <td>
              <div class="emp-cell">
                <span class="emp-name">${escapeHtml(emp.name)}</span>
                <span class="emp-meta">${escapeHtml(metaText)}</span>
              </div>
            </td>
            <td>${shiftHtml}</td>
            <td>${badgeHtml}</td>
            <td>${escapeHtml(note || '-')}</td>
            <td>
              <div class="row-actions">${actionBtns}</div>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  async function handleSaveAttendanceForm(e) {
    e.preventDefault();
    const empId = Number($('#entry-employee').value);
    if (!empId) {
      showToast('Pilih karyawan terlebih dahulu.', 'error');
      $('#entry-employee').focus();
      return;
    }

    const status = state.entryStatus || 'H';
    const shift = state.entryShift || '1';
    const note = $('#entry-note').value.trim();

    const saved = await AbsensiDB.setAttendance({
      employeeId: empId,
      date: state.selectedDate,
      status,
      shift,
      note
    });

    state.dayAttendance.set(empId, saved);
    populateEmployeeDropdown('');
    renderAbsensiTable();
    showToast('Sukses disimpan', 'ok');
    $('#entry-employee').focus();
  }

  async function handleClearDay() {
    if (state.dayAttendance.size === 0) {
      showToast('Tidak ada data absensi di tanggal ini.');
      return;
    }
    const ok = await showConfirm(
      'Reset Absensi Hari Ini?',
      `Hapus seluruh catatan kehadiran pada ${formatReadableDate(state.selectedDate)}?`,
      'Ya, Reset',
      true
    );
    if (!ok) return;

    const clears = Array.from(state.dayAttendance.keys()).map((empId) => ({
      employeeId: empId,
      date: state.selectedDate,
      status: '',
      note: ''
    }));
    await AbsensiDB.setAttendanceBulk(clears);
    await loadDayAttendance();
    showToast('Catatan absensi tanggal ini telah direset.');
  }

  // =========================================================================
  // TAB 2: DATA KARYAWAN
  // =========================================================================
  function renderEmployeesTable() {
    const activeCount = state.employees.filter((e) => e.isActive).length;
    const archivedCount = state.employees.length - activeCount;
    $('#count-emp-active').textContent = activeCount;
    $('#count-emp-archived').textContent = archivedCount;

    const query = ($('#emp-search').value || '').trim().toLowerCase();
    const filtered = state.employees.filter((e) => {
      if (state.empFilter === 'active' && !e.isActive) return false;
      if (state.empFilter === 'archived' && e.isActive) return false;
      if (!query) return true;
      return (
        e.name.toLowerCase().includes(query) ||
        (e.role || '').toLowerCase().includes(query)
      );
    });

    if (filtered.length === 0) {
      $('#emp-empty').classList.remove('hidden');
      $('#emp-table-wrap').classList.add('hidden');
      return;
    }

    $('#emp-empty').classList.add('hidden');
    $('#emp-table-wrap').classList.remove('hidden');

    $('#emp-tbody').innerHTML = filtered
      .map((emp, idx) => {
        const statusBadge = emp.isActive
          ? '<span class="pill pill-ok">Aktif</span>'
          : '<span class="pill pill-muted">Arsip</span>';

        const toggleBtn = emp.isActive
          ? `<button type="button" class="btn btn-outline btn-sm" data-emp-action="archive" data-id="${emp.id}">Arsipkan</button>`
          : `<button type="button" class="btn btn-outline btn-sm" data-emp-action="restore" data-id="${emp.id}">Aktifkan</button>`;

        return `
          <tr>
            <td>${idx + 1}</td>
            <td><strong>${escapeHtml(emp.name)}</strong></td>
            <td>${escapeHtml(emp.role || '-')}</td>
            <td>${statusBadge}</td>
            <td>
              <div class="row-actions">
                <button type="button" class="btn btn-ghost btn-sm" data-emp-action="edit" data-id="${emp.id}">Edit</button>
                ${toggleBtn}
                <button type="button" class="btn btn-danger-outline btn-sm" data-emp-action="delete" data-id="${emp.id}">Hapus</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  function openEmployeeModal(emp = null) {
    $('#emp-id').value = emp ? emp.id : '';
    $('#emp-name').value = emp ? emp.name : '';
    $('#emp-role').value = emp ? emp.role : '';
    $('#emp-modal-title').textContent = emp ? 'Edit Karyawan' : 'Tambah Karyawan';
    $('#emp-modal').classList.remove('hidden');
    setTimeout(() => $('#emp-name').focus(), 40);
  }

  function parseBulkEmployeeText(raw) {
    const lines = String(raw || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const parsed = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Support comma, semicolon, or tab
      const sep = line.includes('\t') ? '\t' : line.includes(';') ? ';' : ',';
      const parts = line.split(sep).map((p) => p.trim().replace(/^"|"$/g, ''));

      // Skip obvious header row on line 0
      if (
        i === 0 &&
        parts.some((p) => /^(no|nama|name|jabatan|divisi)$/i.test(p))
      ) {
        continue;
      }

      if (parts.length === 1) {
        if (parts[0]) parsed.push({ nip: '', name: parts[0], role: '' });
      } else {
        parsed.push({ nip: '', name: parts[0], role: parts.slice(1).join(' ') });
      }
    }
    return parsed.filter((item) => item.name);
  }

  // =========================================================================
  // TAB 3: UNDUH EXCEL 31 HARI (.xlsx)
  // =========================================================================
  function initReportControls() {
    const now = new Date();
    const monthSelect = $('#report-month');
    monthSelect.innerHTML = MONTHS_ID.map(
      (name, idx) => `<option value="${idx + 1}" ${idx === now.getMonth() ? 'selected' : ''}>${name}</option>`
    ).join('');

    const yearSelect = $('#report-year');
    const curYear = now.getFullYear();
    const years = [];
    for (let y = curYear - 3; y <= curYear + 2; y++) {
      years.push(`<option value="${y}" ${y === curYear ? 'selected' : ''}>${y}</option>`);
    }
    yearSelect.innerHTML = years.join('');

    // Default custom range: last 31 days
    const todayIso = toLocalIsoDate(now);
    $('#report-start').value = addDays(todayIso, -30);
    $('#report-end').value = todayIso;
  }

  function getSelectedReportPeriod() {
    if (state.reportMode === 'month') {
      const month = Number($('#report-month').value);
      const year = Number($('#report-year').value);
      const lastDay = new Date(year, month, 0).getDate(); // 28, 29, 30, or 31
      const mStr = String(month).padStart(2, '0');
      const startIso = `${year}-${mStr}-01`;
      const endIso = `${year}-${mStr}-${String(lastDay).padStart(2, '0')}`;
      const dates = getDateList(startIso, endIso);
      const monthName = MONTHS_ID[month - 1];
      return {
        valid: true,
        startIso,
        endIso,
        dates,
        periodLabel: `${monthName} ${year}`,
        fileName: `Absensi_${monthName}_${year}.xlsx`
      };
    }

    const startIso = $('#report-start').value;
    const endIso = $('#report-end').value;
    if (!startIso || !endIso) {
      return { valid: false, error: 'Pilih tanggal mulai dan tanggal selesai.' };
    }
    if (startIso > endIso) {
      return { valid: false, error: 'Tanggal mulai tidak boleh lebih besar dari tanggal selesai.' };
    }
    const dates = getDateList(startIso, endIso);
    if (dates.length > 31) {
      return {
        valid: false,
        error: `Rentang yang dipilih adalah ${dates.length} hari. Maksimal rentang laporan adalah 31 hari.`
      };
    }

    return {
      valid: true,
      startIso,
      endIso,
      dates,
      periodLabel: `${startIso} s/d ${endIso}`,
      fileName: `Absensi_${startIso}_sd_${endIso}.xlsx`
    };
  }

  async function gatherReportData(period) {
    const records = await AbsensiDB.getAttendanceByRange(period.startIso, period.endIso);
    const attendanceMap = new Map();
    const empIdsWithLogs = new Set();
    for (const r of records) {
      attendanceMap.set(`${r.employeeId}_${r.date}`, r);
      if (r.status || r.note) empIdsWithLogs.add(r.employeeId);
    }

    const includeArchived = $('#report-include-archived').checked;
    const includedEmployees = state.employees.filter(
      (e) => e.isActive || (includeArchived && empIdsWithLogs.has(e.id))
    );

    return { includedEmployees, attendanceMap };
  }

  async function renderReportPreview() {
    const period = getSelectedReportPeriod();
    const errorEl = $('#report-range-error');
    const daysBadge = $('#report-days-badge');
    const dlBtn = $('#btn-download-xlsx');

    if (!period.valid) {
      errorEl.textContent = period.error;
      errorEl.classList.remove('hidden');
      daysBadge.textContent = 'Rentang tidak valid';
      daysBadge.className = 'pill pill-warn';
      dlBtn.disabled = true;
      $('#report-period-summary').textContent = 'Periksa kembali rentang tanggal';
      $('#report-filename-preview').textContent = '';
      return;
    }

    errorEl.classList.add('hidden');
    daysBadge.textContent = `${period.dates.length} hari`;
    daysBadge.className = 'pill pill-ok';
    dlBtn.disabled = false;

    $('#report-period-summary').textContent = `Periode: ${period.periodLabel} (${period.dates.length} hari)`;
    $('#report-filename-preview').textContent = `Nama file: ${period.fileName}`;

    const { includedEmployees, attendanceMap } = await gatherReportData(period);
    $('#preview-count-label').textContent = `${includedEmployees.length} karyawan`;

    if (includedEmployees.length === 0) {
      $('#preview-empty').classList.remove('hidden');
      $('#preview-table-wrap').classList.add('hidden');
      return;
    }

    $('#preview-empty').classList.add('hidden');
    $('#preview-table-wrap').classList.remove('hidden');

    $('#preview-tbody').innerHTML = includedEmployees
      .map((emp, idx) => {
        let h = 0, i = 0, s = 0, a = 0;
        for (const d of period.dates) {
          const rec = attendanceMap.get(`${emp.id}_${d}`);
          const st = rec ? rec.status : '';
          if (st === 'H') h++;
          else if (st === 'I') i++;
          else if (st === 'S') s++;
          else if (st === 'A') a++;
        }
        const total = h + i + s + a;
        const pct = total > 0 ? `${((h / total) * 100).toFixed(1)}%` : '0.0%';
        const labelName = emp.isActive ? emp.name : `${emp.name} (Arsip)`;
        return `
          <tr>
            <td>${idx + 1}</td>
            <td><strong>${escapeHtml(labelName)}</strong></td>
            <td>${escapeHtml(emp.role || '-')}</td>
            <td class="num">${h}</td>
            <td class="num">${i}</td>
            <td class="num">${s}</td>
            <td class="num">${a}</td>
            <td class="num"><strong>${pct}</strong></td>
          </tr>
        `;
      })
      .join('');
  }

  async function handleDownloadExcel() {
    const period = getSelectedReportPeriod();
    if (!period.valid) {
      showToast(period.error, 'error');
      return;
    }

    const { includedEmployees, attendanceMap } = await gatherReportData(period);
    if (includedEmployees.length === 0) {
      showToast('Belum ada karyawan untuk diekspor.', 'error');
      return;
    }

    try {
      const xlsxBytes = XlsxBuilder.generateAttendanceWorkbook({
        orgName: state.orgName,
        periodLabel: period.periodLabel,
        dates: period.dates,
        employees: includedEmployees,
        attendanceMap
      });

      const blob = new Blob([xlsxBytes], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      });
      triggerDownload(blob, period.fileName);
      showToast(`File ${period.fileName} berhasil diunduh.`, 'ok');
    } catch (err) {
      console.error(err);
      showToast('Gagal membuat file Excel: ' + err.message, 'error');
    }
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // =========================================================================
  // TAB 4: BACKUP, RESTORE & PENGATURAN
  // =========================================================================
  async function refreshSettingsInfo() {
    const allAtt = await AbsensiDB.getAllAttendance();
    const activeCount = state.employees.filter((e) => e.isActive).length;
    const archivedCount = state.employees.length - activeCount;

    $('#info-emp-active').textContent = activeCount;
    $('#info-emp-archived').textContent = archivedCount;
    $('#info-att-count').textContent = allAtt.length;
    $('#info-last-backup').textContent = state.lastBackupAt
      ? new Date(state.lastBackupAt).toLocaleString('id-ID')
      : 'Belum pernah';

    $('#org-name-input').value = state.orgName || '';

    // PIN UI
    const pinActive = Boolean(state.pinHash);
    $('#pin-status-badge').textContent = pinActive ? 'Aktif' : 'Nonaktif';
    $('#pin-status-badge').className = pinActive ? 'pill pill-ok' : 'pill pill-muted';
    $('#btn-disable-pin').classList.toggle('hidden', !pinActive);
    $('#btn-lock-now').classList.toggle('hidden', !pinActive);

    // File System Access API box (Chrome / Edge Desktop)
    if (typeof window.showSaveFilePicker === 'function') {
      $('#fs-api-box').classList.remove('hidden');
      updateLinkedFileUI();
    }
  }

  function updateLinkedFileUI() {
    const badge = $('#fs-linked-badge');
    const quickBtn = $('#btn-quick-save-linked');
    const unlinkBtn = $('#btn-unlink-backup-file');

    if (state.linkedFileHandle) {
      badge.textContent = `Tertaut: ${state.linkedFileHandle.name}`;
      badge.className = 'pill pill-ok';
      quickBtn.classList.remove('hidden');
      unlinkBtn.classList.remove('hidden');
    } else {
      badge.textContent = 'Belum ditautkan';
      badge.className = 'pill pill-muted';
      quickBtn.classList.add('hidden');
      unlinkBtn.classList.add('hidden');
    }
  }

  async function handleDownloadBackupJson() {
    const payload = await AbsensiDB.exportBackupData();
    const json = JSON.stringify(payload, null, 2);
    const filename = `backup-absensi-${toLocalIsoDate(new Date())}.json`;
    triggerDownload(new Blob([json], { type: 'application/json' }), filename);

    state.lastBackupAt = new Date().toISOString();
    await AbsensiDB.setMeta('lastBackupAt', state.lastBackupAt);
    updateBackupReminder();
    refreshSettingsInfo();
    showToast(`Backup disimpan: ${filename}`, 'ok');
  }

  async function handleLinkLocalBackupFile() {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: 'backup-absensi-lokal.json',
        types: [
          {
            description: 'File Backup JSON',
            accept: { 'application/json': ['.json'] }
          }
        ]
      });
      await writeBackupToHandle(handle);
      state.linkedFileHandle = handle;
      await AbsensiDB.setMeta('backupFileHandle', handle);
      updateLinkedFileUI();
      showToast(`Tertaut & tersimpan ke ${handle.name}`, 'ok');
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      console.error(err);
      showToast('Gagal menautkan file lokal: ' + err.message, 'error');
    }
  }

  async function writeBackupToHandle(handle) {
    if (handle.queryPermission) {
      let perm = await handle.queryPermission({ mode: 'readwrite' });
      if (perm !== 'granted') {
        perm = await handle.requestPermission({ mode: 'readwrite' });
      }
      if (perm !== 'granted') {
        throw new Error('Izin menulis ke file lokal ditolak.');
      }
    }

    const payload = await AbsensiDB.exportBackupData();
    const writable = await handle.createWritable();
    await writable.write(JSON.stringify(payload, null, 2));
    await writable.close();

    state.lastBackupAt = new Date().toISOString();
    await AbsensiDB.setMeta('lastBackupAt', state.lastBackupAt);
    updateBackupReminder();
    refreshSettingsInfo();
  }

  async function handleQuickSaveLinkedFile() {
    if (!state.linkedFileHandle) return;
    try {
      await writeBackupToHandle(state.linkedFileHandle);
      showToast(`Backup cepat tersimpan ke ${state.linkedFileHandle.name}`, 'ok');
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      showToast('Gagal menyimpan ke file tertaut: ' + err.message, 'error');
    }
  }

  async function handleUnlinkLocalBackupFile() {
    state.linkedFileHandle = null;
    await AbsensiDB.setMeta('backupFileHandle', null);
    updateLinkedFileUI();
    showToast('Tautan file backup lokal diputuskan.');
  }

  // ---- PIN Lock Screen ----
  function lockApp() {
    if (!state.pinHash) return;
    $('#unlock-pin-input').value = '';
    $('#unlock-error').classList.add('hidden');
    $('#lock-screen').classList.remove('hidden');
    setTimeout(() => $('#unlock-pin-input').focus(), 40);
  }

  // =========================================================================
  // EVENT BINDINGS & INITIALIZATION
  // =========================================================================
  async function reloadEmployees() {
    state.employees = await AbsensiDB.getAllEmployees();
    updateBackupReminder();
  }

  function updateOrgHeader() {
    const sub = $('#header-org-subtitle');
    sub.textContent = state.orgName || DEFAULT_ORG_NAME;
  }

  function bindEvents() {
    // Navigation tabs
    $$('.nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Online / Offline
    window.addEventListener('online', updateNetworkBadge);
    window.addEventListener('offline', updateNetworkBadge);

    // Date navigation (Dashboard & Input Kehadiran synced)
    $('#attendance-date').addEventListener('change', (e) => {
      if (!e.target.value) return;
      state.selectedDate = e.target.value;
      loadDayAttendance();
    });
    $('#btn-prev-day').addEventListener('click', () => {
      state.selectedDate = addDays(state.selectedDate, -1);
      loadDayAttendance();
    });
    $('#btn-next-day').addEventListener('click', () => {
      state.selectedDate = addDays(state.selectedDate, 1);
      loadDayAttendance();
    });
    $('#btn-today').addEventListener('click', () => {
      state.selectedDate = toLocalIsoDate(new Date());
      loadDayAttendance();
    });

    $('#input-attendance-date').addEventListener('change', (e) => {
      if (!e.target.value) return;
      state.selectedDate = e.target.value;
      loadDayAttendance();
    });
    $('#btn-input-prev-day').addEventListener('click', () => {
      state.selectedDate = addDays(state.selectedDate, -1);
      loadDayAttendance();
    });
    $('#btn-input-next-day').addEventListener('click', () => {
      state.selectedDate = addDays(state.selectedDate, 1);
      loadDayAttendance();
    });
    $('#btn-input-today').addEventListener('click', () => {
      state.selectedDate = toLocalIsoDate(new Date());
      loadDayAttendance();
    });

    $('#absensi-search').addEventListener('input', renderAbsensiTable);
    $('#btn-goto-input').addEventListener('click', () => switchTab('input'));
    $('#btn-clear-day').addEventListener('click', handleClearDay);
    $('#btn-goto-karyawan').addEventListener('click', () => {
      switchTab('karyawan');
      openEmployeeModal();
    });
    $('#btn-input-goto-karyawan').addEventListener('click', () => {
      switchTab('karyawan');
      openEmployeeModal();
    });

    // Attendance entry form (select employee -> shift -> status -> save)
    $('#entry-employee').addEventListener('change', syncEntryFormFromSelectedEmployee);

    $$('[data-pick-shift]').forEach((btn) => {
      btn.addEventListener('click', () => setEntryShift(btn.dataset.pickShift));
    });

    $$('[data-pick-status]').forEach((btn) => {
      btn.addEventListener('click', () => setEntryStatus(btn.dataset.pickStatus));
    });

    $('#attendance-entry-form').addEventListener('submit', handleSaveAttendanceForm);

    $$('[data-att-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.attFilter = btn.dataset.attFilter;
        $$('[data-att-filter]').forEach((b) => b.classList.toggle('active', b === btn));
        renderAbsensiTable();
      });
    });

    // Attendance table delegated actions (edit / pick / delete)
    $('#absensi-tbody').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-att-action]');
      if (!btn) return;
      const action = btn.dataset.attAction;
      const empId = Number(btn.dataset.id);

      if (action === 'edit' || action === 'pick') {
        state.currentTab = 'input';
        $$('.nav-tab').forEach((b) => {
          const isActive = b.dataset.tab === 'input';
          b.classList.toggle('active', isActive);
          b.setAttribute('aria-selected', isActive ? 'true' : 'false');
        });
        $$('.tab-panel').forEach((panel) => {
          panel.classList.toggle('active', panel.id === 'tab-input');
        });
        await loadDayAttendance(String(empId));
        window.scrollTo({ top: 0, behavior: 'smooth' });
        $('#btn-save-attendance').focus();
      } else if (action === 'delete') {
        await AbsensiDB.setAttendance({
          employeeId: empId,
          date: state.selectedDate,
          status: '',
          note: ''
        });
        state.dayAttendance.delete(empId);
        populateEmployeeDropdown('');
        renderAbsensiTable();
        showToast('Catatan kehadiran dihapus.');
      }
    });

    // Tab 2: Employees
    $('#emp-search').addEventListener('input', renderEmployeesTable);
    $$('[data-emp-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.empFilter = btn.dataset.empFilter;
        $$('[data-emp-filter]').forEach((b) => b.classList.toggle('active', b === btn));
        renderEmployeesTable();
      });
    });

    $('#btn-open-add-emp').addEventListener('click', () => openEmployeeModal());

    $('#emp-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = $('#emp-id').value;
      const name = $('#emp-name').value.trim();
      const role = $('#emp-role').value.trim();
      if (!name) return;

      if (id) {
        await AbsensiDB.updateEmployee(Number(id), { name, role });
        showToast('Data karyawan diperbarui.', 'ok');
      } else {
        await AbsensiDB.addEmployee({ nip: '', name, role });
        showToast(`Karyawan "${name}" ditambahkan.`, 'ok');
      }

      $('#emp-modal').classList.add('hidden');
      await reloadEmployees();
      renderEmployeesTable();
    });

    $('#emp-tbody').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-emp-action]');
      if (!btn) return;
      const action = btn.dataset.empAction;
      const empId = Number(btn.dataset.id);
      const emp = state.employees.find((x) => x.id === empId);
      if (!emp) return;

      if (action === 'edit') {
        openEmployeeModal(emp);
      } else if (action === 'archive') {
        const ok = await showConfirm(
          'Arsipkan Karyawan?',
          `"${emp.name}" tidak akan muncul di input absensi harian, namun riwayat absensi sebelumnya tetap utuh di laporan Excel.`,
          'Ya, Arsipkan',
          false
        );
        if (!ok) return;
        await AbsensiDB.updateEmployee(empId, { isActive: false });
        await reloadEmployees();
        renderEmployeesTable();
        showToast(`"${emp.name}" dipindahkan ke arsip.`);
      } else if (action === 'restore') {
        await AbsensiDB.updateEmployee(empId, { isActive: true });
        await reloadEmployees();
        renderEmployeesTable();
        showToast(`"${emp.name}" diaktifkan kembali.`, 'ok');
      } else if (action === 'delete') {
        const ok = await showConfirm(
          'Hapus Permanen?',
          `Hapus "${emp.name}" beserta SELURUH riwayat absensinya secara permanen? Tindakan ini tidak bisa dibatalkan.`,
          'Hapus Permanen',
          true
        );
        if (!ok) return;
        await AbsensiDB.deleteEmployeePermanent(empId);
        await reloadEmployees();
        renderEmployeesTable();
        showToast(`"${emp.name}" dihapus permanen.`);
      }
    });

    // Bulk import modal
    $('#btn-open-import').addEventListener('click', () => {
      $('#import-csv-file').value = '';
      $('#import-textarea').value = '';
      $('#import-count-preview').textContent = '0 karyawan siap diimpor';
      $('#import-modal').classList.remove('hidden');
    });

    $('#import-csv-file').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const text = await file.text();
      $('#import-textarea').value = text;
      const parsed = parseBulkEmployeeText(text);
      $('#import-count-preview').textContent = `${parsed.length} karyawan siap diimpor`;
    });

    $('#import-textarea').addEventListener('input', (e) => {
      const parsed = parseBulkEmployeeText(e.target.value);
      $('#import-count-preview').textContent = `${parsed.length} karyawan siap diimpor`;
    });

    $('#btn-run-import').addEventListener('click', async () => {
      const parsed = parseBulkEmployeeText($('#import-textarea').value);
      if (parsed.length === 0) {
        showToast('Tidak ada data karyawan yang valid untuk diimpor.', 'error');
        return;
      }
      for (const item of parsed) {
        await AbsensiDB.addEmployee(item);
      }
      $('#import-modal').classList.add('hidden');
      await reloadEmployees();
      renderEmployeesTable();
      showToast(`${parsed.length} karyawan berhasil diimpor.`, 'ok');
    });

    // Modal close buttons
    $$('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        $(`#${btn.dataset.closeModal}`).classList.add('hidden');
      });
    });

    // Tab 3: Report controls
    $$('[data-report-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.reportMode = btn.dataset.reportMode;
        $$('[data-report-mode]').forEach((b) => b.classList.toggle('active', b === btn));
        $('#report-month-panel').classList.toggle('hidden', state.reportMode !== 'month');
        $('#report-range-panel').classList.toggle('hidden', state.reportMode !== 'range');
        renderReportPreview();
      });
    });

    $('#report-month').addEventListener('change', renderReportPreview);
    $('#report-year').addEventListener('change', renderReportPreview);
    $('#report-start').addEventListener('change', renderReportPreview);
    $('#report-end').addEventListener('change', renderReportPreview);
    $('#report-include-archived').addEventListener('change', renderReportPreview);

    $('#btn-preset-31').addEventListener('click', () => {
      const today = toLocalIsoDate(new Date());
      $('#report-start').value = addDays(today, -30);
      $('#report-end').value = today;
      renderReportPreview();
    });

    $('#btn-preset-cutoff').addEventListener('click', () => {
      const now = new Date();
      const y = now.getFullYear();
      const m = now.getMonth(); // 0-based
      const start = new Date(y, m - 1, 26);
      const end = new Date(y, m, 25);
      // Ensure <= 31 days
      const list = getDateList(toLocalIsoDate(start), toLocalIsoDate(end));
      if (list.length > 31) {
        start.setDate(start.getDate() + (list.length - 31));
      }
      $('#report-start').value = toLocalIsoDate(start);
      $('#report-end').value = toLocalIsoDate(end);
      renderReportPreview();
    });

    $('#btn-download-xlsx').addEventListener('click', handleDownloadExcel);

    // Tab 4: Backup & Restore
    $('#btn-download-backup').addEventListener('click', handleDownloadBackupJson);
    $('#btn-link-backup-file').addEventListener('click', handleLinkLocalBackupFile);
    $('#btn-quick-save-linked').addEventListener('click', handleQuickSaveLinkedFile);
    $('#btn-unlink-backup-file').addEventListener('click', handleUnlinkLocalBackupFile);

    $('#restore-file-input').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const data = JSON.parse(text);
        if (!data || !Array.isArray(data.employees) || !Array.isArray(data.attendance)) {
          throw new Error('Struktur file JSON bukan backup Absensi Lokal yang valid.');
        }
        state.pendingRestoreData = data;
        const exported = data.exportedAt
          ? new Date(data.exportedAt).toLocaleString('id-ID')
          : 'tidak diketahui';
        $('#restore-preview-text').innerHTML =
          `Siap dipulihkan: <strong>${data.employees.length} karyawan</strong> dan ` +
          `<strong>${data.attendance.length} catatan absensi</strong> (waktu backup: ${escapeHtml(exported)}).`;
        $('#restore-preview').classList.remove('hidden');
      } catch (err) {
        state.pendingRestoreData = null;
        $('#restore-preview').classList.add('hidden');
        showToast('File backup tidak valid: ' + err.message, 'error');
      }
    });

    $('#btn-cancel-restore').addEventListener('click', () => {
      state.pendingRestoreData = null;
      $('#restore-file-input').value = '';
      $('#restore-preview').classList.add('hidden');
    });

    $('#btn-execute-restore').addEventListener('click', async () => {
      if (!state.pendingRestoreData) return;
      const modeInput = $('input[name="restore-mode"]:checked');
      const mode = modeInput ? modeInput.value : 'replace';

      if (mode === 'replace') {
        const ok = await showConfirm(
          'Timpa Semua Data?',
          'Seluruh data karyawan dan absensi yang ada saat ini akan digantikan oleh data dari file backup.',
          'Ya, Pulihkan Data',
          true
        );
        if (!ok) return;
      }

      try {
        const res = await AbsensiDB.restoreBackupData(state.pendingRestoreData, mode);
        state.pendingRestoreData = null;
        $('#restore-file-input').value = '';
        $('#restore-preview').classList.add('hidden');
        state.orgName = (await AbsensiDB.getMeta('orgName', '')) || DEFAULT_ORG_NAME;
        updateOrgHeader();
        await reloadEmployees();
        await loadDayAttendance();
        await refreshSettingsInfo();
        showToast(
          `Restore berhasil (${res.employeesCount} karyawan, ${res.attendanceCount} absen).`,
          'ok'
        );
      } catch (err) {
        showToast('Gagal melakukan restore: ' + err.message, 'error');
      }
    });

    // Org Name
    $('#org-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      state.orgName = $('#org-name-input').value.trim() || DEFAULT_ORG_NAME;
      await AbsensiDB.setMeta('orgName', state.orgName);
      updateOrgHeader();
      showToast('Sukses disimpan', 'ok');
    });

    // PIN Settings
    $('#pin-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const p1 = $('#pin-new').value.trim();
      const p2 = $('#pin-confirm').value.trim();
      if (!/^\d{4,8}$/.test(p1)) {
        showToast('PIN harus terdiri dari 4 hingga 8 angka.', 'error');
        return;
      }
      if (p1 !== p2) {
        showToast('Konfirmasi PIN tidak cocok.', 'error');
        return;
      }
      state.pinHash = await hashPin(p1);
      await AbsensiDB.setMeta('pinHash', state.pinHash);
      $('#pin-new').value = '';
      $('#pin-confirm').value = '';
      refreshSettingsInfo();
      showToast('PIN lokal berhasil diaktifkan.', 'ok');
    });

    $('#btn-disable-pin').addEventListener('click', async () => {
      const ok = await showConfirm(
        'Matikan PIN Lokal?',
        'Aplikasi tidak lagi meminta PIN saat dibuka di perangkat ini.',
        'Matikan PIN',
        false
      );
      if (!ok) return;
      state.pinHash = null;
      await AbsensiDB.setMeta('pinHash', null);
      refreshSettingsInfo();
      showToast('PIN lokal dinonaktifkan.');
    });

    $('#btn-lock-now').addEventListener('click', lockApp);

    $('#unlock-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const entered = $('#unlock-pin-input').value.trim();
      const hashed = await hashPin(entered);
      if (hashed === state.pinHash) {
        $('#lock-screen').classList.add('hidden');
        $('#unlock-pin-input').value = '';
        $('#unlock-error').classList.add('hidden');
      } else {
        $('#unlock-error').classList.remove('hidden');
        $('#unlock-pin-input').select();
      }
    });

    // PWA Install Prompt
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      $('#btn-install-topbar').classList.remove('hidden');
      $('#btn-install-settings').classList.remove('hidden');
    });

    const triggerInstall = async () => {
      if (!state.deferredInstallPrompt) return;
      state.deferredInstallPrompt.prompt();
      const { outcome } = await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      $('#btn-install-topbar').classList.add('hidden');
      $('#btn-install-settings').classList.add('hidden');
      if (outcome === 'accepted') {
        showToast('Aplikasi dipasang ke perangkat Anda!', 'ok');
      }
    };

    $('#btn-install-topbar').addEventListener('click', triggerInstall);
    $('#btn-install-settings').addEventListener('click', triggerInstall);

    window.addEventListener('appinstalled', () => {
      $('#btn-install-topbar').classList.add('hidden');
      $('#btn-install-settings').classList.add('hidden');
      $('#pwa-install-hint').textContent = 'Aplikasi sudah terpasang di perangkat ini dan siap dipakai 100% offline.';
    });
  }

  // ---- Service Worker Registration ----
  function registerServiceWorker() {
    if ('serviceWorker' in navigator) {
      const hadController = Boolean(navigator.serviceWorker.controller);
      let refreshing = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (hadController && !refreshing) {
          refreshing = true;
          window.location.reload();
        }
      });
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch((err) => {
          console.warn('Service Worker gagal terdaftar:', err);
        });
      });
    }
  }

  // ---- Bootstrap ----
  async function init() {
    await AbsensiDB.open();
    const [orgName, pinHash, lastBackupAt, linkedHandle] = await Promise.all([
      AbsensiDB.getMeta('orgName', ''),
      AbsensiDB.getMeta('pinHash', null),
      AbsensiDB.getMeta('lastBackupAt', null),
      AbsensiDB.getMeta('backupFileHandle', null)
    ]);

    state.orgName = orgName || DEFAULT_ORG_NAME;
    state.pinHash = pinHash || null;
    state.lastBackupAt = lastBackupAt || null;
    state.linkedFileHandle = linkedHandle || null;

    updateOrgHeader();
    updateNetworkBadge();
    initReportControls();
    bindEvents();
    registerServiceWorker();

    await reloadEmployees();
    await loadDayAttendance();
    await refreshSettingsInfo();

    if (state.pinHash) {
      lockApp();
    }
  }

  init().catch((err) => {
    console.error('Gagal menginisialisasi aplikasi:', err);
    showToast('Terjadi kesalahan saat memuat database lokal.', 'error');
  });
})();
