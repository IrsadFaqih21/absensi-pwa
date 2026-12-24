/**
 * firebase-sync.js — Real-time Cloud Sync (Firebase Auth + Cloud Firestore)
 * Syncs AbsensiKu between Laptop and Phone (HP) with offline persistence.
 * Loaded dynamically from official Firebase Modular Web SDK CDN so the app
 * continues working 100% offline even if CDN scripts are not yet cached.
 */

const FIREBASE_SDK_VERSION = '11.6.0';
const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyAEFQAZ4SdyBqTEWFSOsjuNNL-aIuHEUWc',
  authDomain: 'absensiku-spbu-415.firebaseapp.com',
  projectId: 'absensiku-spbu-415',
  storageBucket: 'absensiku-spbu-415.firebasestorage.app',
  messagingSenderId: '63956656974',
  appId: '1:63956656974:web:c4f0d75ca21f0b9bc5f41f'
};

// Standard '(default)' Firestore database (can be updated if a named database is used)
const FIRESTORE_DATABASE_ID = '(default)';

window.FirebaseSync = (() => {
  let sdk = null;
  let app = null;
  let auth = null;
  let db = null;
  let currentUser = null;
  let unsubscribers = [];
  let initialized = false;
  let syncReady = false;
  let syncStatus = 'disconnected'; // 'disconnected' | 'connecting' | 'synced' | 'offline' | 'error'
  let callbacks = {
    onAuthChange: () => {},
    onStatusChange: () => {},
    onRemoteData: () => {},
    onConflictPrompt: async () => 'use_cloud',
    onToast: () => {}
  };

  function setStatus(status, detail = '') {
    syncStatus = status;
    try {
      callbacks.onStatusChange(status, detail);
    } catch (e) {
      console.warn('onStatusChange error:', e);
    }
  }

  function translateFirebaseError(err) {
    const code = (err && err.code) || '';
    switch (code) {
      case 'auth/invalid-email':
        return 'Format email tidak valid.';
      case 'auth/user-not-found':
      case 'auth/wrong-password':
      case 'auth/invalid-credential':
        return 'Email atau password salah. Pastikan akun sudah didaftarkan terlebih dahulu.';
      case 'auth/email-already-in-use':
        return 'Email ini sudah terdaftar. Silakan gunakan tombol "Masuk" untuk login.';
      case 'auth/weak-password':
        return 'Password terlalu pendek (minimal 6 karakter).';
      case 'auth/too-many-requests':
        return 'Terlalu banyak percobaan gagal. Coba lagi beberapa menit lagi.';
      case 'auth/network-request-failed':
        return 'Tidak ada koneksi internet. Sambungkan internet untuk masuk ke Cloud.';
      case 'auth/operation-not-allowed':
        return 'Login Email & Password belum aktif di Firebase Console.';
      case 'permission-denied':
        return 'Akses database ditolak oleh aturan keamanan Firestore.';
      case 'unavailable':
        return 'Server Firebase sedang tidak dapat dijangkau (mode offline).';
      default:
        return (err && err.message) || 'Terjadi kesalahan sinkronisasi Firebase.';
    }
  }

  async function loadSdk() {
    if (sdk) return sdk;
    const base = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}`;
    const [appMod, authMod, fsMod] = await Promise.all([
      import(`${base}/firebase-app.js`),
      import(`${base}/firebase-auth.js`),
      import(`${base}/firebase-firestore.js`)
    ]);
    sdk = { ...appMod, ...authMod, ...fsMod };
    return sdk;
  }

  function clearListeners() {
    for (const unsub of unsubscribers) {
      try {
        unsub();
      } catch (_) {}
    }
    unsubscribers = [];
    syncReady = false;
  }

  function userDocRef(uid, ...segments) {
    return sdk.doc(db, 'users', uid, ...segments);
  }

  function userColRef(uid, colName) {
    return sdk.collection(db, 'users', uid, colName);
  }

  function sanitizeEmployeeForCloud(emp) {
    const now = new Date().toISOString();
    const id = Number(emp.id);
    return {
      id,
      nip: String(emp.nip || '').trim().slice(0, 40),
      name: String(emp.name || '').trim().slice(0, 100),
      role: String(emp.role || '').trim().slice(0, 80),
      isActive: emp.isActive !== false,
      createdAt: String(emp.createdAt || now).slice(0, 40),
      updatedAt: String(emp.updatedAt || now).slice(0, 40)
    };
  }

  function sanitizeAttendanceForCloud(rec) {
    const now = new Date().toISOString();
    const empId = Number(rec.employeeId);
    const date = String(rec.date || '').trim();
    const key = `${empId}_${date}`;
    const st = ['H', 'I', 'S', 'A', ''].includes(rec.status) ? rec.status : '';
    const sh = ['1', '2', '3'].includes(String(rec.shift || '')) ? String(rec.shift) : '';
    return {
      key,
      employeeId: empId,
      date,
      status: st,
      shift: sh,
      note: String(rec.note || '').trim().slice(0, 200),
      updatedAt: String(rec.updatedAt || now).slice(0, 40)
    };
  }

  async function commitOpsInChunks(ops, chunkSize = 400) {
    for (let i = 0; i < ops.length; i += chunkSize) {
      const batch = sdk.writeBatch(db);
      const slice = ops.slice(i, i + chunkSize);
      for (const op of slice) {
        if (op.type === 'set') {
          batch.set(op.ref, op.data);
        } else if (op.type === 'delete') {
          batch.delete(op.ref);
        }
      }
      await batch.commit();
    }
  }

  async function uploadLocalDatasetToCloud(uid, employees, attendance, orgName, clearExtraCloud = false) {
    const ops = [];

    if (clearExtraCloud) {
      const [existingEmps, existingAtts] = await Promise.all([
        sdk.getDocs(userColRef(uid, 'employees')),
        sdk.getDocs(userColRef(uid, 'attendance'))
      ]);
      const keepEmpIds = new Set(employees.map((e) => String(e.id)));
      const keepAttKeys = new Set(attendance.map((a) => `${Number(a.employeeId)}_${a.date}`));

      existingEmps.forEach((d) => {
        if (!keepEmpIds.has(d.id)) {
          ops.push({ type: 'delete', ref: d.ref });
        }
      });
      existingAtts.forEach((d) => {
        if (!keepAttKeys.has(d.id)) {
          ops.push({ type: 'delete', ref: d.ref });
        }
      });
    }

    for (const emp of employees) {
      if (!emp || !Number.isFinite(Number(emp.id)) || Number(emp.id) <= 0 || !String(emp.name || '').trim()) {
        continue;
      }
      const clean = sanitizeEmployeeForCloud(emp);
      ops.push({
        type: 'set',
        ref: userDocRef(uid, 'employees', String(clean.id)),
        data: clean
      });
    }

    for (const att of attendance) {
      const empId = Number(att && att.employeeId);
      if (!att || !Number.isFinite(empId) || empId <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(att.date || '')) {
        continue;
      }
      if (!att.status && !String(att.note || '').trim()) continue;
      const clean = sanitizeAttendanceForCloud(att);
      ops.push({
        type: 'set',
        ref: userDocRef(uid, 'attendance', clean.key),
        data: clean
      });
    }

    if (orgName && String(orgName).trim()) {
      ops.push({
        type: 'set',
        ref: userDocRef(uid, 'meta', 'settings'),
        data: {
          orgName: String(orgName).trim().slice(0, 100),
          updatedAt: new Date().toISOString()
        }
      });
    }

    if (ops.length > 0) {
      await commitOpsInChunks(ops);
    }
  }

  async function reconcileOnSignIn(user) {
    const uid = user.uid;
    setStatus('connecting', 'Menyinkronkan data Cloud...');

    const lastSyncedUid = await AbsensiDB.getMeta('cloudSyncedUid', null);
    const [localEmployees, localAttendance, localOrgName] = await Promise.all([
      AbsensiDB.getAllEmployees(),
      AbsensiDB.getAllAttendance(),
      AbsensiDB.getMeta('orgName', '')
    ]);

    // If this device was already synced with this exact account, attach listeners directly
    if (lastSyncedUid === uid) {
      attachRealtimeListeners(uid);
      return;
    }

    // First-time linking on this device: inspect Cloud vs Local
    const [cloudEmpSnap, cloudAttSnap, cloudSettingsSnap] = await Promise.all([
      sdk.getDocs(userColRef(uid, 'employees')),
      sdk.getDocs(userColRef(uid, 'attendance')),
      sdk.getDoc(userDocRef(uid, 'meta', 'settings'))
    ]);

    const cloudEmployees = cloudEmpSnap.docs.map((d) => d.data());
    const cloudAttendance = cloudAttSnap.docs.map((d) => d.data());
    const cloudOrgName = cloudSettingsSnap.exists() ? (cloudSettingsSnap.data().orgName || '') : '';

    const hasLocal = localEmployees.length > 0 || localAttendance.length > 0;
    const hasCloud = cloudEmployees.length > 0 || cloudAttendance.length > 0;

    if (hasLocal && !hasCloud) {
      // Laptop with existing data -> Cloud is empty: upload automatically
      await uploadLocalDatasetToCloud(uid, localEmployees, localAttendance, localOrgName, false);
      await AbsensiDB.setMeta('cloudSyncedUid', uid);
      callbacks.onToast(
        `${localEmployees.length} karyawan & ${localAttendance.length} catatan lokal berhasil diunggah ke Cloud!`,
        'ok'
      );
    } else if (!hasLocal && hasCloud) {
      // Phone (empty) -> Cloud has data: pull automatically
      await AbsensiDB.replaceEmployeesFromCloud(cloudEmployees);
      await AbsensiDB.replaceAttendanceFromCloud(cloudAttendance);
      if (cloudOrgName) {
        await AbsensiDB.setMeta('orgName', cloudOrgName);
      }
      await AbsensiDB.setMeta('cloudSyncedUid', uid);
      callbacks.onToast(
        `Terhubung! ${cloudEmployees.length} karyawan berhasil disinkronkan dari Cloud.`,
        'ok'
      );
    } else if (hasLocal && hasCloud) {
      // Both have data: ask user whether to use Cloud or upload Local
      const choice = await callbacks.onConflictPrompt({
        localEmployees: localEmployees.length,
        localAttendance: localAttendance.length,
        cloudEmployees: cloudEmployees.length,
        cloudAttendance: cloudAttendance.length
      });

      if (choice === 'upload_local') {
        await uploadLocalDatasetToCloud(uid, localEmployees, localAttendance, localOrgName, true);
        callbacks.onToast('Data perangkat ini diunggah sebagai data utama Cloud.', 'ok');
      } else {
        await AbsensiDB.replaceEmployeesFromCloud(cloudEmployees);
        await AbsensiDB.replaceAttendanceFromCloud(cloudAttendance);
        if (cloudOrgName) {
          await AbsensiDB.setMeta('orgName', cloudOrgName);
        }
        callbacks.onToast('Data Cloud diterapkan ke perangkat ini.', 'ok');
      }
      await AbsensiDB.setMeta('cloudSyncedUid', uid);
    } else {
      // Both empty
      if (localOrgName) {
        await uploadLocalDatasetToCloud(uid, [], [], localOrgName, false);
      }
      await AbsensiDB.setMeta('cloudSyncedUid', uid);
    }

    attachRealtimeListeners(uid);
  }

  function attachRealtimeListeners(uid) {
    clearListeners();
    syncReady = true;

    let empInitialized = false;
    let attInitialized = false;
    let refreshTimer = null;

    const scheduleRemoteNotify = (source) => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        callbacks.onRemoteData(source);
      }, 80);
    };

    const unsubEmp = sdk.onSnapshot(
      userColRef(uid, 'employees'),
      async (snapshot) => {
        const list = snapshot.docs.map((d) => d.data());
        await AbsensiDB.replaceEmployeesFromCloud(list);
        const fromCache = snapshot.metadata && snapshot.metadata.fromCache;
        setStatus(
          fromCache && !navigator.onLine ? 'offline' : 'synced',
          fromCache && !navigator.onLine ? 'Offline (antrean lokal)' : 'Tersinkron real-time'
        );
        if (empInitialized || list.length >= 0) {
          scheduleRemoteNotify('employees');
        }
        empInitialized = true;
      },
      (err) => {
        console.error('Firestore employees listener error:', err);
        setStatus('error', translateFirebaseError(err));
      }
    );

    const unsubAtt = sdk.onSnapshot(
      userColRef(uid, 'attendance'),
      async (snapshot) => {
        const list = snapshot.docs.map((d) => d.data());
        await AbsensiDB.replaceAttendanceFromCloud(list);
        const fromCache = snapshot.metadata && snapshot.metadata.fromCache;
        setStatus(
          fromCache && !navigator.onLine ? 'offline' : 'synced',
          fromCache && !navigator.onLine ? 'Offline (antrean lokal)' : 'Tersinkron real-time'
        );
        if (attInitialized || list.length >= 0) {
          scheduleRemoteNotify('attendance');
        }
        attInitialized = true;
      },
      (err) => {
        console.error('Firestore attendance listener error:', err);
        setStatus('error', translateFirebaseError(err));
      }
    );

    const unsubMeta = sdk.onSnapshot(
      userDocRef(uid, 'meta', 'settings'),
      async (docSnap) => {
        if (docSnap.exists()) {
          const data = docSnap.data();
          if (data && typeof data.orgName === 'string' && data.orgName.trim()) {
            await AbsensiDB.setMeta('orgName', data.orgName.trim());
            scheduleRemoteNotify('settings');
          }
        }
      },
      (err) => {
        console.warn('Firestore settings listener error:', err);
      }
    );

    unsubscribers = [unsubEmp, unsubAtt, unsubMeta];
  }

  async function init(userCallbacks = {}) {
    callbacks = { ...callbacks, ...userCallbacks };
    if (initialized) return true;

    try {
      await loadSdk();
      app = sdk.initializeApp(FIREBASE_CONFIG);
      auth = sdk.getAuth(app);

      try {
        db = sdk.initializeFirestore(
          app,
          {
            localCache: sdk.persistentLocalCache({
              tabManager: sdk.persistentMultipleTabManager()
            })
          },
          FIRESTORE_DATABASE_ID
        );
      } catch (_) {
        db = sdk.getFirestore(app, FIRESTORE_DATABASE_ID);
      }

      initialized = true;

      sdk.onAuthStateChanged(auth, async (user) => {
        currentUser = user || null;
        callbacks.onAuthChange(currentUser);

        if (currentUser) {
          try {
            await reconcileOnSignIn(currentUser);
          } catch (err) {
            console.error('Cloud reconcile error:', err);
            setStatus('error', translateFirebaseError(err));
            callbacks.onToast('Gagal sinkron Cloud: ' + translateFirebaseError(err), 'error');
          }
        } else {
          clearListeners();
          setStatus('disconnected', 'Belum tertaut Cloud');
        }
      });

      return true;
    } catch (err) {
      console.warn('Firebase SDK tidak dapat dimuat (mungkin offline):', err);
      setStatus('offline', 'Mode offline lokal');
      return false;
    }
  }

  async function ensureInitialized() {
    if (!initialized) {
      const ok = await init(callbacks);
      if (!ok) {
        throw new Error('Tidak dapat terhubung ke server Firebase. Periksa koneksi internet Anda.');
      }
    }
  }

  async function signIn(email, password) {
    await ensureInitialized();
    try {
      const cred = await sdk.signInWithEmailAndPassword(auth, email.trim(), password);
      return cred.user;
    } catch (err) {
      throw new Error(translateFirebaseError(err));
    }
  }

  async function signUp(email, password) {
    await ensureInitialized();
    try {
      const cred = await sdk.createUserWithEmailAndPassword(auth, email.trim(), password);
      return cred.user;
    } catch (err) {
      throw new Error(translateFirebaseError(err));
    }
  }

  async function resetPassword(email) {
    await ensureInitialized();
    try {
      await sdk.sendPasswordResetEmail(auth, email.trim());
    } catch (err) {
      throw new Error(translateFirebaseError(err));
    }
  }

  async function signOut() {
    if (!auth) return;
    clearListeners();
    await AbsensiDB.setMeta('cloudSyncedUid', null);
    await sdk.signOut(auth);
  }

  // ---- Write Operations (Mirror Local Writes to Firestore) ----
  async function pushEmployee(emp) {
    if (!currentUser || !syncReady) return;
    const clean = sanitizeEmployeeForCloud(emp);
    await sdk.setDoc(userDocRef(currentUser.uid, 'employees', String(clean.id)), clean);
  }

  async function pushEmployeesBulk(emps) {
    if (!currentUser || !syncReady || !emps.length) return;
    const ops = emps.map((emp) => {
      const clean = sanitizeEmployeeForCloud(emp);
      return {
        type: 'set',
        ref: userDocRef(currentUser.uid, 'employees', String(clean.id)),
        data: clean
      };
    });
    await commitOpsInChunks(ops);
  }

  async function deleteEmployeeAndAttendance(empId, attendanceKeys = []) {
    if (!currentUser || !syncReady) return;
    const ops = [
      { type: 'delete', ref: userDocRef(currentUser.uid, 'employees', String(Number(empId))) }
    ];
    for (const key of attendanceKeys) {
      ops.push({ type: 'delete', ref: userDocRef(currentUser.uid, 'attendance', key) });
    }
    await commitOpsInChunks(ops);
  }

  async function pushAttendance(rec) {
    if (!currentUser || !syncReady) return;
    const empId = Number(rec.employeeId);
    const key = `${empId}_${rec.date}`;
    if (!rec.status && !String(rec.note || '').trim()) {
      await sdk.deleteDoc(userDocRef(currentUser.uid, 'attendance', key));
    } else {
      const clean = sanitizeAttendanceForCloud(rec);
      await sdk.setDoc(userDocRef(currentUser.uid, 'attendance', clean.key), clean);
    }
  }

  async function pushAttendanceBulk(records) {
    if (!currentUser || !syncReady || !records.length) return;
    const ops = records.map((rec) => {
      const empId = Number(rec.employeeId);
      const key = `${empId}_${rec.date}`;
      if (!rec.status && !String(rec.note || '').trim()) {
        return { type: 'delete', ref: userDocRef(currentUser.uid, 'attendance', key) };
      }
      const clean = sanitizeAttendanceForCloud(rec);
      return {
        type: 'set',
        ref: userDocRef(currentUser.uid, 'attendance', clean.key),
        data: clean
      };
    });
    await commitOpsInChunks(ops);
  }

  async function pushOrgName(orgName) {
    if (!currentUser || !syncReady) return;
    await sdk.setDoc(userDocRef(currentUser.uid, 'meta', 'settings'), {
      orgName: String(orgName || '').trim().slice(0, 100),
      updatedAt: new Date().toISOString()
    });
  }

  async function pushFullRestore(mode = 'replace') {
    if (!currentUser || !syncReady) return;
    const [employees, attendance, orgName] = await Promise.all([
      AbsensiDB.getAllEmployees(),
      AbsensiDB.getAllAttendance(),
      AbsensiDB.getMeta('orgName', '')
    ]);
    await uploadLocalDatasetToCloud(
      currentUser.uid,
      employees,
      attendance,
      orgName,
      mode === 'replace'
    );
  }

  async function forceSyncNow() {
    if (!currentUser || !db) {
      throw new Error('Silakan masuk ke akun Cloud terlebih dahulu.');
    }
    setStatus('connecting', 'Menyinkronkan...');
    const uid = currentUser.uid;
    const [cloudEmpSnap, cloudAttSnap, cloudSettingsSnap] = await Promise.all([
      sdk.getDocs(userColRef(uid, 'employees')),
      sdk.getDocs(userColRef(uid, 'attendance')),
      sdk.getDoc(userDocRef(uid, 'meta', 'settings'))
    ]);
    await AbsensiDB.replaceEmployeesFromCloud(cloudEmpSnap.docs.map((d) => d.data()));
    await AbsensiDB.replaceAttendanceFromCloud(cloudAttSnap.docs.map((d) => d.data()));
    if (cloudSettingsSnap.exists()) {
      const orgName = cloudSettingsSnap.data().orgName;
      if (orgName) await AbsensiDB.setMeta('orgName', orgName);
    }
    setStatus('synced', 'Tersinkron real-time');
    callbacks.onRemoteData('manual');
  }

  return {
    init,
    signIn,
    signUp,
    resetPassword,
    signOut,
    getUser: () => currentUser,
    isConnected: () => Boolean(currentUser && syncReady),
    getStatus: () => syncStatus,
    pushEmployee,
    pushEmployeesBulk,
    deleteEmployeeAndAttendance,
    pushAttendance,
    pushAttendanceBulk,
    pushOrgName,
    pushFullRestore,
    forceSyncNow
  };
})();
