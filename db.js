/**
 * db.js — IndexedDB local storage wrapper for Absensi Lokal PWA
 * Stores employees, attendance logs, app metadata, and optional FileSystemFileHandle
 * 100% local to this browser/computer — zero server communication.
 */

const DB_NAME = 'AbsensiLokalDB';
const DB_VERSION = 1;

const AbsensiDB = (() => {
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (event) => {
        const db = event.target.result;

        if (!db.objectStoreNames.contains('employees')) {
          const empStore = db.createObjectStore('employees', {
            keyPath: 'id',
            autoIncrement: true
          });
          empStore.createIndex('nip', 'nip', { unique: false });
          empStore.createIndex('isActive', 'isActive', { unique: false });
        }

        if (!db.objectStoreNames.contains('attendance')) {
          const attStore = db.createObjectStore('attendance', {
            keyPath: 'key' // `${employeeId}_${date}`
          });
          attStore.createIndex('date', 'date', { unique: false });
          attStore.createIndex('employeeId', 'employeeId', { unique: false });
        }

        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function runTx(storeNames, mode, fn) {
    return open().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(storeNames, mode);
          let result;
          tx.oncomplete = () => resolve(result);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('Transaksi dibatalkan'));
          try {
            const stores = Array.isArray(storeNames)
              ? storeNames.map((n) => tx.objectStore(n))
              : tx.objectStore(storeNames);
            const maybeReq = fn(stores, tx);
            if (maybeReq && typeof maybeReq === 'object' && 'onsuccess' in maybeReq) {
              maybeReq.onsuccess = () => {
                result = maybeReq.result;
              };
            } else {
              result = maybeReq;
            }
          } catch (err) {
            tx.abort();
            reject(err);
          }
        })
    );
  }

  // ---- Role Ordering: OPERATOR -> CLEANING SERVICE -> SECURITY -> Others ----
  function getRoleRank(role) {
    const r = String(role || '').trim().toUpperCase().replace(/\s+/g, ' ');
    if (!r) return 5;
    if (r.includes('OPERATOR')) return 1;
    if (r.includes('CLEANING') || r === 'CS' || r === 'OB') return 2;
    if (r.includes('SECURITY') || r.includes('SEKURITI') || r.includes('SATPAM')) return 3;
    return 4;
  }

  // ---- Employees ----
  async function getAllEmployees() {
    const list = await runTx('employees', 'readonly', (store) => store.getAll());
    return (list || []).sort((a, b) => {
      const rankDiff = getRoleRank(a.role) - getRoleRank(b.role);
      if (rankDiff !== 0) return rankDiff;
      return (Number(a.id) || 0) - (Number(b.id) || 0);
    });
  }

  let lastGeneratedId = 0;
  function generateEmployeeId() {
    const base = Date.now() * 10 + Math.floor(Math.random() * 10);
    lastGeneratedId = base > lastGeneratedId ? base : lastGeneratedId + 1;
    return lastGeneratedId;
  }

  async function addEmployee({ id, nip, name, role, isActive, createdAt, updatedAt }) {
    const now = new Date().toISOString();
    const numericId = Number.isFinite(Number(id)) && Number(id) > 0
      ? Number(id)
      : generateEmployeeId();
    const record = {
      id: numericId,
      nip: (nip || '').trim(),
      name: (name || '').trim(),
      role: (role || '').trim(),
      isActive: isActive !== false,
      createdAt: createdAt || now,
      updatedAt: updatedAt || now
    };
    await runTx('employees', 'readwrite', (store) => store.put(record));
    return record;
  }

  async function updateEmployee(id, { nip, name, role, isActive }) {
    return open().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction('employees', 'readwrite');
          const store = tx.objectStore('employees');
          const getReq = store.get(Number(id));
          getReq.onsuccess = () => {
            const existing = getReq.result;
            if (!existing) {
              reject(new Error('Karyawan tidak ditemukan'));
              return;
            }
            const updated = {
              ...existing,
              nip: nip !== undefined ? String(nip).trim() : existing.nip,
              name: name !== undefined ? String(name).trim() : existing.name,
              role: role !== undefined ? String(role).trim() : existing.role,
              isActive: isActive !== undefined ? Boolean(isActive) : existing.isActive,
              updatedAt: new Date().toISOString()
            };
            store.put(updated);
            tx.oncomplete = () => resolve(updated);
          };
          getReq.onerror = () => reject(getReq.error);
          tx.onerror = () => reject(tx.error);
        })
    );
  }

  async function deleteEmployeePermanent(id) {
    const empId = Number(id);
    return open().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(['employees', 'attendance'], 'readwrite');
          tx.objectStore('employees').delete(empId);
          const attStore = tx.objectStore('attendance');
          const idx = attStore.index('employeeId');
          const cursorReq = idx.openCursor(IDBKeyRange.only(empId));
          cursorReq.onsuccess = (e) => {
            const cursor = e.target.result;
            if (cursor) {
              cursor.delete();
              cursor.continue();
            }
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        })
    );
  }

  // ---- Attendance ----
  async function getAttendanceByDate(dateStr) {
    return open().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction('attendance', 'readonly');
          const idx = tx.objectStore('attendance').index('date');
          const req = idx.getAll(IDBKeyRange.only(dateStr));
          req.onsuccess = () => resolve(req.result || []);
          req.onerror = () => reject(req.error);
        })
    );
  }

  async function getAttendanceByRange(startDate, endDate) {
    return open().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction('attendance', 'readonly');
          const idx = tx.objectStore('attendance').index('date');
          const req = idx.getAll(IDBKeyRange.bound(startDate, endDate));
          req.onsuccess = () => resolve(req.result || []);
          req.onerror = () => reject(req.error);
        })
    );
  }

  async function getAllAttendance() {
    const list = await runTx('attendance', 'readonly', (store) => store.getAll());
    return list || [];
  }

  async function setAttendance({ employeeId, date, status, shift, note }) {
    const empId = Number(employeeId);
    const key = `${empId}_${date}`;
    const cleanStatus = status || '';
    const cleanShift = ['1', '2', '3'].includes(String(shift || '')) ? String(shift) : '';
    const cleanNote = (note || '').trim();

    if (!cleanStatus && !cleanNote) {
      return runTx('attendance', 'readwrite', (store) => store.delete(key));
    }

    const record = {
      key,
      employeeId: empId,
      date,
      status: cleanStatus,
      shift: cleanShift,
      note: cleanNote,
      updatedAt: new Date().toISOString()
    };
    await runTx('attendance', 'readwrite', (store) => store.put(record));
    return record;
  }

  async function setAttendanceBulk(records) {
    return open().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction('attendance', 'readwrite');
          const store = tx.objectStore('attendance');
          const now = new Date().toISOString();
          for (const rec of records) {
            const empId = Number(rec.employeeId);
            const key = `${empId}_${rec.date}`;
            const cleanShift = ['1', '2', '3'].includes(String(rec.shift || '')) ? String(rec.shift) : '';
            if (!rec.status && !(rec.note || '').trim()) {
              store.delete(key);
            } else {
              store.put({
                key,
                employeeId: empId,
                date: rec.date,
                status: rec.status || '',
                shift: cleanShift,
                note: (rec.note || '').trim(),
                updatedAt: now
              });
            }
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        })
    );
  }

  // ---- Meta ----
  async function getMeta(key, defaultValue = null) {
    const rec = await runTx('meta', 'readonly', (store) => store.get(key));
    return rec ? rec.value : defaultValue;
  }

  async function setMeta(key, value) {
    if (value === null || value === undefined) {
      return runTx('meta', 'readwrite', (store) => store.delete(key));
    }
    return runTx('meta', 'readwrite', (store) => store.put({ key, value }));
  }

  // ---- Backup & Restore ----
  async function exportBackupData() {
    const [employees, attendance, orgName] = await Promise.all([
      getAllEmployees(),
      getAllAttendance(),
      getMeta('orgName', '')
    ]);
    return {
      app: 'AbsensiLokalPWA',
      version: 1,
      exportedAt: new Date().toISOString(),
      orgName: orgName || '',
      employees,
      attendance
    };
  }

  async function restoreBackupData(data, mode = 'replace') {
    if (!data || !Array.isArray(data.employees) || !Array.isArray(data.attendance)) {
      throw new Error('Format file backup tidak valid.');
    }

    // Validate & sanitize incoming records
    const validEmployees = data.employees
      .filter((e) => e && typeof e.name === 'string' && e.name.trim())
      .map((e) => ({
        id: Number(e.id),
        nip: String(e.nip || '').trim(),
        name: String(e.name).trim(),
        role: String(e.role || '').trim(),
        isActive: e.isActive !== false,
        createdAt: e.createdAt || new Date().toISOString(),
        updatedAt: e.updatedAt || new Date().toISOString()
      }))
      .filter((e) => Number.isFinite(e.id) && e.id > 0);

    const validAttendance = data.attendance
      .filter((a) => a && Number.isFinite(Number(a.employeeId)) && /^\d{4}-\d{2}-\d{2}$/.test(a.date))
      .map((a) => {
        const empId = Number(a.employeeId);
        const sh = String(a.shift || '');
        return {
          key: `${empId}_${a.date}`,
          employeeId: empId,
          date: a.date,
          status: ['H', 'I', 'S', 'A', ''].includes(a.status) ? a.status : '',
          shift: ['1', '2', '3'].includes(sh) ? sh : '',
          note: String(a.note || '').trim(),
          updatedAt: a.updatedAt || new Date().toISOString()
        };
      });

    return open().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(['employees', 'attendance', 'meta'], 'readwrite');
          const empStore = tx.objectStore('employees');
          const attStore = tx.objectStore('attendance');
          const metaStore = tx.objectStore('meta');

          if (mode === 'replace') {
            empStore.clear();
            attStore.clear();
          }

          for (const emp of validEmployees) {
            empStore.put(emp);
          }
          for (const att of validAttendance) {
            attStore.put(att);
          }
          if (typeof data.orgName === 'string' && data.orgName.trim()) {
            metaStore.put({ key: 'orgName', value: data.orgName.trim() });
          }

          tx.oncomplete = () =>
            resolve({
              employeesCount: validEmployees.length,
              attendanceCount: validAttendance.length
            });
          tx.onerror = () => reject(tx.error);
        })
    );
  }

  async function replaceEmployeesFromCloud(employees) {
    return open().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction('employees', 'readwrite');
          const store = tx.objectStore('employees');
          store.clear();
          for (const e of employees) {
            if (!e || !Number.isFinite(Number(e.id)) || Number(e.id) <= 0 || !e.name) continue;
            store.put({
              id: Number(e.id),
              nip: String(e.nip || '').trim(),
              name: String(e.name).trim(),
              role: String(e.role || '').trim(),
              isActive: e.isActive !== false,
              createdAt: e.createdAt || new Date().toISOString(),
              updatedAt: e.updatedAt || new Date().toISOString()
            });
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        })
    );
  }

  async function replaceAttendanceFromCloud(records) {
    return open().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction('attendance', 'readwrite');
          const store = tx.objectStore('attendance');
          store.clear();
          for (const a of records) {
            const empId = Number(a && a.employeeId);
            if (!a || !Number.isFinite(empId) || empId <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(a.date || '')) continue;
            const sh = String(a.shift || '');
            store.put({
              key: `${empId}_${a.date}`,
              employeeId: empId,
              date: a.date,
              status: ['H', 'I', 'S', 'A', ''].includes(a.status) ? a.status : '',
              shift: ['1', '2', '3'].includes(sh) ? sh : '',
              note: String(a.note || '').trim(),
              updatedAt: a.updatedAt || new Date().toISOString()
            });
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        })
    );
  }

  return {
    open,
    generateEmployeeId,
    getAllEmployees,
    addEmployee,
    updateEmployee,
    deleteEmployeePermanent,
    getAttendanceByDate,
    getAttendanceByRange,
    getAllAttendance,
    setAttendance,
    setAttendanceBulk,
    getMeta,
    setMeta,
    exportBackupData,
    restoreBackupData,
    replaceEmployeesFromCloud,
    replaceAttendanceFromCloud
  };
})();
