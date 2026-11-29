import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api } from "./api.js";
import { createTechnicianForm } from "./workOrderForm.js";
import { workOrderStatusLabels } from "../shared/workOrderStatus.js";
import { runOutboxSync } from "./syncEngine.js";
import {
  acknowledgeOutboxMutation, clearLocalWorkspace, enqueueFieldUpdate, getMeta,
  getOrders, getOutbox, getPhoto, getTeam, putMeta, putOrder,
  putOutbox, replaceCachedData, resolveQueuedWorkOrderConflict, unlockLocalWorkspace
} from "./offlineDb.js";

const statusLabels = workOrderStatusLabels;
const statusClass = { scheduled: "status-scheduled", in_progress: "status-progress", completed: "status-complete" };

function initials(name = "") {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]).join("").toUpperCase();
}

function mergePending(remoteOrders, outbox) {
  // A work order can carry several queued mutations (one per offline save).
  // The newest snapshot describes the accumulated field work; any conflict
  // among the entries must surface as "Review needed".
  const byOrder = new Map();
  for (const item of outbox) {
    const entries = byOrder.get(item.workOrderId);
    if (entries) entries.push(item);
    else byOrder.set(item.workOrderId, [item]);
  }
  return remoteOrders.map(order => {
    const entries = byOrder.get(order.id);
    if (!entries) return order;
    const latest = [...entries].sort((left, right) => left.createdAt - right.createdAt).at(-1);
    return {
      ...order,
      status: latest.snapshot.status,
      notes: latest.snapshot.notes,
      checklist: latest.snapshot.checklist,
      syncState: entries.some(entry => entry.state === "conflict") ? "conflict" : latest.state || "pending"
    };
  });
}

async function blobAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error("Could not read the saved photo."));
    reader.readAsDataURL(blob);
  });
}

async function compressPhoto(file) {
  if (!file.type.startsWith("image/")) throw new Error("Choose an image file.");
  if (file.size > 12 * 1024 * 1024) throw new Error("Choose a photo smaller than 12 MB.");
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.75));
  if (!blob) throw new Error("This photo could not be prepared.");
  // Keep three queued photos under the 4.5 MB request limit of Vercel
  // Functions when the outbox syncs after reconnecting.
  if (blob.size > 1024 * 1024) throw new Error("This photo is too dense even after compression. Try a smaller image.");
  return blob;
}

function Icon({ name, size = 18 }) {
  const common = { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true };
  const paths = {
    grid: <><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></>,
    clipboard: <><rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V3h6v1M8 9h8M8 13h8M8 17h5"/></>,
    plus: <><path d="M12 5v14M5 12h14"/></>,
    chevron: <path d="m9 18 6-6-6-6"/>,
    cloud: <><path d="M7 18a5 5 0 1 1 .6-9.96A6 6 0 0 1 19 9.5a4.5 4.5 0 0 1 0 9H7Z"/><path d="m9 14 2 2 4-4"/></>,
    wifi: <><path d="M5 9a11 11 0 0 1 14 0M8 12a6.5 6.5 0 0 1 8 0M11 15a2 2 0 0 1 2 0M12 19h.01"/></>,
    camera: <><path d="M4 7h3l1.5-2h7L17 7h3v12H4z"/><circle cx="12" cy="13" r="3.5"/></>,
    logout: <><path d="M10 17l5-5-5-5M15 12H3"/><path d="M12 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-6"/></>,
    check: <path d="m5 12 4 4L19 6"/>,
    alert: <><path d="m12 3 10 18H2L12 3Z"/><path d="M12 9v4M12 17h.01"/></>,
    clock: <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>
  };
  return <svg {...common}>{paths[name]}</svg>;
}

function Login({ onLogin }) {
  const [credentials, setCredentials] = useState({ email: "", password: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event) {
    event.preventDefault(); setBusy(true); setError("");
    try { await onLogin(credentials); }
    catch (failure) { setError(failure.message || "Could not sign in."); }
    finally { setBusy(false); }
  }
  return <main className="login-shell">
    <section className="login-story">
      <div className="brand brand-light"><span className="brand-mark"><span/></span><span>fieldmesh</span></div>
      <div className="login-story-copy">
        <span className="eyebrow light-eyebrow">FIELD OPERATIONS, IN FLOW</span>
        <h1>Work keeps<br/>moving.</h1>
        <p>Your assignments stay close, even when the signal doesn’t.</p>
        <div className="story-art" aria-hidden="true"><div className="orbit orbit-one"/><div className="orbit orbit-two"/><div className="map-node node-a"/><div className="map-node node-b"/><div className="map-node node-c"/><div className="map-line"/><div className="art-card"><Icon name="clipboard" size={20}/><span>Site inspection</span><b>Ready offline</b></div></div>
      </div>
      <div className="login-footer">FieldMesh · Built for the spaces between signal bars</div>
    </section>
    <section className="login-panel">
      <div className="login-form-wrap">
        <div className="mobile-brand brand"><span className="brand-mark"><span/></span><span>fieldmesh</span></div>
        <span className="eyebrow">YOUR WORKSPACE</span>
        <h2>Welcome back</h2>
        <p className="muted login-intro">Sign in while connected to prepare your field workspace.</p>
        <form onSubmit={submit} className="stack-form">
          <label>Email address<input type="email" autoComplete="username" required value={credentials.email} onChange={event => setCredentials({ ...credentials, email: event.target.value })} placeholder="you@company.com"/></label>
          <label>Password<input type="password" autoComplete="current-password" required value={credentials.password} onChange={event => setCredentials({ ...credentials, password: event.target.value })} placeholder="Enter your password"/></label>
          {error && <div className="inline-error" role="alert">{error}</div>}
          <button className="button button-primary button-wide" disabled={busy}>{busy ? "Signing in…" : "Sign in"}<Icon name="chevron"/></button>
        </form>
        <div className="login-footnote"><span className="footnote-dot"/> Your saved work stays on this device until it syncs.</div>
      </div>
    </section>
  </main>;
}

function PhotoViewer({ photo, onClose }) {
  const closeButtonRef = useRef(null);
  // Move focus into the dialog on open and give it back on close, so keyboard
  // users never lose their place in the app.
  useEffect(() => {
    const previouslyFocused = document.activeElement;
    closeButtonRef.current?.focus();
    return () => previouslyFocused?.focus?.();
  }, []);
  // Escape dismisses the viewer; the page behind must not scroll while open.
  useEffect(() => {
    const keydown = event => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", keydown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", keydown);
      document.body.style.overflow = previousOverflow;
    };
  }, [onClose]);
  // Clicking the dark backdrop dismisses the viewer; clicks inside the dialog
  // (including on the photograph itself) bubble to the backdrop but never
  // match the target check, so only bare-backdrop clicks close it.
  return <div className="photo-viewer-backdrop" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="photo-viewer" role="dialog" aria-modal="true" aria-labelledby="photo-viewer-title">
      <header className="photo-viewer-bar">
        <span id="photo-viewer-title" className="photo-viewer-name">{photo.name}</span>
        <button ref={closeButtonRef} type="button" className="photo-viewer-close" onClick={onClose} aria-label="Close photo viewer">×</button>
      </header>
      <img className="photo-viewer-image" src={photo.url} alt={photo.name}/>
      <p className="photo-viewer-hint">Loaded through your authenticated FieldMesh session — never a public link.</p>
    </div>
  </div>;
}

function App() {
  const [phase, setPhase] = useState("booting");
  const [user, setUser] = useState(null);
  const [orders, setOrders] = useState([]);
  const [team, setTeam] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [form, setForm] = useState({ status: "scheduled", notes: "", checklist: [] });
  const [photos, setPhotos] = useState([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [outboxRevision, setOutboxRevision] = useState(0);
  const [conflictEntry, setConflictEntry] = useState(null);
  const [queuedPhotos, setQueuedPhotos] = useState([]);
  const [connected, setConnected] = useState(navigator.onLine);
  const [syncing, setSyncing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [banner, setBanner] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState("");
  const [newOrder, setNewOrder] = useState({ title: "", site: "", instructions: "", dueAt: "", assignedTo: "" });
  const [viewingPhoto, setViewingPhoto] = useState(null);

  const selected = useMemo(() => orders.find(order => order.id === selectedId) || null, [orders, selectedId]);
  const closeViewer = useCallback(() => setViewingPhoto(null), []);
  const statusForOrder = order => user?.role === "technician" && order.id === selectedId ? form.status : order.status;
  const displayOrders = orders;
  const totals = useMemo(() => ({
    active: orders.filter(order => order.status !== "completed").length,
    completed: orders.filter(order => order.status === "completed").length,
    waiting: orders.filter(order => order.syncState === "pending" || order.syncState === "conflict").length
  }), [orders]);

  const readLocal = useCallback(async () => {
    const [cachedOrders, cachedTeam, queue] = await Promise.all([getOrders(), getTeam(), getOutbox()]);
    const pendingOrders = mergePending(cachedOrders, queue);
    setOrders(pendingOrders);
    setTeam(cachedTeam);
    setPendingCount(queue.length);
    setOutboxRevision(revision => revision + 1);
    setSelectedId(current => current && pendingOrders.some(order => order.id === current) ? current : pendingOrders[0]?.id || null);
    return queue;
  }, []);

  const syncQueue = useCallback(async () => {
    if (!navigator.onLine) { setConnected(false); return; }
    setSyncing(true);
    try {
      // The shared engine (also used by the service worker) submits every
      // mutation and acknowledges it through the atomic
      // acknowledgeOutboxMutation helper — outbox entry, delivered photos and
      // cached work order can never fall out of step.
      await runOutboxSync({
        storage: { getOutbox, getPhoto, putOutbox, acknowledgeOutboxMutation },
        photoToDataUrl: blobAsDataUrl,
        submit: (item, queuedPhotos) => api.syncWorkOrder(item.workOrderId, {
          mutationId: item.mutationId,
          baseVersion: item.baseVersion,
          ...item.snapshot,
          photos: queuedPhotos
        }),
        onEvent: event => {
          if (event.type === "synced") {
            setOrders(current => current.map(order => order.id === event.workOrder.id ? event.workOrder : order));
            setBanner("Field update synced successfully.");
          } else if (event.type === "conflict") {
            setConflictEntry(event.entry);
            setOrders(current => current.map(order => order.id === event.entry.workOrderId ? { ...order, syncState: "conflict" } : order));
            setBanner("A newer version needs your review. Your field update is still saved here.");
          } else if (event.type === "offline") {
            setConnected(false);
          } else if (event.type === "unauthenticated") {
            setBanner("Your saved work is safe. Sign in while connected to sync it.");
          } else if (event.type === "failed") {
            setBanner(event.error?.message || "An update needs attention. It remains saved on this device.");
          }
        }
      });
    } finally {
      const remaining = await getOutbox();
      setPendingCount(remaining.length);
      setOutboxRevision(revision => revision + 1);
      setSyncing(false);
    }
  }, []);

  const refreshFromServer = useCallback(async currentUser => {
    if (!currentUser || !navigator.onLine) { setConnected(false); return; }
    try {
      const [{ workOrders }, people] = await Promise.all([
        api.workOrders(),
        currentUser.role === "manager" ? api.team() : Promise.resolve({ users: null })
      ]);
      const queue = await getOutbox();
      const merged = mergePending(workOrders, queue);
      // Atomically replace the cached orders and team so stale records from a
      // different browser session or a different user cannot survive.
      await replaceCachedData({
        user: currentUser,
        workOrders: merged,
        team: people.users ?? undefined
      });
      if (people.users) setTeam(people.users);
      setOrders(merged);
      setSelectedId(current => current && merged.some(order => order.id === current) ? current : merged[0]?.id || null);
      setConnected(true);
      await syncQueue();
    } catch (error) {
      if (error instanceof ApiError && error.status === 0) setConnected(false);
      else if (error instanceof ApiError && error.status === 401) setBanner("Sign in again to refresh assignments. Offline work remains saved.");
      else setBanner(error.message);
    }
  }, [syncQueue]);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const locallyLoggedOut = await getMeta("localLogout");
        if (locallyLoggedOut?.value) { if (active) setPhase("signedOut"); return; }
        try {
          const { user: currentUser } = await api.me();
          if (!active) return;
          await unlockLocalWorkspace();
          await putMeta("profile", currentUser);
          setUser(currentUser); setPhase("ready");
          await readLocal();
          await refreshFromServer(currentUser);
        } catch (error) {
          if (error instanceof ApiError && error.status === 401) { if (active) setPhase("signedOut"); return; }
          const cached = await getMeta("profile");
          if (!active) return;
          if (cached?.value) {
            setUser(cached.value); setPhase("ready"); setConnected(false);
            await readLocal();
            setBanner("You’re offline. Cached assignments and saved field updates are available.");
          } else setPhase("signedOut");
        }
      } catch {
        if (active) { setPhase("signedOut"); setBanner("Local browser storage is unavailable. Enable site storage to use FieldMesh offline."); }
      }
    })();
    return () => { active = false; };
  }, [readLocal, refreshFromServer]);

  useEffect(() => {
    if (selected) setForm(createTechnicianForm(selected));
    setPhotos([]);
  }, [selectedId]);

  useEffect(() => {
    let active = true;
    (async () => {
      if (!selectedId) { setConflictEntry(null); setQueuedPhotos([]); return; }
      // One work order can hold several queued mutations; prefer the conflict
      // entry for review and show the photos of every queued mutation.
      const entries = (await getOutbox()).filter(item => item.workOrderId === selectedId);
      const conflicted = entries.find(item => item.state === "conflict");
      if (active) setConflictEntry(conflicted || null);
      const ids = [...new Set(entries.flatMap(item => item.photoIds || []))];
      const saved = await Promise.all(ids.map(async id => {
        const photo = await getPhoto(id);
        if (!photo) return null;
        const preview = await blobAsDataUrl(photo.blob);
        return { ...photo, preview };
      }));
      if (active) setQueuedPhotos(saved.filter(Boolean));
    })().catch(() => { if (active) setQueuedPhotos([]); });
    return () => { active = false; };
  }, [selectedId, pendingCount, outboxRevision]);

  useEffect(() => {
    const message = event => {
      if (event.data?.type === "FIELDMESH_SYNC_COMPLETE" || event.data?.type === "FIELDMESH_SYNC_CONFLICT") {
        readLocal();
        if (event.data.type === "FIELDMESH_SYNC_COMPLETE") setBanner("Field update synced successfully.");
      }
    };
    navigator.serviceWorker?.addEventListener("message", message);
    return () => navigator.serviceWorker?.removeEventListener("message", message);
  }, [readLocal]);

  useEffect(() => {
    const online = () => { setConnected(true); if (user) refreshFromServer(user); };
    const offline = () => setConnected(false);
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    return () => { window.removeEventListener("online", online); window.removeEventListener("offline", offline); };
  }, [refreshFromServer, user]);

  async function handleLogin(credentials) {
    const { user: currentUser } = await api.login(credentials);
    const cached = await getMeta("profile");
    if (cached?.value && cached.value.id !== currentUser.id) await clearLocalWorkspace();
    await unlockLocalWorkspace();
    await putMeta("profile", currentUser);
    setUser(currentUser); setPhase("ready"); setConnected(true); setBanner("");
    await refreshFromServer(currentUser);
  }

  async function handleLogout() {
    const queue = await getOutbox();
    if (queue.length && !window.confirm(`${queue.length} unsynced update${queue.length === 1 ? "" : "s"} will be removed from this device. Log out anyway?`)) return;
    if (navigator.onLine) await api.logout().catch(() => {});
    await clearLocalWorkspace();
    setUser(null); setOrders([]); setTeam([]); setSelectedId(null); setPendingCount(0); setPhase("signedOut");
  }

  async function saveFieldWork(event) {
    event.preventDefault();
    if (!selected || user.role !== "technician") return;
    setSaving(true); setBanner("");
    try {
      const snapshot = {
        status: form.status,
        notes: form.notes,
        checklist: form.checklist.map(item => ({ id: item.id, done: item.done }))
      };
      const newPhotos = photos.map(photo => ({
        id: photo.id, workOrderId: selected.id, blob: photo.blob, name: photo.name
      }));
      const optimisticOrder = {
        ...selected, ...snapshot,
        syncState: "pending",
        checklist: form.checklist
      };
      // Use the atomic enqueueFieldUpdate which correctly chains baseVersion and
      // writes to outbox, photos, and workOrders stores in a single transaction.
      const entry = await enqueueFieldUpdate({
        draft: {
          workOrderId: selected.id,
          mutationId: crypto.randomUUID(),
          baseVersion: selected.version,
          snapshot,
          photoIds: newPhotos.map(photo => photo.id)
        },
        photos: newPhotos,
        optimisticOrder
      });
      setOutboxRevision(revision => revision + 1);
      setOrders(current => current.map(order => order.id === optimisticOrder.id ? optimisticOrder : order));
      setPendingCount((await getOutbox()).length);
      setPhotos([]);
      setBanner(navigator.onLine ? "Update saved on this device. Syncing now…" : "Update saved on this device and waiting to sync.");
      if (navigator.onLine) await syncQueue();
    } catch (error) {
      setBanner(error.message || "Could not save to this device. Check available storage and try again.");
    } finally { setSaving(false); }
  }

  async function selectPhotos(event) {
    setBanner("");
    try {
      const remainingSlots = Math.max(0, 3 - photos.length - queuedPhotos.length - (selected?.photos?.length || 0));
      const files = Array.from(event.target.files || []).slice(0, remainingSlots);
      const prepared = await Promise.all(files.map(async file => {
        const blob = await compressPhoto(file);
        return { id: crypto.randomUUID(), name: file.name, blob, preview: await blobAsDataUrl(blob) };
      }));
      setPhotos(current => [...current, ...prepared]);
    } catch (error) { setBanner(error.message); }
    finally { event.target.value = ""; }
  }

  async function createAssignment(event) {
    event.preventDefault(); setCreateBusy(true); setCreateError("");
    try {
      const input = { ...newOrder, dueAt: newOrder.dueAt ? new Date(newOrder.dueAt).toISOString() : null };
      const { workOrder } = await api.createWorkOrder(input);
      await putOrder(workOrder);
      setOrders(current => [workOrder, ...current]); setSelectedId(workOrder.id);
      setNewOrder({ title: "", site: "", instructions: "", dueAt: "", assignedTo: "" });
      setCreateOpen(false); setBanner("Assignment created and shared with the technician.");
    } catch (error) {
      setCreateError(error.message || "Could not create this assignment.");
      if (error instanceof ApiError && error.status === 0) setConnected(false);
    } finally { setCreateBusy(false); }
  }

  async function resolveConflict(choice) {
    const entry = (await getOutbox()).find(item => item.workOrderId === selectedId && item.state === "conflict");
    if (!entry) return;
    // resolveQueuedWorkOrderConflict applies the decision atomically across ALL
    // queued mutations of this work order: entries removed, photos kept (and
    // re-queued) or deleted, cached work order updated — one transaction.
    const resolved = await resolveQueuedWorkOrderConflict({
      workOrderId: entry.workOrderId,
      choice,
      serverSnapshot: entry.serverSnapshot,
      mutationId: crypto.randomUUID(),
      createdAt: Date.now()
    });
    setOrders(current => current.map(order => order.id === entry.workOrderId ? resolved : order));
    setConflictEntry(null);
    if (choice === "server") {
      setForm(createTechnicianForm(resolved));
      setBanner("The newer server version is now on this device.");
    } else {
      setBanner("Keeping the field update and syncing it against the latest version.");
      await syncQueue();
    }
    setPendingCount((await getOutbox()).length);
    setOutboxRevision(revision => revision + 1);
  }

  if (phase === "booting") return <div className="boot-screen"><span className="spinner"/><p>Opening your field workspace…</p></div>;
  if (phase === "signedOut") return <Login onLogin={handleLogin}/>;

  const conflict = conflictEntry?.workOrderId === selectedId ? conflictEntry : null;

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark"><span/></span><span>fieldmesh</span></div>
      <div className="workspace-chip"><span className="workspace-dot"/><div><b>{user.organizationName}</b><small>Field workspace</small></div></div>
      <div className="nav-label">WORKSPACE</div>
      <button className="nav-item nav-active"><Icon name="grid"/>Overview<span className="nav-count">{displayOrders.length}</span></button>
      <div className="sidebar-divider"/>
      <div className="side-note"><span className="note-icon"><Icon name="cloud" size={17}/></span><div><b>Offline ready</b><p>Loaded assignments stay available when you lose signal.</p></div></div>
      <div className="sidebar-bottom"><div className="profile-card"><div className="avatar">{initials(user.name)}</div><div className="profile-copy"><b>{user.name}</b><small>{user.role === "manager" ? "Operations manager" : "Field technician"}</small></div><button className="icon-button logout-button" onClick={handleLogout} aria-label="Log out" title="Log out"><Icon name="logout"/></button></div></div>
    </aside>

    <main className="main-panel">
      <header className="topbar"><div className="breadcrumbs"><span>Workspace</span><Icon name="chevron" size={14}/><b>Overview</b></div><div className="topbar-actions">
        <div className={`connection-pill ${connected ? "is-online" : "is-offline"}`}><span className="connection-dot"/><span>{connected ? "Connected" : "Offline mode"}</span></div>
        {pendingCount > 0 && <button className="sync-pill" onClick={() => refreshFromServer(user)} disabled={!connected || syncing}><Icon name={syncing ? "clock" : "cloud"} size={15}/>{syncing ? "Syncing…" : `${pendingCount} waiting`}</button>}
        <div className="top-avatar" title={user.name}>{initials(user.name)}</div>
        <button className="icon-button topbar-logout" onClick={handleLogout} aria-label="Log out" title="Log out"><Icon name="logout"/></button>
      </div></header>

      <div className="content-wrap">
        <section className="page-heading"><div><span className="eyebrow">{user.role === "manager" ? "OPERATIONS OVERVIEW" : "YOUR FIELD DAY"}</span><h1>{user.role === "manager" ? "Good to see you, " : "Ready when you are, "}<em>{user.name.split(" ")[0]}.</em></h1><p>{user.role === "manager" ? "Keep every site and assignment moving." : "Your work is ready to go, with or without signal."}</p></div>
          {user.role === "manager" && <button className="button button-primary" onClick={() => { setCreateError(""); setCreateOpen(true); }}><Icon name="plus"/>New work order</button>}
        </section>

        <section className="stat-grid" aria-label="Work order summary">
          <article className="stat-card"><div className="stat-top"><span className="stat-icon olive"><Icon name="clipboard"/></span><span className="stat-caption">ASSIGNED WORK</span></div><b className="stat-number">{orders.length.toString().padStart(2, "0")}</b><span className="stat-foot">Across your workspace</span></article>
          <article className="stat-card"><div className="stat-top"><span className="stat-icon amber"><Icon name="clock"/></span><span className="stat-caption">IN PROGRESS</span></div><b className="stat-number">{totals.active.toString().padStart(2, "0")}</b><span className="stat-foot">Needs a field update</span></article>
          <article className="stat-card"><div className="stat-top"><span className="stat-icon green"><Icon name="check"/></span><span className="stat-caption">COMPLETED</span></div><b className="stat-number">{totals.completed.toString().padStart(2, "0")}</b><span className="stat-foot">Work orders closed</span></article>
          <article className="stat-card stat-card-sync"><div className="stat-top"><span className="stat-icon blue"><Icon name="cloud"/></span><span className="stat-caption">SYNC QUEUE</span></div><b className="stat-number">{pendingCount.toString().padStart(2, "0")}</b><span className="stat-foot">{pendingCount ? "Saved on this device" : "Everything up to date"}</span></article>
        </section>

        <section className="work-area">
          <div className="orders-panel"><div className="section-heading"><div><span className="eyebrow">THE WORK BOARD</span><h2>Work orders <span className="subtle-count">{orders.length}</span></h2></div><div className="board-filter"><span className="filter-dot"/>All assignments</div></div>
            <div className="orders-list">
              {!orders.length ? <div className="empty-state"><span className="empty-illustration"><Icon name="clipboard" size={25}/></span><h3>No work orders yet</h3><p>{user.role === "manager" ? "Create the first assignment for your team." : "Your manager’s new assignments will appear here."}</p>{user.role === "manager" && <button className="button button-secondary" onClick={() => setCreateOpen(true)}><Icon name="plus"/>Create an assignment</button>}</div> : orders.map((order, index) => <button key={order.id} className={`order-row ${selectedId === order.id ? "order-selected" : ""}`} onClick={() => setSelectedId(order.id)}>
                <span className={`order-index ${index % 3 === 1 ? "index-alt" : ""}`}>{String(index + 1).padStart(2, "0")}</span><span className="order-main"><b>{order.title}</b><small>{order.site}{user.role === "manager" ? ` · ${order.assignedName}` : ""}</small></span>
                <span className="order-meta"><span className={`status-badge ${statusClass[statusForOrder(order)]}`}>{order.syncState === "conflict" ? "Review needed" : statusLabels[statusForOrder(order)]}</span><small>{order.dueAt ? new Date(order.dueAt).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "No due date"}</small></span><Icon name="chevron" size={17}/>
              </button>)}
            </div>
            <div className="list-foot"><span>{connected ? "Showing the latest assignments" : "Showing assignments saved on this device"}</span><button onClick={() => refreshFromServer(user)} disabled={!connected || syncing}>{syncing ? "Refreshing…" : "Refresh"}<span>↻</span></button></div>
          </div>

          <aside className="detail-panel">
            {!selected ? <div className="detail-empty"><div className="detail-empty-icon"><Icon name="clipboard" size={25}/></div><h3>Choose a work order</h3><p>Select an assignment to see its instructions and progress.</p></div> : <>
              <div className="detail-header"><div><span className="eyebrow">ASSIGNMENT DETAILS</span><div className="detail-title-row"><h2>{selected.title}</h2><span className={`status-badge ${statusClass[statusForOrder(selected)]}`}>{statusLabels[statusForOrder(selected)]}</span></div><p className="detail-site">{selected.site}</p></div><span className="priority-mark" title="Standard priority">•••</span></div>
              <div className="detail-info"><div><span className="info-label">ASSIGNED TO</span><b><span className="mini-avatar">{initials(selected.assignedName)}</span>{selected.assignedName}</b></div><div><span className="info-label">DUE DATE</span><b>{selected.dueAt ? new Date(selected.dueAt).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }) : "No due date"}</b></div></div>
              <div className="instructions-box"><span className="info-label">SITE INSTRUCTIONS</span><p>{selected.instructions || "No additional instructions. Follow your standard safety procedure."}</p></div>
              {user.role === "technician" ? <form className="field-form" onSubmit={saveFieldWork}>
                <div className="checklist-title"><div><span className="info-label">FIELD CHECKLIST</span><b>{form.checklist.filter(item => item.done).length} of {form.checklist.length} complete</b></div><progress className="checklist-progress" value={form.checklist.filter(item => item.done).length} max={form.checklist.length || 1} aria-label="Checklist progress"/></div>
                <label className="field-status">WORK STATUS<select value={form.status} onChange={event => setForm(current => ({ ...current, status: event.target.value }))}><option value="scheduled">Scheduled</option><option value="in_progress">In Progress</option><option value="completed">Completed</option></select></label>
                <div className="checklist-items">{form.checklist.map(item => <label className={`check-row ${item.done ? "check-done" : ""}`} key={item.id}><input type="checkbox" checked={item.done} onChange={event => setForm(current => ({ ...current, checklist: current.checklist.map(check => check.id === item.id ? { ...check, done: event.target.checked } : check) }))}/><span className="fake-check"><Icon name="check" size={13}/></span><span>{item.label}</span></label>)}</div>
                <label className="notes-label">FIELD NOTES<textarea rows="3" maxLength="3000" value={form.notes} onChange={event => setForm(current => ({ ...current, notes: event.target.value }))} placeholder="Record a reading, observation, or follow-up…"/></label>
                <div className="evidence-header"><span className="info-label">PHOTO EVIDENCE</span><small>Up to 3 photos</small></div>
                <div className="photo-strip">{selected.photos?.map(photo => <button type="button" key={photo.id} className="photo-thumb synced-photo" onClick={() => setViewingPhoto(photo)} title={photo.name} aria-label={`View ${photo.name} full screen`}><img src={photo.url} alt={photo.name}/><span><Icon name="cloud" size={13}/></span></button>)}{queuedPhotos.map(photo => <div className="photo-thumb" key={photo.id} title={`${photo.name} · waiting to sync`}><img src={photo.preview} alt={photo.name}/><span className="local-photo-mark"><Icon name="clock" size={13}/></span></div>)}{photos.map(photo => <div className="photo-thumb" key={photo.id}><img src={photo.preview} alt={photo.name}/><button type="button" onClick={() => setPhotos(current => current.filter(item => item.id !== photo.id))} aria-label={`Remove ${photo.name}`}>×</button></div>)}{photos.length + queuedPhotos.length + (selected.photos?.length || 0) < 3 && <label className="photo-add"><input type="file" accept="image/jpeg,image/png,image/webp" capture="environment" onChange={selectPhotos}/><Icon name="camera" size={18}/><span>Add photo</span></label>}</div>
                {conflict && <div className="conflict-card"><b>Another update reached the server first.</b><p>Choose how to resolve this saved work.</p><div><button type="button" className="button button-secondary" onClick={() => resolveConflict("server")}>Use server</button><button type="button" className="button button-primary" onClick={() => resolveConflict("local")}>Keep my field work</button></div></div>}
                <button className="button button-primary save-button" disabled={saving || syncing || Boolean(conflict)}>{saving ? "Saving…" : connected ? "Save field update" : "Save offline update"}<Icon name={connected ? "cloud" : "wifi"}/></button>
                <p className="save-caption"><span className={`save-dot ${connected ? "" : "dot-offline"}`}/>{connected ? "Saved here first, then synced to your team" : "Saved on this device · will sync when you reconnect"}</p>
              </form> : <div className="manager-progress"><div className="checklist-title"><div><span className="info-label">FIELD CHECKLIST</span><b>{selected.checklist.filter(item => item.done).length} of {selected.checklist.length} complete</b></div><progress className="checklist-progress" value={selected.checklist.filter(item => item.done).length} max={selected.checklist.length || 1} aria-label="Checklist progress"/></div><div className="checklist-items">{selected.checklist.map(item => <div className={`check-row ${item.done ? "check-done" : ""}`} key={item.id}><span className="fake-check"><Icon name="check" size={13}/></span><span>{item.label}</span></div>)}</div>{selected.notes && <div className="manager-notes"><span className="info-label">TECHNICIAN NOTES</span><p>{selected.notes}</p></div>}{selected.photos?.length > 0 && <div className="manager-photos"><span className="info-label">FIELD PHOTOS</span><div className="photo-strip">{selected.photos.map(photo => <button type="button" className="photo-thumb" onClick={() => setViewingPhoto(photo)} key={photo.id} aria-label={`View ${photo.name} full screen`}><img src={photo.url} alt={photo.name}/></button>)}</div></div>}</div>}
            </>}
          </aside>
        </section>

        <footer className="content-footer"><span>FieldMesh <b>•</b> Field work, in flow.</span><span>Last local save is stored in this browser</span></footer>
      </div>
    </main>

    {banner && <div className={`toast ${banner.toLowerCase().includes("error") || banner.toLowerCase().includes("failed") ? "toast-error" : ""}`} role="status"><Icon name={banner.toLowerCase().includes("conflict") ? "alert" : "cloud"} size={17}/><span>{banner}</span><button onClick={() => setBanner("")} aria-label="Dismiss message">×</button></div>}

    {viewingPhoto && <PhotoViewer photo={viewingPhoto} onClose={closeViewer}/>}

    {createOpen && <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) setCreateOpen(false); }}><section className="modal-card" role="dialog" aria-modal="true" aria-labelledby="create-title"><div className="modal-heading"><div><span className="eyebrow">NEW ASSIGNMENT</span><h2 id="create-title">Create a work order</h2></div><button className="icon-button" onClick={() => setCreateOpen(false)} aria-label="Close">×</button></div><form className="stack-form" onSubmit={createAssignment}>
      <label>Work order title<input required minLength="3" maxLength="140" value={newOrder.title} onChange={event => setNewOrder({ ...newOrder, title: event.target.value })} placeholder="e.g. Inspect air handling unit"/></label>
      <label>Site or location<input required minLength="2" maxLength="140" value={newOrder.site} onChange={event => setNewOrder({ ...newOrder, site: event.target.value })} placeholder="e.g. West building · Basement"/></label>
      <label>Assign technician<select required value={newOrder.assignedTo} onChange={event => setNewOrder({ ...newOrder, assignedTo: event.target.value })}><option value="">Select a technician</option>{team.map(person => <option value={person.id} key={person.id}>{person.name}</option>)}</select></label>
      <label>Due date <span className="optional">Optional</span><input type="datetime-local" value={newOrder.dueAt} onChange={event => setNewOrder({ ...newOrder, dueAt: event.target.value })}/></label>
      <label>Instructions <span className="optional">Optional</span><textarea rows="3" maxLength="2000" value={newOrder.instructions} onChange={event => setNewOrder({ ...newOrder, instructions: event.target.value })} placeholder="Access notes, safety reminders, equipment details…"/></label>
      {createError && <div className="inline-error" role="alert">{createError}</div>}
      {!connected && <div className="modal-notice"><Icon name="wifi"/> Connect to create and assign a work order.</div>}
      <div className="modal-actions"><button type="button" className="button button-secondary" onClick={() => setCreateOpen(false)}>Cancel</button><button className="button button-primary" disabled={!connected || createBusy}>{createBusy ? "Creating…" : "Create work order"}<Icon name="chevron"/></button></div>
    </form></section></div>}
  </div>;
}

export default App;
